"""Phase 6: Postgres connection pool and a minimal, real migration runner.

Deliberately not Alembic — this project has no ORM and stays with plain SQL
elsewhere (see main.py's httpx calls), so a lightweight numbered-.sql-files
runner with an idempotent tracking table matches the existing style instead
of pulling in SQLAlchemy + Alembic's env.py machinery for five tables.
"""

import os
from pathlib import Path

import asyncpg

DATABASE_URL = os.getenv("DATABASE_URL", "")

APP_DIR = Path(__file__).resolve().parent
BACKEND_DIR = APP_DIR.parent
MIGRATIONS_DIR = BACKEND_DIR / "migrations"

_pool: asyncpg.Pool | None = None


async def get_pool() -> asyncpg.Pool:
    global _pool
    if _pool is None:
        if not DATABASE_URL:
            raise RuntimeError("DATABASE_URL is not configured on the backend.")
        _pool = await asyncpg.create_pool(DATABASE_URL, min_size=1, max_size=10)
    return _pool


async def close_pool() -> None:
    global _pool
    if _pool is not None:
        await _pool.close()
        _pool = None


async def run_migrations() -> None:
    """Apply any migration file not yet recorded in schema_migrations, in
    filename order, each in its own transaction. Safe to call on every
    startup — already-applied files are skipped."""
    pool = await get_pool()
    async with pool.acquire() as conn:
        await conn.execute(
            """
            CREATE TABLE IF NOT EXISTS schema_migrations (
                filename TEXT PRIMARY KEY,
                applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
            """
        )
        applied = {row["filename"] for row in await conn.fetch("SELECT filename FROM schema_migrations")}
        for path in sorted(MIGRATIONS_DIR.glob("*.sql")):
            if path.name in applied:
                continue
            sql = path.read_text(encoding="utf-8")
            async with conn.transaction():
                await conn.execute(sql)
                await conn.execute(
                    "INSERT INTO schema_migrations (filename) VALUES ($1)", path.name
                )
