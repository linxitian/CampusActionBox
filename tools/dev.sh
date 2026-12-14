#!/usr/bin/env bash
# Use the existing Studio / SDK / Python environment. No installations or simulator creation.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
py="$root/backend/.venv/bin/python"
action="${1:-help}"
product="${CAB_PRODUCT:-default}"
port="${CAB_PORT:-18733}"
bundle=com.linxitian.campusactionbox
case "$product" in
  qa|checks) bundle="$bundle.$product" ;;
  default) ;;
  *) echo "CAB_PRODUCT must be default, qa or checks" >&2; exit 2 ;;
esac
[[ "$port" =~ ^[1-9][0-9]{0,4}$ && "$port" -le 65535 ]] || { echo "Invalid CAB_PORT" >&2; exit 2; }
if [[ "$action" == help || "$action" == --help ]]; then
  echo "Usage: tools/dev.sh server | verify | build | install <hdc-target> | connect <hdc-target>"
  echo "Set STUDIO to the DevEco Studio Contents directory if the tools are not on PATH."
  echo "CAB_PRODUCT=qa or checks selects a separate app, CAB_PORT defaults to 18733."
  exit 0
fi
if [[ ! -x "$py" ]]; then
  echo "Prepare the project environment first with uv sync --project backend --locked --python 3.12" >&2
  exit 1
fi
if [[ "$action" == server ]]; then
  cd backend
  exec "$py" -B -m uvicorn campus.main:app --host 127.0.0.1 --port "$port" --no-access-log --no-server-header
fi
if [[ -n "${STUDIO:-}" ]]; then
  [[ -d "$STUDIO/sdk" ]] || { echo "Invalid STUDIO directory" >&2; exit 2; }
  export DEVECO_SDK_HOME="${DEVECO_SDK_HOME:-$STUDIO/sdk}"
  export JAVA_HOME="${JAVA_HOME:-$STUDIO/jbr/Contents/Home}"
  export PATH="$STUDIO/tools/node/bin:$DEVECO_SDK_HOME/default/openharmony/toolchains:$STUDIO/tools/hvigor/bin:$STUDIO/tools/ohpm/bin:$JAVA_HOME/bin:$PATH"
fi
if [[ "$action" == verify ]]; then
  "$py" -B tests/validate_contract.py
  (cd backend && .venv/bin/python -B -m pytest -q)
  TZ=Asia/Shanghai node --import ./tests/native/load.mjs --test tests/native/*.test.mjs
  tsc="${DEVECO_SDK_HOME:?Set DEVECO_SDK_HOME or STUDIO}/default/openharmony/ets/build-tools/ets-loader/node_modules/typescript/lib/tsc.js"
  node "$tsc" --noEmit --strict --noUnusedLocals --noUnusedParameters --skipLibCheck --target es2022 --module es2022 --moduleResolution node frontend/entry/src/main/ets/{domain,data}/*.ts
  echo "Host checks passed. Use build or install for native validation."
  exit 0
fi
if [[ "$action" == install || "$action" == connect ]]; then
  device="${2:?Provide a target from hdc list targets -v}"
  hdc list targets -v | awk -v target="$device" '$1 == target && /Connected/ { found=1 } END { exit !found }' ||
    { echo "Device is not connected: $device" >&2; exit 1; }
  device_cmd=(hdc -t "$device")
elif [[ "$action" != build ]]; then
  echo "Unknown action. Run tools/dev.sh help." >&2
  exit 2
fi
hap="$root/frontend/entry/build/$product/outputs/default/entry-default-unsigned.hap"
if [[ "$action" == build || "$action" == install ]]; then
  (cd frontend && hvigorw --mode module -p "product=$product" -p module=entry@default -p buildMode=debug assembleHap --daemon)
  test -s "$hap"
  "$py" -B tests/check_hap.py "$hap" --bundle "$bundle"
  [[ "$action" == build ]] && exit 0
  "${device_cmd[@]}" shell aa force-stop "$bundle" >/dev/null || true
  installed="$("${device_cmd[@]}" install -r "$hap")"
  printf '%s\n' "$installed"
  [[ "$installed" == *'install bundle successfully'* ]] || exit 1
fi
# First launch creates the application sandbox on the selected emulator.
"${device_cmd[@]}" shell aa start -a EntryAbility -b "$bundle"
sleep 2
args=(--device "$device" --port "$port")
if [[ "$product" != default ]]; then args+=("--$product"); fi
"$py" -B tools/connect_emulator.py "${args[@]}"
"${device_cmd[@]}" shell aa force-stop "$bundle"
sleep .8
"${device_cmd[@]}" shell aa start -a EntryAbility -b "$bundle"
sleep 2
"${device_cmd[@]}" shell pidof "$bundle" | grep -E '^[[:digit:] ]+[[:space:]]*$'
echo "Ready on $device — $bundle"
