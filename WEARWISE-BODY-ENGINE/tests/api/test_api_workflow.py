"""
WearWise Phase 6A End-to-End API Integration Test Suite
Verifies the complete mandatory workflow:
  Create Profile -> Generate Avatar -> Save Measurements -> Register Garment -> Evaluate Fit -> Retrieve Fit Report
Also verifies explicit ownership enforcement, optimistic locking, and canonical error envelopes.
"""

import uuid
from decimal import Decimal
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.db.base import Base
from app.db.session import get_db
from app.api.app import app
from app.api.auth import create_token
from app.storage.local import LocalStorageProvider


@pytest.fixture
def test_db_session(tmp_path):
    """Provides isolated SQLite database and local asset directory for tests."""
    db_file = tmp_path / "test_wearwise.db"
    test_engine = create_engine(
        f"sqlite:///{db_file}",
        connect_args={"check_same_thread": False},
    )
    Base.metadata.create_all(bind=test_engine)
    TestingSession = sessionmaker(autocommit=False, autoflush=False, bind=test_engine)

    def override_get_db():
        db = TestingSession()
        try:
            yield db
            db.commit()
        except Exception:
            db.rollback()
            raise
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_get_db
    yield
    app.dependency_overrides.clear()


@pytest.fixture
def client(test_db_session):
    return TestClient(app)


def test_health_and_openapi(client):
    """Verifies healthcheck and OpenAPI JSON specification generation."""
    res = client.get("/health")
    assert res.status_code == 200
    assert res.json()["status"] == "healthy"
    assert res.json()["phase"] == "6A"

    openapi = client.get("/openapi.json")
    assert openapi.status_code == 200
    data = openapi.json()
    assert "paths" in data
    assert "/api/v1/profiles" in data["paths"]
    assert "/api/v1/avatar/generate" in data["paths"]
    assert "/api/v1/garments" in data["paths"]
    assert "/api/v1/fit/recommend" in data["paths"]


def test_control_definitions_catalog(client):
    """Verifies semantic control catalog with defaults and safe bounds."""
    res = client.get("/api/v1/controls/definitions")
    assert res.status_code == 200
    controls = res.json()["controls"]
    assert "shoulder_width" in controls
    assert "chest_fullness" in controls
    assert "waist_definition" in controls
    assert controls["chest_fullness"]["default_value"] == 0.50
    assert controls["chest_fullness"]["safe_min"] == 0.10


def test_complete_vertical_workflow(client):
    """
    Executes the complete mandatory vertical slice:
      1. Create Profile (with canonical stature)
      2. Generate 3D Avatar via NAVER Anny
      3. Verify Extracted Anthropometry is persisted
      4. Stream Private Binary GLB
      5. Register Merchant Garment with sizes & provenance
      6. Execute Honest Fit Evaluation
      7. Retrieve Persisted Fit Recommendation
    """
    user_id = uuid.uuid4()
    brand_id = uuid.uuid4()
    user_token = create_token(user_id, principal_type="user")
    brand_token = create_token(brand_id, principal_type="brand")
    auth_headers = {"Authorization": f"Bearer {user_token}"}
    brand_headers = {"Authorization": f"Bearer {brand_token}"}

    # 1. Create Profile
    prof_res = client.post(
        "/api/v1/profiles",
        headers=auth_headers,
        json={
            "presentation_gender": "masculine",
            "stature_cm": 178.50,
            "reported_weight_kg": 74.00,
            "initial_controls": {
                "shoulder_width": 0.55,
                "chest_fullness": 0.50,
                "belly_fullness": 0.45,
                "waist_definition": 0.60,
            },
        },
    )
    assert prof_res.status_code == 201
    profile_data = prof_res.json()
    profile_id = profile_data["profile_id"]
    assert profile_data["current_revision"] == 1
    assert profile_data["stature_cm"] == 178.50
    assert "stature" in profile_data["active_measurements"]
    assert profile_data["active_measurements"]["stature"]["value_cm"] == 178.50

    # 2. Generate 3D Avatar (uses real NAVER Anny adapter & Anthropometry extraction)
    gen_res = client.post(
        "/api/v1/avatar/generate",
        headers=auth_headers,
        json={"profile_id": profile_id},
    )
    assert gen_res.status_code == 200
    avatar_data = gen_res.json()
    avatar_id = avatar_data["avatar_id"]
    assert avatar_data["format"] == "glb"
    assert avatar_data["size_bytes"] > 100000
    assert len(avatar_data["sha256_checksum"]) == 64
    assert avatar_data["vertex_count"] > 10000
    assert avatar_data["is_valid_manifold"] is True
    assert "chest_circumference" in avatar_data["extracted_measurements"]

    # 3. Verify Active Measurements in Profile reflect extracted values
    meas_res = client.get(f"/api/v1/profiles/{profile_id}/measurements", headers=auth_headers)
    assert meas_res.status_code == 200
    meas_data = meas_res.json()["measurements"]
    assert "chest_circumference" in meas_data
    assert meas_data["chest_circumference"]["acquisition_method"] == "geometry_extracted"
    assert "waist_planar_circumference" in meas_data

    # 4. Stream Private Binary GLB with ETag
    glb_res = client.get(f"/api/v1/avatar/assets/{avatar_id}.glb", headers=auth_headers)
    assert glb_res.status_code == 200
    assert glb_res.headers["content-type"] == "model/gltf-binary"
    assert glb_res.headers["cache-control"] == "private, no-store"
    etag = glb_res.headers.get("etag")
    assert etag is not None

    # Verify conditional 304 Not Modified
    cached_res = client.get(
        f"/api/v1/avatar/assets/{avatar_id}.glb",
        headers={**auth_headers, "If-None-Match": etag},
    )
    assert cached_res.status_code == 304

    # 5. Register Merchant Garment
    garment_res = client.post(
        "/api/v1/garments",
        headers=brand_headers,
        json={
            "sku": "TSH-CREW-6A",
            "title": "Heavyweight Classic Crewneck Tee",
            "category": "t_shirt",
            "fabric_properties": {
                "fibre_composition": {"cotton": 1.0},
                "mechanical_stretch_pct": 0.015,
                "stretch_recovery_pct": 0.90,
                "stretch_direction": "rigid_zero",
            },
        },
    )
    assert garment_res.status_code == 201
    garment_id = garment_res.json()["garment_id"]

    # Add Size Specifications (S, M, L)
    size_specs = [
        {
            "size_label": "S",
            "sort_order": 1,
            "measurements": [
                {
                    "dimension_code": "garment_half_chest_width",
                    "value_cm": 44.00,
                    "tolerance_cm": 1.00,
                    "measurement_procedure": "flat_relaxed_tabletop",
                    "provenance": "brand_size_chart",
                },
                {
                    "dimension_code": "garment_shoulder_seam_width",
                    "value_cm": 39.50,
                    "tolerance_cm": 1.00,
                    "measurement_procedure": "straight_across_relaxed",
                    "provenance": "brand_size_chart",
                },
            ],
        },
        {
            "size_label": "M",
            "sort_order": 2,
            "measurements": [
                {
                    "dimension_code": "garment_half_chest_width",
                    "value_cm": 46.50,
                    "tolerance_cm": 1.00,
                    "measurement_procedure": "flat_relaxed_tabletop",
                    "provenance": "brand_size_chart",
                },
                {
                    "dimension_code": "garment_shoulder_seam_width",
                    "value_cm": 41.50,
                    "tolerance_cm": 1.00,
                    "measurement_procedure": "straight_across_relaxed",
                    "provenance": "brand_size_chart",
                },
            ],
        },
        {
            "size_label": "L",
            "sort_order": 3,
            "measurements": [
                {
                    "dimension_code": "garment_half_chest_width",
                    "value_cm": 50.00,
                    "tolerance_cm": 1.00,
                    "measurement_procedure": "flat_relaxed_tabletop",
                    "provenance": "brand_size_chart",
                },
                {
                    "dimension_code": "garment_shoulder_seam_width",
                    "value_cm": 44.00,
                    "tolerance_cm": 1.00,
                    "measurement_procedure": "straight_across_relaxed",
                    "provenance": "brand_size_chart",
                },
            ],
        },
    ]

    for s in size_specs:
        add_s_res = client.post(
            f"/api/v1/garments/{garment_id}/sizes",
            headers=brand_headers,
            json=s,
        )
        assert add_s_res.status_code == 201

    # 6. Evaluate Honest Fit
    fit_res = client.post(
        "/api/v1/fit/recommend",
        headers=auth_headers,
        json={
            "profile_id": profile_id,
            "garment_id": garment_id,
            "user_fit_preference": "regular",
        },
    )
    assert fit_res.status_code == 200
    fit_data = fit_res.json()
    assert fit_data["recommended_size"] in ("S", "M", "L")
    assert fit_data["status"] == "recommended"
    assert fit_data["composite_fit_score"] > 0.0
    assert len(fit_data["regional_comparisons"]) > 0
    rec_id = fit_data["recommendation_id"]

    # 7. Retrieve Persisted Fit Recommendation
    get_rec_res = client.get(
        f"/api/v1/fit/recommendations/{rec_id}",
        headers=auth_headers,
    )
    assert get_rec_res.status_code == 200
    rec_data = get_rec_res.json()
    assert rec_data["recommendation_id"] == rec_id
    assert rec_data["recommended_size"] == fit_data["recommended_size"]
    assert rec_data["composite_fit_score"] == fit_data["composite_fit_score"]
    assert "provisional" in rec_data["disclaimer"].lower()


def test_explicit_ownership_enforcement(client):
    """
    Verifies that unauthorized users or brands are rejected with 403 Forbidden.
    """
    user_a = uuid.uuid4()
    user_b = uuid.uuid4()
    brand_a = uuid.uuid4()
    brand_b = uuid.uuid4()
    token_a = create_token(user_a, principal_type="user")
    token_b = create_token(user_b, principal_type="user")
    token_brand_a = create_token(brand_a, principal_type="brand")
    token_brand_b = create_token(brand_b, principal_type="brand")

    # User A creates profile
    prof_res = client.post(
        "/api/v1/profiles",
        headers={"Authorization": f"Bearer {token_a}"},
        json={"presentation_gender": "neutral", "stature_cm": 170.00},
    )
    assert prof_res.status_code == 201
    profile_id = prof_res.json()["profile_id"]

    # User B tries to read User A's profile
    forbidden_res = client.get(
        f"/api/v1/profiles/{profile_id}",
        headers={"Authorization": f"Bearer {token_b}"},
    )
    assert forbidden_res.status_code == 403
    assert forbidden_res.json()["error"]["code"] == "OWNERSHIP_VIOLATION"

    # User B tries to generate avatar for User A's profile
    gen_forbid = client.post(
        "/api/v1/avatar/generate",
        headers={"Authorization": f"Bearer {token_b}"},
        json={"profile_id": profile_id},
    )
    assert gen_forbid.status_code == 403

    # Brand A creates garment
    g_res = client.post(
        "/api/v1/garments",
        headers={"Authorization": f"Bearer {token_brand_a}"},
        json={
            "sku": "TSH-TEST-OWN",
            "title": "Brand A Shirt",
            "category": "t_shirt",
            "fabric_properties": {
                "fibre_composition": {"cotton": 1.0},
                "mechanical_stretch_pct": 0.01,
                "stretch_recovery_pct": 0.95,
                "stretch_direction": "rigid_zero",
            },
        },
    )
    assert g_res.status_code == 201
    garment_id = g_res.json()["garment_id"]

    # Brand B tries to modify Brand A's garment sizes
    size_forbid = client.post(
        f"/api/v1/garments/{garment_id}/sizes",
        headers={"Authorization": f"Bearer {token_brand_b}"},
        json={
            "size_label": "M",
            "measurements": [
                {
                    "dimension_code": "garment_half_chest_width",
                    "value_cm": 50.0,
                    "tolerance_cm": 1.0,
                }
            ],
        },
    )
    assert size_forbid.status_code == 403
    assert size_forbid.json()["error"]["code"] == "BRAND_OWNERSHIP_VIOLATION"


def test_optimistic_locking_concurrency(client):
    """
    Verifies that supplying a stale expected_revision produces 409 Conflict.
    """
    user_id = uuid.uuid4()
    headers = {"Authorization": f"Bearer {create_token(user_id)}"}

    prof_res = client.post(
        "/api/v1/profiles",
        headers=headers,
        json={"presentation_gender": "feminine", "stature_cm": 165.00},
    )
    assert prof_res.status_code == 201
    profile_id = prof_res.json()["profile_id"]

    # Update measurements with correct expected_revision = 1 -> bumps to revision 2
    rec1 = client.post(
        f"/api/v1/profiles/{profile_id}/measurements",
        headers=headers,
        json={
            "expected_revision": 1,
            "measurements": [
                {
                    "measurement_code": "waist_planar_circumference",
                    "value_cm": 70.00,
                    "unit": "cm",
                }
            ],
        },
    )
    assert rec1.status_code == 200
    assert rec1.json()["new_revision"] == 2

    # Attempt to update again with stale expected_revision = 1 -> should 409
    stale_res = client.post(
        f"/api/v1/profiles/{profile_id}/measurements",
        headers=headers,
        json={
            "expected_revision": 1,
            "measurements": [
                {
                    "measurement_code": "waist_planar_circumference",
                    "value_cm": 72.00,
                    "unit": "cm",
                }
            ],
        },
    )
    assert stale_res.status_code == 409
    assert stale_res.json()["error"]["code"] == "OPTIMISTIC_LOCK_CONFLICT"


def test_anatomical_bounds_validation(client):
    """
    Verifies that out-of-bounds anthropometry produces structured 422 error envelope.
    """
    user_id = uuid.uuid4()
    headers = {"Authorization": f"Bearer {create_token(user_id)}"}

    # Stature too small (< 100 cm)
    err_res = client.post(
        "/api/v1/profiles",
        headers=headers,
        json={"presentation_gender": "masculine", "stature_cm": 85.00},
    )
    assert err_res.status_code == 422
    err_json = err_res.json()
    assert "error" in err_json
    assert err_json["error"]["status_code"] == 422


def test_list_read_routes_for_frontend(client):
    """
    Verifies the frontend read routes:
      - GET /api/v1/profiles
      - GET /api/v1/garments
      - GET /api/v1/fit/recommendations?profile_id=...
    """
    user_id = uuid.uuid4()
    brand_id = uuid.uuid4()
    user_token = create_token(user_id, principal_type="user")
    brand_token = create_token(brand_id, principal_type="brand")
    user_headers = {"Authorization": f"Bearer {user_token}"}
    brand_headers = {"Authorization": f"Bearer {brand_token}"}

    # 1. Initially no profiles
    p_list_0 = client.get("/api/v1/profiles", headers=user_headers)
    assert p_list_0.status_code == 200
    assert p_list_0.json() == []

    # 2. Create Profile
    p_res = client.post(
        "/api/v1/profiles",
        headers=user_headers,
        json={"presentation_gender": "neutral", "stature_cm": 172.0},
    )
    assert p_res.status_code == 201
    profile_id = p_res.json()["profile_id"]

    # 3. List profiles contains the created profile
    p_list_1 = client.get("/api/v1/profiles", headers=user_headers)
    assert p_list_1.status_code == 200
    p_items = p_list_1.json()
    assert len(p_items) == 1
    assert p_items[0]["profile_id"] == profile_id

    # 4. Register a garment and list garments
    g_res = client.post(
        "/api/v1/garments",
        headers=brand_headers,
        json={
            "sku": "TSH-LIST-01",
            "title": "List Test T-Shirt",
            "category": "t_shirt",
            "fabric_properties": {
                "fibre_composition": {"cotton": 1.0},
                "mechanical_stretch_pct": 0.05,
                "stretch_recovery_pct": 0.95,
                "stretch_direction": "two_way",
            },
        },
    )
    assert g_res.status_code == 201
    garment_id = g_res.json()["garment_id"]

    g_list = client.get("/api/v1/garments", headers=user_headers)
    assert g_list.status_code == 200
    g_items = g_list.json()
    assert any(g["garment_id"] == garment_id for g in g_items)

    # 5. List recommendations for profile (initially empty)
    rec_list_0 = client.get(f"/api/v1/fit/recommendations?profile_id={profile_id}", headers=user_headers)
    assert rec_list_0.status_code == 200
    assert rec_list_0.json() == []


def test_single_primary_profile_repeat_soft_delete_and_concurrency(tmp_path):
    """
    Verifies database + service + API enforcement of one non-deleted profile per user_id:
      1. Repeat sequential POST /api/v1/profiles converges onto the canonical profile_id and increments revision.
      2. Cross-user DELETE is blocked (403 OWNERSHIP_VIOLATION).
      3. Soft-delete marks row deleted while retaining rows & revisions, and permits creating a fresh profile.
      4. Raw duplicate active insert hits DB IntegrityError.
      5. Concurrent POST /api/v1/profiles race yields strictly one non-deleted row in body_profiles.
    """
    import threading
    from concurrent.futures import ThreadPoolExecutor
    from pathlib import Path
    from alembic import command
    from alembic.config import Config
    from sqlalchemy import text
    from sqlalchemy.exc import IntegrityError
    from app.db.models import BodyProfileModel

    db_file = tmp_path / "single_profile_invariant.db"
    db_url = f"sqlite:///{db_file}"
    alembic_ini = Path(__file__).resolve().parent.parent.parent / "alembic.ini"
    cfg = Config(str(alembic_ini))
    cfg.set_main_option("sqlalchemy.url", db_url)
    command.upgrade(cfg, "head")

    race_engine = create_engine(db_url, connect_args={"check_same_thread": False})
    RaceSession = sessionmaker(autocommit=False, autoflush=False, bind=race_engine)

    def override_race_db():
        db = RaceSession()
        try:
            yield db
            db.commit()
        except Exception:
            db.rollback()
            raise
        finally:
            db.close()

    app.dependency_overrides[get_db] = override_race_db
    try:
        local_client = TestClient(app)
        user_a = uuid.uuid4()
        user_b = uuid.uuid4()
        hdr_a = {"Authorization": f"Bearer {create_token(user_a, principal_type='user')}"}
        hdr_b = {"Authorization": f"Bearer {create_token(user_b, principal_type='user')}"}

        # 1. Initial create + sequential repeat create -> same profile_id, incremented revision
        r1 = local_client.post(
            "/api/v1/profiles",
            headers=hdr_a,
            json={"presentation_gender": "masculine", "stature_cm": 176.0, "avatar_name": "Primary A"},
        )
        assert r1.status_code == 201
        p1 = r1.json()
        assert p1["current_revision"] == 1

        r2 = local_client.post(
            "/api/v1/profiles",
            headers=hdr_a,
            json={"presentation_gender": "masculine", "stature_cm": 179.0, "avatar_name": "Updated A"},
        )
        assert r2.status_code == 201
        p2 = r2.json()
        assert p2["profile_id"] == p1["profile_id"]
        assert p2["current_revision"] == 2

        listed = local_client.get("/api/v1/profiles", headers=hdr_a)
        assert listed.status_code == 200
        assert len(listed.json()) == 1
        assert listed.json()[0]["profile_id"] == p1["profile_id"]

        revs = local_client.get(f"/api/v1/profiles/{p1['profile_id']}/revisions", headers=hdr_a)
        assert revs.status_code == 200
        assert [rv["revision_number"] for rv in revs.json()["revisions"]] == [1, 2]

        # 2. Cross-user ownership preserved on DELETE
        forbidden_del = local_client.delete(f"/api/v1/profiles/{p1['profile_id']}", headers=hdr_b)
        assert forbidden_del.status_code == 403
        assert forbidden_del.json()["error"]["code"] == "OWNERSHIP_VIOLATION"

        # 3. Soft-delete preserves historical row/revisions and allows fresh creation
        del_res = local_client.delete(f"/api/v1/profiles/{p1['profile_id']}", headers=hdr_a)
        assert del_res.status_code == 200
        assert del_res.json()["deleted"] is True

        assert local_client.get("/api/v1/profiles", headers=hdr_a).json() == []
        assert local_client.get(f"/api/v1/profiles/{p1['profile_id']}", headers=hdr_a).status_code == 404

        r3 = local_client.post(
            "/api/v1/profiles",
            headers=hdr_a,
            json={"presentation_gender": "masculine", "stature_cm": 181.0, "avatar_name": "Recreated A"},
        )
        assert r3.status_code == 201
        p3 = r3.json()
        assert p3["profile_id"] != p1["profile_id"]
        assert p3["current_revision"] == 1

        # Verify historical soft-deleted row + revisions preserved alongside 1 active row
        with race_engine.connect() as conn:
            active_cnt = conn.execute(
                text("SELECT COUNT(*) FROM body_profiles WHERE user_id = :uid AND is_deleted = 0"),
                {"uid": user_a.hex},
            ).scalar()
            total_cnt = conn.execute(
                text("SELECT COUNT(*) FROM body_profiles WHERE user_id = :uid"),
                {"uid": user_a.hex},
            ).scalar()
            old_revs = conn.execute(
                text("SELECT COUNT(*) FROM profile_revisions WHERE profile_id = :pid"),
                {"pid": uuid.UUID(p1["profile_id"]).hex},
            ).scalar()
            assert active_cnt == 1
            assert total_cnt == 2
            assert old_revs == 2

        # 4. Raw duplicate active insert rejected by DB partial unique index
        dup_sess = RaceSession()
        try:
            dup_sess.add(
                BodyProfileModel(
                    user_id=user_a,
                    current_revision=1,
                    presentation_gender="masculine",
                    stature_cm=Decimal("175.00"),
                    is_deleted=False,
                )
            )
            with pytest.raises(IntegrityError):
                dup_sess.flush()
            dup_sess.rollback()
        finally:
            dup_sess.close()

        # 5. Concurrent POST /api/v1/profiles race for a fresh user converges or returns 409; 1 active row guaranteed
        race_user = uuid.uuid4()
        race_hdr = {"Authorization": f"Bearer {create_token(race_user, principal_type='user')}"}
        barrier = threading.Barrier(4)

        def _worker(idx: int):
            c = TestClient(app)
            barrier.wait(timeout=5.0)
            return c.post(
                "/api/v1/profiles",
                headers=race_hdr,
                json={"presentation_gender": "neutral", "stature_cm": 170.0 + idx},
            )

        with ThreadPoolExecutor(max_workers=4) as pool:
            responses = list(pool.map(_worker, range(4)))

        status_codes = [r.status_code for r in responses]
        assert all(code in (201, 409) for code in status_codes), status_codes
        assert 201 in status_codes
        success_ids = {r.json()["profile_id"] for r in responses if r.status_code == 201}
        assert len(success_ids) == 1

        race_listed = local_client.get("/api/v1/profiles", headers=race_hdr)
        assert race_listed.status_code == 200
        assert len(race_listed.json()) == 1
        assert race_listed.json()[0]["profile_id"] == next(iter(success_ids))

        with race_engine.connect() as conn:
            race_active_cnt = conn.execute(
                text("SELECT COUNT(*) FROM body_profiles WHERE user_id = :uid AND is_deleted = 0"),
                {"uid": race_user.hex},
            ).scalar()
            assert race_active_cnt == 1
    finally:
        app.dependency_overrides.clear()
        race_engine.dispose()

