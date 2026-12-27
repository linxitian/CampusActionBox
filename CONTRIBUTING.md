# Contributing to CampusActionBox

Thank you for your interest in contributing to **CampusActionBox**!

## Ways to Contribute

- **Report bugs**: Open an issue with clear reproduction steps, expected vs. actual behavior, and whether the issue occurred offline or with the FastAPI backend connected.
- **Suggest improvements**: Describe the student workflow, edge cases, and how it fits the local-first, draft-before-commit model in [`contracts/business-rules.md`](contracts/business-rules.md).
- **Submit Pull Requests**: Keep changes focused, preserve symmetry between backend (`backend/campus/`) and frontend (`frontend/entry/src/main/ets/domain/`), and include regression tests.

## Local Development Workflow

1. Fork the repository and create a branch from `main`.
2. Prepare environments (see [`README.md`](README.md)):
   ```sh
   uv sync --project backend --locked --python 3.12 --no-python-downloads
   (cd frontend && ohpm install)
   ```
3. Run the full verification suite before opening a PR:
   ```sh
   tools/dev.sh verify
   backend/.venv/bin/ruff check --select E,F,W --ignore E501 backend/
   ```
4. If you modify shared contracts (`contracts/`) or SQL migrations, regenerate and sync before verifying:
   ```sh
   backend/.venv/bin/python -B contracts/generate_schemas.py
   backend/.venv/bin/python -B tools/sync_contracts.py
   tools/dev.sh verify
   ```
5. If you modify HarmonyOS ArkTS/ArkUI code under `frontend/`, verify native compilation with:
   ```sh
   tools/dev.sh build
   ```

## Coding & Safety Guidelines

- **Frontend (ArkTS / TypeScript)**: Follow the existing single-quote, no-semicolon, strict TypeScript style; avoid `Object.assign` in `.ets` files; never display internal enum/type names in user-facing UI copy.
- **Backend (Python 3.12)**: Use `from __future__ import annotations` and strict Pydantic models. Keep the constraints in `scheduler/problem.py`, `constraints.py` and `validate.py` consistent with the device rules in `domain/PlanProblem.ts` and `PlanValidation.ts`. Add shared cases to [behavior-cases.json](contracts/fixtures/behavior-cases.json) when changing time or lock semantics.
- **Secrets & Test Data**: Never commit `backend/.env`, `campus-client.json`, signing certificates, `.hap` artifacts, or real user databases. Keep all automated tests on synthetic fixtures or isolated QA bundles.

## Pull Request Checklist

- [ ] `tools/dev.sh verify` passes with zero failures (pytest, bidirectional interop, Node SQLite tests, contract checks, strict `tsc`).
- [ ] `tools/dev.sh build` succeeds cleanly (when `frontend/` is touched).
- [ ] New behavior or bug fixes include targeted unit/regression tests.
- [ ] No secrets, tokens, or stray local files are staged.
