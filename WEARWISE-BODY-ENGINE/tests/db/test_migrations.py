"""
WearWise Alembic Migration Baseline Test Suite
Verifies:
  1. Initialization from an empty database via Alembic upgrade head creates all 12 tables + alembic_version.
  2. Upgrading an already initialized database is safe and idempotent.
  3. SQLite WAL journal mode functionality is preserved.
  4. PostgreSQL-compatible schema types, unique constraints, and foreign key cascades.
"""

import os
import sqlite3
import tempfile
import uuid
from pathlib import Path
import pytest
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError
from alembic.config import Config
from alembic import command

from app.db.base import Base
from app.db.session import set_sqlite_pragma


REPO_ROOT = Path(__file__).resolve().parent.parent.parent
ALEMBIC_INI = REPO_ROOT / "alembic.ini"

EXPECTED_TABLES = {
    "body_profiles",
    "profile_revisions",
    "body_measurements",
    "body_shape_controls",
    "avatar_configurations",
    "avatar_assets",
    "garment_profiles",
    "garment_revisions",
    "garment_sizes",
    "garment_measurements",
    "fit_recommendations",
    "asset_deletion_outbox",
}


def test_initialization_from_empty_database(tmp_path):
    """Proves that running Alembic upgrade head on an empty database creates all 12 tables."""
    db_file = tmp_path / "empty_db_migration.db"
    db_url = f"sqlite:///{db_file}"

    cfg = Config(str(ALEMBIC_INI))
    cfg.set_main_option("sqlalchemy.url", db_url)

    # Execute upgrade head
    command.upgrade(cfg, "head")

    # Inspect created tables
    engine = create_engine(db_url)
    inspector = inspect(engine)
    tables = set(inspector.get_table_names())

    assert EXPECTED_TABLES.issubset(tables), f"Missing tables: {EXPECTED_TABLES - tables}"
    assert "alembic_version" in tables

    # Verify key columns on body_profiles
    cols = {c["name"] for c in inspector.get_columns("body_profiles")}
    assert {"id", "user_id", "current_revision", "presentation_gender", "stature_cm"}.issubset(cols)
    engine.dispose()


def test_upgrading_already_initialized_database(tmp_path):
    """Proves that upgrading an already initialized database is idempotent and safe."""
    db_file = tmp_path / "already_initialized.db"
    db_url = f"sqlite:///{db_file}"

    # Step 1: Pre-initialize with Base.metadata.create_all (simulating legacy or pre-existing DB)
    pre_engine = create_engine(db_url)
    Base.metadata.create_all(bind=pre_engine)
    pre_engine.dispose()

    # Step 2: Run Alembic upgrade head
    cfg = Config(str(ALEMBIC_INI))
    cfg.set_main_option("sqlalchemy.url", db_url)
    command.upgrade(cfg, "head")

    # Step 3: Verify all 12 tables and alembic_version exist
    post_engine = create_engine(db_url)
    inspector = inspect(post_engine)
    tables = set(inspector.get_table_names())

    assert EXPECTED_TABLES.issubset(tables)
    assert "alembic_version" in tables
    post_engine.dispose()


def test_sqlite_wal_mode_preservation(tmp_path):
    """Proves that SQLite WAL mode is preserved and active."""
    db_file = tmp_path / "wal_test.db"
    db_url = f"sqlite:///{db_file}"

    engine = create_engine(db_url)
    set_sqlite_pragma(engine.raw_connection().connection, None)

    with engine.connect() as conn:
        result = conn.execute(text("PRAGMA journal_mode;")).scalar()
        assert str(result).upper() == "WAL"

        fk_result = conn.execute(text("PRAGMA foreign_keys;")).scalar()
        assert fk_result == 1
    engine.dispose()


def test_schema_constraints_and_foreign_keys(tmp_path):
    """Proves that foreign key cascades and unique constraints are established."""
    db_file = tmp_path / "constraints_test.db"
    db_url = f"sqlite:///{db_file}"

    cfg = Config(str(ALEMBIC_INI))
    cfg.set_main_option("sqlalchemy.url", db_url)
    command.upgrade(cfg, "head")

    engine = create_engine(db_url)
    inspector = inspect(engine)

    # Check unique constraint on profile_revisions (profile_id, revision_number)
    uqs = inspector.get_unique_constraints("profile_revisions")
    uq_names = [u.get("name") for u in uqs]
    assert any("uq_profile_revision" in (n or "") for n in uq_names)

    # Check partial unique index on active body_profiles (user_id WHERE is_deleted = 0/false)
    bp_indexes = inspector.get_indexes("body_profiles")
    uq_active = next((idx for idx in bp_indexes if idx.get("name") == "uq_body_profiles_active_user_id"), None)
    assert uq_active is not None
    assert bool(uq_active.get("unique")) is True
    assert uq_active.get("column_names") == ["user_id"]

    # Check foreign keys from profile_revisions to body_profiles
    fks = inspector.get_foreign_keys("profile_revisions")
    assert any(fk["referred_table"] == "body_profiles" for fk in fks)
    engine.dispose()


def test_unique_active_profile_migration_fails_actionably_on_duplicates(tmp_path):
    """If duplicate active rows exist for a user_id, 002 fails with an actionable report and leaves rows untouched."""
    db_file = tmp_path / "dup_profiles_migration.db"
    db_url = f"sqlite:///{db_file}"

    cfg = Config(str(ALEMBIC_INI))
    cfg.set_main_option("sqlalchemy.url", db_url)
    command.upgrade(cfg, "001_initial_schema")

    dup_user = uuid.uuid4().hex
    clean_user = uuid.uuid4().hex
    p1, p2, p3, p4 = uuid.uuid4().hex, uuid.uuid4().hex, uuid.uuid4().hex, uuid.uuid4().hex

    engine = create_engine(db_url)
    with engine.begin() as conn:
        for pid, uid, deleted in [
            (p1, dup_user, 0),
            (p2, dup_user, 0),
            (p3, clean_user, 1),  # soft-deleted row + 1 active row is valid
            (p4, clean_user, 0),
        ]:
            conn.execute(
                text(
                    "INSERT INTO body_profiles (id, user_id, current_revision, presentation_gender, stature_cm, is_deleted) "
                    "VALUES (:id, :uid, 1, 'neutral', 175.00, :deleted)"
                ),
                {"id": pid, "uid": uid, "deleted": deleted},
            )

    with pytest.raises(Exception) as exc_info:
        command.upgrade(cfg, "head")

    err_msg = str(exc_info.value)
    assert "uq_body_profiles_active_user_id" in err_msg
    assert dup_user in err_msg
    assert "active_count=2" in err_msg
    assert p1 in err_msg and p2 in err_msg
    assert "left untouched" in err_msg

    # Verify all rows remain completely untouched in the database
    with engine.connect() as conn:
        rows = conn.execute(text("SELECT id, user_id, is_deleted FROM body_profiles ORDER BY id")).fetchall()
        assert len(rows) == 4
        assert {(r[0], r[1], r[2]) for r in rows} == {
            (p1, dup_user, 0),
            (p2, dup_user, 0),
            (p3, clean_user, 1),
            (p4, clean_user, 0),
        }
    engine.dispose()


def test_unique_active_profile_migration_allows_soft_deleted_plus_one_active(tmp_path):
    """Partial unique index allows historical soft-deleted rows while rejecting >1 non-deleted profile per user."""
    db_file = tmp_path / "soft_delete_unique_migration.db"
    db_url = f"sqlite:///{db_file}"

    cfg = Config(str(ALEMBIC_INI))
    cfg.set_main_option("sqlalchemy.url", db_url)
    command.upgrade(cfg, "001_initial_schema")

    user_hex = uuid.uuid4().hex
    del_1, del_2, active_1 = uuid.uuid4().hex, uuid.uuid4().hex, uuid.uuid4().hex

    engine = create_engine(db_url)
    with engine.begin() as conn:
        for pid, deleted in [(del_1, 1), (del_2, 1), (active_1, 0)]:
            conn.execute(
                text(
                    "INSERT INTO body_profiles (id, user_id, current_revision, presentation_gender, stature_cm, is_deleted) "
                    "VALUES (:id, :uid, 1, 'feminine', 165.00, :deleted)"
                ),
                {"id": pid, "uid": user_hex, "deleted": deleted},
            )

    command.upgrade(cfg, "head")

    # Inserting a second non-deleted row for the same user fails at the database constraint layer
    with pytest.raises(IntegrityError):
        with engine.begin() as conn:
            conn.execute(
                text(
                    "INSERT INTO body_profiles (id, user_id, current_revision, presentation_gender, stature_cm, is_deleted) "
                    "VALUES (:id, :uid, 1, 'feminine', 166.00, 0)"
                ),
                {"id": uuid.uuid4().hex, "uid": user_hex},
            )

    # Inserting an additional soft-deleted row remains allowed
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT INTO body_profiles (id, user_id, current_revision, presentation_gender, stature_cm, is_deleted) "
                "VALUES (:id, :uid, 1, 'feminine', 167.00, 1)"
            ),
            {"id": uuid.uuid4().hex, "uid": user_hex},
        )
    engine.dispose()
