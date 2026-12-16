# Forms Platform — API (`ipp_backend`)

Multi-tenant SaaS form builder and application management platform: one deployment, one database, many independent
projects (tenants) — internships, scholarships, recruitment, training, admissions, surveys, feedback — each with its own
forms, versions, schedule, branding, users, roles, master data, dashboards, notifications and data.

Node.js 20+ (tested on 24), TypeScript, Express 4, PostgreSQL 15+ (tested on 18), zod. The web app is in `../ipp_frontend`.

- Architecture, tenancy, security model, permission catalogue and API overview: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Deployment, migrations, rollback, Nginx: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)
- Audit of the previous single-programme implementation and the decisions taken: [docs/SAAS_AUDIT.md](docs/SAAS_AUDIT.md)

## Run locally

1. `npm ci`
2. `cp .env.example .env` and fill in the database and `SESSION_SECRET` (`openssl rand -base64 48`). For the tests: `.env.test` with a database **and** `DB_SCHEMA` whose names contain `test`, and
   `STORAGE_DIR=storage/test`.
3. `npm run db:create` (once; superuser password in `PGPASSWORD`) creates the role and the databases of `.env` / `.env.test`.
   The platform's tables live in the PostgreSQL schema `DB_SCHEMA` (default `forms`), created by the migrations.
4. `npm run db:migrate` then `npm run db:seed` (permission catalogue; the first Super Admin when `PLATFORM_ADMIN_EMAIL` and
   `PLATFORM_ADMIN_PASSWORD` are set). Without a password in a file: `PLATFORM_PASSWORD='…' npm run platform:admin -- you@example.com "Your Name"`.
5. `npm run dev` — API on port 5101, documentation at <http://localhost:5101/api/docs>.

Then, with the web app running (`npm run dev` in `../ipp_frontend`, port 5176):

1. Sign in at `/super-admin/login`, create a project (name, public path, first administrator). Its code (PRJ-0001,
   PRJ-0002, …) is generated.
2. The administrator accepts the invitation (without SMTP the link is shown once to the Super Admin and written to the API
   log) and signs in at `/manage/login`.
3. Build a form under **Forms**, publish it, and open its public address `/{projectSlug}` or `/{projectSlug}/{formSlug}`.
4. Submit as a candidate; review under **Applications**.

`STATIC_OTP=666666` fixes candidate OTP codes on a developer's machine (only with `NODE_ENV=development` and `APP_URL` on
localhost). Without `SMTP_HOST`, development writes e-mails to the log; tests keep them in memory; production refuses.

## Commands

| | |
|---|---|
| `npm run dev` / `build` / `start` | develop / compile to `dist` / run the compiled server |
| `npm run typecheck` · `lint` · `test` | checks; the tests run against the schema of `.env.test` |
| `npm run db:status` · `db:migrate` · `db:seed` | database (`db:migrate:prod`, `db:seed:prod` run the compiled ones) |
| `npm run platform:admin -- <email> "<name>"` | create a Super Admin or reset one's password (`PLATFORM_PASSWORD` in the environment) |
| `npm run engine:sync` · `engine:check` | copy the shared form engine to the web app / check that both copies are identical |

## Layout

```
src/config        environment (validated)          src/engine        shared, dependency-free form engine (also in the web app)
src/db            pool, tenant transactions,       src/forms         schema checks, form services, public path resolution
                  migrations, seeds                src/identity      users, invitations, projects
src/http          Api declarations, auth, errors   src/rbac          permission catalogue, access evaluation
src/modules       endpoints by area                src/applications  authorized listing query, field catalogue, dashboard config
src/notifications templates, outbox                src/jobs          background jobs (idempotent)
src/services      storage, mailer, SMS, audit      src/lib           tokens, passwords, dates, slugs, CSV/XLSX
src/people        People: who is who, People fields
```

Every endpoint is declared once with `Api` (`src/http/api.ts`): who may call it (realm, permission), what it accepts and its
handler; routes and the OpenAPI documentation come from the same declaration. Each request runs in one database transaction
in its tenant context; the answer is sent only after the commit. A change of the database is a new numbered file in
`src/db/migrations` (a migration that ran is never edited).
