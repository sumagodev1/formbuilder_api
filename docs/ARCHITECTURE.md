# Architecture

## Deployment shape

One API (`ipp_backend`) and one single-page web app (`ipp_frontend`) behind one domain (`APP_URL`, e.g.
`https://forms.sumago.ai`), one PostgreSQL database with all tenants in one schema (`DB_SCHEMA`), private object storage
(local disk or S3). No per-project DNS, Nginx or deployment.

| Path | What |
|---|---|
| `/` | Platform landing page |
| `/super-admin/…` | Platform Super Admin console (own sign-in, token audience and session table) |
| `/manage/…` | The common workspace of every project's administrators and staff |
| `/:projectSlug` | The project's default form |
| `/:projectSlug/:formSlug` | Any published form of the project |
| `/api/v1/…` | API (reserved; never a slug) |

Slugs: 2–60 lower-case letters, digits and single hyphens; no dots. Reserved project slugs: `api`, `manage`,
`super-admin`, `admin`, `login`, `assets`, `static`, … (`src/lib/slug.ts`). Project slugs are globally unique
(`project_slugs` primary key); form slugs are unique within a project (`form_slugs`). A renamed path stays as an alias that
redirects to the new one and is never given to another project or form.

## Tenancy and isolation

A **project is a tenant**. Every tenant-owned table has `project_id` and `UNIQUE (project_id, id)`; references between tenant
tables are composite foreign keys `(project_id, x_id) → (project_id, id)`, so the database refuses a row of one project
pointing to a row of another.

Defence in depth with **PostgreSQL Row-Level Security**, `FORCE`d (it applies to the table owner, i.e. the application role):

- policy: `project_id = app_project() OR app_bypass()`;
- `app_project()` / `app_bypass()` read `app.project_id` / `app.rls_bypass`, set **per transaction** with
  `set_config(…, true)` (safe with connection pooling: nothing leaks to the next request);
- `withTenant(projectId, …)` — every staff and candidate request of a project; `withSystem(…)` — the deliberate,
  reviewed cross-tenant paths only (Super Admin, sign-in across memberships, public slug resolution, background jobs);
- outside both, tenant tables look **empty** (tested in `tests/isolation-rbac.test.ts`).

The project of a request is **never** taken from the client: staff requests use the project bound to the server-side
session (`staff_sessions.project_id`, the token's `pid` must match), public requests resolve the published slug on the
server, candidate tokens are bound to their project. Records of another project answer 404, whatever id is sent.

Storage keys are tenant-scoped (`projects/{projectId}/applications/{applicationId}/…`, `…/branding/…`, `…/exports/…`) and
re-checked before every read; files are only served through short-lived HMAC-signed links to one file.

## Identities, sessions and authorization

| Realm | Identity | Token audience | Session check on every request |
|---|---|---|---|
| Super Admin | `platform_admins` (e-mail and password; no two-factor step) | `platform` | `platform_sessions` live, admin active |
| Staff | `users` (one per e-mail) + `project_memberships` | `staff` | `staff_sessions` live and bound to the project, user active, membership active, project active and not expired |
| Candidate | `candidates` (per project) | `candidate` | candidate active, `session_version` unchanged, token's project = path's project |
| Anonymous draft | resume token (256 bit, HMAC stored, expiring) | — | `X-Resume-Token` header matches the application of this form |

Passwords: bcrypt; lockout after 8 failures (15 min); generic sign-in errors; invitation and reset tokens are single-use,
HMAC-stored, short-lived; links carry tokens in the URL fragment (never sent to servers or logs).

Login flow (`/manage`): credentials → eligible memberships (active membership of an active, unexpired project) → none:
denied; one: selected; several: the selector. Switching calls `POST /manage/auth/select-project`, which re-checks the
membership and returns a token bound to the new project (the old token stops working).

### Dynamic RBAC

- Permission catalogue (`src/rbac/permissions.ts`, seeded into `permissions`): 38 actions, e.g. `forms.publish`,
  `applications.export`, `applications.view_sensitive`, `users.invite`, `roles.manage`.
- Roles are per project (`roles`, `role_permissions`); members have one or many (`membership_roles`). The built-in
  **Project Administrator** role has every permission and cannot be changed or deleted.
- Allow model: a member may do what at least one role allows; everything else is denied. Permissions are loaded from the
  database on **every request** — changes apply to open sessions at once.
- No escalation: a member who is not a Project Administrator can only create/change/assign roles whose permissions they
  hold; only Project Administrators can grant the Project Administrator role.
- Last-administrator protection; an assigned role cannot be deleted; a member with assigned applications cannot be removed.
- **Field access** per role and form: `none` / `masked` / `view` / `edit`. Default per role: `edit` with
  `applications.edit`, else `view` with `applications.view`. Sensitive fields are at most `masked` without
  `applications.view_sensitive` (an explicit level never lifts that). Across roles the highest level wins.
- **Record scope**: `ALL` or `ASSIGNED` (only applications assigned to the member).
- **Form scope** (`roles.form_ids`): a role grants its application rights for every form (`NULL`) or only for the listed
  forms. A form outside every role's scope answers 404 for its applications, dashboard, reports, progress and exports.
  Across roles the union applies: the member sees a form if any role covers it, and is limited to assigned records for
  that form only if every covering role is `ASSIGNED`.
- **Export rights per field** (`roles.export_exclude`, form → keys): a field a member may view can still be left out of
  their exports. Exports use the export level (`none` / `masked` / `view`), never more than the view level, and only with
  `applications.export`.
- One authorized query (`src/applications/query.ts`) serves the listing, counts, cards, charts, reports and exports, so a
  number always matches the rows behind it; masked or hidden fields can never be searched, filtered, sorted or grouped by.
- Field flags set in the builder: `sensitive` (masked without `applications.view_sensitive`), `listable` (may be a
  dashboard column), `searchable` (may be a search field) and `exportable` (may be exported at all). A field is offered for
  search or export only when every version that contains it allows it.

## Forms

`forms` → `form_versions` (one canonical JSON schema per version: pages → sections → fields → options/rules) → `form_fields`
(an index of every field of every version, for dashboards, exports and dependency checks).

- The **draft** version is edited with optimistic concurrency (`revision`). **Published** versions are immutable (database
  trigger). Publishing supersedes the previous version atomically; a rollback publishes an earlier schema as a new version.
- Applications are bound to the version they were started on; new applicants get the published version. A key keeps its
  type across versions (refused otherwise), so historical answers keep their meaning and labels.
- 25 field types (text … signature, location cascades, repeating groups, calculated, generated ID, decorative).
- Rules are **declarative data only** (`src/engine`): conditions (`all`/`any`/`not`, 12 operators, bounded depth and size),
  calculations (sum … age, date differences; bounded), checks per type, cross-field comparisons, uniqueness (form/project),
  eligibility rules. Regular expressions are accepted only when bounded (no nested repetition, no back-references, at most
  three unbounded repetitions, input ≤ 1000 characters). Nothing an administrator writes is executed as code.
- The same engine module runs in the browser and on the server (`npm run engine:check` proves the copies are identical).
  The server's result counts: unknown fields are refused, invalid values are not stored, answers of fields that do not
  apply (hidden pages/sections/fields, inactive fields) are dropped on every save and at submission.
- Schema checks before publishing: references, cycles, master lists, option values, safe patterns, schedule in the future,
  SMS provider for mobile OTP, and the safe size limits `FORM_MAX_PAGES` / `FORM_MAX_FIELDS` (at most 30 pages and 300
  fields).
- **Historical labels**: at submission (and at every later edit) the labels of the chosen options and master items are
  stored with the answers (`applications.answer_labels`). Renaming or deactivating an option or master item later does not
  change what submitted applications, exports and reports show; drafts keep showing current labels. While a draft is saved
  or submitted, the master items it refers to are locked `FOR SHARE`, so a concurrent deactivation cannot slip in between.
- The builder duplicates pages, sections and fields with new keys (rules inside the copy are re-pointed to the copies),
  warns before deleting a field other rules depend on, and warns before deleting an option that the published version
  offers.

### Uploads

Type is detected from the file's content (not its name) against the field's allowed types, size against the field and
`UPLOAD_MAX_MB`. With `CLAMAV_HOST` set, every upload and branding image is streamed to ClamAV (`INSTREAM`) before it is
stored: an infected file is refused (422); an unreachable scanner refuses the upload (503) only with `CLAMAV_REQUIRED=true`,
otherwise the upload is accepted and a warning is logged.

### Availability

Manual state (`DRAFT`, `PUBLISHED`, `PAUSED`, `CLOSED`, `ARCHIVED`) plus schedule (`opens_at`/`closes_at`, stored in UTC,
entered in the form's time zone) plus hard cap. Pause/close override the schedule; a target never closes a form. The same
rule (`availabilityOf`) is applied when the form is read, at every draft write and at final submission (with an optional
grace period for drafts started before the close). The cap is enforced under the form's row lock in the submit transaction.

### Final submission

One transaction: lock the form row → availability, cap, project submission limit → ownership → full applicable schema as
the rules are now (active options only), documents belong to the application, uniqueness (advisory lock per value) and
eligibility → number from the project's sequence → history, audit, outbox notification. A second submit of the same
application returns the same receipt.

## Notifications and jobs

Templates per project (optionally per form) for `WELCOME`, `DRAFT_REMINDER`, `SUBMITTED`, `FORM_OPENING`, `FORM_CLOSING`,
`STATUS_CHANGED`; only allow-listed `{{variables}}`, HTML-escaped. Events write into `notification_logs` in the transaction
of the change (unique `(project, dedupe_key, recipient)`), a worker sends with retries and back-off. Messages of a project
that is inactive or expired are not sent (marked `SKIPPED`), and its export jobs fail with "The project is not active".

Security e-mails (`USER_INVITATION`, `PASSWORD_RESET` for candidates) are project templates too, but only their wording is
configurable: the recipient is always the person concerned, and the one-time link or code is added by the server below the
text (it can never be removed or redirected by a template). Switched off, the platform's standard wording is used, so the
link or code is still delivered. Sign-in OTPs, staff password resets and Super Admin e-mails are fixed system e-mails.

Background jobs (`src/jobs/runner.ts`, one process at a time by advisory lock) find their work from the data and mark what
they did, so a restart or a missed run never sends twice: reminders, opening/closing notices, exports, the outbox,
clean-up of unreferenced uploads and expired exports/sessions.

## Appearance of public forms

The project's form branding (`projects.settings.branding`) and each form's overrides (`forms.branding`, `null` = use the
project's) carry, besides colours, pictures and texts, an appearance (`src/forms/appearance.ts`): layout (centred card,
wide card, side panel with progress / help / dates), header (gradient, solid, banner picture, minimal), header pattern
(dots, grid, wave edge, none), input style (outlined, filled, underlined), choice style (cards, classic), button shape,
corner rounding (0–24), step display (numbered stepper, chips, bar only), progress bar and highlight chips on/off,
estimated minutes, help text of the side panel (Markdown), success title, header and text colours, font. Fixed choices and
validated values only; the web app turns them into classes and CSS variables (`src/public/look.ts`,
`src/public/form-look.css`). The workspace's Form branding page edits them with a live preview drawn with the same styles.

## Platform settings

`platform_settings` (one row, Super Admins only): platform name, tagline, the three colours of the
workspace and console (main, accent, sidebar; the other shades are derived), support e-mail / phone, landing page
headline and text, a note on the sign-in pages. `GET /public/platform` is read by every page; projects' forms and websites
keep their own branding.

## Project website

Each project can show a public website at `/{projectSlug}` before its forms (`project_websites`: `enabled`, `draft`,
`published`, `revision`). The project administrators decide with one switch: **on** — visitors see the published website,
whose buttons lead to the project's forms; **off** — `/{projectSlug}` opens the default form directly, as before. The switch
can only be turned on once a version has been published (also a database CHECK).

- The website is declarative data checked against one catalogue (`src/engine/website.ts`, shared with the web app): theme
  (9 colours, heading/body font from an allow-list, text size, corner rounding, button shape, header style), header (logo,
  title lines, menu, buttons, sticky, phone action bar), up to 30 sections of 15 types (hero, text with highlights, cards,
  feature grid, facts and stages, phases, checklist with summary, icon list, steps, highlights panel, FAQ, call-to-action
  banner, text and picture, gallery, contact), footer and SEO. Each section has content fields, a design (background:
  page / soft / dark / main colour / custom colour / picture with darkening; text colour; alignment; spacing; width) and
  per-text styles (title, small heading, body: colour, size XS–4XL, weight, font, italic, capitals).
- `checkSite` refuses unknown keys, wrong types, over-long texts, too many items, invalid colours, fonts, icons, anchors and
  links (only `https:`, `http:`, `mailto:`, `tel:`, a section of the page or a form of the project). Texts are a Markdown
  subset rendered without HTML. Every picture must be an image of the same project (`project_assets`, kind `IMAGE`, PNG /
  JPEG / WEBP detected from content, virus-scanned like other uploads). Nothing an administrator enters is executed.
- Drafts are saved with optimistic concurrency (`revision`); publishing copies the saved draft; visitors never see a draft.
- Buttons resolve on the page: apply / register / login go to `/{project}/{form}` (account forms open the registration or
  sign-in screen through `#register` / `#login`), are shown as closed when the form is not open, and disappear when the form
  is not published. The form page links back to the website.
- Newer section types: latest updates (dated notices with a PDF or link, newest first), downloads (PDFs), testimonials,
  logo strip, video (YouTube / Vimeo only; a picture with a play button until the visitor presses play, then the
  privacy-enhanced player), deadline countdown (to a form's opening or closing time) and live numbers (applications
  received, seats left, target, days left). Live numbers are aggregate counts of the forms the website names; the public
  endpoint sends counts only for those forms.
- Every section and the announcement bar (a notice above the header, optionally closable) can have a from / until time;
  outside it the server does not send them to visitors at all.
- Every publication is kept (`project_website_versions`, newest 30); an earlier version can be restored into the draft.
- PDFs for websites are project assets of kind `DOCUMENT` (content-checked, virus-scanned, max 10 MB) and are always
  downloaded (`Content-Disposition: attachment` with their name), never shown inside the platform's origin.
- Permissions: `branding.view` to see the builder, `branding.edit` to change, publish or switch the website.
- Public endpoint: `GET /public/site/:projectSlug` → `{ mode: 'website', site, forms, … }` or `{ mode: 'form' }`; unknown,
  inactive and expired projects answer 404.

## API overview

| Area | Prefix | Realm |
|---|---|---|
| Super Admin | `/platform/…` (auth, dashboard, projects, project administrators: add / reset / activate / deactivate, Super Admins, audit) | platform |
| Staff sign-in | `/manage/auth/…`, `/manage/context` | staff |
| Members & roles | `/manage/members`, `/manage/roles`, `/manage/permissions` | staff + permission |
| Forms | `/manage/forms/…` (draft, publish, versions, state, slug, settings, duplicate, preview) | staff + permission |
| Master data | `/manage/masters/…` | staff + permission |
| Applications | `/manage/applications/…`, `/manage/dashboard`, `/manage/reports/group`, `/manage/progress`, `/manage/dashboard-config`, `/manage/trash/:id` | staff + permission |
| Exports | `/manage/exports/…` | staff + `applications.export` |
| Settings & branding | `/manage/settings`, `/manage/branding`, `/manage/audit` | staff + permission |
| Website | `/manage/website` (draft, publish, settings, reset, images, documents, versions, restore) | staff + `branding.view` / `branding.edit` |
| Notifications | `/manage/notifications/…` | staff + permission |
| Public website | `/public/site/:projectSlug`, `/public/platform` | public |
| Platform settings | `/platform/settings` | platform |
| Public forms | `/public/p/:projectSlug[/:formSlug]/…` (form, auth, application, files, submit) | public / candidate / resume token |
| Files | `/files/:signedLink`, `/assets/:id` | signed link / public branding |

The complete list with request schemas is generated at `/api/docs` (OpenAPI 3) from the same declarations as the routes.

## Data model (migrations `0001_platform.sql` … `0006_website_versions_documents_platform.sql`)

`0002` adds the project-wide application number sequence (`projects.next_application_seq`). `0003` adds `roles.form_ids`,
`roles.export_exclude`, `form_fields.is_searchable` / `is_exportable`, `applications.answer_labels`, and the
`USER_INVITATION` / `PASSWORD_RESET` notification events (with default templates for existing projects). `0004` removes
Super Admin two-factor authentication (drops `platform_admins.mfa_secret_enc` / `mfa_enabled` and
`platform_sessions.mfa_pending`, ending any session that was still waiting for a code). `0005` adds `project_websites`
(with Row-Level Security) and the `IMAGE` kind of `project_assets`. `0006` adds `project_website_versions` (with
Row-Level Security; existing publications become version 1), `project_assets.file_name` and the `DOCUMENT` kind, and
`platform_settings`.

`platform_admins`, `platform_sessions`, `users`, `user_tokens`, `staff_sessions`, `projects`, `project_slugs`,
`project_memberships`, `permissions`, `roles`, `role_permissions`, `membership_roles`, `master_lists`, `master_items`,
`forms`, `form_slugs`, `form_versions`, `form_fields`, `candidates`, `applications`, `application_documents`,
`application_history` (append-only), `application_assignments`, `dashboard_configurations`, `project_assets`,
`notification_templates`, `notification_logs`, `export_jobs`, `project_websites`, `audit_logs` (append-only).
