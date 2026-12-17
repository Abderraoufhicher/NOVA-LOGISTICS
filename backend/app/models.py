"""Models. Core entities explicit; logistics domain resources are real
per-resource tables built by a factory with a shared tenant-scoped shape
(money Decimal columns + JSON `data` for resource-specific attributes, merged
on serialization) — same convention as NOVA Construction / NOVA People."""
import json
from datetime import datetime, timezone
from sqlalchemy import Column, Integer, String, Text, DateTime, Numeric, LargeBinary, UniqueConstraint, Index
from .db import Base

def now():
    return datetime.now(timezone.utc)

class Company(Base):
    __tablename__ = "companies"
    id = Column(Integer, primary_key=True)
    name = Column(String(255), nullable=False)
    slug = Column(String(120), unique=True, nullable=False, index=True)
    hosting_mode = Column(String(30), default="cloud")  # cloud | self_hosted
    plan = Column(String(50), default="trial")
    entitlements = Column(Text, default='["logistics"]')
    currency = Column(String(10), default="USD")
    country = Column(String(80), default="")
    timezone = Column(String(80), default="UTC")
    license_key = Column(Text, default="")
    license_expires_at = Column(DateTime(timezone=True), nullable=True)
    settings = Column(Text, default="{}")
    status = Column(String(30), default="active")
    created_at = Column(DateTime(timezone=True), default=now)
    updated_at = Column(DateTime(timezone=True), default=now, onupdate=now)
    def entitlements_list(self):
        try: return json.loads(self.entitlements or "[]")
        except Exception: return []
    def settings_dict(self):
        try: return json.loads(self.settings or "{}")
        except Exception: return {}

class User(Base):
    __tablename__ = "users"
    __table_args__ = (UniqueConstraint("identity_iss", "identity_sub", name="uq_identity_subject"),)
    id = Column(Integer, primary_key=True)
    company_id = Column(Integer, nullable=True, index=True)  # null = pending SSO, no access
    email = Column(String(255), unique=True, nullable=False, index=True)
    name = Column(String(255), default="")
    password_hash = Column(String(512), default="")
    role = Column(String(50), default="pending")
    status = Column(String(30), default="active")  # active | pending | disabled
    driver_id = Column(Integer, nullable=True)  # linked drivers record (driver scope)
    identity_iss = Column(String(512), nullable=True)
    identity_sub = Column(String(255), nullable=True)
    created_at = Column(DateTime(timezone=True), default=now)
    updated_at = Column(DateTime(timezone=True), default=now, onupdate=now)

class AuditLog(Base):
    __tablename__ = "audit_logs"
    id = Column(Integer, primary_key=True)
    company_id = Column(Integer, nullable=True, index=True)
    user_id = Column(Integer, nullable=True)
    action = Column(String(120))
    resource = Column(String(120))
    resource_id = Column(Integer, nullable=True)
    detail = Column(Text, default="")
    created_at = Column(DateTime(timezone=True), default=now)

class DocumentBlob(Base):
    __tablename__ = "document_blobs"
    id = Column(Integer, primary_key=True)
    company_id = Column(Integer, nullable=False, index=True)
    document_id = Column(Integer, nullable=False, index=True)
    content = Column(LargeBinary, nullable=False)
    created_at = Column(DateTime(timezone=True), default=now)

# resource name -> write roles (owner/admin always allowed; auditor never writes)
_OPS = ["operations_manager"]
_DISP = ["operations_manager", "dispatcher"]
_FLEET = ["fleet_manager", "operations_manager"]
_WH = ["warehouse_manager", "operations_manager"]
_CS = ["customer_service", "operations_manager"]
_FIN = ["finance_manager", "accountant"]
RESOURCES = {
    # organization & partners
    "branches": _OPS, "departments": _OPS,
    "customers": _CS + ["finance_manager"],
    "suppliers": _OPS + ["fleet_manager", "warehouse_manager"],
    "contracts": _OPS + ["finance_manager"],
    "pricing_agreements": _OPS + ["finance_manager"],
    # shipments & transport
    "shipments": _DISP + ["customer_service"],
    "packages": _DISP + ["warehouse_manager", "customer_service"],
    "transport_orders": _DISP,
    "vehicles": _FLEET, "maintenance_records": _FLEET, "fuel_records": _FLEET + ["driver"],
    "drivers": _FLEET,
    "routes": _DISP + ["fleet_manager"], "trips": _DISP + ["fleet_manager"],
    # warehousing
    "warehouses": _WH, "stock_movements": _WH + ["dispatcher"],
    # pricing & forwarding
    "rate_cards": _OPS + ["finance_manager"],
    "quotes": _OPS + ["finance_manager", "customer_service"],
    "forwarding_records": _OPS + ["customer_service"],
    # last mile & exceptions
    "deliveries": _DISP + ["customer_service"],
    "returns": _OPS + ["customer_service", "warehouse_manager"],
    # money
    "costs": _FIN + ["operations_manager"],
    "billing_records": _FIN,
    "incidents": _DISP + ["fleet_manager", "warehouse_manager", "customer_service", "driver"],
    "claims": _OPS + ["customer_service", "finance_manager"],
    # platform
    "notifications": _OPS,
    "documents": _DISP + ["fleet_manager", "warehouse_manager", "customer_service"] + _FIN,
    "approvals": _OPS + ["finance_manager", "dispatcher", "fleet_manager", "warehouse_manager"],
    "approval_configs": _OPS,
    "team_invites": [],  # owner/admin only
    "tracking_events": _DISP + ["customer_service", "driver"],
}

# Resources whose reads are restricted (in addition to write roles).
# owner/admin always; auditor reads all (read-only).
_FIN_READ = ["finance_manager", "accountant", "operations_manager", "auditor"]
READ_RESTRICTED = {
    "costs": _FIN_READ, "billing_records": _FIN_READ,
    "pricing_agreements": _FIN_READ, "contracts": _FIN_READ + ["customer_service"],
    "rate_cards": _FIN_READ + ["customer_service", "dispatcher"],
    "claims": _FIN_READ + ["customer_service"],
    "approval_configs": _OPS + ["finance_manager", "auditor"],
    "team_invites": ["auditor"],
    "fuel_records": _FLEET + ["finance_manager", "accountant", "auditor"],
    "maintenance_records": _FLEET + ["auditor"],
}
# Driver role may generically read only these, scoped to own assignments.
DRIVER_READABLE = {"shipments", "packages", "transport_orders", "routes", "trips",
                   "deliveries", "returns", "notifications", "vehicles", "incidents",
                   "tracking_events", "documents", "fuel_records", "drivers", "warehouses",
                   "branches"}
# Resources where a driver only ever sees rows assigned to them.
DRIVER_SCOPED = {"shipments", "packages", "transport_orders", "trips", "deliveries",
                 "returns", "tracking_events"}

def _make_resource(name):
    attrs = {
        "__tablename__": name,
        "__table_args__": (Index(f"ix_{name}_company_status", "company_id", "status"),
                           UniqueConstraint("company_id", "idempotency_key", name=f"uq_{name}_idem")),
        "id": Column(Integer, primary_key=True),
        "company_id": Column(Integer, nullable=False, index=True),
        "parent_id": Column(Integer, nullable=True),
        "reference_id": Column(Integer, nullable=True),
        "assigned_user_id": Column(Integer, nullable=True),
        "status": Column(String(50), default="draft"),
        "code": Column(String(120), default=""),
        "name": Column(String(500), default=""),
        "title": Column(String(500), default=""),
        "description": Column(Text, default=""),
        "currency": Column(String(10), default=""),
        "stage": Column(String(50), default=""),
        "amount": Column(Numeric(18, 2), nullable=True),
        "total_amount": Column(Numeric(18, 2), nullable=True),
        "paid_amount": Column(Numeric(18, 2), nullable=True),
        "quantity": Column(Numeric(18, 3), nullable=True),
        "unit_price": Column(Numeric(18, 2), nullable=True),
        "idempotency_key": Column(String(255), nullable=True),
        # SHA-256 hash of a public tracking token (shipments); plaintext never stored.
        "tracking_token_hash": Column(String(64), nullable=True, index=True),
        "data": Column(Text, default="{}"),
        "created_by": Column(Integer, nullable=True),
        "created_at": Column(DateTime(timezone=True), default=now),
        "updated_at": Column(DateTime(timezone=True), default=now, onupdate=now),
    }
    return type("".join(p.title() for p in name.split("_")), (Base,), attrs)

RESOURCE_MODELS = {name: _make_resource(name) for name in RESOURCES}
