"""Authentication and bounded, redacted request/response handling for the stateless service."""

from __future__ import annotations

import hmac
import json
import re
import time
from collections import OrderedDict, deque
from functools import lru_cache
from typing import TypeVar
from uuid import uuid4

from fastapi import Request
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from jsonschema import Draft202012Validator, FormatChecker
from starlette.types import ASGIApp, Receive, Send, Scope, Message
from starlette.datastructures import Headers
from starlette.exceptions import HTTPException

from .config import ROOT, MAX_IMAGES, MAX_IMAGE, MAX_JSON, Config
from .dto import Wire, Error

SPEC = json.loads((ROOT.parent / "contracts/openapi.json").read_text())
PREFIX = "/api/v1"
T = TypeVar("T", bound=Wire)


class Failure(Exception):
    def __init__(self, status: int, code: str, message: str, details: list[str] | None = None):
        self.status, self.code, self.message = status, code, message
        self.details = details or []
        super().__init__(code)


def invalid(message: str) -> Failure:
    return Failure(422, "INVALID_DOMAIN", message)


def stale() -> Failure:
    return Failure(409, "REVISION_MISMATCH", "日程已更新，请核对最新安排。")


def error_response(request_id: str, exc: Failure) -> JSONResponse:
    body = Error(
        requestId=request_id,
        code=exc.code,
        message=exc.message,
        retryable=exc.status in (429, 502, 503, 504),
        details=exc.details,
    )
    return JSONResponse(body.model_dump(), status_code=exc.status, headers={"Cache-Control": "no-store"})


@lru_cache
def validator(name: str) -> Draft202012Validator:
    return Draft202012Validator(
        {"$ref": "#/components/schemas/" + name, "components": SPEC["components"]},
        format_checker=FormatChecker(),
    )


def decode(cls: type[T], raw: bytes | str, request: Request | None = None) -> T:
    try:
        value = json.loads(raw)
    except (ValueError, UnicodeError, RecursionError) as e:
        raise Failure(400, "MALFORMED_JSON", "请求不是有效的 JSON。") from e
    if request is not None and isinstance(value, dict):
        rid = value.get("requestId")
        if isinstance(rid, str) and re.fullmatch(r"[a-zA-Z0-9:_-]{1,128}", rid):
            request.state.request_id = rid
    try:
        # Pydantic is strict on JSON input. Schema validation also enforces uniqueItems,
        # RFC3339 offsets and the difference between omitted and explicitly null fields.
        dto = cls.model_validate_json(raw)
        problem = next(validator(cls.__name__).iter_errors(value), None)
        if problem is not None:
            raise Failure(422, "INVALID_INPUT", "请求字段不符合接口约定。", [problem.json_path[:120]])
        return dto
    except (ValidationError, RecursionError, OverflowError) as e:
        raise Failure(422, "INVALID_INPUT", "请检查请求中的日期、字段和数据格式。") from e


async def read_json(request: Request, cls: type[T]) -> T:
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        raise Failure(400, "CONTENT_TYPE", "请使用 JSON 提交。")
    return decode(cls, await request.body(), request)


def result(model: Wire) -> JSONResponse:
    return JSONResponse(
        model.model_dump(mode="json", exclude_unset=True), headers={"Cache-Control": "no-store"}
    )


class Guard:
    """Reject oversized bodies before allocating them, including chunked uploads."""

    def __init__(self, app: ASGIApp, config: Config):
        self.app = app
        self.config = config
        self.hits: deque[float] = deque()
        # Bound memory independently of the number of unauthenticated sources.
        self.sources: OrderedDict[str, tuple[float, int]] = OrderedDict()

    def check_source(self, scope: Scope, now: float) -> None:
        # The ASGI server supplies the peer. Never accept arbitrary forwarded headers here.
        peer = scope.get("client")
        key = peer[0] if peer else "unknown"
        start, count = self.sources.pop(key, (now, 0))
        if now - start >= 60:
            start, count = now, 0
        self.sources[key] = (start, count + 1)
        if len(self.sources) > 1024:
            self.sources.popitem(last=False)
        if count >= max(30, self.config.requests_per_minute * 2):
            raise Failure(429, "RATE_LIMIT", "请求过于频繁，请稍后再试。")

    async def __call__(self, scope: Scope, receive: Receive, send: Send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        state = scope.setdefault("state", {})
        state["request_id"] = uuid4().hex
        headers = Headers(scope=scope)
        limit = MAX_JSON
        if headers.get("content-type", "").lower().startswith("multipart/form-data"):
            limit += MAX_IMAGES * MAX_IMAGE + 65536
        total = 0
        started = False

        async def limited() -> Message:
            nonlocal total
            msg = await receive()
            total += len(msg.get("body", b""))
            if total > limit:
                raise Failure(413, "TOO_LARGE", "上传内容超过大小限制。")
            return msg

        async def protected_send(msg: Message):
            nonlocal started
            if msg["type"] == "http.response.start":
                started = True
            await send(msg)

        try:
            if scope["path"] != PREFIX + "/health" or scope["method"] != "GET":
                now = time.monotonic()
                self.check_source(scope, now)
                if not self.config.token or (
                    self.config.require_expiry and self.config.token_expiration is None
                ):
                    raise Failure(503, "UNCONFIGURED", "服务尚未设置访问令牌。")
                provided = headers.get("authorization", "").encode()
                if (
                    self.config.token_expiration is not None
                    and time.time() >= self.config.token_expiration
                ) or not hmac.compare_digest(provided, ("Bearer " + self.config.token).encode()):
                    raise Failure(401, "UNAUTHORIZED", "请检查服务地址和访问令牌。")
                while self.hits and self.hits[0] < now - 60:
                    self.hits.popleft()
                if len(self.hits) >= self.config.requests_per_minute:
                    raise Failure(429, "RATE_LIMIT", "请求过于频繁，请稍后再试。")
                self.hits.append(now)
            length = headers.get("content-length", "0")
            if not length.isdecimal() or len(length) > 12:
                raise Failure(400, "BAD_LENGTH", "请求长度不正确。")
            if int(length) > limit:
                raise Failure(413, "TOO_LARGE", "上传内容超过大小限制。")
            return await self.app(scope, limited, protected_send)
        except Exception as exc:
            if started:
                raise
            if isinstance(exc, Failure):
                problem = exc
            elif isinstance(exc, HTTPException):
                problem = Failure(exc.status_code, "BAD_REQUEST", "请求格式不正确。")
            else:
                # Never include upstream responses, request data or tokens in logs.
                import logging

                logging.getLogger("campus").error(
                    "Request %s failed (%s)", state["request_id"], type(exc).__name__
                )
                problem = Failure(500, "INTERNAL", "服务暂时无法处理请求。")
            await error_response(state["request_id"], problem)(scope, receive, send)
