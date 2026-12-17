# NOVA Logistics

Independent logistics & freight SaaS (part of the NOVA family; not an ERP
module). Multi-tenant companies with slug workspaces, cloud or self-hosted,
NOVA Identity SSO (client `nova-logistics`) plus local login, 11-role
server-side RBAC, and real domain logic: branches, customers/suppliers,
contracts & pricing, shipments with a validated lifecycle and public tracking
tokens, packages, transport orders, dispatch with vehicle/driver conflict
checks and stop sequencing, fleet (vehicles/maintenance/fuel/drivers),
routes/trips, warehouses & stock movements, rate cards, freight quotes
(weight/volume/distance/surcharges, Decimal), freight forwarding records
(BL/AWB/customs/Incoterms — records only, no authority submission), deliveries
with proof of delivery / fail / redeliver, returns authorization, costs &
billing, incidents & claims, approvals with thresholds/stages/history,
documents with SHA-256 integrity, notifications (email adapter), dashboards,
profitability reports (JSON/CSV), audit logs and tenant-scoped search.

- `backend/` — FastAPI + SQLAlchemy + Alembic API (PostgreSQL-ready,
  SQLite for tests). **API contract: `backend/README.md`.**
- `frontend/` — web SPA (built against the backend contract).
- `docs/` — architecture, identity-integration, cloud, self-hosted,
  security, data-ownership, integrations.
- `docker-compose.yml` + `deploy/` — self-hosted stack (Caddy → frontend/
  backend → PostgreSQL) with install/backup/restore/upgrade/rollback.

Quick start (backend): see `backend/README.md`.
Self-hosted: `deploy/install.sh <domain>` — see `docs/self-hosted.md`.

Tracking events are recorded milestones, not live GPS. License/subscription
expiry never locks company data.
