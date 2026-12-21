"""One safe HTTP error contract. Never echo SQL, headers or invalid field values."""

from collections.abc import Awaitable, Callable
from uuid import UUID, uuid4

from fastapi import FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from redis.exceptions import RedisError
from sqlalchemy.exc import SQLAlchemyError
from starlette.exceptions import HTTPException


class ErrorBody(BaseModel):
    code: str
    message: str
    requestId: UUID
    retryAfterMs: int | None = None


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, retry: int | None = None):
        self.status = status
        self.code = code
        self.message = message
        self.retry = retry


def error_response(request: Request, error: ApiError) -> JSONResponse:
    data = ErrorBody(code=error.code, message=error.message, requestId=request.state.request_id,
                     retryAfterMs=error.retry)
    headers = {"Retry-After": str((error.retry + 999) // 1000)} if error.retry else {}
    return JSONResponse(data.model_dump(mode="json", exclude_none=True), status_code=error.status,
                        headers=headers)


def check_request(request: Request, origin: str) -> None:
    writes = request.method not in {"GET", "HEAD", "OPTIONS"}
    origins = request.headers.getlist("origin")
    if (writes or origins) and origins != [origin]:
        raise ApiError(403, "ORIGIN_DENIED", "Use the FitDuel site to continue.")
    if request.headers.get("sec-fetch-site") == "cross-site":
        raise ApiError(403, "ORIGIN_DENIED", "Use the FitDuel site to continue.")
    length = request.headers.get("content-length", "0")
    if not length.isdecimal() or len(length) > 8 or int(length) > 16384 or "transfer-encoding" in request.headers:
        raise ApiError(413, "BODY_TOO_LARGE", "Request exceeds the 16 KiB limit.")


def install_errors(app: FastAPI, origin: str) -> None:
    @app.middleware("http")
    async def envelope(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        request.state.request_id = uuid4()
        try:
            check_request(request, origin)
            response = await call_next(request)
        except ApiError as error:
            response = error_response(request, error)
        except (RedisError, SQLAlchemyError):
            response = error_response(request, ApiError(503, "UNAVAILABLE", "Try again shortly.", 2000))
        except Exception:
            response = error_response(request, ApiError(500, "INTERNAL_ERROR", "Unable to complete request."))
        response.headers["X-Request-ID"] = str(request.state.request_id)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(RequestValidationError)
    async def invalid(request: Request, error: RequestValidationError) -> Response:
        return error_response(request, ApiError(422, "INVALID_REQUEST", "Check the request fields."))

    @app.exception_handler(HTTPException)
    async def http_error(request: Request, error: HTTPException) -> Response:
        if error.status_code == 404:
            return error_response(request, ApiError(404, "NOT_FOUND", "Resource not found."))
        return error_response(request, ApiError(error.status_code, "INVALID_REQUEST", "Invalid request."))
