import { createHash } from 'node:crypto';
import type { AuthConfig, Environment } from '../../config.ts';
import type { Database } from '../../shared/db/client.ts';
import { runUnitOfWork } from '../../shared/db/unit-of-work.ts';
import { createRequestContext, SYSTEM_ACTOR, type RequestContext } from '../../shared/context.ts';
import { utcNow } from '../../shared/events.ts';
import { newId, type EntityId } from '../../shared/ids.ts';
import { ConflictError, ForbiddenError, NotFoundError, RateLimitError, UnauthenticatedError, ValidationError } from '../../shared/errors.ts';
import { clampLimit, decodeCursor, toPage, type Page, type PageCursor } from '../../shared/pagination.ts';
import { applyTextSearch, normalizeQuery } from '../../shared/search.ts';
import { generateOtpCode, generateSessionToken, hashOtpCode, hashSessionToken, safeEquals } from './crypto.ts';
import { maskMobile, normalizeIranianMobile } from './mobile.ts';
import { consumeRateLimit } from './rate-limit.ts';
import { SMS_TEMPLATES, type SmsAdapter } from './sms.ts';
import {
  assertMinimumAge,
  normalizeUsername,
  validateDisplayName,
  validateTimeZone
} from './profile-rules.ts';
import {
  accounts,
  canTransition,
  identityMethods,
  otpChallenges,
  securityEvents,
  sessions,
  userProfiles,
  type AccountRecord,
  type AccountState,
  type ProfileVisibility,
  type SessionRecord,
  type UserProfileRecord
} from './store.ts';

/**
 * Identity domain service: OTP authentication, sessions, and profiles.
 *
 * Anti-enumeration (AUTH-012) is the governing rule for the OTP endpoints:
 * request and verify return the same shape whether or not an account exists, and
 * every verification failure returns one indistinguishable error.
 */

export interface OtpRequestResult {
  readonly resendAfterSeconds: number;
}

export interface AuthenticatedSession {
  readonly token: string;
  readonly session: SessionRecord;
  readonly account: AccountRecord;
  readonly profileComplete: boolean;
}

export interface ProfileInput {
  readonly username: string;
  readonly displayName: string;
  readonly birthDate: string;
  readonly bio?: string;
  readonly avatarUrl?: string | null;
  readonly visibility?: ProfileVisibility;
  readonly locale?: string;
  readonly timeZone?: string;
}

/** Avatar reference: a site media path or an https URL (mirrors games/content, MEDIA-006). */
function validateAvatar(url: string | null | undefined, fallback: string | null): string | null {
  if (url === undefined) return fallback;
  if (url === null || url === '') return null;
  const value = url.trim();
  if (value.startsWith('/') || value.startsWith('https://')) return value;
  throw new ValidationError('The avatar reference is not allowed.', [
    { field: 'avatarUrl', code: 'INVALID_MEDIA_REF', message: 'Use a site path or an https URL.' }
  ]);
}

/** Masked account summary for administration lists (ADMIN-006, ADMIN-008). */
export interface AdminAccountSummary {
  readonly accountId: EntityId;
  readonly state: AccountState;
  readonly locale: string;
  readonly createdAt: string;
  readonly username: string | null;
  readonly mobileMasked: string;
}

const DEFAULT_LOCALE = 'fa';
const DEFAULT_TIME_ZONE = 'Asia/Tehran';
const SUPPORTED_LOCALES = new Set(['fa', 'en']);
const USER_AGENT_MAX_LENGTH = 200;

/** One generic failure for every unsuccessful verification (AUTH-012). */
function invalidOtp(): ValidationError {
  return new ValidationError('The code is not valid or has expired.', [
    { field: 'code', code: 'INVALID_OTP', message: 'The code is not valid or has expired.' }
  ]);
}

/** Rate-limit buckets are keyed by a hash so the raw number is never a document id. */
function bucketKey(prefix: string, value: string): string {
  return `${prefix}:${createHash('sha256').update(value).digest('hex').slice(0, 32)}`;
}

export class IdentityService {
  readonly #database: Database;
  readonly #config: AuthConfig;
  readonly #sms: SmsAdapter;
  readonly #env: Environment;
  /** Role data belongs to the admin module, so the composition root supplies this check. */
  readonly #isSuperAdmin: (accountId: EntityId) => Promise<boolean>;

  constructor(database: Database, config: AuthConfig, sms: SmsAdapter, env: Environment, isSuperAdmin: (accountId: EntityId) => Promise<boolean>) {
    this.#database = database;
    this.#config = config;
    this.#sms = sms;
    this.#env = env;
    this.#isSuperAdmin = isSuperAdmin;
  }

  get #db() {
    return this.#database.db;
  }

  async #recordSecurityEvent(
    accountId: EntityId | null,
    type: string,
    correlationId: string,
    detail: Record<string, string> = {}
  ): Promise<void> {
    await securityEvents(this.#db).insertOne({
      _id: newId(),
      accountId,
      type,
      occurredAt: utcNow(),
      correlationId,
      detail
    });
  }

  async #consume(bucket: string, value: string, limit: number): Promise<boolean> {
    return (await consumeRateLimit(this.#db, bucketKey(bucket, value), limit, this.#config.otpWindowSeconds)).allowed;
  }

  /**
   * Issues an OTP. The response is identical for known and unknown numbers.
   * AUTH-002: limited per mobile and per IP with separate buckets.
   */
  async requestOtp(input: {
    mobile: string;
    locale: string;
    ip: string;
    correlationId: string;
  }): Promise<OtpRequestResult> {
    const canonical = normalizeIranianMobile(input.mobile);
    const locale = SUPPORTED_LOCALES.has(input.locale) ? input.locale : DEFAULT_LOCALE;

    // The IP is charged first and stops here when blocked, so one blocked caller cannot
    // keep spending the quota of other people's numbers.
    const allowed =
      (await this.#consume('otp:ip', input.ip, this.#config.otpRequestsPerIp)) &&
      (await this.#consume('otp:mobile', canonical, this.#config.otpRequestsPerMobile));

    if (!allowed) {
      await this.#recordSecurityEvent(null, 'otp.rate_limited', input.correlationId, {
        mobile: maskMobile(canonical)
      });
      throw new RateLimitError('Too many code requests. Try again later.');
    }

    // Honour the resend interval before issuing another code (section 16.1).
    const now = Date.now();
    const pending = await otpChallenges(this.#db).findOne(
      { canonical, status: 'pending' },
      { sort: { createdAt: -1 } }
    );
    if (pending !== null && new Date(pending.resendAfter).getTime() > now) {
      const retryAfterSeconds = Math.ceil((new Date(pending.resendAfter).getTime() - now) / 1000);
      throw new RateLimitError(`Wait ${String(retryAfterSeconds)} seconds before requesting a new code.`);
    }

    const challengeId = newId();
    const code = generateOtpCode();

    await otpChallenges(this.#db).insertOne({
      _id: challengeId,
      canonical,
      codeHash: hashOtpCode(this.#config.secret, challengeId, code),
      status: 'pending',
      attempts: 0,
      createdAt: utcNow(),
      resendAfter: new Date(now + this.#config.otpResendSeconds * 1000).toISOString(),
      expiresAt: new Date(now + this.#config.otpTtlSeconds * 1000)
    });

    await this.#sms.send({
      recipient: canonical,
      template: SMS_TEMPLATES.otpLogin,
      locale,
      code,
      correlationId: input.correlationId
    });

    await this.#recordSecurityEvent(null, 'otp.requested', input.correlationId, {
      mobile: maskMobile(canonical)
    });

    return { resendAfterSeconds: this.#config.otpResendSeconds };
  }

  /**
   * Verifies an OTP and starts a session. A valid code authenticates exactly
   * once; invalid, expired, reused, and unknown codes fail identically (AUTH-001).
   */
  async verifyOtp(input: {
    mobile: string;
    code: string;
    ip: string;
    userAgent: string;
    correlationId: string;
  }): Promise<AuthenticatedSession> {
    const canonical = normalizeIranianMobile(input.mobile);

    // Verification attempts are limited separately from code issuance, IP first as above.
    const { otpMaxAttempts, otpRequestsPerIp, otpRequestsPerMobile } = this.#config;
    const allowed =
      (await this.#consume('otp:verify_ip', input.ip, otpRequestsPerIp * otpMaxAttempts)) &&
      (await this.#consume('otp:verify', canonical, otpRequestsPerMobile * otpMaxAttempts));
    if (!allowed) throw new RateLimitError('Too many attempts. Try again later.');

    const challenge = await otpChallenges(this.#db).findOne(
      { canonical, status: 'pending' },
      { sort: { createdAt: -1 } }
    );
    if (challenge === null) throw invalidOtp();

    if (challenge.expiresAt.getTime() <= Date.now()) {
      await otpChallenges(this.#db).updateOne({ _id: challenge._id }, { $set: { status: 'expired' } });
      throw invalidOtp();
    }

    // Claim the attempt before comparing, so parallel guesses cannot exceed the cap.
    const attempt = await otpChallenges(this.#db).updateOne(
      { _id: challenge._id, status: 'pending', attempts: { $lt: otpMaxAttempts } },
      { $inc: { attempts: 1 } }
    );
    if (attempt.matchedCount === 0) {
      await otpChallenges(this.#db).updateOne({ _id: challenge._id, status: 'pending' }, { $set: { status: 'failed' } });
      await this.#recordSecurityEvent(null, 'otp.locked', input.correlationId, {
        mobile: maskMobile(canonical)
      });
      throw invalidOtp();
    }

    const expected = hashOtpCode(this.#config.secret, challenge._id, input.code);
    if (!safeEquals(expected, challenge.codeHash)) {
      await this.#recordSecurityEvent(null, 'otp.failed', input.correlationId, {
        mobile: maskMobile(canonical)
      });
      throw invalidOtp();
    }

    // Single use: only the request that flips pending → used may proceed, so a
    // replayed code cannot authenticate twice.
    const claimed = await otpChallenges(this.#db).findOneAndUpdate(
      { _id: challenge._id, status: 'pending' },
      { $set: { status: 'used' } }
    );
    if (claimed === null) throw invalidOtp();

    const account = await this.#findOrCreateAccount(canonical, input.correlationId);
    if (account.state === 'closed') throw invalidOtp();
    if (account.state === 'suspended') {
      await this.#recordSecurityEvent(account._id, 'login.blocked_suspended', input.correlationId);
      throw new ForbiddenError('This account is suspended.');
    }

    const authenticated = await this.#createSession(account._id, input.userAgent, input.correlationId);
    const profile = await userProfiles(this.#db).findOne({ _id: account._id });

    return { ...authenticated, account, profileComplete: profile !== null };
  }

  async #findOrCreateAccount(canonical: string, correlationId: string): Promise<AccountRecord> {
    const existing = await identityMethods(this.#db).findOne({ type: 'mobile', canonical });
    if (existing !== null) {
      const account = await accounts(this.#db).findOne({ _id: existing.accountId });
      if (account === null) throw new Error(`Identity ${existing._id} has no account`);
      return account;
    }

    const accountId = newId();
    const now = utcNow();
    const record: AccountRecord = {
      _id: accountId,
      // The mobile is verified at this moment, so the account starts active.
      state: 'active',
      locale: DEFAULT_LOCALE,
      timeZone: DEFAULT_TIME_ZONE,
      createdAt: now,
      updatedAt: now,
      version: 1
    };

    const context = createRequestContext(correlationId, SYSTEM_ACTOR);
    try {
      await runUnitOfWork(this.#database, context, async (uow) => {
        await accounts(uow.db).insertOne(record, { session: uow.session });
        await identityMethods(uow.db).insertOne(
          {
            _id: newId(),
            accountId,
            type: 'mobile',
            canonical,
            verified: true,
            createdAt: now
          },
          { session: uow.session }
        );
        uow.audit({ action: 'account.registered', resourceType: 'account', resourceId: accountId });
        uow.publish({
          eventName: 'account.registered',
          eventVersion: 1,
          aggregateId: accountId,
          payload: { mobile: maskMobile(canonical) }
        });
      });
    } catch (error) {
      // A concurrent first login for the same number loses the unique-index race;
      // the winner's account is the correct one (UC-001: no duplicate account).
      const raced = await identityMethods(this.#db).findOne({ type: 'mobile', canonical });
      if (raced === null) throw error;
      const account = await accounts(this.#db).findOne({ _id: raced.accountId });
      if (account === null) throw error;
      return account;
    }

    await this.#recordSecurityEvent(accountId, 'account.registered', correlationId);
    return record;
  }

  async #createSession(
    accountId: EntityId,
    userAgent: string,
    correlationId: string
  ): Promise<{ token: string; session: SessionRecord }> {
    const token = generateSessionToken();
    const now = utcNow();
    const session: SessionRecord = {
      _id: newId(),
      accountId,
      tokenHash: hashSessionToken(this.#config.secret, token),
      createdAt: now,
      authenticatedAt: now,
      lastSeenAt: now,
      expiresAt: new Date(Date.now() + this.#config.sessionTtlHours * 3600 * 1000),
      revokedAt: null,
      userAgent: userAgent.slice(0, USER_AGENT_MAX_LENGTH)
    };

    await sessions(this.#db).insertOne(session);
    await this.#recordSecurityEvent(accountId, 'session.created', correlationId);
    return { token, session };
  }

  /** Resolves a bearer cookie to a live session. Returns null for anything unusable. */
  async resolveSession(token: string): Promise<{ session: SessionRecord; account: AccountRecord } | null> {
    const tokenHash = hashSessionToken(this.#config.secret, token);
    const session = await sessions(this.#db).findOne({ tokenHash });
    if (session === null || session.revokedAt !== null) return null;
    if (session.expiresAt.getTime() <= Date.now()) return null;

    const account = await accounts(this.#db).findOne({ _id: session.accountId });
    if (account === null || account.state === 'closed') return null;

    await sessions(this.#db).updateOne({ _id: session._id }, { $set: { lastSeenAt: utcNow() } });
    return { session, account };
  }

  async logout(sessionId: EntityId, accountId: EntityId, correlationId: string): Promise<void> {
    await sessions(this.#db).updateOne(
      { _id: sessionId, revokedAt: null },
      { $set: { revokedAt: utcNow() } }
    );
    await this.#recordSecurityEvent(accountId, 'session.logout', correlationId);
  }

  /**
   * Revokes every other session (AUTH-006). Requires recent authentication
   * because it is a security-sensitive change (AUTH-007).
   */
  async revokeOtherSessions(
    session: SessionRecord,
    correlationId: string
  ): Promise<{ revoked: number }> {
    this.#assertRecentAuth(session);
    const result = await sessions(this.#db).updateMany(
      { accountId: session.accountId, _id: { $ne: session._id }, revokedAt: null },
      { $set: { revokedAt: utcNow() } }
    );
    await this.#recordSecurityEvent(session.accountId, 'session.revoked_others', correlationId, {
      count: String(result.modifiedCount)
    });
    return { revoked: result.modifiedCount };
  }

  #assertRecentAuth(session: SessionRecord): void {
    const age = Date.now() - new Date(session.authenticatedAt).getTime();
    if (age > this.#config.recentAuthMinutes * 60 * 1000) {
      throw new UnauthenticatedError('Sign in again to complete this action.');
    }
  }

  async listSessions(accountId: EntityId): Promise<SessionRecord[]> {
    return sessions(this.#db)
      .find({ accountId, revokedAt: null })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();
  }

  async listSecurityEvents(accountId: EntityId) {
    return securityEvents(this.#db)
      .find({ accountId }, { projection: { _id: 0, accountId: 0 } })
      .sort({ occurredAt: -1 })
      .limit(50)
      .toArray();
  }

  async getProfile(accountId: EntityId): Promise<UserProfileRecord | null> {
    return userProfiles(this.#db).findOne({ _id: accountId });
  }

  /** Creates or updates the profile (FORM-003). Age and username rules apply on every write. */
  async saveProfile(
    account: AccountRecord,
    input: ProfileInput,
    correlationId: string
  ): Promise<UserProfileRecord> {
    const username = normalizeUsername(input.username);
    const displayName = validateDisplayName(input.displayName);
    assertMinimumAge(input.birthDate, new Date());

    const locale = input.locale === undefined ? account.locale : input.locale;
    if (!SUPPORTED_LOCALES.has(locale)) {
      throw new ValidationError('The language is not supported.', [
        { field: 'locale', code: 'UNSUPPORTED_LOCALE', message: 'Choose a supported language.' }
      ]);
    }
    const timeZone = validateTimeZone(input.timeZone ?? account.timeZone);

    const taken = await userProfiles(this.#db).findOne({ username, _id: { $ne: account._id } });
    if (taken !== null) {
      throw new ValidationError('That username is taken.', [
        { field: 'username', code: 'USERNAME_TAKEN', message: 'That username is already in use.' }
      ]);
    }

    const existing = await this.getProfile(account._id);
    const now = utcNow();
    const profile: UserProfileRecord = {
      _id: account._id,
      username,
      displayName,
      birthDate: input.birthDate,
      bio: (input.bio ?? existing?.bio ?? '').slice(0, 500),
      avatarUrl: validateAvatar(input.avatarUrl, existing?.avatarUrl ?? null),
      // Privacy by default: a new profile is private unless explicitly published.
      visibility: input.visibility ?? existing?.visibility ?? 'private',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };

    const context = createRequestContext(correlationId, {
      kind: 'account',
      accountId: account._id,
      roles: []
    });

    try {
      await runUnitOfWork(this.#database, context, async (uow) => {
        await userProfiles(uow.db).replaceOne({ _id: account._id }, profile, {
          upsert: true,
          session: uow.session
        });
        await accounts(uow.db).updateOne(
          { _id: account._id },
          { $set: { locale, timeZone, updatedAt: now }, $inc: { version: 1 } },
          { session: uow.session }
        );
        uow.audit({
          action: existing === null ? 'profile.created' : 'profile.updated',
          resourceType: 'account',
          resourceId: account._id,
          before: existing === null ? null : { username: existing.username, visibility: existing.visibility },
          after: { username, visibility: profile.visibility }
        });
      });
    } catch (error) {
      // The unique index is the authority on username collisions under concurrency.
      if (typeof error === 'object' && error !== null && (error as { code?: number }).code === 11000) {
        throw new ValidationError('That username is taken.', [
          { field: 'username', code: 'USERNAME_TAKEN', message: 'That username is already in use.' }
        ]);
      }
      throw error;
    }

    return profile;
  }

  /** Public player identity. A private profile is indistinguishable from a missing one (section 16.4). */
  async getPublicProfile(username: string): Promise<{ username: string; displayName: string } | null> {
    const profile = await userProfiles(this.#db).findOne({
      username: username.trim().toLowerCase(),
      visibility: 'public'
    });
    if (profile === null) return null;
    return { username: profile.username, displayName: profile.displayName };
  }

  /**
   * Public profile directory search (DRAGON-15). Returns only profiles the owner has made
   * public; a private profile is never listed (privacy by default). Optional free-text
   * matches username/display name. Paginated by username.
   */
  async searchPublicProfiles(query: { q?: string; cursor?: string; limit?: number } = {}): Promise<Page<{ username: string; displayName: string }>> {
    const limit = clampLimit(query.limit);
    const filter: Record<string, unknown> = { visibility: 'public' };
    const cursor = decodeCursor(query.cursor);
    if (cursor !== null) filter['$or'] = [{ username: { $gt: cursor.sortValue } }, { username: cursor.sortValue, _id: { $gt: cursor.id } }];
    const search = normalizeQuery(query.q);
    if (search !== null) applyTextSearch(filter, search, ['username', 'displayName']);
    const rows = await userProfiles(this.#db).find(filter).sort({ username: 1, _id: 1 }).limit(limit + 1).toArray();
    const page = toPage(rows.map((r) => ({ ...r, sortValue: r.username, id: r._id })), limit);
    return { items: page.items.map((r) => ({ username: r.username, displayName: r.displayName })), nextCursor: page.nextCursor };
  }

  /**
   * AUTH-009: invalid state transitions are rejected and the change is audited.
   * The caller supplies its own context, so the audit actor is the administrator
   * performing the action, and `emergency` marks a super-administrator action.
   */
  async transitionAccountState(
    accountId: EntityId,
    to: AccountState,
    context: RequestContext,
    reason: string,
    options: { emergency?: boolean } = {}
  ): Promise<void> {
    if (reason.trim() === '') throw new ValidationError('A reason is required.');
    const account = await accounts(this.#db).findOne({ _id: accountId });
    if (account === null) throw new NotFoundError('Unknown account.');
    // Every suspend path ends here, so a lower role cannot lock out a super administrator.
    const actorId = context.actor.accountId;
    if ((await this.#isSuperAdmin(accountId)) && (actorId === null || !(await this.#isSuperAdmin(actorId)))) {
      throw new ForbiddenError('Only a super administrator can change that account.');
    }
    // Transitioning to the current state is an idempotent no-op. This keeps a caller that
    // pairs a suspension with other state (e.g. moderation acting on a case) safely
    // retryable: a retry after a partial failure re-issues the suspend without hitting
    // the "suspended → suspended is not allowed" rule and getting stuck.
    if (account.state === to) return;
    if (!canTransition(account.state, to)) {
      throw new ValidationError(`Cannot move an account from ${account.state} to ${to}.`);
    }

    await runUnitOfWork(this.#database, context, async (uow) => {
      const result = await accounts(uow.db).updateOne(
        { _id: accountId, version: account.version },
        { $set: { state: to, updatedAt: utcNow() }, $inc: { version: 1 } },
        { session: uow.session }
      );
      // Guard the optimistic lock: a concurrent write bumped the version, so the state did
      // not change — do not emit a state_changed audit for a write that did not happen.
      if (result.matchedCount === 0) throw new ConflictError('ACCOUNT_STATE_CONFLICT', 'The account changed since it was read. Reload and retry.');
      uow.audit({
        action: 'account.state_changed',
        resourceType: 'account',
        resourceId: accountId,
        before: { state: account.state },
        after: { state: to },
        reason,
        emergency: options.emergency ?? false
      });
    });

    await this.#recordSecurityEvent(accountId, 'account.state_changed', context.correlationId, { state: to });
  }

  /**
   * Admin-facing account listing (ADMIN-006). Cursor paginated, newest first, with
   * the mobile number masked so ordinary staff never see the full value (ADMIN-008).
   */
  async listAccountsForAdmin(input: {
    limit: number;
    cursor: PageCursor | null;
    state?: AccountState;
  }): Promise<Page<AdminAccountSummary>> {
    const filter: Record<string, unknown> = {};
    if (input.state !== undefined) filter['state'] = input.state;
    if (input.cursor !== null) {
      // Stable keyset: strictly older than the last row by (createdAt, _id).
      filter['$or'] = [
        { createdAt: { $lt: input.cursor.sortValue } },
        { createdAt: input.cursor.sortValue, _id: { $lt: input.cursor.id } }
      ];
    }

    const rows = await accounts(this.#db)
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(input.limit + 1)
      .toArray();

    const ids = rows.map((row) => row._id);
    const [methods, profiles] = await Promise.all([
      identityMethods(this.#db).find({ accountId: { $in: ids }, type: 'mobile' }).toArray(),
      userProfiles(this.#db).find({ _id: { $in: ids } }).toArray()
    ]);
    const mobileByAccount = new Map(methods.map((method) => [method.accountId, method.canonical]));
    const usernameByAccount = new Map(profiles.map((profile) => [profile._id, profile.username]));

    const summaries: Array<AdminAccountSummary & { sortValue: string; id: string }> = rows.map((row) => ({
      id: row._id,
      accountId: row._id,
      state: row.state,
      locale: row.locale,
      createdAt: row.createdAt,
      username: usernameByAccount.get(row._id) ?? null,
      mobileMasked: maskMobile(mobileByAccount.get(row._id) ?? ''),
      sortValue: row.createdAt
    }));

    const page = toPage(summaries, input.limit);
    return {
      items: page.items.map(({ sortValue: _sortValue, id: _id, ...summary }) => summary),
      nextCursor: page.nextCursor
    };
  }

  /** Whether an account id exists, so administration can 404 an unknown target. */
  async accountExists(accountId: EntityId): Promise<boolean> {
    return (await accounts(this.#db).countDocuments({ _id: accountId }, { limit: 1 })) > 0;
  }

  /**
   * Resolves a mobile number to its account id, for operator tooling such as the
   * super-administrator bootstrap. Returns null when no account owns that number.
   */
  async findAccountIdByMobile(mobile: string): Promise<EntityId | null> {
    const canonical = normalizeIranianMobile(mobile);
    const method = await identityMethods(this.#db).findOne({ type: 'mobile', canonical });
    return method?.accountId ?? null;
  }

  /** Resolves a username to its account id, for cross-module lookups such as team invitations. */
  async findAccountIdByUsername(username: string): Promise<EntityId | null> {
    const profile = await userProfiles(this.#db).findOne({ username: username.trim().toLowerCase() }, { projection: { _id: 1 } });
    return profile?._id ?? null;
  }

  /**
   * Username and display name for a set of accounts, regardless of visibility.
   * For in-context views such as a team roster, where teammates already share a
   * team; never used to build a public directory.
   */
  async getIdentitySummaries(accountIds: readonly EntityId[]): Promise<Map<EntityId, { username: string; displayName: string }>> {
    if (accountIds.length === 0) return new Map();
    const profiles = await userProfiles(this.#db).find({ _id: { $in: [...accountIds] } }).toArray();
    return new Map(profiles.map((p) => [p._id, { username: p.username, displayName: p.displayName }]));
  }

  /** Like {@link getIdentitySummaries} but only for accounts whose profile is public (privacy by default). */
  async getPublicIdentities(accountIds: readonly EntityId[]): Promise<Map<EntityId, { username: string; displayName: string }>> {
    if (accountIds.length === 0) return new Map();
    const profiles = await userProfiles(this.#db).find({ _id: { $in: [...accountIds] }, visibility: 'public' }).toArray();
    return new Map(profiles.map((p) => [p._id, { username: p.username, displayName: p.displayName }]));
  }

  /** Whether a username belongs to a public profile; a private or missing profile is indistinguishable (section 16.4). */
  async isProfilePublic(username: string): Promise<boolean> {
    const profile = await userProfiles(this.#db).findOne(
      { username: username.trim().toLowerCase(), visibility: 'public' },
      { projection: { _id: 1 } }
    );
    return profile !== null;
  }

  get environment(): Environment {
    return this.#env;
  }
}
