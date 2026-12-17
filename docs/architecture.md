# Architecture

NOVA Logistics is an independent product in the NOVA family (not an ERP
module), with its own database, RBAC and tenant isolation.

- **Backend** (`backend/`): FastAPI + SQLAlchemy + Alembic. PostgreSQL for
  cloud/self-hosted, SQLite for tests. Core tables (`companies`, `users`,
  `audit_logs`, `document_blobs`) are explicit; each logistics resource
  (branches … notifications, plus documents/approvals/approval_configs/
  team_invites/tracking_events) is a real per-resource table with a shared
  tenant-scoped shape: `company_id`, status/code/name, Decimal money columns
  (`amount`, `total_amount`, `paid_amount`, `unit_price`, `quantity`) and a
  JSON `data` column for resource-specific attributes, merged on
  serialization. Money is always Decimal, serialized as strings.
- **Tenant isolation**: every query is scoped to the caller's `company_id`;
  cross-tenant reads/writes/references return 404/422 without leaking
  existence. Search, exports, documents and dashboard are scoped the same way.
- **RBAC** is enforced server-side per resource (write roles in
  `app/models.py`), with read-restricted money resources, a read-only
  auditor, and driver row-level scoping to own assignments.
- **Domain logic** lives in `app/main.py`: shipment lifecycle state machine,
  dispatch conflict checks + stop sequencing, freight calculation, POD/fail/
  redeliver, returns authorization, profitability aggregation, staged
  approvals, document integrity, notifications.
- **Frontend** (`frontend/`): SPA built against `backend/README.md`; in
  self-hosted mode Caddy serves it same-origin with `/api/*` proxied to the
  backend, so there is no CORS surface.
- **Hosting modes**: `cloud` (multi-tenant, subscription entitlements) and
  `self_hosted` (customer Docker/PostgreSQL, offline HMAC license with grace,
  data on customer infrastructure). See cloud.md / self-hosted.md.
