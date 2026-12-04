"""002_unique_active_profile_per_user: Enforce at most one non-deleted profile per user_id

Revision ID: 002_unique_active_profile_per_user
Revises: 001_initial_schema
Create Date: 2026-12-04 14:10:00.000000

Enforces one active (non-deleted) body profile per authenticated customer user_id
via partial unique index `uq_body_profiles_active_user_id` compatible with both
SQLite 3 and PostgreSQL 16+.

Non-destructive pre-check:
  Never deletes, merges, or rewrites existing customer profiles. If duplicate
  active rows exist for any user_id, aborts with an actionable diagnostic report
  listing the conflicting user_ids and profile IDs, leaving all rows untouched.
"""

from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = "002_unique_active_profile_per_user"
down_revision: Union[str, None] = "001_initial_schema"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

INDEX_NAME = "uq_body_profiles_active_user_id"


class DuplicateActiveProfilesError(RuntimeError):
    """Raised when pre-existing duplicate active body_profiles block unique index creation."""


def _find_duplicate_active_profiles(bind) -> list[dict]:
    """Queries active (is_deleted = false/0) user_ids having more than one profile row."""
    bp = sa.table(
        "body_profiles",
        sa.column("id"),
        sa.column("user_id"),
        sa.column("is_deleted"),
        sa.column("created_at"),
    )
    dup_groups_stmt = (
        sa.select(bp.c.user_id, sa.func.count().label("active_count"))
        .where(bp.c.is_deleted == False)  # noqa: E712
        .group_by(bp.c.user_id)
        .having(sa.func.count() > 1)
        .order_by(sa.func.count().desc())
    )
    groups = bind.execute(dup_groups_stmt).fetchall()
    if not groups:
        return []

    report = []
    for grp in groups:
        uid = grp[0]
        cnt = int(grp[1])
        rows_stmt = (
            sa.select(bp.c.id, bp.c.created_at)
            .where(sa.and_(bp.c.user_id == uid, bp.c.is_deleted == False))  # noqa: E712
            .order_by(bp.c.created_at.asc())
        )
        profile_rows = bind.execute(rows_stmt).fetchall()
        report.append(
            {
                "user_id": str(uid),
                "active_count": cnt,
                "profile_ids": [str(r[0]) for r in profile_rows],
            }
        )
    return report


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "body_profiles" not in set(inspector.get_table_names()):
        return

    duplicates = _find_duplicate_active_profiles(bind)
    if duplicates:
        sample = "; ".join(
            f"user_id={d['user_id']} (active_count={d['active_count']}, profile_ids={d['profile_ids']})"
            for d in duplicates[:15]
        )
        suffix = f"; ... (+{len(duplicates) - 15} more user_ids)" if len(duplicates) > 15 else ""
        raise DuplicateActiveProfilesError(
            f"Cannot create partial unique index '{INDEX_NAME}': found {len(duplicates)} user_id(s) "
            f"with multiple non-deleted body_profiles rows. Existing rows were left untouched. "
            f"Inspect conflicting accounts and explicitly mark superseded rows with is_deleted=true before retrying. "
            f"Conflicts: {sample}{suffix}"
        )

    existing_cols = {col["name"] for col in inspector.get_columns("body_profiles")}
    for col_name, col_type in (
        ("avatar_name", sa.String(length=80)),
        ("body_shape", sa.String(length=48)),
        ("age_range", sa.String(length=32)),
    ):
        if col_name not in existing_cols:
            op.add_column("body_profiles", sa.Column(col_name, col_type, nullable=True))

    existing_indexes = {idx.get("name") for idx in inspector.get_indexes("body_profiles")}
    if INDEX_NAME not in existing_indexes:
        op.create_index(
            INDEX_NAME,
            "body_profiles",
            ["user_id"],
            unique=True,
            sqlite_where=sa.text("is_deleted = 0"),
            postgresql_where=sa.text("is_deleted IS FALSE"),
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    if "body_profiles" not in set(inspector.get_table_names()):
        return
    existing_indexes = {idx.get("name") for idx in inspector.get_indexes("body_profiles")}
    if INDEX_NAME in existing_indexes:
        op.drop_index(INDEX_NAME, table_name="body_profiles")
