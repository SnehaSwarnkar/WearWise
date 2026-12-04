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


def _make_inmemory_mongo_store():
    store = {}

    def _match(doc, flt):
        for k, v in (flt or {}).items():
            if doc.get(k) != v:
                return False
        return True

    def ensure_idx(*_args, **_kwargs):
        return None

    def find_document(col, flt):
        for d in store.setdefault(col, []):
            if _match(d, flt):
                return d
        return None

    def find_documents(col, flt=None, sort_field=None, ascending=True, limit=0):
        rows = [d for d in store.setdefault(col, []) if _match(d, flt)]
        if sort_field:
            rows = sorted(rows, key=lambda d: (d.get(sort_field) is None, d.get(sort_field)), reverse=not ascending)
        if limit:
            rows = rows[:limit]
        return rows

    def upsert_document(col, flt, doc):
        rows = store.setdefault(col, [])
        for i, existing in enumerate(rows):
            if _match(existing, flt):
                merged = dict(doc)
                rows[i] = merged
                return True
        rows.append(dict(doc))
        return True

    def update_document(col, flt, update):
        rows = store.setdefault(col, [])
        payload = update.get("$set", update) if isinstance(update, dict) else {}
        for i, existing in enumerate(rows):
            if _match(existing, flt):
                rows[i] = {**existing, **payload}
                return True
        return False

    class _FakeCommerceCollection:
        def update_one(self, flt, update, upsert=False):
            payload = update.get("$set", update) if isinstance(update, dict) else {}
            if upsert:
                return upsert_document("catalog_publications", flt, payload)
            return update_document("catalog_publications", flt, {"$set": payload})

    fake_commerce_col = _FakeCommerceCollection()

    def get_commerce_collection(_name):
        return fake_commerce_col

    return store, ensure_idx, find_document, find_documents, upsert_document, update_document, get_commerce_collection


def _build_single_shell_reconstructed_glb(tmp_dir: Path, size_label: str) -> bytes:
    """Builds a real non-watertight single-node PBR GLB (renamed node 'ReconstructedGarmentShell') for offline QA."""
    import numpy as np
    import trimesh
    from app.services.garment_platform.pattern_engine import ParametricPatternBuilder, STANDARD_BOXY_CREW_MEASUREMENTS

    src_path = str(tmp_dir / f"raw_{size_label}.glb")
    atlas_path = str(tmp_dir / f"atlas_{size_label}.png")
    Image.new("RGBA", (1024, 1024), (84, 128, 102, 255)).save(atlas_path, format="PNG")

    meas = STANDARD_BOXY_CREW_MEASUREMENTS[size_label]
    ParametricPatternBuilder.build_3d_geometry(
        meas,
        size_label,
        out_glb=src_path,
        texture_atlas_path=atlas_path,
        sku=f"RECON-{size_label}",
    )

    scene = trimesh.load(src_path, force="scene", process=False)
    structural_parts = [m for k, m in scene.geometry.items() if k != "PANEL-POCKET-CHEST"]
    combined = trimesh.util.concatenate(structural_parts)
    # Keep distinct single-node mesh name to confirm QA does not assume 7 parametric node names.
    uv = combined.visual.uv
    tex_img = Image.open(atlas_path).convert("RGBA")
    mat = trimesh.visual.material.PBRMaterial(
        name=f"reconstructed_knit_{size_label}",
        baseColorTexture=tex_img,
        metallicFactor=0.05,
        roughnessFactor=0.65,
        doubleSided=True,
    )
    single_mesh = trimesh.Trimesh(
        vertices=np.asarray(combined.vertices),
        faces=np.asarray(combined.faces),
        visual=trimesh.visual.TextureVisuals(uv=uv, material=mat),
        process=False,
    )
    out_scene = trimesh.Scene({"ReconstructedGarmentShell": single_mesh})
    return trimesh.exchange.gltf.export_glb(out_scene)


def test_image_to_3d_provider_seam_fail_closed_and_mock_lifecycle(monkeypatch, tmp_path: Path):
    import base64
    import hashlib
    import json
    import httpx
    import app.api.v1.merchant_garments as mg_mod
    import app.services.garment_platform.lifecycle_store as ls_mod
    import app.services.garment_platform.pattern_engine as pe_mod

    store, ensure_idx, find_doc, find_docs, upsert_doc, update_doc, get_comm_col = _make_inmemory_mongo_store()
    for target_mod in (mg_mod, ls_mod):
        monkeypatch.setattr(target_mod, "ensure_garment_indexes", ensure_idx)
        monkeypatch.setattr(target_mod.mongo, "find_document", find_doc)
        monkeypatch.setattr(target_mod.mongo, "find_documents", find_docs)
        monkeypatch.setattr(target_mod.mongo, "upsert_document", upsert_doc)
        monkeypatch.setattr(target_mod.mongo, "update_document", update_doc)
        monkeypatch.setattr(target_mod.mongo, "get_commerce_collection", get_comm_col)

    priv_root = tmp_path / "merchant_private"
    pub_root = tmp_path / "published_catalog"
    priv_root.mkdir()
    pub_root.mkdir()
    monkeypatch.setattr(ls_mod, "PRIVATE_STORAGE_ROOT", priv_root)
    monkeypatch.setattr(ls_mod, "PUBLISHED_CATALOG_ROOT", pub_root)
    monkeypatch.setattr(mg_mod, "PUBLISHED_CATALOG_ROOT", pub_root)

    gid = "garment-i23d-001"
    sku = "TSH-WW-RECON-001"
    uploads_dir = tmp_path / "uploads"
    uploads_dir.mkdir()
    images_meta = []
    for idx, (vp, role, color) in enumerate(
        [
            ("front", "storefront_gallery", (72, 118, 92)),
            ("back", "both", (70, 114, 88)),
            ("left_side", "storefront_gallery", (68, 110, 86)),
            ("right_side", "storefront_gallery", (66, 108, 84)),
            ("construction", "technical_reference", (250, 0, 250)),
        ]
    ):
        fpath = uploads_dir / f"{vp}.png"
        im_buf = io.BytesIO()
        Image.new("RGB", (128, 128), color).save(im_buf, format="PNG")
        raw = im_buf.getvalue()
        fpath.write_bytes(raw)
        images_meta.append(
            {
                "id": f"img-{idx}",
                "viewpoint": vp,
                "role": role,
                "roles": [role],
                "local_path": str(fpath),
                "url": f"/api/v1/merchant/garments/{gid}/images/img-{idx}/content",
                "sha256": hashlib.sha256(raw).hexdigest(),
                "size_bytes": len(raw),
            }
        )

    upsert_doc(
        mg_mod.COLL_GARMENTS,
        {"id": gid},
        {
            "id": gid,
            "brand_id": BRAND_A,
            "sku": sku,
            "name": "Olive Multi-View Reconstructed Tee",
            "category": "T-Shirt",
            "color_variant": "Olive",
            "available_sizes": ["S", "M", "L"],
            "try_on_mode": "IMAGE_AND_THREE_D",
            "status": "draft",
            "revision": 0,
            "images": {im["viewpoint"]: im["url"] for im in images_meta},
            "images_meta": images_meta,
            "pattern": {"pattern_mode": "parametric", "construction_type": "boxy_drop_shoulder"},
            "measurements": dict(pe_mod.STANDARD_BOXY_CREW_MEASUREMENTS),
            "fabric_properties": dict(mg_mod.FABRIC_PRESETS[0]),
            "is_deleted": False,
        },
    )

    hdr_a = {"X-Brand-Id": BRAND_A}

    # 1. Unconfigured endpoint/token fails closed cleanly with 501 and exposes no secret/endpoint.
    monkeypatch.setenv("WEARWISE_IMAGE_TO_3D_ENDPOINT", "https://secret-internal.example/reconstruct")
    monkeypatch.delenv("WEARWISE_IMAGE_TO_3D_API_KEY", raising=False)
    cap_res = client.get("/api/v1/merchant/garments/capabilities/image-to-3d", headers=hdr_a)
    assert cap_res.status_code == 200
    assert cap_res.json()["configured"] is False
    assert "secret-internal.example" not in cap_res.text

    res_501 = client.post(
        f"/api/v1/merchant/garments/{gid}/pattern/ai-reconstruct",
        headers=hdr_a,
        json={"adapter": "SwiftTailorAdapter"},
    )
    assert res_501.status_code == 501
    assert res_501.json()["error"]["code"] == "IMAGE_TO_3D_UNAVAILABLE"
    assert "secret-internal.example" not in res_501.text

    # 2. Configure endpoint + bearer secret with offline httpx.MockTransport and real valid GLBs.
    secret_endpoint = "https://provider.internal.example/v1/garment-3d"
    secret_token = "sk-wearwise-test-secret-token-xyz"
    monkeypatch.setenv("WEARWISE_IMAGE_TO_3D_ENDPOINT", secret_endpoint)
    monkeypatch.setenv("WEARWISE_IMAGE_TO_3D_API_KEY", secret_token)

    cap_ready = client.get("/api/v1/merchant/garments/capabilities/image-to-3d", headers=hdr_a)
    assert cap_ready.status_code == 200
    assert cap_ready.json()["configured"] is True
    assert secret_endpoint not in cap_ready.text
    assert secret_token not in cap_ready.text

    glb_by_size = {sz: _build_single_shell_reconstructed_glb(tmp_path, sz) for sz in ("S", "M", "L")}
    seen_requests = []
    mode_state = {"mode": "ok"}

    def mock_handler(request: httpx.Request) -> httpx.Response:
        assert request.headers.get("Authorization") == f"Bearer {secret_token}"
        body = json.loads(request.content.decode("utf-8"))
        seen_requests.append(body)

        if mode_state["mode"] == "timeout":
            raise httpx.ReadTimeout("simulated timeout", request=request)
        if mode_state["mode"] == "http_500":
            return httpx.Response(500, json={"error": "upstream crash"})
        if mode_state["mode"] == "false_flag":
            payload = {
                "schema_version": pe_mod.IMAGE_TO_3D_SCHEMA_VERSION,
                "provider_name": "FakeStub",
                "model_version": "0.1",
                "reconstructed_from_photos": False,
                "views_used_for_geometry": ["front", "back"],
                "views_used_for_texture": ["front", "back"],
                "size_variants": {},
            }
            return httpx.Response(200, json=payload)
        if mode_state["mode"] == "front_only_geom":
            geom_views = ["front"]
        elif mode_state["mode"] == "omitted_side_geom":
            geom_views = ["front", "back"]
        elif mode_state["mode"] == "dup_geom":
            geom_views = ["front", "front", "back", "left_side"]
        elif mode_state["mode"] == "unknown_geom":
            geom_views = ["front", "back", "left_side", "construction"]
        else:
            geom_views = ["front", "back", "left_side", "right_side"]

        variants = {}
        for sz in body["available_sizes"]:
            raw_glb = glb_by_size[sz] if mode_state["mode"] != "bad_glb" else (b"NOT_A_GLB_FILE_" * 120)
            sha = "0" * 64 if mode_state["mode"] == "bad_checksum" else hashlib.sha256(raw_glb).hexdigest()
            variants[sz] = {
                "glb_base64": base64.b64encode(raw_glb).decode("ascii"),
                "sha256": sha,
                "byte_length": len(raw_glb),
                "format": "glb",
            }
        return httpx.Response(
            200,
            json={
                "schema_version": pe_mod.IMAGE_TO_3D_SCHEMA_VERSION,
                "provider_name": "MockMultiView3D",
                "model_version": "v1.4.2",
                "reconstructed_from_photos": True,
                "views_used_for_geometry": geom_views,
                "views_used_for_texture": ["front", "back"],
                "size_variants": variants,
            },
        )

    mock_transport = httpx.MockTransport(mock_handler)
    real_httpx_client = httpx.Client

    class PatchedClient(real_httpx_client):
        def __init__(self, *args, **kwargs):
            kwargs.setdefault("transport", mock_transport)
            super().__init__(*args, **kwargs)

    monkeypatch.setattr(pe_mod.httpx, "Client", PatchedClient)

    # 3a. Configured provider must require explicit seller acknowledgement before making any external call.
    no_consent = client.post(
        f"/api/v1/merchant/garments/{gid}/pattern/ai-reconstruct",
        headers=hdr_a,
        json={"adapter": "SwiftTailorAdapter"},
    )
    assert no_consent.status_code == 400
    assert no_consent.json()["error"]["code"] == "IMAGE_TO_3D_CONSENT_REQUIRED"
    assert len(seen_requests) == 0

    # 3b. Trigger /pattern/ai-reconstruct with explicit consent and verify storefront-only views were sent.
    rec_res = client.post(
        f"/api/v1/merchant/garments/{gid}/pattern/ai-reconstruct",
        headers=hdr_a,
        json={"adapter": "SwiftTailorAdapter", "confirm_external_transmission": True},
    )
    assert rec_res.status_code == 200, rec_res.text
    assert len(seen_requests) == 1
    sent_views = [v["viewpoint"] for v in seen_requests[0]["views"]]
    assert sent_views == ["front", "back", "left_side", "right_side"]
    assert all(v["role"] in ("storefront_gallery", "both") for v in seen_requests[0]["views"])
    assert seen_requests[0]["measurements_by_size"]["M"]["half_chest_width_cm"] == 54.0

    # 4. Generate -> Approve -> Publish -> Shopper resolution (never Coral Pink or parametric fallback).
    gen_res = client.post(f"/api/v1/merchant/garments/{gid}/generate", headers=hdr_a)
    assert gen_res.status_code == 200, gen_res.text
    gdata = gen_res.json()
    assert gdata["revision"] == 1
    assert gdata["confidence_level"] == "AI_RECONSTRUCTED"
    assert gdata["qa_report"]["overall_status"] == "PASSED"
    assert gdata["texture_provenance"]["geometry_source"] == "image_to_3d_provider"
    assert gdata["texture_provenance"]["geometry_reconstructed_from_photos"] is True
    assert gdata["texture_provenance"]["transmission_acknowledged"] is True
    assert gdata["texture_provenance"]["reconstruction_provider"] == "MockMultiView3D"
    assert gdata["texture_provenance"]["views_used_for_geometry"] == ["front", "back", "left_side", "right_side"]
    assert gdata["texture_provenance"]["views_used_for_texture"] == ["front", "back"]
    assert [s["viewpoint"] for s in gdata["texture_provenance"]["source_images_used"]] == ["front", "back", "left_side", "right_side"]
    assert len(gdata["texture_provenance"]["excluded_technical_only_images"]) == 1
    assert secret_endpoint not in json.dumps(gdata)
    assert secret_token not in json.dumps(gdata)

    rev1_saved = find_doc(ls_mod.COLL_REVISIONS, {"garment_id": gid, "revision": 1})
    assert rev1_saved is not None
    assert [s["viewpoint"] for s in rev1_saved["texture_provenance"]["source_images_used"]] == ["front", "back", "left_side", "right_side"]
    assert rev1_saved["texture_provenance"]["views_used_for_geometry"] == ["front", "back", "left_side", "right_side"]
    assert rev1_saved["texture_provenance"]["views_used_for_texture"] == ["front", "back"]

    app_res = client.post(
        f"/api/v1/merchant/garments/{gid}/approve",
        headers=hdr_a,
        json={"principal_id": "reviewer_a", "approval_notes": "Verified reconstructed rev1", "revision": 1},
    )
    assert app_res.status_code == 200, app_res.text
    pub_res = client.post(
        f"/api/v1/merchant/garments/{gid}/publish",
        headers=hdr_a,
        json={"publisher_id": "publisher_a", "revision": 1},
    )
    assert pub_res.status_code == 200, pub_res.text

    shopper_meta = client.get(f"/api/v1/merchant/garments/{sku}/shopper-asset?size=L")
    assert shopper_meta.status_code == 200, shopper_meta.text
    sdata = shopper_meta.json()
    assert sdata["revision"] == 1
    assert sdata["sha256"] == hashlib.sha256(glb_by_size["L"]).hexdigest()
    assert sdata["texture_provenance"]["geometry_reconstructed_from_photos"] is True
    assert sdata["texture_provenance"]["geometry_source"] == "image_to_3d_provider"
    assert [s["viewpoint"] for s in sdata["texture_provenance"]["views_submitted"]] == ["front", "back", "left_side", "right_side"]
    assert sdata["texture_provenance"]["views_used_for_geometry"] == ["front", "back", "left_side", "right_side"]
    assert sdata["texture_provenance"]["views_used_for_texture"] == ["front", "back"]
    assert sdata["texture_provenance"]["excluded_technical_count"] == 1
    assert "prototype-preview" not in sdata["asset_url"]

    shopper_bin = client.get(sdata["asset_url"])
    assert shopper_bin.status_code == 200
    assert shopper_bin.content == glb_by_size["L"]

    # Force live generation without confirm_external_transmission also fails closed.
    gen_no_consent = client.post(f"/api/v1/merchant/garments/{gid}/generate?force=true", headers=hdr_a)
    assert gen_no_consent.status_code == 400
    assert gen_no_consent.json()["error"]["code"] == "IMAGE_TO_3D_CONSENT_REQUIRED"

    # 5. Provider error / partial-view / duplicate / unknown / invalid GLB / checksum / timeout / false flag must fail visibly.
    for failure_mode, expected_status, expected_code in [
        ("bad_checksum", 422, "IMAGE_TO_3D_CHECKSUM_MISMATCH"),
        ("bad_glb", 422, "IMAGE_TO_3D_INVALID_GLB"),
        ("http_500", 502, "IMAGE_TO_3D_UPSTREAM_HTTP_ERROR"),
        ("timeout", 504, "IMAGE_TO_3D_TIMEOUT"),
        ("false_flag", 422, "IMAGE_TO_3D_SCHEMA_ERROR"),
        ("front_only_geom", 422, "IMAGE_TO_3D_SCHEMA_ERROR"),
        ("omitted_side_geom", 422, "IMAGE_TO_3D_INCOMPLETE_VIEWS"),
        ("dup_geom", 422, "IMAGE_TO_3D_SCHEMA_ERROR"),
        ("unknown_geom", 422, "IMAGE_TO_3D_SCHEMA_ERROR"),
    ]:
        mode_state["mode"] = failure_mode
        fail_res = client.post(
            f"/api/v1/merchant/garments/{gid}/generate?force=true&confirm_external_transmission=true",
            headers=hdr_a,
        )
        assert fail_res.status_code == expected_status, f"{failure_mode}: {fail_res.text}"
        assert fail_res.json()["error"]["code"] == expected_code
        assert secret_endpoint not in fail_res.text
        assert secret_token not in fail_res.text

    failed_jobs = [j for j in store[ls_mod.COLL_JOBS] if j["status"] == "FAILED"]
    assert len(failed_jobs) == 10

    # 6. Aggregate request / streamed response / aggregate GLB payload bounds fail cleanly without secret leakage.
    mode_state["mode"] = "ok"
    with monkeypatch.context() as mp:
        mp.setattr(pe_mod, "_MAX_RESPONSE_BODY_BYTES", 512)
        too_big_resp = client.post(
            f"/api/v1/merchant/garments/{gid}/generate?force=true&confirm_external_transmission=true",
            headers=hdr_a,
        )
        assert too_big_resp.status_code == 422
        assert too_big_resp.json()["error"]["code"] == "IMAGE_TO_3D_RESPONSE_TOO_LARGE"
        assert secret_endpoint not in too_big_resp.text

    with monkeypatch.context() as mp:
        mp.setattr(pe_mod, "_MAX_TOTAL_GLB_BYTES", 2048)
        too_big_glb = client.post(
            f"/api/v1/merchant/garments/{gid}/generate?force=true&confirm_external_transmission=true",
            headers=hdr_a,
        )
        assert too_big_glb.status_code == 422
        assert too_big_glb.json()["error"]["code"] == "IMAGE_TO_3D_PAYLOAD_TOO_LARGE"

    with monkeypatch.context() as mp:
        mp.setattr(pe_mod, "_MAX_TOTAL_REQUEST_IMAGE_BYTES", 100)
        too_big_req = client.post(
            f"/api/v1/merchant/garments/{gid}/pattern/ai-reconstruct",
            headers=hdr_a,
            json={"adapter": "SwiftTailorAdapter", "confirm_external_transmission": True},
        )
        assert too_big_req.status_code == 400
        assert too_big_req.json()["error"]["code"] == "IMAGE_TO_3D_INPUT_ERROR"

    # Unconfiguring credentials later must also fail closed on /generate without falling back to parametric tee.
    monkeypatch.delenv("WEARWISE_IMAGE_TO_3D_ENDPOINT", raising=False)
    monkeypatch.delenv("WEARWISE_IMAGE_TO_3D_API_KEY", raising=False)
    unconf_gen = client.post(f"/api/v1/merchant/garments/{gid}/generate?force=true", headers=hdr_a)
    assert unconf_gen.status_code == 501
    assert unconf_gen.json()["error"]["code"] == "IMAGE_TO_3D_UNAVAILABLE"

    # Configured provider must reject technical_reference-only uploads and unreadable/corrupt storefront views with 400.
    monkeypatch.setenv("WEARWISE_IMAGE_TO_3D_ENDPOINT", secret_endpoint)
    monkeypatch.setenv("WEARWISE_IMAGE_TO_3D_API_KEY", secret_token)
    tech_only_gid = "garment-i23d-techonly"
    upsert_doc(
        mg_mod.COLL_GARMENTS,
        {"id": tech_only_gid},
        {
            "id": tech_only_gid,
            "brand_id": BRAND_A,
            "sku": "TSH-WW-TECHONLY",
            "name": "Tech Only",
            "available_sizes": ["S", "M", "L"],
            "images_meta": [im for im in images_meta if im["role"] == "technical_reference"],
            "pattern": {"pattern_mode": "parametric"},
            "measurements": dict(pe_mod.STANDARD_BOXY_CREW_MEASUREMENTS),
            "fabric_properties": dict(mg_mod.FABRIC_PRESETS[0]),
            "is_deleted": False,
        },
    )
    calls_before = len(seen_requests)
    tech_res = client.post(
        f"/api/v1/merchant/garments/{tech_only_gid}/pattern/ai-reconstruct",
        headers=hdr_a,
        json={"adapter": "SwiftTailorAdapter", "confirm_external_transmission": True},
    )
    assert tech_res.status_code == 400
    assert tech_res.json()["error"]["code"] == "IMAGE_TO_3D_INPUT_ERROR"
    assert len(seen_requests) == calls_before

    corrupt_path = uploads_dir / "corrupt_left.png"
    corrupt_raw = b"CORRUPTED_NOT_AN_IMAGE_BYTES" * 8
    corrupt_path.write_bytes(corrupt_raw)
    corrupt_gid = "garment-i23d-corrupt-view"
    corrupt_meta = [
        (
            {
                **im,
                "local_path": str(corrupt_path),
                "sha256": hashlib.sha256(corrupt_raw).hexdigest(),
                "size_bytes": len(corrupt_raw),
            }
            if im["viewpoint"] == "left_side"
            else im
        )
        for im in images_meta
    ]
    upsert_doc(
        mg_mod.COLL_GARMENTS,
        {"id": corrupt_gid},
        {
            "id": corrupt_gid,
            "brand_id": BRAND_A,
            "sku": "TSH-WW-CORRUPT",
            "name": "Corrupt Left Side",
            "available_sizes": ["S", "M", "L"],
            "images_meta": corrupt_meta,
            "pattern": {"pattern_mode": "parametric"},
            "measurements": dict(pe_mod.STANDARD_BOXY_CREW_MEASUREMENTS),
            "fabric_properties": dict(mg_mod.FABRIC_PRESETS[0]),
            "is_deleted": False,
        },
    )
    corrupt_res = client.post(
        f"/api/v1/merchant/garments/{corrupt_gid}/pattern/ai-reconstruct",
        headers=hdr_a,
        json={"adapter": "SwiftTailorAdapter", "confirm_external_transmission": True},
    )
    assert corrupt_res.status_code == 400
    assert corrupt_res.json()["error"]["code"] == "IMAGE_TO_3D_INPUT_ERROR"
    assert "left_side" in corrupt_res.json()["error"]["message"]
    assert len(seen_requests) == calls_before


def test_shopper_blocks_coral_pink_fallback_on_unusable_photos_and_unsupported_categories(monkeypatch, tmp_path: Path):
    """
    Uploaded multi-angle photos whose texture cannot be isolated or non-tee categories must disable 3D
    instead of silently falling back to a Coral Pink swatch or fake crewneck tee GLB.
    """
    import hashlib
    import app.api.v1.merchant_garments as mg_mod
    import app.services.garment_platform.lifecycle_store as ls_mod
    import app.services.garment_platform.pattern_engine as pe_mod

    store, ensure_idx, find_doc, find_docs, upsert_doc, update_doc, get_comm_col = _make_inmemory_mongo_store()
    for target_mod in (mg_mod, ls_mod):
        monkeypatch.setattr(target_mod, "ensure_garment_indexes", ensure_idx)
        monkeypatch.setattr(target_mod.mongo, "find_document", find_doc)
        monkeypatch.setattr(target_mod.mongo, "find_documents", find_docs)
        monkeypatch.setattr(target_mod.mongo, "upsert_document", upsert_doc)
        monkeypatch.setattr(target_mod.mongo, "update_document", update_doc)
        monkeypatch.setattr(target_mod.mongo, "get_commerce_collection", get_comm_col)

    priv_root = tmp_path / "merchant_private"
    pub_root = tmp_path / "published_catalog"
    priv_root.mkdir()
    pub_root.mkdir()
    monkeypatch.setattr(ls_mod, "PRIVATE_STORAGE_ROOT", priv_root)
    monkeypatch.setattr(ls_mod, "PUBLISHED_CATALOG_ROOT", pub_root)
    monkeypatch.setattr(mg_mod, "PUBLISHED_CATALOG_ROOT", pub_root)

    # 1. Non-tee category (Jackets) cannot build parametric T-shirt GLBs in /generate
    hdr_a = {"X-Brand-Id": BRAND_A}
    jkt_gid = "garment-jacket-001"
    upsert_doc(
        mg_mod.COLL_GARMENTS,
        {"id": jkt_gid},
        {
            "id": jkt_gid,
            "brand_id": BRAND_A,
            "sku": "JKT-NO-TEE-001",
            "name": "Denim Workwear Jacket",
            "category": "Jackets",
            "color_variant": "Indigo",
            "available_sizes": ["M"],
            "try_on_mode": "IMAGE_AND_THREE_D",
            "status": "draft",
            "revision": 0,
            "images_meta": [],
            "pattern": {"pattern_mode": "parametric", "construction_type": "boxy_drop_shoulder"},
            "measurements": {"M": dict(pe_mod.STANDARD_BOXY_CREW_MEASUREMENTS["M"])},
            "fabric_properties": dict(mg_mod.FABRIC_PRESETS[0]),
            "is_deleted": False,
        },
    )
    gen_jkt = client.post(f"/api/v1/merchant/garments/{jkt_gid}/generate", headers=hdr_a)
    assert gen_jkt.status_code == 400
    assert "Jackets" in gen_jkt.json()["error"]["message"]

    # 2. Published garment whose uploaded photos fell back to color_variant_procedural_swatch disables /shopper-asset
    pub_sku = "TSH-UNUSABLE-PHOTO-01"
    pub_gid = "garment-unusable-photo-01"
    raw_glb = _build_single_shell_reconstructed_glb(tmp_path, "M")
    glb_sha = hashlib.sha256(raw_glb).hexdigest()
    glb_path = pub_root / pub_sku / "rev_1" / f"{pub_sku}_M_rev1.glb"
    glb_path.parent.mkdir(parents=True, exist_ok=True)
    glb_path.write_bytes(raw_glb)

    upsert_doc(
        mg_mod.COLL_GARMENTS,
        {"id": pub_gid},
        {
            "id": pub_gid,
            "brand_id": BRAND_A,
            "sku": pub_sku,
            "name": "Unmapped Photo Tee",
            "category": "T-Shirt",
            "color_variant": "Coral Pink / White Trim",
            "available_sizes": ["M"],
            "try_on_mode": "IMAGE_AND_THREE_D",
            "status": "published",
            "revision": 1,
            "active_revision": 1,
            "published_revision": 1,
            "images_meta": [{"id": "front-1", "viewpoint": "front", "role": "both"}],
            "is_deleted": False,
        },
    )
    upsert_doc(
        ls_mod.COLL_REVISIONS,
        {"garment_id": pub_gid, "revision": 1},
        {
            "garment_id": pub_gid,
            "sku": pub_sku,
            "revision": 1,
            "status": "PUBLISHED",
            "texture_provenance": {
                "atlas_mode": "color_variant_procedural_swatch",
                "geometry_reconstructed_from_photos": False,
                "has_storefront_photos_uploaded": True,
                "photo_texture_usable": False,
            },
            "size_variants": {"M": {"glb_file": f"{pub_sku}_M_rev1.glb", "sha256": glb_sha}},
            "asset_checksums": {"M": glb_sha},
            "qa_report": {"overall_status": "PASSED", "asset_sha256_map": {"M": glb_sha}},
        },
    )
    upsert_doc(
        mg_mod.COLL_ASSETS,
        {"asset_id": f"ast-{pub_gid}-r1-M"},
        {
            "asset_id": f"ast-{pub_gid}-r1-M",
            "garment_id": pub_gid,
            "revision": 1,
            "size": "M",
            "glb_file": f"{pub_sku}_M_rev1.glb",
            "sha256": glb_sha,
            "storage_path": str(glb_path),
        },
    )
    meta_blocked = client.get(f"/api/v1/merchant/garments/{pub_sku}/shopper-asset?size=M")
    assert meta_blocked.status_code == 403
    bin_blocked = client.get(f"/api/v1/merchant/garments/{pub_gid}/shopper-asset/M?revision=1")
    assert bin_blocked.status_code == 403
