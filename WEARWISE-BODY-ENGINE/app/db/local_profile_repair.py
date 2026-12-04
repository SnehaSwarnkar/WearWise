"""
WearWise Local SQLite Duplicate Body-Profile Audit & Operator Repair Utility
===========================================================================
Defaults strictly to read-only dry-run audit. Applies explicit operator-selected
soft-deletes ONLY after verifying:
  - APP_ENV (and WEARWISE_ENV if set) == "development"
  - Database URL is file-backed SQLite inside WEARWISE-BODY-ENGINE/data/
  - Explicit `--apply` flag AND an explicit valid keeper profile_id for EVERY
    user_id that currently has >1 non-deleted row in `body_profiles`.

Never deletes, merges, or rewrites rows or profile revision history, and never
reports body measurements or shape controls.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import sqlalchemy as sa
from sqlalchemy.engine.url import make_url

LOCAL_DATA_DIR = Path(__file__).resolve().parent.parent.parent / "data"
DEFAULT_LOCAL_DB_PATH = LOCAL_DATA_DIR / "wearwise.db"


class LocalRepairGuardError(RuntimeError):
    """Raised when environment, DB path, or operator keeper invariants fail."""


def _norm_uuid(val: Any) -> str:
    raw = str(val or "").strip()
    try:
        return uuid.UUID(raw).hex.lower()
    except ValueError:
        return raw.replace("-", "").lower()


def _fmt_ts(val: Any) -> Optional[str]:
    if val is None:
        return None
    if isinstance(val, datetime):
        return val.isoformat()
    return str(val)


def validate_local_repair_target(
    db_url: Optional[str] = None,
    *,
    app_env: Optional[str] = None,
    wearwise_env: Optional[str] = None,
    allowed_data_dir: Optional[Path] = None,
) -> Tuple[str, Path]:
    """Validates dev-only env and local SQLite file containment inside WEARWISE-BODY-ENGINE/data/."""
    eff_app_env = (os.getenv("APP_ENV", "development") if app_env is None else app_env).strip().lower()
    if eff_app_env != "development":
        raise LocalRepairGuardError(
            f"Refusing local profile repair: APP_ENV must be 'development', got '{eff_app_env or '<empty>'}'."
        )

    eff_ww_env = (os.getenv("WEARWISE_ENV", "") if wearwise_env is None else wearwise_env).strip().lower()
    if eff_ww_env and eff_ww_env != "development":
        raise LocalRepairGuardError(
            f"Refusing local profile repair: WEARWISE_ENV must be 'development', got '{eff_ww_env}'."
        )

    base_dir = (allowed_data_dir or LOCAL_DATA_DIR).resolve(strict=False)
    raw_url = (db_url or f"sqlite:///{base_dir / 'wearwise.db'}").strip()
    try:
        parsed_url = make_url(raw_url)
    except Exception as exc:
        raise LocalRepairGuardError(f"Invalid SQLAlchemy database URL: {exc}") from exc

    if not parsed_url.drivername.startswith("sqlite"):
        raise LocalRepairGuardError(
            f"Refusing non-SQLite database driver '{parsed_url.drivername}'. Local repair supports SQLite only."
        )

    db_file_arg = (parsed_url.database or "").strip()
    if not db_file_arg or db_file_arg == ":memory:":
        raise LocalRepairGuardError("Refusing in-memory or empty SQLite database target.")

    resolved_db = Path(db_file_arg).expanduser().resolve(strict=False)
    if not resolved_db.is_relative_to(base_dir) or resolved_db == base_dir:
        raise LocalRepairGuardError(
            f"Refusing SQLite path outside authorized local data directory '{base_dir}'."
        )
    if not resolved_db.is_file():
        raise LocalRepairGuardError(f"Local SQLite database file does not exist: '{resolved_db}'.")

    return f"sqlite:///{resolved_db}", resolved_db


def _query_duplicate_active_groups(conn, inspector) -> List[Dict[str, Any]]:
    """
    Returns privacy-minimized duplicate active profile groups containing ONLY
    user_id, profile_id, avatar_name (if column exists and non-null), created_at, updated_at.
    """
    if "body_profiles" not in set(inspector.get_table_names()):
        return []

    cols = {c["name"] for c in inspector.get_columns("body_profiles")}
    has_avatar_name = "avatar_name" in cols
    has_updated_at = "updated_at" in cols

    bp = sa.table(
        "body_profiles",
        sa.column("id"),
        sa.column("user_id"),
        sa.column("is_deleted"),
        sa.column("created_at"),
        *(([sa.column("avatar_name")] if has_avatar_name else [])),
        *(([sa.column("updated_at")] if has_updated_at else [])),
    )

    dup_users_stmt = (
        sa.select(bp.c.user_id, sa.func.count().label("active_count"))
        .where(bp.c.is_deleted == False)  # noqa: E712
        .group_by(bp.c.user_id)
        .having(sa.func.count() > 1)
        .order_by(bp.c.user_id.asc())
    )
    dup_users = conn.execute(dup_users_stmt).fetchall()
    if not dup_users:
        return []

    groups: List[Dict[str, Any]] = []
    for raw_uid, active_cnt in dup_users:
        select_cols = [bp.c.id, bp.c.created_at]
        if has_avatar_name:
            select_cols.append(bp.c.avatar_name)
        if has_updated_at:
            select_cols.append(bp.c.updated_at)

        rows = conn.execute(
            sa.select(*select_cols)
            .where(sa.and_(bp.c.user_id == raw_uid, bp.c.is_deleted == False))  # noqa: E712
            .order_by(bp.c.created_at.asc(), bp.c.id.asc())
        ).fetchall()

        profiles: List[Dict[str, Any]] = []
        for row in rows:
            idx = 2
            avatar_name_val = None
            updated_at_val = None
            if has_avatar_name:
                avatar_name_val = row[idx]
                idx += 1
            if has_updated_at:
                updated_at_val = row[idx]

            entry: Dict[str, Any] = {
                "profile_id": str(row[0]),
                "_raw_id": row[0],
                "created_at": _fmt_ts(row[1]),
                "updated_at": _fmt_ts(updated_at_val),
            }
            if avatar_name_val is not None:
                entry["avatar_name"] = str(avatar_name_val)
            profiles.append(entry)

        groups.append(
            {
                "user_id": str(raw_uid),
                "_raw_user_id": raw_uid,
                "active_count": int(active_cnt),
                "profiles": profiles,
            }
        )
    return groups


def _strip_internal_fields(groups: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    sanitized: List[Dict[str, Any]] = []
    for g in groups:
        public_profiles = [
            {k: v for k, v in p.items() if not k.startswith("_")}
            for p in g["profiles"]
        ]
        sanitized.append(
            {
                "user_id": g["user_id"],
                "active_count": g["active_count"],
                "profiles": public_profiles,
            }
        )
    return sanitized


def run_local_profile_repair(
    *,
    db_url: Optional[str] = None,
    keepers: Optional[Dict[str, str]] = None,
    apply: bool = False,
    app_env: Optional[str] = None,
    wearwise_env: Optional[str] = None,
    allowed_data_dir: Optional[Path] = None,
) -> Dict[str, Any]:
    """
    Audits duplicate non-deleted body_profiles in a local dev SQLite DB.
    Defaults strictly to dry-run (`apply=False`). When `apply=True`, requires
    an explicit valid keeper profile_id for every conflicting user_id and
    soft-deletes (`is_deleted = 1`) only the non-keeper active rows.
    """
    safe_url, resolved_db = validate_local_repair_target(
        db_url,
        app_env=app_env,
        wearwise_env=wearwise_env,
        allowed_data_dir=allowed_data_dir,
    )

    eng = sa.create_engine(safe_url, connect_args={"check_same_thread": False})
    try:
        inspector = sa.inspect(eng)
        with eng.connect() as conn:
            groups = _query_duplicate_active_groups(conn, inspector)

        public_groups = _strip_internal_fields(groups)
        if not apply:
            return {
                "mode": "dry_run",
                "database": str(resolved_db.name),
                "duplicate_user_count": len(public_groups),
                "duplicate_users": public_groups,
                "modified_count": 0,
                "message": (
                    "Dry-run complete (no database changes written). "
                    + (
                        "Operator must choose one keeper profile_id per user_id and re-run with --keep <user_id>=<profile_id> --apply."
                        if public_groups
                        else "No duplicate active profiles detected."
                    )
                ),
            }

        if not groups:
            return {
                "mode": "applied",
                "database": str(resolved_db.name),
                "duplicate_user_count": 0,
                "duplicate_users": [],
                "soft_deleted_profile_ids": [],
                "modified_count": 0,
                "message": "No duplicate active profiles found; database left unchanged.",
            }

        norm_keepers: Dict[str, str] = {}
        for uid_k, pid_v in (keepers or {}).items():
            n_uid = _norm_uuid(uid_k)
            n_pid = _norm_uuid(pid_v)
            if not n_uid or not n_pid:
                raise LocalRepairGuardError("Keeper entries must specify non-empty user_id and profile_id.")
            if n_uid in norm_keepers and norm_keepers[n_uid] != n_pid:
                raise LocalRepairGuardError(f"Conflicting keeper profile IDs supplied for user_id '{uid_k}'.")
            norm_keepers[n_uid] = n_pid

        resolved_plan: List[Tuple[Any, str, Any, str]] = []
        missing_users: List[str] = []
        for g in groups:
            n_uid = _norm_uuid(g["user_id"])
            keep_norm_pid = norm_keepers.get(n_uid)
            if not keep_norm_pid:
                missing_users.append(g["user_id"])
                continue
            matched = next(
                (p for p in g["profiles"] if _norm_uuid(p["profile_id"]) == keep_norm_pid),
                None,
            )
            if not matched:
                raise LocalRepairGuardError(
                    f"Specified keeper profile_id '{keep_norm_pid}' is not an active row for user_id '{g['user_id']}'."
                )
            resolved_plan.append((g["_raw_user_id"], g["user_id"], matched["_raw_id"], matched["profile_id"]))

        if missing_users:
            raise LocalRepairGuardError(
                f"Cannot apply repair without explicit keeper profile_id for every duplicate user_id: {missing_users}"
            )

        now_dt = datetime.now(timezone.utc)
        bp = sa.table(
            "body_profiles",
            sa.column("id"),
            sa.column("user_id"),
            sa.column("is_deleted", sa.Boolean()),
            sa.column("updated_at", sa.DateTime(timezone=True)),
        )

        soft_deleted_ids: List[str] = []
        kept_summary: List[Dict[str, str]] = []
        with eng.begin() as conn:
            for raw_uid, uid_str, raw_keep_id, keep_id_str in resolved_plan:
                g_match = next(g for g in groups if g["user_id"] == uid_str)
                non_keepers = [
                    p["profile_id"]
                    for p in g_match["profiles"]
                    if _norm_uuid(p["profile_id"]) != _norm_uuid(keep_id_str)
                ]
                conn.execute(
                    sa.update(bp)
                    .where(
                        sa.and_(
                            bp.c.user_id == raw_uid,
                            bp.c.id != raw_keep_id,
                            bp.c.is_deleted == False,  # noqa: E712
                        )
                    )
                    .values(is_deleted=True, updated_at=now_dt)
                )
                remaining_active = conn.execute(
                    sa.select(sa.func.count())
                    .select_from(bp)
                    .where(sa.and_(bp.c.user_id == raw_uid, bp.c.is_deleted == False))  # noqa: E712
                ).scalar()
                if remaining_active != 1:
                    raise LocalRepairGuardError(
                        f"Post-update invariant check failed for user_id '{uid_str}': active_count={remaining_active}."
                    )
                soft_deleted_ids.extend(non_keepers)
                kept_summary.append({"user_id": uid_str, "kept_profile_id": keep_id_str})

        return {
            "mode": "applied",
            "database": str(resolved_db.name),
            "duplicate_user_count": len(public_groups),
            "kept_profiles": kept_summary,
            "soft_deleted_profile_ids": soft_deleted_ids,
            "modified_count": len(soft_deleted_ids),
            "message": (
                f"Soft-deleted {len(soft_deleted_ids)} superseded active profile row(s) while preserving all rows and revisions."
            ),
        }
    finally:
        eng.dispose()


def _parse_keep_pairs(keep_args: Optional[List[str]], keep_json_path: Optional[str]) -> Dict[str, str]:
    mapping: Dict[str, str] = {}
    if keep_json_path:
        data = json.loads(Path(keep_json_path).read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise LocalRepairGuardError("--keep-json file must contain a JSON object mapping user_id to profile_id.")
        for k, v in data.items():
            mapping[str(k)] = str(v)

    for item in keep_args or []:
        if "=" not in item:
            raise LocalRepairGuardError(f"Invalid --keep value '{item}'. Expected <user_id>=<profile_id>.")
        uid, pid = item.split("=", 1)
        uid_norm = _norm_uuid(uid)
        pid_norm = _norm_uuid(pid)
        existing_key = next((k for k in mapping if _norm_uuid(k) == uid_norm), None)
        if existing_key is not None and _norm_uuid(mapping[existing_key]) != pid_norm:
            raise LocalRepairGuardError(f"Conflicting --keep entries provided for user_id '{uid}'.")
        mapping[uid.strip()] = pid.strip()
    return mapping


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Local-only dev SQLite duplicate body_profiles audit (dry-run by default) and user-directed soft-delete repair."
    )
    parser.add_argument("--db-url", default=None, help="SQLite URL inside WEARWISE-BODY-ENGINE/data/ (default: wearwise.db)")
    parser.add_argument("--keep", action="append", default=[], help="Explicit keeper mapping <user_id>=<profile_id> (repeatable)")
    parser.add_argument("--keep-json", default=None, help="Optional JSON file mapping user_id -> keeper profile_id")
    parser.add_argument("--apply", action="store_true", help="Apply soft-deletes (is_deleted=1) for non-keeper active rows")
    args = parser.parse_args(argv)

    try:
        keepers = _parse_keep_pairs(args.keep, args.keep_json)
        report = run_local_profile_repair(
            db_url=args.db_url,
            keepers=keepers,
            apply=bool(args.apply),
        )
        print(json.dumps(report, indent=2))
        return 0
    except Exception as exc:
        print(json.dumps({"error": str(exc)}, indent=2), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
