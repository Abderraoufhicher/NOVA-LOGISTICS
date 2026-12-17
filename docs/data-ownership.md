# Data ownership

- Cloud: each company's data is isolated by tenant; the company can export
  its records at any time (reports JSON/CSV). Subscription/license expiry
  never deletes or locks data — after grace, writes stop but reads, exports
  and backups continue.
- Self-hosted: all data lives on the customer's own infrastructure
  (PostgreSQL + uploads volumes). Backups are standard `pg_dump` archives
  the customer controls; restore/rollback scripts are included.
- No company data is shared with other tenants, and a NOVA Identity central
  account by itself grants no access to any company's logistics data.
