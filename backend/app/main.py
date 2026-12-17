"""NOVA Logistics API — independent logistics & freight SaaS.

REST /api/* JSON, Bearer token auth, errors {detail}. Money is Decimal,
serialized as strings. Tenant isolation: every domain row carries company_id
and every query is scoped to the caller's company; cross-tenant access is 404.
RBAC is enforced server-side. Generic tenant CRUD lives under
/api/resources/{resource}. No GPS/live-tracking claims: tracking events are
manually/system recorded milestones. Forwarding fields (BL/AWB/customs/
Incoterms) are records only — no authority/carrier submission is claimed.
See backend/README.md for the full contract."""
import csv, hashlib, io, json, re, secrets, smtplib, time
from collections import defaultdict
from datetime import datetime, timezone, timedelta, date
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from email.message import EmailMessage
from urllib.parse import urlencode

from fastapi import FastAPI, APIRouter, Depends, HTTPException, Request, UploadFile, File, Form
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import PlainTextResponse, Response
from sqlalchemy.orm import Session

from .config import (ROLES, READ_ONLY_ROLES, ADMIN_ROLES, SENSITIVE_ROLES, PLANS,
                     RESERVED_SLUGS, CORS_ORIGINS, AUTH_RATE_LIMIT, MAX_UPLOAD_BYTES,
                     LICENSE_GRACE_DAYS, SMTP_HOST, SMTP_PORT, SMTP_FROM,
                     PRODUCT_CATALOG_ENTRY, identity_config)
from .db import get_db, Base, engine
from .models import (Company, User, AuditLog, DocumentBlob, RESOURCES, RESOURCE_MODELS,
                     READ_RESTRICTED, DRIVER_READABLE, DRIVER_SCOPED)
from .security import hash_password, verify_password, create_jwt, decode_jwt, pkce_pair, verify_license
from . import identity as idp

app = FastAPI(title="NOVA Logistics API", version="1.0.0")
app.add_middleware(CORSMiddleware, allow_origins=CORS_ORIGINS, allow_credentials=True,
                   allow_methods=["*"], allow_headers=["*"])
router = APIRouter(prefix="/api")

COLUMN_FIELDS = {"parent_id", "reference_id", "assigned_user_id", "status",
                 "code", "name", "title", "description", "currency", "stage", "amount",
                 "total_amount", "paid_amount", "quantity", "unit_price", "idempotency_key"}
MONEY_FIELDS = {"amount", "total_amount", "paid_amount", "unit_price"}
# Secrets never serialized back.
HIDDEN_KEYS = {"tracking_token_hash", "invite_token_hash", "token_hash", "password", "password_hash"}
# Approvable resources: amount at/above threshold (config or default) opens an approval.
APPROVABLE = {"costs": ["finance_manager"], "billing_records": ["finance_manager"],
              "claims": ["operations_manager", "finance_manager"],
              "contracts": ["operations_manager"], "pricing_agreements": ["finance_manager"]}
DEFAULT_APPROVAL_THRESHOLD = Decimal("10000")
REFERENCE_PREFIX = {"shipments": "SHP", "transport_orders": "TO", "quotes": "Q",
                    "deliveries": "DEL", "returns": "RET", "billing_records": "BILL",
                    "trips": "TRIP", "packages": "PKG", "claims": "CLM", "incidents": "INC"}
# Shipment lifecycle: validated transitions (terminal: delivered/returned/cancelled).
SHIPMENT_TRANSITIONS = {
    "draft": {"booked", "cancelled"},
    "booked": {"picked_up", "held", "cancelled"},
    "picked_up": {"in_transit", "at_hub", "held", "exception"},
    "at_hub": {"in_transit", "out_for_delivery", "held", "exception"},
    "in_transit": {"at_hub", "out_for_delivery", "delayed", "held", "exception", "customs_hold"},
    "customs_hold": {"in_transit", "held", "exception"},
    "delayed": {"in_transit", "at_hub", "out_for_delivery", "exception"},
    "held": {"booked", "picked_up", "in_transit", "cancelled"},
    "exception": {"in_transit", "at_hub", "held", "returned", "cancelled"},
    "out_for_delivery": {"delivered", "failed_delivery", "exception"},
    "failed_delivery": {"out_for_delivery", "returned", "at_hub"},
    "delivered": set(), "returned": set(), "cancelled": set(),
}
_rate = defaultdict(list)

def D(v, default="0"):
    try:
        return Decimal(str(v)) if v is not None and v != "" else Decimal(default)
    except (InvalidOperation, ValueError):
        raise HTTPException(422, f"Invalid decimal value: {v!r}")

def money(v):
    return str(D(v).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))

def data_of(obj):
    try: return json.loads(obj.data or "{}")
    except Exception: return {}

def set_data(obj, data):
    obj.data = json.dumps(data, default=str)

def audit(db, user, action, resource, rid=None, detail=""):
    db.add(AuditLog(company_id=getattr(user, "company_id", None), user_id=getattr(user, "id", None),
                    action=action, resource=resource, resource_id=rid, detail=str(detail)[:500]))

def serialize(obj, user=None):
    if obj is None: return None
    out = {k: v for k, v in data_of(obj).items() if k not in HIDDEN_KEYS}
    for f in ["id", "company_id", "parent_id", "reference_id", "assigned_user_id",
              "status", "code", "name", "title", "description", "currency", "stage",
              "idempotency_key", "created_by"]:
        out[f] = getattr(obj, f)
    for f in MONEY_FIELDS | {"quantity"}:
        v = getattr(obj, f)
        out[f] = str(v) if v is not None else None
    out["created_at"] = obj.created_at.isoformat() if obj.created_at else None
    out["updated_at"] = obj.updated_at.isoformat() if obj.updated_at else None
    return out

def company_out(c):
    return {"id": c.id, "name": c.name, "slug": c.slug, "hosting_mode": c.hosting_mode,
            "plan": c.plan, "entitlements": c.entitlements_list(), "currency": c.currency,
            "country": c.country, "timezone": c.timezone, "status": c.status,
            "settings": c.settings_dict(),
            "license_expires_at": c.license_expires_at.isoformat() if c.license_expires_at else None,
            "license_status": license_status(c)}

def user_out(u, company=None):
    return {"id": u.id, "email": u.email, "name": u.name, "role": u.role, "status": u.status,
            "company_id": u.company_id, "driver_id": u.driver_id,
            "company": company_out(company) if company else None}

def license_status(c):
    if not c.license_expires_at:
        return "active" if c.hosting_mode == "cloud" else "unlicensed"
    exp = c.license_expires_at
    if exp.tzinfo is None: exp = exp.replace(tzinfo=timezone.utc)
    now = datetime.now(timezone.utc)
    if now <= exp: return "active"
    if now <= exp + timedelta(days=LICENSE_GRACE_DAYS): return "grace"
    return "expired"

def auth_payload(user, company):
    token = create_jwt(user.id, user.company_id, user.role)
    return {"token": token, "access_token": token, "token_type": "bearer",
            "user": user_out(user, company),
            "company": company_out(company) if company else None}

# ---------- auth deps ----------
def current_user(request: Request, db: Session = Depends(get_db)):
    auth = request.headers.get("authorization", "")
    if not auth.lower().startswith("bearer "):
        raise HTTPException(401, "Missing bearer token")
    payload = decode_jwt(auth[7:].strip())
    if not payload:
        raise HTTPException(401, "Invalid or expired token")
    user = db.query(User).filter(User.id == int(payload["sub"])).first()
    if not user or user.status == "disabled":
        raise HTTPException(401, "User not found or disabled")
    return user

def require_company(user=Depends(current_user), db: Session = Depends(get_db)):
    if not user.company_id or user.status == "pending":
        raise HTTPException(403, "Account is pending: no company assigned. An administrator must assign a company and role.")
    company = db.query(Company).filter(Company.id == user.company_id).first()
    if not company:
        raise HTTPException(403, "Company not found")
    if "logistics" not in company.entitlements_list():
        raise HTTPException(403, "Company plan does not include the logistics entitlement")
    return user

def get_company(db, user):
    return db.query(Company).filter(Company.id == user.company_id).first()

def check_license_write(db, user):
    # No data lock: reads/exports/backups always work; only writes stop after grace.
    c = get_company(db, user)
    if c and license_status(c) == "expired":
        raise HTTPException(403, "License expired beyond grace period; writes are blocked but data remains readable and exportable")

def rate_limit(request: Request, identifier: str):
    key = f"{request.client.host if request.client else '?'}:{(identifier or '').lower()}"
    now = time.time()
    _rate[key] = [t for t in _rate[key] if now - t < 60]
    if len(_rate[key]) >= AUTH_RATE_LIMIT:
        raise HTTPException(429, "Too many authentication attempts; try again later")
    _rate[key].append(now)

# ---------- RBAC / scoping ----------
def can_read(user, resource):
    if user.role in ADMIN_ROLES:
        return True
    if resource in READ_RESTRICTED:
        return user.role in READ_RESTRICTED[resource]
    if user.role == "driver":
        return resource in DRIVER_READABLE
    return user.role in ROLES

def require_read(user, resource):
    if not can_read(user, resource):
        raise HTTPException(403, f"Role {user.role} cannot read {resource}")

def can_write(user, resource):
    if user.role in READ_ONLY_ROLES:
        return False
    if user.role in ADMIN_ROLES:
        return True
    return user.role in RESOURCES.get(resource, [])

def require_write(user, resource):
    if not can_write(user, resource):
        raise HTTPException(403, f"Role {user.role} cannot write {resource}")

def driver_owns(user, obj):
    d = data_of(obj)
    return (obj.assigned_user_id == user.id or
            (user.driver_id and d.get("driver_id") == user.driver_id))

def scope_query(db, user, resource, q):
    model = RESOURCE_MODELS[resource]
    q = q.filter(model.company_id == user.company_id)
    if resource == "notifications" and user.role == "driver":
        q = q.filter(model.assigned_user_id == user.id)
    return q

def visible(user, resource, obj):
    """Driver row-level scope on top of tenant scope."""
    if user.role == "driver" and resource in DRIVER_SCOPED:
        return driver_owns(user, obj)
    return True

def get_obj(db, user, resource, rid, check_read=True):
    if check_read:
        require_read(user, resource)
    model = RESOURCE_MODELS[resource]
    obj = scope_query(db, user, resource, db.query(model)).filter(model.id == rid).first()
    if not obj or not visible(user, resource, obj):
        raise HTTPException(404, f"{resource[:-1]} not found")
    return obj

def all_objs(db, user, resource):
    rows = scope_query(db, user, resource, db.query(RESOURCE_MODELS[resource])).all()
    return [r for r in rows if visible(user, resource, r)]

def find_tenant(db, user, resource, rid):
    if not rid:
        return None
    model = RESOURCE_MODELS[resource]
    return db.query(model).filter(model.company_id == user.company_id, model.id == rid).first()

REF_MAP = {"customer_id": "customers", "supplier_id": "suppliers", "branch_id": "branches",
           "department_id": "departments", "contract_id": "contracts",
           "pricing_agreement_id": "pricing_agreements", "shipment_id": "shipments",
           "package_id": "packages", "transport_order_id": "transport_orders",
           "vehicle_id": "vehicles", "driver_id": "drivers", "route_id": "routes",
           "trip_id": "trips", "warehouse_id": "warehouses", "rate_card_id": "rate_cards",
           "quote_id": "quotes", "forwarding_record_id": "forwarding_records",
           "delivery_id": "deliveries", "return_id": "returns", "claim_id": "claims",
           "incident_id": "incidents", "document_id": "documents",
           "origin_warehouse_id": "warehouses", "destination_warehouse_id": "warehouses",
           "origin_branch_id": "branches", "destination_branch_id": "branches"}

def _validate_refs(db, user, resource, cols, data):
    """Cross-tenant references are rejected (no existence leak beyond the id given)."""
    for key, res in REF_MAP.items():
        rid = data.get(key)
        if rid and not find_tenant(db, user, res, rid):
            raise HTTPException(422, f"Referenced {res[:-1]} {rid} not found in this company")

def split_payload(payload):
    cols, data = {}, {}
    for k, v in (payload or {}).items():
        if k in ("id", "company_id", "created_by", "created_at", "updated_at",
                 "tracking_token_hash", "tracking_token"):
            continue
        if k in COLUMN_FIELDS:
            cols[k] = D(v) if k in MONEY_FIELDS | {"quantity"} and v is not None else v
        else:
            data[k] = v
    return cols, data

def _raw_create(db, user, resource, payload):
    model = RESOURCE_MODELS[resource]
    cols, data = split_payload(payload)
    if cols.get("idempotency_key"):
        ex = db.query(model).filter(model.company_id == user.company_id,
                                    model.idempotency_key == cols["idempotency_key"]).first()
        if ex: return ex
    obj = model(company_id=user.company_id, created_by=user.id,
                data=json.dumps(data, default=str), **cols)
    db.add(obj); db.flush()
    _assign_reference(db, user, resource, obj)
    return obj

def _assign_reference(db, user, resource, obj):
    if resource in REFERENCE_PREFIX and not obj.code:
        obj.code = f"{REFERENCE_PREFIX[resource]}-{datetime.now(timezone.utc).year}-{obj.id:06d}"
        db.flush()

def notify(db, user, title, body="", assigned_user_id=None):
    """Notification record; email adapter is unconfigured unless SMTP_* is set."""
    return _raw_create(db, user, "notifications",
                       {"title": title, "name": title, "description": body, "status": "unread",
                        "assigned_user_id": assigned_user_id,
                        "email_sent": False,
                        "email_status": "queued" if SMTP_HOST else "unconfigured"})

def send_email(to, subject, body):
    """Returns (sent, status). Unconfigured SMTP => (False, 'unconfigured')."""
    if not SMTP_HOST or not SMTP_FROM:
        return False, "unconfigured"
    try:
        msg = EmailMessage()
        msg["From"], msg["To"], msg["Subject"] = SMTP_FROM, to, subject
        msg.set_content(body)
        with smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=10) as s:
            s.send_message(msg)
        return True, "sent"
    except Exception as e:
        return False, f"error: {e}"

def _ensure_approval(db, user, resource, obj):
    for a in all_objs(db, user, "approvals"):
        d = data_of(a)
        if d.get("resource_type") == resource and d.get("resource_id") == obj.id and a.status == "pending":
            return a
    amount = D(obj.total_amount or obj.amount or 0)
    stages, threshold = None, DEFAULT_APPROVAL_THRESHOLD
    for cfg in all_objs(db, user, "approval_configs"):
        d = data_of(cfg)
        if d.get("resource_type") == resource:
            threshold = D(d.get("threshold_amount", threshold))
            if amount >= threshold:
                stages = d.get("stages") or stages
    if amount < threshold and not stages:
        return None
    if not stages:
        stages = list(APPROVABLE.get(resource, ["operations_manager"]))
    return _raw_create(db, user, "approvals",
                       {"status": "pending", "title": f"Approve {resource} #{obj.id}",
                        "amount": str(amount), "resource_type": resource, "resource_id": obj.id,
                        "threshold_amount": str(threshold),
                        "stages": stages, "current_stage": 0, "history": []})

def record_tracking_event(db, user, shipment, status, location="", note="", commit=False):
    ev = _raw_create(db, user, "tracking_events",
                     {"status": status, "name": status, "shipment_id": shipment.id,
                      "shipment_code": shipment.code, "location": location, "note": note,
                      "occurred_at": datetime.now(timezone.utc).isoformat()})
    return ev

def create_obj(db, user, resource, payload, commit=True):
    model = RESOURCE_MODELS[resource]
    cols, data = split_payload(payload)
    if cols.get("idempotency_key"):
        existing = db.query(model).filter(model.company_id == user.company_id,
                                          model.idempotency_key == cols["idempotency_key"]).first()
        if existing:
            return existing, False
    _validate_refs(db, user, resource, cols, data)
    if resource == "shipments":
        status = cols.get("status") or "draft"
        if status not in SHIPMENT_TRANSITIONS:
            raise HTTPException(422, f"Invalid shipment status {status!r}")
        cols["status"] = status
    obj = model(company_id=user.company_id, created_by=user.id,
                data=json.dumps(data, default=str), **cols)
    db.add(obj); db.flush()
    _assign_reference(db, user, resource, obj)
    audit(db, user, "create", resource, obj.id)
    if resource == "shipments":
        record_tracking_event(db, user, obj, obj.status,
                              location=data.get("origin_city", ""), note="Shipment created")
    if resource in APPROVABLE and obj.status not in ("approved", "cancelled", "rejected"):
        _ensure_approval(db, user, resource, obj)
    if commit: db.commit(); db.refresh(obj)
    return obj, True

def parse_date(v):
    if isinstance(v, date) and not isinstance(v, datetime):
        return v
    try:
        return date.fromisoformat(str(v)[:10])
    except Exception:
        raise HTTPException(422, f"Invalid date: {v!r}")

def parse_dt(v):
    if isinstance(v, datetime):
        dt = v
    else:
        try:
            dt = datetime.fromisoformat(str(v).replace("Z", "+00:00"))
        except Exception:
            raise HTTPException(422, f"Invalid datetime: {v!r}")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt

# ---------- health / config ----------
@app.get("/health")
def health_root(): return {"status": "ok", "service": "nova-logistics"}
@app.get("/ready")
def ready(db: Session = Depends(get_db)):
    db.execute(__import__("sqlalchemy").text("SELECT 1"))
    return {"status": "ready"}
@router.get("/health")
def health(): return {"status": "ok", "service": "nova-logistics"}

@router.get("/config")
def public_config():
    cfg = identity_config()
    return {"service": "nova-logistics", "roles": ROLES, "resources": sorted(RESOURCES),
            "plans": PLANS, "hosting_modes": ["cloud", "self_hosted"],
            "shipment_statuses": sorted(SHIPMENT_TRANSITIONS),
            "identity": {"enabled": cfg["enabled"], "client_id": cfg["client_id"],
                         "audience": cfg["audience"], "issuer": cfg["issuer"] or None,
                         "redirect_uris": cfg["redirect_uris"]},
            "email": {"configured": bool(SMTP_HOST and SMTP_FROM)},
            "product_catalog_entry": {**PRODUCT_CATALOG_ENTRY,
                                      "redirect_uris": cfg["redirect_uris"]},
            "platform_note": "nova-platform is a private JS API; no contract is assumed. "
                             "Registering the product catalog entry and the nova-logistics "
                             "Identity client in the portal is external configuration."}

# ---------- auth (local) ----------
def slugify(s):
    return re.sub(r"[^a-z0-9]+", "-", (s or "").lower()).strip("-")[:80]

@router.post("/auth/register", status_code=201)
def register(payload: dict, request: Request, db: Session = Depends(get_db)):
    rate_limit(request, payload.get("email", ""))
    email = (payload.get("email") or "").strip().lower()
    password = payload.get("password") or ""
    company_name = payload.get("company_name") or payload.get("company") or ""
    if not email or len(password) < 8 or not company_name:
        raise HTTPException(422, "email, password (>=8 chars) and company_name are required")
    if db.query(User).filter(User.email == email).first():
        raise HTTPException(409, "Email already registered")
    hosting = payload.get("hosting_mode", "cloud")
    if hosting not in ("cloud", "self_hosted"):
        raise HTTPException(422, "hosting_mode must be cloud or self_hosted")
    slug = slugify(payload.get("slug") or company_name)
    if not slug or slug in RESERVED_SLUGS:
        raise HTTPException(422, "Invalid or reserved slug")
    if db.query(Company).filter(Company.slug == slug).first():
        raise HTTPException(409, "Slug already taken")
    plan = payload.get("plan") or ("self_hosted" if hosting == "self_hosted" else "trial")
    if plan not in PLANS: raise HTTPException(422, "Unknown plan")
    settings = {"approval_threshold_amount": "10000", "volumetric_divisor": "5000"}
    if isinstance(payload.get("settings"), dict):
        settings.update(payload["settings"])
    company = Company(name=company_name, slug=slug, hosting_mode=hosting, plan=plan,
                      entitlements=json.dumps(PLANS[plan]["entitlements"]),
                      currency=payload.get("currency", "USD"), country=payload.get("country", ""),
                      timezone=payload.get("timezone", "UTC"), settings=json.dumps(settings))
    db.add(company); db.flush()
    user = User(company_id=company.id, email=email, name=payload.get("name", ""),
                password_hash=hash_password(password), role="owner", status="active")
    db.add(user); db.flush()
    audit(db, user, "register", "companies", company.id)
    db.commit(); db.refresh(user)
    return auth_payload(user, company)

@router.post("/auth/login")
def login(payload: dict, request: Request, db: Session = Depends(get_db)):
    email = (payload.get("email") or "").strip().lower()
    rate_limit(request, email)
    user = db.query(User).filter(User.email == email).first()
    if not user or not user.password_hash or not verify_password(payload.get("password") or "", user.password_hash):
        raise HTTPException(401, "Incorrect email or password")
    if user.status == "disabled":
        raise HTTPException(403, "Account disabled")
    company = get_company(db, user) if user.company_id else None
    return auth_payload(user, company)

# ---------- NOVA Identity SSO (OIDC relying party, client nova-logistics) ----------
@router.get("/auth/sso/config")
@router.get("/identity/config")
def sso_config(redirect_uri: str = ""):
    cfg = identity_config()
    if not cfg["enabled"]:
        return {"enabled": False, "client_id": cfg["client_id"], "audience": cfg["audience"],
                "issuer": None, "authorize_url": None, "launch_url": None,
                "message": "NOVA Identity not configured; local login remains available"}
    if redirect_uri and cfg["redirect_uris"] and redirect_uri not in cfg["redirect_uris"]:
        raise HTTPException(400, "redirect_uri is not in the allowlist")
    if cfg["redirect_uris"] and not redirect_uri:
        redirect_uri = cfg["redirect_uris"][0]
    try:
        doc = idp.discovery(cfg)
    except idp.IdentityUnavailable as e:
        raise HTTPException(503, str(e))
    verifier, challenge = pkce_pair()
    state, nonce = secrets.token_urlsafe(24), secrets.token_urlsafe(24)
    params = {"response_type": "code", "client_id": cfg["client_id"], "redirect_uri": redirect_uri,
              "scope": "openid profile email", "state": state, "nonce": nonce,
              "code_challenge": challenge, "code_challenge_method": "S256",
              "audience": cfg["audience"]}
    authorize_url = f"{doc['authorization_endpoint']}?{urlencode(params)}"
    return {"enabled": True, "issuer": cfg["issuer"], "client_id": cfg["client_id"],
            "audience": cfg["audience"], "jwks_url": cfg["jwks_url"],
            "authorize_url": authorize_url, "launch_url": authorize_url,
            "code_verifier": verifier, "code_challenge": challenge,
            "code_challenge_method": "S256", "state": state, "nonce": nonce,
            "redirect_uri": redirect_uri}

@router.post("/auth/sso/callback")
def sso_callback(payload: dict, request: Request, db: Session = Depends(get_db)):
    cfg = identity_config()
    if not cfg["enabled"]:
        raise HTTPException(503, "NOVA Identity is not configured; use local login")
    rate_limit(request, "sso")
    redirect_uri = payload.get("redirect_uri") or ""
    if cfg["redirect_uris"] and redirect_uri not in cfg["redirect_uris"]:
        raise HTTPException(400, "redirect_uri is not in the allowlist")
    if not payload.get("code") or not payload.get("code_verifier"):
        raise HTTPException(422, "code and code_verifier are required")
    try:
        tokens = idp.exchange_code(payload["code"], payload["code_verifier"], redirect_uri, cfg)
        id_token = tokens.get("id_token") or tokens.get("access_token")
        if not id_token:
            raise idp.IdentityInvalid("Identity returned no ID token")
        claims = idp.validate_rs256(id_token, cfg, expected_nonce=payload.get("nonce") or payload.get("expected_nonce"))
        if tokens.get("access_token") and tokens["access_token"] != id_token and tokens["access_token"].count(".") == 2:
            idp.validate_rs256(tokens["access_token"], cfg)
    except idp.IdentityUnavailable as e:
        raise HTTPException(503, f"{e}. Existing local sessions remain valid until expiry; local login is available.")
    except idp.IdentityInvalid as e:
        raise HTTPException(401, str(e))
    iss, sub = claims["iss"], str(claims["sub"])
    user = db.query(User).filter(User.identity_iss == iss, User.identity_sub == sub).first()
    if not user:
        email = (claims.get("email") or f"{sub}@identity.invalid").lower()
        existing = db.query(User).filter(User.email == email).first()
        if existing and claims.get("email_verified"):
            existing.identity_iss, existing.identity_sub = iss, sub
            user = existing
        else:
            # NEVER auto-grant: new SSO users are pending with no company/role.
            # A central account alone grants no access; own RBAC + entitlement decide.
            if existing:
                email = f"{sub}@identity.invalid"
            user = User(company_id=None, email=email, name=claims.get("name", ""),
                        password_hash="", role="pending", status="pending",
                        identity_iss=iss, identity_sub=sub)
            db.add(user)
        db.commit(); db.refresh(user)
    if user.status == "disabled":
        raise HTTPException(403, "Account disabled")
    company = get_company(db, user) if user.company_id else None
    if company and "logistics" not in company.entitlements_list():
        raise HTTPException(403, "Company plan does not include the logistics entitlement")
    out = auth_payload(user, company)
    out.update({"pending": user.company_id is None,
                "identity_refresh_token": tokens.get("refresh_token")})
    return out

@router.post("/auth/sso/logout")
def sso_logout(payload: dict):
    cfg = identity_config()
    token = payload.get("refresh_token") or payload.get("token") or ""
    if not cfg["enabled"] or not token:
        return {"revoked": False, "local_only": True,
                "message": "Local session discarded by client; no Identity revocation performed"}
    try:
        idp.revoke(token, cfg)
    except idp.IdentityUnavailable as e:
        raise HTTPException(503, str(e))
    except idp.IdentityInvalid as e:
        raise HTTPException(401, str(e))
    return {"revoked": True, "local_only": False}

@router.get("/me")
@router.get("/auth/me")
def me(user=Depends(current_user), db: Session = Depends(get_db)):
    company = get_company(db, user) if user.company_id else None
    return {**user_out(user, company), "roles": ROLES, "pending": user.company_id is None}

# ---------- company / license / users ----------
@router.get("/company")
def company(user=Depends(require_company), db: Session = Depends(get_db)):
    return company_out(get_company(db, user))

@router.patch("/company")
def update_company(payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    if user.role not in ADMIN_ROLES:
        raise HTTPException(403, "Only owner/admin can update company settings")
    check_license_write(db, user)
    c = get_company(db, user)
    for f in ("name", "currency", "country", "timezone", "hosting_mode"):
        if f in payload:
            if f == "hosting_mode" and payload[f] not in ("cloud", "self_hosted"):
                raise HTTPException(422, "hosting_mode must be cloud or self_hosted")
            setattr(c, f, payload[f])
    if "settings" in payload:
        merged = c.settings_dict(); merged.update(payload["settings"] or {})
        c.settings = json.dumps(merged)
    audit(db, user, "update", "companies", c.id); db.commit()
    return company_out(c)

@router.get("/license")
def license_info(user=Depends(require_company), db: Session = Depends(get_db)):
    c = get_company(db, user)
    return {"hosting_mode": c.hosting_mode, "plan": c.plan, "entitlements": c.entitlements_list(),
            "status": license_status(c), "grace_days": LICENSE_GRACE_DAYS,
            "data_lock": False,
            "expires_at": c.license_expires_at.isoformat() if c.license_expires_at else None}

@router.post("/license/validate")
def license_validate(payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    claims = verify_license(payload.get("license_key") or "")
    if not claims:
        raise HTTPException(400, "Invalid license signature")
    return {"valid": True, "claims": claims}

@router.post("/license/activate")
def license_activate(payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    if user.role not in ADMIN_ROLES:
        raise HTTPException(403, "Only owner/admin can activate a license")
    claims = verify_license(payload.get("license_key") or "")
    if not claims:
        raise HTTPException(400, "Invalid license signature")
    c = get_company(db, user)
    if claims.get("slug") and claims["slug"] != c.slug:
        raise HTTPException(400, "License was issued for a different company slug")
    c.license_key = payload["license_key"]
    if claims.get("plan") in PLANS: c.plan = claims["plan"]
    if claims.get("entitlements"): c.entitlements = json.dumps(claims["entitlements"])
    if claims.get("expires_at"):
        c.license_expires_at = parse_dt(claims["expires_at"])
    audit(db, user, "activate", "licenses", c.id); db.commit()
    return license_info(user, db)

@router.get("/users")
def list_users(user=Depends(require_company), db: Session = Depends(get_db)):
    if user.role not in ADMIN_ROLES and user.role != "auditor":
        raise HTTPException(403, "Only owner/admin/auditor can list users")
    return [user_out(u) for u in db.query(User).filter(User.company_id == user.company_id).all()]

@router.get("/users/pending")
def pending_users(user=Depends(require_company), db: Session = Depends(get_db)):
    if user.role not in ADMIN_ROLES:
        raise HTTPException(403, "Only owner/admin can view pending users")
    return [user_out(u) for u in db.query(User).filter(User.company_id.is_(None),
                                                       User.status == "pending").all()]

@router.post("/users", status_code=201)
def create_user(payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    if user.role not in ADMIN_ROLES:
        raise HTTPException(403, "Only owner/admin can create users")
    check_license_write(db, user)
    email = (payload.get("email") or "").strip().lower()
    role = payload.get("role", "dispatcher")
    if role not in ROLES: raise HTTPException(422, f"role must be one of {ROLES}")
    if not email or len(payload.get("password") or "") < 8:
        raise HTTPException(422, "email and password (>=8 chars) are required")
    if db.query(User).filter(User.email == email).first():
        raise HTTPException(409, "Email already registered")
    driver_id = payload.get("driver_id")
    if driver_id and not find_tenant(db, user, "drivers", driver_id):
        raise HTTPException(422, "Referenced driver not found in this company")
    u = User(company_id=user.company_id, email=email, name=payload.get("name", ""),
             password_hash=hash_password(payload["password"]), role=role, status="active",
             driver_id=driver_id)
    db.add(u); db.flush()
    audit(db, user, "create", "users", u.id, role); db.commit(); db.refresh(u)
    return user_out(u)

@router.post("/users/{uid}/assign")
def assign_pending_user(uid: int, payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    """Assign a pending SSO user to the admin's company with an explicit role."""
    if user.role not in ADMIN_ROLES:
        raise HTTPException(403, "Only owner/admin can assign pending users")
    role = payload.get("role", "dispatcher")
    if role not in ROLES: raise HTTPException(422, f"role must be one of {ROLES}")
    u = db.query(User).filter(User.id == uid, User.company_id.is_(None)).first()
    if not u: raise HTTPException(404, "pending user not found")
    if payload.get("driver_id") and not find_tenant(db, user, "drivers", payload["driver_id"]):
        raise HTTPException(422, "Referenced driver not found in this company")
    u.company_id, u.role, u.status = user.company_id, role, "active"
    if payload.get("driver_id"): u.driver_id = payload["driver_id"]
    audit(db, user, "assign", "users", u.id, role); db.commit()
    return user_out(u, get_company(db, user))

@router.patch("/users/{uid}")
def update_user(uid: int, payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    if user.role not in ADMIN_ROLES:
        raise HTTPException(403, "Only owner/admin can update users")
    u = db.query(User).filter(User.id == uid, User.company_id == user.company_id).first()
    if not u: raise HTTPException(404, "user not found")
    if "role" in payload:
        if payload["role"] not in ROLES: raise HTTPException(422, "Invalid role")
        u.role = payload["role"]
    for f in ("name", "status", "driver_id"):
        if f in payload: setattr(u, f, payload[f])
    audit(db, user, "update", "users", u.id); db.commit()
    return user_out(u)

@router.delete("/users/{uid}")
def delete_user(uid: int, user=Depends(require_company), db: Session = Depends(get_db)):
    if user.role not in ADMIN_ROLES:
        raise HTTPException(403, "Only owner/admin can delete users")
    u = db.query(User).filter(User.id == uid, User.company_id == user.company_id).first()
    if not u: raise HTTPException(404, "user not found")
    if u.id == user.id: raise HTTPException(422, "Cannot delete yourself")
    audit(db, user, "delete", "users", u.id); db.delete(u); db.commit()
    return {"deleted": True, "id": uid}

# ---------- team invites ----------
@router.post("/team-invites", status_code=201)
def create_invite(payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    if user.role not in ADMIN_ROLES:
        raise HTTPException(403, "Only owner/admin can invite team members")
    check_license_write(db, user)
    email = (payload.get("email") or "").strip().lower()
    role = payload.get("role", "dispatcher")
    if not email: raise HTTPException(422, "email is required")
    if role not in ROLES: raise HTTPException(422, f"role must be one of {ROLES}")
    token = secrets.token_urlsafe(32)
    invite = _raw_create(db, user, "team_invites",
                         {"name": email, "email": email, "role": role, "status": "pending",
                          "invite_token_hash": hashlib.sha256(token.encode()).hexdigest(),
                          "expires_at": (datetime.now(timezone.utc) + timedelta(days=7)).isoformat()})
    audit(db, user, "invite", "team_invites", invite.id, email); db.commit(); db.refresh(invite)
    out = serialize(invite, user); out["invite_token"] = token  # shown once; hash stored
    out["email_sent"] = False
    return out

@router.post("/team-invites/{invite_id}/accept")
def accept_invite(invite_id: int, payload: dict, db: Session = Depends(get_db)):
    model = RESOURCE_MODELS["team_invites"]
    invite = db.query(model).filter(model.id == invite_id).first()
    if not invite: raise HTTPException(404, "invite not found")
    d = data_of(invite)
    token = payload.get("token") or payload.get("invite_token") or ""
    if invite.status != "pending" or not token or \
            hashlib.sha256(token.encode()).hexdigest() != d.get("invite_token_hash"):
        raise HTTPException(400, "Invalid or already-used invite")
    if d.get("expires_at") and parse_dt(d["expires_at"]) < datetime.now(timezone.utc):
        raise HTTPException(400, "Invite expired")
    email = (payload.get("email") or d.get("email") or "").strip().lower()
    if email != (d.get("email") or "").lower():
        raise HTTPException(400, "Invite was issued for a different email")
    if len(payload.get("password") or "") < 8:
        raise HTTPException(422, "password (>=8 chars) is required")
    if db.query(User).filter(User.email == email).first():
        raise HTTPException(409, "Email already registered")
    u = User(company_id=invite.company_id, email=email, name=payload.get("name", ""),
             password_hash=hash_password(payload["password"]),
             role=d.get("role", "dispatcher"), status="active")
    db.add(u); invite.status = "accepted"; db.flush()
    audit(db, u, "accept_invite", "team_invites", invite.id)
    db.commit(); db.refresh(u)
    company = db.query(Company).filter(Company.id == u.company_id).first()
    return auth_payload(u, company)

@router.get("/audit-logs")
def audit_logs(user=Depends(require_company), db: Session = Depends(get_db)):
    if user.role not in ADMIN_ROLES and user.role != "auditor":
        raise HTTPException(403, "Only owner/admin/auditor can read audit logs")
    rows = (db.query(AuditLog).filter(AuditLog.company_id == user.company_id)
            .order_by(AuditLog.id.desc()).limit(500).all())
    return [{"id": r.id, "company_id": r.company_id, "user_id": r.user_id, "action": r.action,
             "resource": r.resource, "resource_id": r.resource_id, "detail": r.detail,
             "created_at": r.created_at.isoformat() if r.created_at else None} for r in rows]

# ---------- dashboard / search ----------
def _sum(rows, field="total_amount"):
    return sum((D(getattr(r, field) or r.amount or 0) for r in rows), Decimal("0"))

@router.get("/dashboard")
def dashboard(user=Depends(require_company), db: Session = Depends(get_db)):
    shipments = all_objs(db, user, "shipments")
    by_status = defaultdict(int)
    for s in shipments: by_status[s.status] += 1
    now = datetime.now(timezone.utc)
    delivered = [s for s in shipments if s.status == "delivered"]
    on_time = late = 0
    for s in delivered:
        d = data_of(s)
        if d.get("promised_at") and d.get("delivered_at"):
            if parse_dt(d["delivered_at"]) <= parse_dt(d["promised_at"]): on_time += 1
            else: late += 1
    delayed = [s for s in shipments if s.status == "delayed" or
               (s.status not in ("delivered", "cancelled", "returned") and
                data_of(s).get("promised_at") and parse_dt(data_of(s)["promised_at"]) < now)]
    deliveries = all_objs(db, user, "deliveries")
    failed = [x for x in deliveries if x.status in ("failed", "failed_delivery")] + \
             [s for s in shipments if s.status == "failed_delivery"]
    vehicles = all_objs(db, user, "vehicles")
    in_use = [v for v in vehicles if v.status in ("in_use", "on_trip", "assigned")]
    can_money = user.role in ADMIN_ROLES or user.role in SENSITIVE_ROLES
    billing = all_objs(db, user, "billing_records") if can_money else []
    costs = all_objs(db, user, "costs") if can_money else []
    revenue = _sum([b for b in billing if b.status not in ("cancelled", "void")])
    cost_total = _sum([c for c in costs if c.status not in ("cancelled", "void")])
    outstanding = sum((D(b.total_amount or b.amount or 0) - D(b.paid_amount or 0)
                       for b in billing if b.status not in ("paid", "cancelled", "void")), Decimal("0"))
    return {
        "shipments_total": len(shipments), "shipments_by_status": dict(by_status),
        "delivered": len(delivered), "on_time": on_time, "late": late,
        "on_time_rate": (str((Decimal(on_time) * 100 / Decimal(on_time + late)).quantize(Decimal("0.1")))
                         if (on_time + late) else None),
        "delayed": len(delayed), "failed_deliveries": len(failed),
        "vehicles_total": len(vehicles), "vehicles_in_use": len(in_use),
        "fleet_utilization_percent": (str((Decimal(len(in_use)) * 100 / Decimal(len(vehicles))).quantize(Decimal("0.1")))
                                      if vehicles else "0.0"),
        "drivers_total": len(all_objs(db, user, "drivers")),
        "customers_total": len(all_objs(db, user, "customers")),
        "open_transport_orders": len([t for t in all_objs(db, user, "transport_orders")
                                      if t.status not in ("completed", "cancelled")]),
        "revenue": money(revenue) if can_money else None,
        "costs": money(cost_total) if can_money else None,
        "profit": money(revenue - cost_total) if can_money else None,
        "outstanding": money(outstanding) if can_money else None,
        "currency": get_company(db, user).currency,
    }

@router.get("/search")
def search(q: str = "", user=Depends(require_company), db: Session = Depends(get_db)):
    ql = (q or "").strip().lower()
    results = []
    if not ql:
        return {"query": q, "results": []}
    for resource in sorted(RESOURCES):
        if not can_read(user, resource):
            continue
        for obj in all_objs(db, user, resource):
            hay = " ".join(str(x or "") for x in
                           (obj.code, obj.name, obj.title, obj.description, obj.status)).lower()
            hay += " " + json.dumps({k: v for k, v in data_of(obj).items()
                                     if k not in HIDDEN_KEYS}, default=str).lower()
            if ql in hay:
                results.append({"resource": resource, "id": obj.id, "code": obj.code,
                                "name": obj.name or obj.title, "status": obj.status})
                if len(results) >= 100:
                    return {"query": q, "results": results}
    return {"query": q, "results": results}

# ---------- dispatch ----------
def _window(data):
    start = parse_dt(data["scheduled_start"]) if data.get("scheduled_start") else None
    end = parse_dt(data["scheduled_end"]) if data.get("scheduled_end") else None
    if start and end and end <= start:
        raise HTTPException(422, "scheduled_end must be after scheduled_start")
    return start, end

def _overlaps(a_start, a_end, b_start, b_end):
    if not (a_start and a_end and b_start and b_end):
        return True  # unknown window: treat same-resource assignment as conflict
    return a_start < b_end and b_start < a_end

@router.post("/dispatch/assign", status_code=201)
def dispatch_assign(payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    require_write(user, "trips"); check_license_write(db, user)
    order = get_obj(db, user, "transport_orders", payload.get("transport_order_id"), check_read=False) \
        if payload.get("transport_order_id") else None
    vehicle = find_tenant(db, user, "vehicles", payload.get("vehicle_id"))
    driver = find_tenant(db, user, "drivers", payload.get("driver_id"))
    route = find_tenant(db, user, "routes", payload.get("route_id"))
    shipment = find_tenant(db, user, "shipments", payload.get("shipment_id")) \
        if payload.get("shipment_id") else None
    if payload.get("vehicle_id") and not vehicle: raise HTTPException(404, "vehicle not found")
    if payload.get("driver_id") and not driver: raise HTTPException(404, "driver not found")
    if payload.get("route_id") and not route: raise HTTPException(404, "route not found")
    if payload.get("shipment_id") and not shipment: raise HTTPException(404, "shipment not found")
    if not vehicle or not driver:
        raise HTTPException(422, "vehicle_id and driver_id are required")
    if vehicle.status in ("maintenance", "out_of_service", "retired"):
        raise HTTPException(409, f"Vehicle is {vehicle.status} and cannot be dispatched")
    if driver.status in ("unavailable", "on_leave", "suspended", "inactive"):
        raise HTTPException(409, f"Driver is {driver.status} and cannot be dispatched")
    start, end = _window(payload)
    for trip in all_objs(db, user, "trips"):
        if trip.status in ("cancelled", "completed"):
            continue
        d = data_of(trip)
        if d.get("vehicle_id") == vehicle.id or d.get("driver_id") == driver.id:
            t_start, t_end = _window(d)
            if _overlaps(start, end, t_start, t_end):
                who = "vehicle" if d.get("vehicle_id") == vehicle.id else "driver"
                raise HTTPException(409, f"{who} already assigned to trip {trip.code or trip.id} in that window")
    stops_in = payload.get("stops") or []
    seqs = [s.get("sequence") for s in stops_in if isinstance(s, dict) and s.get("sequence") is not None]
    if len(seqs) != len(set(seqs)):
        raise HTTPException(422, "Stop sequences must be unique")
    stops = []
    for i, s in enumerate(sorted(stops_in, key=lambda x: x.get("sequence", 10**9))):
        if not isinstance(s, dict): raise HTTPException(422, "stops must be objects")
        stops.append({**s, "sequence": s.get("sequence", i + 1)})
    stops.sort(key=lambda x: x["sequence"])
    for i, s in enumerate(stops):  # normalize to 1..n preserving order
        s["sequence"] = i + 1
    trip, _ = create_obj(db, user, "trips",
                         {"status": "assigned", "name": payload.get("name") or f"Trip {vehicle.code or vehicle.id}",
                          "transport_order_id": order.id if order else None,
                          "shipment_id": shipment.id if shipment else None,
                          "vehicle_id": vehicle.id, "driver_id": driver.id,
                          "route_id": route.id if route else None,
                          "scheduled_start": payload.get("scheduled_start"),
                          "scheduled_end": payload.get("scheduled_end"), "stops": stops},
                         commit=False)
    if order:
        order.status = "assigned"
        od = data_of(order); od.update({"vehicle_id": vehicle.id, "driver_id": driver.id,
                                        "route_id": route.id if route else od.get("route_id"),
                                        "trip_id": trip.id})
        set_data(order, od)
    vehicle.status = "assigned"
    audit(db, user, "dispatch_assign", "trips", trip.id)
    db.commit(); db.refresh(trip)
    return {"trip": serialize(trip, user),
            "transport_order": serialize(order, user) if order else None,
            "stops": stops}

# ---------- shipments: lifecycle, tracking, public token ----------
def _transition_shipment(db, user, shipment, new_status, location="", note=""):
    if new_status not in SHIPMENT_TRANSITIONS:
        raise HTTPException(422, f"Invalid shipment status {new_status!r}")
    allowed = SHIPMENT_TRANSITIONS.get(shipment.status, set())
    if new_status != shipment.status and new_status not in allowed:
        raise HTTPException(409, f"Cannot transition shipment from {shipment.status} to {new_status}; "
                                 f"allowed: {sorted(allowed)}")
    shipment.status = new_status
    d = data_of(shipment)
    if new_status == "delivered" and not d.get("delivered_at"):
        d["delivered_at"] = datetime.now(timezone.utc).isoformat()
    set_data(shipment, d)
    record_tracking_event(db, user, shipment, new_status, location=location, note=note)
    audit(db, user, "transition", "shipments", shipment.id, new_status)

@router.post("/shipments/{sid}/transition")
def shipment_transition(sid: int, payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    require_write(user, "shipments"); check_license_write(db, user)
    shipment = get_obj(db, user, "shipments", sid, check_read=False)
    _transition_shipment(db, user, shipment, payload.get("status") or "",
                         payload.get("location", ""), payload.get("note", ""))
    db.commit(); db.refresh(shipment)
    return serialize(shipment, user)

@router.get("/shipments/{sid}/tracking")
def shipment_tracking(sid: int, user=Depends(require_company), db: Session = Depends(get_db)):
    shipment = get_obj(db, user, "shipments", sid)
    events = [e for e in all_objs(db, user, "tracking_events")
              if data_of(e).get("shipment_id") == shipment.id]
    events.sort(key=lambda e: e.id)
    return {"shipment": serialize(shipment, user),
            "events": [serialize(e, user) for e in events]}

@router.post("/shipments/{sid}/tracking-events", status_code=201)
def add_tracking_event(sid: int, payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    require_write(user, "tracking_events"); check_license_write(db, user)
    shipment = get_obj(db, user, "shipments", sid, check_read=False)
    status = payload.get("status") or shipment.status
    if payload.get("status") and payload["status"] != shipment.status:
        _transition_shipment(db, user, shipment, status, payload.get("location", ""), payload.get("note", ""))
        db.commit()
        events = [e for e in all_objs(db, user, "tracking_events")
                  if data_of(e).get("shipment_id") == shipment.id]
        return serialize(events[-1], user)
    ev = record_tracking_event(db, user, shipment, status,
                               payload.get("location", ""), payload.get("note", ""))
    audit(db, user, "create", "tracking_events", ev.id)
    db.commit(); db.refresh(ev)
    return serialize(ev, user)

@router.post("/shipments/{sid}/tracking-token")
def rotate_tracking_token(sid: int, user=Depends(require_company), db: Session = Depends(get_db)):
    require_write(user, "shipments"); check_license_write(db, user)
    shipment = get_obj(db, user, "shipments", sid, check_read=False)
    token = secrets.token_urlsafe(32)
    shipment.tracking_token_hash = hashlib.sha256(token.encode()).hexdigest()
    audit(db, user, "rotate_tracking_token", "shipments", shipment.id)
    db.commit()
    return {"shipment_id": shipment.id, "code": shipment.code, "tracking_token": token,
            "tracking_path": f"/api/tracking/{token}"}

@router.get("/tracking/{token}")
def public_tracking(token: str, db: Session = Depends(get_db)):
    """Public, token-only: no tenant/customer/pricing data is exposed."""
    digest = hashlib.sha256(token.encode()).hexdigest()
    model = RESOURCE_MODELS["shipments"]
    shipment = db.query(model).filter(model.tracking_token_hash == digest).first()
    if not shipment:
        raise HTTPException(404, "Tracking reference not found")
    emodel = RESOURCE_MODELS["tracking_events"]
    events = (db.query(emodel).filter(emodel.company_id == shipment.company_id)
              .order_by(emodel.id).all())
    timeline = [{"status": e.status, "location": data_of(e).get("location", ""),
                 "note": data_of(e).get("note", ""),
                 "occurred_at": data_of(e).get("occurred_at") or
                 (e.created_at.isoformat() if e.created_at else None)}
                for e in events if data_of(e).get("shipment_id") == shipment.id]
    d = data_of(shipment)
    return {"reference": shipment.code, "status": shipment.status,
            "origin_city": d.get("origin_city", ""), "destination_city": d.get("destination_city", ""),
            "promised_at": d.get("promised_at"), "delivered_at": d.get("delivered_at"),
            "events": timeline}

# ---------- deliveries: POD / fail / redeliver; returns ----------
@router.post("/deliveries/{did}/pod")
def record_pod(did: int, payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    if user.role not in ADMIN_ROLES and user.role not in ("operations_manager", "dispatcher", "driver", "customer_service"):
        raise HTTPException(403, f"Role {user.role} cannot record proof of delivery")
    check_license_write(db, user)
    delivery = get_obj(db, user, "deliveries", did, check_read=False)
    if not (payload.get("recipient_name") or "").strip():
        raise HTTPException(422, "recipient_name is required for proof of delivery")
    if payload.get("photo_document_id") and not find_tenant(db, user, "documents", payload["photo_document_id"]):
        raise HTTPException(422, "Referenced document not found in this company")
    d = data_of(delivery)
    d.update({"pod_recipient_name": payload["recipient_name"],
              "pod_signature": payload.get("signature", ""),
              "pod_photo_document_id": payload.get("photo_document_id"),
              "pod_notes": payload.get("notes", ""),
              "delivered_at": payload.get("delivered_at") or datetime.now(timezone.utc).isoformat()})
    set_data(delivery, d); delivery.status = "delivered"
    shipment = find_tenant(db, user, "shipments", d.get("shipment_id"))
    if shipment and shipment.status == "out_for_delivery":
        _transition_shipment(db, user, shipment, "delivered", note="Proof of delivery recorded")
        sd = data_of(shipment); sd["delivered_at"] = d["delivered_at"]; set_data(shipment, sd)
    audit(db, user, "pod", "deliveries", delivery.id)
    db.commit(); db.refresh(delivery)
    return serialize(delivery, user)

@router.post("/deliveries/{did}/fail")
def fail_delivery(did: int, payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    if user.role not in ADMIN_ROLES and user.role not in ("operations_manager", "dispatcher", "driver", "customer_service"):
        raise HTTPException(403, f"Role {user.role} cannot fail a delivery")
    check_license_write(db, user)
    delivery = get_obj(db, user, "deliveries", did, check_read=False)
    reason = (payload.get("reason") or "").strip()
    if not reason: raise HTTPException(422, "reason is required")
    d = data_of(delivery)
    attempts = int(d.get("attempts") or 0) + 1
    d.update({"failure_reason": reason, "attempts": attempts,
              "failed_at": datetime.now(timezone.utc).isoformat()})
    set_data(delivery, d); delivery.status = "failed"
    shipment = find_tenant(db, user, "shipments", d.get("shipment_id"))
    if shipment and shipment.status == "out_for_delivery":
        _transition_shipment(db, user, shipment, "failed_delivery", note=reason)
    audit(db, user, "fail", "deliveries", delivery.id, reason)
    db.commit(); db.refresh(delivery)
    return serialize(delivery, user)

@router.post("/deliveries/{did}/redeliver")
def redeliver(did: int, payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    require_write(user, "deliveries"); check_license_write(db, user)
    delivery = get_obj(db, user, "deliveries", did, check_read=False)
    if delivery.status not in ("failed", "failed_delivery"):
        raise HTTPException(409, f"Only a failed delivery can be rescheduled (current: {delivery.status})")
    d = data_of(delivery)
    d["scheduled_at"] = payload.get("scheduled_at") or \
        (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
    set_data(delivery, d); delivery.status = "scheduled"
    shipment = find_tenant(db, user, "shipments", d.get("shipment_id"))
    if shipment and shipment.status == "failed_delivery":
        _transition_shipment(db, user, shipment, "out_for_delivery", note="Redelivery scheduled")
    audit(db, user, "redeliver", "deliveries", delivery.id)
    db.commit(); db.refresh(delivery)
    return serialize(delivery, user)

@router.post("/returns/{rid}/authorize")
def authorize_return(rid: int, payload: dict = None, user=Depends(require_company), db: Session = Depends(get_db)):
    if user.role not in ADMIN_ROLES and user.role not in ("operations_manager", "customer_service", "warehouse_manager"):
        raise HTTPException(403, f"Role {user.role} cannot authorize returns")
    check_license_write(db, user)
    ret = get_obj(db, user, "returns", rid, check_read=False)
    if ret.status not in ("requested", "draft", "pending"):
        raise HTTPException(409, f"Return in status {ret.status} cannot be authorized")
    d = data_of(ret)
    d.update({"authorized_by": user.id,
              "authorized_at": datetime.now(timezone.utc).isoformat(),
              "authorization_note": (payload or {}).get("note", "")})
    set_data(ret, d); ret.status = "authorized"
    audit(db, user, "authorize", "returns", ret.id)
    db.commit(); db.refresh(ret)
    return serialize(ret, user)

# ---------- freight quotes ----------
def freight_calculation(payload, rate_card=None):
    rc = data_of(rate_card) if rate_card else {}
    def pick(key, default="0"):
        v = payload.get(key)
        if v is None: v = rc.get(key, default)
        return D(v)
    weight = pick("weight_kg"); distance = pick("distance_km")
    length, width, height = pick("length_cm"), pick("width_cm"), pick("height_cm")
    divisor = pick("volumetric_divisor", "5000")
    if divisor <= 0: raise HTTPException(422, "volumetric_divisor must be positive")
    if weight < 0 or distance < 0: raise HTTPException(422, "weight_kg/distance_km cannot be negative")
    volumetric = (length * width * height / divisor) if length and width and height else Decimal("0")
    chargeable = max(weight, volumetric)
    base = pick("base_fee"); per_kg = pick("rate_per_kg"); per_km = pick("rate_per_km")
    freight = base + chargeable * per_kg + distance * per_km
    fuel = freight * pick("fuel_surcharge_percent") / Decimal("100")
    insurance = pick("declared_value") * pick("insurance_percent") / Decimal("100")
    handling = pick("handling_fee"); remote = pick("remote_area_fee")
    parts = {"base_fee": base, "weight_charge": chargeable * per_kg,
             "distance_charge": distance * per_km, "freight_subtotal": freight,
             "fuel_surcharge": fuel, "insurance": insurance,
             "handling_fee": handling, "remote_area_fee": remote}
    total = freight + fuel + insurance + handling + remote
    return {"weight_kg": str(weight), "volumetric_weight_kg": str(volumetric.quantize(Decimal("0.001"))),
            "chargeable_weight_kg": str(chargeable.quantize(Decimal("0.001"))),
            "distance_km": str(distance),
            **{k: money(v) for k, v in parts.items()}, "total": money(total)}

@router.post("/quotes/calculate", status_code=201)
@router.post("/freight/quote/calculate", status_code=201)
def calculate_quote(payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    require_write(user, "quotes"); check_license_write(db, user)
    rate_card = None
    if payload.get("rate_card_id"):
        rate_card = find_tenant(db, user, "rate_cards", payload["rate_card_id"])
        if not rate_card: raise HTTPException(404, "rate card not found")
    if payload.get("customer_id") and not find_tenant(db, user, "customers", payload["customer_id"]):
        raise HTTPException(422, "Referenced customer not found in this company")
    calc = freight_calculation(payload, rate_card)
    quote, _ = create_obj(db, user, "quotes",
                          {**{k: v for k, v in payload.items() if k not in ("total", "total_amount")},
                           "status": "quoted", "total_amount": calc["total"],
                           "amount": calc["total"], "calculation": calc,
                           "currency": payload.get("currency") or get_company(db, user).currency})
    out = serialize(quote, user); out["calculation"] = calc; out["total"] = calc["total"]
    return out

@router.post("/quotes/{qid}/convert", status_code=201)
def convert_quote(qid: int, payload: dict = None, user=Depends(require_company), db: Session = Depends(get_db)):
    require_write(user, "shipments"); check_license_write(db, user)
    quote = get_obj(db, user, "quotes", qid, check_read=False)
    if quote.status == "converted":
        raise HTTPException(409, "Quote already converted")
    qd = data_of(quote)
    shipment, _ = create_obj(db, user, "shipments",
                             {"status": "booked", "quote_id": quote.id,
                              "customer_id": qd.get("customer_id"),
                              "origin_city": qd.get("origin_city", ""),
                              "destination_city": qd.get("destination_city", ""),
                              "weight_kg": qd.get("weight_kg"),
                              "total_amount": str(quote.total_amount) if quote.total_amount is not None else None,
                              "currency": quote.currency or get_company(db, user).currency,
                              **(payload or {})}, commit=False)
    quote.status = "converted"
    qd["converted_shipment_id"] = shipment.id; set_data(quote, qd)
    token = secrets.token_urlsafe(32)
    shipment.tracking_token_hash = hashlib.sha256(token.encode()).hexdigest()
    audit(db, user, "convert", "quotes", quote.id, f"shipment {shipment.id}")
    db.commit(); db.refresh(shipment)
    out = serialize(shipment, user); out["tracking_token"] = token
    return out

# ---------- profitability & reports ----------
def profitability_rows(db, user, group_by):
    if group_by not in ("shipment", "customer", "route", "vehicle"):
        raise HTTPException(422, "group_by must be shipment|customer|route|vehicle")
    key_field = {"shipment": "shipment_id", "customer": "customer_id",
                 "route": "route_id", "vehicle": "vehicle_id"}[group_by]
    shipments = {s.id: s for s in all_objs(db, user, "shipments")}
    def key_for(row):
        d = data_of(row)
        if d.get(key_field):
            return d[key_field]
        ship = shipments.get(d.get("shipment_id"))
        if ship:
            sd = data_of(ship)
            if group_by == "shipment": return ship.id
            if sd.get(key_field): return sd[key_field]
        return None
    agg = {}
    for b in all_objs(db, user, "billing_records"):
        if b.status in ("cancelled", "void"): continue
        k = key_for(b)
        if k is None: continue
        agg.setdefault(k, {"revenue": Decimal("0"), "costs": Decimal("0")})
        agg[k]["revenue"] += D(b.total_amount or b.amount or 0)
    for c in all_objs(db, user, "costs"):
        if c.status in ("cancelled", "void"): continue
        k = key_for(c)
        if k is None: continue
        agg.setdefault(k, {"revenue": Decimal("0"), "costs": Decimal("0")})
        agg[k]["costs"] += D(c.total_amount or c.amount or 0)
    rows = []
    for k in sorted(agg, key=lambda x: str(x)):
        rev, cost = agg[k]["revenue"], agg[k]["costs"]
        rows.append({key_field: k, "group_by": group_by, "revenue": money(rev),
                     "costs": money(cost), "profit": money(rev - cost),
                     "margin_percent": (str(((rev - cost) * 100 / rev).quantize(Decimal("0.1")))
                                        if rev else None)})
    return rows

def _require_money_read(user):
    if user.role not in ADMIN_ROLES and user.role not in SENSITIVE_ROLES:
        raise HTTPException(403, f"Role {user.role} cannot read profitability/billing reports")

@router.get("/reports/profitability")
def profitability(group_by: str = "shipment", format: str = "json",
                  user=Depends(require_company), db: Session = Depends(get_db)):
    _require_money_read(user)
    rows = profitability_rows(db, user, group_by)
    if format == "csv":
        return _csv_response(rows, f"profitability-{group_by}.csv")
    return {"group_by": group_by, "rows": rows,
            "totals": {"revenue": money(sum((D(r["revenue"]) for r in rows), Decimal("0"))),
                       "costs": money(sum((D(r["costs"]) for r in rows), Decimal("0"))),
                       "profit": money(sum((D(r["profit"]) for r in rows), Decimal("0")))}}

def _csv_response(rows, filename):
    if not rows:
        return PlainTextResponse("", media_type="text/csv",
                                 headers={"Content-Disposition": f'attachment; filename="{filename}"'})
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=list(rows[0].keys()), extrasaction="ignore")
    writer.writeheader()
    for r in rows: writer.writerow(r)
    return PlainTextResponse(buf.getvalue(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{filename}"'})

REPORT_RESOURCES = {"shipments": "shipments", "deliveries": "deliveries", "fleet": "vehicles",
                    "vehicles": "vehicles", "billing": "billing_records", "costs": "costs",
                    "returns": "returns", "incidents": "incidents", "claims": "claims",
                    "customers": "customers", "trips": "trips", "quotes": "quotes"}

@router.get("/reports")
def reports_index(user=Depends(require_company)):
    return {"reports": ["profitability"] + sorted(REPORT_RESOURCES),
            "formats": ["json", "csv"]}

@router.get("/reports/{name}")
def get_report(name: str, format: str = "json", group_by: str = "shipment",
               user=Depends(require_company), db: Session = Depends(get_db)):
    if name == "profitability":
        return profitability(group_by=group_by, format=format, user=user, db=db)
    resource = REPORT_RESOURCES.get(name)
    if not resource:
        raise HTTPException(404, f"Unknown report {name!r}")
    require_read(user, resource)
    rows = [serialize(o, user) for o in all_objs(db, user, resource)]
    # Flatten nested values for CSV safety; JSON keeps full shape.
    if format == "csv":
        flat = [{k: (json.dumps(v, default=str) if isinstance(v, (dict, list)) else v)
                 for k, v in r.items()} for r in rows]
        return _csv_response(flat, f"{name}.csv")
    return {"report": name, "rows": rows, "count": len(rows)}

# ---------- documents ----------
ALLOWED_EXT = {".pdf", ".png", ".jpg", ".jpeg", ".txt", ".csv", ".xlsx", ".docx"}

@router.post("/documents/upload", status_code=201)
async def upload_document(file: UploadFile = File(...), title: str = Form(""),
                          expires_at: str = Form(""), related_resource: str = Form(""),
                          related_id: str = Form(""),
                          user=Depends(require_company), db: Session = Depends(get_db)):
    require_write(user, "documents"); check_license_write(db, user)
    filename = file.filename or "document"
    ext = "." + filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    if ext not in ALLOWED_EXT:
        raise HTTPException(422, f"File type {ext or '(none)'} not allowed; allowed: {sorted(ALLOWED_EXT)}")
    content = await file.read()
    if not content:
        raise HTTPException(422, "Empty file")
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(413, f"File exceeds {MAX_UPLOAD_BYTES} bytes")
    if related_resource and related_id:
        if related_resource not in RESOURCES or \
                not find_tenant(db, user, related_resource, int(related_id)):
            raise HTTPException(422, "Related record not found in this company")
    digest = hashlib.sha256(content).hexdigest()
    doc, _ = create_obj(db, user, "documents",
                        {"name": title or filename, "title": title or filename,
                         "status": "active", "filename": filename,
                         "content_type": file.content_type or "application/octet-stream",
                         "size_bytes": len(content), "sha256": digest,
                         "expires_at": expires_at or None,
                         "related_resource": related_resource or None,
                         "related_id": int(related_id) if related_id else None},
                        commit=False)
    db.add(DocumentBlob(company_id=user.company_id, document_id=doc.id, content=content))
    audit(db, user, "upload", "documents", doc.id, digest)
    db.commit(); db.refresh(doc)
    return serialize(doc, user)

@router.get("/documents/expiring")
@router.get("/documents/expiry-alerts")
def expiring_documents(days: int = 30, user=Depends(require_company), db: Session = Depends(get_db)):
    require_read(user, "documents")
    cutoff = datetime.now(timezone.utc) + timedelta(days=days)
    out = []
    for doc in all_objs(db, user, "documents"):
        exp = data_of(doc).get("expires_at")
        if exp and parse_dt(exp) <= cutoff:
            row = serialize(doc, user)
            row["expired"] = parse_dt(exp) < datetime.now(timezone.utc)
            out.append(row)
    return {"days": days, "documents": out, "count": len(out)}

@router.get("/documents/{did}/download")
def download_document(did: int, user=Depends(require_company), db: Session = Depends(get_db)):
    doc = get_obj(db, user, "documents", did)
    blob = (db.query(DocumentBlob)
            .filter(DocumentBlob.company_id == user.company_id,
                    DocumentBlob.document_id == doc.id).first())
    if not blob:
        raise HTTPException(404, "Document content not found")
    d = data_of(doc)
    if d.get("sha256") and hashlib.sha256(blob.content).hexdigest() != d["sha256"]:
        raise HTTPException(500, "Document integrity check failed")
    return Response(content=blob.content,
                    media_type=d.get("content_type") or "application/octet-stream",
                    headers={"Content-Disposition":
                             f'attachment; filename="{d.get("filename", "document")}"',
                             "X-Content-SHA256": d.get("sha256", "")})

# ---------- approvals ----------
@router.post("/approvals", status_code=201)
def create_approval(payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    require_write(user, "approvals"); check_license_write(db, user)
    resource = payload.get("resource_type")
    if resource not in RESOURCES:
        raise HTTPException(422, "resource_type must be a known resource")
    target = find_tenant(db, user, resource, payload.get("resource_id"))
    if not target:
        raise HTTPException(404, "Approval target not found")
    stages = payload.get("stages") or list(APPROVABLE.get(resource, ["operations_manager"]))
    for s in stages:
        if s not in ROLES: raise HTTPException(422, f"Invalid approval stage role {s!r}")
    approval, _ = create_obj(db, user, "approvals",
                             {"status": "pending",
                              "title": payload.get("title") or f"Approve {resource} #{target.id}",
                              "amount": payload.get("amount") or
                              (str(target.total_amount or target.amount or "0")),
                              "resource_type": resource, "resource_id": target.id,
                              "threshold_amount": payload.get("threshold_amount"),
                              "stages": stages, "current_stage": 0, "history": []})
    return serialize(approval, user)

def _decide_approval(db, user, aid, approve):
    check_license_write(db, user)
    if user.role in READ_ONLY_ROLES:
        raise HTTPException(403, "Auditor is read-only")
    approval = get_obj(db, user, "approvals", aid, check_read=False)
    if approval.status != "pending":
        raise HTTPException(409, f"Approval already {approval.status}")
    d = data_of(approval)
    stages = d.get("stages") or []
    idx = int(d.get("current_stage") or 0)
    stage_role = stages[idx] if idx < len(stages) else None
    if user.role not in ADMIN_ROLES and stage_role and user.role != stage_role:
        raise HTTPException(403, f"Current approval stage requires role {stage_role}")
    history = d.get("history") or []
    history.append({"stage": idx, "role": stage_role, "by_user_id": user.id,
                    "by_role": user.role, "decision": "approved" if approve else "rejected",
                    "at": datetime.now(timezone.utc).isoformat()})
    d["history"] = history
    target = find_tenant(db, user, d.get("resource_type"), d.get("resource_id")) \
        if d.get("resource_type") in RESOURCES else None
    if not approve:
        approval.status = "rejected"
        if target: target.status = "rejected"
    elif idx + 1 < len(stages):
        d["current_stage"] = idx + 1
    else:
        approval.status = "approved"
        d["current_stage"] = idx + 1
        if target and target.status not in ("cancelled",):
            target.status = "approved"
    set_data(approval, d)
    audit(db, user, "approve" if approve else "reject", "approvals", approval.id)
    db.commit(); db.refresh(approval)
    return serialize(approval, user)

@router.post("/approvals/{aid}/approve")
def approve_approval(aid: int, user=Depends(require_company), db: Session = Depends(get_db)):
    return _decide_approval(db, user, aid, True)

@router.post("/approvals/{aid}/reject")
def reject_approval(aid: int, user=Depends(require_company), db: Session = Depends(get_db)):
    return _decide_approval(db, user, aid, False)

# ---------- notifications ----------
@router.post("/notifications/{nid}/send")
def send_notification(nid: int, user=Depends(require_company), db: Session = Depends(get_db)):
    require_write(user, "notifications"); check_license_write(db, user)
    note = get_obj(db, user, "notifications", nid, check_read=False)
    d = data_of(note)
    to = d.get("email") or d.get("recipient_email") or ""
    sent, status = (False, "unconfigured") if not to else send_email(to, note.title, note.description)
    if not to:
        status = "no_recipient"
    d.update({"email_sent": sent, "email_status": status,
              "sent_at": datetime.now(timezone.utc).isoformat() if sent else None})
    set_data(note, d)
    audit(db, user, "send", "notifications", note.id, status)
    db.commit(); db.refresh(note)
    out = serialize(note, user); out["email_sent"] = sent; out["email_status"] = status
    return out

# ---------- generic tenant CRUD ----------
def _check_resource(resource):
    if resource not in RESOURCES:
        raise HTTPException(404, f"Unknown resource {resource!r}")

@router.get("/resources/{resource}")
def list_resource(resource: str, q: str = "", search: str = "", status: str = "",
                  limit: int = 200, offset: int = 0,
                  user=Depends(require_company), db: Session = Depends(get_db)):
    _check_resource(resource); require_read(user, resource)
    rows = all_objs(db, user, resource)
    term = (q or search or "").strip().lower()
    if term:
        def match(o):
            hay = " ".join(str(x or "") for x in (o.code, o.name, o.title, o.description, o.status)).lower()
            hay += " " + json.dumps({k: v for k, v in data_of(o).items()
                                     if k not in HIDDEN_KEYS}, default=str).lower()
            return term in hay
        rows = [r for r in rows if match(r)]
    if status:
        rows = [r for r in rows if r.status == status]
    rows.sort(key=lambda r: r.id)
    total = len(rows)
    page = rows[offset:offset + max(1, min(limit, 1000))]
    return {"resource": resource, "items": [serialize(r, user) for r in page],
            "count": len(page), "total": total}

@router.post("/resources/{resource}", status_code=201)
def create_resource(resource: str, payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    _check_resource(resource); require_write(user, resource); check_license_write(db, user)
    obj, created = create_obj(db, user, resource, payload, commit=False)
    out_extra = {}
    if resource == "shipments" and created:
        token = secrets.token_urlsafe(32)
        obj.tracking_token_hash = hashlib.sha256(token.encode()).hexdigest()
        out_extra["tracking_token"] = token  # shown once; only hash stored
    db.commit(); db.refresh(obj)
    out = serialize(obj, user); out.update(out_extra)
    return out

@router.get("/resources/{resource}/{rid}")
def get_resource(resource: str, rid: int, user=Depends(require_company), db: Session = Depends(get_db)):
    _check_resource(resource)
    return serialize(get_obj(db, user, resource, rid), user)

@router.patch("/resources/{resource}/{rid}")
def update_resource(resource: str, rid: int, payload: dict, user=Depends(require_company), db: Session = Depends(get_db)):
    _check_resource(resource); require_write(user, resource); check_license_write(db, user)
    obj = get_obj(db, user, resource, rid, check_read=False)
    cols, data = split_payload(payload)
    _validate_refs(db, user, resource, cols, data)
    if resource == "shipments" and "status" in cols and cols["status"] != obj.status:
        _transition_shipment(db, user, obj, cols.pop("status"),
                             data.pop("location", ""), data.pop("note", ""))
    for k, v in cols.items():
        setattr(obj, k, v)
    if data:
        merged = data_of(obj); merged.update(data); set_data(obj, merged)
    audit(db, user, "update", resource, obj.id)
    db.commit(); db.refresh(obj)
    return serialize(obj, user)

@router.delete("/resources/{resource}/{rid}")
def delete_resource(resource: str, rid: int, user=Depends(require_company), db: Session = Depends(get_db)):
    _check_resource(resource); require_write(user, resource); check_license_write(db, user)
    obj = get_obj(db, user, resource, rid, check_read=False)
    audit(db, user, "delete", resource, obj.id)
    if resource == "documents":
        db.query(DocumentBlob).filter(DocumentBlob.company_id == user.company_id,
                                      DocumentBlob.document_id == obj.id).delete()
    db.delete(obj); db.commit()
    return {"deleted": True, "id": rid, "resource": resource}

app.include_router(router)

@app.on_event("startup")
def _startup():
    Base.metadata.create_all(bind=engine)
