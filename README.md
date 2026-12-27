# Dragon Ecosystem

[![CI](https://github.com/sina7843/Dragon-Ecosystem/actions/workflows/ci.yml/badge.svg)](https://github.com/sina7843/Dragon-Ecosystem/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A bilingual (Persian and English) platform for esports news, teams and tournaments, with an internal
coin wallet and role-based administration.

![Tournament list in English](docs/images/tournaments-en.png)

<img src="docs/images/home-fa-mobile.png" alt="The Persian, right-to-left home page on a phone" width="260">

## Highlights

- **Two languages, two directions.** Every page exists in Persian (right to left) and English, with
  localized dates and numbers.
- **Competition engine.** Single and double elimination, round robin and Swiss formats, scheduling,
  results and versioned standings.
- **Ledger, not a balance field.** Coins move through balanced, append-only ledger entries. Payment
  callbacks are signed, bound to the amount, and safe to replay.
- **Separation of duties.** Finance roles need a super administrator, and nobody pays out a prize they
  approved.
- **Tested in a real browser**, in both languages and three screen sizes, against a real database.

Payments, SMS and email use mock providers. No real provider is connected.

## Stack

Vue 3, TypeScript, Vite, Fastify, MongoDB (replica set, transactions), Playwright, Docker.

## Run it

Needs Docker, and Node.js 22.12 or newer for development.

```sh
npm ci
npm run docker:up         # web on http://127.0.0.1:8080, API on http://127.0.0.1:3000
```

[docs/guides/DEMO_DATA.md](docs/guides/DEMO_DATA.md) explains how to load fictional demo data and sign in.
Never run `docker compose down -v`: it deletes the database volume. Use `npm run docker:stop`.

## Checks

```sh
npm run typecheck && npm run lint
npm test                  # unit tests, no database needed
npm run test:integration  # starts a disposable MongoDB in Docker
npm run e2e               # production build in a real browser
```

## Documentation

| | |
| --- | --- |
| [ARCHITECTURE.md](ARCHITECTURE.md) | How the parts fit together |
| [DECISIONS.md](DECISIONS.md) | Decisions and their reasons |
| [ENVIRONMENT_VARIABLES.md](ENVIRONMENT_VARIABLES.md) | Configuration |
| [RUNBOOKS.md](RUNBOOKS.md) | Operations and recovery |
| [docs/guides/](docs/guides/) | Authoring, competitions, finance, localization, metrics, domain events, CI |

## License

[MIT](LICENSE)
