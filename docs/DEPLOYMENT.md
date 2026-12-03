# Deployment, migrations and rollback

Nothing in this repository deploys anything by itself. These are the steps for an operator, once the release is approved.

## 1. Infrastructure

- DNS: one record for the platform domain (e.g. `forms.sumago.ai`) → load balancer / Nginx with TLS. No per-project records.
- PostgreSQL 15+ (composite `ON DELETE SET NULL (column)` needs 15). A database and an application role that is **not** a
  superuser and does not have `BYPASSRLS` (Row-Level Security must apply to it). The migrations create the schema
  `DB_SCHEMA` and its tables owned by that role.
- Object storage: a private S3 bucket (block all public access, SSE), `STORAGE_DRIVER=s3`, `AWS_REGION`, `AWS_BUCKET_NAME`;
  instance role with `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on `arn:aws:s3:::bucket/prefix/*`. Keys are
  `projects/{projectId}/…`.
- SMTP or AWS SES (SMTP interface) for e-mail; an SMS gateway only for mobile-OTP forms.
- Recommended: ClamAV (`clamd`, TCP port 3310) reachable from the API for virus scanning of uploads (`CLAMAV_HOST`; with
  `CLAMAV_REQUIRED=true` uploads are refused while it is down). Keep its signatures updated (`freshclam`).
- Branding fonts are loaded by the visitor's browser from Google Fonts (`fonts.googleapis.com`, `fonts.gstatic.com`). If a
  Content-Security-Policy is added in Nginx, allow those two hosts in `style-src` / `font-src`.

## 2. Configuration

`.env` from `.env.example` with `NODE_ENV=production`, `APP_URL=https://forms.sumago.ai`, `CORS_ORIGINS` the same origin,
real secrets (`SESSION_SECRET` 48+ chars), `TRUST_PROXY` = number of proxies, SMTP settings, `CLAMAV_*`, and optionally lower form limits
(`FORM_MAX_PAGES` ≤ 30, `FORM_MAX_FIELDS` ≤ 300). The server refuses to start with the placeholder secrets.

## 3. Release

```
# API
npm ci && npm run build
npm run db:status            # shows what is pending
npm run db:migrate:prod      # reviewable SQL files in src/db/migrations (0001–0006), each in its own transaction
npm run db:seed:prod         # permission catalogue (idempotent)
PLATFORM_PASSWORD='…' npm run platform:admin -- admin@example.com "Name"   # first Super Admin (password from the environment only)
pm2 start ecosystem.config.cjs   # or systemd; the server does not start while a migration is pending

# Web app
npm ci && npm run build      # dist/ is static
```

Jobs run inside the API process (`JOBS_ENABLED=true`); with several API processes an advisory lock lets only one run them
at a time. Rate limits are kept in process memory (one process, or put a shared limiter in front).

## 4. Nginx

```nginx
server {
  listen 443 ssl http2;
  server_name forms.sumago.ai;
  root /srv/forms/ipp_frontend/dist;
  client_max_body_size 30m;                 # largest upload (UPLOAD_MAX_MB) + form overhead
  add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
  add_header X-Content-Type-Options nosniff always;
  add_header Referrer-Policy no-referrer always;

  location /api/ {
    proxy_pass http://127.0.0.1:5101;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 120s;
  }
  location /assets/ { try_files $uri =404; expires 1y; add_header Cache-Control "public, immutable"; }
  # Every other path (/, /manage/…, /super-admin/…, /internshipprogram, /internshipprogram/feedback) is the SPA,
  # so a direct refresh works; the API decides whether a slug exists.
  location / { try_files $uri /index.html; add_header Cache-Control "no-cache"; }
}
```

## 5. Health and monitoring

`GET /api/v1/health` (process) and `GET /api/v1/health/ready` (database) for Gatus / CloudWatch. Logs are JSON lines
(pino) with a request id; tokens, passwords, codes and query strings are never logged.

## 6. Migration from the previous single-programme portal

The new platform uses its own schema; the legacy IPP tables in `public` are not read, changed or dropped by any migration
here. Legacy data migration was not part of this release (not required by the brief). Moving the old programme would mean
creating a project, rebuilding its form in the builder, and importing applications into `applications.answers` with a
one-off, reviewed script — to be planned separately, with backups, and only with approval.

## 7. Rollback

- **Code**: redeploy the previous build. The previous code does not use the `DB_SCHEMA` schema, so it is unaffected.
- **Database**: the migrations only create objects in `DB_SCHEMA`. To remove a failed fresh install (no real data yet):
  `DROP SCHEMA <DB_SCHEMA> CASCADE` — destructive, only with explicit approval and a backup.
- **Forms**: a bad form version is rolled back in the app (Versions → Publish again); published versions are never edited.
- Backups: take a database snapshot before `db:migrate:prod`; back up the bucket (versioning) and the `.env` secrets.
  Rehearse a restore into a staging database before go-live.
