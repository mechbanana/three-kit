// Smoke test for the exported package: runs through the public specifier `three-kit/extras`, so it proves the exports map too.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {ManifoldEvaluator, SolidSweepGeometry, solidifyGeometry, projectBoxUV, symmetrizeMesh, mirrorSubtree, bevelMesh, surfaceMaps, tileNoise, mergeByMaterial} from 'three-kit/extras';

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

test('all ten names are exported', () => {
  for (const f of [ManifoldEvaluator, SolidSweepGeometry, solidifyGeometry, projectBoxUV, symmetrizeMesh, mirrorSubtree, bevelMesh, surfaceMaps, tileNoise, mergeByMaterial]) assert.equal(typeof f, 'function');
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

test('2D Bézier bends support tapered sections and a closed path outline', () => {
  const curve = new THREE.QuadraticBezierCurve(new THREE.Vector2(), new THREE.Vector2(0, 1), new THREE.Vector2(1, 1));
  const taper = SolidSweepGeometry.alongCurve(curve, {steps: 40, radius: t => 0.08 - 0.04 * t});
  assert.ok(closed(taper));
  assert.ok(Math.abs(taper.boundingBox.max.z - 0.08) < 1e-6);
  const profile = new THREE.Shape().absarc(0, 0, 0.06, 0, Math.PI * 2).getPoints(8);
  const pipe = SolidSweepGeometry.alongCurve(curve, {profile, steps: 40});
  assert.ok(closed(pipe));
  const loop = SolidSweepGeometry.alongCurve(new THREE.EllipseCurve(0, 0, 1, 0.5), {closeLoop: true, steps: 64});
  assert.ok(closed(loop));
});
test('station rotation turns the actual oval about its own centre', () => {
  const shape = SolidSweepGeometry.fromStations([0, 1].map(y => ({y, rx: 2, rz: 1, cx: 3, rot: Math.PI / 2})));
  assert.deepEqual(shape.boundingBox.getSize(new THREE.Vector3()).toArray(), [2, 1, 4]);
  assert.equal(shape.boundingBox.min.x, 2);
  assert.ok(closed(shape));
});
test('smoothed circular walls have radial normals at both rims, with sharp caps', () => {
  const g = SolidSweepGeometry.alongCurve(new THREE.LineCurve3(new THREE.Vector3(), new THREE.Vector3(0, 1, 0)),
    {steps: 4, radialSegments: 12, radius: 1, creaseAngle: Math.PI / 4});
  const {position, normal} = g.attributes;
  let walls = 0, caps = 0;
  for (let i = 0; i < position.count; i++) {
    const n = new THREE.Vector3().fromBufferAttribute(normal, i);
    if (Math.abs(n.y) > 0.99999) { caps++; continue; }
    const radial = new THREE.Vector3().fromBufferAttribute(position, i).setY(0).normalize();
    assert.ok(n.distanceTo(radial) < 1e-5);
    walls++;
  }
  assert.ok(walls >= 60 && caps >= 24);
});
test('box projection keeps normalized colours and morphs on split vertices', () => {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0, 0,0,1], 3));
  g.setIndex([0,1,2, 1,3,2]);
  const color = new THREE.InterleavedBuffer(new Uint8Array([128,1, 64,1, 32,1, 16,1]), 2);
  g.setAttribute('color', new THREE.InterleavedBufferAttribute(color, 1, 0, true));
  g.morphAttributes.position = [g.attributes.position.clone()];
  projectBoxUV(g);
  assert.ok(g.attributes.position.count > 4);
  assert.deepEqual(g.morphAttributes.position[0].array, g.attributes.position.array);
  assert.equal(g.attributes.color.array[0], 128);
});
test('surface sampling runs once per texel and rejects invalid dimensions and octaves', () => {
  let calls = 0;
  const out = surfaceMaps(() => ({color: ++calls / 8}), {size: [3, 2]});
  assert.equal(calls, 6);
  assert.equal(out.map.image.data[0], 32);
  assert.throws(() => surfaceMaps(() => ({height: 1}), {size: [2, 0]}), /size/);
  assert.throws(() => surfaceMaps(() => ({height: 1}), {size: 2, tile: 0}), /tile/);
  assert.throws(() => tileNoise(0, 0, 4, {octaves: 0}), /octaves/);
  assert.equal(tileNoise(-0.25, 0.25, 5), tileNoise(0.75, 0.25, 5));
});
test('curved armor and trim share a surface without gaps or overlap', () => {
  const body = new THREE.SphereGeometry(0.5, 40, 24).scale(1, 1.3, 0.82);
  const saved = body.attributes.position.array.slice();
  const region = new THREE.Box3(new THREE.Vector3(-1, -0.14, -1), new THREE.Vector3(1, 0.16, 1));
  const armor = solidifyGeometry(body, 0.025, {region, creaseAngle: 0.7});
  const stripe = solidifyGeometry(body, 0.012, {
    region: new THREE.BoxGeometry(2, 0.06, 2).rotateZ(0.03), baseOffset: 0.025, creaseAngle: 0.7
  });
  assert.deepEqual(body.attributes.position.array, saved);
  assert.ok(closed(armor) && closed(stripe));
  const mat = new THREE.MeshBasicMaterial({side: THREE.DoubleSide});
  const parts = [body, armor, stripe].map(g => new THREE.Mesh(g, mat));
  const ray = new THREE.Raycaster();
  for (let i = 0; i < 40; i++) {
    const a = (i + 0.4) * Math.PI / 20;
    const v = new THREE.Vector3(Math.cos(a), 0, Math.sin(a));
    ray.set(v.clone().multiplyScalar(2).setY(0.004), v.negate());
    const [skin, plate, trim] = parts.map(mesh => ray.intersectObject(mesh).map(hit => hit.distance));
    assert.ok(trim[0] < plate[0] && plate[0] < skin[0]);
    assert.ok(Math.abs(trim[1] - plate[0]) < 1e-6 && Math.abs(plate[1] - skin[0]) < 1e-6);
  }
  const ev = new ManifoldEvaluator();
  assert.equal(ev.intersect(parts[0], parts[1]).geometry.index.count, 0);
  assert.equal(ev.intersect(parts[1], parts[2]).geometry.index.count, 0);
});
test('fitted bands keep their thickness on a capped cylinder and reject missed cuts', () => {
  const body = new THREE.CylinderGeometry(0.5, 0.5, 1, 48);
  const region = new THREE.BoxGeometry(2, 0.2, 2);
  const band = solidifyGeometry(body, 0.025, {region});
  band.computeBoundingBox();
  assert.ok(Math.abs(band.boundingBox.max.x - 0.525) < 0.0001);
  assert.throws(() => solidifyGeometry(body, 0.02, {region: region.translate(0, 5, 0)}), /misses the layer/);
});
test('mirroring respects a manually authored matrix without mutating the source', () => {
  const arm = new THREE.Group();
  arm.matrixAutoUpdate = false;
  arm.matrix.makeTranslation(3, 4, 5);
  const copy = mirrorSubtree(arm);
  assert.equal(arm.matrix.elements[12], 3);
  assert.equal(copy.matrix.elements[12], -3);
});
test('joining preserves animated local frames and clips on nested groups', () => {
  const root = new THREE.Group(), mount = new THREE.Group(), head = box(1,1,1);
  mount.position.x = 4;
  head.name = 'head';
  root.add(mount); mount.add(head);
  const turn = new THREE.AnimationClip('turn', 1, [new THREE.VectorKeyframeTrack('head.position', [0,1], [0,0,0, 2,0,0])]);
  root.animations.push(turn);
  const clipOwner = new THREE.Group();
  clipOwner.animations.push(turn.clone());
  clipOwner.add(box(1,1,1)); root.add(clipOwner);
  mergeByMaterial(root);
  const mixer = new THREE.AnimationMixer(root);
  mixer.clipAction(turn).play(); mixer.update(0.5);
  assert.equal(head.getWorldPosition(new THREE.Vector3()).x, 5);
  assert.equal(clipOwner.parent, root);
});
test('a global keep pattern tests each name independently', () => {
  const root = new THREE.Group(), keep = /^socket/g;
  const sockets = ['socket_L', 'socket_R'].map(name => Object.assign(box(1,1,1), {name}));
  root.add(...sockets);
  mergeByMaterial(root, {keep});
  assert.ok(sockets.every(mesh => mesh.parent === root));
  assert.equal(keep.lastIndex, 0);
});
test('joining respects draw ranges, per-mesh shadows and mirrored tangent handedness', () => {
  const root = new THREE.Group(), a = box(1,1,1), b = box(1,1,1);
  a.material = b.material;
  for (const m of [a,b]) m.geometry.computeTangents();
  a.castShadow = true; a.scale.x = -1; a.geometry.setDrawRange(6, 6);
  root.add(a,b); mergeByMaterial(root);
  assert.equal(root.children.length, 2);
  const caster = root.children.find(m => m.castShadow);
  assert.equal(caster.geometry.index.count, 6);
  assert.equal(caster.geometry.attributes.tangent.getW(0), -a.geometry.attributes.tangent.getW(a.geometry.index.getX(6)));
});
