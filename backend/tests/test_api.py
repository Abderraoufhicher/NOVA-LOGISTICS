import hashlib
import pytest
from conftest import register, auth, make_user, create
from app.security import sign_license

ALL_RESOURCES = ["branches", "departments", "customers", "suppliers", "contracts",
                 "pricing_agreements", "shipments", "packages", "transport_orders",
                 "vehicles", "maintenance_records", "fuel_records", "drivers", "routes",
                 "trips", "warehouses", "stock_movements", "rate_cards", "quotes",
                 "forwarding_records", "deliveries", "returns", "costs", "billing_records",
                 "incidents", "claims", "notifications"]

def test_health_config_and_catalog(client):
    assert client.get("/api/health").json()["service"] == "nova-logistics"
    cfg = client.get("/api/config").json()
    assert cfg["product_catalog_entry"]["key"] == "nova-logistics"
    assert cfg["product_catalog_entry"]["identity_client_id"] == "nova-logistics"
    assert cfg["hosting_modes"] == ["cloud", "self_hosted"]
    assert set(ALL_RESOURCES) <= set(cfg["resources"])
    assert "auditor" in cfg["roles"] and "dispatcher" in cfg["roles"]
    assert cfg["identity"]["client_id"] == "nova-logistics"

def test_register_login_me_hosting_modes(client):
    a = register(client, hosting="self_hosted")
    assert a["company"]["hosting_mode"] == "self_hosted"
    assert a["user"]["role"] == "owner"
    me = client.get("/api/auth/me", headers=auth(a["token"])).json()
    assert me["company"]["slug"] == a["company"]["slug"]
    bad = client.post("/api/auth/register", json={
        "email": "x1@example.com", "password": "password123",
        "company_name": "X", "hosting_mode": "moon"})
    assert bad.status_code == 422
    assert client.post("/api/auth/login", json={
        "email": a["user"]["email"], "password": "wrong-password"}).status_code == 401
    assert client.get("/api/dashboard").status_code == 401

def test_generic_crud_all_resources_and_search(client):
    a = register(client); t = a["token"]
    for r in ALL_RESOURCES:
        row = create(client, t, r, {"name": f"{r} alpha",
                                    "status": "draft" if r == "shipments" else "active",
                                    "amount": "12.50", "total_amount": "12.50"})
        assert row["company_id"] == a["company"]["id"]
        assert row["total_amount"] == "12.50"  # Decimal as string
        got = client.get(f"/api/resources/{r}/{row['id']}", headers=auth(t))
        assert got.status_code == 200
        lst = client.get(f"/api/resources/{r}", headers=auth(t), params={"q": "alpha"})
        assert any(i["id"] == row["id"] for i in lst.json()["items"])
        patched = client.patch(f"/api/resources/{r}/{row['id']}", headers=auth(t),
                               json={"description": "updated"})
        if r == "shipments":
            assert patched.status_code == 200  # status untouched
        else:
            assert patched.status_code == 200 and patched.json()["description"] == "updated"
    assert client.get("/api/resources/nope", headers=auth(t)).status_code == 404
    # delete
    row = create(client, t, "branches", {"name": "to-delete"})
    assert client.delete(f"/api/resources/branches/{row['id']}", headers=auth(t)).status_code == 200
    assert client.get(f"/api/resources/branches/{row['id']}", headers=auth(t)).status_code == 404

def test_tenant_idor_everywhere(client):
    a = register(client); b = register(client)
    cust = create(client, a["token"], "customers", {"name": "Secret Customer A"})
    ship = create(client, a["token"], "shipments",
                  {"name": "Secret shipment", "customer_id": cust["id"]})
    bill = create(client, a["token"], "billing_records",
                  {"name": "Secret bill", "shipment_id": ship["id"], "total_amount": "999.00"})
    for method, path in [("get", f"/api/resources/customers/{cust['id']}"),
                         ("patch", f"/api/resources/customers/{cust['id']}"),
                         ("delete", f"/api/resources/customers/{cust['id']}"),
                         ("get", f"/api/shipments/{ship['id']}/tracking"),
                         ("post", f"/api/shipments/{ship['id']}/transition"),
                         ("get", f"/api/documents/{cust['id']}/download")]:
        r = getattr(client, method)(path, headers=auth(b["token"]),
                                    **({"json": {"status": "booked"}} if method in ("patch", "post") else {}))
        assert r.status_code == 404, (method, path, r.text)
    # search + export + dashboard do not leak
    s = client.get("/api/search", headers=auth(b["token"]), params={"q": "Secret"}).json()
    assert s["results"] == []
    rep = client.get("/api/reports/billing", headers=auth(b["token"])).json()
    assert all(r["id"] != bill["id"] for r in rep["rows"])
    csv_rep = client.get("/api/reports/billing", headers=auth(b["token"]), params={"format": "csv"})
    assert "Secret bill" not in csv_rep.text
    # cross-tenant reference rejected
    r = client.post("/api/resources/shipments", headers=auth(b["token"]),
                    json={"name": "x", "customer_id": cust["id"]})
    assert r.status_code == 422
    # public tracking: A's token works, B's guess / wrong token 404, no tenant leak
    pub = client.get(f"/api/tracking/{ship['tracking_token']}")
    assert pub.status_code == 200
    body = pub.json()
    assert body["reference"] == ship["code"]
    assert "customer" not in str(body).lower() and "Secret" not in str(body)
    assert client.get("/api/tracking/not-a-real-token").status_code == 404

def test_rbac_auditor_readonly_and_finance_scope(client):
    a = register(client); t = a["token"]
    auditor, _ = make_user(client, t, "aud1@example.com", "auditor")
    assert client.get("/api/resources/shipments", headers=auth(auditor)).status_code == 200
    assert client.post("/api/resources/shipments", headers=auth(auditor),
                       json={"name": "x"}).status_code == 403
    ship = create(client, t, "shipments", {"name": "s"})
    assert client.post(f"/api/shipments/{ship['id']}/transition", headers=auth(auditor),
                       json={"status": "booked"}).status_code == 403
    cs, _ = make_user(client, t, "cs1@example.com", "customer_service")
    assert client.get("/api/resources/costs", headers=auth(cs)).status_code == 403
    assert client.get("/api/reports/profitability", headers=auth(cs)).status_code == 403
    fin, _ = make_user(client, t, "fin1@example.com", "accountant")
    assert client.get("/api/resources/costs", headers=auth(fin)).status_code == 200
    assert client.post("/api/resources/shipments", headers=auth(fin),
                       json={"name": "x"}).status_code == 403
    disp, _ = make_user(client, t, "disp1@example.com", "dispatcher")
    assert client.post("/api/resources/vehicles", headers=auth(disp),
                       json={"name": "v"}).status_code == 403

def test_driver_scope(client):
    a = register(client); t = a["token"]
    d1 = create(client, t, "drivers", {"name": "Driver One", "status": "active"})
    d2 = create(client, t, "drivers", {"name": "Driver Two", "status": "active"})
    driver_token, _ = make_user(client, t, "driver1@example.com", "driver", driver_id=d1["id"])
    mine = create(client, t, "deliveries", {"name": "mine", "driver_id": d1["id"], "status": "scheduled"})
    theirs = create(client, t, "deliveries", {"name": "theirs", "driver_id": d2["id"], "status": "scheduled"})
    lst = client.get("/api/resources/deliveries", headers=auth(driver_token)).json()["items"]
    assert [i["id"] for i in lst] == [mine["id"]]
    assert client.get(f"/api/resources/deliveries/{theirs['id']}",
                      headers=auth(driver_token)).status_code == 404
    assert client.get("/api/resources/costs", headers=auth(driver_token)).status_code == 403
    assert client.post(f"/api/deliveries/{theirs['id']}/pod", headers=auth(driver_token),
                       json={"recipient_name": "X"}).status_code == 404
    pod = client.post(f"/api/deliveries/{mine['id']}/pod", headers=auth(driver_token),
                      json={"recipient_name": "Receiver"})
    assert pod.status_code == 200 and pod.json()["status"] == "delivered"

def test_shipment_lifecycle_and_reference(client):
    a = register(client); t = a["token"]
    ship = create(client, t, "shipments", {"name": "Box", "origin_city": "Dubai",
                                           "destination_city": "Riyadh"})
    assert ship["code"].startswith("SHP-") and ship["status"] == "draft"
    assert ship["tracking_token"]
    # illegal jump draft -> delivered
    r = client.post(f"/api/shipments/{ship['id']}/transition", headers=auth(t),
                    json={"status": "delivered"})
    assert r.status_code == 409
    for st in ["booked", "picked_up", "in_transit", "out_for_delivery", "delivered"]:
        r = client.post(f"/api/shipments/{ship['id']}/transition", headers=auth(t),
                        json={"status": st, "location": "Hub"})
        assert r.status_code == 200, (st, r.text)
    track = client.get(f"/api/shipments/{ship['id']}/tracking", headers=auth(t)).json()
    assert [e["status"] for e in track["events"]] == \
        ["draft", "booked", "picked_up", "in_transit", "out_for_delivery", "delivered"]
    # terminal
    assert client.post(f"/api/shipments/{ship['id']}/transition", headers=auth(t),
                       json={"status": "in_transit"}).status_code == 409
    # generic PATCH also validates transitions
    s2 = create(client, t, "shipments", {"name": "Box2"})
    assert client.patch(f"/api/resources/shipments/{s2['id']}", headers=auth(t),
                        json={"status": "delivered"}).status_code == 409
    # forwarding fields are plain records
    fwd = create(client, t, "forwarding_records",
                 {"name": "Fwd", "bill_of_lading": "BL123", "air_waybill": "176-12345678",
                  "customs_status": "declared", "incoterms": "DAP"})
    assert fwd["bill_of_lading"] == "BL123" and fwd["incoterms"] == "DAP"

def test_dispatch_assign_conflicts_and_stops(client):
    a = register(client); t = a["token"]
    veh = create(client, t, "vehicles", {"name": "Truck 1", "code": "TRK1", "status": "available"})
    drv = create(client, t, "drivers", {"name": "D1", "status": "active"})
    route = create(client, t, "routes", {"name": "R1"})
    order = create(client, t, "transport_orders", {"name": "TO1", "status": "pending"})
    payload = {"transport_order_id": order["id"], "vehicle_id": veh["id"],
               "driver_id": drv["id"], "route_id": route["id"],
               "scheduled_start": "2027-01-01T08:00:00Z", "scheduled_end": "2027-01-01T12:00:00Z",
               "stops": [{"name": "B", "sequence": 2}, {"name": "A", "sequence": 1}]}
    r = client.post("/api/dispatch/assign", headers=auth(t), json=payload)
    assert r.status_code == 201, r.text
    assert [s["name"] for s in r.json()["stops"]] == ["A", "B"]
    assert r.json()["transport_order"]["status"] == "assigned"
    # overlapping vehicle/driver conflict
    order2 = create(client, t, "transport_orders", {"name": "TO2", "status": "pending"})
    conflict = dict(payload, transport_order_id=order2["id"],
                    scheduled_start="2027-01-01T10:00:00Z", scheduled_end="2027-01-01T14:00:00Z")
    assert client.post("/api/dispatch/assign", headers=auth(t), json=conflict).status_code == 409
    # non-overlapping ok
    ok = dict(payload, transport_order_id=order2["id"],
              scheduled_start="2027-01-01T13:00:00Z", scheduled_end="2027-01-01T15:00:00Z")
    assert client.post("/api/dispatch/assign", headers=auth(t), json=ok).status_code == 201
    # maintenance vehicle cannot dispatch
    veh2 = create(client, t, "vehicles", {"name": "Broken", "status": "maintenance"})
    drv2 = create(client, t, "drivers", {"name": "D2", "status": "active"})
    r = client.post("/api/dispatch/assign", headers=auth(t),
                    json={"vehicle_id": veh2["id"], "driver_id": drv2["id"]})
    assert r.status_code == 409
    # duplicate stop sequences
    veh3 = create(client, t, "vehicles", {"name": "Truck3", "status": "available"})
    r = client.post("/api/dispatch/assign", headers=auth(t),
                    json={"vehicle_id": veh3["id"], "driver_id": drv2["id"],
                          "scheduled_start": "2027-02-01T08:00:00Z",
                          "scheduled_end": "2027-02-01T09:00:00Z",
                          "stops": [{"name": "A", "sequence": 1}, {"name": "B", "sequence": 1}]})
    assert r.status_code == 422

def test_freight_quote_exact_and_convert(client):
    a = register(client); t = a["token"]
    cust = create(client, t, "customers", {"name": "Quote Cust"})
    # volumetric = 100*50*40/5000 = 40kg > actual 10kg -> chargeable 40
    # freight = 20 + 40*2.50 + 100*0.10 = 130.00; fuel 10% = 13.00
    # insurance = 1000*1% = 10.00; handling 5; remote 7 -> total 165.00
    r = client.post("/api/quotes/calculate", headers=auth(t), json={
        "customer_id": cust["id"], "weight_kg": "10", "length_cm": "100", "width_cm": "50",
        "height_cm": "40", "distance_km": "100", "base_fee": "20", "rate_per_kg": "2.50",
        "rate_per_km": "0.10", "fuel_surcharge_percent": "10", "declared_value": "1000",
        "insurance_percent": "1", "handling_fee": "5", "remote_area_fee": "7",
        "origin_city": "Dubai", "destination_city": "Abu Dhabi"})
    assert r.status_code == 201, r.text
    calc = r.json()["calculation"]
    assert calc["volumetric_weight_kg"] == "40.000"
    assert calc["chargeable_weight_kg"] == "40.000"
    assert calc["freight_subtotal"] == "130.00" and calc["fuel_surcharge"] == "13.00"
    assert calc["total"] == "165.00" and r.json()["total_amount"] == "165.00"
    conv = client.post(f"/api/quotes/{r.json()['id']}/convert", headers=auth(t), json={})
    assert conv.status_code == 201, conv.text
    assert conv.json()["status"] == "booked" and conv.json()["code"].startswith("SHP-")
    assert conv.json()["tracking_token"]
    assert client.post(f"/api/quotes/{r.json()['id']}/convert",
                       headers=auth(t), json={}).status_code == 409

def test_pod_fail_redeliver_return(client):
    a = register(client); t = a["token"]
    ship = create(client, t, "shipments", {"name": "Parcel"})
    for st in ["booked", "picked_up", "in_transit", "out_for_delivery"]:
        client.post(f"/api/shipments/{ship['id']}/transition", headers=auth(t), json={"status": st})
    delivery = create(client, t, "deliveries",
                      {"name": "D", "shipment_id": ship["id"], "status": "out_for_delivery"})
    assert client.post(f"/api/deliveries/{delivery['id']}/pod", headers=auth(t),
                       json={}).status_code == 422
    fail = client.post(f"/api/deliveries/{delivery['id']}/fail", headers=auth(t),
                       json={"reason": "Recipient absent"})
    assert fail.status_code == 200 and fail.json()["attempts"] == 1
    assert client.get(f"/api/resources/shipments/{ship['id']}",
                      headers=auth(t)).json()["status"] == "failed_delivery"
    re_ = client.post(f"/api/deliveries/{delivery['id']}/redeliver", headers=auth(t),
                      json={"scheduled_at": "2027-01-02T09:00:00Z"})
    assert re_.status_code == 200 and re_.json()["status"] == "scheduled"
    pod = client.post(f"/api/deliveries/{delivery['id']}/pod", headers=auth(t),
                      json={"recipient_name": "Sara", "signature": "sig-data"})
    assert pod.status_code == 200 and pod.json()["pod_recipient_name"] == "Sara"
    assert client.get(f"/api/resources/shipments/{ship['id']}",
                      headers=auth(t)).json()["status"] == "delivered"
    ret = create(client, t, "returns", {"name": "Return 1", "shipment_id": ship["id"],
                                        "status": "requested", "reason": "Damaged"})
    authz = client.post(f"/api/returns/{ret['id']}/authorize", headers=auth(t), json={"note": "ok"})
    assert authz.status_code == 200 and authz.json()["status"] == "authorized"
    assert client.post(f"/api/returns/{ret['id']}/authorize",
                       headers=auth(t), json={}).status_code == 409

def test_dashboard_profitability_reports(client):
    a = register(client); t = a["token"]
    cust = create(client, t, "customers", {"name": "Profit Cust"})
    veh = create(client, t, "vehicles", {"name": "V1", "status": "in_use"})
    create(client, t, "vehicles", {"name": "V2", "status": "available"})
    route = create(client, t, "routes", {"name": "Route P"})
    ship = create(client, t, "shipments", {"name": "S", "customer_id": cust["id"]})
    create(client, t, "billing_records",
           {"name": "B", "shipment_id": ship["id"], "customer_id": cust["id"],
            "route_id": route["id"], "vehicle_id": veh["id"],
            "total_amount": "1000.00", "paid_amount": "400.00", "status": "partially_paid"})
    create(client, t, "costs",
           {"name": "Fuel", "shipment_id": ship["id"], "customer_id": cust["id"],
            "route_id": route["id"], "vehicle_id": veh["id"],
            "total_amount": "250.00", "status": "approved"})
    dash = client.get("/api/dashboard", headers=auth(t)).json()
    assert dash["revenue"] == "1000.00" and dash["costs"] == "250.00"
    assert dash["profit"] == "750.00" and dash["outstanding"] == "600.00"
    assert dash["fleet_utilization_percent"] == "50.0"
    assert dash["shipments_by_status"]["draft"] == 1
    for group, key, val in [("shipment", "shipment_id", ship["id"]),
                            ("customer", "customer_id", cust["id"]),
                            ("route", "route_id", route["id"]),
                            ("vehicle", "vehicle_id", veh["id"])]:
        rep = client.get("/api/reports/profitability", headers=auth(t),
                         params={"group_by": group}).json()
        row = [r for r in rep["rows"] if r[key] == val][0]
        assert row["revenue"] == "1000.00" and row["profit"] == "750.00", (group, row)
    csv_rep = client.get("/api/reports/profitability", headers=auth(t),
                         params={"group_by": "customer", "format": "csv"})
    assert csv_rep.status_code == 200 and "750.00" in csv_rep.text
    assert "text/csv" in csv_rep.headers["content-type"]

def test_documents_upload_download_expiry(client):
    a = register(client); b = register(client); t = a["token"]
    content = b"%PDF-1.4 fake bill of lading"
    r = client.post("/api/documents/upload", headers=auth(t),
                    files={"file": ("bol.pdf", content, "application/pdf")},
                    data={"title": "BOL", "expires_at": "2020-01-01T00:00:00Z"})
    assert r.status_code == 201, r.text
    doc = r.json()
    assert doc["sha256"] == hashlib.sha256(content).hexdigest()
    dl = client.get(f"/api/documents/{doc['id']}/download", headers=auth(t))
    assert dl.status_code == 200 and dl.content == content
    assert client.get(f"/api/documents/{doc['id']}/download",
                      headers=auth(b["token"])).status_code == 404
    bad = client.post("/api/documents/upload", headers=auth(t),
                      files={"file": ("evil.exe", b"MZ", "application/octet-stream")})
    assert bad.status_code == 422
    alerts = client.get("/api/documents/expiry-alerts", headers=auth(t)).json()
    assert any(d["id"] == doc["id"] and d["expired"] for d in alerts["documents"])

def test_approvals_threshold_stages_history(client):
    a = register(client); t = a["token"]
    create(client, t, "approval_configs",
           {"name": "cost rule", "resource_type": "costs", "threshold_amount": "500",
            "stages": ["operations_manager", "finance_manager"]})
    big = create(client, t, "costs", {"name": "Big cost", "total_amount": "900.00", "status": "pending"})
    small = create(client, t, "costs", {"name": "Small", "total_amount": "10.00", "status": "pending"})
    approvals = client.get("/api/resources/approvals", headers=auth(t)).json()["items"]
    mine = [x for x in approvals if x["resource_id"] == big["id"]]
    assert len(mine) == 1 and mine[0]["stages"] == ["operations_manager", "finance_manager"]
    assert not [x for x in approvals if x["resource_id"] == small["id"]]
    aid = mine[0]["id"]
    fin, _ = make_user(client, t, "fin2@example.com", "finance_manager")
    # wrong stage role first
    assert client.post(f"/api/approvals/{aid}/approve", headers=auth(fin)).status_code == 403
    ops, _ = make_user(client, t, "ops1@example.com", "operations_manager")
    step1 = client.post(f"/api/approvals/{aid}/approve", headers=auth(ops))
    assert step1.status_code == 200 and step1.json()["status"] == "pending"
    assert step1.json()["current_stage"] == 1 and len(step1.json()["history"]) == 1
    step2 = client.post(f"/api/approvals/{aid}/approve", headers=auth(fin))
    assert step2.json()["status"] == "approved" and len(step2.json()["history"]) == 2
    assert client.get(f"/api/resources/costs/{big['id']}",
                      headers=auth(t)).json()["status"] == "approved"
    assert client.post(f"/api/approvals/{aid}/approve", headers=auth(t)).status_code == 409

def test_notifications_email_adapter_and_invites(client):
    a = register(client); t = a["token"]
    note = create(client, t, "notifications",
                  {"name": "Delay", "title": "Delay", "email": "cust@example.com",
                   "status": "unread"})
    assert note["email_sent"] is False if "email_sent" in note else True
    sent = client.post(f"/api/notifications/{note['id']}/send", headers=auth(t))
    assert sent.status_code == 200
    assert sent.json()["email_sent"] is False  # SMTP unconfigured in tests
    assert sent.json()["email_status"] == "unconfigured"
    invite = client.post("/api/team-invites", headers=auth(t),
                         json={"email": "newdisp@example.com", "role": "dispatcher"})
    assert invite.status_code == 201, invite.text
    token = invite.json()["invite_token"]
    assert "invite_token_hash" not in invite.json()
    bad = client.post(f"/api/team-invites/{invite.json()['id']}/accept",
                      json={"token": "wrong", "password": "password123"})
    assert bad.status_code == 400
    ok = client.post(f"/api/team-invites/{invite.json()['id']}/accept",
                     json={"token": token, "password": "password123", "name": "New Disp"})
    assert ok.status_code == 200 and ok.json()["user"]["role"] == "dispatcher"
    assert ok.json()["company"]["id"] == a["company"]["id"]

def test_license_grace_offline_no_data_lock(client):
    a = register(client, hosting="self_hosted"); t = a["token"]
    info = client.get("/api/license", headers=auth(t)).json()
    assert info["data_lock"] is False
    key = sign_license({"slug": a["company"]["slug"], "plan": "self_hosted",
                        "entitlements": ["logistics", "reports", "api", "sso"],
                        "expires_at": "2020-01-01T00:00:00Z"})
    assert client.post("/api/license/validate", headers=auth(t),
                       json={"license_key": key}).json()["valid"] is True
    assert client.post("/api/license/validate", headers=auth(t),
                       json={"license_key": key + "x"}).status_code == 400
    act = client.post("/api/license/activate", headers=auth(t), json={"license_key": key})
    assert act.status_code == 200 and act.json()["status"] == "expired"
    # expired beyond grace: writes blocked, reads/exports still work (no data lock)
    assert client.post("/api/resources/customers", headers=auth(t),
                       json={"name": "x"}).status_code == 403
    assert client.get("/api/resources/customers", headers=auth(t)).status_code == 200
    assert client.get("/api/reports/customers", headers=auth(t),
                      params={"format": "csv"}).status_code == 200
    # grace window license
    b = register(client, hosting="self_hosted")
    from datetime import datetime, timezone, timedelta
    grace_key = sign_license({"slug": b["company"]["slug"], "plan": "self_hosted",
                              "entitlements": ["logistics"],
                              "expires_at": (datetime.now(timezone.utc) - timedelta(days=2)).isoformat()})
    act = client.post("/api/license/activate", headers=auth(b["token"]),
                      json={"license_key": grace_key})
    assert act.json()["status"] == "grace"
    assert client.post("/api/resources/customers", headers=auth(b["token"]),
                       json={"name": "grace ok"}).status_code == 201

def test_audit_logs(client):
    a = register(client); t = a["token"]
    create(client, t, "customers", {"name": "Audited"})
    logs = client.get("/api/audit-logs", headers=auth(t)).json()
    assert any(l["action"] == "create" and l["resource"] == "customers" for l in logs)
    disp, _ = make_user(client, t, "disp2@example.com", "dispatcher")
    assert client.get("/api/audit-logs", headers=auth(disp)).status_code == 403
