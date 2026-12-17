# NOVA Logistics backend

FastAPI + SQLAlchemy + Alembic. PostgreSQL in production/self-hosted, SQLite
for local tests. Money is `Decimal`, serialized as strings. Every domain row
carries `company_id`; all queries are tenant-scoped and cross-tenant access
returns **404** (no existence leak). Errors are `{detail}`. Auth is
`Authorization: Bearer <token>`.

## Run

```bash
python -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
DATABASE_URL=sqlite:///./nova_logistics.db .venv/bin/alembic upgrade head
.venv/bin/uvicorn app.main:app --port 8000
.venv/bin/python -m pytest tests -q
```

## Contract

- `GET /api/health` (also `/health`, `/ready`), `GET /api/config` — roles,
  resources, plans, hosting modes (`cloud|self_hosted`), Identity config and
  the `nova-logistics` product-catalog entry (portal registration is external
  configuration; no nova-platform contract is assumed).
- Auth: `POST /api/auth/register` (creates company + owner; `hosting_mode`
  `cloud|self_hosted`), `POST /api/auth/login`, `GET /api/auth/me` / `/api/me`.
  Auth endpoints are rate-limited per IP+identifier.
- Identity SSO (OIDC relying party, client `nova-logistics`):
  `GET /api/auth/sso/config` (alias `GET /api/identity/config`) returns the
  authorize URL with auth-code + PKCE S256, state and nonce; redirect URIs
  must match the exact allowlist. `POST /api/auth/sso/callback` exchanges the
  code and validates the ID token (discovery, JWKS RS256, iss/aud/exp/nonce/
  kid/signature). New `(iss, sub)` users are **pending with no company/role**
  until an owner/admin assigns them (`POST /api/users/{id}/assign`); a central
  account alone grants nothing — entitlement + this product's RBAC decide.
  `POST /api/auth/sso/logout` revokes the refresh token at Identity.
  Identity down ⇒ 503 on SSO endpoints; existing local sessions stay valid
  until expiry and local login remains available.
- Team: `GET/POST /api/users`, `GET /api/users/pending`,
  `PATCH/DELETE /api/users/{id}`, `POST /api/team-invites` (token shown once,
  SHA-256 hash stored) + `POST /api/team-invites/{id}/accept`.
  Roles: `owner, admin, operations_manager, dispatcher, fleet_manager,
  warehouse_manager, driver, customer_service, finance_manager, accountant,
  auditor` (auditor read-only; driver scoped to own assignments; costs/
  billing/pricing reads restricted to finance/operations/auditor/admin).
- Generic tenant CRUD: `GET /api/resources/{resource}` (`?q=`/`?search=`,
  `?status=`, `?limit=&offset=` → `{items, count, total}`),
  `POST /api/resources/{resource}`, `GET|PATCH|DELETE
  /api/resources/{resource}/{id}` for: branches, departments, customers,
  suppliers, contracts, pricing_agreements, shipments, packages,
  transport_orders, vehicles, maintenance_records, fuel_records, drivers,
  routes, trips, warehouses, stock_movements, rate_cards, quotes,
  forwarding_records, deliveries, returns, costs, billing_records, incidents,
  claims, notifications (plus documents, approvals, approval_configs,
  team_invites, tracking_events). Referenced `*_id` fields are validated
  against the caller's tenant. Reference codes are auto-assigned
  (`SHP-YYYY-000001`, `TO-…`, `Q-…`, `DEL-…`, `RET-…`, `BILL-…`, …).
- Shipments lifecycle (validated, also via generic PATCH):
  `draft → booked → picked_up → in_transit/at_hub → out_for_delivery →
  delivered`, with `delayed`, `held`, `customs_hold`, `exception`,
  `failed_delivery → out_for_delivery/returned`, `cancelled`. Illegal
  transitions return 409. `POST /api/shipments/{id}/transition`,
  `GET /api/shipments/{id}/tracking`, `POST /api/shipments/{id}/tracking-events`.
  Creating a shipment returns a one-time `tracking_token` (only its SHA-256
  hash is stored; rotate via `POST /api/shipments/{id}/tracking-token`).
  Public `GET /api/tracking/{token}` exposes reference/status/cities/timeline
  only — no tenant, customer or pricing data. Tracking events are recorded
  milestones, **not live GPS**.
- Dispatch: `POST /api/dispatch/assign` `{transport_order_id, vehicle_id,
  driver_id, route_id, shipment_id?, scheduled_start, scheduled_end, stops[]}`
  — rejects maintenance/out-of-service vehicles and unavailable drivers,
  overlapping vehicle/driver assignments (409), duplicate stop sequences;
  stops are sequenced 1..n; creates a trip and marks the order assigned.
- Deliveries/returns: `POST /api/deliveries/{id}/pod` (recipient required;
  signature/photo document optional; delivers linked shipment),
  `POST /api/deliveries/{id}/fail` (reason, attempt count),
  `POST /api/deliveries/{id}/redeliver`, `POST /api/returns/{id}/authorize`.
- Freight quotes: `POST /api/quotes/calculate` — volumetric weight
  `L×W×H/divisor` (default 5000), chargeable = max(actual, volumetric),
  freight = base + chargeable×rate_per_kg + distance×rate_per_km, plus fuel
  surcharge %, insurance % of declared value, handling and remote-area fees;
  all Decimal, breakdown returned and persisted as a quote.
  `POST /api/quotes/{id}/convert` creates a booked shipment + tracking token.
- Dashboard/reports: `GET /api/dashboard` (shipments by status, on-time/late,
  delayed, failed deliveries, fleet utilization, revenue/costs/profit/
  outstanding — money fields null for roles without money access),
  `GET /api/reports/profitability?group_by=shipment|customer|route|vehicle`
  and `GET /api/reports/{name}?format=json|csv` (shipments, deliveries,
  fleet, billing, costs, returns, incidents, claims, customers, trips, quotes).
- Documents: `POST /api/documents/upload` (multipart; extension allowlist,
  size limit, SHA-256 stored), `GET /api/documents/{id}/download`
  (tenant-scoped, integrity-checked), `GET /api/documents/expiring` /
  `/api/documents/expiry-alerts?days=30`.
- Approvals: creating costs/billing/claims/contracts/pricing at/above the
  configured threshold (`approval_configs` per resource, default 10000) opens
  a staged approval; `POST /api/approvals`, `POST /api/approvals/{id}/approve|reject`
  enforce the current stage role and record history; final approval marks the
  target approved.
- Notifications: generic CRUD + `POST /api/notifications/{id}/send`. Without
  SMTP configuration the email adapter reports `email_sent: false`,
  `email_status: "unconfigured"` — nothing is claimed sent.
- License: `GET /api/license`, `POST /api/license/validate|activate` — offline
  HMAC-signed license with grace period; after grace writes stop but reads,
  exports and backups keep working (**no data lock**).
- `GET /api/audit-logs` (owner/admin/auditor), `GET /api/search?q=`
  (tenant-scoped, RBAC- and driver-scope-aware), `GET|PATCH /api/company`.

Forwarding records carry BL/AWB/customs/Incoterms fields as records only; no
carrier, customs-authority or government submission is performed or claimed.
