/**
 * WearWise Garment & Kinematics Simulation Facade
 * ==============================================
 * Wraps the multi-panel WeldedClothSolver + AnatomicalCollider + Anny 104-bone
 * articulation pipeline so Seller Studio (AvatarViewer) and Try-On share real
 * multi-joint skeletal articulation and 7-panel XPBD cloth physics instead of
 * manipulating single-bone local Euler angles or single-mesh heuristic sleeves.
 */

import * as THREE from 'three';
import {
  WeldedClothSolver,
  StrainRegionSummary,
} from '../../experimental_phase10/WeldedClothSolver';

export interface FabricProfile {
  name: string;
  compliance: number;
  damping: number;
  bendingResistance: number;
  solverProfileId: string;
}

export const FABRIC_PROFILES: Record<string, FabricProfile> = {
  knit: {
    name: '240gsm Cotton-Spandex Waffle Knit',
    compliance: 0.004,
    damping: 0.94,
    bendingResistance: 0.65,
    solverProfileId: 'waffle_knit_240',
  },
  rigid: {
    name: '140gsm Rigid Poplin Woven',
    compliance: 0.0005,
    damping: 0.97,
    bendingResistance: 0.95,
    solverProfileId: 'rigid_poplin_140',
  },
  cotton_poplin: {
    name: '140gsm Rigid Poplin Woven',
    compliance: 0.0005,
    damping: 0.97,
    bendingResistance: 0.95,
    solverProfileId: 'rigid_poplin_140',
  },
};

export interface SimulatorCapabilities {
  hasRiggedAvatar: boolean;
  boneCount: number;
  boundMeshes: number;
  solverMode: 'welded-xpbd-rigged' | 'unrigged-static';
  statusNote: string;
  strainSummary: StrainRegionSummary | null;
}

/**
 * Aligns all garment sub-meshes in local/world space onto the rigged avatar's
 * upper torso & neck center so XPBD particles and AnatomicalCollider share one
 * exact coordinate frame with zero root offset mismatch.
 */
function alignGarmentToAvatarFrame(avatarRoot: THREE.Object3D, garmentRoot: THREE.Object3D): void {
  avatarRoot.updateMatrixWorld(true);
  garmentRoot.updateMatrixWorld(true);

  let neckBone: THREE.Object3D | null = null;
  let chestBone: THREE.Object3D | null = null;
  let spine03Bone: THREE.Object3D | null = null;
  let upperArmL: THREE.Object3D | null = null;
  let upperArmR: THREE.Object3D | null = null;

  avatarRoot.traverse((o) => {
    if (o.name === 'neck01') neckBone = o;
    if (o.name === 'spine01') chestBone = o;
    if (o.name === 'spine03') spine03Bone = o;
    if (o.name === 'upperarm01.L' || o.name === 'upperarm01L') upperArmL = o;
    if (o.name === 'upperarm01.R' || o.name === 'upperarm01R') upperArmR = o;
  });

  if (!neckBone && !chestBone) return;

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
  const bandMinY = spine03Bone ? avWaist.y : neckBone ? avAnchor.y - 0.34 : avChest.y - 0.18;
  const bandMaxY = neckBone ? avAnchor.y - 0.04 : avChest.y + 0.08;

  let avTorsoMinX = Infinity;
  let avTorsoMaxX = -Infinity;
  let avTorsoMinZ = Infinity;
  let avTorsoMaxZ = -Infinity;
  const vTmp = new THREE.Vector3();

  avatarRoot.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || !m.geometry?.attributes?.position) return;
    const posAttr = m.geometry.attributes.position;
    for (let i = 0; i < posAttr.count; i++) {
      vTmp.fromBufferAttribute(posAttr, i).applyMatrix4(m.matrixWorld);
      if (vTmp.y >= bandMinY && vTmp.y <= bandMaxY && Math.abs(vTmp.x - targetAnchorXBase) <= torsoBandHalfW) {
        if (vTmp.x < avTorsoMinX) avTorsoMinX = vTmp.x;
        if (vTmp.x > avTorsoMaxX) avTorsoMaxX = vTmp.x;
        if (vTmp.z < avTorsoMinZ) avTorsoMinZ = vTmp.z;
        if (vTmp.z > avTorsoMaxZ) avTorsoMaxZ = vTmp.z;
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
      : (chestBone ? avChest.z : avAnchor.z) + 0.03;

  // Bake garment world transform into local vertex geometry so WeldedClothSolver
  // operates in exact world coordinates matching AnatomicalCollider.
  const worldMat = garmentRoot.matrixWorld.clone();
  const isIdentityRoot =
    garmentRoot.position.lengthSq() < 1e-8 &&
    garmentRoot.scale.distanceTo(new THREE.Vector3(1, 1, 1)) < 1e-6;
  if (!isIdentityRoot) {
    garmentRoot.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && m.geometry?.attributes?.position) {
        m.geometry.applyMatrix4(worldMat);
        m.geometry.computeBoundingBox();
      }
    });
    garmentRoot.position.set(0, 0, 0);
    garmentRoot.rotation.set(0, 0, 0);
    garmentRoot.scale.set(1, 1, 1);
    garmentRoot.updateMatrixWorld(true);
  }

  const collarBox = new THREE.Box3();
  const fullGarmentBox = new THREE.Box3();
  let hasCollar = false;
  garmentRoot.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh && m.geometry?.attributes?.position) {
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

  const gBandMaxY = gRef.y - 0.05;
  const gBandMinY = gRef.y - 0.25;
  let gMinX = Infinity;
  let gMaxX = -Infinity;
  let gMinZ = Infinity;
  let gMaxZ = -Infinity;

  garmentRoot.traverse((o) => {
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

  garmentRoot.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh && m.geometry?.attributes?.position) {
      m.geometry.translate(dx, dy, dz);
      m.geometry.computeBoundingBox();
    }
  });
}

export class ClothSimulator {
  private solver: WeldedClothSolver | null = null;
  private avatarRoot: THREE.Object3D | null = null;
  private garmentRoot: THREE.Object3D | null = null;
  private hasRiggedAvatar = false;
  private boneCount = 0;
  private boundMeshes = 0;
  private armElevationDeg = 0;
  private fabricKey = 'knit';
  private isAlignedToAvatar = false;

  public bindAvatar(avatarGroup: THREE.Object3D): { hasSkinnedMesh: boolean; boneCount: number } {
    this.avatarRoot = avatarGroup;
    this.isAlignedToAvatar = false;

    const nextSolver = new WeldedClothSolver();
    const bindInfo = nextSolver.bindAvatar(avatarGroup);
    this.hasRiggedAvatar = bindInfo.hasSkinnedMesh && bindInfo.boneCount > 0;
    this.boneCount = bindInfo.boneCount;

    if (this.hasRiggedAvatar) {
      this.solver = nextSolver;
      this.solver.setFabric(FABRIC_PROFILES[this.fabricKey]?.solverProfileId || 'waffle_knit_240');
      this.rebindGarmentIfReady();
      if (this.armElevationDeg > 0) {
        this.applyCoupledArmPose(this.armElevationDeg);
        if (this.boundMeshes === 0) {
          this.solver.snapToTargetPose();
        }
      }
    } else {
      this.solver = null;
      this.boundMeshes = 0;
    }

    return { hasSkinnedMesh: this.hasRiggedAvatar, boneCount: this.boneCount };
  }

  public bindGarment(garmentGroup: THREE.Object3D): void {
    this.garmentRoot = garmentGroup;
    this.isAlignedToAvatar = false;
    this.rebindGarmentIfReady();
  }

  private rebindGarmentIfReady(): void {
    if (!this.hasRiggedAvatar || !this.solver || !this.avatarRoot || !this.garmentRoot) {
      this.boundMeshes = 0;
      return;
    }

    let meshCount = 0;
    this.garmentRoot.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) meshCount += 1;
    });
    this.boundMeshes = meshCount;

    if (!this.isAlignedToAvatar) {
      alignGarmentToAvatarFrame(this.avatarRoot, this.garmentRoot);
      this.isAlignedToAvatar = true;
    }

    this.solver.bindGarment(this.garmentRoot);
    this.solver.setFabric(FABRIC_PROFILES[this.fabricKey]?.solverProfileId || 'waffle_knit_240');
    this.applyCoupledArmPose(this.armElevationDeg);
    this.solver.snapToTargetPose();
    for (let i = 0; i < 6; i++) {
      this.solver.step(1 / 60);
    }
  }

  private applyCoupledArmPose(deg: number): void {
    if (!this.solver) return;
    const clamped = Math.max(0, Math.min(90, deg));
    this.solver.setTargetPose({
      shoulderElevL: clamped,
      shoulderElevR: clamped,
      clavicleLift: Math.round(clamped * 0.16),
      elbowFlexL: Math.round(clamped * 0.12),
      elbowFlexR: Math.round(clamped * 0.12),
    });
  }

  public setArmElevation(angleDegrees: number): void {
    this.armElevationDeg = Math.max(0, Math.min(90, angleDegrees || 0));
    if (!this.hasRiggedAvatar || !this.solver) return;
    this.applyCoupledArmPose(this.armElevationDeg);
    if (this.boundMeshes === 0) {
      this.solver.snapToTargetPose();
    }
  }

  public setFabricProfile(profileName: string): void {
    const key = FABRIC_PROFILES[profileName] ? profileName : 'knit';
    this.fabricKey = key;
    if (this.solver) {
      this.solver.setFabric(FABRIC_PROFILES[key].solverProfileId);
    }
  }

  public step(dtSec = 1 / 60): void {
    if (!this.hasRiggedAvatar || !this.solver || this.boundMeshes === 0) return;
    this.solver.step(Math.min(0.033, Math.max(1 / 120, dtSec)));
  }

  public isRiggedPhysicsActive(): boolean {
    return this.hasRiggedAvatar && Boolean(this.solver) && this.boundMeshes > 0;
  }

  public getCapabilities(): SimulatorCapabilities {
    if (!this.hasRiggedAvatar || !this.solver) {
      return {
        hasRiggedAvatar: false,
        boneCount: this.boneCount,
        boundMeshes: 0,
        solverMode: 'unrigged-static',
        statusNote: 'Static unrigged avatar mesh: skeletal articulation and sleeve cloth simulation unavailable.',
        strainSummary: null,
      };
    }
    const metrics = this.solver.getMetrics();
    return {
      hasRiggedAvatar: true,
      boneCount: this.boneCount,
      boundMeshes: this.boundMeshes,
      solverMode: 'welded-xpbd-rigged',
      statusNote: `Rigged Anny (${this.boneCount} bones) + ${this.boundMeshes}-panel welded XPBD cloth simulation active.`,
      strainSummary: metrics.strainSummary || null,
    };
  }
}
