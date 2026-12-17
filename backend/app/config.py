import os

def env(name, default=""):
    return os.getenv(name, default)

DATABASE_URL = env("DATABASE_URL", "sqlite:///./nova_logistics.db")
JWT_SECRET = env("JWT_SECRET", "dev-only-change-me")
JWT_EXPIRE_MINUTES = int(env("JWT_EXPIRE_MINUTES", "10080"))
CORS_ORIGINS = [o.strip() for o in env("CORS_ORIGINS", "*").split(",") if o.strip()]
APP_ENV = env("APP_ENV", "development")
AUTH_RATE_LIMIT = int(env("AUTH_RATE_LIMIT", "30"))  # per minute per ip+identifier
MAX_UPLOAD_BYTES = int(env("MAX_UPLOAD_BYTES", str(10 * 1024 * 1024)))
LICENSE_SIGNING_SECRET = env("LICENSE_SIGNING_SECRET", "dev-license-secret")
LICENSE_GRACE_DAYS = int(env("LICENSE_GRACE_DAYS", "14"))
# Email adapter: unset SMTP_HOST => notifications are records only, email_sent=false.
SMTP_HOST = env("SMTP_HOST", "")
SMTP_PORT = int(env("SMTP_PORT", "587"))
SMTP_FROM = env("SMTP_FROM", "")

ROLES = ["owner", "admin", "operations_manager", "dispatcher", "fleet_manager",
         "warehouse_manager", "driver", "customer_service", "finance_manager",
         "accountant", "auditor"]
READ_ONLY_ROLES = {"auditor"}
ADMIN_ROLES = {"owner", "admin"}
OPS_ROLES = ["operations_manager"]
DISPATCH_ROLES = ["operations_manager", "dispatcher"]
FLEET_ROLES = ["fleet_manager"]
WAREHOUSE_ROLES = ["warehouse_manager"]
FINANCE_ROLES = ["finance_manager", "accountant"]
# Roles allowed to see money/profitability detail (plus owner/admin).
SENSITIVE_ROLES = {"finance_manager", "accountant", "auditor", "operations_manager"}

PLANS = {
    "trial": {"entitlements": ["logistics"], "limits": {"users": 5, "shipments": 100}},
    "starter": {"entitlements": ["logistics"], "limits": {"users": 15, "shipments": 1000}},
    "professional": {"entitlements": ["logistics", "reports", "api"], "limits": {"users": 50, "shipments": 10000}},
    "enterprise": {"entitlements": ["logistics", "reports", "api", "sso"], "limits": {"users": 10000, "shipments": 1000000}},
    "self_hosted": {"entitlements": ["logistics", "reports", "api", "sso"], "limits": {"users": 10000, "shipments": 1000000}},
}
RESERVED_SLUGS = {"www", "api", "admin", "app", "platform", "support", "help", "mail",
                  "billing", "auth", "login", "register", "public", "static", "nova",
                  "root", "system", "internal", "test", "demo", "dev", "staging", "prod",
                  "logistics", "tracking", "track"}

# Product-catalog entry for registration in the NOVA platform portal.
# nova-platform is a private JS API with no contract assumed here; registering
# this entry (and the Identity client) is external configuration, documented
# in docs/identity-integration.md and exposed read-only via GET /api/config.
PRODUCT_CATALOG_ENTRY = {
    "key": "nova-logistics",
    "name": "NOVA Logistics",
    "description": "Independent logistics & freight SaaS (shipments, dispatch, fleet, "
                   "warehouses, forwarding, deliveries, returns, billing).",
    "identity_client_id": "nova-logistics",
    "identity_audience": "nova-logistics",
    "oidc_scopes": ["openid", "profile", "email"],
    "entitlement": "logistics",
    "hosting_modes": ["cloud", "self_hosted"],
    "workspace_slug_pattern": "{slug}",
    "registration": "external_config",  # portal/Identity registration done by platform admin
}

def identity_config():
    """Read dynamically so deployment/tests can set env without code changes."""
    issuer = env("IDENTITY_ISSUER", "").rstrip("/")
    return {
        "issuer": issuer,
        "client_id": env("IDENTITY_CLIENT_ID", "nova-logistics"),
        "audience": env("IDENTITY_AUDIENCE", "nova-logistics"),
        "client_secret": env("IDENTITY_CLIENT_SECRET", ""),
        "jwks_url": env("IDENTITY_JWKS_URL", f"{issuer}/.well-known/jwks.json" if issuer else ""),
        "redirect_uris": [u.strip() for u in env("IDENTITY_REDIRECT_URIS", "").split(",") if u.strip()],
        "enabled": bool(issuer),
    }
