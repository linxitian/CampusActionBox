import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from campus.main import create_app
from campus.config import Config

ROOT = Path(__file__).resolve().parents[2]


def fixture(name):
    return json.loads((ROOT / f"contracts/fixtures/{name}.json").read_text())


@pytest.fixture
def client():
    app = create_app(Config(token="test-only", requests_per_minute=1000))
    with TestClient(app, headers={"Authorization": "Bearer test-only"}) as test:
        yield test


@pytest.fixture
def plan():
    return fixture("plan-request")
