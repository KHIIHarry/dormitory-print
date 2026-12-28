from logging.config import fileConfig
from alembic import context
from sqlalchemy import create_engine,pool,text
from app.models import Base
from app.settings import get_settings

config=context.config
if config.config_file_name:
    fileConfig(config.config_file_name)
target_metadata=Base.metadata

if context.is_offline_mode():
    context.configure(url=get_settings().database_url,target_metadata=target_metadata,literal_binds=True,dialect_opts={'paramstyle':'named'})
    with context.begin_transaction():context.run_migrations()
else:
    engine=create_engine(get_settings().database_url,poolclass=pool.NullPool)
    with engine.connect() as connection:
        # Inspect before Alembic creates its version table. Even a previously
        # migrated schema with no users or orders is an upgrade, never a claim.
        with connection.begin():
            empty = connection.scalar(text("""
                SELECT current_schema() IS NOT NULL AND NOT EXISTS (
                    SELECT FROM pg_class WHERE relnamespace = current_schema()::regnamespace
                )
            """))
            context.configure(connection=connection, target_metadata=target_metadata,
                              compare_type=True, empty_at_start=empty is True)
            with context.begin_transaction():
                context.run_migrations()
