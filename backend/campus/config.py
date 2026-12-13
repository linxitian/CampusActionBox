from __future__ import annotations

import os
from datetime import datetime
from pathlib import Path
from dataclasses import dataclass, field
from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parents[1]
MAX_IMAGE = 10 * 1024 * 1024
MAX_IMAGES = 5
MAX_JSON = 3 * 1024 * 1024
MAX_HORIZON = 30


@dataclass(frozen=True)
class Config:
    token: str = field(default="", repr=False)
    base: str = ""
    key: str = field(default="", repr=False)
    text_model: str = ""
    vision_model: str = ""
    timeout: float = 60
    requests_per_minute: int = 60
    solver_workers: int = 2
    token_expiration: float | None = None
    require_expiry: bool = False

    @classmethod
    def load(cls) -> Config:
        values = dict(dotenv_values(ROOT / ".env", interpolate=False))
        values.update(os.environ)

        def get(name: str, default: str = "") -> str:
            return (values.get(name) or default).strip()

        expires = get("ACCESS_TOKEN_EXPIRES_AT")
        stamp = None
        if expires:
            try:
                deadline = datetime.fromisoformat(expires)
                if not deadline.tzinfo:
                    raise ValueError()
                stamp = deadline.timestamp()
            except (ValueError, OverflowError):
                raise ValueError("ACCESS_TOKEN_EXPIRES_AT needs an ISO 8601 offset") from None

        return cls(
            token=get("DEV_ACCESS_TOKEN"),
            token_expiration=stamp,
            require_expiry=get("CAB_ENV").lower() == "production",
            base=get("AI_BASE_URL").rstrip("/"),
            key=get("AI_API_KEY"),
            text_model=get("AI_TEXT_MODEL"),
            vision_model=get("AI_VISION_MODEL"),
            timeout=min(180, max(1, float(get("AI_TIMEOUT_SECONDS", "75")))),
            requests_per_minute=max(1, int(get("REQUESTS_PER_MINUTE", "60"))),
            solver_workers=min(8, max(1, int(get("SOLVER_CONCURRENCY", "2")))),
        )
