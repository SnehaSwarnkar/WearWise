import io
import os
import shutil
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image

os.environ["MONGODB_BODY_ENGINE_DB"] = "wearwise_body_engine_staging"
os.environ["MONGODB_COMMERCE_DB"] = "wearwise_commerce_staging"

from app.api.app import app
from app.db import mongo

client = TestClient(app)

BRAND_A = "e4d9b2a1-5f3c-4b8a-9e1d-8f7a6b5c4d3e"
BRAND_B = "22222222-3333-4444-5555-666666666666"


def _png_bytes():
    im = Image.new("RGB", (32, 32), (240, 130, 145))
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


def test_body_engine_staging_isolation():
    res = client.get("/health")
    assert res.status_code == 200
    mdb = res.json()["mongodb"]
    assert mdb["database"] == "wearwise_body_engine_staging"
    assert mdb["database"] != "wearwise_body_engine"


def test_ownership_lifecycle_negative_and_concurrency():
    sku = f"TSH-WW-PYTEST-{uuid.uuid4().hex[:6].upper()}"
    hdr_a = {"X-Brand-Id": BRAND_A}
    hdr_b = {"X-Brand-Id": BRAND_B}
    gid = None

    try:
        # 1. Create draft + duplicate SKU 409
        r_c = client.post(
            "/api/v1/merchant/garments",
            json={"name": "Pytest Lifecycle Tee", "sku": sku, "price": 1999},
            headers=hdr_a,
        )
        assert r_c.status_code == 201
        gid = r_c.json()["id"]

        r_dup = client.post(
            "/api/v1/merchant/garments",
            json={"name": "Dup", "sku": sku, "price": 999},
            headers=hdr_a,
        )
        assert r_dup.status_code == 409

        # 2. Upload valid image + corrupt image rejection
        r_img = client.post(
            f"/api/v1/merchant/garments/{gid}/images",
            data={"viewpoint": "front", "role": "both"},
            files={"file": ("front.png", _png_bytes(), "image/png")},
            headers=hdr_a,
        )
        assert r_img.status_code == 200
        img_id = r_img.json()["uploaded_image"]["id"]

        r_bad_img = client.post(
            f"/api/v1/merchant/garments/{gid}/images",
            data={"viewpoint": "back", "role": "technical_reference"},
            files={"file": ("bad.png", b"NOT_PNG", "image/png")},
            headers=hdr_a,
        )
        assert r_bad_img.status_code == 400

        # 3. Publish before generation/approval fails
        r_pub_early = client.post(
            f"/api/v1/merchant/garments/{gid}/publish",
            json={"publisher_id": "tester"},
            headers=hdr_a,
        )
        assert r_pub_early.status_code == 400

        # 4. Generate rev1 + idempotent hit
        r_g1 = client.post(f"/api/v1/merchant/garments/{gid}/generate", headers=hdr_a)
        assert r_g1.status_code == 200
        g1 = r_g1.json()
        assert g1["revision"] == 1
        assert g1["qa_report"]["overall_status"] == "PASSED"

        r_g1_idem = client.post(f"/api/v1/merchant/garments/{gid}/generate", headers=hdr_a)
        assert r_g1_idem.status_code == 200
        assert r_g1_idem.json()["idempotent_hit"] is True

        # 5. Cross-owner isolation across ALL merchant resources
        for method, path, body in [
            ("GET", f"/api/v1/merchant/garments/{gid}", None),
            ("GET", f"/api/v1/merchant/garments/{gid}/images/{img_id}/content", None),
            ("GET", f"/api/v1/merchant/garments/{gid}/revisions/1/assets/M", None),
            ("GET", f"/api/v1/merchant/garments/{gid}/jobs", None),
            ("GET", f"/api/v1/merchant/garments/{gid}/qa-report", None),
            ("POST", f"/api/v1/merchant/garments/{gid}/approve", {"principal_id": "attacker"}),
            ("POST", f"/api/v1/merchant/garments/{gid}/publish", {"publisher_id": "attacker"}),
            ("POST", f"/api/v1/merchant/garments/{gid}/rollback", {"target_revision": 1}),
        ]:
            resp = client.request(method, path, json=body, headers=hdr_b)
            assert resp.status_code == 403, f"Expected 403 for {method} {path}, got {resp.status_code}"

        # 6. Approve & concurrent publish attempts
        r_ap = client.post(
            f"/api/v1/merchant/garments/{gid}/approve",
            json={"principal_id": "brand_director", "approval_notes": "Approved"},
            headers=hdr_a,
        )
        assert r_ap.status_code == 200

        with ThreadPoolExecutor(max_workers=2) as ex:
            futs = [
                ex.submit(client.post, f"/api/v1/merchant/garments/{gid}/publish", json={"publisher_id": "pub_1"}, headers=hdr_a),
                ex.submit(client.post, f"/api/v1/merchant/garments/{gid}/publish", json={"publisher_id": "pub_2"}, headers=hdr_a),
            ]
            pubs = [f.result() for f in futs]
        assert all(p.status_code == 200 for p in pubs)

        # 7. Nonexistent rollback fails cleanly
        r_bad_rb = client.post(
            f"/api/v1/merchant/garments/{gid}/rollback",
            json={"target_revision": 99, "publisher_id": "pub"},
            headers=hdr_a,
        )
        assert r_bad_rb.status_code == 400
    finally:
        # Cleanup staging test doc and temporary artifact directories
        for col in [
            "digital_garments", "garment_revisions", "garment_generation_jobs",
            "garment_assets", "garment_qa_reports", "garment_package_manifests",
            "garment_approval_events", "garment_publications", "garment_audit_events",
        ]:
            c = mongo.get_collection(col)
            if c is not None:
                c.delete_many({"sku": sku})
        cp = mongo.get_commerce_collection("catalog_publications")
        if cp is not None:
            cp.delete_many({"sku": sku})
        root = Path(__file__).resolve().parents[2]
        shutil.rmtree(root / "artifacts" / "merchant_private" / BRAND_A / sku, ignore_errors=True)
        shutil.rmtree(root / "artifacts" / "published_catalog" / sku, ignore_errors=True)
        if gid:
            shutil.rmtree(root / "artifacts" / "merchant_uploads" / gid, ignore_errors=True)


def test_shopper_published_revision_authoritative_resolution(tmp_path, monkeypatch):
    """
    Shopper metadata and binary endpoints must resolve strictly from published_revision (pub_rev),
    checksum-validate the binary, never substitute a newer draft from garment.size_variants,
    fail closed when missing/corrupted, and preserve pristine TSH-WW-CREW-001 seed fallback.
    """
    import hashlib
    from app.api.v1 import merchant_garments as mg_mod

    pub_root = tmp_path / "published_catalog"
    monkeypatch.setattr(mg_mod, "PUBLISHED_CATALOG_ROOT", pub_root)

    sku = "TSH-WW-REV-LOCK-TEST"
    gid = "garment-rev-lock-001"
    rev1_bytes = b"glTF-REV1-PUBLISHED-AUTHORITATIVE-BYTES"
    rev2_draft_bytes = b"glTF-REV2-WORKING-DRAFT-MUST-NOT-LEAK"
    rev1_sha = hashlib.sha256(rev1_bytes).hexdigest()
    rev2_sha = hashlib.sha256(rev2_draft_bytes).hexdigest()

    rev1_glb = pub_root / sku / "rev_1" / f"{sku}_M_rev1.glb"
    rev1_glb.parent.mkdir(parents=True, exist_ok=True)
    rev1_glb.write_bytes(rev1_bytes)

    rev2_draft_glb = tmp_path / "private_draft" / f"{sku}_M_rev2.glb"
    rev2_draft_glb.parent.mkdir(parents=True, exist_ok=True)
    rev2_draft_glb.write_bytes(rev2_draft_bytes)

    garment_doc = {
        "id": gid,
        "sku": sku,
        "name": "Revision Lock Tee",
        "color_variant": "Forest Green",
        "available_sizes": ["M"],
        "try_on_mode": "IMAGE_AND_THREE_D",
        "status": "needs_review",  # newer draft generated after rev1 was published
        "revision": 2,
        "active_revision": 2,
        "published_revision": 1,
        "published_version": "v1.0",
        "downstream_stale": False,
        "draft_dirty": False,
        "is_deleted": False,
        "fabric_properties": {"preset_id": "cotton_waffle_knit_240gsm"},
        "measurements": {"M": {"half_chest_width_cm": 54.0}},
        "texture_provenance": {"atlas_mode": "draft_v2_must_not_leak"},
        # Top-level size_variants now holds the newer rev2 working draft!
        "size_variants": {
            "M": {
                "glb_file": f"{sku}_M_rev2.glb",
                "storage_path": str(rev2_draft_glb),
                "sha256": rev2_sha,
            }
        },
        "qa_report": {"overall_status": "PASSED"},
    }

    rev1_doc = {
        "garment_id": gid,
        "sku": sku,
        "revision": 1,
        "status": "PUBLISHED",
        "measurements": {"M": {"half_chest_width_cm": 52.0}},
        "material_profile": {"preset_id": "cotton_waffle_knit_240gsm"},
        "texture_provenance": {
            "atlas_mode": "projected_front_back_with_swatch_fallback",
            "uv_layout_mode": "disjoint_7_panel_v2",
            "panel_provenance": {"front_torso": {"mapping_mode": "projected_photo", "source_viewpoint": "front"}},
        },
        "size_variants": {
            "M": {
                "glb_file": f"{sku}_M_rev1.glb",
                "sha256": rev1_sha,
            }
        },
        "asset_checksums": {"M": rev1_sha},
        "qa_report": {"overall_status": "PASSED", "asset_sha256_map": {"M": rev1_sha}},
    }

    assets_store = {
        (gid, 1, "M"): {"garment_id": gid, "revision": 1, "size": "M", "glb_file": f"{sku}_M_rev1.glb", "sha256": rev1_sha, "storage_path": str(rev1_glb)},
        (gid, 2, "M"): {"garment_id": gid, "revision": 2, "size": "M", "glb_file": f"{sku}_M_rev2.glb", "sha256": rev2_sha, "storage_path": str(rev2_draft_glb)},
    }
    manifests_store = {
        (gid, 1): {"garment_id": gid, "sku": sku, "garment_revision": 1, "asset_sha256_checksums": {"glb_size_M": rev1_sha}},
    }

    seed_doc = {
        "id": "ww-seed-tsh-ww-crew-001",
        "sku": "TSH-WW-CREW-001",
        "name": "WearWise Signature Boxy Crew Tee",
        "color_variant": "Coral Pink / White Trim",
        "available_sizes": ["S", "M", "L"],
        "try_on_mode": "IMAGE_AND_THREE_D",
        "status": "published",
        "revision": 1,
        "published_version": "v1.0",
        "images_meta": [{"id": "seed-front", "url": "/garments/reference_front.jpg"}],
        "measurements": {"M": {"half_chest_width_cm": 54.0}},
        "fabric_properties": {"id": "cotton_waffle_knit_240gsm"},
        "mesh_assets": {"texture_atlas": "/garments/garment_texture_diffuse.png"},
        "qa_report": {"overall_status": "PASSED"},
        "is_deleted": False,
    }

    def fake_find_document(col, flt):
        if col == mg_mod.COLL_GARMENTS:
            key = flt.get("id") or flt.get("sku")
            if key in (gid, sku):
                return garment_doc
            if key in ("ww-seed-tsh-ww-crew-001", "TSH-WW-CREW-001"):
                return seed_doc
            return None
        if col == mg_mod.COLL_ASSETS:
            return assets_store.get((flt.get("garment_id"), int(flt.get("revision") or 0), str(flt.get("size") or "").upper()))
        if col == mg_mod.COLL_MANIFESTS:
            return manifests_store.get((flt.get("garment_id"), int(flt.get("revision") or 0)))
        return None

    def fake_get_rev(g_id, rev):
        if g_id == gid and int(rev) == 1:
            return rev1_doc
        return None

    monkeypatch.setattr(mg_mod.mongo, "find_document", fake_find_document)
    monkeypatch.setattr(mg_mod, "get_revision_doc", fake_get_rev)

    # 1. With rev1 published and rev2 draft in top-level size_variants, shopper gets ONLY rev1.
    meta = client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset?size=m")
    assert meta.status_code == 200
    mdata = meta.json()
    assert mdata["revision"] == 1
    assert mdata["sha256"] == rev1_sha
    assert mdata["texture_provenance"]["atlas_mode"] == "projected_front_back_with_swatch_fallback"
    assert f"/shopper-asset/M?revision=1" in mdata["asset_url"]

    bin_res = client.get(mdata["asset_url"])
    assert bin_res.status_code == 200
    assert bin_res.content == rev1_bytes

    # Draft revision query param is rejected cleanly.
    assert client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset?size=M&revision=2").status_code == 409
    assert client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset/M?revision=2").status_code == 409

    # 2. Tampered published binary fails checksum validation in BOTH metadata and binary endpoints.
    rev1_glb.write_bytes(b"TAMPERED-CORRUPTED-GLB-BYTES")
    assert client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset?size=M").status_code == 404
    assert client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset/M?revision=1").status_code == 404

    # 3. Missing rev1 binary never falls back to garment.size_variants (rev2 draft on disk).
    rev1_glb.unlink()
    assert mg_mod._resolve_published_binary_path(garment_doc, 1, "M") is None
    assert client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset?size=M").status_code == 404
    assert client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset/M?revision=1").status_code == 404

    # 4. Restored binary without any rev1 checksum metadata also fails closed as unavailable.
    rev1_glb.write_bytes(rev1_bytes)
    assets_store[(gid, 1, "M")]["sha256"] = None
    rev1_doc["size_variants"]["M"].pop("sha256", None)
    rev1_doc["asset_checksums"] = {}
    rev1_doc["qa_report"]["asset_sha256_map"] = {}
    manifests_store.clear()
    assert client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset?size=M").status_code == 404
    assert client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset/M?revision=1").status_code == 404

    # 5. Unmodified pristine seed keeps separate built-in rev3 prototype metadata path.
    seed_meta = client.get("/api/v1/merchant/garments/TSH-WW-CREW-001/shopper-asset?size=M")
    assert seed_meta.status_code == 200
    assert "prototype-preview/TSH-WW-CREW-001/assets/M?revision=rev3" in seed_meta.json()["asset_url"]

    # 6. Top-level status='published' with published_revision set whose rev_doc is DRAFT/missing must fail closed.
    manifests_store[(gid, 1)] = {"garment_id": gid, "sku": sku, "garment_revision": 1, "asset_sha256_checksums": {"glb_size_M": rev1_sha}}
    assets_store[(gid, 1, "M")]["sha256"] = rev1_sha
    rev1_doc["size_variants"]["M"]["sha256"] = rev1_sha
    rev1_doc["asset_checksums"] = {"M": rev1_sha}
    rev1_doc["qa_report"]["asset_sha256_map"] = {"M": rev1_sha}
    garment_doc["status"] = "published"
    garment_doc["published_revision"] = 1
    rev1_doc["status"] = "DRAFT"
    assert client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset?size=M").status_code == 403
    assert client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset/M?revision=1").status_code == 403

    monkeypatch.setattr(mg_mod, "get_revision_doc", lambda *_args, **_kwargs: None)
    assert client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset?size=M").status_code == 403
    assert client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset/M?revision=1").status_code == 403
