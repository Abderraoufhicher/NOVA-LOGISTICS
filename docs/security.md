# Security

- Passwords: PBKDF2-HMAC-SHA256 (200k iterations, per-user salt). Local
  sessions are HS256 JWTs signed with `JWT_SECRET`; rotate it per deployment.
- Auth endpoints are rate-limited per IP+identifier.
- Tenant isolation on every query; cross-tenant access returns 404. Driver
  accounts only see their own assigned shipments/deliveries/trips. Money
  resources (costs, billing, pricing, contracts) are read-restricted;
  the auditor role is read-only everywhere.
- Public tracking uses a high-entropy token shown once; only its SHA-256
  hash is stored, and the public response contains no tenant/customer/pricing
  data. Team invite tokens follow the same hash-only pattern.
- Document uploads are extension-allowlisted, size-limited, stored with
  SHA-256 and integrity-checked on download; downloads are tenant-scoped.
- Identity tokens are validated RS256 via JWKS with iss/aud/exp/nonce/kid
  checks; redirect URIs are exact-allowlist only.
- Audit logs record creates/updates/deletes/transitions/approvals/uploads
  per tenant (owner/admin/auditor readable).
- Secrets live only in `.env` (never committed); `.env.example` contains
  placeholders. Tracking events are recorded milestones, not live GPS, and
  forwarding records make no carrier/customs-authority submission claims.
