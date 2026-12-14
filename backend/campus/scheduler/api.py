from fastapi import APIRouter, Request
from starlette.concurrency import run_in_threadpool

from ..boundary import Failure, PREFIX, read_json, result
from ..dto import PlanRequest, PlanResult, ValidateRequest, ValidationResult
from .advisor import advise
from .problem import Problem
from .solver import solve_problem
from .validate import validate_result

router = APIRouter(prefix=PREFIX)


async def compute(request: Request, payload: PlanRequest, *, automatic: bool = False) -> PlanResult:
    gate = request.app.state.solver_gate
    if gate.locked():
        raise Failure(429, "SOLVER_BUSY", "规划服务正在处理其他请求，请稍后再试。")
    async with gate:
        problem = await run_in_threadpool(Problem, payload)
    # A slow model must not hold the solver pool or see malformed requests.
    guidance = await advise(problem, request.app.state.model) if automatic else ""
    if gate.locked():
        raise Failure(429, "SOLVER_BUSY", "规划服务正在处理其他请求，请稍后再试。")
    async with gate:
        plan = await run_in_threadpool(solve_problem, problem)
    if automatic:
        plan.replanMode = "ASSISTED" if guidance else "RULES"
        label = f"AI 参考{guidance}建议了安排顺序。" if guidance else "已按课表和作息核对。"
        plan.explanation = label + plan.explanation
    return plan


@router.post("/schedule/plan")
async def schedule(request: Request):
    data = await read_json(request, PlanRequest)
    return result(await compute(request, data, automatic=data.reason in ("MANUAL", "INITIAL")))


@router.post("/schedule/replan")
async def replan(request: Request):
    return result(await compute(request, await read_json(request, PlanRequest), automatic=True))


@router.post("/schedule/validate")
async def validate(request: Request):
    payload = await read_json(request, ValidateRequest)
    errors = []
    try:
        request_body = PlanRequest(
            requestId=payload.result.requestId,
            baseRevision=payload.result.baseRevision,
            snapshot=payload.snapshot,
            reason="MANUAL",
            affectedItemIds=payload.affectedItemIds or [],
        )
        await run_in_threadpool(lambda: validate_result(Problem(request_body), payload.result))
    except Failure as e:
        errors.append(e.message)
    return result(ValidationResult(valid=not errors, errors=errors))
