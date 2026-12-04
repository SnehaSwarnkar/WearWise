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
  alignGarmentToAvatarFrame,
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
