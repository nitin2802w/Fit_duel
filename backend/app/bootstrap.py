from alembic import command
from alembic.config import Config

from app.config import DatabaseSettings
from app.seed import seed


def bootstrap() -> None:
    settings = DatabaseSettings()
    if settings.dsn().username != "fitduel_owner":
        raise ValueError("Run bootstrap as the migration owner")
    command.upgrade(Config("alembic.ini"), "head")
    seed(settings, settings.app_env)
    print("Platform migrations and approved seed verified.")


if __name__ == "__main__":
    bootstrap()
