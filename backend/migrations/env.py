from alembic import context
from sqlalchemy import create_engine
from sqlalchemy.pool import NullPool

from app.config import DatabaseSettings

engine = create_engine(DatabaseSettings().dsn(), poolclass=NullPool, hide_parameters=True)
with engine.connect() as connection:
    context.configure(connection=connection)
    with context.begin_transaction():
        context.run_migrations()
