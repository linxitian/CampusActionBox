from fastapi import APIRouter, Request
from starlette.concurrency import run_in_threadpool

from ..boundary import Failure, PREFIX, read_json, result
from ..dto import PlanRequest, PlanResult, ValidateRequest, ValidationResult
from .problem import Problem
from .solver import solve
from .validate import validate_result

router = APIRouter(prefix=PREFIX)


async def compute(request: Request, payload: PlanRequest) -> PlanResult:
    gate = request.app.state.solver_gate
    if gate.locked():
        raise Failure(429, "SOLVER_BUSY", "规划服务正在处理其他请求，请稍后再试。")
    async with gate:
        return await run_in_threadpool(solve, payload)


@router.post("/schedule/plan")
@router.post("/schedule/replan")
async def schedule(request: Request):
    return result(await compute(request, await read_json(request, PlanRequest)))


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
