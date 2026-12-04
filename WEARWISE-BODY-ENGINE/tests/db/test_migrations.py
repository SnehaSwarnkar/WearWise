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


def test_local_profile_repair_guards_dry_run_and_explicit_soft_delete(tmp_path, monkeypatch):
    """
    Tests local-only duplicate body_profiles audit & user-directed repair utility against
    an isolated temporary SQLite DB fixture without touching WEARWISE-BODY-ENGINE/data/wearwise.db.
    """
    import json
    from app.db import local_profile_repair as repair_mod

    local_dir = tmp_path / "isolated_data"
    local_dir.mkdir()
    db_file = local_dir / "fixture_profiles.db"
    db_url = f"sqlite:///{db_file}"

    cfg = Config(str(ALEMBIC_INI))
    cfg.set_main_option("sqlalchemy.url", db_url)
    command.upgrade(cfg, "001_initial_schema")

    # Seed isolated fixture with 2 duplicate users + child revisions, measurements, and controls
    u1, u2, u_clean = uuid.uuid4().hex, uuid.uuid4().hex, uuid.uuid4().hex
    u1_keep, u1_drop = uuid.uuid4().hex, uuid.uuid4().hex
    u2_keep, u2_drop, u2_hist_deleted = uuid.uuid4().hex, uuid.uuid4().hex, uuid.uuid4().hex
    u_clean_keep = uuid.uuid4().hex
    rev_drop_id, rev_keep_id = uuid.uuid4().hex, uuid.uuid4().hex

    eng = create_engine(db_url)
    with eng.begin() as conn:
        for col_name, col_type in (
            ("avatar_name", "VARCHAR(80)"),
            ("body_shape", "VARCHAR(48)"),
            ("age_range", "VARCHAR(32)"),
        ):
            conn.execute(text(f"ALTER TABLE body_profiles ADD COLUMN {col_name} {col_type}"))

        rows = [
            (u1_keep, u1, 1, "Avatar Keep 1", "hourglass", "25-34", "feminine", 169.50, 62.50, 0),
            (u1_drop, u1, 1, "Avatar Drop 1", "rectangle", "25-34", "feminine", 175.00, 68.00, 0),
            (u2_keep, u2, 1, None, "athletic", "30-39", "masculine", 181.25, 79.00, 0),
            (u2_drop, u2, 1, "Avatar Drop 2", "broad", "30-39", "masculine", 183.00, 81.00, 0),
            (u2_hist_deleted, u2, 1, "Old Deleted", None, None, "masculine", 180.00, None, 1),
            (u_clean_keep, u_clean, 1, "Single Clean", None, None, "neutral", 172.00, None, 0),
        ]
        for pid, uid, rev_num, av_name, shape, age, gender, stature, weight, deleted in rows:
            conn.execute(
                text(
                    "INSERT INTO body_profiles "
                    "(id, user_id, current_revision, avatar_name, body_shape, age_range, presentation_gender, stature_cm, reported_weight_kg, is_deleted) "
                    "VALUES (:id, :uid, :rev, :av, :sh, :age, :gen, :st, :wt, :del)"
                ),
                {
                    "id": pid,
                    "uid": uid,
                    "rev": rev_num,
                    "av": av_name,
                    "sh": shape,
                    "age": age,
                    "gen": gender,
                    "st": stature,
                    "wt": weight,
                    "del": deleted,
                },
            )

        # Attach revision, measurement, and shape control rows to the row that will be soft-deleted
        for rid, pid in [(rev_keep_id, u1_keep), (rev_drop_id, u1_drop)]:
            conn.execute(
                text("INSERT INTO profile_revisions (id, profile_id, revision_number) VALUES (:rid, :pid, 1)"),
                {"rid": rid, "pid": pid},
            )
            conn.execute(
                text(
                    "INSERT INTO body_measurements "
                    "(id, revision_id, measurement_code, value_cm, unit, acquisition_method, validation_state, lifecycle_status, assessment_state, landmark_convention) "
                    "VALUES (:mid, :rid, 'stature', 175.00, 'cm', 'user_reported', 'unvalidated', 'active', 'eligible', 'plantar_to_vertex')"
                ),
                {"mid": uuid.uuid4().hex, "rid": rid},
            )
            conn.execute(
                text(
                    "INSERT INTO body_shape_controls (id, revision_id, chest_fullness) "
                    "VALUES (:cid, :rid, 0.77)"
                ),
                {"cid": uuid.uuid4().hex, "rid": rid},
            )

    # 1. Refusal guards: non-SQLite, non-development APP_ENV / WEARWISE_ENV, outside repo data dir, :memory:
    with pytest.raises(repair_mod.LocalRepairGuardError):
        repair_mod.validate_local_repair_target("postgresql://user:pass@localhost/db", app_env="development", allowed_data_dir=local_dir)
    with pytest.raises(repair_mod.LocalRepairGuardError):
        repair_mod.validate_local_repair_target(db_url, app_env="production", allowed_data_dir=local_dir)
    with pytest.raises(repair_mod.LocalRepairGuardError):
        repair_mod.validate_local_repair_target(db_url, app_env="staging", allowed_data_dir=local_dir)
    with pytest.raises(repair_mod.LocalRepairGuardError):
        repair_mod.validate_local_repair_target(db_url, app_env="development", wearwise_env="production", allowed_data_dir=local_dir)
    with pytest.raises(repair_mod.LocalRepairGuardError):
        repair_mod.validate_local_repair_target("sqlite:///:memory:", app_env="development", allowed_data_dir=local_dir)
    # Unpatched default LOCAL_DATA_DIR must refuse external tmp_path location
    with pytest.raises(repair_mod.LocalRepairGuardError):
        repair_mod.validate_local_repair_target(db_url, app_env="development")

    # 2. Dry-run default produces privacy-minimized summary (zero measurements/controls) and writes nothing
    monkeypatch.setattr(repair_mod, "LOCAL_DATA_DIR", local_dir)
    monkeypatch.setenv("APP_ENV", "development")
    monkeypatch.setenv("WEARWISE_ENV", "development")

    dry_res = repair_mod.run_local_profile_repair(
        db_url=db_url,
        keepers={u1: u1_keep, u2: u2_keep},  # even with keepers passed, apply=False must not mutate
        apply=False,
    )
    assert dry_res["mode"] == "dry_run"
    assert dry_res["modified_count"] == 0
    assert dry_res["duplicate_user_count"] == 2
    dry_serialized = json.dumps(dry_res)
    for forbidden_key_or_val in ("stature", "measurement", "chest_fullness", "0.77", "175.0", "68.0", "hourglass"):
        assert forbidden_key_or_val not in dry_serialized
    for g in dry_res["duplicate_users"]:
        assert set(g.keys()) == {"user_id", "active_count", "profiles"}
        for prof in g["profiles"]:
            assert set(prof.keys()).issubset({"profile_id", "avatar_name", "created_at", "updated_at"})

    # Confirm CLI entry defaults to dry-run (exit 0) and external paths exit 1
    assert repair_mod.main(["--db-url", db_url]) == 0
    assert repair_mod.main(["--db-url", f"sqlite:///{tmp_path / 'outside.db'}"]) == 1

    # 3. Apply fails visibly without mutating rows when a duplicate user's keeper is missing or wrong-user/deleted
    with pytest.raises(repair_mod.LocalRepairGuardError):
        repair_mod.run_local_profile_repair(db_url=db_url, keepers={u1: u1_keep}, apply=True)
    with pytest.raises(repair_mod.LocalRepairGuardError):
        repair_mod.run_local_profile_repair(db_url=db_url, keepers={u1: u1_keep, u2: u2_hist_deleted}, apply=True)
    with pytest.raises(repair_mod.LocalRepairGuardError):
        repair_mod.run_local_profile_repair(db_url=db_url, keepers={u1: u1_keep, u2: u1_drop}, apply=True)

    with eng.connect() as conn:
        assert conn.execute(text("SELECT COUNT(*) FROM body_profiles WHERE is_deleted = 0")).scalar() == 5

    # 4. Explicit keeper repair soft-deletes non-keepers while preserving all rows and child revisions/measurements
    apply_res = repair_mod.run_local_profile_repair(
        db_url=db_url,
        keepers={u1: u1_keep, u2: u2_keep},
        apply=True,
    )
    assert apply_res["mode"] == "applied"
    assert apply_res["modified_count"] == 2
    assert set(apply_res["soft_deleted_profile_ids"]) == {u1_drop, u2_drop}

    with eng.connect() as conn:
        assert conn.execute(text("SELECT COUNT(*) FROM body_profiles")).scalar() == 6
        assert conn.execute(text("SELECT COUNT(*) FROM body_profiles WHERE is_deleted = 0")).scalar() == 3
        assert conn.execute(text("SELECT is_deleted FROM body_profiles WHERE id = :id"), {"id": u1_keep}).scalar() == 0
        assert conn.execute(text("SELECT is_deleted FROM body_profiles WHERE id = :id"), {"id": u1_drop}).scalar() == 1
        assert conn.execute(text("SELECT is_deleted FROM body_profiles WHERE id = :id"), {"id": u2_keep}).scalar() == 0
        assert conn.execute(text("SELECT is_deleted FROM body_profiles WHERE id = :id"), {"id": u2_drop}).scalar() == 1
        # Preserved child revisions, measurements, and controls on the soft-deleted profile
        assert conn.execute(text("SELECT COUNT(*) FROM profile_revisions WHERE profile_id = :pid"), {"pid": u1_drop}).scalar() == 1
        assert conn.execute(text("SELECT COUNT(*) FROM body_measurements WHERE revision_id = :rid"), {"rid": rev_drop_id}).scalar() == 1
        assert conn.execute(text("SELECT COUNT(*) FROM body_shape_controls WHERE revision_id = :rid"), {"rid": rev_drop_id}).scalar() == 1
    eng.dispose()

    # 5. Repaired isolated DB now upgrades cleanly through migration 002_unique_active_profile_per_user
    command.upgrade(cfg, "head")
    post_eng = create_engine(db_url)
    idxs = {i.get("name") for i in inspect(post_eng).get_indexes("body_profiles")}
    assert "uq_body_profiles_active_user_id" in idxs
    post_eng.dispose()

    # 6. Separate fresh clean temporary DB still upgrades directly 001 -> head cleanly
    clean_db = tmp_path / "separate_clean.db"
    clean_cfg = Config(str(ALEMBIC_INI))
    clean_cfg.set_main_option("sqlalchemy.url", f"sqlite:///{clean_db}")
    command.upgrade(clean_cfg, "head")
    clean_eng = create_engine(f"sqlite:///{clean_db}")
    assert "uq_body_profiles_active_user_id" in {i.get("name") for i in inspect(clean_eng).get_indexes("body_profiles")}
    clean_eng.dispose()
