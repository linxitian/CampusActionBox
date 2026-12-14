"""Send the local client settings to this debug application's private files over hdc."""

import argparse
import json
import os
import subprocess
import tempfile
from pathlib import Path

from dotenv import dotenv_values

root = Path(__file__).resolve().parent.parent
parser = argparse.ArgumentParser()
parser.add_argument("--device", required=True)
parser.add_argument("--port", type=int, default=18733)
variants = parser.add_mutually_exclusive_group()
variants.add_argument("--qa", action="store_true")
variants.add_argument("--checks", action="store_true")
args = parser.parse_args()
bundle = "com.linxitian.campusactionbox" + (".qa" if args.qa else ".checks" if args.checks else "")
hdc = ["hdc", "-t", args.device]
port = f"tcp:{args.port}"


def run(*args):
    p = subprocess.run(hdc + list(args), check=True, text=True, capture_output=True)
    if "[Fail]" in p.stdout or "failed" in p.stdout.lower():
        raise SystemExit((p.stdout + p.stderr)[:400])
    return p.stdout


existing = run("fport", "ls")
if not any(
    args.device in l and l.count(port) == 2 and "Reverse" in l
    for l in existing.splitlines()
):
    print(run("rport", port, port).strip())
token = dotenv_values(root / "backend/.env", interpolate=False).get("DEV_ACCESS_TOKEN")
if not token:
    raise SystemExit("Set DEV_ACCESS_TOKEN in backend/.env")
wire = {"base": f"http://127.0.0.1:{args.port}/api/v1", "token": token}
with tempfile.NamedTemporaryFile(
    mode="w", dir=os.environ.get("TMPDIR", root), prefix="cab-client-"
) as f:
    json.dump(wire, f)
    f.flush()
    remote = "data/storage/el2/base/haps/entry/files/campus-client.json"
    out = run("file", "send", "-b", bundle, f.name, remote)
    if "FileTransfer finish" not in out:
        raise SystemExit(out[:300])
    print("Private debug client configuration transferred:", bundle)
