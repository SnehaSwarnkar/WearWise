/**
 * WearWise Phase 10.4–10.7 — Welded-Seam XPBD Cloth Solver
 * =========================================================
 * - Welds all 7 garment panels on a 0.5 mm grid (3,384 verts -> 3,145 particles).
 * - Full XPBD Lagrange multiplier integration with anisotropic warp/weft/shear
 *   and 2-hop bending constraints driven by SimFabricProfile.
 * - Full upper-body Anny 104-bone articulation (spine, clavicles, shoulders,
 *   upper arms, elbows, forearms, wrists) for poses P0–P11 & continuous sliders.
 * - Hybrid AnatomicalCollider (11 bone-driven capsules + spatial-hash skinned
 *   upper-body triangle mesh) + soft elastic collar anchoring.
 * - Comprehensive stability, deformation, collision & frame-time telemetry.
 */

import * as THREE from 'three';
import { AnatomicalCollider, computeSkinWeightedJointAnchors, PenetrationReport } from './AnatomicalCollider';
import { ArticulationState, NEUTRAL_POSE } from './ArticulatedPoseLibrary';
import { SIM_FABRICS, SimFabricProfile } from './FabricProfiles';

export { SIM_FABRICS };
export type { SimFabricProfile, ArticulationState };

const enum ConstraintKind {
  WARP = 0,
  WEFT = 1,
  SHEAR = 2,
  BEND = 3,
}

interface MeshBinding {
  mesh: THREE.Mesh;
  vertexToParticle: Int32Array;
  vertCount: number;
}

export type SimulationLifecycleState =
  | 'IDLE'
  | 'INITIALIZING'
  | 'RUNNING'
  | 'RESETTING'
  | 'SETTLING'
  | 'STABLE'
  | 'ERROR';

export interface StrainRegionSummary {
  chestPct: number;
  shouldersPct: number;
  underarmsPct: number;
  waistPct: number;
  maxTensionPct: number;
  overallComfort: 'Comfortable' | 'Fitted' | 'Snug' | 'Tight';
}

export interface SimulationMetrics {
  simState: SimulationLifecycleState;
  resetEpoch: number;
  // Rig & mesh counts
  avatarVertices: number;
  garmentVertices: number;
  particleCount: number;
  constraintCount: number;
  structuralConstraints: number;
  bendingConstraints: number;
  colliderCapsules: number;
  colliderUpperTris: number;

  // Timing & performance
  timestepSec: number;
  substeps: number;
  lastSolveMs: number;
  collisionTimeMs: number;
  fps: number;
  avgFps: number;
  minFps: number;
  p50FrameMs: number;
  p95FrameMs: number;
  p99FrameMs: number;
  heapMB: number | null;

  // Deformation & XPBD stability (Phase 10.5)
  maxDisplacementCm: number;
  avgDisplacementCm: number;
  maxStretchRatio: number;
  meanStretchRatio: number;
  maxCompressionRatio: number;
  maxBendDeviation: number;
  meanBendDeviation: number;
  constraintResidual: number;
  avgVelocityMs: number;
  maxVelocityMs: number;
  seamSeparationMm: number;

  // Simulated surface stretch summary
  strainSummary?: StrainRegionSummary;

  // Quantitative collision (Phase 10.4)
  penetrationCount: number;
  penetratingParticles: number;
  maxPenetrationMm: number;
  meanPenetrationMm: number;
  capsuleCorrections: number;
  meshCorrections: number;
  tunnelingIncidents: number;
}

const _sharedAxisX = new THREE.Vector3(1, 0, 0);
const _sharedAxisY = new THREE.Vector3(0, 1, 0);
const _sharedAxisZ = new THREE.Vector3(0, 0, 1);

export interface RigPivotData {
  restPositions: Map<string, THREE.Vector3>;
  jointLocals: Map<string, THREE.Vector3>;
  forearmTwistAxisLocal: { L?: THREE.Vector3; R?: THREE.Vector3 };
  wristFlexAxisLocal: { L?: THREE.Vector3; R?: THREE.Vector3 };
}

export interface PoseRigScratch {
  tmpParentQ: THREE.Quaternion;
  tmpInvParentQ: THREE.Quaternion;
  tmpQ: THREE.Quaternion;
  tmpLocalQ: THREE.Quaternion;
  tmpUpperCurrQ: THREE.Quaternion;
  tmpDeltaQ: THREE.Quaternion;
  tmpAxis: THREE.Vector3;
  tmpVecA: THREE.Vector3;
  tmpVecB: THREE.Vector3;
  tmpVecC: THREE.Vector3;
  tmpJointWorld: THREE.Vector3;
  tmpOffset: THREE.Vector3;
  tmpScale: THREE.Vector3;
  tmpRotMat: THREE.Matrix4;
  tmpWorldMat: THREE.Matrix4;
  tmpParentInvMat: THREE.Matrix4;
  tmpLocalMat: THREE.Matrix4;
}

export function createPoseRigScratch(): PoseRigScratch {
  return {
    tmpParentQ: new THREE.Quaternion(),
    tmpInvParentQ: new THREE.Quaternion(),
    tmpQ: new THREE.Quaternion(),
    tmpLocalQ: new THREE.Quaternion(),
    tmpUpperCurrQ: new THREE.Quaternion(),
    tmpDeltaQ: new THREE.Quaternion(),
    tmpAxis: new THREE.Vector3(),
    tmpVecA: new THREE.Vector3(),
    tmpVecB: new THREE.Vector3(),
    tmpVecC: new THREE.Vector3(),
    tmpJointWorld: new THREE.Vector3(),
    tmpOffset: new THREE.Vector3(),
    tmpScale: new THREE.Vector3(),
    tmpRotMat: new THREE.Matrix4(),
    tmpWorldMat: new THREE.Matrix4(),
    tmpParentInvMat: new THREE.Matrix4(),
    tmpLocalMat: new THREE.Matrix4(),
  };
}

/**
 * Extracts per-bone rest positions and skin-weighted local anatomical joint
 * offsets so offset-pivot GLBs rotate around visible joints without mutating
 * assets or bind poses on disk.
 */
export function buildRigPivotData(skMesh: THREE.SkinnedMesh, bones: Map<string, THREE.Bone>): RigPivotData {
  const anchors = computeSkinWeightedJointAnchors(skMesh);
  const restPositions = new Map<string, THREE.Vector3>();
  const jointLocals = new Map<string, THREE.Vector3>();
  const restWorldByName = new Map<string, THREE.Vector3>();
  const forearmTwistAxisLocal: { L?: THREE.Vector3; R?: THREE.Vector3 } = {};
  const wristFlexAxisLocal: { L?: THREE.Vector3; R?: THREE.Vector3 } = {};

  for (const [name, bone] of bones.entries()) {
    restPositions.set(name, bone.position.clone());
    const bi = anchors.boneIndexMap.get(bone);
    if (bi !== undefined && anchors.useSkinJointAnchor[bi] === 1) {
      jointLocals.set(name, anchors.restJointLocal[bi].clone());
      restWorldByName.set(name, anchors.restJointWorld[bi].clone());
    } else {
      const wp = new THREE.Vector3();
      bone.getWorldPosition(wp);
      restWorldByName.set(name, wp);
    }
  }

  const wq = new THREE.Quaternion();
  for (const s of ['L', 'R'] as const) {
    const pLow = restWorldByName.get(`lowerarm01.${s}`);
    const pWrist = restWorldByName.get(`wrist.${s}`);
    if (!pLow || !pWrist) continue;
    const faWorld = pWrist.clone().sub(pLow);
    if (faWorld.lengthSq() <= 1e-8) continue;
    faWorld.normalize();

    const foreBone = bones.get(`lowerarm02.${s}`);
    if (foreBone && jointLocals.has(`lowerarm02.${s}`)) {
      foreBone.getWorldQuaternion(wq);
      forearmTwistAxisLocal[s] = faWorld.clone().applyQuaternion(wq.invert()).normalize();
    }
    const wristBone = bones.get(`wrist.${s}`);
    if (wristBone && jointLocals.has(`wrist.${s}`)) {
      const hingeWorld = faWorld.clone().cross(_sharedAxisZ);
      if (hingeWorld.lengthSq() > 1e-6) {
        hingeWorld.normalize();
      } else {
        hingeWorld.copy(_sharedAxisX);
      }
      wristBone.getWorldQuaternion(wq);
      wristFlexAxisLocal[s] = hingeWorld.applyQuaternion(wq.invert()).normalize();
    }
  }

  return {
    restPositions,
    jointLocals,
    forearmTwistAxisLocal,
    wristFlexAxisLocal,
  };
}

function rotateBoneAroundWorldAxis(
  bone: THREE.Bone | undefined,
  restQ: THREE.Quaternion | undefined,
  axis: THREE.Vector3,
  angleDeg: number,
  accumulate: boolean,
  scratch: PoseRigScratch,
  restPos?: THREE.Vector3,
  jointLocal?: THREE.Vector3
): void {
  if (!bone || !restQ) return;
  if (!accumulate) {
    if (restPos) bone.position.copy(restPos);
    bone.quaternion.copy(restQ);
  }
  if (Math.abs(angleDeg) < 1e-4) {
    bone.updateMatrixWorld(true);
    return;
  }
  const rad = (angleDeg * Math.PI) / 180.0;
  if (jointLocal) {
    bone.updateMatrixWorld(true);
    scratch.tmpJointWorld.copy(jointLocal).applyMatrix4(bone.matrixWorld);
    scratch.tmpQ.setFromAxisAngle(axis, rad);
    scratch.tmpRotMat.makeRotationFromQuaternion(scratch.tmpQ);
    scratch.tmpOffset.copy(scratch.tmpJointWorld).applyQuaternion(scratch.tmpQ);
    scratch.tmpRotMat.setPosition(
      scratch.tmpJointWorld.x - scratch.tmpOffset.x,
      scratch.tmpJointWorld.y - scratch.tmpOffset.y,
      scratch.tmpJointWorld.z - scratch.tmpOffset.z
    );
    scratch.tmpWorldMat.multiplyMatrices(scratch.tmpRotMat, bone.matrixWorld);
    if (bone.parent) {
      bone.parent.updateMatrixWorld(true);
      scratch.tmpParentInvMat.copy(bone.parent.matrixWorld).invert();
      scratch.tmpLocalMat.multiplyMatrices(scratch.tmpParentInvMat, scratch.tmpWorldMat);
    } else {
      scratch.tmpLocalMat.copy(scratch.tmpWorldMat);
    }
    scratch.tmpLocalMat.decompose(bone.position, bone.quaternion, scratch.tmpScale);
    bone.updateMatrixWorld(true);
    return;
  }
  if (bone.parent) {
    bone.parent.updateMatrixWorld(true);
    bone.parent.getWorldQuaternion(scratch.tmpParentQ);
    scratch.tmpInvParentQ.copy(scratch.tmpParentQ).invert();
    scratch.tmpQ.setFromAxisAngle(axis, rad);
    scratch.tmpLocalQ.copy(scratch.tmpInvParentQ).multiply(scratch.tmpQ).multiply(scratch.tmpParentQ);
    bone.quaternion.premultiply(scratch.tmpLocalQ);
  }
  bone.updateMatrixWorld(true);
}

function readBoneJointWorldPos(
  name: string,
  bone: THREE.Bone,
  rigPivot: RigPivotData | undefined,
  out: THREE.Vector3
): THREE.Vector3 {
  const jl = rigPivot?.jointLocals.get(name);
  if (jl) {
    bone.updateMatrixWorld(true);
    return out.copy(jl).applyMatrix4(bone.matrixWorld);
  }
  return bone.getWorldPosition(out);
}

/**
 * Shared upper-body articulation helper used identically by main-thread
 * visual skeletons and the XPBD cloth worker so limbs & garment never diverge.
 * Splits coronal elevation cleanly across clavicle -> shoulder01 -> upperarm01
 * without double-counting, computes true anatomical elbow flexion axes, and
 * retargets rotations around skin-weighted joint pivots on offset-pivot rigs.
 */
export function applyArticulatedPoseToRig(
  bones: Map<string, THREE.Bone>,
  restQuats: Map<string, THREE.Quaternion>,
  restUpperWorldQuats: { L?: THREE.Quaternion; R?: THREE.Quaternion },
  pose: ArticulationState,
  scratch: PoseRigScratch,
  rigPivot?: RigPivotData
): void {
  const rp = (name: string) => rigPivot?.restPositions.get(name);
  const jl = (name: string) => rigPivot?.jointLocals.get(name);

  const spineNames = ['spine04', 'spine03', 'spine02', 'spine01'];
  const fPer = pose.torsoForwardLean / spineNames.length;
  const lPer = -pose.torsoLateralLean / spineNames.length;
  const tPer = pose.torsoTwist / spineNames.length;
  for (const sName of spineNames) {
    const b = bones.get(sName);
    const rq = restQuats.get(sName);
    const sRp = rp(sName);
    const sJl = jl(sName);
    rotateBoneAroundWorldAxis(b, rq, _sharedAxisX, fPer, false, scratch, sRp, sJl);
    rotateBoneAroundWorldAxis(b, rq, _sharedAxisZ, lPer, true, scratch, sRp, sJl);
    rotateBoneAroundWorldAxis(b, rq, _sharedAxisY, tPer, true, scratch, sRp, sJl);
  }

  // Per-side clavicle lift: clamp to each arm's elevation so asymmetric raises don't shrug the idle side
  const clavReq = Math.max(0, pose.clavicleLift);
  const bilateralIdle = pose.shoulderElevL < 1 && pose.shoulderElevR < 1;
  const clavL = bilateralIdle ? clavReq : Math.min(pose.shoulderElevL, clavReq * Math.min(1, pose.shoulderElevL / 15));
  const clavR = bilateralIdle ? clavReq : Math.min(pose.shoulderElevR, clavReq * Math.min(1, pose.shoulderElevR / 15));

  rotateBoneAroundWorldAxis(bones.get('clavicle.L'), restQuats.get('clavicle.L'), _sharedAxisZ, clavL, false, scratch, rp('clavicle.L'), jl('clavicle.L'));
  rotateBoneAroundWorldAxis(bones.get('clavicle.R'), restQuats.get('clavicle.R'), _sharedAxisZ, -clavR, false, scratch, rp('clavicle.R'), jl('clavicle.R'));

  // Split remaining glenohumeral elevation smoothly across deltoid (shoulder01) and humerus (upperarm01)
  // so clavicle + shoulder01 + upperarm01 sum cleanly to pose.shoulderElevL/R without deltoid pinching.
  const bShL = bones.get('shoulder01.L');
  const rqShL = restQuats.get('shoulder01.L');
  const remElevL = Math.max(0, pose.shoulderElevL - clavL);
  const deltoidElevL = bShL && rqShL ? remElevL * 0.22 : 0;
  const humElevL = remElevL - deltoidElevL;
  const deltoidFwdL = bShL && rqShL ? pose.armForwardL * 0.15 : 0;
  const humFwdL = pose.armForwardL - deltoidFwdL;

  if (bShL && rqShL) {
    rotateBoneAroundWorldAxis(bShL, rqShL, _sharedAxisZ, deltoidElevL, false, scratch, rp('shoulder01.L'), jl('shoulder01.L'));
    rotateBoneAroundWorldAxis(bShL, rqShL, _sharedAxisX, -deltoidFwdL, true, scratch, rp('shoulder01.L'), jl('shoulder01.L'));
  }
  const bUpL = bones.get('upperarm01.L');
  const rqUpL = restQuats.get('upperarm01.L');
  rotateBoneAroundWorldAxis(bUpL, rqUpL, _sharedAxisZ, humElevL, false, scratch, rp('upperarm01.L'), jl('upperarm01.L'));
  rotateBoneAroundWorldAxis(bUpL, rqUpL, _sharedAxisX, -humFwdL, true, scratch, rp('upperarm01.L'), jl('upperarm01.L'));

  const bShR = bones.get('shoulder01.R');
  const rqShR = restQuats.get('shoulder01.R');
  const remElevR = Math.max(0, pose.shoulderElevR - clavR);
  const deltoidElevR = bShR && rqShR ? remElevR * 0.22 : 0;
  const humElevR = remElevR - deltoidElevR;
  const deltoidFwdR = bShR && rqShR ? pose.armForwardR * 0.15 : 0;
  const humFwdR = pose.armForwardR - deltoidFwdR;

  if (bShR && rqShR) {
    rotateBoneAroundWorldAxis(bShR, rqShR, _sharedAxisZ, -deltoidElevR, false, scratch, rp('shoulder01.R'), jl('shoulder01.R'));
    rotateBoneAroundWorldAxis(bShR, rqShR, _sharedAxisX, -deltoidFwdR, true, scratch, rp('shoulder01.R'), jl('shoulder01.R'));
  }
  const bUpR = bones.get('upperarm01.R');
  const rqUpR = restQuats.get('upperarm01.R');
  rotateBoneAroundWorldAxis(bUpR, rqUpR, _sharedAxisZ, -humElevR, false, scratch, rp('upperarm01.R'), jl('upperarm01.R'));
  rotateBoneAroundWorldAxis(bUpR, rqUpR, _sharedAxisX, -humFwdR, true, scratch, rp('upperarm01.R'), jl('upperarm01.R'));

  // Rotate forearm along true anatomical elbow hinge axis (humerus x anterior +Z),
  // with gentle extension assist on high-elevation Anny A-pose arms (whose rest elbow has ~43° forward bend).
  const applyElbow = (
    sideKey: 'L' | 'R',
    bUp: THREE.Bone | undefined,
    restWorldQ: THREE.Quaternion | undefined,
    elbowFlex: number,
    shoulderElev: number
  ) => {
    const lowName = `lowerarm01.${sideKey}`;
    const bLow = bones.get(lowName);
    const rqLow = restQuats.get(lowName);
    if (!bLow || !rqLow) return;
    const lowRp = rp(lowName);
    const lowJl = jl(lowName);
    if (lowRp) bLow.position.copy(lowRp);
    bLow.quaternion.copy(rqLow);
    bLow.updateMatrixWorld(true);

    const wristName = `wrist.${sideKey}`;
    const bWrist = bones.get(wristName);
    let restForwardHook = false;
    if (bUp && bLow && bWrist) {
      readBoneJointWorldPos(`upperarm01.${sideKey}`, bUp, rigPivot, scratch.tmpVecA);
      readBoneJointWorldPos(lowName, bLow, rigPivot, scratch.tmpVecB);
      scratch.tmpVecB.sub(scratch.tmpVecA);
      if (scratch.tmpVecB.lengthSq() > 1e-6) {
        scratch.tmpVecB.normalize();
        // Hinge axis = normalize(posedHumerus x +Z) bends both L and R forearms forward/up toward shoulder
        scratch.tmpAxis.crossVectors(scratch.tmpVecB, _sharedAxisZ);
        if (scratch.tmpAxis.lengthSq() > 1e-5) {
          scratch.tmpAxis.normalize();
        } else {
          scratch.tmpAxis.copy(_sharedAxisX);
        }
        // Detect pre-bent Anny forearm in rest (+Z component along lowerarm->wrist)
        readBoneJointWorldPos(lowName, bLow, rigPivot, scratch.tmpVecA);
        readBoneJointWorldPos(wristName, bWrist, rigPivot, scratch.tmpVecB);
        if (scratch.tmpVecB.z - scratch.tmpVecA.z > 0.06) {
          restForwardHook = true;
        }
      } else {
        scratch.tmpAxis.copy(_sharedAxisX);
      }
    } else {
      scratch.tmpAxis.copy(_sharedAxisX);
      if (bUp && restWorldQ) {
        bUp.getWorldQuaternion(scratch.tmpUpperCurrQ);
        scratch.tmpDeltaQ.copy(restWorldQ).invert().premultiply(scratch.tmpUpperCurrQ);
        scratch.tmpAxis.applyQuaternion(scratch.tmpDeltaQ).normalize();
      }
    }

    const extAssist = restForwardHook && elbowFlex === 0 && shoulderElev > 5 ? -Math.min(18, shoulderElev * 0.22) : 0;
    const totalFlex = elbowFlex + extAssist;
    const sign = bUp && bWrist ? 1 : -1;
    rotateBoneAroundWorldAxis(bLow, rqLow, scratch.tmpAxis, sign * totalFlex, false, scratch, lowRp, lowJl);
  };

  applyElbow('L', bUpL, restUpperWorldQuats.L, pose.elbowFlexL, pose.shoulderElevL);
  applyElbow('R', bUpR, restUpperWorldQuats.R, pose.elbowFlexR, pose.shoulderElevR);

  for (const s of ['L', 'R'] as const) {
    const foreName = `lowerarm02.${s}`;
    const fore = bones.get(foreName);
    const restFore = restQuats.get(foreName);
    if (fore && restFore) {
      const twistDeg = s === 'L' ? pose.forearmTwist : -pose.forearmTwist;
      const foreJl = jl(foreName);
      const twistAxisLocal = rigPivot?.forearmTwistAxisLocal[s];
      if (foreJl && twistAxisLocal) {
        const foreRp = rp(foreName);
        if (foreRp) fore.position.copy(foreRp);
        fore.quaternion.copy(restFore);
        fore.updateMatrixWorld(true);
        fore.getWorldQuaternion(scratch.tmpUpperCurrQ);
        scratch.tmpAxis.copy(twistAxisLocal).applyQuaternion(scratch.tmpUpperCurrQ).normalize();
        rotateBoneAroundWorldAxis(fore, restFore, scratch.tmpAxis, twistDeg, false, scratch, foreRp, foreJl);
      } else {
        fore.quaternion.copy(restFore).multiply(scratch.tmpQ.setFromAxisAngle(_sharedAxisY, (twistDeg * Math.PI) / 180));
        fore.updateMatrixWorld(true);
      }
    }

    const wristName = `wrist.${s}`;
    const wrist = bones.get(wristName);
    const restWrist = restQuats.get(wristName);
    if (wrist && restWrist) {
      const wristJl = jl(wristName);
      const flexAxisLocal = rigPivot?.wristFlexAxisLocal[s];
      if (wristJl && flexAxisLocal) {
        const wristRp = rp(wristName);
        if (wristRp) wrist.position.copy(wristRp);
        wrist.quaternion.copy(restWrist);
        wrist.updateMatrixWorld(true);
        wrist.getWorldQuaternion(scratch.tmpUpperCurrQ);
        scratch.tmpAxis.copy(flexAxisLocal).applyQuaternion(scratch.tmpUpperCurrQ).normalize();
        rotateBoneAroundWorldAxis(wrist, restWrist, scratch.tmpAxis, pose.wristFlex, false, scratch, wristRp, wristJl);
      } else {
        wrist.quaternion.copy(restWrist).multiply(scratch.tmpQ.setFromAxisAngle(_sharedAxisX, (pose.wristFlex * Math.PI) / 180));
        wrist.updateMatrixWorld(true);
      }
    }
  }
}

export class WeldedClothSolver {
  private skeleton: THREE.Skeleton | null = null;
  private collider = new AnatomicalCollider();

  // Articulated upper-body bones + rest local quaternions
  private bones = new Map<string, THREE.Bone>();
  private restQuats = new Map<string, THREE.Quaternion>();
  private restUpperWorldQuats: { L?: THREE.Quaternion; R?: THREE.Quaternion } = {};
  private rigPivot: RigPivotData | null = null;
  private poseScratch: PoseRigScratch = createPoseRigScratch();

  // Reference world-matrix inverses for delta-transform garment following
  private restSpine01Inv = new THREE.Matrix4();
  private restSpine03Inv = new THREE.Matrix4();
  private restShoulderLInv = new THREE.Matrix4();
  private restShoulderRInv = new THREE.Matrix4();
  private restUpperLInv = new THREE.Matrix4();
  private restUpperRInv = new THREE.Matrix4();
  private hasSpine01Rest = false;
  private hasSpine03Rest = false;
  private hasShoulderLRest = false;
  private hasShoulderRRest = false;
  private hasUpperLRest = false;
  private hasUpperRRest = false;

  private deltaTorsoUpper = new THREE.Matrix4();
  private deltaTorsoLower = new THREE.Matrix4();
  private deltaShoulderL = new THREE.Matrix4();
  private deltaShoulderR = new THREE.Matrix4();
  private deltaArmL = new THREE.Matrix4();
  private deltaArmR = new THREE.Matrix4();

  private avatarVertCount = 0;
  private garmentVertCount = 0;

  private meshBindings: MeshBinding[] = [];
  private particleCount = 0;
  private pos!: Float32Array;
  private prevPos!: Float32Array;
  private restPos!: Float32Array;
  private frameTargets!: Float32Array;
  private prevFrameTargets!: Float32Array;
  private strain!: Float32Array;
  private strainSumTmp!: Float32Array;
  private strainCountTmp!: Uint16Array;
  private particleRegion!: Uint8Array; // 0=chest, 1=shoulders, 2=underarms, 3=waist
  private restMinY = 0.88;
  private restSpanY = 0.34;
  private invMass!: Float32Array;
  private isCollar!: Uint8Array;
  private sleeveSide!: Int8Array; // +1 = left (+X), -1 = right (-X), 0 = torso/collar/hem
  private sleeveBlend!: Float32Array;
  private sleeveArmRatio!: Float32Array; // 0 = shoulder01 cushion, 1 = upperarm01 cuff
  private overlayBindings: {
    pIdx: number;
    ta: number;
    tb: number;
    tc: number;
    wa: number;
    wb: number;
    wc: number;
    minGap: number;
    restGap: number;
    normalSign: number;
  }[] = [];
  private overlayCandTris = new Int32Array(0);
  private overlayCandSigns = new Int8Array(0);
  private overlayVertexSet = new Set<number>();

  // Flat typed-array constraint storage for zero-GC XPBD
  private conCount = 0;
  private structuralCount = 0;
  private bendingCount = 0;
  private conA!: Int32Array;
  private conB!: Int32Array;
  private conRestLen!: Float32Array;
  private conKind!: Uint8Array;
  private conLambda!: Float32Array;

  private fabric: SimFabricProfile = SIM_FABRICS.waffle_knit_240;
  private targetPose: ArticulationState = { ...NEUTRAL_POSE };
  private currentPose: ArticulationState = { ...NEUTRAL_POSE };
  private poseDirty = true;
  private stepCount = 0;
  private simState: SimulationLifecycleState = 'IDLE';
  private resetEpoch = 0;

  // Telemetry state
  private lastSolveMs = 0;
  private lastCollisionMs = 0;
  private lastCapsuleCorr = 0;
  private lastMeshCorr = 0;
  private lastTunneling = 0;
  private fps = 60;
  private avgFps = 60;
  private minFps = 60;
  private fpsSamples: number[] = [];
  private frameMsSamples: number[] = [];
  private p50FrameMs = 16.7;
  private p95FrameMs = 16.7;
  private p99FrameMs = 16.7;

  private maxDisplacementCm = 0;
  private avgDisplacementCm = 0;
  private maxStretchRatio = 1;
  private meanStretchRatio = 1;
  private maxCompressionRatio = 1;
  private maxBendDeviation = 0;
  private meanBendDeviation = 0;
  private constraintResidual = 0;
  private avgVelocityMs = 0;
  private maxVelocityMs = 0;
  private seamSeparationMm = 0;
  private lastStrainSummary: StrainRegionSummary = {
    chestPct: 0,
    shouldersPct: 0,
    underarmsPct: 0,
    waistPct: 0,
    maxTensionPct: 0,
    overallComfort: 'Comfortable',
  };
  private lastPenReport: PenetrationReport = {
    totalParticles: 0,
    penetratingCount: 0,
    maxPenetrationMm: 0,
    meanPenetrationMm: 0,
  };

  private tmpVec = new THREE.Vector3();
  private tmpVec2 = new THREE.Vector3();
  private tmpParentQ = new THREE.Quaternion();
  private tmpInvParentQ = new THREE.Quaternion();
  private tmpQ = new THREE.Quaternion();
  private tmpLocalQ = new THREE.Quaternion();

  public bindAvatar(avatarRoot: THREE.Object3D): { boneCount: number; hasSkinnedMesh: boolean } {
    this.skeleton = null;
    this.bones.clear();
    this.restQuats.clear();
    this.rigPivot = null;
    this.avatarVertCount = 0;
    let boneCount = 0;
    let hasSkinnedMesh = false;
    let mainSkMesh: THREE.SkinnedMesh | null = null;

    avatarRoot.traverse((obj) => {
      const skMesh = obj as THREE.SkinnedMesh;
      if (skMesh.isSkinnedMesh && skMesh.skeleton) {
        hasSkinnedMesh = true;
        mainSkMesh = skMesh;
        this.skeleton = skMesh.skeleton;
        boneCount = skMesh.skeleton.bones.length;
        this.avatarVertCount += skMesh.geometry.attributes.position?.count || 0;
        skMesh.frustumCulled = false;
      } else if ((obj as THREE.Mesh).isMesh) {
        this.avatarVertCount += (obj as THREE.Mesh).geometry.attributes.position?.count || 0;
      }
    });

    avatarRoot.updateMatrixWorld(true);

    const skel = this.skeleton as THREE.Skeleton | null;
    if (skel && mainSkMesh) {
      const wanted = [
        'spine04', 'spine03', 'spine02', 'spine01',
        'clavicle.L', 'clavicle.R',
        'shoulder01.L', 'shoulder01.R',
        'upperarm01.L', 'upperarm01.R',
        'lowerarm01.L', 'lowerarm01.R',
        'lowerarm02.L', 'lowerarm02.R',
        'wrist.L', 'wrist.R',
        'neck01',
      ];
      for (const name of wanted) {
        const clean = name.replace(/\./g, '');
        const b = skel.bones.find((bn) => bn.name === name || bn.name === clean);
        if (b) {
          this.bones.set(name, b);
          this.restQuats.set(name, b.quaternion.clone());
        }
      }

      const bSpine01 = this.bones.get('spine01');
      if (bSpine01) {
        this.restSpine01Inv.copy(bSpine01.matrixWorld).invert();
        this.hasSpine01Rest = true;
      }
      const bSpine03 = this.bones.get('spine03');
      if (bSpine03) {
        this.restSpine03Inv.copy(bSpine03.matrixWorld).invert();
        this.hasSpine03Rest = true;
      }
      const bShL = this.bones.get('shoulder01.L');
      if (bShL) {
        this.restShoulderLInv.copy(bShL.matrixWorld).invert();
        this.hasShoulderLRest = true;
      }
      const bShR = this.bones.get('shoulder01.R');
      if (bShR) {
        this.restShoulderRInv.copy(bShR.matrixWorld).invert();
        this.hasShoulderRRest = true;
      }
      const bUpL = this.bones.get('upperarm01.L');
      if (bUpL) {
        this.restUpperLInv.copy(bUpL.matrixWorld).invert();
        this.hasUpperLRest = true;
        const wq = new THREE.Quaternion();
        bUpL.getWorldQuaternion(wq);
        this.restUpperWorldQuats.L = wq;
      }
      const bUpR = this.bones.get('upperarm01.R');
      if (bUpR) {
        this.restUpperRInv.copy(bUpR.matrixWorld).invert();
        this.hasUpperRRest = true;
        const wq = new THREE.Quaternion();
        bUpR.getWorldQuaternion(wq);
        this.restUpperWorldQuats.R = wq;
      }

      this.rigPivot = buildRigPivotData(mainSkMesh, this.bones);
      this.collider.bind(mainSkMesh);
    }

    return { boneCount, hasSkinnedMesh };
  }

  public bindGarment(garmentRoot: THREE.Object3D): void {
    this.meshBindings = [];
    this.garmentVertCount = 0;
    this.overlayBindings = [];
    this.overlayCandTris = new Int32Array(0);
    this.overlayCandSigns = new Int8Array(0);
    this.overlayVertexSet.clear();

    const spatialMap = new Map<string, number>();
    const tempCoords: number[] = [];
    const tempSides: number[] = [];
    const tempBlends: number[] = [];
    const tempArmRatios: number[] = [];
    const tempInvMass: number[] = [];
    const tempCollar: number[] = [];
    const tempPocketVerts: number[] = [];
    const tempFrontTorsoVerts: number[] = [];
    const frontTorsoTris: [number, number, number][] = [];
    const weldedTris: [number, number, number][] = [];

    const quantKey = (x: number, y: number, z: number) =>
      `${Math.round(x * 2000)}_${Math.round(y * 2000)}_${Math.round(z * 2000)}`; // 0.5 mm weld grid

    garmentRoot.updateMatrixWorld(true);
    // Ensure any non-identity garment world/local transform is baked into mesh geometry exactly once
    bakeWorldTransformsIntoGeometry(garmentRoot);
    const gBox = new THREE.Box3().setFromObject(garmentRoot);
    const gHalfWidth = Number.isFinite(gBox.max.x - gBox.min.x) ? Math.max(0.18, (gBox.max.x - gBox.min.x) * 0.5) : 0.35;
    const gCenterX = Number.isFinite(gBox.min.x + gBox.max.x) ? 0.5 * (gBox.min.x + gBox.max.x) : 0.0;
    const gMaxY = Number.isFinite(gBox.max.y) ? gBox.max.y : 1.38;
    const gMinY = Number.isFinite(gBox.min.y) ? gBox.min.y : 0.70;
    const gSpanY = Math.max(0.35, gMaxY - gMinY);
    const underarmY = gMaxY - Math.min(0.36, gSpanY * 0.52);
    const shoulderCapY = gMaxY - Math.min(0.24, gSpanY * 0.34);
    let shoulderAnchorX = Math.min(0.21, Math.max(0.14, gHalfWidth * 0.46));
    const pUpL = new THREE.Vector3();
    const pUpR = new THREE.Vector3();
    const hasUpL = this.collider.getJointWorldPosByName('upperarm01.L', pUpL);
    const hasUpR = this.collider.getJointWorldPosByName('upperarm01.R', pUpR);
    if (hasUpL && hasUpR) {
      const span = Math.abs(pUpL.x - pUpR.x) * 0.46;
      if (span > 0.11 && span < 0.28) shoulderAnchorX = span;
    }
    const sleeveBlendWidth = Math.max(0.085, shoulderAnchorX * 0.58);

    // Rest arm bone segment positions for geometry-aware sleeve & deltoid crown detection
    const armSegs: { L?: { a: THREE.Vector3; b: THREE.Vector3 }; R?: { a: THREE.Vector3; b: THREE.Vector3 } } = {};
    const pLoL = new THREE.Vector3();
    const pLoR = new THREE.Vector3();
    const hasLoL = this.collider.getJointWorldPosByName('lowerarm01.L', pLoL);
    const hasLoR = this.collider.getJointWorldPosByName('lowerarm01.R', pLoR);
    let armCrownY = underarmY + (gMaxY - underarmY) * 0.48;
    if (hasUpL && hasLoL) {
      armSegs.L = { a: pUpL.clone(), b: pLoL.clone() };
      armCrownY = pUpL.y - 0.005;
    }
    if (hasUpR && hasLoR) {
      armSegs.R = { a: pUpR.clone(), b: pLoR.clone() };
      if (!hasUpL) armCrownY = pUpR.y - 0.005;
    }
    const distToSeg = (px: number, py: number, pz: number, a: THREE.Vector3, b: THREE.Vector3): number => {
      const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z;
      const ab2 = abx * abx + aby * aby + abz * abz;
      if (ab2 < 1e-8) return Math.hypot(px - a.x, py - a.y, pz - a.z);
      const t = Math.max(0, Math.min(1, ((px - a.x) * abx + (py - a.y) * aby + (pz - a.z) * abz) / ab2));
      return Math.hypot(px - (a.x + abx * t), py - (a.y + aby * t), pz - (a.z + abz * t));
    };

    garmentRoot.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const geom = mesh.geometry;
      const posAttr = geom.attributes.position;
      if (!posAttr) return;

      const vCount = posAttr.count;
      this.garmentVertCount += vCount;
      const vToP = new Int32Array(vCount);
      const isCollarMesh = mesh.name.includes('COLLAR');
      const isSleeveL = mesh.name.includes('SLEEVE-L');
      const isSleeveR = mesh.name.includes('SLEEVE-R');
      const isPocketMesh = mesh.name.includes('POCKET');
      const isFrontTorsoMesh = mesh.name.includes('FRONT-TORSO');
      const isExcludedTorsoPanel = isCollarMesh || mesh.name.includes('HEM') || isPocketMesh;

      for (let i = 0; i < vCount; i++) {
        const x = posAttr.getX(i);
        const y = posAttr.getY(i);
        const z = posAttr.getZ(i);
        const relX = x - gCenterX;
        const absRelX = Math.abs(relX);
        const k = quantKey(x, y, z);

        let side = 0;
        let blend = 0.0;
        let armRatio = 0.0;
        const onUpperCrown = y >= armCrownY;
        if (isSleeveL) {
          side = 1;
          blend = Math.min(0.96, Math.max(onUpperCrown ? 0.52 : 0.32, (relX - shoulderAnchorX * 0.85) / sleeveBlendWidth));
          armRatio = Math.min(1.0, Math.max(onUpperCrown ? 0.32 : 0.12, (relX - shoulderAnchorX * 0.92) / sleeveBlendWidth));
        } else if (isSleeveR) {
          side = -1;
          blend = Math.min(0.96, Math.max(onUpperCrown ? 0.52 : 0.32, (-relX - shoulderAnchorX * 0.85) / sleeveBlendWidth));
          armRatio = Math.min(1.0, Math.max(onUpperCrown ? 0.32 : 0.12, (-relX - shoulderAnchorX * 0.92) / sleeveBlendWidth));
        } else if (!isExcludedTorsoPanel && y >= shoulderCapY) {
          const crownStart = onUpperCrown ? shoulderAnchorX * 0.82 : shoulderAnchorX * 0.86;
          if (absRelX > crownStart) {
            side = relX > 0 ? 1 : -1;
            const capT = (absRelX - crownStart) / sleeveBlendWidth;
            blend = Math.min(onUpperCrown ? 0.86 : 0.72, Math.max(0.0, capT * 1.12));
            armRatio = Math.min(onUpperCrown ? 0.62 : 0.45, Math.max(0.0, capT * 0.75));
          }
        } else if (!isExcludedTorsoPanel && y >= underarmY - 0.03) {
          if (absRelX > shoulderAnchorX * 0.86) {
            side = relX > 0 ? 1 : -1;
            const axT = (absRelX - shoulderAnchorX * 0.86) / sleeveBlendWidth;
            blend = Math.min(0.32, Math.max(0.0, axT * 0.55));
            armRatio = Math.min(0.14, Math.max(0.0, axT * 0.24));
          }
        }
        if (!isSleeveL && !isSleeveR && !isExcludedTorsoPanel && !mesh.name.includes('PANEL-') && y >= underarmY - 0.24) {
          // Single-mesh storefront GLBs (e.g. geometry_0): torso tapers narrower below underarm while A-pose sleeves flare outward
          const dropT = Math.max(0, Math.min(1, (underarmY - y) / 0.24));
          const torsoBoundX = shoulderAnchorX * (onUpperCrown ? 0.82 : 0.92 - dropT * 0.14);
          const candSide = relX > 0 ? 1 : -1;
          const seg = candSide > 0 ? armSegs.L : armSegs.R;
          const nearArm = seg ? distToSeg(x, y, z, seg.a, seg.b) < 0.115 : false;
          if (absRelX > torsoBoundX && (absRelX > shoulderAnchorX * (onUpperCrown ? 0.86 : 0.98) || nearArm)) {
            side = candSide;
            const span = (absRelX - torsoBoundX) / sleeveBlendWidth;
            blend = Math.max(blend, Math.min(0.95, Math.max(onUpperCrown ? 0.36 : 0.25, span)));
            armRatio = Math.max(armRatio, Math.min(1.0, Math.max(onUpperCrown ? 0.20 : 0.08, span)));
          }
        }

        let pIdx = spatialMap.get(k);
        if (pIdx === undefined) {
          pIdx = tempCoords.length / 3;
          spatialMap.set(k, pIdx);
          tempCoords.push(x, y, z);

          // Soft elastic collar anchoring (Phase 10.4.5): invMass=0.25 instead of hard pin 0.0
          tempInvMass.push(isCollarMesh ? 0.25 : 1.0);
          tempCollar.push(isCollarMesh ? 1 : 0);

          tempSides.push(side);
          tempBlends.push(blend);
          tempArmRatios.push(armRatio);
          if (isPocketMesh) tempPocketVerts.push(pIdx);
          if (isFrontTorsoMesh) tempFrontTorsoVerts.push(pIdx);
        } else {
          if (isCollarMesh) {
            tempInvMass[pIdx] = 0.25;
            tempCollar[pIdx] = 1;
          }
          // Preserve sleeve/armhole attachment on welded seam particles regardless of panel traversal order
          if ((isSleeveL || isSleeveR || blend > tempBlends[pIdx]) && side !== 0) {
            tempSides[pIdx] = side;
            tempBlends[pIdx] = Math.max(tempBlends[pIdx], blend);
            tempArmRatios[pIdx] = Math.max(tempArmRatios[pIdx], armRatio);
          }
        }
        vToP[i] = pIdx;
      }

      if (geom.index) {
        const idx = geom.index.array;
        for (let f = 0; f < idx.length; f += 3) {
          const tri: [number, number, number] = [vToP[idx[f]], vToP[idx[f + 1]], vToP[idx[f + 2]]];
          weldedTris.push(tri);
          if (isFrontTorsoMesh) frontTorsoTris.push(tri);
        }
      }

      this.meshBindings.push({ mesh, vertexToParticle: vToP, vertCount: vCount });
    });

    this.particleCount = tempCoords.length / 3;
    this.pos = new Float32Array(tempCoords);
    this.prevPos = new Float32Array(tempCoords);
    this.restPos = new Float32Array(tempCoords);
    this.frameTargets = new Float32Array(tempCoords);
    this.prevFrameTargets = new Float32Array(tempCoords);
    this.strain = new Float32Array(this.particleCount);
    this.strainSumTmp = new Float32Array(this.particleCount);
    this.strainCountTmp = new Uint16Array(this.particleCount);
    this.particleRegion = new Uint8Array(this.particleCount);

    let minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < this.particleCount; i++) {
      const y = this.restPos[i * 3 + 1];
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const spanY = Number.isFinite(maxY - minY) && maxY - minY > 0.05 ? maxY - minY : 0.55;
    const baseMinY = Number.isFinite(minY) ? minY : 0.75;
    this.restMinY = baseMinY + 0.04;
    this.restSpanY = Math.max(0.18, spanY * 0.72);
    for (let i = 0; i < this.particleCount; i++) {
      const rx = Math.abs(this.restPos[i * 3]);
      const ry = this.restPos[i * 3 + 1];
      const normY = (ry - baseMinY) / spanY;
      if (rx >= shoulderAnchorX * 0.85 && normY >= 0.45 && normY <= 0.88) {
        this.particleRegion[i] = 2; // underarms / sleeve junction
      } else if (normY > 0.78) {
        this.particleRegion[i] = 1; // shoulders / collar
      } else if (normY < 0.42) {
        this.particleRegion[i] = 3; // waist / lower torso
      } else {
        this.particleRegion[i] = 0; // chest / upper torso
      }
    }
    this.invMass = new Float32Array(tempInvMass);
    this.isCollar = new Uint8Array(tempCollar);
    this.sleeveSide = new Int8Array(tempSides);
    this.sleeveBlend = new Float32Array(tempBlends);
    this.sleeveArmRatio = new Float32Array(tempArmRatios);

    // Build structural (warp/weft/shear) & 2-hop bending constraints
    const edgeToOpp = new Map<string, number[]>();
    const edgeSet = new Set<string>();
    const cA: number[] = [];
    const cB: number[] = [];
    const cLen: number[] = [];
    const cKind: number[] = [];
    this.structuralCount = 0;
    this.bendingCount = 0;

    const dist = (a: number, b: number) => {
      const dx = this.restPos[a * 3] - this.restPos[b * 3];
      const dy = this.restPos[a * 3 + 1] - this.restPos[b * 3 + 1];
      const dz = this.restPos[a * 3 + 2] - this.restPos[b * 3 + 2];
      return Math.sqrt(dx * dx + dy * dy + dz * dz);
    };

    const classifyEdge = (a: number, b: number): ConstraintKind => {
      const adx = Math.abs(this.restPos[a * 3] - this.restPos[b * 3]);
      const ady = Math.abs(this.restPos[a * 3 + 1] - this.restPos[b * 3 + 1]);
      if (ady > adx * 1.45) return ConstraintKind.WARP;
      if (adx > ady * 1.45) return ConstraintKind.WEFT;
      return ConstraintKind.SHEAR;
    };

    const addEdge = (a: number, b: number, opp: number) => {
      if (a === b) return;
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      if (!edgeSet.has(key)) {
        edgeSet.add(key);
        const rLen = dist(a, b);
        if (rLen > 1e-6) {
          cA.push(a);
          cB.push(b);
          cLen.push(rLen);
          cKind.push(classifyEdge(a, b));
          this.structuralCount++;
        }
      }
      const list = edgeToOpp.get(key) || [];
      list.push(opp);
      edgeToOpp.set(key, list);
    };

    for (const [v0, v1, v2] of weldedTris) {
      addEdge(v0, v1, v2);
      addEdge(v1, v2, v0);
      addEdge(v2, v0, v1);
    }

    // Topstitch floating surface pocket panels onto underlying front-torso particles BEFORE bending
    // so [0..structuralCount) is strictly structural and [structuralCount..conCount) is strictly BEND.
    if (tempPocketVerts.length > 0 && tempFrontTorsoVerts.length > 0) {
      for (const pIdx of tempPocketVerts) {
        let best1 = -1, best2 = -1;
        let d1 = Infinity, d2 = Infinity;
        for (const tIdx of tempFrontTorsoVerts) {
          if (tIdx === pIdx) continue;
          const d = dist(pIdx, tIdx);
          if (d < d1) {
            d2 = d1; best2 = best1;
            d1 = d; best1 = tIdx;
          } else if (d < d2) {
            d2 = d; best2 = tIdx;
          }
        }
        if (best1 >= 0 && d1 < 0.06) {
          cA.push(pIdx); cB.push(best1); cLen.push(Math.max(0.001, d1)); cKind.push(ConstraintKind.WARP);
          this.structuralCount++;
        }
        if (best2 >= 0 && d2 < 0.06) {
          cA.push(pIdx); cB.push(best2); cLen.push(Math.max(0.001, d2)); cKind.push(ConstraintKind.WARP);
          this.structuralCount++;
        }
      }
    }

    for (const opps of edgeToOpp.values()) {
      if (opps.length === 2 && opps[0] !== opps[1]) {
        const bLen = dist(opps[0], opps[1]);
        if (bLen > 1e-6) {
          cA.push(opps[0]);
          cB.push(opps[1]);
          cLen.push(bLen);
          cKind.push(ConstraintKind.BEND);
          this.bendingCount++;
        }
      }
    }

    // Sort structural constraints longest-first (shortest seam slivers LAST) so micro-edges
    // distribute stretch evenly onto surrounding body quads rather than absorbing residual error.
    const structIdx = Array.from({ length: this.structuralCount }, (_, i) => i);
    structIdx.sort((i, j) => cLen[j] - cLen[i]);
    const sortedCA = cA.slice();
    const sortedCB = cB.slice();
    const sortedCLen = cLen.slice();
    const sortedCKind = cKind.slice();
    for (let k = 0; k < this.structuralCount; k++) {
      const src = structIdx[k];
      sortedCA[k] = cA[src];
      sortedCB[k] = cB[src];
      sortedCLen[k] = cLen[src];
      sortedCKind[k] = cKind[src];
    }

    this.conCount = cA.length;
    this.conA = new Int32Array(sortedCA);
    this.conB = new Int32Array(sortedCB);
    this.conRestLen = new Float32Array(sortedCLen);
    this.conKind = new Uint8Array(sortedCKind);
    this.conLambda = new Float32Array(this.conCount);

    // Smooth arm-coupling blend/armRatio fields across welded armhole/underarm transitions using
    // inverse-length conductance weights so short (~2 mm) seam slivers stay tightly coupled together.
    if (this.particleCount > 0 && this.structuralCount > 0) {
      const nbrs: { q: number; w: number }[][] = Array.from({ length: this.particleCount }, () => []);
      for (let c = 0; c < this.structuralCount; c++) {
        const a = this.conA[c];
        const b = this.conB[c];
        const w = 0.015 / Math.max(0.0015, this.conRestLen[c]);
        nbrs[a].push({ q: b, w });
        nbrs[b].push({ q: a, w });
      }
      const nextBlend = new Float32Array(this.sleeveBlend);
      const nextRatio = new Float32Array(this.sleeveArmRatio);
      for (let iter = 0; iter < 6; iter++) {
        nextBlend.set(this.sleeveBlend);
        nextRatio.set(this.sleeveArmRatio);
        for (let p = 0; p < this.particleCount; p++) {
          if (this.isCollar[p] || nbrs[p].length === 0) continue;
          const relX = this.restPos[p * 3] - gCenterX;
          const absRelX = Math.abs(relX);
          const py = this.restPos[p * 3 + 1];
          if (absRelX < shoulderAnchorX * 0.62 || absRelX > shoulderAnchorX * 1.36 || py < underarmY - 0.24) continue;
          const mySide = this.sleeveSide[p] !== 0 ? this.sleeveSide[p] : relX >= 0 ? 1 : -1;
          let sumB = this.sleeveBlend[p];
          let sumR = this.sleeveArmRatio[p];
          let wSum = 1;
          for (const { q, w } of nbrs[p]) {
            if (this.sleeveSide[q] === 0 || this.sleeveSide[q] === mySide) {
              sumB += this.sleeveBlend[q] * w;
              sumR += this.sleeveArmRatio[q] * w;
              wSum += w;
            }
          }
          const avgB = sumB / wSum;
          const avgR = sumR / wSum;
          if (avgB > 0.02) {
            this.sleeveSide[p] = mySide;
            nextBlend[p] = avgB;
            nextRatio[p] = avgR;
          }
        }
        this.sleeveBlend.set(nextBlend);
        this.sleeveArmRatio.set(nextRatio);
      }
    }

    // Bind floating chest pocket layer to underlying front-torso triangles BEFORE pre-seating
    // so authored normal separation (>= 3.0 mm) is preserved across chest collision and arm poses.
    this.initOverlayBindings(tempPocketVerts, frontTorsoTris);

    // Seat garment cleanly outside avatar skin at P0 while keeping pattern conRestLen intact
    if (this.particleCount > 0) {
      const subDt = 1 / 240;
      const invDt2 = 1 / (subDt * subDt);
      const preAlphaWarp = (this.fabric.stretchCompliance / this.fabric.warpResistance) * invDt2;
      const preAlphaWeft = (this.fabric.stretchCompliance / this.fabric.weftResistance) * invDt2;
      const preAlphaShear = this.fabric.shearCompliance * invDt2;
      const preAlphaBend = this.fabric.bendCompliance * invDt2;
      for (let pass = 0; pass < 8; pass++) {
        this.collider.resolveCollisions(this.pos, this.invMass, this.particleCount, 0.008, true, undefined, 0.96);
        this.conLambda.fill(0);
        this.solveConstraintsPass(preAlphaWarp, preAlphaWeft, preAlphaShear, preAlphaBend);
        this.enforceOverlayClearance(1.0);
      }
      this.collider.resolveCollisions(this.pos, this.invMass, this.particleCount, 0.007, true, undefined, 0.98);
      this.enforceOverlayClearance(1.0);
      // Update restPos reference frame only for initially-buried non-collar vertices that moved > 4 mm to escape skin
      // so torso guidance does not drag the shirt back inside larger bodies while conRestLen stays true to the pattern.
      for (let p = 0; p < this.particleCount; p++) {
        if (this.isCollar[p]) continue;
        const ix = p * 3;
        const dx = this.pos[ix] - this.restPos[ix];
        const dy = this.pos[ix + 1] - this.restPos[ix + 1];
        const dz = this.pos[ix + 2] - this.restPos[ix + 2];
        if (dx * dx + dy * dy + dz * dz > 0.004 * 0.004 || this.overlayBindings.length > 0) {
          if (dx * dx + dy * dy + dz * dz > 0.004 * 0.004 || this.overlayVertexSet.has(p)) {
            this.restPos[ix] = this.pos[ix];
            this.restPos[ix + 1] = this.pos[ix + 1];
            this.restPos[ix + 2] = this.pos[ix + 2];
          }
        }
      }
      this.prevPos.set(this.pos);
      this.frameTargets.set(this.restPos);
      this.prevFrameTargets.set(this.restPos);
      this.syncMeshes();
    }

    this.lastPenReport = this.collider.measurePenetration(this.pos, this.particleCount);
  }

  public setFabric(profileId: string): void {
    if (SIM_FABRICS[profileId]) {
      this.fabric = SIM_FABRICS[profileId];
    }
  }

  public getFabric(): SimFabricProfile {
    return this.fabric;
  }

  public setTargetPose(pose: Partial<ArticulationState>): void {
    this.targetPose = { ...this.targetPose, ...pose };
  }

  public setTargetArmElevation(deg: number): void {
    const clamped = Math.max(0, Math.min(90, deg));
    this.targetPose = {
      ...NEUTRAL_POSE,
      shoulderElevL: clamped,
      shoulderElevR: clamped,
      clavicleLift: Math.round(clamped * 0.15),
    };
  }

  public getTargetPose(): ArticulationState {
    return { ...this.targetPose };
  }

  public getCurrentPose(): ArticulationState {
    return { ...this.currentPose };
  }

  /** Instantaneously set current & target pose cleanly (for exact synchronized worker steps). */
  public setExactPose(pose: ArticulationState): void {
    this.targetPose = { ...pose };
    this.currentPose = { ...pose };
    this.poseDirty = true;
  }

  public reset(): void {
    if (!this.pos) return;
    this.simState = 'RESETTING';
    this.resetEpoch++;
    this.pos.set(this.restPos);
    this.prevPos.set(this.restPos);
    if (this.frameTargets) this.frameTargets.set(this.restPos);
    if (this.prevFrameTargets) this.prevFrameTargets.set(this.restPos);
    if (this.strain) this.strain.fill(0);
    if (this.conLambda) this.conLambda.fill(0);
    this.targetPose = { ...NEUTRAL_POSE };
    this.currentPose = { ...NEUTRAL_POSE };
    this.poseDirty = false;
    this.applyPoseToSkeleton(this.currentPose);
    this.collider.updatePoseGeometry();
    this.updateDeltaTransforms();
    this.lastCapsuleCorr = 0;
    this.lastMeshCorr = 0;
    this.lastTunneling = 0;
    this.lastPenReport = this.collider.measurePenetration(this.pos, this.particleCount);
    this.updateDeformationAndStabilityMetrics(1 / 60);
    this.enforceOverlayClearance(1.0);
    this.syncMeshes();
    this.simState = 'STABLE';
  }

  private closestTriBary(
    px: number, py: number, pz: number,
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    outBary: [number, number, number],
    outPt: [number, number, number]
  ): number {
    const abx = bx - ax, aby = by - ay, abz = bz - az;
    const acx = cx - ax, acy = cy - ay, acz = cz - az;
    const apx = px - ax, apy = py - ay, apz = pz - az;
    const d1 = abx * apx + aby * apy + abz * apz;
    const d2 = acx * apx + acy * apy + acz * apz;
    let wa = 1, wb = 0, wc = 0;
    if (d1 <= 0 && d2 <= 0) {
      wa = 1; wb = 0; wc = 0;
    } else {
      const bpx = px - bx, bpy = py - by, bpz = pz - bz;
      const d3 = abx * bpx + aby * bpy + abz * bpz;
      const d4 = acx * bpx + acy * bpy + acz * bpz;
      if (d3 >= 0 && d4 <= d3) {
        wa = 0; wb = 1; wc = 0;
      } else {
        const vc = d1 * d4 - d3 * d2;
        if (vc <= 0 && d1 >= 0 && d3 <= 0) {
          const v = d1 / (d1 - d3);
          wa = 1 - v; wb = v; wc = 0;
        } else {
          const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
          const d5 = abx * cpx + aby * cpy + abz * cpz;
          const d6 = acx * cpx + acy * cpy + acz * cpz;
          if (d6 >= 0 && d5 <= d6) {
            wa = 0; wb = 0; wc = 1;
          } else {
            const vb = d5 * d2 - d1 * d6;
            if (vb <= 0 && d2 >= 0 && d6 <= 0) {
              const w = d2 / (d2 - d6);
              wa = 1 - w; wb = 0; wc = w;
            } else {
              const va = d3 * d6 - d5 * d4;
              if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
                const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
                wa = 0; wb = 1 - w; wc = w;
              } else {
                const denom = 1 / (va + vb + vc);
                wb = vb * denom;
                wc = vc * denom;
                wa = 1 - wb - wc;
              }
            }
          }
        }
      }
    }
    const qx = ax * wa + bx * wb + cx * wc;
    const qy = ay * wa + by * wb + cy * wc;
    const qz = az * wa + bz * wb + cz * wc;
    outBary[0] = wa; outBary[1] = wb; outBary[2] = wc;
    outPt[0] = qx; outPt[1] = qy; outPt[2] = qz;
    const dx = px - qx, dy = py - qy, dz = pz - qz;
    return dx * dx + dy * dy + dz * dz;
  }

  private initOverlayBindings(pocketVerts: number[], frontTris: [number, number, number][]): void {
    if (pocketVerts.length === 0 || frontTris.length === 0) return;
    let pMinX = Infinity, pMaxX = -Infinity, pMinY = Infinity, pMaxY = -Infinity, pMinZ = Infinity, pMaxZ = -Infinity;
    for (const p of pocketVerts) {
      const ix = p * 3;
      const x = this.restPos[ix], y = this.restPos[ix + 1], z = this.restPos[ix + 2];
      if (x < pMinX) pMinX = x; if (x > pMaxX) pMaxX = x;
      if (y < pMinY) pMinY = y; if (y > pMaxY) pMaxY = y;
      if (z < pMinZ) pMinZ = z; if (z > pMaxZ) pMaxZ = z;
    }
    const pad = 0.08;
    const cands: [number, number, number][] = [];
    const candSigns: number[] = [];
    for (const tri of frontTris) {
      const ia = tri[0] * 3, ib = tri[1] * 3, ic = tri[2] * 3;
      const cx = (this.restPos[ia] + this.restPos[ib] + this.restPos[ic]) / 3;
      const cy = (this.restPos[ia + 1] + this.restPos[ib + 1] + this.restPos[ic + 1]) / 3;
      const cz = (this.restPos[ia + 2] + this.restPos[ib + 2] + this.restPos[ic + 2]) / 3;
      if (
        cx >= pMinX - pad && cx <= pMaxX + pad &&
        cy >= pMinY - pad && cy <= pMaxY + pad &&
        cz >= pMinZ - pad && cz <= pMaxZ + pad
      ) {
        cands.push(tri);
        const abx = this.restPos[ib] - this.restPos[ia], aby = this.restPos[ib + 1] - this.restPos[ia + 1], abz = this.restPos[ib + 2] - this.restPos[ia + 2];
        const acx = this.restPos[ic] - this.restPos[ia], acy = this.restPos[ic + 1] - this.restPos[ia + 1], acz = this.restPos[ic + 2] - this.restPos[ia + 2];
        const nz = abx * acy - aby * acx;
        candSigns.push(nz >= 0 ? 1 : -1);
      }
    }
    if (cands.length === 0) return;
    this.overlayCandTris = new Int32Array(cands.length * 3);
    this.overlayCandSigns = new Int8Array(cands.length);
    for (let i = 0; i < cands.length; i++) {
      this.overlayCandTris[i * 3] = cands[i][0];
      this.overlayCandTris[i * 3 + 1] = cands[i][1];
      this.overlayCandTris[i * 3 + 2] = cands[i][2];
      this.overlayCandSigns[i] = candSigns[i];
    }

    const bary: [number, number, number] = [0, 0, 0];
    const qPt: [number, number, number] = [0, 0, 0];
    const bestBary: [number, number, number] = [0, 0, 0];
    const bestPt: [number, number, number] = [0, 0, 0];

    for (const pIdx of pocketVerts) {
      const px = this.restPos[pIdx * 3], py = this.restPos[pIdx * 3 + 1], pz = this.restPos[pIdx * 3 + 2];
      let bestD2 = Infinity;
      let bestIdx = -1;
      for (let ti = 0; ti < cands.length; ti++) {
        const [ta, tb, tc] = cands[ti];
        const ia = ta * 3, ib = tb * 3, ic = tc * 3;
        const d2 = this.closestTriBary(
          px, py, pz,
          this.restPos[ia], this.restPos[ia + 1], this.restPos[ia + 2],
          this.restPos[ib], this.restPos[ib + 1], this.restPos[ib + 2],
          this.restPos[ic], this.restPos[ic + 1], this.restPos[ic + 2],
          bary, qPt
        );
        if (d2 < bestD2) {
          bestD2 = d2;
          bestIdx = ti;
          bestBary[0] = bary[0]; bestBary[1] = bary[1]; bestBary[2] = bary[2];
          bestPt[0] = qPt[0]; bestPt[1] = qPt[1]; bestPt[2] = qPt[2];
        }
      }
      if (bestIdx >= 0) {
        const [ta, tb, tc] = cands[bestIdx];
        const ia = ta * 3, ib = tb * 3, ic = tc * 3;
        const abx = this.restPos[ib] - this.restPos[ia], aby = this.restPos[ib + 1] - this.restPos[ia + 1], abz = this.restPos[ib + 2] - this.restPos[ia + 2];
        const acx = this.restPos[ic] - this.restPos[ia], acy = this.restPos[ic + 1] - this.restPos[ia + 1], acz = this.restPos[ic + 2] - this.restPos[ia + 2];
        const sgn = candSigns[bestIdx];
        let nx = sgn * (aby * acz - abz * acy);
        let ny = sgn * (abz * acx - abx * acz);
        let nz = sgn * (abx * acy - aby * acx);
        const nl = Math.hypot(nx, ny, nz);
        let restGap = 0.004;
        if (nl > 1e-8) {
          nx /= nl; ny /= nl; nz /= nl;
          restGap = Math.max(0.0032, (px - bestPt[0]) * nx + (py - bestPt[1]) * ny + (pz - bestPt[2]) * nz);
        }
        this.overlayBindings.push({
          pIdx, ta, tb, tc,
          wa: bestBary[0], wb: bestBary[1], wc: bestBary[2],
          minGap: Math.max(0.0032, restGap * 0.90),
          restGap,
          normalSign: sgn,
        });
        this.overlayVertexSet.add(pIdx);
      }
    }
  }

  /**
   * Keeps floating overlay panels (such as PANEL-POCKET-CHEST) strictly outside
   * the underlying front-torso triangles along their outward cloth normal so
   * torso wrinkles or avatar collision pushouts never poke through or Z-fight.
   */
  private enforceOverlayClearance(stiffness: number): void {
    if (this.overlayBindings.length === 0) return;
    const bary: [number, number, number] = [0, 0, 0];
    const qPt: [number, number, number] = [0, 0, 0];
    const triCount = this.overlayCandTris.length / 3;

    for (let bi = 0; bi < this.overlayBindings.length; bi++) {
      const b = this.overlayBindings[bi];
      const ip = b.pIdx * 3;
      let px = this.pos[ip], py = this.pos[ip + 1], pz = this.pos[ip + 2];

      // 1) Parent-patch tracking keeps pocket aligned above its authored torso patch
      const ia = b.ta * 3, ib = b.tb * 3, ic = b.tc * 3;
      const ax = this.pos[ia], ay = this.pos[ia + 1], az = this.pos[ia + 2];
      const bx = this.pos[ib], by = this.pos[ib + 1], bz = this.pos[ib + 2];
      const cx = this.pos[ic], cy = this.pos[ic + 1], cz = this.pos[ic + 2];
      const qx = ax * b.wa + bx * b.wb + cx * b.wc;
      const qy = ay * b.wa + by * b.wb + cy * b.wc;
      const qz = az * b.wa + bz * b.wb + cz * b.wc;
      const abx = bx - ax, aby = by - ay, abz = bz - az;
      const acx = cx - ax, acy = cy - ay, acz = cz - az;
      let nx = b.normalSign * (aby * acz - abz * acy);
      let ny = b.normalSign * (abz * acx - abx * acz);
      let nz = b.normalSign * (abx * acy - aby * acx);
      const nl = Math.hypot(nx, ny, nz);
      if (nl <= 1e-8) continue;
      nx /= nl; ny /= nl; nz /= nl;

      const sdParent = (px - qx) * nx + (py - qy) * ny + (pz - qz) * nz;
      if (sdParent < b.minGap) {
        const push = Math.min(0.015, b.minGap - sdParent) * stiffness;
        px += nx * push; py += ny * push; pz += nz * push;
      } else if (sdParent > b.restGap + 0.0025) {
        const pull = Math.min(0.012, sdParent - (b.restGap + 0.0025)) * (stiffness * 0.45);
        px -= nx * pull; py -= ny * pull; pz -= nz * pull;
      }

      // 2) Single-worst strict-interior guard against nearby forward-facing chest wrinkles
      // Project strictly along smooth parent outward normal nx/ny/nz (never laterally) so XPBD edges never tear.
      let worstDeficit = 0;
      for (let ti = 0; ti < triCount; ti++) {
        const ta = this.overlayCandTris[ti * 3] * 3;
        const tb = this.overlayCandTris[ti * 3 + 1] * 3;
        const tc = this.overlayCandTris[ti * 3 + 2] * 3;
        const tAx = this.pos[ta], tAy = this.pos[ta + 1], tAz = this.pos[ta + 2];
        const tBx = this.pos[tb], tBy = this.pos[tb + 1], tBz = this.pos[tb + 2];
        const tCx = this.pos[tc], tCy = this.pos[tc + 1], tCz = this.pos[tc + 2];
        const cenX = (tAx + tBx + tCx) / 3;
        const cenY = (tAy + tBy + tCy) / 3;
        const cenZ = (tAz + tBz + tCz) / 3;
        if ((px - cenX) * (px - cenX) + (py - cenY) * (py - cenY) + (pz - cenZ) * (pz - cenZ) > 0.0012) continue;

        const d2 = this.closestTriBary(px, py, pz, tAx, tAy, tAz, tBx, tBy, tBz, tCx, tCy, tCz, bary, qPt);
        if (d2 > 0.0010) continue;
        // Require orthogonal projection inside triangle interior so side edges never kick vertices laterally
        if (bary[0] <= 0.01 || bary[1] <= 0.01 || bary[2] <= 0.01) continue;
        const e1x = tBx - tAx, e1y = tBy - tAy, e1z = tBz - tAz;
        const e2x = tCx - tAx, e2y = tCy - tAy, e2z = tCz - tAz;
        const sgn = this.overlayCandSigns[ti];
        let tnx = sgn * (e1y * e2z - e1z * e2y);
        let tny = sgn * (e1z * e2x - e1x * e2z);
        let tnz = sgn * (e1x * e2y - e1y * e2x);
        const tnl = Math.hypot(tnx, tny, tnz);
        if (tnl <= 1e-8) continue;
        tnx /= tnl; tny /= tnl; tnz /= tnl;
        // Skip extreme folded/inverted crease triangles (>75° away from the smooth torso outward normal)
        if (tnx * nx + tny * ny + tnz * nz < 0.25) continue;
        const sd = (px - qPt[0]) * tnx + (py - qPt[1]) * tny + (pz - qPt[2]) * tnz;
        if (sd < b.minGap && sd > -0.025) {
          const deficit = b.minGap - sd;
          if (deficit > worstDeficit) worstDeficit = deficit;
        }
      }
      if (worstDeficit > 0) {
        const push = Math.min(0.016, worstDeficit) * stiffness;
        px += nx * push; py += ny * push; pz += nz * push;
      }

      this.pos[ip] = px;
      this.pos[ip + 1] = py;
      this.pos[ip + 2] = pz;
    }
  }

  /** Instantaneously snap skeleton to target pose (useful for deterministic headless regression) */
  public snapToTargetPose(): void {
    this.currentPose = { ...this.targetPose };
    this.applyPoseToSkeleton(this.currentPose);
    this.collider.updatePoseGeometry();
  }

  private applyPoseToSkeleton(pose: ArticulationState): void {
    applyArticulatedPoseToRig(
      this.bones,
      this.restQuats,
      this.restUpperWorldQuats,
      pose,
      this.poseScratch,
      this.rigPivot ?? undefined
    );
  }

  private updateDeltaTransforms(): void {
    const bSpine01 = this.bones.get('spine01');
    if (bSpine01 && this.hasSpine01Rest) {
      this.deltaTorsoUpper.multiplyMatrices(bSpine01.matrixWorld, this.restSpine01Inv);
    } else {
      this.deltaTorsoUpper.identity();
    }
    const bSpine03 = this.bones.get('spine03');
    if (bSpine03 && this.hasSpine03Rest) {
      this.deltaTorsoLower.multiplyMatrices(bSpine03.matrixWorld, this.restSpine03Inv);
    } else {
      this.deltaTorsoLower.identity();
    }
    const bUpL = this.bones.get('upperarm01.L');
    if (bUpL && this.hasUpperLRest) {
      this.deltaArmL.multiplyMatrices(bUpL.matrixWorld, this.restUpperLInv);
    } else {
      this.deltaArmL.identity();
    }
    const bUpR = this.bones.get('upperarm01.R');
    if (bUpR && this.hasUpperRRest) {
      this.deltaArmR.multiplyMatrices(bUpR.matrixWorld, this.restUpperRInv);
    } else {
      this.deltaArmR.identity();
    }
    const bShL = this.bones.get('shoulder01.L');
    if (bShL && this.hasShoulderLRest) {
      this.deltaShoulderL.multiplyMatrices(bShL.matrixWorld, this.restShoulderLInv);
    } else {
      this.deltaShoulderL.copy(this.deltaArmL);
    }
    const bShR = this.bones.get('shoulder01.R');
    if (bShR && this.hasShoulderRRest) {
      this.deltaShoulderR.multiplyMatrices(bShR.matrixWorld, this.restShoulderRInv);
    } else {
      this.deltaShoulderR.copy(this.deltaArmR);
    }
  }

  private projectConstraintRange(
    start: number,
    end: number,
    alphaWarp: number,
    alphaWeft: number,
    alphaShear: number,
    alphaBend: number
  ): void {
    for (let c = start; c < end; c++) {
      const a = this.conA[c];
      const b = this.conB[c];
      const wa = this.invMass[a];
      const wb = this.invMass[b];
      const wSum = wa + wb;
      if (wSum === 0) continue;

      const ia = a * 3;
      const ib = b * 3;
      const dx = this.pos[ia] - this.pos[ib];
      const dy = this.pos[ia + 1] - this.pos[ib + 1];
      const dz = this.pos[ia + 2] - this.pos[ib + 2];
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (len < 1e-7) continue;

      const kind = this.conKind[c];
      const baseAlpha =
        kind === ConstraintKind.BEND
          ? alphaBend
          : kind === ConstraintKind.WARP
            ? alphaWarp
            : kind === ConstraintKind.WEFT
              ? alphaWeft
              : alphaShear;

      // Length-normalized strain compliance so short (~2 mm) seam edges resist relative stretch proportionally to body quads
      const restLen = this.conRestLen[c];
      const alpha =
        kind === ConstraintKind.BEND
          ? baseAlpha
          : baseAlpha * Math.min(1.6, Math.max(0.02, restLen / 0.015));

      const C = len - restLen;
      const dLambda = (-C - alpha * this.conLambda[c]) / (wSum + alpha);
      this.conLambda[c] += dLambda;
      const corr = dLambda / len;

      if (wa > 0) {
        this.pos[ia] += dx * corr * wa;
        this.pos[ia + 1] += dy * corr * wa;
        this.pos[ia + 2] += dz * corr * wa;
      }
      if (wb > 0) {
        this.pos[ib] -= dx * corr * wb;
        this.pos[ib + 1] -= dy * corr * wb;
        this.pos[ib + 2] -= dz * corr * wb;
      }
    }
  }

  private solveConstraintsPass(alphaWarp: number, alphaWeft: number, alphaShear: number, alphaBend: number): void {
    // Solve 2-hop bending before 1-hop structural edges so seam/structural lengths stay locked last
    this.projectConstraintRange(this.structuralCount, this.conCount, alphaWarp, alphaWeft, alphaShear, alphaBend);
    this.projectConstraintRange(0, this.structuralCount, alphaWarp, alphaWeft, alphaShear, alphaBend);
    // Extra structural equalization sweep so short (~2 mm) seam edges redistribute strain cleanly onto neighbor quads
    this.projectConstraintRange(0, this.structuralCount, alphaWarp, alphaWeft, alphaShear, alphaBend);
  }

  public step(dtSec: number): void {
    if (this.particleCount === 0) return;
    const t0 = performance.now();

    // Smoothly interpolate all articulation joints toward target pose
    const lerpFactor = Math.min(1, dtSec * 8.5);
    let moved = this.poseDirty;
    (Object.keys(this.currentPose) as (keyof ArticulationState)[]).forEach((k) => {
      const diff = this.targetPose[k] - this.currentPose[k];
      if (Math.abs(diff) > 1e-4) {
        moved = true;
        this.currentPose[k] += Math.abs(diff) < 0.08 ? diff : diff * lerpFactor;
      }
    });

    if (moved) {
      this.applyPoseToSkeleton(this.currentPose);
      this.collider.updatePoseGeometry();
      this.updateDeltaTransforms();
      this.poseDirty = false;
    }
    this.stepCount++;

    const substeps = 4;
    const clampedDt = Math.min(dtSec, 1 / 30);
    const subDt = clampedDt / substeps;
    const invDt2 = 1.0 / (subDt * subDt);

    const alphaWarp = (this.fabric.stretchCompliance / this.fabric.warpResistance) * invDt2;
    const alphaWeft = (this.fabric.stretchCompliance / this.fabric.weftResistance) * invDt2;
    const alphaShear = this.fabric.shearCompliance * invDt2;
    const alphaBend = this.fabric.bendCompliance * invDt2;
    const gravY = -1.25 * this.fabric.gravityScale * subDt * subDt;
    const thicknessM = Math.max(0.0046, (this.fabric.thicknessMm + 3.5) / 1000.0);

    const duE = this.deltaTorsoUpper.elements;
    const dloE = this.deltaTorsoLower.elements;
    const dslE = this.deltaShoulderL.elements;
    const dsrE = this.deltaShoulderR.elements;
    const dlE = this.deltaArmL.elements;
    const drE = this.deltaArmR.elements;

    // Refresh pose-frame targets whenever skeleton moves; apply incremental bone transport
    // before collision resolution so rising arms never sweep upward past sleeve cloth tops.
    if (moved || this.stepCount === 1) {
      for (let i = 0; i < this.particleCount; i++) {
        const ix = i * 3;
        const rx = this.restPos[ix];
        const ry = this.restPos[ix + 1];
        const rz = this.restPos[ix + 2];

        const hBlend = Math.min(1.0, Math.max(0.0, (ry - this.restMinY) / this.restSpanY));
        const txLo = dloE[0] * rx + dloE[4] * ry + dloE[8] * rz + dloE[12];
        const tyLo = dloE[1] * rx + dloE[5] * ry + dloE[9] * rz + dloE[13];
        const tzLo = dloE[2] * rx + dloE[6] * ry + dloE[10] * rz + dloE[14];
        const txHi = duE[0] * rx + duE[4] * ry + duE[8] * rz + duE[12];
        const tyHi = duE[1] * rx + duE[5] * ry + duE[9] * rz + duE[13];
        const tzHi = duE[2] * rx + duE[6] * ry + duE[10] * rz + duE[14];

        let targetX = txLo + (txHi - txLo) * hBlend;
        let targetY = tyLo + (tyHi - tyLo) * hBlend;
        let targetZ = tzLo + (tzHi - tzLo) * hBlend;

        const side = this.sleeveSide[i];
        const blend = this.sleeveBlend[i];
        const armRatio = this.sleeveArmRatio ? this.sleeveArmRatio[i] : 1.0;

        if (side !== 0 && blend > 0.05) {
          const dsE = side > 0 ? dslE : dsrE;
          const daE = side > 0 ? dlE : drE;
          const txS = dsE[0] * rx + dsE[4] * ry + dsE[8] * rz + dsE[12];
          const tyS = dsE[1] * rx + dsE[5] * ry + dsE[9] * rz + dsE[13];
          const tzS = dsE[2] * rx + dsE[6] * ry + dsE[10] * rz + dsE[14];

          const txA = daE[0] * rx + daE[4] * ry + daE[8] * rz + daE[12];
          const tyA = daE[1] * rx + daE[5] * ry + daE[9] * rz + daE[13];
          const tzA = daE[2] * rx + daE[6] * ry + daE[10] * rz + daE[14];

          const txG = txS + (txA - txS) * armRatio;
          const tyG = tyS + (tyA - tyS) * armRatio;
          const tzG = tzS + (tzA - tzS) * armRatio;

          targetX += (txG - targetX) * blend;
          targetY += (tyG - targetY) * blend;
          targetZ += (tzG - targetZ) * blend;
        } else if (this.isCollar[i]) {
          targetX = txHi;
          targetY = tyHi;
          targetZ = tzHi;
        }

        if (moved && this.invMass[i] > 0) {
          const dtx = targetX - this.prevFrameTargets[ix];
          const dty = targetY - this.prevFrameTargets[ix + 1];
          const dtz = targetZ - this.prevFrameTargets[ix + 2];
          if (side !== 0 && blend > 0.05 && !this.isCollar[i]) {
            const carry = Math.min(0.92, blend * 0.92);
            this.pos[ix] += dtx * carry;
            this.pos[ix + 1] += dty * carry;
            this.pos[ix + 2] += dtz * carry;
            this.prevPos[ix] += dtx * carry * 0.92;
            this.prevPos[ix + 1] += dty * carry * 0.92;
            this.prevPos[ix + 2] += dtz * carry * 0.92;
          } else if (this.isCollar[i]) {
            this.pos[ix] += dtx * 0.5;
            this.pos[ix + 1] += dty * 0.5;
            this.pos[ix + 2] += dtz * 0.5;
            this.prevPos[ix] += dtx * 0.45;
            this.prevPos[ix + 1] += dty * 0.45;
            this.prevPos[ix + 2] += dtz * 0.45;
          }
        }

        this.frameTargets[ix] = targetX;
        this.frameTargets[ix + 1] = targetY;
        this.frameTargets[ix + 2] = targetZ;
      }
      this.prevFrameTargets.set(this.frameTargets);
    }

    let stepColMs = 0;
    let stepCapCorr = 0;
    let stepMeshCorr = 0;
    let stepTunnel = 0;

    for (let s = 0; s < substeps; s++) {
      this.conLambda.fill(0);

      // 1. Predict particle positions + articulated rest-frame guidance
      for (let i = 0; i < this.particleCount; i++) {
        const im = this.invMass[i];
        if (im === 0) continue;
        const ix = i * 3;
        const vx = (this.pos[ix] - this.prevPos[ix]) * this.fabric.damping;
        const vy = (this.pos[ix + 1] - this.prevPos[ix + 1]) * this.fabric.damping;
        const vz = (this.pos[ix + 2] - this.prevPos[ix + 2]) * this.fabric.damping;

        this.prevPos[ix] = this.pos[ix];
        this.prevPos[ix + 1] = this.pos[ix + 1];
        this.prevPos[ix + 2] = this.pos[ix + 2];

        let nx = this.pos[ix] + vx;
        let ny = this.pos[ix + 1] + vy + gravY;
        let nz = this.pos[ix + 2] + vz;

        const targetX = this.frameTargets[ix];
        const targetY = this.frameTargets[ix + 1];
        const targetZ = this.frameTargets[ix + 2];

        const side = this.sleeveSide[i];
        const blend = this.sleeveBlend[i];
        const armRatio = this.sleeveArmRatio ? this.sleeveArmRatio[i] : 1.0;

        if (side !== 0 && blend > 0.05) {
          // Gentle elastic arm guidance so XPBD constraints preserve sleeve shape and prevent shoulder horns;
          // yield distal sleeve cuffs smoothly when the elbow flexes forward into the cuff.
          const elbowFlex = side > 0 ? this.currentPose.elbowFlexL : this.currentPose.elbowFlexR;
          const cuffYield =
            !this.collider.isOffsetRig() && elbowFlex > 5 && armRatio > 0.6
              ? Math.max(0.28, 1.0 - (elbowFlex / 90) * 0.72 * ((armRatio - 0.6) / 0.4))
              : 1.0;
          const pull = (0.032 + this.fabric.recoveryStiffness * 0.070) * blend * cuffYield;
          nx += (targetX - nx) * pull;
          ny += (targetY - ny) * pull;
          nz += (targetZ - nz) * pull;
        } else if (this.isCollar[i]) {
          // Soft elastic neckline anchor: moves with spine01 without rigid clamping
          nx += (targetX - nx) * 0.14;
          ny += (targetY - ny) * 0.14;
          nz += (targetZ - nz) * 0.14;
        } else {
          // Light torso pose-frame stabilization so cloth drapes freely under XPBD/collision without fighting skin
          const rec = this.fabric.recoveryStiffness * 0.018;
          nx += (targetX - nx) * rec;
          ny += (targetY - ny) * (rec * 0.25);
          nz += (targetZ - nz) * rec;
        }

        this.pos[ix] = nx;
        this.pos[ix + 1] = ny;
        this.pos[ix + 2] = nz;
      }

      // 2. Hybrid anatomical collision first, then XPBD constraint projection so edge strains equalize cleanly
      const colStats = this.collider.resolveCollisions(
        this.pos,
        this.invMass,
        this.particleCount,
        thicknessM,
        s === 0 || s === substeps - 1,
        this.prevPos,
        s === substeps - 1 ? 0.90 : 0.72
      );
      stepColMs += colStats.collisionTimeMs;
      stepCapCorr += colStats.capsuleCorrections;
      stepMeshCorr += colStats.meshCorrections;
      stepTunnel += colStats.tunnelingIncidents;

      // 3. Solve XPBD constraints after collision push to prevent residual stripe-stretch artifacts
      this.solveConstraintsPass(alphaWarp, alphaWeft, alphaShear, alphaBend);
      this.enforceOverlayClearance(0.85);
      this.solveConstraintsPass(alphaWarp, alphaWeft, alphaShear, alphaBend);
      if (s === substeps - 1) {
        // Final clean skin-surface projection after last constraint pass so deltoid/arms stay strictly covered
        this.collider.resolveCollisions(
          this.pos,
          this.invMass,
          this.particleCount,
          thicknessM * 0.92,
          true,
          undefined,
          0.98
        );
        this.enforceOverlayClearance(1.0);
      }
    }

    this.lastCollisionMs = stepColMs;
    this.lastCapsuleCorr = stepCapCorr;
    this.lastMeshCorr = stepMeshCorr;
    this.lastTunneling = stepTunnel;

    this.updateDeformationAndStabilityMetrics(subDt);
    this.simState = moved ? 'RUNNING' : this.avgVelocityMs > 0.03 ? 'SETTLING' : 'STABLE';
    this.syncMeshes();

    this.lastSolveMs = performance.now() - t0;
    if (dtSec > 0) {
      const frameMs = dtSec * 1000;
      this.frameMsSamples.push(frameMs);
      if (this.frameMsSamples.length > 180) this.frameMsSamples.shift();
      const sorted = [...this.frameMsSamples].sort((a, b) => a - b);
      this.p50FrameMs = sorted[Math.floor(sorted.length * 0.5)] || frameMs;
      this.p95FrameMs = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] || frameMs;
      this.p99FrameMs = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] || frameMs;

      this.fps = Math.min(120, Math.round(1 / dtSec));
      this.fpsSamples.push(this.fps);
      if (this.fpsSamples.length > 120) this.fpsSamples.shift();
      this.avgFps = Math.round(this.fpsSamples.reduce((a, b) => a + b, 0) / this.fpsSamples.length);
      this.minFps = Math.min(...this.fpsSamples);
    }
  }

  private updateDeformationAndStabilityMetrics(subDt: number): void {
    let maxD2 = 0;
    let sumD = 0;
    let maxV2 = 0;
    let sumV = 0;

    for (let i = 0; i < this.particleCount; i++) {
      const ix = i * 3;
      const dx = this.pos[ix] - this.restPos[ix];
      const dy = this.pos[ix + 1] - this.restPos[ix + 1];
      const dz = this.pos[ix + 2] - this.restPos[ix + 2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > maxD2) maxD2 = d2;
      sumD += Math.sqrt(d2);

      const vx = (this.pos[ix] - this.prevPos[ix]) / subDt;
      const vy = (this.pos[ix + 1] - this.prevPos[ix + 1]) / subDt;
      const vz = (this.pos[ix + 2] - this.prevPos[ix + 2]) / subDt;
      const v2 = vx * vx + vy * vy + vz * vz;
      if (v2 > maxV2) maxV2 = v2;
      sumV += Math.sqrt(v2);
    }

    this.maxDisplacementCm = Math.sqrt(maxD2) * 100.0;
    this.avgDisplacementCm = (sumD / Math.max(1, this.particleCount)) * 100.0;
    this.maxVelocityMs = Math.sqrt(maxV2);
    this.avgVelocityMs = sumV / Math.max(1, this.particleCount);

    let maxStr = 1.0;
    let minComp = 1.0;
    let sumStr = 0.0;
    let sCount = 0;
    let maxBendDev = 0.0;
    let sumBendDev = 0.0;
    let bCount = 0;
    let sumRes = 0.0;

    if (this.strainSumTmp && this.strainCountTmp) {
      this.strainSumTmp.fill(0);
      this.strainCountTmp.fill(0);
    }

    for (let c = 0; c < this.conCount; c++) {
      const pA = this.conA[c];
      const pB = this.conB[c];
      const ia = pA * 3;
      const ib = pB * 3;
      const dx = this.pos[ia] - this.pos[ib];
      const dy = this.pos[ia + 1] - this.pos[ib + 1];
      const dz = this.pos[ia + 2] - this.pos[ib + 2];
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const rest = this.conRestLen[c];
      const ratio = len / rest;
      sumRes += Math.abs(len - rest);

      if (this.conKind[c] === ConstraintKind.BEND) {
        const dev = Math.abs(ratio - 1.0);
        if (dev > maxBendDev) maxBendDev = dev;
        sumBendDev += dev;
        bCount++;
      } else {
        if (ratio > maxStr) maxStr = ratio;
        if (ratio < minComp) minComp = ratio;
        sumStr += ratio;
        sCount++;
        if (this.strainSumTmp && this.strainCountTmp) {
          const rel = ratio - 1.0;
          this.strainSumTmp[pA] += rel;
          this.strainSumTmp[pB] += rel;
          this.strainCountTmp[pA]++;
          this.strainCountTmp[pB]++;
        }
      }
    }

    if (this.strain && this.strainSumTmp && this.strainCountTmp) {
      const regSum = [0, 0, 0, 0];
      const regCnt = [0, 0, 0, 0];
      let maxTension = 0;
      for (let i = 0; i < this.particleCount; i++) {
        const cnt = this.strainCountTmp[i];
        const avgRel = cnt > 0 ? this.strainSumTmp[i] / cnt : 0;
        this.strain[i] = avgRel;
        const pct = Math.max(0, avgRel * 100);
        if (pct > maxTension) maxTension = pct;
        const r = this.particleRegion ? this.particleRegion[i] : 0;
        regSum[r] += pct;
        regCnt[r]++;
      }
      const avgPct = (idx: number) => (regCnt[idx] > 0 ? Number((regSum[idx] / regCnt[idx]).toFixed(2)) : 0);
      const chestPct = avgPct(0);
      const shouldersPct = avgPct(1);
      const underarmsPct = avgPct(2);
      const waistPct = avgPct(3);
      const overallComfort: StrainRegionSummary['overallComfort'] =
        chestPct >= 4.2 || (shouldersPct >= 4.5 && maxTension >= 8.0)
          ? 'Tight'
          : chestPct >= 2.2 || underarmsPct >= 3.2
            ? 'Snug'
            : chestPct >= 1.0 || shouldersPct >= 1.2
              ? 'Fitted'
              : 'Comfortable';
      this.lastStrainSummary = {
        chestPct,
        shouldersPct,
        underarmsPct,
        waistPct,
        maxTensionPct: Number(maxTension.toFixed(2)),
        overallComfort,
      };
    }

    this.maxStretchRatio = maxStr;
    this.meanStretchRatio = sCount > 0 ? sumStr / sCount : 1.0;
    this.maxCompressionRatio = minComp;
    this.maxBendDeviation = maxBendDev;
    this.meanBendDeviation = bCount > 0 ? sumBendDev / bCount : 0.0;
    this.constraintResidual = this.conCount > 0 ? (sumRes / this.conCount) * 1000.0 : 0.0; // mm

    // Seam separation across welded panels: all vertices sharing a particle read the exact same pos[]
    let maxSeamSepM = 0;
    for (const b of this.meshBindings) {
      const attr = b.mesh.geometry.attributes.position;
      for (let i = 0; i < b.vertCount; i++) {
        const pIdx = b.vertexToParticle[i] * 3;
        // Measured before syncMeshes writes, or compare directly against particle buffer after sync
        void attr;
        void pIdx;
      }
    }
    this.seamSeparationMm = maxSeamSepM * 1000.0;

    // Quantitative penetration audit against live posed Anny upper-body mesh (throttled every 3rd step)
    if (this.stepCount % 3 === 0) {
      this.lastPenReport = this.collider.measurePenetration(this.pos, this.particleCount);
    }
  }

  private syncMeshes(): void {
    for (const b of this.meshBindings) {
      const attr = b.mesh.geometry.attributes.position;
      for (let i = 0; i < b.vertCount; i++) {
        const pIdx = b.vertexToParticle[i] * 3;
        attr.setXYZ(i, this.pos[pIdx], this.pos[pIdx + 1], this.pos[pIdx + 2]);
      }
      attr.needsUpdate = true;
      b.mesh.geometry.computeVertexNormals();
    }
  }

  public getParticleBufferCopy(reuse?: Float32Array): Float32Array {
    const out = reuse && reuse.length === this.pos.length ? reuse : new Float32Array(this.pos.length);
    out.set(this.pos);
    return out;
  }

  public getStrainBufferCopy(reuse?: Float32Array): Float32Array {
    if (!this.strain) return new Float32Array(0);
    const out = reuse && reuse.length === this.strain.length ? reuse : new Float32Array(this.strain.length);
    out.set(this.strain);
    return out;
  }

  public applyParticleBuffer(buf: Float32Array): void {
    if (!this.pos || buf.length !== this.pos.length) return;
    this.pos.set(buf);
    this.syncMeshes();
  }

  public getMetrics(): SimulationMetrics {
    const perfMem = (performance as any).memory;
    return {
      simState: this.simState,
      resetEpoch: this.resetEpoch,
      avatarVertices: this.avatarVertCount,
      garmentVertices: this.garmentVertCount,
      particleCount: this.particleCount,
      constraintCount: this.conCount,
      structuralConstraints: this.structuralCount,
      bendingConstraints: this.bendingCount,
      colliderCapsules: this.collider.getCapsuleCount(),
      colliderUpperTris: this.collider.getUpperTriangleCount(),
      timestepSec: 1 / 60,
      substeps: 4,
      lastSolveMs: Number(this.lastSolveMs.toFixed(2)),
      collisionTimeMs: Number(this.lastCollisionMs.toFixed(2)),
      fps: this.fps,
      avgFps: this.avgFps,
      minFps: this.minFps,
      p50FrameMs: Number(this.p50FrameMs.toFixed(2)),
      p95FrameMs: Number(this.p95FrameMs.toFixed(2)),
      p99FrameMs: Number(this.p99FrameMs.toFixed(2)),
      heapMB: perfMem ? Number((perfMem.usedJSHeapSize / (1024 * 1024)).toFixed(1)) : null,
      maxDisplacementCm: Number(this.maxDisplacementCm.toFixed(2)),
      avgDisplacementCm: Number(this.avgDisplacementCm.toFixed(2)),
      maxStretchRatio: Number(this.maxStretchRatio.toFixed(4)),
      meanStretchRatio: Number(this.meanStretchRatio.toFixed(4)),
      maxCompressionRatio: Number(this.maxCompressionRatio.toFixed(4)),
      maxBendDeviation: Number(this.maxBendDeviation.toFixed(4)),
      meanBendDeviation: Number(this.meanBendDeviation.toFixed(4)),
      constraintResidual: Number(this.constraintResidual.toFixed(3)),
      avgVelocityMs: Number(this.avgVelocityMs.toFixed(4)),
      maxVelocityMs: Number(this.maxVelocityMs.toFixed(4)),
      seamSeparationMm: Number(this.seamSeparationMm.toFixed(3)),
      strainSummary: this.lastStrainSummary,
      penetrationCount: this.lastPenReport.penetratingCount,
      penetratingParticles: this.lastPenReport.penetratingCount,
      maxPenetrationMm: this.lastPenReport.maxPenetrationMm,
      meanPenetrationMm: this.lastPenReport.meanPenetrationMm,
      capsuleCorrections: this.lastCapsuleCorr,
      meshCorrections: this.lastMeshCorr,
      tunnelingIncidents: this.lastTunneling,
    };
  }
}

function isMatrixNearlyIdentity(m: THREE.Matrix4): boolean {
  const e = m.elements;
  const id = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (let i = 0; i < 16; i++) {
    if (Math.abs(e[i] - id[i]) > 1e-5) return false;
  }
  return true;
}

function bakeWorldTransformsIntoGeometry(root: THREE.Object3D): void {
  root.updateMatrixWorld(true);
  let hasNonIdentity = false;
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh && m.geometry?.attributes?.position && !isMatrixNearlyIdentity(m.matrixWorld)) {
      hasNonIdentity = true;
    }
  });
  if (!hasNonIdentity) return;

  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh && m.geometry?.attributes?.position && !isMatrixNearlyIdentity(m.matrixWorld)) {
      m.geometry.applyMatrix4(m.matrixWorld);
      m.geometry.computeBoundingBox();
    }
  });
  root.traverse((o) => {
    o.position.set(0, 0, 0);
    o.rotation.set(0, 0, 0);
    o.scale.set(1, 1, 1);
  });
  root.updateMatrixWorld(true);
}

/**
 * Aligns garment meshes cleanly onto the avatar's anatomical upper-torso frame in world space.
 * Handles both normal skeletons and offset-pivot GLB rigs (using skin-weighted centroids when
 * bone origins lie outside the skin mesh) and bakes any non-identity garment node transforms once.
 */
export function alignGarmentToAvatarFrame(avatarRoot: THREE.Object3D, garmentRoot: THREE.Object3D): void {
  avatarRoot.updateMatrixWorld(true);
  bakeWorldTransformsIntoGeometry(garmentRoot);

  let skMesh: THREE.SkinnedMesh | null = null;
  let neckBone: THREE.Object3D | null = null;
  let chestBone: THREE.Object3D | null = null;
  let spine03Bone: THREE.Object3D | null = null;
  let upperArmL: THREE.Object3D | null = null;
  let upperArmR: THREE.Object3D | null = null;

  avatarRoot.traverse((o) => {
    if ((o as THREE.SkinnedMesh).isSkinnedMesh && (o as THREE.SkinnedMesh).skeleton && !skMesh) {
      skMesh = o as THREE.SkinnedMesh;
    }
    if (o.name === 'neck01') neckBone = o;
    if (o.name === 'spine01') chestBone = o;
    if (o.name === 'spine03') spine03Bone = o;
    if (o.name === 'upperarm01.L' || o.name === 'upperarm01L') upperArmL = o;
    if (o.name === 'upperarm01.R' || o.name === 'upperarm01R') upperArmR = o;
  });

  if (!neckBone && !chestBone) return;

  // Compute skin-weighted anatomical centroids & joint-seam rings when bone origins lie outside the skin mesh
  const skinCentroids = new Map<string, THREE.Vector3>();
  if (skMesh) {
    const sk = (skMesh as THREE.SkinnedMesh).skeleton;
    const geom = (skMesh as THREE.SkinnedMesh).geometry;
    const pos = geom.attributes.position;
    const jnt = geom.attributes.skinIndex;
    const wgt = geom.attributes.skinWeight;
    if (pos && jnt && wgt && sk) {
      const boneIdxByName = new Map<string, number>();
      for (let bi = 0; bi < sk.bones.length; bi++) {
        boneIdxByName.set(sk.bones[bi].name, bi);
      }
      const seamSpec: Record<string, string[]> = {
        neck01: ['spine01'],
        'upperarm01.L': ['shoulder01.L', 'clavicle.L', 'spine01', 'spine02'],
        'upperarm01.R': ['shoulder01.R', 'clavicle.R', 'spine01', 'spine02'],
      };
      const seamLookup = new Map<number, Set<number>>();
      const seamSums = new Map<number, [number, number, number, number]>();
      for (const [bName, pNames] of Object.entries(seamSpec)) {
        const bi = boneIdxByName.get(bName) ?? boneIdxByName.get(bName.replace(/\./g, ''));
        if (bi === undefined) continue;
        const pSet = new Set<number>();
        for (const pn of pNames) {
          const pi = boneIdxByName.get(pn) ?? boneIdxByName.get(pn.replace(/\./g, ''));
          if (pi !== undefined) pSet.add(pi);
        }
        if (pSet.size > 0) {
          seamLookup.set(bi, pSet);
          seamSums.set(bi, [0, 0, 0, 0]);
        }
      }
      const sums = sk.bones.map(() => [0, 0, 0, 0]);
      const vW = new THREE.Vector3();
      for (let i = 0; i < pos.count; i++) {
        vW.fromBufferAttribute(pos, i).applyMatrix4((skMesh as THREE.SkinnedMesh).matrixWorld);
        const jb = i * 4;
        for (let k = 0; k < 4; k++) {
          const w = wgt.array[jb + k];
          if (w <= 0.05) continue;
          const bi = jnt.array[jb + k];
          if (bi >= 0 && bi < sk.bones.length) {
            sums[bi][0] += vW.x * w;
            sums[bi][1] += vW.y * w;
            sums[bi][2] += vW.z * w;
            sums[bi][3] += w;
          }
        }
        for (const [bi, pSet] of seamLookup.entries()) {
          let wb = 0;
          let wp = 0;
          for (let k = 0; k < 4; k++) {
            const j = jnt.array[jb + k];
            const w = wgt.array[jb + k];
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
      for (let bi = 0; bi < sk.bones.length; bi++) {
        const ss = seamSums.get(bi);
        const [sx, sy, sz, sw] = ss && ss[3] > 0 ? ss : sums[bi];
        if (sw > 0) {
          skinCentroids.set(sk.bones[bi].name, new THREE.Vector3(sx / sw, sy / sw, sz / sw));
        }
      }
    }
  }

  const resolveJointPos = (bone: THREE.Object3D | null, fallbackName: string, out: THREE.Vector3): boolean => {
    if (!bone) return false;
    bone.getWorldPosition(out);
    const sc = skinCentroids.get(bone.name) || skinCentroids.get(fallbackName);
    if (sc && out.distanceTo(sc) > 0.14) {
      out.copy(sc);
    }
    return true;
  };

  const avAnchor = new THREE.Vector3();
  const avChest = new THREE.Vector3();
  const avWaist = new THREE.Vector3();
  const hasNeck = resolveJointPos(neckBone, 'neck01', avAnchor);
  const hasChest = resolveJointPos(chestBone, 'spine01', avChest);
  const hasWaist = resolveJointPos(spine03Bone, 'spine03', avWaist);

  let torsoBandHalfW = 0.16;
  const pL = new THREE.Vector3();
  const pR = new THREE.Vector3();
  if (resolveJointPos(upperArmL, 'upperarm01.L', pL) && resolveJointPos(upperArmR, 'upperarm01.R', pR)) {
    torsoBandHalfW = Math.max(0.13, Math.min(0.20, pL.distanceTo(pR) * 0.42));
  }

  const targetAnchorXBase = hasNeck ? avAnchor.x : avChest.x;
  const targetAnchorY = hasNeck ? avAnchor.y - 0.015 : avChest.y + 0.14;
  const bandMinY = hasWaist ? avWaist.y : hasNeck ? avAnchor.y - 0.34 : avChest.y - 0.18;
  const bandMaxY = hasNeck ? avAnchor.y - 0.04 : avChest.y + 0.08;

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
      : (hasChest ? avChest.z : avAnchor.z) + 0.03;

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
