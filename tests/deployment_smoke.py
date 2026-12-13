"""Check the service file layout using the project's interpreter and a loopback-only worker.

No container runtime or model credentials are needed. This does not validate a Docker build or TLS.
"""

import datetime
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
from pathlib import Path

import httpx


ROOT = Path(__file__).resolve().parents[1]


def main():
    with tempfile.TemporaryDirectory(dir=ROOT, prefix=".deploy-check-") as folder:
        base = Path(folder)
        backend = base / "backend"
        for f in (ROOT / "backend/campus").rglob("*.py"):
            path = base / f.relative_to(ROOT)
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(f, path)
        (base / "contracts").mkdir()
        shutil.copyfile(
            ROOT / "contracts/openapi.json", base / "contracts/openapi.json"
        )
        key = secrets.token_urlsafe(32)
        expires = (
            datetime.datetime.now(datetime.UTC) + datetime.timedelta(minutes=10)
        ).isoformat()
        env = {
            k: os.environ[k]
            for k in ("PATH", "TMPDIR", "LANG", "LC_ALL")
            if k in os.environ
        }
        env.update(
            CAB_ENV="production", DEV_ACCESS_TOKEN=key, ACCESS_TOKEN_EXPIRES_AT=expires
        )
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            sock.listen()
            base_url = f"http://127.0.0.1:{sock.getsockname()[1]}/api/v1/"
            proc = subprocess.Popen(
                [
                    sys.executable,
                    "-B",
                    "-m",
                    "uvicorn",
                    "campus.main:app",
                    "--fd",
                    str(sock.fileno()),
                    "--no-access-log",
                    "--no-server-header",
                ],
                env=env,
                cwd=backend,
                pass_fds=(sock.fileno(),),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
            )
            try:
                with httpx.Client(base_url=base_url, trust_env=False, timeout=20) as c:
                    assert c.get("health").json() == {"status": "ok"}
                    assert c.get("capabilities").status_code == 401
                    c.headers["Authorization"] = "Bearer " + key
                    info = c.get("capabilities").json()
                    assert info["solver"] and not info["text"] and not info["vision"]
                    fixture = json.loads(
                        (ROOT / "contracts/fixtures/plan-request.json").read_text()
                    )
                    r = c.post("schedule/plan", json=fixture)
                    r.raise_for_status()
                    result = r.json()
                    assert result["solverStatus"] in ("FEASIBLE", "OPTIMAL", "FALLBACK")
                    assert c.post(
                        "schedule/validate",
                        json={"snapshot": fixture["snapshot"], "result": result},
                    ).json()["valid"]
                    print(
                        "PASS staged service boot, health, authentication, capabilities, plan and verification"
                    )
            finally:
                proc.terminate()
                try:
                    output = proc.communicate(timeout=8)[0]
                except subprocess.TimeoutExpired:
                    proc.kill()
                    output = proc.communicate()[0]
                assert key.encode() not in output, "credential in process logs"


if __name__ == "__main__":
    main()
