# NOVA Logistics — Frontend

React + Vite SPA (hash routing, no router dependency), Arabic default with
full RTL, complete English and French (parity enforced by tests).

## Run
```bash
npm ci
npm run dev     # http://localhost:5173
npm test        # node --test
npm run build   # production build to dist/
```
`VITE_API_BASE_URL` (build-time): empty = same-origin `/api` behind the
reverse proxy (self-hosted); set to the API origin for split cloud deploys.
Default in dev is `http://localhost:8000`.

## API contract consumed
- `GET /api/health`, `GET /api/config`
- Auth: `POST /api/auth/register` (incl. `hosting_mode: cloud|self_hosted`),
  `POST /api/auth/login`, `GET /api/auth/me`
- Generic tenant CRUD (primary): `/api/resources/{resource}` for branches,
  departments, customers, suppliers, contracts, pricing_agreements,
  shipments, packages, transport_orders, vehicles, maintenance_records,
  fuel_records, drivers, routes, trips, warehouses, stock_movements,
  rate_cards, quotes, forwarding_records, deliveries, returns, costs,
  billing_records, incidents, claims, notifications.
  `documents` / `approvals` / `users` try the generic path first, then
  `/api/documents` etc. — only on 404.
- Actions (404 falls through to the next candidate, then to a record
  update, and the user is told): dispatch assign, shipment transition +
  tracking, POD / fail / redeliver, returns authorize, quote
  calculate/convert, approvals approve/reject.
- Dashboard / profitability / reports: server endpoints first
  (`/api/dashboard`, `/api/reports/profitability`, `/api/reports/{name}`),
  otherwise computed locally from records and labelled as such.
- Public tracking: `GET /api/tracking/{code}` (fallbacks
  `/public/tracking/{code}`, `/shipments/tracking/{code}`, `/track/{code}`),
  no auth. Page: `#/track/{code}`.
- NOVA Identity SSO: `GET /api/identity/config` (fallback
  `/api/auth/sso/config`); the launch button only follows a URL the server
  returns. Callback `#/sso-callback?code=…` exchanges via
  `/api/identity/login` (fallbacks included).
- Hosting/licence: `GET /api/config`, `/api/license` (fallbacks) shown in
  Settings.

No live GPS or government customs submission is claimed anywhere in the UI;
forwarding records milestones/documents only.
