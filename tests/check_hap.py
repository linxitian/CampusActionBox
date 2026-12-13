"""Fail closed if packaging left a local credential or an unexpected application profile in a HAP."""

import argparse
import json
import zipfile
from pathlib import Path
from dotenv import dotenv_values

parser = argparse.ArgumentParser()
parser.add_argument("hap", type=Path)
parser.add_argument("--bundle", required=True)
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
config = dotenv_values(root / "backend/.env", interpolate=False)
values = [config.get(key, "") for key in ("AI_API_KEY", "DEV_ACCESS_TOKEN")]
secrets = [value.encode() for value in values if value]
with zipfile.ZipFile(args.hap) as archive:
    assert archive.testzip() is None, "corrupt archive"
    entries = archive.namelist()
    assert "ets/modules.abc" in entries and "module.json" in entries
    module = json.loads(archive.read("module.json"))
    assert module["app"]["bundleName"] == args.bundle
    assert any(a["name"] == "EntryAbility" for a in module["module"]["abilities"])
    assert any(
        a["name"] == "CampusForm" for a in module["module"]["extensionAbilities"]
    )
    for file in (root / "frontend/database").glob("*.sql"):
        assert archive.read("resources/rawfile/" + file.name) == file.read_bytes(), (
            file.name
        )
    for name in entries:
        assert Path(name).name not in {".env", "backend.env", "campus-client.json"}
        body = archive.read(name)
        assert not any(secret in body for secret in secrets), (
            "credential found in app package"
        )
print(
    "PASS HAP",
    args.bundle,
    len(entries),
    "entries, packaged SQL, ability and form;",
    len(secrets),
    "configured secret values checked",
)
