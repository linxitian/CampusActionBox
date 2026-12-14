# CampusActionBox

English | [简体中文](README.zh-CN.md)

A native HarmonyOS (ArkTS/ArkUI) AI schedule organizer and task planner built for university students. It turns notice text, screenshots, and course timetables into editable plans and schedules work around semesters, personal routines, and step dependencies. **Today**, **Tasks**, **Timetable**, and **Me** share an encrypted on-device relational database. First launch starts completely empty—synthetic test data is only ever created inside isolated QA bundles or test databases.

## Highlights

- **Multimodal AI Import & Draft Preview**: Paste announcements or import up to 5 screenshots (including course timetables and historical notices with explicit publication dates). Review and refine proposals over multi-turn dialogue (e.g., splitting/merging steps, adjusting durations, overriding daily cutoffs on explicit command) before anything is committed.
- **Untimed Inbox ("信息待定")**: Save raw notes, images, or partial notices without forcing fake times. Batch-select items to complete with AI, ignore/restore prompts, or delete atomically.
- **Deterministic CP-SAT + Offline Planning**: Lexicographic OR-Tools CP-SAT solver on the backend paired with a symmetric on-device planner and validator in TypeScript. Respects courses, fixed events, protected windows, daily caps, step DAG dependencies, in-place extension, and zero-gap block coalescing.
- **Interactive Timetable & Full Undo**: Tap blank slots to quick-add, long-press to drag or resize blocks, resolve overlapping groups, mark completions with custom actual minutes, and undo mutations atomically.
- **Privacy-First Architecture**: Local encrypted RDB is the single source of truth. The FastAPI backend is stateless; automatic background replanning strips titles, descriptions, locations, and teachers before requesting optional LLM ordering guidance.

## Try It Locally

1. Open `frontend/` in DevEco Studio (verified on HarmonyOS SDK API 26 with the Mate 90 Pro emulator; main bundle ID: `com.linxitian.campusactionbox`).
2. During first-run onboarding, pick your daily limit, preferred focus length, and break interval—or skip straight in. Missing semester dates or period times can be filled in later via **Untimed** or **Me → Settings & Preferences → Semester & Periods**.
3. Open **Today → AI Import** and paste text or select screenshots. For example: *"Class meeting tomorrow 15:00–16:00 at Mingde Building A302; Computer Networks lab report due Friday 17:00."* Relative dates resolve in the device's local timezone.
4. Review the preview, try conversational edits like splitting a step or extending pending work past 21:00, or stage the draft to continue later under **Staged Drafts**. Formal data only updates when you confirm.
5. Even a single sentence or image can be imported directly. Untimed items can be selected in batch to supplement with AI, ignore, restore, or delete.
6. Use **Plan Schedule** inside a task detail view to plan a single task, or **Me → Time Planning** for a global schedule pass. Routine settings separate one-off date rules from repeating weekly rules.
7. Tap blank grid areas in **Timetable** to quick-add, long-press cards to move or resize them, tap hollow circles to complete, and revert or log actual minutes from completion history.

## Local Development Setup

Run all commands from the repository root. Scripts reuse your existing DevEco Studio toolchain, SDK, emulator, and Python 3.12 environment.

- Set `STUDIO` to your DevEco Studio `Contents` path (or rely on existing `DEVECO_SDK_HOME`, `JAVA_HOME`, and `PATH`).
- On a fresh checkout, prepare dependencies with:
  ```sh
  uv sync --project backend --locked --python 3.12 --no-python-downloads
  (cd frontend && ohpm install)
  ```
- Configure `backend/.env` from [`backend/.env.example`](backend/.env.example) with your OpenAI-compatible API base URL, API key, text/vision model names, and a separate client access token. Never commit `.env` or client token files. Core offline workflows continue to work even without an LLM configured.

Start the stateless backend server in Terminal 1 (binds to host loopback by default):

```sh
tools/dev.sh server
```

In Terminal 2, verify your emulator target and build/install the debug HAP with HDC reverse port forwarding:

```sh
hdc list targets -v
tools/dev.sh install 127.0.0.1:5555
```

- `tools/dev.sh build`: Builds and verifies the debug HAP (`frontend/entry/build/default/outputs/default/entry-default-unsigned.hap`). Signed builds are required for real devices and release distribution.
- `tools/dev.sh connect 127.0.0.1:5555`: Re-establishes HDC port forwarding after an emulator restart (`CAB_PORT` overrides the default local port `18733`). Health check: `http://127.0.0.1:18733/api/v1/health`.
- `CAB_PRODUCT=qa tools/dev.sh install 127.0.0.1:5555`: Installs an isolated QA bundle (`com.linxitian.campusactionbox.qa`) without touching your main bundle's database.
- Self-hosted HTTPS backends can be configured inside the app under **Settings & Preferences → AI Service** (endpoint ending in `/api/v1` + client token). Local backups export plaintext JSON and require confirmation before restoring.

## Verification & Contract Sync

```sh
tools/dev.sh verify
backend/.venv/bin/python -B tests/deployment_smoke.py
```

`tools/dev.sh verify` runs schema/contract checks, pytest + Hypothesis suites, bidirectional Python/TypeScript solver interop tests, native Node SQLite tests, and strict HarmonyOS SDK TypeScript checks.

For live LLM integration tests (makes real model calls using synthetic fixtures):

```sh
backend/.venv/bin/python -B tests/live_ai.py
backend/.venv/bin/python -B tests/live_ai.py relative dialogue partial replan
```

Whenever shared contracts or SQL migrations change, regenerate schemas and sync across backend and frontend:

```sh
backend/.venv/bin/python -B contracts/generate_schemas.py
backend/.venv/bin/python -B tools/sync_contracts.py
tools/dev.sh verify
```

## Documentation

| Entry | Contents |
|---|---|
| [Development Log](docs/DEVELOPMENT_LOG.md) · [Acceptance](docs/ACCEPTANCE.md) | Milestone logs, verification scope, and limitations |
| [Development Order](docs/DEVELOPMENT.md) · [PRD](docs/PRD.md) · [UI Design](docs/UI_DESIGN.md) | Product behavior, flows, and visual specs (`design/`) |
| [Architecture](docs/ARCHITECTURE.md) · [Database](docs/DATABASE.md) · [Algorithms](docs/ALGORITHMS.md) | Data model, commands, CP-SAT scheduling, reminders, and recovery |
| [API Reference](docs/API.md) · [OpenAPI](contracts/openapi.json) · [Business Rules](contracts/business-rules.md) | Shared wire contracts and scheduling invariants |
| [Test Plan](docs/TEST_PLAN.md) · [Deployment](deploy/README.md) | Test matrix, container setup, and remote deployment |

## Privacy & Runtime Notes

The backend is a stateless FastAPI compute service. Automatic replanning strips titles, descriptions, locations, and instructor names; explicit AI import and refinement requests send only the current input and required schedule context (see [API Reference](docs/API.md)). System notifications, desktop cards, and background tasks depend on device and app permissions.

## Contributors

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening an issue or pull request.

<table>
  <tr>
    <td align="center">
      <a href="https://github.com/linxitian">
        <img src="https://avatars.githubusercontent.com/u/99585804?v=4" width="64" alt="linxitian" /><br />
        <sub><b>linxitian</b></sub>
      </a><br />
      <sub>Creator &amp; Maintainer</sub>
    </td>
  </tr>
</table>
