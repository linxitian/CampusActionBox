from __future__ import annotations

import json
import logging
import re
from datetime import datetime, timedelta

from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse
from pydantic import AwareDatetime, TypeAdapter, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile

from ..boundary import PREFIX, Failure, read_json, result, decode, stale
from ..config import MAX_IMAGE, MAX_IMAGES, MAX_JSON
from ..dto import (
    Snapshot,
    TextInput,
    BreakdownRequest,
    BreakdownResult,
    EstimateRequest,
    EstimateResult,
    PreferenceRequest,
    PreferenceResult,
    RefineRequest,
    Draft,
    Error,
)
from ..scheduler.api import compute
from ..scheduler.timebox import zone, check
from ..scheduler.ordering import estimate
from . import prompts, conversation
from .provider import Provider, prepare_image
from .shapes import Findings, Parts, Three, PreferencePatch, Refinement
from .semantics import allocate, breakdown, preferences, preference_answer, scoped_preferences
from .drafts import create_draft, refine, refine_context, initial_request, summarize, set_steps, values
from .partial import allow_partial
from .academic import course_items, sessions

router = APIRouter(prefix=PREFIX + "/ai")


async def inputs(request: Request) -> tuple[str, Snapshot, str, datetime | None, list[bytes]]:
    path = request.url.path
    if not request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
        if path.endswith(("/image", "/mixed")):
            raise Failure(400, "IMAGE_REQUIRED", "请选择要识别的图片。")
        data = await read_json(request, TextInput)
        check(data.text.strip(), "请输入需要识别的内容。")
        return data.requestId, data.snapshot, data.text, data.referenceAt, []
    if path.endswith("/text"):
        raise Failure(400, "TEXT_REQUIRED", "本接口只接受文字。")
    images = []
    async with request.form(max_files=MAX_IMAGES + 1, max_fields=5, max_part_size=MAX_JSON) as form:
        check(
            not set(form.keys()) - {"requestId", "text", "referenceAt", "images", "snapshot"},
            "请求包含未知字段。",
        )
        files = form.getlist("images")
        if len(files) > MAX_IMAGES:
            raise Failure(413, "TOO_MANY_IMAGES", "一次最多选择五张图片。")
        check(files and all(isinstance(f, UploadFile) for f in files), "请上传有效图片。")
        rid = form.get("requestId")
        check(isinstance(rid, str) and 1 <= len(rid) <= 128, "请提供请求标识。")
        if re.fullmatch(r"[a-zA-Z0-9:_-]{1,128}", rid):
            request.state.request_id = rid
        raw = form.get("snapshot")
        text = form.get("text", "")
        check(isinstance(raw, str) and isinstance(text, str), "缺少本机日程快照。")
        snapshot = decode(Snapshot, raw)
        try:
            reference = (
                TypeAdapter(AwareDatetime).validate_python(form["referenceAt"])
                if form.get("referenceAt")
                else None
            )
        except ValidationError as exc:
            raise Failure(422, "REFERENCE_DATE", "请提供带时区的通知时间。") from exc
        for f in files:
            images.append(
                await run_in_threadpool(prepare_image, await f.read(MAX_IMAGE + 1), f.content_type or "")
            )
    return rid, snapshot, text, reference, images


def context(s: Snapshot, reference: datetime | None, images: bool) -> dict:
    tz = zone(s.preferences.timezone)
    base = reference or (None if images else s.now)
    local = base.astimezone(tz) if base else None
    return {
        "timezone": s.preferences.timezone,
        "referenceAt": local.isoformat() if local else None,
        "today": local.date().isoformat() if local else None,
        "tomorrow": (local.date() + timedelta(days=1)).isoformat() if local else None,
        "dayOfWeek": local.isoweekday() if local else None,
        "semesters": [t.model_dump(mode="json", exclude={"id", "name"}) for t in s.semesters[:4]],
    }


async def try_plan(request: Request, d: Draft, payload):
    try:
        if d.wholePlan:
            d.plan = await compute(request, payload, automatic=True)
        else:
            d.plan = await compute(request, payload)
    except Failure as exc:
        # The editable proposal already passed overlay and revision checks.
        # Do not discard it when the compute service has no capacity.
        if exc.status not in (413, 429, 503, 504) or not d.operations:
            raise
        d.plan = None
        d.planDeferred = True
    if d.plan and d.plan.solverStatus in ("INFEASIBLE", "UNKNOWN") and d.operations:
        d.plan = None
        d.planDeferred = True


async def propose(
    request: Request,
    s: Snapshot,
    d: Draft,
    rid: str,
    message: str,
    previous: Draft | None = None,
    reply: str | None = None,
):
    payload = initial_request(s, d, rid)
    if payload:
        await try_plan(request, d, payload)
    d.conversation = conversation.append(
        d.conversation, message, conversation.result_text(d, previous, reply)
    )
    return result(d)


def _wants_ndjson(request: Request) -> bool:
    return "application/x-ndjson" in request.headers.get("accept", "").lower()


def _line(payload: dict) -> bytes:
    return (json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


async def _understand(provider: Provider, found: Findings) -> None:
    for f in found.items:
        if (
            f.intent == "NEW"
            and f.kind == "FLEXIBLE"
            and not f.steps
            and not f.deadlineAt
            and re.fullmatch(
                r"(?:参加)?(?:班会|组会|例会|开会|校会|讲座|学术讲座|考试|面试|答辩)[。！]?",
                f.evidence.strip(),
            )
        ):
            # A title-only meeting has a missing time, not an open-ended study window.
            f.kind = "FIXED"
            f.startAt = f.endAt = f.localDate = None
        if f.intent != "NEW" or f.kind not in ("PROJECT", "FLEXIBLE"):
            continue
        if not f.steps and (
            f.kind == "PROJECT"
            or f.autoPlan
            or f.deadlineAt
            or (f.minutes or 0) >= 60
            or (f.estimate and f.estimate.m >= 60)
            or re.search(
                r"报告|设计|论文|开发|复习|备考|预习|实验|制作|作业|调研|项目|课程|策划|方案|答辩准备|演示|汇报",
                f.title,
            )
        ):
            try:
                extra = await provider.ask(
                    Parts,
                    prompts.BREAKDOWN,
                    {"title": f.title, "description": f.description, "minutes": f.minutes},
                )
                f.steps = extra.steps
            except Failure:
                found.ignored.append(f"「{f.title}」未完成自动拆解，可以在预览中补充步骤。")
        if not f.steps and not f.estimate and not f.minutes:
            try:
                f.estimate = await provider.ask(
                    Three, prompts.ESTIMATE, {"title": f.title, "description": f.description}
                )
            except Failure:
                # Let the preview mark a conservative, editable estimate.
                pass


async def _stream_analyze(
    request: Request, rid: str, s: Snapshot, text: str, ref: datetime | None, images: list[bytes]
):
    provider: Provider = request.app.state.model
    try:
        yield _line({"type": "stage", "stage": "RECOGNIZING", "message": "正在识别"})
        found = await provider.ask(
            Findings, prompts.RECOGNIZE, {**context(s, ref, bool(images)), "text": text}, images
        )
        yield _line({"type": "stage", "stage": "UNDERSTANDING", "message": "正在理解"})
        await _understand(provider, found)
        yield _line({"type": "stage", "stage": "ORGANIZING", "message": "正在整理"})
        d = create_draft(found, s, ref, bool(images))
        allow_partial(d, s)
        summarize(d)
        payload = initial_request(s, d, rid)
        if payload:
            yield _line({"type": "stage", "stage": "PLANNING", "message": "正在结合已有日程规划"})
            await try_plan(request, d, payload)
        d.conversation = conversation.append(
            [], text or f"导入 {len(images)} 张图片", conversation.result_text(d)
        )
        yield _line({"type": "stage", "stage": "DONE", "message": "预览生成完成"})
        yield _line({"type": "result", "draft": d.model_dump(mode="json", exclude_unset=True)})
    except Exception as exc:
        if isinstance(exc, Failure):
            problem = exc
        else:
            logging.getLogger("campus").error(
                "Request %s failed (%s)", request.state.request_id, type(exc).__name__
            )
            problem = Failure(500, "INTERNAL", "服务暂时无法处理请求。")
        body = Error(
            requestId=request.state.request_id,
            code=problem.code,
            message=problem.message,
            retryable=problem.status in (429, 502, 503, 504),
            details=problem.details,
        )
        yield _line({"type": "error", "error": body.model_dump()})


@router.post("/import/analyze")
@router.post("/recognize/text")
@router.post("/recognize/image")
@router.post("/recognize/mixed")
async def analyze(request: Request):
    rid, s, text, ref, images = await inputs(request)
    if len(text) > 18000:
        raise Failure(413, "TOO_LONG", "文字内容过长，请分批导入。")
    provider: Provider = request.app.state.model
    if request.url.path.endswith("/analyze") and _wants_ndjson(request):
        if not provider.enabled(bool(images)):
            raise Failure(
                503,
                "AI_UNAVAILABLE",
                "图片识别服务未配置。" if images else "文字识别服务未配置。",
            )
        if provider.gate.locked():
            raise Failure(429, "AI_BUSY", "识别服务繁忙，请稍后重试。")
        return StreamingResponse(
            _stream_analyze(request, rid, s, text, ref, images),
            media_type="application/x-ndjson",
            headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
        )
    found = await provider.ask(
        Findings, prompts.RECOGNIZE, {**context(s, ref, bool(images)), "text": text}, images
    )
    await _understand(provider, found)
    d = create_draft(found, s, ref, bool(images))
    if request.url.path.endswith("/analyze"):
        allow_partial(d, s)
        summarize(d)
        return await propose(request, s, d, rid, text or f"导入 {len(images)} 张图片")
    return result(d)


@router.post("/task/breakdown")
async def split_task(request: Request):
    data = await read_json(request, BreakdownRequest)
    item = data.item
    check(item.kind in ("FLEXIBLE", "PROJECT"), "仅可拆解需要执行的任务。")
    payload = item.model_dump(
        mode="json", include={"title", "description", "deadlineAt", "estimatedMinutes"}
    )
    parts = await request.app.state.model.ask(Parts, prompts.BREAKDOWN, payload)
    steps, edges = breakdown(item, parts.steps, data.preferences)
    if steps and item.estimatedMinutes:
        allocate(steps, item.estimatedMinutes)
    return result(BreakdownResult(steps=steps, dependencies=edges, warnings=[]))


@router.post("/task/estimate")
async def estimate_task(request: Request):
    data = await read_json(request, EstimateRequest)
    check(len(data.historicalRatios) <= 500, "历史记录数量过多。")
    if data.userEstimateMinutes:
        v = data.userEstimateMinutes
        points = Three(o=v, m=v, p=v)
    else:
        points = await request.app.state.model.ask(
            Three, prompts.ESTIMATE, {"title": data.title, "description": data.description}
        )
    value, method = estimate(
        points.o, points.m, points.p, data.userEstimateMinutes, data.historicalRatios
    )
    return result(
        EstimateResult(
            optimisticMinutes=points.o,
            likelyMinutes=points.m,
            pessimisticMinutes=points.p,
            estimatedMinutes=value,
            method=method,
            warnings=[],
        )
    )


@router.post("/draft/refine")
async def refine_draft(request: Request):
    data = await read_json(request, RefineRequest)
    if data.draft.baseRevision != data.snapshot.revision:
        raise stale()
    payload = {
        "instruction": data.instruction,
        "items": refine_context(data.draft, data.snapshot),
        **context(data.snapshot, None, False),
        **conversation.details(data.draft, data.snapshot),
    }
    d = data.draft
    courses = course_items(d)
    if courses:
        payload["lastPeriod"] = max(
            (r.endPeriod or 0 for i in courses for r in sessions(d, i)), default=0
        )
        payload["lastTeachingWeek"] = max(
            (w for i in courses for r in sessions(d, i) for w in r.weeks), default=0
        )
        payload["proposedCalendar"] = (
            d.calendar.model_dump(mode="json", exclude={"id"}) if d.calendar else None
        )
        if d.inferredWeekCount:
            payload["weekCountIsLowerBound"] = True
    if not d.operations:
        payload["unresolved"] = [a.message for a in d.ambiguities][:10]
    check(
        bool(data.instruction.strip()) and len(data.instruction) <= 2000,
        "请将这轮指令控制在 2000 字以内。",
    )
    prompt = prompts.REFINE + conversation.CONVERSATION_RULES + conversation.STEP_RULES
    patch = await request.app.state.model.ask(Refinement, prompt, payload)
    # A question must not run another solver, regenerate block IDs or undo a manual slot.
    # Only the dialogue is accepted by the mobile client for this kind of response.
    reply = patch.reply or (patch.temporary.reply if patch.temporary else None)
    if (reply or patch.questions) and not any(
        (
            patch.edits,
            patch.stepEdits,
            patch.additions,
            patch.batch,
            patch.allCourses,
            patch.calendar and patch.calendar.model_dump(exclude_defaults=True),
            patch.publishedAt,
            patch.temporary and patch.temporary.model_dump(exclude_defaults=True, exclude={"reply"}),
        )
    ):
        d = data.draft.model_copy(deep=True)
        d.draftRevision += 1
        d.replyOnly = True
        d.conversation = conversation.append(
            d.conversation, data.instruction, reply or patch.questions[0]
        )
        return result(d)
    d = refine(data.draft, data.snapshot, patch, data.instruction)
    prior = {i.id: i for i in values(data.draft, "ITEM")}
    prior_order = [i.id for i in values(data.draft, "ITEM")]
    explicit_ids = {
        prior_order[e.index - 1]
        for e in patch.edits
        if e.minutes and not e.step and 1 <= e.index <= len(prior_order)
    }
    if patch.batch and patch.batch.minutes:
        explicit_ids.update(prior_order)
    for item in values(d, "ITEM"):
        if item.kind not in ("PROJECT", "FLEXIBLE") or item.pendingTime:
            continue
        previous = prior.get(item.id)
        if previous and not previous.pendingTime:
            continue
        if any(x.itemId == item.id for x in values(d, "STEP") + data.snapshot.steps):
            continue
        has_budget = bool(
            item.id in explicit_ids
            or (previous and (previous.estimatedMinutes or (previous.pendingTime and previous.pendingTime.minutes)))
        )
        budget = item.estimatedMinutes if has_budget else None
        try:
            body = item.model_dump(
                mode="json", include={"title", "description", "estimatedMinutes", "deadlineAt"}
            )
            if budget is None:
                body["estimatedMinutes"] = None
            pieces = await request.app.state.model.ask(Parts, prompts.BREAKDOWN, body)
            if pieces.steps:
                set_steps(d, item, pieces.steps, data.snapshot, budget)
                if budget is None and d.notices:
                    prefix = f"「{item.title}」暂按 "
                    d.notices = [n for n in d.notices if not n.startswith(prefix)]
        except Failure:
            d.notices = [*(d.notices or []), f"「{item.title}」暂未完成拆解，已保留整项任务。"]
    return await propose(
        request, data.snapshot, d, data.requestId, data.instruction, data.draft, patch.reply
    )


@router.post("/preferences/parse")
async def parse_preferences(request: Request):
    data = await read_json(request, PreferenceRequest)
    tz = zone(data.current.timezone)
    local = (data.referenceAt or datetime.now(tz)).astimezone(tz)
    current = data.current.model_dump(mode="json", exclude={"rules"}, exclude_none=True)
    current["rules"] = [
        r.model_dump(mode="json", exclude={"reason"}, exclude_none=True) for r in data.current.rules[:160]
    ]
    patch = await request.app.state.model.ask(
        PreferencePatch,
        prompts.PREFERENCE + conversation.CONVERSATION_RULES,
        {
            "instruction": data.text,
            "timezone": data.current.timezone,
            "referenceAt": local.isoformat(),
            "today": local.date().isoformat(),
            "tomorrow": (local.date() + timedelta(days=1)).isoformat(),
            "dayOfWeek": local.isoweekday(),
            "current": current,
            "history": conversation.history(data.conversation),
        },
    )
    patch = scoped_preferences(patch, data.text, local.date())
    proposed, questions = preferences(data.current, patch)
    if patch.reply and not any(q.blocking for q in questions) and proposed == data.current:
        questions = []
    answer = questions[0].message if questions else preference_answer(data.current, proposed, patch)
    return result(
        PreferenceResult(
            proposed=proposed,
            ambiguities=questions,
            conversation=conversation.append(data.conversation, data.text, answer),
        )
    )
