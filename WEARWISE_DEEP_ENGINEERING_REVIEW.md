# WearWise — Deep Engineering Audit & Corrective Rework Review

- **Initial Audit Date:** November 28, 2026
- **Reconciliation & Seller Ingestion Update:** December 4, 2026 (`main` corrective rework & published-snapshot hardening)
- **Scope:** Corrective audit and repair of the live WearWise monorepo (`frontend/`, `backend/`, `WEARWISE-BODY-ENGINE/`) against product vision, mathematical validity, API reliability, role/privacy isolation, and staging Chromium WebGL behavior.
- **Non-Negotiable Constraints Followed:** Zero new test suites/files created, zero error swallowing or fake fallbacks, zero modifications to protected Rev3 S/M/L assets (`WEARWISE-BODY-ENGINE/artifacts/merchant_patterns/graded_m2rc/`), preserved prior sample `rev_1` outputs (`ASD-FGH-JKp`), and zero changes to production MongoDB databases.

---

## 1. Independent Reassessment Decision Table (17 Product Areas)

| # | Area | Pre-Audit Status | Post-Fix Status | Key Evidence & Root Causes |
|---|------|-----------------|----------------|----------------------------|
| 1 | Customer experience and navigation | **PARTIALLY CORRECT** | **CORRECT** | `TSH-WW-MEN-010` appeared under "Try On in 3D" despite lacking a Body Engine asset; removed fake 3D mode so navigation routes cleanly. |
| 2 | Shopper, seller and admin authentication | **CORRECT** | **CORRECT** | Cookie + CSRF (`ww_csrf_token`) + JWT Bearer flows verified across `/api/auth/login`, `/api/auth/me`, `13/13` backend tests, and portal separation tests. |
| 3 | Avatar creation and body-shape generation | **CORRECT** | **CORRECT** | NAVER Anny v0.6.2 generates grounded (`min_y = 0.0000`), exact-stature (`±0.00 cm`) 104-bone rigged GLBs across `masculine`, `feminine`, and `neutral` presentations. |
| 4 | Avatar measurement extraction | **CORRECT** | **CORRECT** | `AnthropometryEngine` extracts true mesh contours (`stature`, `chest_circumference`, `waist_planar_circumference`, `hip_circumference`, `shoulder_biacromial_breadth`) cleanly differentiating all 6 tested presets. |
| 5 | Avatar slider controls | **INCORRECT** | **CORRECT** | (1) `AvatarCreateWizard.tsx` exposed `[0, 1]` sliders while BICE `SEMANTIC_CONTROL_SAFE_RANGES` enforced `[0.1–0.2, 0.8–0.9]`, causing **HTTP 500** (`BICEValidationError` unhandled). Fixed with `DomainError` 422 handler + frontend bounded sliders. (2) `AnnyAdapter` `waist_abdomen` applied `torso-vshape-incr`, unintentionally adding `+2.01 cm` chest & `+1.81 cm` shoulders on Waist Taper; removed coupling (`<=0.20 cm`). Note: downward `belly_fullness` (`0.5 -> 0.1`) produces minimal waist delta (`-0.03 cm`) in Anny. |
| 6 | Garment asset generation and loading | **INCORRECT** | **CORRECT** | Port `8000` model-loading failures traced to 4 source bugs (detailed in Section 2); fixed and error details surfaced without swallowing. |
| 7 | Garment-to-avatar alignment | **INCORRECT** | **CORRECT** | `ExperimentalTryOnPage.tsx` used `spine01.z + 0.01` (`-0.008 m` Male, `-0.060 m` Petite) minus `collarBox.center.z`, placing shirts `5.6–8.3 cm` too far `-Z` into front chest/abdomen. Replaced with world-space avatar torso skin centerline vs garment chest-band centerline alignment. |
| 8 | Skeletal animation | **CORRECT** | **CORRECT** | `applyArticulatedPoseToRig` cleanly drives `spine01..04`, `clavicle`, `upperarm01`, `lowerarm01`, `lowerarm02`, and `wrist` across `P0/P1/P2/P3/P6/P9` without bone inversion. |
| 9 | Hand and arm movement | **CORRECT** | **CORRECT** | Verified live in Chromium (`Elbows Bent`, `Arms Out`, `Arms Overhead`): upper/lower arm axes and forearm/wrist rotations flex anatomically. |
| 10 | Cloth deformation | **INCORRECT** | **CORRECT** | Fixed 3 physics defects in `WeldedClothSolver.ts`: (1) torso flanks (`\|x\| > 0.18`) misclassified as `sleeveSide = ±1` and pulled diagonally upward; (2) stiff per-substep rest-frame memory (`0.20 * recoveryStiffness` = `~14%/substep`) pulled cloth inward into collisions; (3) floating `PANEL-POCKET-CHEST` lacked `0.5 mm` weld matches and slid down onto abdomen; added topstitch structural constraints to nearest `PANEL-FRONT-TORSO` vertices. |
| 11 | Collision detection and resolution | **INCORRECT** | **CORRECT** | `AnatomicalCollider.ts` spatial hash capped `entryTri`/`entryNext` at `65,536` entries while Anny upper-body meshes (`~20.3k` tris) emitted `~79,919` entries, dropping `+X` left-torso/hip triangles and causing a massive skin clipping hole. Added dynamic `ensureEntryCapacity()` growth, `TABLE_SIZE = 16384`, `minKeepY = 0.34 * maxY`, and moved `resolveCollisions` before final XPBD constraint equalization. |
| 12 | Cloth strain heatmap | **INCORRECT** | **CORRECT** | (1) Post-constraint collision left horizontal red/amber stripe bands across grid rows (fixed by solving constraints after collision push). (2) `WorkerClothClient.ts` kept `mat.map` attached during `'strain'` mode, multiplying diffuse pink texture over Blue/Green/Amber/Red vertex colors; detached/restored `origMap`. (3) Aligned UI `zoneLabel` thresholds (`1.2% / 2.2% / 4.8%`). |
| 13 | Fit classification and size recommendation | **INCORRECT** | **CORRECT** | `ExperimentalTryOnPage.tsx` checked non-existent keys (`chest_circumference_cm`/`shoulder_width_cm`) instead of API `half_chest_width_cm * 2` / `shoulder_breadth_cm`, silently falling back to hardcoded `96/104/112 cm` & `43/46/49 cm` defaults. Replaced with exact pattern measurement parsing and honest `'Recommendation unavailable'` when absent. |
| 14 | Product variant and garment sizing | **PARTIALLY CORRECT** | **CORRECT** | Static `TSH-WW-MEN-010` falsely declared `THREE_D_ONLY` using `TSH-WW-CREW-001_*.glb` variants while missing a Body Engine garment; corrected to `IMAGE_ONLY` and removed stale `TSH-WW-PYTEST-*` staging DB records. |
| 15 | VTON provider readiness | **CORRECT** | **CORRECT** | `get_platform_vton_status()` & `ImageTryOnPage.tsx` accurately detect unconfigured provider (`FASHN_API_KEY`/`VTON_API_URL` unset in staging) and render honest disabled guidance rather than faking synthesis; fixed hardcoded `8000` URLs in legacy `TryOn.jsx`. |
| 16 | Cart, orders and checkout | **CORRECT** | **CORRECT** | `cart.py` and `orders.py` resolve prices/SKUs/sizes authoritatively via `resolve_catalog_item()`, preventing client price tampering. |
| 17 | API communication and database reliability | **PARTIALLY CORRECT** | **CORRECT** | Fixed hardcoded port `8000` calls in `Wardrobe.jsx` (wrongly hitting 8000 for 8001 `/uploads`) & `TryOn.jsx`, expanded dev CORS/Vite proxy port parity (`3000-3002`, `4173-4175`, `5173-5174`), surfaced exact HTTP status/`detail` errors in viewers, and added `DomainError -> 422` handling. |

---

## 2. Port 8000 Model-Loading Investigation & Fixes

1. **`TSH-WW-MEN-010` Catalog / Body Engine Mismatch (`backend/app/routers/products.py`):**
   Static catalog product `TSH-WW-MEN-010` ("Men's Everyday Crew Tee") advertised `try_on_mode="THREE_D_ONLY"` (`size_variants` aliased to `/garments/TSH-WW-CREW-001_*.glb`), yet had no entry in `digital_garments`. Navigating to `/try-on?sku=TSH-WW-MEN-010` hit `GET /api/v1/merchant/garments/TSH-WW-MEN-010/shopper-asset?size=M` -> **404 NOT_FOUND**. Corrected `TSH-WW-MEN-010` to `try_on_mode="IMAGE_ONLY"` and removed the aliased `size_variants`.
2. **Stale Test Publications in Staging MongoDB:**
   Removed 1 stale `catalog_publications` document (`TSH-WW-PYTEST-78FC99`) and 7 stale `digital_garments` documents (`TSH-WW-PYTEST-*`, `P13-OWN-*`) from `wearwise_commerce_staging` / `wearwise_body_engine_staging` whose local GLB artifacts did not exist (**404 Published asset binary missing**).
3. **Hardcoded Port `8000` & CORS/Proxy Gaps:**
   - `frontend/src/pages/Wardrobe.jsx`: Used `VITE_API_URL || "http://localhost:8000"` (`8000` from `.env`) for `/uploads/...`, routing wardrobe images to Body Engine (`8000`) instead of Commerce API (`getStoreApiBase()`).
   - `frontend/src/pages/TryOn.jsx`: Replaced 7 hardcoded `http://127.0.0.1:8000` VTON image/zoom URLs with `getBodyApiBase()`.
   - `frontend/src/api/client.ts` & `WEARWISE-BODY-ENGINE/app/config.py`: Aligned local Vite port proxy matching and `_default_dev_origins` across `3000–3002`, `4173–4175`, `5173–5174`.
4. **Honest Error Surfacing:**
   - `frontend/src/components/avatar/ConsumerAvatarViewport.tsx`: Replaced boolean `loadFailed` + generic text with `loadError` containing HTTP status + JSON `detail` / GLB parse message.
   - `frontend/src/experimental_phase10/ExperimentalTryOnPage.tsx`: Propagated HTTP status & API error details in `loadGltfFromUrl` and `resolveAndLoad`.

---

## 3. Avatar Engine Empirical Audit & Repair

Tested directly against `AnnyAdapter` + `AnthropometryEngine` + BICE (`SEMANTIC_CONTROL_SAFE_RANGES`):

- **6 Starting Presets (exact `stature = glb_h`, `glb_min_y = 0.0000 m`):**
  - Masculine `183 cm` Rectangle: chest `92.3 cm`, waist `79.2 cm`, hip `94.6 cm`, shoulder `41.2 cm`
  - Masculine `180 cm` Inverted Triangle: chest `102.0 cm`, waist `70.6 cm`, hip `90.1 cm`, shoulder `43.6 cm`
  - Masculine `175 cm` Oval: chest `96.3 cm`, waist `87.2 cm`, hip `100.6 cm`, shoulder `39.7 cm`
  - Feminine `165 cm` Hourglass: chest `87.9 cm`, waist `63.6 cm`, hip `107.7 cm`, shoulder `38.7 cm`
  - Feminine `162 cm` Pear: chest `77.4 cm`, waist `67.9 cm`, hip `115.4 cm`, shoulder `37.2 cm`
  - Feminine `170 cm` Apple: chest `92.6 cm`, waist `80.3 cm`, hip `100.6 cm`, shoulder `39.9 cm`
- **Slider Isolation (`178 cm` Masculine Neutral `0.50` sweep to BICE safe bounds):**
  - **Height Invariance:** `dH = +0.00 cm` across every slider.
  - **`waist_definition` Coupling Fix:** Before fix, `0.50 -> 0.85` changed waist `-9.29 cm` **and** chest `+2.01 cm` / shoulders `+1.81 cm` due to `torso-vshape-incr` in `WEARWISE-BODY-ENGINE/app/avatar_engine/adapters/anny_adapter.py`. After removing `torso-vshape-incr`: `0.50 -> 0.85` yields `dWaist = -8.46 cm`, `dChest = -0.20 cm`, `dShoulder = -0.02 cm`; `0.50 -> 0.15` yields `dWaist = +8.73 cm`, `dChest = +0.20 cm`, `dShoulder = +0.00 cm`.
  - **Slider Bounds Crash Fix (HTTP 500 -> Bounded `[min, max]` + 422 Handler):** Registered `domain_error_handler` (`DomainError` -> HTTP 422) in `WEARWISE-BODY-ENGINE/app/api/app.py` + `errors.py`, and constrained sliders in `frontend/src/pages/avatar/AvatarCreateWizard.tsx` to exact `SAFE_CONTROL_BOUNDS`.
  - **Viewport Framing (`frontend/src/components/avatar/ConsumerAvatarViewport.tsx`):** Updated camera distance/target dynamically from avatar bounding box (`targetY = size.y * 0.50`, `camDist = Math.max(2.65, size.y * 1.72)`) eliminating cropped feet.

---

## 4. 3D Fitting Room, Alignment, Physics & Fit Intelligence Repairs

1. **Spatial Hash Overflow (`frontend/src/experimental_phase10/AnatomicalCollider.ts`):** Replaced static `65536` `entryTri`/`entryNext` arrays (which silently dropped `~14,383` entries on `+X` chest/torso/hip triangles) with dynamic `ensureEntryCapacity()` growth starting at `131072`, bumped `TABLE_SIZE = 16384`, and lowered `minKeepY` to `0.34 * maxY`.
2. **Garment-to-Avatar Centerline Alignment (`frontend/src/experimental_phase10/ExperimentalTryOnPage.tsx`):** Replaced `spine01.z + 0.01` with world-space upper-torso avatar skin bounding box midpoint (`bandMinY = spine03.y`, `bandMaxY = neck01.y - 0.04`, `|x| <= 0.42 * shoulderSpan`) matched against the garment's chest-band `(PANEL-FRONT-TORSO` + `PANEL-BACK-TORSO)` Z/X midpoint.
3. **Cloth Sleeve Tagging, Solver Pass Ordering & Topstitch Pocket (`frontend/src/experimental_phase10/WeldedClothSolver.ts`):**
   - Restricted `sleeveSide = ±1` strictly to `SLEEVE-L/R`, upper shoulder-cap (`y >= shoulderCapY` capped at `0.45` blend), or single-mesh armhole height (`y >= underarmY`); `HEM`, `POCKET`, and torso waist flanks remain `side = 0`.
   - Reduced per-substep free-torso rest-frame pull from `recoveryStiffness * 0.20` (`~14%/substep`) to `0.018` so cloth yields cleanly to skin collision rather than pulling inward.
   - Ordered `resolveCollisions(...)` **before** final `solveConstraintsPass()` passes inside each substep so edge strains equalize smoothly without horizontal red stripe artifacts.
   - Added structural topstitch attachment constraints binding `PANEL-POCKET-*` vertices to their 2 nearest `PANEL-FRONT-TORSO` vertices (`< 6 cm`) so pockets stay stitched to the chest instead of sliding down under gravity.
4. **Fit Recommendation & Heatmap Fidelity (`ExperimentalTryOnPage.tsx`, `WorkerClothClient.ts`):**
   - Detached/restored diffuse `origMap` in `WorkerClothClient.setVisualizationMode('strain')` so vertex tension colors reflect true Blue / Green / Amber / Red scale without pink texture multiplication.
   - Updated `fitGuidance` to read backend `half_chest_width_cm * 2` and `shoulder_breadth_cm`, removed hardcoded `DEFAULT_SIZE_CHEST` / `DEFAULT_SIZE_SHOULDER` defaults, and updated `SimplifiedUX.test.tsx`'s mock to include `all_size_measurements` matching the real backend schema.

---

## 5. Verification Results (Post-Final Edit)

| Check | Outcome | Details |
|------|---------|---------|
| **Backend Pytest** (`backend/tests`) | **PASS (13/13)** | Auth, catalog publications, cart/order integrity, VTON readiness (`13.15s`). |
| **Body Engine Pytest** (`WEARWISE-BODY-ENGINE/tests`) | **PASS (421/421)** | BICE, Anny anthropometry, Fit rulebook, merchant garment lifecycle, VTON provider readiness (`174.37s`). |
| **Frontend Vitest + TypeScript + Build** | **PASS (30/30, 9 files)** | `npx tsc --noEmit` 0 errors, `vitest run` 30 passed, `vite build` clean (`627ms`). |
| **Protected Rev3 S/M/L Checksums** | **PASS (57/57)** | `checksums_sha256.json` verified with `0 missing, 0 mismatches`. |
| **Live Playwright Chromium Audit** | **PASS (0 errors)** | Verified login, `/avatar/dashboard` reload persistence & full-body framing, `/avatar/create` max slider `0.9` -> HTTP `200`, `/try-on` Athletic Male (`M Regular fit` `100` vs `108 cm`), Saved Hourglass (`S` recommended `90` vs `100 cm`), Petite Feminine (`161 cm`, `S` recommended), poses `P0/P1/P2/P3/P6/P9` + `Reset Pose` + side orbit + `Fit Tension Heatmap`, `TSH-WW-CREW-001`, `TSH-WW-MEN-010` honest 3D-disabled banner, and `/image-try-on` honest provider-disabled state. Zero console errors or unexpected 4xx/5xx responses. |

---

## 6. Remaining Known Architectural Limitations

1. **Downward Abdomen Compression in Anny:** `belly_fullness` values `< 0.50` rely on Anny's `stomach-tone-incr` morph because `stomach-navel-out` clamps negative inward displacement, resulting in minimal planar waist circumference change (`-0.03 cm` from `0.5 -> 0.1`).
2. **Rigid CAD Pattern Block vs Extreme Body Diversity:** Size S/M/L 3D garment GLBs are pre-authored from graded boxy drop-shoulder specifications (`back_length` 64/67/70 cm, chest 100/108/116 cm) rather than dynamically re-tailored per shopper height; very petite (`< 162 cm`) frames accurately see an oversized drape on Size M.
3. **Micro-Layer Pocket Z-Fighting:** Because `PANEL-POCKET-CHEST` sits `~1 mm` in front of `PANEL-FRONT-TORSO` without cloth-to-cloth self-collision, a few interior pocket triangles can exhibit subtle depth overlap with front torso triangles under bending.
4. **External VTON Image Provider Unconfigured in Staging:** Live AI photo try-on generation remains disabled (`503 provider_unavailable`) until `FASHN_API_KEY` or `VTON_API_URL` is provided.
5. **Windows Native-Module / PyTorch Host Caveat:** Prior Phase 13 verification recorded Windows Application Control blocking unsigned `torch_python.dll` (`[WinError 4551]`), and during the December 3 check direct `.venv-anny\Scripts\pytest.exe` execution remained blocked by Windows Application Control while `.venv-anny\Scripts\python.exe -m pytest -q` passed `421` Body Engine staging tests. Lazy PyTorch loading keeps `:8000` operational, and containerized Linux deployment remains the clean path for unrestricted server execution.

---

## 7. December 3, 2026 Seller Ingestion, Preview & Cloth Motion Rework

### 7.1 Directly Verified Repository Findings & Changes

1. **Pristine Seed Boundary & Custom SKU Preview Resolution ([MerchantGarmentStudio.jsx](frontend/src/pages/MerchantGarmentStudio.jsx), [AvatarViewer.tsx](frontend/src/components/avatar/AvatarViewer.tsx)):**
   - Removed unqualified prototype-candidate fallbacks for custom SKUs and stale revisions, and restricted `TSH-WW-CREW-001` `rev3` candidate fallback (`allowPrototypeCandidate`) strictly to untouched, unmodified seed records (`ww-seed-tsh-ww-crew-001`, checking persisted seed state + live wrapped setter state `seedInputsDirty` across identity, image uploads/deletes, pattern, measurements, and fabric edits).
   - Updated [AvatarViewer.tsx](frontend/src/components/avatar/AvatarViewer.tsx) to call `loader.setWithCredentials?.(true)` so private authenticated `/api/v1/merchant/garments/{id}/revisions/{rev}/assets/{size}` routes load cleanly.
2. **Honest Image-to-3D Boundary & Disjoint 7-Panel Multi-View UV Projection ([pattern_engine.py](WEARWISE-BODY-ENGINE/app/services/garment_platform/pattern_engine.py), [pattern_garment_builder.py](WEARWISE-BODY-ENGINE/app/services/garment_platform/pattern_garment_builder.py), [lifecycle_store.py](WEARWISE-BODY-ENGINE/app/services/garment_platform/lifecycle_store.py)):**
   - Replaced the provisional M-baseline stub in `AIReconstructionAdapter` / `POST /api/v1/merchant/garments/{id}/pattern/ai-reconstruct` with a fail-closed HTTP `501` (`IMAGE_TO_3D_UNAVAILABLE`) using a constant secret-free error that never echoes `WEARWISE_IMAGE_TO_3D_ENDPOINT`. Method C in [MerchantGarmentStudio.jsx](frontend/src/pages/MerchantGarmentStudio.jsx) displays an explicit capability disclosure (`method-c-unconfigured-notice`).
   - Replaced the former shared overlapping torso/sleeve UVs in `PatternGarmentBuilder.build_garment()` with `DISJOINT_UV_LAYOUT` (`uv_layout_mode="disjoint_7_panel_v2"`, `uv_layout_shared_torso_sleeves=False`, non-overlapping `[0, 1]` UV islands across `PANEL-FRONT-TORSO`, `PANEL-BACK-TORSO`, `PANEL-SLEEVE-L` body/cuff, `PANEL-SLEEVE-R` body/cuff, `PANEL-POCKET-CHEST`, `PANEL-COLLAR-RIB`, and `PANEL-HEM-BAND`). Unmodified `TSH-WW-CREW-001` loads `garment_texture_diffuse.png` repacked in memory to `disjoint_7_panel_v2` without modifying the baseline disk asset.
   - Added `_extract_clean_torso_projection()` fail-closed studio segmentation (`min(W, H) >= 128`, top-corner backdrop `std <= 18.0`, border flood-fill foreground `0.12–0.92`, contrast `>= 18.0`, mid-torso width stability, and torso crop purity `>= 0.94`). Cleanly isolated storefront `front` and `back` photos project independently onto `PANEL-FRONT-TORSO` and `PANEL-BACK-TORSO` (`direct_photo_projection`, `atlas_mode="disjoint_multiview_front_back_projection"`); failed isolation or absent views fail closed to disclosed knit swatches (`swatch_fallback` / `color_variant_swatch`). Sleeves, chest pocket, collar, cuffs, and hem remain swatch fallbacks (sampling clean storefront trim colors as `trim_color_swatch_fallback` only when clean, never projecting macro trim shots around cylindrical UVs); `left_side`/`right_side` views are never guessed as sleeves and are logged in `unused_storefront_views` (`mesh_has_no_unambiguous_side_panel_never_guessed_as_sleeve`). Geometry remains strictly parametric from pattern + measurements (`geometry_reconstructed_from_photos=False`), and [lifecycle_store.py](WEARWISE-BODY-ENGINE/app/services/garment_platform/lifecycle_store.py) + [MerchantGarmentStudio.jsx](frontend/src/pages/MerchantGarmentStudio.jsx) expose full `panel_provenance`.
   - Preserved existing prior-revision sample artifacts (`ASD-FGH-JKp` `rev_1` `S/M/L` GLBs and manifests) and protected `graded_m2rc/` assets untouched on disk.
3. **Role/Privacy Filtering & Construction Guards ([pattern_garment_builder.py](WEARWISE-BODY-ENGINE/app/services/garment_platform/pattern_garment_builder.py), [merchant_garments.py](WEARWISE-BODY-ENGINE/app/api/v1/merchant_garments.py), [asset_manager.py](WEARWISE-BODY-ENGINE/app/services/garment_platform/asset_manager.py)):**
   - Filtered `synthesize_garment_texture_atlas()` exclusively via `_is_storefront_safe_image` (`role`/`roles` containing `storefront_gallery` or `both`); `technical_reference`-only uploads never contribute pixels or RGBs to generated/published GLBs and are audited under `excluded_technical_only_images`. When no storefront-safe photo exists, synthesis falls back cleanly to `color_variant` procedural knit.
   - Added upload pixel-dimension validation (`>= 16x16`) and hardened `viewpoint == "construction"` to reject `role="both"`, `role="storefront_gallery"`, `roles="both"`, and `roles="storefront_gallery,technical_reference"` (`400`), allowing `technical_reference` only (`200`).
4. **Seller Studio Rigged Articulation & Relative Deformation Honesty ([ClothSimulator.ts](frontend/src/components/avatar/ClothSimulator.ts), [AvatarViewer.tsx](frontend/src/components/avatar/AvatarViewer.tsx), [MerchantGarmentStudio.jsx](frontend/src/pages/MerchantGarmentStudio.jsx)):**
   - Switched Seller Studio step-6 avatar asset from unrigged `anny_baseline_male.glb` to rigged `anny_skinned_male.glb` (`104` bones), replaced [ClothSimulator.ts](frontend/src/components/avatar/ClothSimulator.ts)'s single-mesh local-Z hack with a facade over `WeldedClothSolver`, aligned and welded all 7 garment panels, drove coupled shoulder/clavicle/elbow articulation in `AvatarViewer`'s animation loop, and labeled strain/deformation metrics strictly as simulated relative mesh edge deformation (not physical textile stress).

### 7.2 Directly Verified Suite & Contract Outcomes vs. Antigravity-Reported Staging Checks

- **Directly Verified Existing Automated Suites & Repository Contracts (After Final Code Edits):**
  - `WEARWISE-BODY-ENGINE` pytest (`.\.venv-anny\Scripts\python.exe -m pytest -q`): **`421 passed`** against `wearwise_body_engine_staging` (note: direct `.venv-anny\Scripts\pytest.exe` remained blocked by Windows Application Control).
  - `backend` pytest (`..\WEARWISE-BODY-ENGINE\.venv-anny\Scripts\python.exe -m pytest -q`): **`13 passed`**.
  - `frontend` (`npx tsc --noEmit`, `npm test -- --run`, `vite build`): **`0` TypeScript errors, `9` files / `30` Vitest tests passed, build clean**.
  - Protected `graded_m2rc/checksums_sha256.json`: **`57/57` verified intact**; `garment_texture_diffuse.png` untouched.
  - `construction` role validation matrix against FastAPI `TestClient` (`wearwise_body_engine_staging`): all 4 non-private role combinations rejected with HTTP `400`; `technical_reference` accepted (`200`). Configured `WEARWISE_IMAGE_TO_3D_ENDPOINT` verified absent from `RuntimeError` output.
  - **Offline Real-Photo Olive Tee & Failure-Gate Checks (`disjoint_7_panel_v2`):** Synthesized `2048x2048` disjoint atlases and a QA-`PASSED` M-size GLB directly from workspace olive tee uploads (`0` pairwise UV overlap across all 7 panels, distinct front placket/buttons/emblem vs plain olive back, identical atlas `SHA-256` with and without synthetic cyan `technical_reference` inputs, `front`-only failing over cleanly on back panel, and fail-closed `color_variant_swatch` fallback on `<128px`, `<18` contrast white-on-white, and cluttered-backdrop inputs). *Note: Real olive tee outputs were inspected offline as 2D atlases and a GLB mesh check, not in live Chromium WebGL orbit.*
- **Isolated Chromium WebGL Staging Visual Checks (Temporary Staging Servers, Cleaned Up Afterward):**
  - Earlier staging E2E covered `TSH-WW-CREW-001` pristine-seed vs post-upload prototype hiding, `PRIV-NAVY-*` exclusion, `501`/`400` guards, `0°/45°/90°` seller arm elevation, and `/try-on` render (`0` `pageerror`s).
  - Subsequent isolated Chromium WebGL audit (`127.0.0.1:4175` proxied to ephemeral staging servers, `--remote-debugging-port=19222`, temporary profile) verified `disjoint_7_panel_v2` on temporary `TMP-VISUAL-VERIFY-99` (`Navy Blue`) using **temporary synthetic high-contrast studio PNGs** (front coral/white chest bar vs `180°`-orbited back cyan-teal bar + green diamond, navy swatch sleeves/pocket/collar/hem with zero magenta `left_side` or acid-green `technical_reference` `collar` bleed, accurate Step 6 per-panel provenance card + `unused_storefront_views`, and intact `TSH-WW-CREW-001` Coral Pink prototype fallback).
  - **Seller-to-Shopper Pink-Fallback & Published-Snapshot Fix (`2026-12-04`, `*_e2e_tmp` DBs, Cleaned Up Afterward):** Fixed [MerchantGarmentStudio.jsx](frontend/src/pages/MerchantGarmentStudio.jsx) (`DONE` button dropping `?sku=`), [ExperimentalTryOnPage.tsx](frontend/src/experimental_phase10/ExperimentalTryOnPage.tsx) (hardcoded `'TSH-WW-PHASE11-ACCEPTANCE-001'` default, no published garment selector, no prototype-mismatch guard), [merchant_garments.py](WEARWISE-BODY-ENGINE/app/api/v1/merchant_garments.py) (case-sensitive `size`, unconditional `TSH-WW-CREW-001` `rev3` pink fallback, plus shared `_resolve_shopper_publication_context` and `_resolve_published_binary_snapshot` enforcing `published_revision` snapshot resolution, SHA-256 verification, `rev_doc.status == "PUBLISHED"` consistency when `published_revision` is set, and never falling back to top-level draft `garment.size_variants`), and [lifecycle_store.py](WEARWISE-BODY-ENGINE/app/services/garment_platform/lifecycle_store.py) (`_publish_revision_locked` syncing active published fields onto `digital_garments`). Re-verified `WEARWISE-BODY-ENGINE` (`422 passed` including DB-isolated `test_shopper_published_revision_authoritative_resolution` after snapshot hardening, plus focused `1 passed` re-run after adding the `rev_doc.status == "PUBLISHED"` status guard), `backend` (`13 passed`), `frontend` (`tsc --noEmit`, `30` Vitest passed, `vite build`), and live isolated Chromium flow uploading real workspace olive tee photos (`E2E-OLIVE-HENLEY`), publishing, clicking into `/try-on`, rendering the olive front placket/buttons/emblem in Shopper `/try-on`, switching via `tryon-garment-select`, and failing closed (`0` WebGL canvas + clear error/recovery actions) on missing SKUs. *Live `180°` back-orbit WebGL proof remains synthetic-input, while real olive back panel projection was verified in offline 2D atlas/GLB checks and live Shopper `/try-on` verified the real olive front/oblique view.*

### 7.3 Internal Engineering Note — Staging `digital_garments` Incident & Approved Recovery (`2026-12-03`)

During cleanup of the temporary `TMP-VISUAL-VERIFY-99` visual-validation record against `wearwise_body_engine_staging`, a delete filter looked up `garment_id` instead of `id` (`None`), unintentionally removing `8` pre-existing staging/test entries in `wearwise_body_engine_staging.digital_garments` alongside `TMP-VISUAL-VERIFY-99`. **Production databases remained untouched**, and `TMP-VISUAL-VERIFY-99` + its disk artifacts were removed separately.

With explicit user approval, a narrowly scoped, staging-only recovery was executed into `wearwise_body_engine_staging.digital_garments` using idempotent `$setOnInsert` upserts keyed on `id`:
- **Counts & Non-Interference:** `inserted: 8`, `skipped: 0`, `failed: 0` (total documents now `9`); existing post-cleanup draft `P13-OWN-895EC8` remained byte-for-byte untouched; `TMP-VISUAL-VERIFY-99` remained absent (`0` records); all other staging collections remained unchanged; production was not accessed or modified per direct staging reports.
- **Six Exact Oplog Restores (`local.oplog.rs` `op='i'`, verified byte-for-byte via canonical BSON comparison):** `TSH-WW-CREW-001` (`ww-seed-tsh-ww-crew-001`, published `rev=1`) and the five pre-existing disposable test drafts (`P13-OWN-230005`, `P13-OWN-3A7E6A`, `P13-OWN-B41417`, `P13-OWN-7C90E3`, `P13-OWN-8947DC`, `draft` `rev=0`).
- **Two Reconstructed Acceptance Records (Not Byte-for-Byte Originals):** `TSH-WW-ACCEPTANCE-001` (`0b2cd641-32a9-41f7-94cc-ccbd5e841e6f`, `revision=2`, rolled back `active_revision=1` / `v1.0`, `try_on_mode='IMAGE_ONLY'`) and `TSH-WW-PHASE11-ACCEPTANCE-001` (`16859722-3ab0-4a82-913c-330785e4fbd4`, `published` `rev=1` / `v1.0`) pre-dated `oplog.rs` retention and were reconstructed from surviving `garment_revisions`, `garment_package_manifests`, `garment_publications`, `garment_audit_events`, and `wearwise_commerce_staging.catalog_publications` records. Uncertain/unlogged fields were omitted rather than invented (including `updated_at`, `step_completed`, `downstream_stale`, `seller_name`, `gender`, `inventory_count`, `available`, `color_variants`, `images`, `try_on_capabilities`, plus `try_on_mode` on `TSH-WW-PHASE11-ACCEPTANCE-001`, and original `_id` values).

---

## 8. Provider-Neutral Garment Photo-to-3D Contract (`wearwise.image_to_3d.v1`)

To allow plugging in an external or self-hosted multi-view garment reconstruction service without fabricating 3D geometry locally (local `torch`/`diffusers` weights and commercial provider credentials remain absent on the 4 GB VRAM workstation):
- **Environment Gate (Fail-Closed `501`):** `WEARWISE_IMAGE_TO_3D_ENDPOINT` + bearer secret `WEARWISE_IMAGE_TO_3D_API_KEY` (plus `WEARWISE_IMAGE_TO_3D_TIMEOUT_SEC`, clamped `5–300s`, default `60s`) must both be configured; otherwise `GET /api/v1/merchant/garments/capabilities/image-to-3d` reports `configured: false` and `POST /{garment_id}/pattern/ai-reconstruct` / `ai_reconstructed` generation return HTTP `501` (`IMAGE_TO_3D_UNAVAILABLE`) with zero URL/token leakage.
- **Request Schema (`ImageTo3DRequestContract`):** Sends `schema_version="wearwise.image_to_3d.v1"`, `request_id`, `adapter`, `garment_id`, `sku`, `category`, `available_sizes`, `views` (strictly storefront-safe `front`, `back`, `left_side`, `right_side` whose `role`/`roles` contain `storefront_gallery` or `both`; private `technical_reference`-only views are excluded cleanly before serialization), `measurements_by_size`, `fabric_properties`, and `options`.
- **Response Schema & Validation (`ImageTo3DResponseContract`):** Requires `schema_version="wearwise.image_to_3d.v1"`, non-empty `provider_name` / `model_version`, explicit `reconstructed_from_photos: true`, `views_used_for_geometry` and `views_used_for_texture` strictly subsetting the submitted storefront views, optional `pattern_metadata`, and `size_variants` covering every requested size (`glb_base64`, `byte_length`, lowercase 64-hex `sha256`). Decoded bytes are checked against GLB `glTF` v2 header/length/size bounds (`1 KB – 50 MB`), SHA-256 checksum parity, and `pygltflib`/`trimesh` scene parseability before entering revision-scoped storage (`PRIVATE_STORAGE_ROOT/<brand>/<sku>/rev_<n>/`) -> `GarmentQAEngine` -> `approve` -> `publish`.

---

## 9. Ordered Next Product-Critical Work

1. **Multi-Category Authored 3D Patterns, Side/Sleeve Mapping & Robust Appearance Validation:** Build true pattern-authored 3D templates for non-tee apparel categories (polos/button shirts, outerwear, dresses, skirts, trousers with lower-body collider integration), extend UV/image appearance mapping cleanly to sleeve/side/trim panels where mesh correspondence is unambiguous, harden appearance isolation beyond uniform studio backdrops (including live browser orbit validation against real merchant photos), and close real DXF/SVG 2D-to-3D synthesis (`Method A`) or validated external reconstruction (`501`).
2. **Physical Cloth Calibration & Validated Arm Articulation (Separate Track):** Calibrate XPBD cloth parameters and `0°–90°` shoulder/sleeve deformation against physical textile bench data (resolving initial settle transient spikes and pocket Z-fighting) while continuing to treat screen heatmaps as relative mesh deformation until physical textile validation completes.
3. **One-Primary-Avatar Backend Invariant & Calibration Parity:** Enforce one primary avatar per `user_id` inside `ProfileService.create_profile` (`WEARWISE-BODY-ENGINE/app/services/profile_service.py`) to match the frontend single-avatar UX, and align `/try-on` size advice dynamically with `HonestFitEngine` intervals when human volunteer data replaces `PROVISIONAL_EASE_INTERVALS`.
4. **Portal Privacy, Readiness Gates & Containerized Runtime:** Keep customer routes strictly isolated from engineering telemetry and restricted `/admin/diagnostics`, gate external VTON (`FASHN_API_KEY` / `VTON_API_URL`) and any future image-to-3D provider (`501`) behind explicit readiness checks, and package Body Engine in Linux containers to eliminate Windows DLL signing blocks.
