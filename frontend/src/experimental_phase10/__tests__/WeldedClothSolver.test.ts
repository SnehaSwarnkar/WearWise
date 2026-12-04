import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { alignGarmentToAvatarFrame, WeldedClothSolver } from '../WeldedClothSolver';
import { ARTICULATED_POSES } from '../ArticulatedPoseLibrary';

function buildMockRiggedAvatar(): THREE.Group {
  const group = new THREE.Group();
  const root = new THREE.Bone();
  root.name = 'root';
  const spine02 = new THREE.Bone();
  spine02.name = 'spine02';
  spine02.position.set(0, 1.03, -0.14);
  root.add(spine02);

  const spine01 = new THREE.Bone();
  spine01.name = 'spine01';
  spine01.position.set(0, 0.12, -0.02);
  spine02.add(spine01);

  const clavL = new THREE.Bone();
  clavL.name = 'clavicleL'; // Tests dot-stripped GLTFLoader name matching
  clavL.position.set(0.02, 0.11, 0.08);
  spine01.add(clavL);

  const upL = new THREE.Bone();
  upL.name = 'upperarm01L';
  upL.position.set(0.14, -0.03, -0.01);
  clavL.add(upL);

  const lowL = new THREE.Bone();
  lowL.name = 'lowerarm01L';
  lowL.position.set(0.16, -0.18, 0.0);
  upL.add(lowL);

  const upR = new THREE.Bone();
  upR.name = 'upperarm01.R'; // Tests dotted name matching
  upR.position.set(-0.16, 0.08, 0.07);
  spine01.add(upR);

  const geom = new THREE.BoxGeometry(0.3, 0.4, 0.2);
  geom.translate(0, 1.05, -0.1);
  const posCount = geom.attributes.position.count;
  const skinIdx = new Uint16Array(posCount * 4);
  const skinWgt = new Float32Array(posCount * 4);
  for (let i = 0; i < posCount; i++) {
    skinIdx[i * 4] = 1; // spine02
    skinWgt[i * 4] = 1.0;
  }
  geom.setAttribute('skinIndex', new THREE.BufferAttribute(skinIdx, 4));
  geom.setAttribute('skinWeight', new THREE.BufferAttribute(skinWgt, 4));

  const skMesh = new THREE.SkinnedMesh(geom, new THREE.MeshBasicMaterial());
  const skeleton = new THREE.Skeleton([root, spine02, spine01, clavL, upL, lowL, upR]);
  skMesh.add(root);
  skMesh.bind(skeleton);
  group.add(skMesh);
  return group;
}

function buildMockTwoPanelGarment(): THREE.Group {
  const group = new THREE.Group();

  // Panel 1: Torso front quad
  const g1 = new THREE.BufferGeometry();
  g1.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([
      -0.15, 0.90, 0.05,
       0.15, 0.90, 0.05,
       0.15, 1.25, 0.05,
      -0.15, 1.25, 0.05,
    ], 3)
  );
  g1.setIndex([0, 1, 2, 0, 2, 3]);
  const m1 = new THREE.Mesh(g1, new THREE.MeshBasicMaterial());
  m1.name = 'PANEL-FRONT-TORSO';

  // Panel 2: Left sleeve sharing coincident seam vertices at x=0.15, y=1.25, z=0.05
  const g2 = new THREE.BufferGeometry();
  g2.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([
      0.15, 0.90, 0.05,
      0.32, 1.05, 0.05,
      0.15, 1.25, 0.05,
    ], 3)
  );
  g2.setIndex([0, 1, 2]);
  const m2 = new THREE.Mesh(g2, new THREE.MeshBasicMaterial());
  m2.name = 'PANEL-SLEEVE-L';

  // Panel 3: Collar sharing top edge
  const g3 = new THREE.BufferGeometry();
  g3.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([
      -0.15, 1.25, 0.05,
       0.15, 1.25, 0.05,
       0.00, 1.32, 0.05,
    ], 3)
  );
  g3.setIndex([0, 1, 2]);
  const m3 = new THREE.Mesh(g3, new THREE.MeshBasicMaterial());
  m3.name = 'PANEL-COLLAR-RIB';

  group.add(m1, m2, m3);
  return group;
}

describe('WeldedClothSolver (Phase 10.4-10.7)', () => {
  it('welds coincident seam vertices across multiple panels and builds structural + bending constraints', () => {
    const solver = new WeldedClothSolver();
    const avatar = buildMockRiggedAvatar();
    const garment = buildMockTwoPanelGarment();

    const rig = solver.bindAvatar(avatar);
    expect(rig.hasSkinnedMesh).toBe(true);
    expect(rig.boneCount).toBe(7);

    solver.bindGarment(garment);
    const m = solver.getMetrics();
    expect(m.garmentVertices).toBe(10); // 4 + 3 + 3
    expect(m.particleCount).toBe(6); // 4 seam vertices welded
    expect(m.structuralConstraints).toBeGreaterThan(0);
    expect(m.bendingConstraints).toBeGreaterThan(0);
    expect(m.seamSeparationMm).toBe(0);
  });

  it('articulates skeleton bones across pose transitions and recovers cleanly on reset', () => {
    const solver = new WeldedClothSolver();
    const avatar = buildMockRiggedAvatar();
    const garment = buildMockTwoPanelGarment();
    solver.bindAvatar(avatar);
    solver.bindGarment(garment);

    const p3 = ARTICULATED_POSES.find((p) => p.id === 'P3')!;
    solver.setTargetPose(p3.state);
    for (let i = 0; i < 30; i++) {
      solver.step(1 / 60);
    }
    const elevated = solver.getMetrics();
    expect(elevated.maxDisplacementCm).toBeGreaterThan(0.5);
    expect(Number.isFinite(elevated.maxStretchRatio)).toBe(true);
    expect(elevated.seamSeparationMm).toBe(0);

    solver.reset();
    const afterReset = solver.getMetrics();
    expect(afterReset.maxDisplacementCm).toBe(0);
    expect(afterReset.simState).toBe('STABLE');
    expect(afterReset.resetEpoch).toBeGreaterThanOrEqual(1);
    expect(afterReset.tunnelingIncidents).toBe(0);
  });

  it('produces distinct mechanical metrics between Waffle Knit (240 GSM) and Structured Poplin (140 GSM)', () => {
    const runWithFabric = (fabId: string) => {
      const solver = new WeldedClothSolver();
      solver.bindAvatar(buildMockRiggedAvatar());
      solver.bindGarment(buildMockTwoPanelGarment());
      solver.setFabric(fabId);
      const p11 = ARTICULATED_POSES.find((p) => p.id === 'P11')!;
      solver.setTargetPose(p11.state);
      for (let i = 0; i < 40; i++) solver.step(1 / 60);
      return solver.getMetrics();
    };

    const knit = runWithFabric('waffle_knit_240');
    const poplin = runWithFabric('rigid_poplin_140');
    expect(knit.maxDisplacementCm).not.toBe(poplin.maxDisplacementCm);
    expect(knit.maxStretchRatio).toBeGreaterThanOrEqual(poplin.maxStretchRatio * 0.99);
    expect(knit.strainSummary).toBeDefined();
    expect(Number.isFinite(knit.strainSummary!.maxTensionPct)).toBe(true);
  });

  it('computes real per-particle relative strain buffers and anatomical elbow articulation', () => {
    const solver = new WeldedClothSolver();
    solver.bindAvatar(buildMockRiggedAvatar());
    solver.bindGarment(buildMockTwoPanelGarment());

    const p8 = ARTICULATED_POSES.find((p) => p.id === 'P8')!;
    solver.setExactPose(p8.state);
    for (let i = 0; i < 20; i++) solver.step(1 / 60);

    const buf = solver.getStrainBufferCopy();
    expect(buf.length).toBe(6);
    expect(Array.from(buf).every((v) => Number.isFinite(v))).toBe(true);
    const m = solver.getMetrics();
    expect(m.strainSummary).toBeDefined();
    expect(['Comfortable', 'Fitted', 'Snug', 'Tight']).toContain(m.strainSummary!.overallComfort);
  });

  it('bounds short (~2 mm) underarm seam edge stretch at 90deg elevation instead of spiking', () => {
    const group = new THREE.Group();
    // Torso panel with a narrow 2.1 mm seam sliver adjacent to the armhole at x=0.16
    const torsoGeom = new THREE.BufferGeometry();
    torsoGeom.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([
        0.00, 0.90, 0.05,
        0.1579, 0.90, 0.05,
        0.16, 0.90, 0.05,
        0.16, 1.18, 0.05,
        0.1579, 1.18, 0.05,
        0.00, 1.18, 0.05,
      ], 3)
    );
    torsoGeom.setIndex([
      0, 1, 4, 0, 4, 5,
      1, 2, 3, 1, 3, 4,
    ]);
    const torsoMesh = new THREE.Mesh(torsoGeom, new THREE.MeshBasicMaterial());
    torsoMesh.name = 'PANEL-FRONT-TORSO';

    const sleeveGeom = new THREE.BufferGeometry();
    sleeveGeom.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([
        0.16, 0.90, 0.05,
        0.34, 1.00, 0.05,
        0.34, 1.15, 0.05,
        0.16, 1.18, 0.05,
      ], 3)
    );
    sleeveGeom.setIndex([0, 1, 2, 0, 2, 3]);
    const sleeveMesh = new THREE.Mesh(sleeveGeom, new THREE.MeshBasicMaterial());
    sleeveMesh.name = 'PANEL-SLEEVE-L';
    group.add(torsoMesh, sleeveMesh);

    const solver = new WeldedClothSolver();
    solver.bindAvatar(buildMockRiggedAvatar());
    solver.bindGarment(group);

    const p3 = ARTICULATED_POSES.find((p) => p.id === 'P3')!;
    solver.setTargetPose(p3.state);
    for (let i = 0; i < 60; i++) solver.step(1 / 60);

    const m = solver.getMetrics();
    expect(Number.isFinite(m.maxStretchRatio)).toBe(true);
    expect(m.maxStretchRatio).toBeLessThan(2.5);
  });

  it('couples unified single-mesh sleeves and prevents forearm collision tunneling at 60deg elbow flexion', () => {
    const group = new THREE.Group();
    // Single-mesh geometry_0 style garment spanning torso and angled A-pose left cuff below underarm
    const geom = new THREE.BufferGeometry();
    geom.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([
        -0.14, 0.92, 0.06,
         0.14, 0.92, 0.06,
         0.16, 1.24, 0.06,
        -0.14, 1.24, 0.06,
         0.33, 1.01, 0.02,
         0.35, 1.12, 0.02,
      ], 3)
    );
    geom.setIndex([
      0, 1, 2, 0, 2, 3,
      1, 4, 5, 1, 5, 2,
    ]);
    const mesh = new THREE.Mesh(geom, new THREE.MeshBasicMaterial());
    mesh.name = 'geometry_0';
    group.add(mesh);

    const solver = new WeldedClothSolver();
    solver.bindAvatar(buildMockRiggedAvatar());
    solver.bindGarment(group);

    const p6 = ARTICULATED_POSES.find((p) => p.id === 'P6')!;
    solver.setTargetPose(p6.state);
    for (let i = 0; i < 45; i++) solver.step(1 / 60);
    const m6 = solver.getMetrics();
    expect(m6.maxPenetrationMm).toBeLessThan(2.0);

    const p3 = ARTICULATED_POSES.find((p) => p.id === 'P3')!;
    solver.setTargetPose(p3.state);
    for (let i = 0; i < 60; i++) solver.step(1 / 60);
    const m3 = solver.getMetrics();
    expect(m3.maxDisplacementCm).toBeGreaterThan(2.0);
    expect(m3.maxPenetrationMm).toBeLessThan(2.0);

    // Top-of-cuff vertex (index 5 in geometry_0) stays above upper-arm axis at 90deg instead of slipping below the arm
    const p3TopCuffY = (mesh.geometry.attributes.position as THREE.BufferAttribute).getY(5);
    const upBone = (solver as any).bones.get('upperarm01.L') as THREE.Bone;
    const loBone = (solver as any).bones.get('lowerarm01.L') as THREE.Bone;
    const pUp = new THREE.Vector3();
    const pLo = new THREE.Vector3();
    upBone.getWorldPosition(pUp);
    loBone.getWorldPosition(pLo);
    const armMidY = 0.5 * (pUp.y + pLo.y);
    expect(p3TopCuffY).toBeGreaterThan(armMidY);

    // Returning from 90deg back to P6 brings the sleeve down cleanly without stiff wings
    solver.setTargetPose(p6.state);
    for (let i = 0; i < 90; i++) solver.step(1 / 60);
    const p6TopCuffY = (mesh.geometry.attributes.position as THREE.BufferAttribute).getY(5);
    expect(p6TopCuffY).toBeLessThan(p3TopCuffY - 0.10);
  });

  it('tracks offset-pivot bone landmarks and applies world/bind transforms exactly once during alignment and collision', () => {
    const group = new THREE.Group();
    const root = new THREE.Bone();
    root.name = 'root';
    const spine01 = new THREE.Bone();
    spine01.name = 'spine01';
    spine01.position.set(0, 1.25, -0.95);
    root.add(spine01);
    const neck01 = new THREE.Bone();
    neck01.name = 'neck01';
    neck01.position.set(0, 0.28, 0.02); // Bone origin displaced ~0.85m behind body & +14cm high vs skin
    spine01.add(neck01);
    const upL = new THREE.Bone();
    upL.name = 'upperarm01L'; // Matches Three.js GLTFLoader PropertyBinding dot-sanitized bone names
    upL.position.set(0.02, 0.04, 0.03);
    spine01.add(upL);
    const loL = new THREE.Bone();
    loL.name = 'lowerarm01L';
    loL.position.set(0.40, -0.50, 0.10);
    upL.add(loL);
    const upR = new THREE.Bone();
    upR.name = 'upperarm01R';
    upR.position.set(-0.02, 0.04, 0.03);
    spine01.add(upR);

    // Subdivided skin torso centered near y=1.22, z=-0.09 (neck vertices inside |x|<0.10), weighted cleanly to bones
    const geom = new THREE.BoxGeometry(0.32, 0.34, 0.18, 4, 4, 2);
    geom.translate(0, 1.22, -0.09);
    const posAttr = geom.attributes.position;
    const skinIdx = new Uint16Array(posAttr.count * 4);
    const skinWgt = new Float32Array(posAttr.count * 4);
    for (let i = 0; i < posAttr.count; i++) {
      const y = posAttr.getY(i);
      const x = posAttr.getX(i);
      if (y > 1.32 && Math.abs(x) < 0.10) {
        skinIdx[i * 4] = 2; // neck01
        skinWgt[i * 4] = 1.0;
      } else if (x > 0.14 && y < 1.20) {
        skinIdx[i * 4] = 4; // lowerarm01L <-> upperarm01L elbow seam
        skinIdx[i * 4 + 1] = 3;
        skinWgt[i * 4] = 0.6;
        skinWgt[i * 4 + 1] = 0.4;
      } else if (x > 0.12) {
        skinIdx[i * 4] = 3; // upperarm01L <-> spine01 glenoid seam
        skinIdx[i * 4 + 1] = 1;
        skinWgt[i * 4] = 0.6;
        skinWgt[i * 4 + 1] = 0.4;
      } else if (x < -0.12) {
        skinIdx[i * 4] = 5; // upperarm01R
        skinWgt[i * 4] = 1.0;
      } else {
        skinIdx[i * 4] = 1; // spine01
        skinWgt[i * 4] = 1.0;
      }
    }
    geom.setAttribute('skinIndex', new THREE.BufferAttribute(skinIdx, 4));
    geom.setAttribute('skinWeight', new THREE.BufferAttribute(skinWgt, 4));

    const skMesh = new THREE.SkinnedMesh(geom, new THREE.MeshBasicMaterial());
    // Apply non-identity mesh scale/offset to verify bindMatrix + matrixWorld are applied exactly once
    skMesh.position.set(0, 0.02, 0);
    skMesh.scale.setScalar(1.0);
    group.add(skMesh);
    group.add(root);
    group.updateMatrixWorld(true);
    const skeleton = new THREE.Skeleton([root, spine01, neck01, upL, loL, upR]);
    skMesh.bind(skeleton);

    const garment = buildMockTwoPanelGarment();
    garment.position.set(0.25, 0.15, 0.30); // Must be baked once & centered on anatomical torso, not z=-0.95 bone origin
    alignGarmentToAvatarFrame(group, garment);

    expect(garment.position.length()).toBeLessThan(1e-5);
    const collar = garment.getObjectByName('PANEL-COLLAR-RIB') as THREE.Mesh;
    collar.geometry.computeBoundingBox();
    const collarCenter = new THREE.Vector3();
    collar.geometry.boundingBox!.getCenter(collarCenter);
    expect(collarCenter.z).toBeGreaterThan(-0.20);
    expect(collarCenter.y).toBeLessThan(1.44);

    const solver = new WeldedClothSolver();
    solver.bindAvatar(group);
    solver.bindGarment(garment);
    expect((solver as any).collider.isOffsetRig()).toBe(true);
    const resolvedNeck = new THREE.Vector3();
    expect((solver as any).collider.getJointWorldPosByName('neck01', resolvedNeck)).toBe(true);
    expect(resolvedNeck.z).toBeGreaterThan(-0.20);
    expect((solver as any).collider.getCapsuleCount()).toBeGreaterThan(0);

    // P3 (90°): runtime pivot retargeting rotates upperarm01 around its anatomical shoulder center rather than z=-0.95
    const restArmWorld = new THREE.Vector3();
    (solver as any).collider.getJointWorldPosByName('upperarm01.L', restArmWorld);
    solver.setTargetPose(ARTICULATED_POSES.find((p) => p.id === 'P3')!.state);
    solver.snapToTargetPose();
    const posedElbowWorld = new THREE.Vector3();
    (solver as any).collider.getJointWorldPosByName('lowerarm01.L', posedElbowWorld);
    expect(posedElbowWorld.z).toBeGreaterThan(-0.25);
    expect(posedElbowWorld.y).toBeGreaterThan(restArmWorld.y - 0.15);

    // Resetting to P0 restores exact bind pose bone position without mutating the GLB/rest frame
    solver.reset();
    expect(upL.position.x).toBeCloseTo(0.02, 5);
    expect(upL.position.z).toBeCloseTo(0.03, 5);
    expect(loL.position.z).toBeCloseTo(0.10, 5);
  });

  it('keeps floating PANEL-POCKET-CHEST strictly in front of PANEL-FRONT-TORSO across rest seating and P3 pose', () => {
    const avatar = buildMockRiggedAvatar();
    const garment = new THREE.Group();

    // Front torso sitting inside the chest collider (z = -0.02 vs chest z = 0.00) so pre-seating pushes torso forward
    const ftGeom = new THREE.PlaneGeometry(0.24, 0.30, 12, 12);
    ftGeom.translate(0, 1.08, -0.02);
    const ftMesh = new THREE.Mesh(ftGeom, new THREE.MeshBasicMaterial());
    ftMesh.name = 'PANEL-FRONT-TORSO';

    // Chest pocket authored 4 mm in front of PANEL-FRONT-TORSO
    const pkGeom = new THREE.PlaneGeometry(0.10, 0.12, 4, 4);
    pkGeom.translate(0.04, 1.12, -0.016);
    const pkMesh = new THREE.Mesh(pkGeom, new THREE.MeshBasicMaterial());
    pkMesh.name = 'PANEL-POCKET-CHEST';

    garment.add(ftMesh, pkMesh);

    const solver = new WeldedClothSolver();
    solver.bindAvatar(avatar);
    solver.bindGarment(garment);

    const checkPocketInFront = () => {
      const pkAttr = pkMesh.geometry.attributes.position as THREE.BufferAttribute;
      const ftAttr = ftMesh.geometry.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < pkAttr.count; i++) {
        const px = pkAttr.getX(i);
        const py = pkAttr.getY(i);
        const pz = pkAttr.getZ(i);
        let nearestFtZ = -Infinity;
        let bestD2 = Infinity;
        for (let j = 0; j < ftAttr.count; j++) {
          const dx = ftAttr.getX(j) - px;
          const dy = ftAttr.getY(j) - py;
          const d2 = dx * dx + dy * dy;
          if (d2 < bestD2) {
            bestD2 = d2;
            nearestFtZ = ftAttr.getZ(j);
          }
        }
        expect(bestD2).toBeLessThan(0.002);
        expect(pz - nearestFtZ).toBeGreaterThanOrEqual(0.0020);
      }
    };

    checkPocketInFront();
    solver.setTargetPose(ARTICULATED_POSES.find((p) => p.id === 'P3')!.state);
    for (let i = 0; i < 30; i++) solver.step(1 / 60);
    checkPocketInFront();
  });
});
