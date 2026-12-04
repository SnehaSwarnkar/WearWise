/**
 * WearWise Phase 10.4 — Hybrid Anatomical Collision System
 * ========================================================
 * Combines:
 * 1. Live bone-driven anatomical capsule hierarchy (waist, chest L/R, neck,
 *    clavicle/deltoid L/R, upperarm L/R, forearm L/R) to prevent tunneling.
 * 2. CPU-skinned upper-body Anny triangle mesh + flat 3D spatial hash
 *    broad-phase for accurate pectoral, shoulder, axillary, back & neck contact.
 * 3. Zero-allocation typed-array reuse for 60 FPS browser execution.
 */

import * as THREE from 'three';

export interface CapsuleCollider {
  name: string;
  a: THREE.Vector3;
  b: THREE.Vector3;
  radius: number;
}

export interface PenetrationReport {
  totalParticles: number;
  penetratingCount: number;
  maxPenetrationMm: number;
  meanPenetrationMm: number;
}

export interface CollisionStepStats {
  capsuleCorrections: number;
  meshCorrections: number;
  tunnelingIncidents: number;
  collisionTimeMs: number;
}

const TABLE_SIZE = 16384; // Power of 2 for fast bitmasking with low collision
const CELL_SIZE = 0.055; // 5.5 cm spatial hash cell

export interface SkinJointAnchors {
  restBoneWorldInv: THREE.Matrix4[];
  restJointWorld: THREE.Vector3[];
  restJointLocal: THREE.Vector3[];
  useSkinJointAnchor: Uint8Array;
  boneIndexMap: Map<THREE.Bone, number>;
}

const JOINT_SEAM_SPEC: Record<string, string[]> = {
  neck01: ['spine01'],
  'upperarm01.L': ['shoulder01.L', 'clavicle.L', 'spine01', 'spine02'],
  'upperarm01.R': ['shoulder01.R', 'clavicle.R', 'spine01', 'spine02'],
  'lowerarm01.L': ['upperarm02.L', 'upperarm01.L'],
  'lowerarm01.R': ['upperarm02.R', 'upperarm01.R'],
  'wrist.L': ['lowerarm02.L', 'lowerarm01.L'],
  'wrist.R': ['lowerarm02.R', 'lowerarm01.R'],
};

const JOINT_SEAM_SPEC_NORMALIZED = new Map<string, string[]>(
  Object.entries(JOINT_SEAM_SPEC).map(([k, v]) => [k.replace(/\./g, ''), v])
);

/**
 * Computes skin-weighted anatomical joint seam centers (and local offsets in
 * each bone's frame) for any SkinnedMesh at bind pose. Used by both
 * AnatomicalCollider and runtime bone-pivot retargeting so offset-pivot GLBs
 * rotate around visible joints without modifying assets on disk.
 */
export function computeSkinWeightedJointAnchors(skMesh: THREE.SkinnedMesh): SkinJointAnchors {
  skMesh.updateMatrixWorld(true);
  const skel = skMesh.skeleton;
  const bones = skel.bones;
  const nBones = bones.length;
  const boneIndexMap = new Map<THREE.Bone, number>();
  const restBoneWorldInv: THREE.Matrix4[] = new Array(nBones);
  const restJointWorld: THREE.Vector3[] = new Array(nBones);
  const restJointLocal: THREE.Vector3[] = new Array(nBones);
  const useSkinJointAnchor = new Uint8Array(nBones);

  const sums = Array.from({ length: nBones }, () => [0, 0, 0, 0]);
  const pos = skMesh.geometry.attributes.position;
  const jnt = skMesh.geometry.attributes.skinIndex;
  const wgt = skMesh.geometry.attributes.skinWeight;
  const vW = new THREE.Vector3();

  const boneIdxByName = new Map<string, number>();
  for (let bi = 0; bi < nBones; bi++) {
    boneIdxByName.set(bones[bi].name, bi);
    boneIdxByName.set(bones[bi].name.replace(/\./g, ''), bi);
  }

  const seamSums = new Map<number, [number, number, number, number]>();
  const seamLookup = new Map<number, Set<number>>();
  for (let bi = 0; bi < nBones; bi++) {
    const bone = bones[bi];
    const specNames = JOINT_SEAM_SPEC[bone.name] ?? JOINT_SEAM_SPEC_NORMALIZED.get(bone.name.replace(/\./g, ''));
    const pSet = new Set<number>();
    if (specNames) {
      for (const pn of specNames) {
        const pi = boneIdxByName.get(pn) ?? boneIdxByName.get(pn.replace(/\./g, ''));
        if (pi !== undefined) pSet.add(pi);
      }
    } else if (bone.parent && (bone.parent as THREE.Bone).isBone) {
      const pi = boneIdxByName.get(bone.parent.name);
      if (pi !== undefined) pSet.add(pi);
    }
    if (pSet.size > 0) {
      seamLookup.set(bi, pSet);
      seamSums.set(bi, [0, 0, 0, 0]);
    }
  }

  if (pos && jnt && wgt) {
    for (let i = 0; i < pos.count; i++) {
      vW.fromBufferAttribute(pos, i).applyMatrix4(skMesh.matrixWorld);
      const jBase = i * 4;
      for (let k = 0; k < 4; k++) {
        const w = wgt.array[jBase + k];
        if (w <= 0.05) continue;
        const bi = jnt.array[jBase + k];
        if (bi >= 0 && bi < nBones) {
          sums[bi][0] += vW.x * w;
          sums[bi][1] += vW.y * w;
          sums[bi][2] += vW.z * w;
          sums[bi][3] += w;
        }
      }
      if (seamLookup.size > 0) {
        for (const [bi, pSet] of seamLookup.entries()) {
          let wb = 0;
          let wp = 0;
          for (let k = 0; k < 4; k++) {
            const j = jnt.array[jBase + k];
            const w = wgt.array[jBase + k];
            if (j === bi) wb += w;
            else if (pSet.has(j)) wp += w;
          }
          const wt = Math.min(wb, wp);
          if (wt > 0.05) {
            const s = seamSums.get(bi)!;
            s[0] += vW.x * wt;
            s[1] += vW.y * wt;
            s[2] += vW.z * wt;
            s[3] += wt;
          }
        }
      }
    }
  }

  const originW = new THREE.Vector3();
  for (let bi = 0; bi < nBones; bi++) {
    const bone = bones[bi];
    boneIndexMap.set(bone, bi);
    bone.getWorldPosition(originW);
    restBoneWorldInv[bi] = bone.matrixWorld.clone().invert();
    const ss = seamSums.get(bi);
    const [sx, sy, sz, sw] = ss && ss[3] > 0 ? ss : sums[bi];
    if (sw > 0) {
      const anchor = new THREE.Vector3(sx / sw, sy / sw, sz / sw);
      restJointWorld[bi] = anchor;
      useSkinJointAnchor[bi] = originW.distanceTo(anchor) > 0.14 ? 1 : 0;
    } else {
      restJointWorld[bi] = originW.clone();
      useSkinJointAnchor[bi] = 0;
    }
    restJointLocal[bi] = restJointWorld[bi].clone().applyMatrix4(restBoneWorldInv[bi]);
  }

  return {
    restBoneWorldInv,
    restJointWorld,
    restJointLocal,
    useSkinJointAnchor,
    boneIndexMap,
  };
}

export class AnatomicalCollider {
  private skeleton: THREE.Skeleton | null = null;
  private skinnedMesh: THREE.SkinnedMesh | null = null;
  private bindMatrix = new THREE.Matrix4();
  private bindMatrixInverse = new THREE.Matrix4();
  private postSkinMatrix = new THREE.Matrix4();
  private hasPostSkinTransform = false;

  private restBoneWorldInv: THREE.Matrix4[] = [];
  private restJointWorld: THREE.Vector3[] = [];
  private useSkinJointAnchor: Uint8Array = new Uint8Array(0);
  private boneIndexMap = new Map<THREE.Bone, number>();
  private tmpJointMat = new THREE.Matrix4();
  private restWidthScale = 1.0;
  private isOffsetArmRig = false;
  private restElbowAnchorL = new THREE.Vector3();
  private restElbowAnchorR = new THREE.Vector3();
  private bUpperLIdx = -1;
  private bUpperRIdx = -1;

  // Bone references for anatomical capsules
  private bPelvisL: THREE.Bone | null = null;
  private bPelvisR: THREE.Bone | null = null;
  private bThighL: THREE.Bone | null = null;
  private bThighR: THREE.Bone | null = null;
  private bSpine05: THREE.Bone | null = null;
  private bSpine03: THREE.Bone | null = null;
  private bSpine02: THREE.Bone | null = null;
  private bSpine01: THREE.Bone | null = null;
  private bNeck01: THREE.Bone | null = null;
  private bNeck03: THREE.Bone | null = null;
  private bClavL: THREE.Bone | null = null;
  private bClavR: THREE.Bone | null = null;
  private bShoulderL: THREE.Bone | null = null;
  private bShoulderR: THREE.Bone | null = null;
  private bUpperL: THREE.Bone | null = null;
  private bUpperR: THREE.Bone | null = null;
  private bLowerL: THREE.Bone | null = null;
  private bLowerR: THREE.Bone | null = null;
  private bWristL: THREE.Bone | null = null;
  private bWristR: THREE.Bone | null = null;

  private capsules: CapsuleCollider[] = [];

  // Upper-body skinned mesh subset for narrow-phase triangle collision
  private upperVertCount = 0;
  private upperTriCount = 0;
  private maxAvatarY = 1.56;
  private restPos!: Float32Array;
  private skinJoints!: Uint16Array;
  private skinWeights!: Float32Array;
  private skinnedPos!: Float32Array;
  private triIndices!: Uint32Array;
  private triNormals!: Float32Array;
  private triMinX!: Float32Array;
  private triMinY!: Float32Array;
  private triMinZ!: Float32Array;
  private triMaxX!: Float32Array;
  private triMaxY!: Float32Array;
  private triMaxZ!: Float32Array;

  // Flat spatial hash (head[hash] -> entryIdx, next[entryIdx], triId[entryIdx])
  private hashHead = new Int32Array(TABLE_SIZE);
  private entryTri = new Int32Array(131072);
  private entryNext = new Int32Array(131072);
  private entryCount = 0;

  private ensureEntryCapacity(required: number): void {
    if (required <= this.entryTri.length) return;
    let newCap = this.entryTri.length * 2;
    while (newCap < required) newCap *= 2;
    const nextTri = new Int32Array(newCap);
    nextTri.set(this.entryTri);
    const nextLinks = new Int32Array(newCap);
    nextLinks.set(this.entryNext);
    this.entryTri = nextTri;
    this.entryNext = nextLinks;
  }
  private triVisited = new Uint32Array(0);
  private visitStamp = 1;

  private tmpA = new THREE.Vector3();
  private tmpB = new THREE.Vector3();
  private tmpC = new THREE.Vector3();
  private tmpD = new THREE.Vector3();
  private tmpSpine = new THREE.Vector3();
  private tmpNeck = new THREE.Vector3();
  private closestSample = { found: false, signedDist: 0, nx: 0, ny: 0, nz: 0 };

  public bind(skMesh: THREE.SkinnedMesh): void {
    this.skinnedMesh = skMesh;
    this.skeleton = skMesh.skeleton;
    skMesh.updateMatrixWorld(true);
    this.bindMatrix.copy(skMesh.bindMatrix);
    this.bindMatrixInverse.copy(skMesh.bindMatrixInverse);
    this.postSkinMatrix.multiplyMatrices(skMesh.matrixWorld, this.bindMatrixInverse);
    this.hasPostSkinTransform = !this.isNearlyIdentity(this.postSkinMatrix);

    const findBone = (name: string) => {
      const clean = name.replace(/\./g, '');
      return this.skeleton!.bones.find((b) => b.name === name || b.name === clean) || null;
    };

    this.bPelvisL = findBone('pelvis.L');
    this.bPelvisR = findBone('pelvis.R');
    this.bThighL = findBone('thigh01.L');
    this.bThighR = findBone('thigh01.R');
    this.bSpine05 = findBone('spine05');
    this.bSpine03 = findBone('spine03');
    this.bSpine02 = findBone('spine02');
    this.bSpine01 = findBone('spine01');
    this.bNeck01 = findBone('neck01');
    this.bNeck03 = findBone('neck03');
    this.bClavL = findBone('clavicle.L');
    this.bClavR = findBone('clavicle.R');
    this.bShoulderL = findBone('shoulder01.L');
    this.bShoulderR = findBone('shoulder01.R');
    this.bUpperL = findBone('upperarm01.L');
    this.bUpperR = findBone('upperarm01.R');
    this.bLowerL = findBone('lowerarm01.L');
    this.bLowerR = findBone('lowerarm01.R');
    this.bWristL = findBone('wrist.L');
    this.bWristR = findBone('wrist.R');

    this.initBoneJointAnchors(skMesh);
    this.initUpperBodyMesh(skMesh);
    // Measure restWidthScale from upperarm01 weighted centroids (deltoid breadth) rather than medial seam rings
    // so capsule radii match true arm/shoulder girth across both standard and offset-pivot rigs.
    let restShoulderSpan = 0.36;
    if (this.bUpperL && this.bUpperR) {
      const idxL = this.boneIndexMap.get(this.bUpperL);
      const idxR = this.boneIndexMap.get(this.bUpperR);
      if (idxL !== undefined && idxR !== undefined && this.isOffsetArmRig) {
        // Estimate outer deltoid breadth from upper-arm skin centroid spacing
        restShoulderSpan = Math.max(0.35, this.restJointWorld[idxL].distanceTo(this.restJointWorld[idxR]) * 1.21);
      } else {
        this.getJointWorldPos(this.bUpperL, this.tmpA);
        this.getJointWorldPos(this.bUpperR, this.tmpB);
        restShoulderSpan = Math.max(0.24, this.tmpA.distanceTo(this.tmpB));
      }
    }
    this.restWidthScale = Math.max(0.76, Math.min(1.30, restShoulderSpan / 0.36));
    this.bUpperLIdx = this.bUpperL ? (this.boneIndexMap.get(this.bUpperL) ?? -1) : -1;
    this.bUpperRIdx = this.bUpperR ? (this.boneIndexMap.get(this.bUpperR) ?? -1) : -1;
    const lowerLIdx = this.bLowerL ? (this.boneIndexMap.get(this.bLowerL) ?? -1) : -1;
    const lowerRIdx = this.bLowerR ? (this.boneIndexMap.get(this.bLowerR) ?? -1) : -1;
    this.isOffsetArmRig =
      (this.bUpperLIdx >= 0 && this.useSkinJointAnchor[this.bUpperLIdx] === 1) ||
      (lowerLIdx >= 0 && this.useSkinJointAnchor[lowerLIdx] === 1);
    if (this.isOffsetArmRig) {
      let span = 0.36;
      if (this.bUpperLIdx >= 0 && this.bUpperRIdx >= 0) {
        span = Math.max(0.30, this.restJointWorld[this.bUpperLIdx].distanceTo(this.restJointWorld[this.bUpperRIdx]));
      }
      this.restWidthScale = Math.max(0.92, Math.min(1.30, span / 0.34));
    }
    if (this.bUpperL && this.bLowerL) {
      this.getJointWorldPos(this.bUpperL, this.tmpA);
      this.getJointWorldPos(this.bLowerL, this.tmpB);
      this.restElbowAnchorL.copy(this.tmpA).lerp(this.tmpB, this.isOffsetArmRig ? 0.92 : 1.0);
    }
    if (this.bUpperR && this.bLowerR) {
      this.getJointWorldPos(this.bUpperR, this.tmpA);
      this.getJointWorldPos(this.bLowerR, this.tmpB);
      this.restElbowAnchorR.copy(this.tmpA).lerp(this.tmpB, this.isOffsetArmRig ? 0.92 : 1.0);
    }
    this.updatePoseGeometry();
  }

  private isNearlyIdentity(m: THREE.Matrix4): boolean {
    const e = m.elements;
    const id = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    for (let i = 0; i < 16; i++) {
      if (Math.abs(e[i] - id[i]) > 1e-5) return false;
    }
    return true;
  }

  private initBoneJointAnchors(skMesh: THREE.SkinnedMesh): void {
    const anchors = computeSkinWeightedJointAnchors(skMesh);
    this.boneIndexMap = anchors.boneIndexMap;
    this.restBoneWorldInv = anchors.restBoneWorldInv;
    this.restJointWorld = anchors.restJointWorld;
    this.useSkinJointAnchor = anchors.useSkinJointAnchor;
  }

  /**
   * Returns live posed world position for a bone's anatomical joint center.
   * For offset-pivot rigs, transports the skin-weighted rest landmark by bone.matrixWorld * restBoneInv.
   */
  public getJointWorldPos(bone: THREE.Bone | null, out: THREE.Vector3): THREE.Vector3 {
    if (!bone) return out.set(0, 0, 0);
    const bi = this.boneIndexMap.get(bone);
    if (bi !== undefined && this.useSkinJointAnchor[bi]) {
      this.tmpJointMat.multiplyMatrices(bone.matrixWorld, this.restBoneWorldInv[bi]);
      return out.copy(this.restJointWorld[bi]).applyMatrix4(this.tmpJointMat);
    }
    return bone.getWorldPosition(out);
  }

  public getJointWorldPosByName(boneName: string, out: THREE.Vector3): boolean {
    if (!this.skeleton) return false;
    const clean = boneName.replace(/\./g, '');
    const bone = this.skeleton.bones.find((b) => b.name === boneName || b.name === clean) || null;
    if (!bone) return false;
    this.getJointWorldPos(bone, out);
    return true;
  }

  private initUpperBodyMesh(skMesh: THREE.SkinnedMesh): void {
    const geom = skMesh.geometry;
    const pos = geom.attributes.position;
    const jnt = geom.attributes.skinIndex;
    const wgt = geom.attributes.skinWeight;
    const idx = geom.index;
    if (!pos || !jnt || !wgt || !idx) return;

    const hasBind = !this.isNearlyIdentity(this.bindMatrix);
    const vWorld = new THREE.Vector3();
    const vBound = new THREE.Vector3();

    const totalV = pos.count;
    let maxY = -Infinity;
    for (let i = 0; i < totalV; i++) {
      vWorld.fromBufferAttribute(pos, i).applyMatrix4(skMesh.matrixWorld);
      if (vWorld.y > maxY) maxY = vWorld.y;
    }
    if (!Number.isFinite(maxY) || maxY <= 0.1) maxY = 1.56;
    this.maxAvatarY = maxY;
    const minKeepY = maxY * 0.34; // Include thighs/pelvis/hem cleanly for boxy & longer tops
    const maxKeepY = maxY * 0.94;
    const maxKeepX = Math.max(0.55, maxY * 0.52);
    const oldToNew = new Int32Array(totalV).fill(-1);
    const keepVerts: number[] = [];

    // Filter to garment-relevant upper-body vertices in world coordinates scaled to avatar stature
    for (let i = 0; i < totalV; i++) {
      vWorld.fromBufferAttribute(pos, i).applyMatrix4(skMesh.matrixWorld);
      if (vWorld.y >= minKeepY && vWorld.y <= maxKeepY && Math.abs(vWorld.x) <= maxKeepX) {
        oldToNew[i] = keepVerts.length;
        keepVerts.push(i);
      }
    }

    this.upperVertCount = keepVerts.length;
    this.restPos = new Float32Array(this.upperVertCount * 3);
    this.skinnedPos = new Float32Array(this.upperVertCount * 3);
    this.skinJoints = new Uint16Array(this.upperVertCount * 4);
    this.skinWeights = new Float32Array(this.upperVertCount * 4);

    for (let ni = 0; ni < this.upperVertCount; ni++) {
      const oi = keepVerts[ni];
      if (hasBind) {
        vBound.fromBufferAttribute(pos, oi).applyMatrix4(this.bindMatrix);
        this.restPos[ni * 3] = vBound.x;
        this.restPos[ni * 3 + 1] = vBound.y;
        this.restPos[ni * 3 + 2] = vBound.z;
      } else {
        this.restPos[ni * 3] = pos.getX(oi);
        this.restPos[ni * 3 + 1] = pos.getY(oi);
        this.restPos[ni * 3 + 2] = pos.getZ(oi);
      }

      this.skinJoints[ni * 4] = jnt.getX(oi);
      this.skinJoints[ni * 4 + 1] = jnt.getY(oi);
      this.skinJoints[ni * 4 + 2] = jnt.getZ(oi);
      this.skinJoints[ni * 4 + 3] = jnt.getW(oi);

      this.skinWeights[ni * 4] = wgt.getX(oi);
      this.skinWeights[ni * 4 + 1] = wgt.getY(oi);
      this.skinWeights[ni * 4 + 2] = wgt.getZ(oi);
      this.skinWeights[ni * 4 + 3] = wgt.getW(oi);
    }

    const tris: number[] = [];
    const arr = idx.array;
    for (let f = 0; f < arr.length; f += 3) {
      const a = oldToNew[arr[f]];
      const b = oldToNew[arr[f + 1]];
      const c = oldToNew[arr[f + 2]];
      if (a >= 0 && b >= 0 && c >= 0) {
        tris.push(a, b, c);
      }
    }

    this.upperTriCount = tris.length / 3;
    this.triIndices = new Uint32Array(tris);
    this.triNormals = new Float32Array(this.upperTriCount * 3);
    this.triMinX = new Float32Array(this.upperTriCount);
    this.triMinY = new Float32Array(this.upperTriCount);
    this.triMinZ = new Float32Array(this.upperTriCount);
    this.triMaxX = new Float32Array(this.upperTriCount);
    this.triMaxY = new Float32Array(this.upperTriCount);
    this.triMaxZ = new Float32Array(this.upperTriCount);
    this.triVisited = new Uint32Array(this.upperTriCount);
  }

  public updatePoseGeometry(): void {
    if (!this.skeleton) return;
    if (this.skinnedMesh) {
      this.postSkinMatrix.multiplyMatrices(this.skinnedMesh.matrixWorld, this.bindMatrixInverse);
      this.hasPostSkinTransform = !this.isNearlyIdentity(this.postSkinMatrix);
    }
    this.skeleton.update();
    this.updateCapsules();
    this.updateSkinnedTrianglesAndHash();
  }

  private updateCapsules(): void {
    const cols: CapsuleCollider[] = [];
    const heightScale = Math.max(0.80, Math.min(1.25, this.maxAvatarY / 1.68));
    const widthScale = this.restWidthScale;

    const pushCap = (name: string, b1: THREE.Bone | null, b2: THREE.Bone | null, radius: number, zOff = 0) => {
      if (!b1 || !b2) return;
      const a = new THREE.Vector3();
      const b = new THREE.Vector3();
      this.getJointWorldPos(b1, a);
      this.getJointWorldPos(b2, b);
      if (zOff !== 0) {
        a.z += zOff;
        b.z += zOff;
      }
      cols.push({ name, a, b, radius });
    };

    // Inner anti-tunneling capsule cores (scaled to avatar stature & torso breadth; exact surface handled by skinned mesh)
    if (this.bPelvisL && this.bPelvisR) {
      this.getJointWorldPos(this.bPelvisL, this.tmpA);
      this.getJointWorldPos(this.bPelvisR, this.tmpB);
      this.tmpA.y += 0.02 * heightScale;
      this.tmpB.y += 0.02 * heightScale;
      this.tmpA.z += 0.015 * heightScale;
      this.tmpB.z += 0.015 * heightScale;
      cols.push({ name: 'pelvis_hip', a: this.tmpA.clone(), b: this.tmpB.clone(), radius: 0.105 * widthScale });
    }
    if (this.bPelvisL) {
      this.getJointWorldPos(this.bPelvisL, this.tmpA);
      if (this.bThighL) {
        this.getJointWorldPos(this.bThighL, this.tmpB);
      } else {
        this.tmpB.copy(this.tmpA);
        this.tmpB.y -= 0.14 * heightScale;
      }
      this.tmpA.z += 0.02 * heightScale;
      this.tmpB.z += 0.02 * heightScale;
      cols.push({ name: 'hip_thigh_L', a: this.tmpA.clone(), b: this.tmpB.clone(), radius: 0.098 * widthScale });
    }
    if (this.bPelvisR) {
      this.getJointWorldPos(this.bPelvisR, this.tmpA);
      if (this.bThighR) {
        this.getJointWorldPos(this.bThighR, this.tmpB);
      } else {
        this.tmpB.copy(this.tmpA);
        this.tmpB.y -= 0.14 * heightScale;
      }
      this.tmpA.z += 0.02 * heightScale;
      this.tmpB.z += 0.02 * heightScale;
      cols.push({ name: 'hip_thigh_R', a: this.tmpA.clone(), b: this.tmpB.clone(), radius: 0.098 * widthScale });
    }
    pushCap('waist_spine', this.bSpine05, this.bSpine03, 0.094 * widthScale, 0.018 * heightScale);
    pushCap('mid_torso', this.bSpine03, this.bSpine01, 0.102 * widthScale, 0.022 * heightScale);
    pushCap('neck', this.bNeck01, this.bNeck03, 0.044 * widthScale, 0.0);

    // Pectoral / upper-chest inner cores
    if (this.bSpine02 && this.bClavL && this.bShoulderL) {
      this.getJointWorldPos(this.bSpine02, this.tmpA);
      this.getJointWorldPos(this.bShoulderL, this.tmpB);
      this.tmpA.x += 0.045 * widthScale;
      this.tmpA.z += 0.026 * heightScale;
      this.tmpB.x -= 0.022 * widthScale;
      this.tmpB.y -= 0.055 * heightScale;
      this.tmpB.z += 0.022 * heightScale;
      cols.push({ name: 'chest_L', a: this.tmpA.clone(), b: this.tmpB.clone(), radius: 0.068 * widthScale });
    }
    if (this.bSpine02 && this.bClavR && this.bShoulderR) {
      this.getJointWorldPos(this.bSpine02, this.tmpA);
      this.getJointWorldPos(this.bShoulderR, this.tmpB);
      this.tmpA.x -= 0.045 * widthScale;
      this.tmpA.z += 0.026 * heightScale;
      this.tmpB.x += 0.022 * widthScale;
      this.tmpB.y -= 0.055 * heightScale;
      this.tmpB.z += 0.022 * heightScale;
      cols.push({ name: 'chest_R', a: this.tmpA.clone(), b: this.tmpB.clone(), radius: 0.068 * widthScale });
    }

    // Deltoid / shoulder, elbow & arm inner cores
    pushCap('deltoid_L', this.bShoulderL, this.bUpperL, 0.052 * widthScale);
    pushCap('deltoid_R', this.bShoulderR, this.bUpperR, 0.052 * widthScale);

    // For offset-pivot rigs, drive the distal upper-arm elbow anchor by upperarm01 so humerus capsules
    // stay aligned with the real upper-arm skin even when lowerarm01 has a displaced pivot origin.
    const pushUpperArmCap = (
      name: string,
      bUp: THREE.Bone | null,
      bUpIdx: number,
      restElbow: THREE.Vector3,
      bLo: THREE.Bone | null
    ) => {
      if (!bUp || !bLo) return;
      const a = new THREE.Vector3();
      const b = new THREE.Vector3();
      this.getJointWorldPos(bUp, a);
      if (this.isOffsetArmRig && bUpIdx >= 0) {
        this.tmpJointMat.multiplyMatrices(bUp.matrixWorld, this.restBoneWorldInv[bUpIdx]);
        b.copy(restElbow).applyMatrix4(this.tmpJointMat);
      } else {
        this.getJointWorldPos(bLo, b);
      }
      cols.push({ name, a, b, radius: (this.isOffsetArmRig ? 0.048 : 0.044) * widthScale });
    };
    pushUpperArmCap('upperarm_L', this.bUpperL, this.bUpperLIdx, this.restElbowAnchorL, this.bLowerL);
    pushUpperArmCap('upperarm_R', this.bUpperR, this.bUpperRIdx, this.restElbowAnchorR, this.bLowerR);
    pushCap('forearm_L', this.bLowerL, this.bWristL, 0.038 * widthScale);
    pushCap('forearm_R', this.bLowerR, this.bWristR, 0.038 * widthScale);

    const pushJointCap = (
      name: string,
      bUpper: THREE.Bone | null,
      bLower: THREE.Bone | null,
      bWrist: THREE.Bone | null
    ) => {
      if (!bLower) return;
      const pLo = new THREE.Vector3();
      this.getJointWorldPos(bLower, pLo);
      const pA = pLo.clone();
      const pB = pLo.clone();
      if (bUpper) {
        const pUp = new THREE.Vector3();
        this.getJointWorldPos(bUpper, pUp);
        const dUp = pUp.sub(pLo);
        if (dUp.lengthSq() > 1e-6) pA.addScaledVector(dUp.normalize(), 0.018 * heightScale);
      }
      if (bWrist) {
        const pWr = new THREE.Vector3();
        this.getJointWorldPos(bWrist, pWr);
        const dWr = pWr.sub(pLo);
        const len = dWr.length();
        if (len > 1e-4) {
          const dir = dWr.multiplyScalar(1 / len);
          pB.addScaledVector(dir, 0.030 * heightScale);
          // Distal wrist/hand guard when elbows flex across the torso/sleeves
          const pHandA = pLo.clone().addScaledVector(dir, len);
          const pHandB = pHandA.clone().addScaledVector(dir, 0.075 * heightScale);
          cols.push({ name: name.replace('elbow_', 'hand_'), a: pHandA, b: pHandB, radius: 0.030 * widthScale });
        }
      }
      cols.push({ name, a: pA, b: pB, radius: 0.044 * widthScale });
    };
    pushJointCap('elbow_L', this.bUpperL, this.bLowerL, this.bWristL);
    pushJointCap('elbow_R', this.bUpperR, this.bLowerR, this.bWristR);

    this.capsules = cols;
  }

  private updateSkinnedTrianglesAndHash(): void {
    if (!this.skeleton || this.upperVertCount === 0) return;
    const bm = this.skeleton.boneMatrices;
    if (!bm) return;

    const ps = this.hasPostSkinTransform ? this.postSkinMatrix.elements : null;

    // CPU Linear Blend Skinning for upper-body vertices matching SkinnedMesh.applyBoneTransform + matrixWorld
    for (let i = 0; i < this.upperVertCount; i++) {
      const ix = i * 3;
      const rx = this.restPos[ix];
      const ry = this.restPos[ix + 1];
      const rz = this.restPos[ix + 2];

      let sx = 0;
      let sy = 0;
      let sz = 0;
      const jBase = i * 4;
      for (let k = 0; k < 4; k++) {
        const w = this.skinWeights[jBase + k];
        if (w <= 0) continue;
        const mOff = this.skinJoints[jBase + k] * 16;
        const tx = bm[mOff] * rx + bm[mOff + 4] * ry + bm[mOff + 8] * rz + bm[mOff + 12];
        const ty = bm[mOff + 1] * rx + bm[mOff + 5] * ry + bm[mOff + 9] * rz + bm[mOff + 13];
        const tz = bm[mOff + 2] * rx + bm[mOff + 6] * ry + bm[mOff + 10] * rz + bm[mOff + 14];
        sx += tx * w;
        sy += ty * w;
        sz += tz * w;
      }
      if (ps) {
        this.skinnedPos[ix] = ps[0] * sx + ps[4] * sy + ps[8] * sz + ps[12];
        this.skinnedPos[ix + 1] = ps[1] * sx + ps[5] * sy + ps[9] * sz + ps[13];
        this.skinnedPos[ix + 2] = ps[2] * sx + ps[6] * sy + ps[10] * sz + ps[14];
      } else {
        this.skinnedPos[ix] = sx;
        this.skinnedPos[ix + 1] = sy;
        this.skinnedPos[ix + 2] = sz;
      }
    }

    // Build flat spatial hash for upper-body triangles (36 mm AABB pad covers near-surface folds fast)
    this.hashHead.fill(-1);
    this.entryCount = 0;
    const pad = 0.036;

    for (let t = 0; t < this.upperTriCount; t++) {
      const i0 = this.triIndices[t * 3] * 3;
      const i1 = this.triIndices[t * 3 + 1] * 3;
      const i2 = this.triIndices[t * 3 + 2] * 3;

      const ax = this.skinnedPos[i0], ay = this.skinnedPos[i0 + 1], az = this.skinnedPos[i0 + 2];
      const bx = this.skinnedPos[i1], by = this.skinnedPos[i1 + 1], bz = this.skinnedPos[i1 + 2];
      const cx = this.skinnedPos[i2], cy = this.skinnedPos[i2 + 1], cz = this.skinnedPos[i2 + 2];

      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const nLen = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (nLen > 1e-8) {
        nx /= nLen;
        ny /= nLen;
        nz /= nLen;
      }
      this.triNormals[t * 3] = nx;
      this.triNormals[t * 3 + 1] = ny;
      this.triNormals[t * 3 + 2] = nz;

      const minX = Math.min(ax, bx, cx) - pad;
      const minY = Math.min(ay, by, cy) - pad;
      const minZ = Math.min(az, bz, cz) - pad;
      const maxX = Math.max(ax, bx, cx) + pad;
      const maxY = Math.max(ay, by, cy) + pad;
      const maxZ = Math.max(az, bz, cz) + pad;

      this.triMinX[t] = minX; this.triMinY[t] = minY; this.triMinZ[t] = minZ;
      this.triMaxX[t] = maxX; this.triMaxY[t] = maxY; this.triMaxZ[t] = maxZ;

      const x0 = Math.floor(minX / CELL_SIZE), x1 = Math.floor(maxX / CELL_SIZE);
      const y0 = Math.floor(minY / CELL_SIZE), y1 = Math.floor(maxY / CELL_SIZE);
      const z0 = Math.floor(minZ / CELL_SIZE), z1 = Math.floor(maxZ / CELL_SIZE);

      for (let gx = x0; gx <= x1; gx++) {
        for (let gy = y0; gy <= y1; gy++) {
          for (let gz = z0; gz <= z1; gz++) {
            if (this.entryCount >= this.entryTri.length) {
              this.ensureEntryCapacity(this.entryCount + 1);
            }
            const h = ((gx * 73856093) ^ (gy * 19349663) ^ (gz * 83492791)) & (TABLE_SIZE - 1);
            const e = this.entryCount++;
            this.entryTri[e] = t;
            this.entryNext[e] = this.hashHead[h];
            this.hashHead[h] = e;
          }
        }
      }
    }
  }

  private closestPointOnTri(
    px: number, py: number, pz: number,
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    out: THREE.Vector3
  ): void {
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const apx = px - ax, apy = py - ay, apz = pz - az;

    const d1 = abx * apx + aby * apy + abz * apz;
    const d2 = acx * apx + acy * apy + acz * apz;
    if (d1 <= 0 && d2 <= 0) { out.set(ax, ay, az); return; }

    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { out.set(bx, by, bz); return; }

    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) {
      const v = d1 / (d1 - d3);
      out.set(ax + abx * v, ay + aby * v, az + abz * v);
      return;
    }

    const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
    const d5 = abx * cpx + aby * cpy + abz * cpz;
    const d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) { out.set(cx, cy, cz); return; }

    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) {
      const w = d2 / (d2 - d6);
      out.set(ax + acx * w, ay + acy * w, az + acz * w);
      return;
    }

    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
      const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
      out.set(bx + (cx - bx) * w, by + (cy - by) * w, bz + (cz - bz) * w);
      return;
    }

    const denom = 1.0 / (va + vb + vc);
    const v = vb * denom;
    const w = vc * denom;
    out.set(ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w);
  }

  /** Query Euclidean-closest upper-body skin triangle with edge/crease normal blending into this.closestSample. */
  private queryClosestUpperTri(px: number, py: number, pz: number, maxDistM: number): void {
    const sample = this.closestSample;
    sample.found = false;
    const gx = Math.floor(px / CELL_SIZE);
    const gy = Math.floor(py / CELL_SIZE);
    const gz = Math.floor(pz / CELL_SIZE);
    const h = ((gx * 73856093) ^ (gy * 19349663) ^ (gz * 83492791)) & (TABLE_SIZE - 1);

    let e = this.hashHead[h];
    const stamp = ++this.visitStamp;
    if (stamp === 0xffffffff) {
      this.triVisited.fill(0);
      this.visitStamp = 1;
    }

    const maxDist2 = maxDistM * maxDistM;
    let minDist2 = maxDist2;
    let clDx = 0, clDy = 0, clDz = 0;
    let clNx = 0, clNy = 0, clNz = 0;
    let tiedNx = 0, tiedNy = 0, tiedNz = 0;
    let tiedCount = 0;

    while (e !== -1) {
      const t = this.entryTri[e];
      e = this.entryNext[e];
      if (this.triVisited[t] === stamp) continue;
      this.triVisited[t] = stamp;

      if (
        px < this.triMinX[t] || px > this.triMaxX[t] ||
        py < this.triMinY[t] || py > this.triMaxY[t] ||
        pz < this.triMinZ[t] || pz > this.triMaxZ[t]
      ) {
        continue;
      }

      const i0 = this.triIndices[t * 3] * 3;
      const i1 = this.triIndices[t * 3 + 1] * 3;
      const i2 = this.triIndices[t * 3 + 2] * 3;
      this.closestPointOnTri(
        px, py, pz,
        this.skinnedPos[i0], this.skinnedPos[i0 + 1], this.skinnedPos[i0 + 2],
        this.skinnedPos[i1], this.skinnedPos[i1 + 1], this.skinnedPos[i1 + 2],
        this.skinnedPos[i2], this.skinnedPos[i2 + 1], this.skinnedPos[i2 + 2],
        this.tmpC
      );

      const dx = px - this.tmpC.x;
      const dy = py - this.tmpC.y;
      const dz = pz - this.tmpC.z;
      const dist2 = dx * dx + dy * dy + dz * dz;
      if (dist2 > maxDist2) continue;

      const nx = this.triNormals[t * 3];
      const ny = this.triNormals[t * 3 + 1];
      const nz = this.triNormals[t * 3 + 2];
      if (!sample.found || dist2 < minDist2 - 1e-6) {
        minDist2 = dist2;
        sample.found = true;
        clDx = dx; clDy = dy; clDz = dz;
        clNx = nx; clNy = ny; clNz = nz;
        tiedNx = nx; tiedNy = ny; tiedNz = nz;
        tiedCount = 1;
      } else if (Math.abs(dist2 - minDist2) <= 1e-6) {
        tiedNx += nx; tiedNy += ny; tiedNz += nz;
        tiedCount++;
      }
    }

    if (!sample.found) return;
    let useNx = clNx, useNy = clNy, useNz = clNz;
    if (tiedCount > 1) {
      const nl = Math.hypot(tiedNx, tiedNy, tiedNz);
      if (nl > 1e-6) {
        useNx = tiedNx / nl;
        useNy = tiedNy / nl;
        useNz = tiedNz / nl;
      }
    }
    sample.nx = useNx;
    sample.ny = useNy;
    sample.nz = useNz;
    sample.signedDist = clDx * useNx + clDy * useNy + clDz * useNz;
  }

  public resolveCollisions(
    pos: Float32Array,
    invMass: Float32Array,
    particleCount: number,
    thicknessM = 0.004,
    includeMeshNarrowPhase = true,
    prevPos?: Float32Array,
    pushFactor = 0.72
  ): CollisionStepStats {
    const t0 = performance.now();
    let capsuleCorrections = 0;
    let meshCorrections = 0;
    let tunnelingIncidents = 0;

    // 1. Broad-phase anatomical capsule projection + swept midpoint CCD
    for (let i = 0; i < particleCount; i++) {
      if (invMass[i] === 0) continue;
      const ix = i * 3;
      let checkMid = false;
      let mx = 0, my = 0, mz = 0;
      if (prevPos) {
        const dx = pos[ix] - prevPos[ix];
        const dy = pos[ix + 1] - prevPos[ix + 1];
        const dz = pos[ix + 2] - prevPos[ix + 2];
        if (dx * dx + dy * dy + dz * dz > 0.0025 * 0.0025) {
          checkMid = true;
          mx = 0.5 * (pos[ix] + prevPos[ix]);
          my = 0.5 * (pos[ix + 1] + prevPos[ix + 1]);
          mz = 0.5 * (pos[ix + 2] + prevPos[ix + 2]);
        }
      }

      for (let k = 0; k < this.capsules.length; k++) {
        const col = this.capsules[k];
        const isLimbCap =
          col.name.startsWith('deltoid_') ||
          col.name.startsWith('upperarm_') ||
          col.name.startsWith('elbow_') ||
          col.name.startsWith('forearm_') ||
          col.name.startsWith('hand_');
        const effR = col.radius + (isLimbCap ? thicknessM * 0.5 : 0);
        const abx = col.b.x - col.a.x;
        const aby = col.b.y - col.a.y;
        const abz = col.b.z - col.a.z;
        const ab2 = abx * abx + aby * aby + abz * abz;
        if (ab2 < 1e-8) continue;

        // Swept midpoint check to prevent fast-motion tunneling
        if (checkMid) {
          const tm = Math.max(0, Math.min(1, ((mx - col.a.x) * abx + (my - col.a.y) * aby + (mz - col.a.z) * abz) / ab2));
          const rmx = mx - (col.a.x + abx * tm);
          const rmy = my - (col.a.y + aby * tm);
          const rmz = mz - (col.a.z + abz * tm);
          const dm2 = rmx * rmx + rmy * rmy + rmz * rmz;
          if (dm2 < effR * effR && dm2 > 1e-10) {
            const dm = Math.sqrt(dm2);
            const pushM = (effR - dm) / dm;
            pos[ix] = mx + rmx * pushM;
            pos[ix + 1] = my + rmy * pushM;
            pos[ix + 2] = mz + rmz * pushM;
            tunnelingIncidents++;
          }
        }

        const t = Math.max(0, Math.min(1, ((pos[ix] - col.a.x) * abx + (pos[ix + 1] - col.a.y) * aby + (pos[ix + 2] - col.a.z) * abz) / ab2));
        const cx = col.a.x + abx * t;
        const cy = col.a.y + aby * t;
        const cz = col.a.z + abz * t;
        const rx = pos[ix] - cx;
        const ry = pos[ix + 1] - cy;
        const rz = pos[ix + 2] - cz;
        const d2 = rx * rx + ry * ry + rz * rz;
        if (d2 < effR * effR && d2 > 1e-10) {
          const d = Math.sqrt(d2);
          const push = (effR - d) / d;
          pos[ix] += rx * push;
          pos[ix + 1] += ry * push;
          pos[ix + 2] += rz * push;
          capsuleCorrections++;
        }
      }
    }

    // 2. Narrow-phase skinned triangle-mesh collision via spatial hash
    if (includeMeshNarrowPhase && this.upperTriCount > 0) {
      for (let i = 0; i < particleCount; i++) {
        if (invMass[i] === 0) continue;
        const ix = i * 3;
        this.queryClosestUpperTri(pos[ix], pos[ix + 1], pos[ix + 2], 0.048);
        if (this.closestSample.found && this.closestSample.signedDist < thicknessM && this.closestSample.signedDist > -0.048) {
          const push = (thicknessM - this.closestSample.signedDist) * pushFactor;
          pos[ix] += this.closestSample.nx * push;
          pos[ix + 1] += this.closestSample.ny * push;
          pos[ix + 2] += this.closestSample.nz * push;
          meshCorrections++;
        }
      }
    }

    return {
      capsuleCorrections,
      meshCorrections,
      tunnelingIncidents,
      collisionTimeMs: performance.now() - t0,
    };
  }

  /**
   * Quantitative signed-distance penetration audit against the live posed Anny upper-body mesh.
   */
  public measurePenetration(pos: Float32Array, particleCount: number): PenetrationReport {
    if (this.upperTriCount === 0) {
      return { totalParticles: particleCount, penetratingCount: 0, maxPenetrationMm: 0, meanPenetrationMm: 0 };
    }

    let penetratingCount = 0;
    let maxPenM = 0;
    let sumPenM = 0;

    for (let i = 0; i < particleCount; i++) {
      const ix = i * 3;
      this.queryClosestUpperTri(pos[ix], pos[ix + 1], pos[ix + 2], 0.040);
      if (this.closestSample.found && this.closestSample.signedDist < -0.0005 && this.closestSample.signedDist > -0.036) {
        const worstPen = -this.closestSample.signedDist;
        penetratingCount++;
        sumPenM += worstPen;
        if (worstPen > maxPenM) maxPenM = worstPen;
      }
    }

    return {
      totalParticles: particleCount,
      penetratingCount,
      maxPenetrationMm: Number((maxPenM * 1000).toFixed(3)),
      meanPenetrationMm: penetratingCount > 0 ? Number(((sumPenM / penetratingCount) * 1000).toFixed(3)) : 0,
    };
  }

  public getSpineAndNeckTransforms(): { spine01World: THREE.Matrix4 | null; neck01World: THREE.Matrix4 | null } {
    return {
      spine01World: this.bSpine01 ? this.bSpine01.matrixWorld : null,
      neck01World: this.bNeck01 ? this.bNeck01.matrixWorld : null,
    };
  }

  public isOffsetRig(): boolean {
    return this.isOffsetArmRig;
  }

  public getCapsuleCount(): number {
    return this.capsules.length;
  }

  public getUpperTriangleCount(): number {
    return this.upperTriCount;
  }
}
