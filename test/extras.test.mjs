// Smoke test for the exported package: runs through the public specifier `three-kit/extras`, so it proves the exports map too.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {ManifoldEvaluator, SolidSweepGeometry, solidifyGeometry, projectBoxUV, symmetrizeMesh, mirrorSubtree, bevelMesh} from 'three-kit/extras';

// closed = every edge (by welded position) is shared by exactly two triangles
const closed = g => {
  const p = g.attributes.position, idx = g.index ? g.index.array : [...p.array.keys()].map((_, i) => i).slice(0, p.count);
  const key = i => [p.getX(i), p.getY(i), p.getZ(i)].map(v => Math.round(v * 1e5)).join(',');
  const edges = new Map();
  for (let t = 0; t < idx.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = key(idx[t + e]), b = key(idx[t + (e + 1) % 3]), k = a < b ? a + '|' + b : b + '|' + a;
    edges.set(k, (edges.get(k) || 0) + 1);
  }
  return edges.size > 0 && [...edges.values()].every(n => n === 2);
};
const box = (w, h, d, x = 0) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardMaterial()); m.position.x = x; m.updateMatrixWorld(true); return m; };

test('all seven names are exported', () => {
  for (const f of [ManifoldEvaluator, SolidSweepGeometry, solidifyGeometry, projectBoxUV, symmetrizeMesh, mirrorSubtree, bevelMesh]) assert.equal(typeof f, 'function');
});
test('ManifoldEvaluator subtract is watertight', () => {
  const r = new ManifoldEvaluator().subtract(box(1, 1, 1), box(0.4, 2, 0.4));
  assert.ok(r.geometry.attributes.position.count > 0);
  assert.ok(closed(r.geometry));
});
test('SolidSweepGeometry.alongCurve is watertight', () => {
  const g = SolidSweepGeometry.alongCurve(new THREE.CatmullRomCurve3([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0.5, 0.5, 0), new THREE.Vector3(1, 0, 0.3)]), {radius: 0.05});
  assert.ok(closed(g));
});
test('solidifyGeometry turns a sheet into a closed shell', () => {
  assert.ok(closed(solidifyGeometry(new THREE.PlaneGeometry(1, 1, 3, 3), 0.02)));
});
test('mirrorSubtree swaps _L and _R', () => {
  const arm = new THREE.Group(); arm.name = 'arm_L'; arm.position.x = 1;
  const m = mirrorSubtree(arm);
  assert.equal(m.name, 'arm_R'); assert.equal(m.position.x, -1);
});
