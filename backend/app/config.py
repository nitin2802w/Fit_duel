"""Local and disposable-test configuration. Never print raw environment values."""

import re
from typing import Literal
from urllib.parse import urlsplit

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy.engine import URL, make_url


def valid_key(value: str) -> bool:
    return bool(re.fullmatch(r"[A-Za-z0-9_-]{32,128}", value))


class DatabaseSettings(BaseSettings):
    model_config = SettingsConfigDict(hide_input_in_errors=True, extra="ignore")
    app_env: Literal["local", "test"]
    database_url: SecretStr

    def dsn(self) -> URL:
        return make_url(self.database_url.get_secret_value())

    @model_validator(mode="after")
    def validate_target(self) -> "DatabaseSettings":
        expected = "fitduel_test" if self.app_env == "test" else "fitduel"
        try:
            url = self.dsn()
        except Exception:
            raise ValueError("Invalid database URL") from None
        if (url.drivername != "postgresql+psycopg" or url.host != "postgres"
                or url.port != 5432 or url.database != expected or url.query
                or url.username not in {"fitduel_app", "fitduel_owner"}
                or not valid_key(url.password or "")):
            raise ValueError("Invalid local database target or credentials")
        return self


class RuntimeSettings(DatabaseSettings):
    redis_url: Literal["redis://redis:6379/0"]
    region: str = Field(pattern=r"^[a-z0-9-]{1,40}$")
    release_sha: str = Field(pattern=r"^(local|[a-f0-9]{7,64})$")
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR"] = "INFO"
    enable_private: bool = False
    enable_casual: bool = False
    enable_ranked: bool = False
    enable_cups: bool = False

    @model_validator(mode="after")
    def validate_runtime(self) -> "RuntimeSettings":
        if self.dsn().username != "fitduel_app":
            raise ValueError("Runtime processes require the restricted app role")
        if any((self.enable_private, self.enable_casual, self.enable_ranked, self.enable_cups)):
            raise ValueError("Multiplayer modes are not available in this build")
        return self

    @property
    def prefix(self) -> str:
        return f"fitduel:{self.app_env}:{self.region}"


class ApiSettings(RuntimeSettings):
    # Local room admission is independent of the live private match gate.
    enable_lobbies: bool = True
    public_origin: str
    allowed_origins: str
    session_key: SecretStr
    room_hmac_key: SecretStr

    @field_validator("session_key", "room_hmac_key")
    @classmethod
    def check_key(cls, value: SecretStr) -> SecretStr:
        if not valid_key(value.get_secret_value()):
            raise ValueError("Expected at least 32 URL-safe characters")
        return value

    @model_validator(mode="after")
    def validate_api(self) -> "ApiSettings":
        if self.session_key == self.room_hmac_key:
            raise ValueError("Session and room keys must differ")
        origin = urlsplit(self.public_origin)
        if (not origin.port or self.public_origin != f"http://127.0.0.1:{origin.port}"
                or self.allowed_origins != self.public_origin):
            raise ValueError("Only the configured local web origin is allowed")
        return self
