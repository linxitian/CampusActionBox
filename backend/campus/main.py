import asyncio
from .scheduler.api import router as scheduler
from .ai.api import router as ai
from .ai.provider import Provider
from fastapi import FastAPI, Request
from starlette.exceptions import HTTPException

from .boundary import Guard, PREFIX, Failure, error_response, result
from .config import Config, MAX_IMAGES, MAX_IMAGE, MAX_HORIZON
from .dto import Capabilities, Health


def create_app(config: Config | None = None) -> FastAPI:
    settings = config or Config.load()
    api = FastAPI(title="CampusActionBox Compute API", openapi_url=None, docs_url=None, redoc_url=None)
    api.state.settings = settings
    api.state.solver_gate = asyncio.Semaphore(settings.solver_workers)
    api.state.model = Provider(settings)
    api.include_router(scheduler)
    api.include_router(ai)
    api.add_middleware(Guard, config=settings)

    @api.exception_handler(HTTPException)
    async def bad_request(request: Request, exc: HTTPException):
        return error_response(
            request.state.request_id, Failure(exc.status_code, "BAD_REQUEST", "请求路径或参数不正确。")
        )

    @api.get(PREFIX + "/health")
    async def health():
        return result(Health(status="ok"))

    @api.get(PREFIX + "/capabilities")
    async def capabilities():
        return result(
            Capabilities(
                contractVersion="development",
                text=api.state.model.enabled(),
                vision=api.state.model.enabled(True),
                solver=True,
                maxImageBytes=MAX_IMAGE,
                maxImages=MAX_IMAGES,
                maxHorizonDays=MAX_HORIZON,
            )
        )

    return api


app = create_app()
