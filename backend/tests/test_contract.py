import json
import sqlite3

import pytest
from openapi_spec_validator import validate
from fastapi.testclient import TestClient

from campus.boundary import Failure, SPEC, decode, validator
from campus.config import Config
from campus.dto import PlanRequest, PlanResult, Draft
from campus.main import create_app
from conftest import ROOT, fixture


def test_openapi_and_wire_roundtrip():
    validate(SPEC)
    for model, name in [
        (PlanRequest, "plan-request"),
        (PlanResult, "plan-result"),
        (Draft, "draft-example"),
    ]:
        value = decode(model, json.dumps(fixture(name)))
        validator(model.__name__).validate(value.model_dump(mode="json", exclude_unset=True))


def test_reject_stale_format_and_invalid_shape(plan):
    for key, v in (("now", "2026-10-01T00:00:00"), ("revision", True), ("rogue", "DROP TABLE")):
        with pytest.raises(Failure):
            decode(PlanRequest, json.dumps(plan | {"snapshot": plan["snapshot"] | {key: v}}))
    with pytest.raises(Failure) as exc:
        decode(PlanRequest, b"{")
    assert exc.value.status == 400


def test_migration_preserves_existing(tmp_path):
    file = tmp_path / "test.db"
    db = sqlite3.connect(file)
    files = sorted((ROOT / "frontend/database").glob("*.sql"))
    db.executescript(files[0].read_text())
    db.execute("INSERT INTO items(id,title,kind,created_at,updated_at) VALUES('a','合成','FLEXIBLE',0,0)")
    db.commit()
    for path in files[1:]:
        db.executescript(path.read_text())
    db.close()
    db = sqlite3.connect(file)
    assert db.execute("PRAGMA user_version").fetchone()[0] == len(files)
    assert db.execute("SELECT title,importance FROM items").fetchone() == ("合成", 50)
    assert db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    assert not db.execute("PRAGMA foreign_key_check").fetchall()
    db.close()
    for f in files:
        assert (
            ROOT / "frontend/entry/src/main/resources/rawfile" / f.name
        ).read_bytes() == f.read_bytes()


def test_public_health_and_private_api(client):
    assert client.get("/api/v1/health", headers={"Authorization": ""}).json() == {"status": "ok"}
    res = client.get("/api/v1/capabilities", headers={"Authorization": "Bearer secret-test"})
    assert res.status_code == 401
    validator("Error").validate(res.json())
    assert "secret-test" not in res.text
    capabilities = client.get("/api/v1/capabilities").json()
    validator("Capabilities").validate(capabilities)
    assert not capabilities["text"]
    assert client.get("/api/v1/items").status_code == 404


def test_limits_and_disabled_access():
    with TestClient(create_app(Config())) as c:
        assert c.get("/api/v1/capabilities").status_code == 503
    with TestClient(
        create_app(Config(token="t", requests_per_minute=2)), headers={"Authorization": "Bearer t"}
    ) as c:
        assert (
            c.post("/api/v1/ai/import/analyze", headers={"content-length": "5000000"}).status_code == 413
        )
        assert c.get("/api/v1/capabilities").status_code == 200
        assert c.get("/api/v1/capabilities").status_code == 429


def test_production_expiry(monkeypatch):
    import time

    for deadline, status in [(None, 503), (time.time() - 1, 401), (time.time() + 3600, 200)]:
        settings = Config(token="test-only", token_expiration=deadline, require_expiry=True)
        with TestClient(create_app(settings), headers={"Authorization": "Bearer test-only"}) as c:
            assert c.get("/api/v1/health").status_code == 200
            assert c.get("/api/v1/capabilities").status_code == status
    monkeypatch.setenv("ACCESS_TOKEN_EXPIRES_AT", "2026-12-13T09:00")
    with pytest.raises(ValueError, match="offset"):
        Config.load()
    monkeypatch.setenv("ACCESS_TOKEN_EXPIRES_AT", "2030-04-01T09:00:00+08:00")
    monkeypatch.setenv("CAB_ENV", "production")
    assert Config.load().require_expiry and Config.load().token_expiration is not None


def test_rate_before_auth_has_bounded_peer_state_and_independent_budget():
    from campus.boundary import Guard

    config = Config(token="t", requests_per_minute=2)
    with TestClient(create_app(config)) as c:
        for i in range(30):
            assert (
                c.get("/api/v1/capabilities", headers={"X-Forwarded-For": f"192.0.2.{i}"}).status_code
                == 401
            )
        assert c.get("/api/v1/capabilities").status_code == 429
        assert c.get("/api/v1/health").status_code == 200
    guard = Guard(create_app(config), config)
    for n in range(1100):
        guard.check_source({"client": (str(n), 0)}, 10)
    assert len(guard.sources) == 1024
    guard.check_source({"client": ("1099", 0)}, 70)
    assert guard.sources["1099"] == (70, 1)
