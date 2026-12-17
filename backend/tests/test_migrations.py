import os, sqlite3, subprocess, sys, tempfile

def test_alembic_upgrade_downgrade():
    tmp = tempfile.mkdtemp()
    db_path = os.path.join(tmp, "migrate.db")
    env = {**os.environ, "DATABASE_URL": f"sqlite:///{db_path}",
           "JWT_SECRET": "test-secret"}
    backend = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    up = subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"],
                        cwd=backend, env=env, capture_output=True, text=True)
    assert up.returncode == 0, up.stderr
    tables = {r[0] for r in sqlite3.connect(db_path).execute(
        "SELECT name FROM sqlite_master WHERE type='table'")}
    for expected in ("companies", "users", "shipments", "transport_orders", "vehicles",
                     "deliveries", "tracking_events", "audit_logs", "document_blobs"):
        assert expected in tables, expected
    assert len(tables) >= 34
    down = subprocess.run([sys.executable, "-m", "alembic", "downgrade", "base"],
                          cwd=backend, env=env, capture_output=True, text=True)
    assert down.returncode == 0, down.stderr
    tables = {r[0] for r in sqlite3.connect(db_path).execute(
        "SELECT name FROM sqlite_master WHERE type='table'")}
    assert "shipments" not in tables and "companies" not in tables
