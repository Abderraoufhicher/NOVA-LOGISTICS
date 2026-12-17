# Self-hosted deployment

Customer-hosted stack: Caddy (TLS/reverse proxy) → frontend (static SPA) and
backend (FastAPI), backend → PostgreSQL (named volume, never published).

```bash
deploy/install.sh logistics.example.com   # generates .env with secrets, builds, migrates, starts
```

- `docker-compose.yml` defines db/backend/frontend/proxy with healthchecks
  and named volumes (`pgdata`, `uploads`, `caddy_data`, `caddy_config`).
- Register the first company choosing **Self-hosted** as hosting mode.
- Licensing is offline: an HMAC-signed license key
  (`POST /api/license/activate`) with a grace period
  (`LICENSE_GRACE_DAYS`). Expiry never locks data — reads/exports/backups
  always work.
- Operations: `deploy/backup.sh` (pg_dump + uploads archive + SHA-256,
  retention pruning), `deploy/restore.sh` (checksum-verified, safety backup
  first), `deploy/upgrade.sh` (backup, record last-known-good, migrate,
  health-check), `deploy/rollback.sh` (restore code and optionally data).
  Copy backups off-server and encrypt them.
- Identity SSO is optional self-hosted: set the `IDENTITY_*` variables or run
  local-login only. SMTP is optional; without it notifications are records
  with `email_sent: false`.
