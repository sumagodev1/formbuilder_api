# Current-state audit and gap matrix (before the SaaS transformation)

Audit date: 2026-11-28. Both repositories were clean on `main` (backend `73e9d9e`, frontend `24eb96f`); work happens on the
local branch `saas-platform` in each repository. Nothing has been committed or pushed.

## What existed

| Area | Existing implementation | Files |
|---|---|---|
| Stack | Node 20+/TypeScript, Express 4, raw `pg` (no ORM), zod, JWT bearer sessions, bcrypt, multer, nodemailer, SMS gateway, local/S3 storage, pino. Frontend: React 18, Vite 5, react-router 6, hand-written CSS, vitest + Testing Library. PostgreSQL 18 locally. | `ipp_backend/package.json`, `ipp_frontend/package.json` |
| Tenancy | **None.** One programme ("3 Month Internship Placement Program"), hard-coded title, Marathi/English labels, Sumago branding. | `src/program/constants.ts`, `src/components/ui.tsx` |
| Staff auth | `panel_users` with a fixed `ADMIN`/`VIEWER` role, `/manage/login`. No projects, no memberships, no custom roles, no permission catalogue. Session revocation only by password change. | `src/http/auth.ts`, `src/modules/panel/users.*` |
| Super admin | **None** (an external system "Sarthi" did the officers' approvals). | `src/program/link/*` |
| Form engine | One fixed form with 3 steps: steps 1–2 from `program_fields` (fixed keys such as `aadhaar_number`, `district_id`, `caste_id`), step 3 = documents from `program_documents`. Hard-coded conditional rules (`disability_status`, `grading_type`). No pages/sections hierarchy, no versions: every change applies to all existing drafts. | `src/program/form.ts`, `src/program/masters.ts`, migrations `0001`–`0007` |
| Validation | Declarative rule list (good, partly reused as an idea) **plus admin-written JavaScript functions run in a QuickJS sandbox** — conflicts with "never execute admin-provided JavaScript". | `src/program/validation.ts`, `src/program/sandbox.ts` |
| Master data | Hard-coded geography tables (`states`, `districts`, `talukas`, `centres`) and `program_options` by "kind". | `src/modules/masters/*` |
| Candidate flow | Student sign-up with mobile OTP, 3 steps, draft saving, documents, Aadhaar encryption + blind index, one final submission, registration number. | `src/modules/student/*` |
| Admin views | Tracking list with fixed columns/filters, batches, approvals tied to the internship (Auditor → batch → divisional officer → COEP → head office). | `src/modules/panel/*` |
| Public URLs | Single SPA, no slugs; `/` redirects to a static landing page edited by a CMS module. | `ipp_frontend/index.html`, `src/modules/cms/*` |
| Audit | Append-only `audit_logs` (good, reused as a pattern). | `src/services/audit.ts` |
| Tests | Backend: vitest + supertest against a real test database. Frontend: 37 files / 524 tests, all passing at the start. | `tests/**` |

## Decisions

| Requirement (CLAUDE.md) | Current | Decision | Migration impact |
|---|---|---|---|
| Projects as tenants, path slugs | none | **New**: `projects`, `project_slugs` (aliases), `form_slugs` | new schema |
| Super Admin | none | **New** separate realm `/super-admin`, own table `platform_admins`, own token audience (two-factor authentication was built, then removed at the owner's request) | new |
| Common login + memberships | `panel_users` + fixed role | **Replace**: global `users`, `project_memberships`, server-side `staff_sessions` with active project, project switch | old table untouched (legacy schema) |
| Dynamic RBAC | ADMIN/VIEWER | **Replace**: `permissions` catalogue, project `roles`, `role_permissions`, `membership_roles`, field access + record scope per role | new |
| Tenant isolation | n/a | **New**: `project_id` on every tenant table, composite FKs `(project_id, id)`, PostgreSQL RLS with `FORCE ROW LEVEL SECURITY`, tenant context per transaction | new |
| Builder hierarchy & versions | fixed steps, no versions | **Replace**: `forms` → `form_versions` (immutable JSON snapshot: pages → sections → fields → options/rules) + `form_fields` index per version | new |
| Rule engine | hard-coded + sandboxed JS | **Replace** with a declarative, bounded engine shared by backend and frontend (`src/engine`); JS sandbox and `quickjs-emscripten` removed | dependency removed |
| Master data | geography tables | **Replace** with generic `master_lists`/`master_items` (parent/child) | new |
| Candidate auth | mobile OTP accounts | **Replace**: per form `ANONYMOUS` (resume token), `ACCOUNT` (email+password), `OTP_EMAIL`, `OTP_MOBILE` (SMS provider reused) | new |
| Uploads | local/S3 driver | **Reuse** the storage driver, new tenant-scoped keys `projects/{projectId}/…`, signed short-lived links | keys change |
| Dashboard, listing, export | fixed list, ZIP | **Replace**: `dashboard_configurations`, dynamic columns/filters/cards/charts, CSV/XLSX export jobs | new |
| Notifications | fixed e-mails | **Replace**: `notification_templates`, `notification_logs` outbox with retries/dedup | new |
| Batches, Sarthi link, Aadhaar, CMS landing, legacy import | internship-specific | **Remove** (conflicts with "no project-specific code") | code removed; legacy tables left untouched |
| Infrastructure (Api declaration, error shape, logger, migration runner, pool, storage, mailer transport, rate limits) | good | **Reuse** with changes | — |

The legacy tables stay untouched in the `public` schema of the existing local databases; the new platform lives in its own
PostgreSQL schema (`DB_SCHEMA`, default `forms`), so nothing was dropped or truncated. A fresh database works the same way.
