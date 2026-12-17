# NOVA Cloud hosting

In cloud mode companies register with `hosting_mode: "cloud"` and a plan
(trial/starter/professional/enterprise) whose entitlements gate access
(`logistics` entitlement required). Each company is an isolated tenant:
own users, roles, data, settings and exports; no company can see another's
records (cross-tenant access is 404).

Subscription expiry never deletes or locks data: after the grace period
writes stop, but reads, exports and backups keep working so the company can
always retrieve its data. Provisioning, DNS/TLS and email sending are
external configuration and are not claimed configured by this codebase.
