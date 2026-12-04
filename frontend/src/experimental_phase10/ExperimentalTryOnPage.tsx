import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import Header from '../pages/Header';
import { addToCart } from '../api/cart';
import { apiClient, devAuthHeaderProvider, getBodyApiBase } from '../api/client';
import { fetchProductBySku, fetchProducts } from '../api/products';
import { ARTICULATED_POSES } from './ArticulatedPoseLibrary';
import { StrainRegionSummary } from './WeldedClothSolver';
import { ClothVisualizationMode, WorkerClothClient } from './WorkerClothClient';

const BODY_ENGINE_BASE = getBodyApiBase();

interface AvatarOption {
  id: string;
  label: string;
  glbUrl: string;
  statureCm: number;
  chestCm: number;
  waistCm: number;
  shoulderCm: number;
  requiresCredentials?: boolean;
}

const PRESET_AVATAR_PROFILES: AvatarOption[] = [
  {
    id: 'PROFILE_B_ATHLETIC_MALE',
    label: 'Athletic Build (178.5 cm · Chest 100 cm)',
    glbUrl: '/experimental_phase11/PROFILE_B_ATHLETIC_MALE.glb',
    statureCm: 178.5,
    chestCm: 100.16,
    waistCm: 81.66,
    shoulderCm: 42.75,
  },
  {
    id: 'PROFILE_A_SLIM_MALE',
    label: 'Slim Build (172.0 cm · Chest 91.5 cm)',
    glbUrl: '/experimental_phase11/PROFILE_A_SLIM_MALE.glb',
    statureCm: 172.0,
    chestCm: 91.49,
    waistCm: 74.84,
    shoulderCm: 40.02,
  },
  {
    id: 'PROFILE_C_BROAD_MALE',
    label: 'Broad Build (184.0 cm · Chest 110 cm)',
    glbUrl: '/experimental_phase11/PROFILE_C_BROAD_MALE.glb',
    statureCm: 184.0,
    chestCm: 109.96,
    waistCm: 90.59,
    shoulderCm: 45.59,
  },
  {
    id: 'PROFILE_D_PETITE_FEMININE',
    label: 'Petite Build (161.0 cm · Chest 86 cm)',
    glbUrl: '/experimental_phase11/PROFILE_D_PETITE_FEMININE.glb',
    statureCm: 161.0,
    chestCm: 86.2,
    waistCm: 67.86,
    shoulderCm: 37.3,
  },
  {
    id: 'PROFILE_E_TALL_NEUTRAL',
    label: 'Tall Neutral Build (180.0 cm · Chest 97 cm)',
    glbUrl: '/experimental_phase11/PROFILE_E_TALL_NEUTRAL.glb',
    statureCm: 180.0,
    chestCm: 97.06,
    waistCm: 79.4,
    shoulderCm: 41.57,
  },
];

interface TextureProvenanceSummary {
  atlas_mode?: string;
  uv_layout_mode?: string;
  geometry_source?: string;
  geometry_reconstructed_from_photos?: boolean;
  panel_provenance?: Record<
    string,
    { mapping_mode?: string; source_viewpoint?: string | null; fallback_reason?: string | null }
  >;
  unused_storefront_views?: { viewpoint?: string; reason?: string }[];
  excluded_technical_count?: number;
  color_variant_used?: string | null;
  texture_disclaimer?: string;
}

interface ResolvedGarmentAsset {
  garment_id: string;
  sku: string;
  name: string;
  color_variant?: string;
  status: string;
  revision: number;
  size: string;
  available_sizes: string[];
  asset_url: string;
  fabric_profile?: {
    id?: string;
    name?: string;
    gsm?: number;
  };
  measurements?: Record<string, any>;
  all_size_measurements?: Record<string, Record<string, any>>;
  texture_provenance?: TextureProvenanceSummary | null;
  geometry_reconstructed_from_photos?: boolean;
}

const CONSUMER_POSES = [
  { id: 'P0', label: 'Standing Natural' },
  { id: 'P1', label: 'Arms Raised Slightly' },
  { id: 'P2', label: 'Arms Out' },
  { id: 'P3', label: 'Arms Overhead' },
  { id: 'P6', label: 'Elbows Bent' },
  { id: 'P9', label: 'Leaning Forward' },
];

function mapFabricToSolverId(backendFabricId?: string): string {
  if (!backendFabricId) return 'waffle_knit_240';
  if (backendFabricId.includes('poplin')) return 'rigid_poplin_140';
  return 'waffle_knit_240';
}

type FitLabel = 'Too tight' | 'Snug fit' | 'Regular fit' | 'Relaxed fit' | 'Too loose' | 'Recommendation unavailable';

function classifyFit(chestEase: number, shoulderEase: number | null): FitLabel {
  if (chestEase < 0 || (shoulderEase !== null && shoulderEase < -1.5)) return 'Too tight';
  if (chestEase < 5) return 'Snug fit';
  if (chestEase <= 12) return 'Regular fit';
  if (chestEase <= 20) return 'Relaxed fit';
  return 'Too loose';
}

function describeFitReason(size: string, fit: FitLabel, chestEase: number | null): string {
  if (fit === 'Regular fit') {
    return `Size ${size} is closest to your body measurements and should provide a comfortable everyday fit.`;
  }
  if (fit === 'Snug fit') {
    return `Size ${size} sits closer across the chest and shoulders for a tailored feel.`;
  }
  if (fit === 'Relaxed fit') {
    const easeNote = chestEase !== null ? ` (+${chestEase.toFixed(0)} cm)` : '';
    return `Size ${size} gives extra room through the chest${easeNote} for a looser silhouette.`;
  }
  if (fit === 'Too tight') {
    return `Size ${size} may feel tight across the chest or shoulders. Consider sizing up.`;
  }
  if (fit === 'Too loose') {
    return `Size ${size} will drape noticeably oversized on your frame. Consider sizing down.`;
  }
  return 'Your size recommendation is currently unavailable. Please check your body profile or size guide.';
}

function zoneLabel(pct: number): { text: string; bg: string; color: string } {
  if (pct >= 4.8) return { text: 'Tight', bg: '#fee2e2', color: '#991b1b' };
  if (pct >= 2.2) return { text: 'Snug', bg: '#fef3c7', color: '#92400e' };
  if (pct >= 1.2) return { text: 'Fitted', bg: '#ecfccb', color: '#3f6212' };
  return { text: 'Comfortable', bg: '#dcfce7', color: '#166534' };
}

async function loadGltfFromUrl(loader: GLTFLoader, url: string, withCreds = false): Promise<any> {
  if (!withCreds && !url.startsWith('/api/') && !url.includes('/api/')) {
    return new Promise((res, rej) => loader.load(url, res, undefined, rej));
  }
  const resp = await fetch(url, {
    credentials: 'include',
    headers: devAuthHeaderProvider.getAuthHeaders(),
    cache: 'no-store',
  });
  if (!resp.ok) {
    let detail = `${resp.status} ${resp.statusText}`;
    try {
      const payload = await resp.json();
      detail = payload?.error?.message || payload?.detail || detail;
    } catch {
      // ignore non-JSON body
    }
    throw new Error(`Failed to load 3D asset from ${url} (${detail})`);
  }
  const buf = await resp.arrayBuffer();
  return new Promise((res, rej) => loader.parse(buf, '', res, rej));
}

export default function ExperimentalTryOnPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const explicitSku = (searchParams.get('sku') || '').trim();
  const requestedRev = searchParams.get('revision');
  const urlColor = (searchParams.get('color') || '').trim();
  const urlSize = (searchParams.get('size') || 'M').trim().toUpperCase();
  const [selectedSize, setSelectedSize] = useState<string>(urlSize || 'M');

  const [catalogOptions, setCatalogOptions] = useState<any[]>([]);
  const [catalogLoaded, setCatalogLoaded] = useState<boolean>(false);
  const [resolvedDefaultSku, setResolvedDefaultSku] = useState<string>('');

  const [avatarOptions, setAvatarOptions] = useState<AvatarOption[]>(PRESET_AVATAR_PROFILES);
  const [selectedAvatarId, setSelectedAvatarId] = useState<string>(PRESET_AVATAR_PROFILES[0].id);

  const [garmentMeta, setGarmentMeta] = useState<ResolvedGarmentAsset | null>(null);
  const [catalogProduct, setCatalogProduct] = useState<any>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'disabled_3d' | 'error'>('loading');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [disabled3dReason, setDisabled3dReason] = useState<string | null>(null);
  const [activePhotoIdx, setActivePhotoIdx] = useState<number>(0);

  useEffect(() => {
    setSelectedSize(urlSize || 'M');
  }, [urlSize]);

  useEffect(() => {
    setActivePhotoIdx(0);
  }, [explicitSku, resolvedDefaultSku]);

  useEffect(() => {
    let alive = true;
    fetchProducts()
      .then((list) => {
        if (!alive) return;
        const rows = Array.isArray(list) ? list : [];
        const isAcceptanceSku = (s?: string) =>
          s === 'TSH-WW-PHASE11-ACCEPTANCE-001' || s === 'TSH-WW-ACCEPTANCE-001';
        const isCustomPublished = (p: any) =>
          p?.published_revision != null &&
          !isAcceptanceSku(p.sku) &&
          (p.sku !== 'TSH-WW-CREW-001' ||
            Number(p.published_revision) > 1 ||
            (Array.isArray(p.storefront_images) && p.storefront_images.length > 0));
        const tsOf = (p: any) => String(p?.published_at || p?.updated_at || p?.created_at || '');
        const is3dReady = (p: any) =>
          p?.tryOnCapabilities ? Boolean(p.tryOnCapabilities.threeDTryOnEnabled) : p?.try_on_mode !== 'IMAGE_ONLY';

        const visible = rows
          .filter((p: any) => p?.sku && (!isAcceptanceSku(p.sku) || p.sku === explicitSku))
          .sort((a: any, b: any) => {
            const ac = isCustomPublished(a) ? 1 : 0;
            const bc = isCustomPublished(b) ? 1 : 0;
            if (ac !== bc) return bc - ac;
            const a3 = is3dReady(a) ? 1 : 0;
            const b3 = is3dReady(b) ? 1 : 0;
            if (a3 !== b3) return b3 - a3;
            return tsOf(b).localeCompare(tsOf(a));
          });
        setCatalogOptions(visible);
        if (!explicitSku) {
          const customList = visible.filter(isCustomPublished);
          const custom3d = customList.find(is3dReady);
          const customLatest = customList[0] || null;
          const sample3d = visible.find((p: any) => p.sku === 'TSH-WW-CREW-001' && is3dReady(p)) || visible.find(is3dReady);
          const chosenDefault = custom3d || customLatest || sample3d || visible[0] || null;
          setResolvedDefaultSku(chosenDefault?.sku || '');
        }
      })
      .catch(() => {
        if (alive) setCatalogOptions([]);
      })
      .finally(() => {
        if (alive) setCatalogLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [explicitSku]);

  const sku = explicitSku || resolvedDefaultSku;
  const selectedColor =
    urlColor ||
    garmentMeta?.color_variant ||
    (Array.isArray(catalogProduct?.colors) ? catalogProduct.colors[0] : '') ||
    '';

  const [activePoseId, setActivePoseId] = useState<string>('P0');
  const [paused, setPaused] = useState<boolean>(false);
  const [vizMode, setVizMode] = useState<ClothVisualizationMode>('normal');
  const [fabricChoice, setFabricChoice] = useState<string>('waffle_knit_240');
  const [strainSummary, setStrainSummary] = useState<StrainRegionSummary | null>(null);
  const [cartMsg, setCartMsg] = useState<string | null>(null);
  const [addingToCart, setAddingToCart] = useState<boolean>(false);

  const mountRef = useRef<HTMLDivElement | null>(null);
  const clientRef = useRef<WorkerClothClient | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const pausedRef = useRef<boolean>(false);
  const vizModeRef = useRef<ClothVisualizationMode>('normal');

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    vizModeRef.current = vizMode;
    clientRef.current?.setVisualizationMode(vizMode);
  }, [vizMode]);

  useEffect(() => {
    clientRef.current?.setFabric(fabricChoice);
  }, [fabricChoice]);

  // Include authenticated customer's personal saved rigged avatar if present
  useEffect(() => {
    let alive = true;
    apiClient
      .listProfiles()
      .then((list) => {
        if (!alive || !Array.isArray(list) || list.length === 0) return;
        const p = list[0];
        if (!p.latest_asset_url) return;
        const userOption: AvatarOption = {
          id: 'USER_PRIMARY',
          label: `${p.avatar_name || 'My Saved Avatar'} (${Math.round(p.stature_cm)} cm)`,
          glbUrl: `${BODY_ENGINE_BASE}${p.latest_asset_url}`,
          statureCm: Number(p.stature_cm || 172),
          chestCm: Number(p.active_measurements?.chest_circumference?.value_cm || 96),
          waistCm: Number(p.active_measurements?.waist_planar_circumference?.value_cm || 80),
          shoulderCm: Number(p.active_measurements?.shoulder_biacromial_breadth?.value_cm || 41),
          requiresCredentials: true,
        };
        setAvatarOptions([userOption, ...PRESET_AVATAR_PROFILES]);
        setSelectedAvatarId('USER_PRIMARY');
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const activeAvatar = useMemo(
    () => avatarOptions.find((a) => a.id === selectedAvatarId) || avatarOptions[0],
    [avatarOptions, selectedAvatarId]
  );

  const resolveAndLoad = useCallback(async () => {
    setLoadState('loading');
    setErrorMsg(null);
    setDisabled3dReason(null);
    setCartMsg(null);

    if (!sku) {
      if (!catalogLoaded) {
        return;
      }
      setCatalogProduct(null);
      setGarmentMeta(null);
      setLoadState('error');
      setErrorMsg('No published garments are currently available in the catalog.');
      return;
    }

    let prod: any = null;
    try {
      prod = await fetchProductBySku(sku).catch(() => null);
      setCatalogProduct(prod);
      if (prod?.tryOnCapabilities && prod.tryOnCapabilities.threeDTryOnEnabled === false) {
        setGarmentMeta(null);
        setDisabled3dReason(
          prod.tryOnCapabilities.threeDDisabledReason ||
            'Interactive 3D Try-On is disabled for this item.'
        );
        setLoadState('disabled_3d');
        return;
      }

      const revQuery = requestedRev ? `&revision=${encodeURIComponent(requestedRev)}` : '';
      const metaUrl = `${BODY_ENGINE_BASE}/api/v1/merchant/garments/${encodeURIComponent(sku)}/shopper-asset?size=${encodeURIComponent(selectedSize)}${revQuery}`;
      const res = await fetch(metaUrl, { cache: 'no-store' });
      if (!res.ok) {
        let detail = `HTTP ${res.status} ${res.statusText}`;
        try {
          const payload = await res.json();
          detail = payload?.error?.message || payload?.detail || detail;
        } catch {
          // ignore non-JSON body
        }
        const hasImagery = Boolean(prod?.image || (Array.isArray(prod?.storefront_images) && prod.storefront_images.length > 0));
        if (prod && (res.status === 403 || hasImagery)) {
          setGarmentMeta(null);
          setDisabled3dReason(detail || 'Interactive 3D Try-On is currently unavailable for this item.');
          setLoadState('disabled_3d');
          return;
        }
        throw new Error(`3D garment unavailable for ${sku} (${detail})`);
      }
      const meta: ResolvedGarmentAsset = await res.json();
      if (!meta?.asset_url || (meta.sku && meta.sku !== sku)) {
        throw new Error(`Garment asset resolution mismatch for SKU '${sku}'.`);
      }
      const usesPrototypeUrl =
        meta.asset_url.includes('prototype-preview/TSH-WW-CREW-001') ||
        meta.asset_url.startsWith('/garments/TSH-WW-CREW-001');
      const isCustomOrModified =
        sku !== 'TSH-WW-CREW-001' ||
        (Boolean(meta.texture_provenance?.atlas_mode) &&
          meta.texture_provenance?.atlas_mode !== 'prototype_default_atlas');
      const tp: any = meta.texture_provenance;
      const unmappedPhotoSwatchFallback = Boolean(
        tp &&
          !tp.geometry_reconstructed_from_photos &&
          tp.atlas_mode === 'color_variant_procedural_swatch' &&
          tp.has_storefront_photos_uploaded
      );
      if ((usesPrototypeUrl && isCustomOrModified) || unmappedPhotoSwatchFallback) {
        if (prod && (prod.image || prod.storefront_images?.length)) {
          setGarmentMeta(null);
          setDisabled3dReason(
            'Interactive 3D Try-On is unavailable for this item because its uploaded product photos could not be cleanly mapped onto the 3D garment model.'
          );
          setLoadState('disabled_3d');
          return;
        }
        throw new Error(
          `3D garment preview is unavailable for '${sku}' because its uploaded appearance could not be applied to the 3D model.`
        );
      }

      setGarmentMeta(meta);
      setFabricChoice(mapFabricToSolverId(meta.fabric_profile?.id));
      setLoadState('ready');
    } catch (err: any) {
      setGarmentMeta(null);
      setLoadState('error');
      setErrorMsg(err?.message || `Unable to load the 3D preview for '${sku}' (Size ${selectedSize}).`);
    }
  }, [sku, selectedSize, requestedRev, catalogLoaded]);

  useEffect(() => {
    resolveAndLoad();
  }, [resolveAndLoad]);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;
    if (loadState !== 'ready' || !garmentMeta) {
      container.innerHTML = '';
      return;
    }

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#5a0b23');

    const width = container.clientWidth || 760;
    const height = 560;
    const camera = new THREE.PerspectiveCamera(42, width / height, 0.05, 50);
    camera.position.set(0, 1.18, 2.6);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(0, 1.12, 0);
    controls.update();
    controlsRef.current = controls;

    scene.add(new THREE.AmbientLight(0xffffff, 0.85));
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.4);
    keyLight.position.set(1.5, 2.5, 2.5);
    scene.add(keyLight);
    const fillLight = new THREE.DirectionalLight(0xffd6e7, 0.65);
    fillLight.position.set(-1.5, 1.0, -1.5);
    scene.add(fillLight);

    const client = new WorkerClothClient();
    clientRef.current = client;

    let frameTick = 0;
    client.setCallbacks((m) => {
      if (m.strainSummary && (frameTick % 6 === 0 || m.simState === 'STABLE')) {
        setStrainSummary(m.strainSummary);
      }
    });

    const loader = new GLTFLoader();
    const garmentAssetFullUrl =
      garmentMeta.asset_url.startsWith('http') || garmentMeta.asset_url.startsWith('/garments/')
        ? garmentMeta.asset_url
        : `${BODY_ENGINE_BASE}${garmentMeta.asset_url}`;

    let disposed = false;
    Promise.all([
      loadGltfFromUrl(loader, activeAvatar.glbUrl, Boolean(activeAvatar.requiresCredentials)),
      loadGltfFromUrl(loader, garmentAssetFullUrl, false),
    ])
      .then(async ([avatarGltf, garmentGltf]) => {
        if (disposed) return;
        const avatarScene = avatarGltf.scene as THREE.Group;
        const garmentScene = garmentGltf.scene as THREE.Group;
        scene.add(avatarScene);
        scene.add(garmentScene);

        avatarScene.updateMatrixWorld(true);
        let neckBone: THREE.Object3D | null = null;
        let chestBone: THREE.Object3D | null = null;
        let spine03Bone: THREE.Object3D | null = null;
        let upperArmL: THREE.Object3D | null = null;
        let upperArmR: THREE.Object3D | null = null;
        avatarScene.traverse((o) => {
          if (o.name === 'neck01') neckBone = o;
          if (o.name === 'spine01') chestBone = o;
          if (o.name === 'spine03') spine03Bone = o;
          if (o.name === 'upperarm01.L' || o.name === 'upperarm01L') upperArmL = o;
          if (o.name === 'upperarm01.R' || o.name === 'upperarm01R') upperArmR = o;
        });

        // Align garment torso centerline (X/Z) and neckline height (Y) to the avatar's actual upper-torso skin bounds
        if (neckBone || chestBone) {
          const avAnchor = new THREE.Vector3();
          const avChest = new THREE.Vector3();
          const avWaist = new THREE.Vector3();
          if (neckBone) (neckBone as THREE.Object3D).getWorldPosition(avAnchor);
          if (chestBone) (chestBone as THREE.Object3D).getWorldPosition(avChest);
          if (spine03Bone) (spine03Bone as THREE.Object3D).getWorldPosition(avWaist);

          let torsoBandHalfW = 0.16;
          if (upperArmL && upperArmR) {
            const pL = new THREE.Vector3();
            const pR = new THREE.Vector3();
            (upperArmL as THREE.Object3D).getWorldPosition(pL);
            (upperArmR as THREE.Object3D).getWorldPosition(pR);
            torsoBandHalfW = Math.max(0.13, Math.min(0.20, pL.distanceTo(pR) * 0.42));
          }

          const targetAnchorXBase = neckBone ? avAnchor.x : avChest.x;
          const targetAnchorY = neckBone ? avAnchor.y - 0.015 : avChest.y + 0.14;
          const bandMinY = spine03Bone ? avWaist.y : (neckBone ? avAnchor.y - 0.34 : avChest.y - 0.18);
          const bandMaxY = neckBone ? avAnchor.y - 0.04 : avChest.y + 0.08;

          let avTorsoMinX = Infinity, avTorsoMaxX = -Infinity;
          let avTorsoMinZ = Infinity, avTorsoMaxZ = -Infinity;
          const vTmp = new THREE.Vector3();
          avatarScene.traverse((o) => {
            const m = o as THREE.Mesh;
            if (m.isMesh && m.geometry?.attributes?.position) {
              const posAttr = m.geometry.attributes.position;
              for (let i = 0; i < posAttr.count; i++) {
                vTmp.fromBufferAttribute(posAttr, i).applyMatrix4(m.matrixWorld);
                if (
                  vTmp.y >= bandMinY &&
                  vTmp.y <= bandMaxY &&
                  Math.abs(vTmp.x - targetAnchorXBase) <= torsoBandHalfW
                ) {
                  if (vTmp.x < avTorsoMinX) avTorsoMinX = vTmp.x;
                  if (vTmp.x > avTorsoMaxX) avTorsoMaxX = vTmp.x;
                  if (vTmp.z < avTorsoMinZ) avTorsoMinZ = vTmp.z;
                  if (vTmp.z > avTorsoMaxZ) avTorsoMaxZ = vTmp.z;
                }
              }
            }
          });

          const targetAnchorX =
            Number.isFinite(avTorsoMinX) && Number.isFinite(avTorsoMaxX)
              ? 0.5 * (avTorsoMinX + avTorsoMaxX)
              : targetAnchorXBase;
          const targetAnchorZ =
            Number.isFinite(avTorsoMinZ) && Number.isFinite(avTorsoMaxZ)
              ? 0.5 * (avTorsoMinZ + avTorsoMaxZ)
              : chestBone
                ? avChest.z + 0.03
                : avAnchor.z + 0.03;

          const collarBox = new THREE.Box3();
          const fullGarmentBox = new THREE.Box3();
          let hasCollar = false;
          garmentScene.traverse((o) => {
            const m = o as THREE.Mesh;
            if (m.isMesh && m.geometry.attributes.position) {
              m.geometry.computeBoundingBox();
              if (m.geometry.boundingBox) {
                fullGarmentBox.union(m.geometry.boundingBox);
                if (m.name.includes('COLLAR')) {
                  collarBox.union(m.geometry.boundingBox);
                  hasCollar = true;
                }
              }
            }
          });

          const gRef = new THREE.Vector3();
          if (hasCollar) {
            collarBox.getCenter(gRef);
          } else {
            fullGarmentBox.getCenter(gRef);
            gRef.y = fullGarmentBox.max.y - 0.04;
          }

          // Measure garment torso Z-center at upper-chest band (excluding sleeves/pocket/collar offset)
          const gBandMaxY = gRef.y - 0.05;
          const gBandMinY = gRef.y - 0.25;
          let gMinX = Infinity, gMaxX = -Infinity;
          let gMinZ = Infinity, gMaxZ = -Infinity;
          garmentScene.traverse((o) => {
            const m = o as THREE.Mesh;
            if (!m.isMesh || !m.geometry?.attributes?.position) return;
            if (m.name.includes('SLEEVE') || m.name.includes('POCKET') || m.name.includes('COLLAR')) return;
            const posAttr = m.geometry.attributes.position;
            for (let i = 0; i < posAttr.count; i++) {
              const px = posAttr.getX(i);
              const py = posAttr.getY(i);
              const pz = posAttr.getZ(i);
              if (py >= gBandMinY && py <= gBandMaxY && Math.abs(px - gRef.x) <= 0.18) {
                if (px < gMinX) gMinX = px;
                if (px > gMaxX) gMaxX = px;
                if (pz < gMinZ) gMinZ = pz;
                if (pz > gMaxZ) gMaxZ = pz;
              }
            }
          });

          const gTorsoX = Number.isFinite(gMinX) && Number.isFinite(gMaxX) ? 0.5 * (gMinX + gMaxX) : gRef.x;
          const gTorsoZ = Number.isFinite(gMinZ) && Number.isFinite(gMaxZ) ? 0.5 * (gMinZ + gMaxZ) : gRef.z;

          const dx = targetAnchorX - gTorsoX;
          const dy = targetAnchorY - gRef.y;
          const dz = targetAnchorZ - gTorsoZ;

          garmentScene.traverse((o) => {
            const m = o as THREE.Mesh;
            if (m.isMesh && m.geometry.attributes.position) {
              m.geometry.translate(dx, dy, dz);
            }
          });
        }

        await client.init(avatarScene, garmentScene);
        client.setFabric(fabricChoice);
        client.setVisualizationMode(vizModeRef.current);
        const poseObj = ARTICULATED_POSES.find((p) => p.id === activePoseId);
        if (poseObj) client.setTargetPose(poseObj.state);
      })
      .catch((err: any) => {
        if (disposed) return;
        setLoadState('error');
        setErrorMsg(err?.message || 'Unable to display the 3D garment right now. Please refresh or choose another size.');
      });

    let rafId = 0;
    let lastTime = performance.now();
    const animate = (now: number) => {
      const dt = Math.min(0.033, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      if (!pausedRef.current) {
        client.step(dt);
        frameTick++;
        if (frameTick % 10 === 0) {
          const m = client.getMetrics();
          if (m?.strainSummary) setStrainSummary(m.strainSummary);
        }
      }
      controls.update();
      renderer.render(scene, camera);
      rafId = requestAnimationFrame(animate);
    };
    rafId = requestAnimationFrame(animate);

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      client.dispose();
      controls.dispose();
      renderer.dispose();
    };
  }, [loadState, garmentMeta, activeAvatar]);

  const handlePoseSelect = (pid: string) => {
    setActivePoseId(pid);
    const p = ARTICULATED_POSES.find((x) => x.id === pid);
    if (p && clientRef.current) {
      clientRef.current.setTargetPose(p.state);
    }
  };

  const handleResetPose = () => {
    setActivePoseId('P0');
    clientRef.current?.reset();
  };

  const handleResetCamera = () => {
    if (cameraRef.current && controlsRef.current) {
      cameraRef.current.position.set(0, 1.18, 2.6);
      controlsRef.current.target.set(0, 1.12, 0);
      controlsRef.current.update();
    }
  };

  const handleSizeChange = (sz: string) => {
    setSelectedSize(sz);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('size', sz);
      return next;
    });
  };

  const handleAddToCart = async () => {
    const activeItem = garmentMeta || catalogProduct;
    if (!activeItem || addingToCart) return;
    setAddingToCart(true);
    setCartMsg(null);
    try {
      await addToCart({
        id: catalogProduct?.id || 1,
        sku: garmentMeta?.sku || catalogProduct?.sku || sku,
        published_revision: garmentMeta?.revision || catalogProduct?.published_revision || undefined,
        name: garmentMeta?.name || catalogProduct?.name || sku,
        price: catalogProduct?.price || 2999,
        size: selectedSize,
        quantity: 1,
        image: catalogProduct?.image || undefined,
        brand: catalogProduct?.seller_name || catalogProduct?.brand || 'WEARWISE EDIT',
        color: selectedColor,
      });
      setCartMsg(`Added ${garmentMeta?.name || catalogProduct?.name || sku} (Size ${selectedSize}) to your bag.`);
    } catch {
      setCartMsg('We could not add this item to your bag right now. Please try again.');
    } finally {
      setAddingToCart(false);
    }
  };

  const productGalleryImages = useMemo(() => {
    const urls: string[] = [];
    if (Array.isArray(catalogProduct?.storefront_images)) {
      catalogProduct.storefront_images.forEach((im: any) => {
        if (im?.url && !urls.includes(im.url)) urls.push(im.url);
      });
    }
    if (catalogProduct?.image && !urls.includes(catalogProduct.image)) {
      urls.unshift(catalogProduct.image);
    }
    return urls;
  }, [catalogProduct]);

  const fitGuidance = useMemo(() => {
    const sizes: string[] =
      garmentMeta?.available_sizes?.length
        ? garmentMeta.available_sizes
        : catalogProduct?.available_sizes?.length
          ? catalogProduct.available_sizes
          : ['S', 'M', 'L'];
    const allM = garmentMeta?.all_size_measurements || catalogProduct?.measurement_chart || {};
    const getDims = (sz: string): { chest: number; shoulder: number | null } | null => {
      const m = allM[sz] || (sz === selectedSize ? garmentMeta?.measurements : null);
      if (!m) return null;
      const rawChest = m.chest_circumference_cm ?? m.chest_cm;
      const halfChest = m.half_chest_width_cm;
      const chest =
        rawChest != null && Number.isFinite(Number(rawChest))
          ? Number(rawChest)
          : halfChest != null && Number.isFinite(Number(halfChest))
            ? Number((Number(halfChest) * 2).toFixed(1))
            : null;
      if (chest === null) return null;
      const rawShoulder = m.shoulder_breadth_cm ?? m.shoulder_width_cm ?? m.shoulder_cm;
      const shoulder =
        rawShoulder != null && Number.isFinite(Number(rawShoulder)) ? Number(rawShoulder) : null;
      return { chest, shoulder };
    };

    const comparisons = sizes.map((sz) => {
      const d = getDims(sz);
      if (!d || !Number.isFinite(activeAvatar.chestCm) || activeAvatar.chestCm <= 0) {
        return { size: sz, chestEase: null as number | null, shoulderEase: null as number | null, fit: 'Recommendation unavailable' as FitLabel, dims: d };
      }
      const chestEase = Number((d.chest - activeAvatar.chestCm).toFixed(1));
      const shoulderEase = d.shoulder !== null ? Number((d.shoulder - activeAvatar.shoulderCm).toFixed(1)) : null;
      const fit = classifyFit(chestEase, shoulderEase);
      return { size: sz, chestEase, shoulderEase, fit, dims: d };
    });

    const pickClosest = (fitType: FitLabel, targetEase = 8.0) => {
      const matches = comparisons.filter((c) => c.fit === fitType && c.chestEase !== null);
      if (!matches.length) return null;
      return matches.sort((a, b) => Math.abs((a.chestEase ?? 0) - targetEase) - Math.abs((b.chestEase ?? 0) - targetEase))[0];
    };
    const recommended = pickClosest('Regular fit', 8.0) || pickClosest('Snug fit', 4.0) || pickClosest('Relaxed fit', 14.0) || null;
    const currentComp = comparisons.find((c) => c.size === selectedSize) || comparisons[0];

    return {
      recommendedSize: recommended?.size || null,
      expectedFit: currentComp?.fit || 'Recommendation unavailable',
      reason:
        currentComp && currentComp.fit !== 'Recommendation unavailable'
          ? describeFitReason(selectedSize, currentComp.fit, currentComp.chestEase)
          : 'Your size recommendation is currently unavailable because garment measurements are missing.',
      comparisons,
      selectedDims: currentComp?.dims || null,
    };
  }, [garmentMeta, catalogProduct, activeAvatar, selectedSize]);

  return (
    <div style={{ minHeight: '100vh', background: '#FFF8F1', color: '#151515' }}>
      <Header />
      <main style={{ maxWidth: '1260px', margin: '0 auto', padding: '24px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: '18px', flexWrap: 'wrap', gap: '12px' }}>
          <div>
            <span style={{ fontSize: '12px', fontWeight: 800, letterSpacing: '0.8px', color: '#FF3D9A', textTransform: 'uppercase' }}>
              Virtual Fitting Room
            </span>
            <h1 data-testid="tryon-garment-heading" style={{ fontSize: '28px', fontWeight: 900, margin: '4px 0' }}>
              {garmentMeta?.name || catalogProduct?.name || (sku || '3D Fitting Room')}
            </h1>
            <p style={{ fontSize: '15px', fontWeight: 700, margin: 0, color: '#151515' }}>
              ₹{Number(catalogProduct?.price ?? 2999).toLocaleString('en-IN')} · Size {selectedSize}
              {(catalogProduct?.seller_name || catalogProduct?.brand) ? ` · ${catalogProduct?.seller_name || catalogProduct?.brand}` : ''}
              {selectedColor ? ` · ${selectedColor}` : ''}
            </p>
            <div style={{ marginTop: '6px' }}>
              {sku ? (
                <Link to={`/product/${encodeURIComponent(sku)}`} style={{ fontSize: '12px', fontWeight: 800, color: '#151515', textDecoration: 'underline' }}>
                  ← Back to Product Details
                </Link>
              ) : (
                <Link to="/explore" style={{ fontSize: '12px', fontWeight: 800, color: '#151515', textDecoration: 'underline' }}>
                  ← Browse Storefront Catalog
                </Link>
              )}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
            <Link
              to="/cart"
              data-testid="view-cart-link"
              style={{ padding: '10px 16px', borderRadius: '10px', border: '2px solid #151515', fontWeight: 800, fontSize: '13px', textDecoration: 'none', color: '#151515', background: '#fff' }}
            >
              View Bag
            </Link>
            <button
              type="button"
              data-testid="add-to-cart-btn"
              disabled={(loadState !== 'ready' && loadState !== 'disabled_3d') || addingToCart}
              onClick={handleAddToCart}
              style={{
                padding: '10px 20px',
                borderRadius: '10px',
                border: '2px solid #151515',
                fontWeight: 900,
                fontSize: '13px',
                background: '#D8FF3F',
                cursor: (loadState === 'ready' || loadState === 'disabled_3d') && !addingToCart ? 'pointer' : 'not-allowed',
              }}
            >
              {addingToCart ? 'Adding...' : `Add Size ${selectedSize} to Bag`}
            </button>
          </div>
        </div>

        {cartMsg && (
          <div data-testid="cart-status-banner" style={{ padding: '12px 16px', background: '#ecfccb', border: '2px solid #151515', borderRadius: '10px', fontSize: '13px', fontWeight: 700, marginBottom: '14px' }}>
            {cartMsg}{' '}
            <Link to="/cart" style={{ color: '#151515', textDecoration: 'underline', marginLeft: '6px' }}>
              Go to Bag
            </Link>
          </div>
        )}

        {loadState === 'error' && (
          <div data-testid="tryon-error-banner" style={{ padding: '14px', background: '#fef2f2', border: '2px solid #dc2626', borderRadius: '10px', color: '#991b1b', marginBottom: '14px', fontSize: '13px', fontWeight: 700 }}>
            <div>{errorMsg}</div>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '10px' }}>
              <button type="button" onClick={resolveAndLoad} style={{ padding: '5px 12px', fontWeight: 800, borderRadius: '6px', border: '1px solid #991b1b', background: '#fff', color: '#991b1b', cursor: 'pointer' }}>
                Try Again
              </button>
              {sku && (
                <Link to={`/product/${encodeURIComponent(sku)}`} style={{ padding: '5px 12px', fontWeight: 800, borderRadius: '6px', border: '1px solid #151515', background: '#fff', color: '#151515', textDecoration: 'none' }}>
                  View Product Listing
                </Link>
              )}
              <Link to="/explore" style={{ padding: '5px 12px', fontWeight: 800, borderRadius: '6px', border: '1px solid #151515', background: '#D8FF3F', color: '#151515', textDecoration: 'none' }}>
                Browse Storefront
              </Link>
            </div>
          </div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '20px', alignItems: 'start' }}>
          {/* Left Column: 3D Try-On Viewport OR Real Product Imagery Fallback when 3D is Disabled */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {loadState === 'disabled_3d' ? (
              <div
                data-testid="tryon-3d-disabled-view"
                style={{
                  background: '#ffffff',
                  border: '2px solid #151515',
                  borderRadius: '14px',
                  overflow: 'hidden',
                  padding: '18px',
                }}
              >
                <div
                  data-testid="tryon-3d-disabled-reason"
                  style={{
                    padding: '12px 14px',
                    borderRadius: '10px',
                    background: '#fffbeb',
                    border: '1.5px solid #f59e0b',
                    color: '#92400e',
                    fontSize: '13px',
                    fontWeight: 700,
                    lineHeight: 1.45,
                    marginBottom: '14px',
                  }}
                >
                  <div>3D Try-On is disabled for this item: {disabled3dReason}</div>
                  <div style={{ fontWeight: 600, marginTop: '4px', color: '#78350f' }}>
                    Showing the seller&apos;s real product photos below instead of a substitute 3D shirt.
                  </div>
                </div>

                {productGalleryImages.length > 0 ? (
                  <div>
                    <div
                      style={{
                        border: '2px solid #151515',
                        borderRadius: '12px',
                        overflow: 'hidden',
                        background: '#f8fafc',
                        height: '420px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <img
                        data-testid="tryon-fallback-main-image"
                        src={productGalleryImages[Math.min(activePhotoIdx, productGalleryImages.length - 1)]}
                        alt={catalogProduct?.name || sku || 'Garment photo'}
                        style={{ width: '100%', height: '100%', objectFit: 'contain' }}
                      />
                    </div>
                    {productGalleryImages.length > 1 && (
                      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '10px' }}>
                        {productGalleryImages.map((imgSrc, idx) => (
                          <button
                            key={imgSrc}
                            type="button"
                            onClick={() => setActivePhotoIdx(idx)}
                            style={{
                              width: '64px',
                              height: '64px',
                              padding: 0,
                              borderRadius: '8px',
                              overflow: 'hidden',
                              border: idx === activePhotoIdx ? '3px solid #FF3D9A' : '2px solid #151515',
                              cursor: 'pointer',
                              background: '#fff',
                            }}
                          >
                            <img src={imgSrc} alt={`${catalogProduct?.name || 'Product'} view ${idx + 1}`} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div style={{ padding: '40px 20px', textAlign: 'center', border: '1.5px dashed #cbd5e1', borderRadius: '10px', color: '#475569', fontSize: '13px' }}>
                    Storefront product photos are not available for this item yet.
                  </div>
                )}

                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '14px' }}>
                  {catalogProduct?.tryOnCapabilities?.imageTryOnEnabled && (
                    <Link
                      to={`/image-try-on?sku=${encodeURIComponent(sku)}&size=${encodeURIComponent(selectedSize)}`}
                      style={{
                        padding: '8px 14px',
                        borderRadius: '8px',
                        border: '2px solid #151515',
                        background: '#151515',
                        color: '#fff',
                        fontWeight: 800,
                        fontSize: '12px',
                        textDecoration: 'none',
                      }}
                    >
                      Open Photo Try-On →
                    </Link>
                  )}
                  {sku && (
                    <Link
                      to={`/product/${encodeURIComponent(sku)}`}
                      style={{
                        padding: '8px 14px',
                        borderRadius: '8px',
                        border: '2px solid #151515',
                        background: '#FFF8F1',
                        color: '#151515',
                        fontWeight: 800,
                        fontSize: '12px',
                        textDecoration: 'none',
                      }}
                    >
                      View Product Details →
                    </Link>
                  )}
                </div>
              </div>
            ) : loadState === 'error' ? (
              <div
                style={{
                  background: '#ffffff',
                  border: '2px solid #151515',
                  borderRadius: '14px',
                  padding: '32px 20px',
                  textAlign: 'center',
                  color: '#475569',
                  fontSize: '14px',
                  fontWeight: 700,
                }}
              >
                3D preview unavailable for this selection.
              </div>
            ) : (
            <>
            <div style={{ position: 'relative', border: '2px solid #151515', borderRadius: '14px', overflow: 'hidden', background: '#5a0b23', minHeight: '560px' }}>
              {loadState === 'loading' && (
                <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontWeight: 800 }}>
                  Preparing your 3D fit preview...
                </div>
              )}
              <div ref={mountRef} style={{ width: '100%', height: '560px' }} />

              {/* View Mode Switcher Overlay (Normal vs Fit Strain Heatmap) */}
              <div style={{ position: 'absolute', top: '12px', left: '12px', display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  data-testid="viz-mode-normal"
                  onClick={() => setVizMode('normal')}
                  style={{
                    padding: '6px 12px',
                    borderRadius: '8px',
                    border: '2px solid #151515',
                    background: vizMode === 'normal' ? '#D8FF3F' : '#FFFFFF',
                    fontWeight: 900,
                    fontSize: '12px',
                    cursor: 'pointer',
                  }}
                >
                  Normal View
                </button>
                <button
                  type="button"
                  data-testid="viz-mode-strain"
                  onClick={() => setVizMode('strain')}
                  style={{
                    padding: '6px 12px',
                    borderRadius: '8px',
                    border: '2px solid #151515',
                    background: vizMode === 'strain' ? '#FF3D9A' : '#FFFFFF',
                    color: vizMode === 'strain' ? '#FFFFFF' : '#151515',
                    fontWeight: 900,
                    fontSize: '12px',
                    cursor: 'pointer',
                  }}
                >
                  Fit Tension Heatmap
                </button>
              </div>
            </div>

            {vizMode === 'strain' && (
              <div
                data-testid="strain-heatmap-legend"
                style={{ background: '#ffffff', border: '2px solid #151515', borderRadius: '12px', padding: '14px' }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
                  <strong style={{ fontSize: '13px' }}>How the Fit Tension Heatmap Works</strong>
                  {strainSummary && (
                    <span style={{ fontSize: '12px', fontWeight: 800 }}>
                      Overall Feel: {strainSummary.overallComfort}
                    </span>
                  )}
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '6px', marginBottom: '10px', fontSize: '11px', fontWeight: 800, textAlign: 'center' }}>
                  <div style={{ padding: '6px', background: '#dbeafe', color: '#1e40af', borderRadius: '6px' }}>Blue · Relaxed</div>
                  <div style={{ padding: '6px', background: '#dcfce7', color: '#166534', borderRadius: '6px' }}>Green · Comfortable</div>
                  <div style={{ padding: '6px', background: '#fef3c7', color: '#92400e', borderRadius: '6px' }}>Amber · Snug</div>
                  <div style={{ padding: '6px', background: '#fee2e2', color: '#991b1b', borderRadius: '6px' }}>Red · Tight</div>
                </div>

                {strainSummary && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '8px', marginBottom: '8px', fontSize: '11px' }}>
                    {[
                      { label: 'Chest', val: strainSummary.chestPct },
                      { label: 'Shoulders', val: strainSummary.shouldersPct },
                      { label: 'Underarms', val: strainSummary.underarmsPct },
                      { label: 'Waist', val: strainSummary.waistPct },
                    ].map((z) => {
                      const st = zoneLabel(z.val);
                      return (
                        <div key={z.label} style={{ padding: '6px 8px', background: st.bg, color: st.color, borderRadius: '6px', textAlign: 'center' }}>
                          <div style={{ fontWeight: 800 }}>{z.label}</div>
                          <div>{st.text}</div>
                        </div>
                      );
                    })}
                  </div>
                )}

                <p style={{ margin: 0, fontSize: '11px', color: '#64748b' }}>
                  Colors reflect simulated fabric stretch on the 3D model, not physical lab garment testing.
                </p>
              </div>
            )}
            </>
            )}
          </div>

          {/* Shopper Fit & Purchase Controls */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {/* Published Garment Selector */}
            {(catalogOptions.length > 0 || sku) && (
              <div style={{ background: '#fff', border: '2px solid #151515', borderRadius: '14px', padding: '14px 16px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                  <label htmlFor="tryon-garment-select" style={{ fontSize: '12px', fontWeight: 800, textTransform: 'uppercase' }}>
                    Selected Garment
                  </label>
                </div>
                <select
                  id="tryon-garment-select"
                  data-testid="tryon-garment-select"
                  value={sku}
                  onChange={(e) => {
                    const nextSku = e.target.value;
                    const chosen = catalogOptions.find((p) => p.sku === nextSku);
                    setSearchParams((prev) => {
                      const next = new URLSearchParams(prev);
                      next.set('sku', nextSku);
                      if (chosen?.published_revision != null) {
                        next.set('revision', String(chosen.published_revision));
                      } else {
                        next.delete('revision');
                      }
                      const firstColor = Array.isArray(chosen?.colors) ? chosen.colors[0] : '';
                      if (firstColor) next.set('color', firstColor);
                      else next.delete('color');
                      return next;
                    });
                  }}
                  style={{ width: '100%', padding: '9px 10px', borderRadius: '8px', border: '2px solid #151515', fontWeight: 700, fontSize: '13px', background: '#FFF8F1' }}
                >
                  {sku && !catalogOptions.some((p) => p.sku === sku) && (
                    <option value={sku}>
                      {garmentMeta?.name || catalogProduct?.name || sku}
                    </option>
                  )}
                  {catalogOptions.map((p) => (
                    <option key={p.sku} value={p.sku}>
                      {p.name}{p?.tryOnCapabilities?.threeDTryOnEnabled === false ? ' (Photos Only)' : ''}
                    </option>
                  ))}
                </select>

                {loadState !== 'disabled_3d' &&
                  (garmentMeta?.texture_provenance ||
                    (garmentMeta && !garmentMeta?.geometry_reconstructed_from_photos)) && (
                  <div
                    data-testid="tryon-appearance-disclosure"
                    style={{
                      marginTop: '8px',
                      padding: '8px 10px',
                      borderRadius: '8px',
                      background: '#f8fafc',
                      border: '1px solid #cbd5e1',
                      fontSize: '11.5px',
                      color: '#334155',
                      lineHeight: 1.45,
                    }}
                  >
                    <div>
                      <strong>3D Shape:</strong> Standard parametric tee pattern adjusted to this item&apos;s size measurements (storefront photos provide surface appearance and do not reconstruct 3D shape).
                    </div>
                    {garmentMeta?.texture_provenance?.panel_provenance ? (
                      <div style={{ marginTop: '2px' }}>
                        <strong>Appearance:</strong>{' '}
                        {(() => {
                          const pp = garmentMeta.texture_provenance?.panel_provenance || {};
                          const fMode = pp['PANEL-FRONT-TORSO']?.mapping_mode;
                          const bMode = pp['PANEL-BACK-TORSO']?.mapping_mode;
                          const mapped: string[] = [];
                          if (fMode === 'direct_photo_projection') mapped.push('front photo');
                          if (bMode === 'direct_photo_projection') mapped.push('back photo');
                          const torsoText = mapped.length
                            ? `Projected from ${mapped.join(' and ')}`
                            : 'Sampled fabric color finish';
                          return `${torsoText}; sleeves and trim use matching fabric swatches.`;
                        })()}
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            )}

            {/* Size Recommendation & Fit Card */}
            <div data-testid="fit-summary-card" style={{ background: '#fff', border: '2px solid #151515', borderRadius: '14px', padding: '16px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: '8px' }}>
                <div>
                  <div style={{ fontSize: '11px', fontWeight: 800, color: '#64748b', textTransform: 'uppercase' }}>Your Recommended Size</div>
                  <div data-testid="recommended-size" style={{ fontSize: '24px', fontWeight: 900, color: '#FF3D9A' }}>
                    {fitGuidance.recommendedSize || 'Unavailable'}
                  </div>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontSize: '11px', fontWeight: 800, color: '#64748b', textTransform: 'uppercase' }}>Expected Fit (Size {selectedSize})</div>
                  <div data-testid="expected-fit" style={{ fontSize: '16px', fontWeight: 900 }}>
                    {fitGuidance.expectedFit}
                  </div>
                </div>
              </div>
              <p style={{ fontSize: '13px', color: '#334155', margin: '0 0 12px', lineHeight: 1.45 }}>
                <strong>Why this size?</strong> {fitGuidance.reason}
              </p>

              <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: '10px' }}>
                <div style={{ fontSize: '11px', fontWeight: 800, color: '#64748b', marginBottom: '6px', textTransform: 'uppercase' }}>Compare Sizes</div>
                <div style={{ display: 'flex', gap: '8px' }}>
                  {fitGuidance.comparisons.map((c) => (
                    <button
                      key={c.size}
                      type="button"
                      data-testid={`size-btn-${c.size}`}
                      onClick={() => handleSizeChange(c.size)}
                      style={{
                        flex: 1,
                        padding: '8px 6px',
                        borderRadius: '8px',
                        border: '2px solid #151515',
                        background: selectedSize === c.size ? '#FF3D9A' : '#FFF8F1',
                        color: selectedSize === c.size ? '#fff' : '#151515',
                        fontWeight: 800,
                        fontSize: '12px',
                        cursor: 'pointer',
                      }}
                    >
                      <div>Size {c.size}</div>
                      <div style={{ fontSize: '10.5px', fontWeight: 700, opacity: 0.9 }}>{c.fit}</div>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Body Profile Selector */}
            <div style={{ background: '#fff', border: '2px solid #151515', borderRadius: '14px', padding: '16px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                <label style={{ fontSize: '12px', fontWeight: 800, textTransform: 'uppercase' }}>
                  Body Profile
                </label>
                <Link to="/avatar" style={{ fontSize: '11px', fontWeight: 800, color: '#151515' }}>
                  Edit My Avatar →
                </Link>
              </div>
              <select
                data-testid="avatar-select"
                value={selectedAvatarId}
                onChange={(e) => setSelectedAvatarId(e.target.value)}
                style={{ width: '100%', padding: '10px', borderRadius: '8px', border: '2px solid #151515', fontWeight: 700, fontSize: '13px', background: '#FFF8F1' }}
              >
                {avatarOptions.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: '#475569', marginTop: '8px' }}>
                <span>Your chest: <strong>{Math.round(activeAvatar.chestCm)} cm</strong></span>
                <span>Garment chest ({selectedSize}): <strong>{fitGuidance.selectedDims?.chest != null ? `${fitGuidance.selectedDims.chest} cm` : 'N/A'}</strong></span>
              </div>
            </div>

            {loadState === 'ready' && (
              <>
            {/* Fabric Feel Selector */}
            <div style={{ background: '#fff', border: '2px solid #151515', borderRadius: '14px', padding: '16px' }}>
              <div style={{ fontSize: '12px', fontWeight: 800, textTransform: 'uppercase', marginBottom: '8px' }}>
                Fabric Drape Style
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                {[
                  { id: 'waffle_knit_240', label: 'Soft Cotton Knit' },
                  { id: 'rigid_poplin_140', label: 'Crisp Woven Poplin' },
                ].map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setFabricChoice(f.id)}
                    style={{
                      padding: '8px',
                      borderRadius: '8px',
                      border: '1.5px solid #151515',
                      background: fabricChoice === f.id ? '#D8FF3F' : '#FFF8F1',
                      fontWeight: 800,
                      fontSize: '12px',
                      cursor: 'pointer',
                    }}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Simple Pose & View Controls */}
            <div style={{ background: '#fff', border: '2px solid #151515', borderRadius: '14px', padding: '16px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                <strong style={{ fontSize: '12px', textTransform: 'uppercase' }}>Move &amp; Inspect</strong>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button type="button" data-testid="sim-toggle-btn" onClick={() => setPaused(!paused)} style={{ padding: '4px 10px', fontSize: '11px', fontWeight: 800, border: '1.5px solid #151515', borderRadius: '6px', background: '#fff', cursor: 'pointer' }}>
                    {paused ? 'Resume' : 'Pause'}
                  </button>
                  <button type="button" data-testid="reset-sim-btn" onClick={handleResetPose} style={{ padding: '4px 10px', fontSize: '11px', fontWeight: 800, border: '1.5px solid #151515', borderRadius: '6px', background: '#fff', cursor: 'pointer' }}>
                    Reset Pose
                  </button>
                  <button type="button" data-testid="cam-reset-btn" onClick={handleResetCamera} style={{ padding: '4px 10px', fontSize: '11px', fontWeight: 800, border: '1.5px solid #151515', borderRadius: '6px', background: '#fff', cursor: 'pointer' }}>
                    Reset View
                  </button>
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                {CONSUMER_POSES.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    data-testid={`tryon-pose-${p.id}`}
                    onClick={() => handlePoseSelect(p.id)}
                    style={{
                      padding: '8px',
                      borderRadius: '8px',
                      border: '1.5px solid #151515',
                      background: activePoseId === p.id ? '#FF3D9A' : '#FFF8F1',
                      color: activePoseId === p.id ? '#fff' : '#151515',
                      fontWeight: 800,
                      fontSize: '12px',
                      cursor: 'pointer',
                    }}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
              </>
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
