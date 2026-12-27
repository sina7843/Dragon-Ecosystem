import type { FastifyInstance, FastifyRequest } from 'fastify';
import { NotFoundError } from '../../shared/errors.ts';
import { PERMISSIONS } from '../../shared/authz/permissions.ts';
import { createSessionGuards, requireIdentity, type IdentityService } from '../identity/index.ts';
import { requirePermission, type AuthorizationService } from '../admin/index.ts';
import type { TournamentsService } from './service.ts';
import { questionPageCount, type Locale, type TournamentRecord, type TournamentState } from './state.ts';

/**
 * Tournament HTTP surface: a public discovery side (published tournaments only)
 * and an admin authoring side gated on `tournament.manage`. Drafts, cancelled, and
 * archived tournaments are unreachable from the public routes.
 */

export interface TournamentsDeps {
  identity: IdentityService;
  authorization: AuthorizationService;
  tournaments: TournamentsService;
}

const errorResponses = {
  400: { $ref: 'ErrorResponse#' },
  401: { $ref: 'ErrorResponse#' },
  403: { $ref: 'ErrorResponse#' },
  404: { $ref: 'ErrorResponse#' },
  409: { $ref: 'ErrorResponse#' },
  422: { $ref: 'ErrorResponse#' }
} as const;

const localeQuery = { type: 'string', enum: ['fa', 'en'] } as const;

function localeOf(request: FastifyRequest): Locale {
  return (request.query as { locale?: string }).locale === 'en' ? 'en' : 'fa';
}

function adminView(t: TournamentRecord) {
  const { _id, ...rest } = t;
  return { id: _id, ...rest };
}

/** Public card: the minimal fields a discovery list or calendar cell needs. */
function publicCard(t: TournamentRecord, locale: Locale) {
  const tr = t.translations[locale];
  return {
    id: t._id,
    slug: t.slug,
    name: tr.name,
    summary: tr.summary,
    gameId: t.gameId,
    participantType: t.participantType,
    format: t.format,
    feeKind: t.fee.kind,
    startAt: t.schedule.startAt,
    endAt: t.schedule.endAt,
    capacity: t.capacity,
    coverImageUrl: t.coverImageUrl ?? null,
    // Public because a finished or cancelled event now stays readable, and a viewer has
    // to be able to tell an archived result from a live event at a glance.
    state: t.state
  };
}

/** Public detail: descriptive config, fee, and prizes — never the internal question set (TOURN-029). */
function publicDetail(t: TournamentRecord, locale: Locale) {
  const tr = t.translations[locale];
  return {
    ...publicCard(t, locale),
    locale,
    description: tr.description,
    seoTitle: tr.seoTitle,
    seoDescription: tr.seoDescription,
    rules: t.ruleProfile.text[locale],
    registration: t.registration,
    approvalMode: t.approvalMode,
    waitlistMode: t.waitlistMode,
    // Legacy records predating the field read as private.
    participantsPublic: t.participantsPublic === true,
    eligibility: t.eligibility,
    fee: t.fee,
    prizes: t.prizes,
    refundPolicy: { kind: t.refundPolicy.kind, text: t.refundPolicy.text[locale] },
    // Question prompts are the registration form (public); submitted answers stay
    // private (TOURN-029). Only prompt text/type/options are exposed, never answers.
    questions: t.questionSet.questions.map((q) => ({
      key: q.key,
      prompt: q.prompt[locale],
      type: q.type,
      required: q.required,
      options: q.options.map((o) => o[locale]),
      page: q.page ?? 1
    })),
    /** How many steps the entry form has; 1 for a form that is not paged. */
    questionPages: questionPageCount(t.questionSet),
    publishedAt: t.publishedAt
  };
}

const nullableString = { type: ['string', 'null'] } as const;
const localizedText = { type: 'object', additionalProperties: false, properties: { fa: { type: 'string' }, en: { type: 'string' } } } as const;
const tournamentTranslation = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string' },
    summary: { type: 'string' },
    description: { type: 'string' },
    seoTitle: { type: 'string' },
    seoDescription: { type: 'string' }
  }
} as const;

/**
 * Shapes only. Ranges and most allowed values stay with the service, whose 422 names the
 * offending field; the enums here are the ones it takes as given.
 */
const tournamentFields = {
  slug: { type: 'string' },
  translations: { type: 'object', additionalProperties: false, properties: { fa: tournamentTranslation, en: tournamentTranslation } },
  gameId: { type: 'string' },
  participantType: { type: 'string' },
  capacity: { type: 'number' },
  registration: { type: 'object', additionalProperties: false, properties: { opensAt: nullableString, closesAt: nullableString } },
  schedule: { type: 'object', additionalProperties: false, properties: { startAt: nullableString, endAt: nullableString } },
  format: { type: 'string' },
  ruleProfile: { type: 'object', additionalProperties: false, properties: { text: localizedText } },
  approvalMode: { type: 'string', enum: ['automatic', 'manual'] },
  waitlistMode: { type: 'string', enum: ['enabled', 'disabled'] },
  eligibility: {
    type: 'object',
    additionalProperties: false,
    properties: { minAge: { type: ['number', 'null'] }, requireCompleteProfile: { type: 'boolean' }, requireGameIdentity: { type: 'boolean' } }
  },
  questions: {
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        key: { type: 'string' },
        prompt: localizedText,
        type: { type: 'string' },
        required: { type: 'boolean' },
        options: { type: 'array', items: localizedText },
        page: { type: 'number' }
      }
    }
  },
  fee: {
    type: 'object',
    additionalProperties: false,
    properties: { kind: { type: 'string' }, tomanAmount: { type: 'number' }, dragonCoinAmount: { type: 'number' } }
  },
  refundPolicy: { type: 'object', additionalProperties: false, properties: { kind: { type: 'string' }, text: localizedText } },
  prizes: {
    type: 'object',
    additionalProperties: false,
    properties: {
      placements: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { rank: { type: 'number' }, tomanAmount: { type: 'number' }, dragonCoinAmount: { type: 'number' } }
        }
      }
    }
  },
  coverImageUrl: nullableString
} as const;

export function registerTournamentsRoutes(app: FastifyInstance, deps: TournamentsDeps): void {
  const guards = createSessionGuards(deps.identity);
  const gate = () => ({ preHandler: [guards.requireSession, requirePermission(deps.authorization, PERMISSIONS.tournamentManage)] });
  const idParam = { type: 'object', required: ['id'], additionalProperties: false, properties: { id: { type: 'string' } } };

  // --- Public discovery ---

  app.get(
    '/tournaments',
    {
      schema: {
        tags: ['tournaments'],
        summary: 'List published tournaments (upcoming first).',
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            locale: localeQuery,
            game: { type: 'string' },
            participantType: { type: 'string', enum: ['individual', 'team'] },
            format: { type: 'string' },
            // Defaults to the live directory; `completed`/`cancelled` open the archive.
            state: { type: 'string', enum: ['published', 'completed', 'cancelled'] },
            q: { type: 'string', maxLength: 100 },
            cursor: { type: 'string' },
            limit: { type: 'integer', minimum: 1, maximum: 100 }
          }
        },
        response: { 200: { type: 'object', additionalProperties: true }, 400: { $ref: 'ErrorResponse#' } }
      }
    },
    async (request) => {
      const q = request.query as { game?: string; participantType?: string; format?: string; state?: TournamentState; q?: string; cursor?: string; limit?: number };
      const locale = localeOf(request);
      const page = await deps.tournaments.listPublished({
        ...(q.game === undefined ? {} : { gameId: q.game }),
        ...(q.participantType === undefined ? {} : { participantType: q.participantType }),
        ...(q.format === undefined ? {} : { format: q.format }),
        ...(q.state === undefined ? {} : { state: q.state }),
        ...(q.q === undefined ? {} : { q: q.q, locale }),
        ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
        ...(q.limit === undefined ? {} : { limit: q.limit })
      });
      return { items: page.items.map((t) => publicCard(t, locale)), nextCursor: page.nextCursor };
    }
  );

  /**
   * Resolves tournament ids to their public slugs, in batch.
   *
   * Domain events carry ids, so anything built from them — a notification, an audit
   * entry — knows *which* tournament but cannot link to it, because the public detail
   * route is addressed by slug. Rather than teach every such surface to scan the whole
   * directory, this answers the one question they all have. It returns only tournaments
   * a visitor may already read, so it exposes nothing the detail route would not.
   */
  app.get(
    '/tournament-slugs',
    {
      schema: {
        tags: ['tournaments'],
        summary: 'Resolve tournament ids to public slugs (batch).',
        querystring: {
          type: 'object',
          required: ['ids'],
          additionalProperties: false,
          properties: { locale: localeQuery, ids: { type: 'string', maxLength: 2000 } }
        },
        response: { 200: { type: 'object', additionalProperties: true }, 400: { $ref: 'ErrorResponse#' } }
      }
    },
    async (request) => {
      const { ids } = request.query as { ids: string };
      const locale = localeOf(request);
      const wanted = [...new Set(ids.split(',').map((id) => id.trim()).filter((id) => id !== ''))].slice(0, 50);
      const found = await Promise.all(wanted.map((id) => deps.tournaments.getById(id)));
      return {
        items: found
          .filter((t): t is TournamentRecord => t !== null && deps.tournaments.isPubliclyReadable(t.state))
          .map((t) => ({ id: t._id, slug: t.slug, name: t.translations[locale].name }))
      };
    }
  );

  app.get(
    '/tournaments-calendar',
    {
      schema: {
        tags: ['tournaments'],
        summary: 'Published tournaments starting within a date range.',
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: { locale: localeQuery, from: { type: 'string' }, to: { type: 'string' } }
        },
        response: { 200: { type: 'object', additionalProperties: true }, 400: { $ref: 'ErrorResponse#' } }
      }
    },
    async (request) => {
      const { from, to } = request.query as { from: string; to: string };
      const locale = localeOf(request);
      const rows = await deps.tournaments.calendar(from, to);
      return { items: rows.map((t) => publicCard(t, locale)) };
    }
  );

  app.get(
    '/tournaments/:slug',
    {
      schema: {
        tags: ['tournaments'],
        summary: 'Public tournament detail by slug (published, completed, or cancelled). Draft/archived return 404.',
        params: { type: 'object', required: ['slug'], additionalProperties: false, properties: { slug: { type: 'string' } } },
        querystring: { type: 'object', additionalProperties: false, properties: { locale: localeQuery } },
        response: { 200: { type: 'object', additionalProperties: true }, 404: { $ref: 'ErrorResponse#' } }
      }
    },
    async (request) => {
      const t = await deps.tournaments.getPublishedBySlug((request.params as { slug: string }).slug);
      if (t === null) throw new NotFoundError();
      return publicDetail(t, localeOf(request));
    }
  );

  // --- Admin authoring ---

  app.get(
    '/admin/tournaments',
    {
      ...gate(),
      schema: {
        tags: ['tournaments'],
        summary: 'List tournaments in any state.',
        querystring: {
          type: 'object',
          additionalProperties: false,
          // `mine` narrows the list to the caller's own events (the organizer workspace).
          // It never widens access: the permission gate above already decided that.
          properties: { state: { type: 'string' }, game: { type: 'string' }, mine: { type: 'boolean' }, cursor: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 } }
        },
        response: { 200: { type: 'object', additionalProperties: true }, ...errorResponses }
      }
    },
    async (request) => {
      const q = request.query as { state?: TournamentState; game?: string; mine?: boolean; cursor?: string; limit?: number };
      const organizerId = q.mine === true ? requireIdentity(request).account._id : undefined;
      const page = await deps.tournaments.listForAdmin({
        ...(organizerId === undefined ? {} : { organizerId }),
        ...(q.state === undefined ? {} : { state: q.state }),
        ...(q.game === undefined ? {} : { gameId: q.game }),
        ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
        ...(q.limit === undefined ? {} : { limit: q.limit })
      });
      return { items: page.items.map(adminView), nextCursor: page.nextCursor };
    }
  );

  app.post(
    '/admin/tournaments',
    {
      ...gate(),
      schema: {
        tags: ['tournaments'],
        summary: 'Create a tournament draft.',
        body: { type: 'object', additionalProperties: false, required: ['gameId'], properties: tournamentFields },
        response: { 201: { type: 'object', additionalProperties: true }, ...errorResponses }
      }
    },
    async (request, reply) => {
      const record = await deps.tournaments.createDraft(request.requestContext, request.body as Parameters<TournamentsService['createDraft']>[1]);
      reply.status(201);
      return adminView(record);
    }
  );

  app.get(
    '/admin/tournaments/:id',
    { ...gate(), schema: { tags: ['tournaments'], summary: 'Full tournament for editing.', params: idParam, response: { 200: { type: 'object', additionalProperties: true }, ...errorResponses } } },
    async (request) => {
      const t = await deps.tournaments.getById((request.params as { id: string }).id);
      if (t === null) throw new NotFoundError('Unknown tournament.');
      return adminView(t);
    }
  );

  app.get(
    '/admin/tournaments/:id/preview',
    { ...gate(), schema: { tags: ['tournaments'], summary: 'Preview a tournament as it would appear publicly.', params: idParam, querystring: { type: 'object', additionalProperties: false, properties: { locale: localeQuery } }, response: { 200: { type: 'object', additionalProperties: true }, ...errorResponses } } },
    async (request) => {
      const t = await deps.tournaments.getById((request.params as { id: string }).id);
      if (t === null) throw new NotFoundError('Unknown tournament.');
      return publicDetail(t, localeOf(request));
    }
  );

  app.put(
    '/admin/tournaments/:id',
    {
      ...gate(),
      schema: {
        tags: ['tournaments'],
        summary: 'Update a draft tournament.',
        params: idParam,
        body: { type: 'object', additionalProperties: false, required: ['expectedVersion'], properties: { ...tournamentFields, expectedVersion: { type: 'integer', minimum: 1 } } },
        response: { 200: { type: 'object', additionalProperties: true }, ...errorResponses }
      }
    },
    async (request) => {
      const record = await deps.tournaments.updateDraft(
        request.requestContext,
        (request.params as { id: string }).id,
        request.body as Parameters<TournamentsService['updateDraft']>[2]
      );
      return adminView(record);
    }
  );

  app.post(
    '/admin/tournaments/:id/participants-visibility',
    {
      ...gate(),
      schema: {
        tags: ['tournaments'],
        summary: 'Show or hide the approved participant list publicly.',
        params: idParam,
        body: {
          type: 'object',
          required: ['isPublic', 'expectedVersion'],
          additionalProperties: false,
          properties: { isPublic: { type: 'boolean' }, expectedVersion: { type: 'integer', minimum: 1 } }
        },
        response: { 200: { type: 'object', additionalProperties: true }, ...errorResponses }
      }
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const body = request.body as { isPublic: boolean; expectedVersion: number };
      return adminView(await deps.tournaments.setParticipantsVisibility(request.requestContext, id, body.isPublic, body.expectedVersion));
    }
  );

  app.post(
    '/admin/tournaments/:id/transition',
    {
      ...gate(),
      schema: {
        tags: ['tournaments'],
        summary: 'Publish, cancel, or archive a tournament.',
        params: idParam,
        body: {
          type: 'object',
          required: ['to', 'reason'],
          additionalProperties: false,
          properties: { to: { type: 'string', enum: ['published', 'cancelled', 'archived'] }, reason: { type: 'string', minLength: 1, maxLength: 500 } }
        },
        response: { 200: { type: 'object', additionalProperties: true }, ...errorResponses }
      }
    },
    async (request) => {
      const { id } = request.params as { id: string };
      const body = request.body as { to: TournamentState; reason: string };
      return adminView(await deps.tournaments.transition(request.requestContext, id, body.to, body.reason));
    }
  );

  app.post(
    '/admin/tournaments/:id/clone',
    { ...gate(), schema: { tags: ['tournaments'], summary: 'Clone a tournament into a new draft.', params: idParam, response: { 201: { type: 'object', additionalProperties: true }, ...errorResponses } } },
    async (request, reply) => {
      const record = await deps.tournaments.clone(request.requestContext, (request.params as { id: string }).id);
      reply.status(201);
      return adminView(record);
    }
  );

  app.get(
    '/admin/tournaments/:id/revisions',
    { ...gate(), schema: { tags: ['tournaments'], summary: 'Version history for a tournament.', params: idParam, response: { 200: { type: 'array', items: { type: 'object', additionalProperties: true } }, ...errorResponses } } },
    async (request) => deps.tournaments.listRevisions((request.params as { id: string }).id)
  );
}
