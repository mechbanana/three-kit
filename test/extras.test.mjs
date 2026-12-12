// Smoke test for the exported package: runs through the public specifier `three-kit/extras`, so it proves the exports map too.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js';
import {ManifoldEvaluator, SolidSweepGeometry, solidifyGeometry, projectBoxUV, symmetrizeMesh, mirrorSubtree, bevelMesh, colorRamp, surfaceMaps, tileNoise, mergeByMaterial, checkPoseFit, checkSweepFit, checkVisibility, surfacePlacements} from 'three-kit/extras';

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

test('colorRamp samples uneven stops, clamps endpoints and returns working-space colors', () => {
  const end = new THREE.Color('white'), target = new THREE.Color();
  const ramp = colorRamp([[-1, 0], [1, end], [2, '#ff0000']]);
  end.set(0);
  assert.equal(ramp(-3).getHex(), 0);
  assert.equal(ramp(0, target), target);
  assert.equal(target.r, 0.5);
  assert.equal(ramp(1.5).g, 0.5);
  assert.equal(ramp(9).getHex(), 0xff0000);
  const perceptual = colorRamp([[0, 0], [1, 0xffffff]], {space: THREE.SRGBColorSpace});
  assert.ok(Math.abs(perceptual(0.5).r - 0.21404) < 0.0001);
  assert.throws(() => ramp(NaN), /finite/);
  assert.throws(() => colorRamp([[0, 0], [0, 1]]), /increasing/);
  assert.throws(() => colorRamp([[0, 0]]), /two/);
});

test('surfaceMaps packs coverage with color and keeps glow and normal data separate', () => {
  const maps = surfaceMaps((u, v) => ({color: '#c81024', alpha: u, emissive: 0x402010, height: v}),
    {size: 2, wrapT: THREE.ClampToEdgeWrapping});
  const mat = new THREE.MeshPhysicalMaterial(maps);
  assert.equal(mat.transparent, true);
  assert.deepEqual([...mat.map.image.data.slice(0, 8)], [200, 16, 36, 64, 200, 16, 36, 191]);
  assert.deepEqual([...mat.emissiveMap.image.data.slice(0, 4)], [64, 32, 16, 255]);
  assert.equal(mat.emissive.getHex(), 0xffffff);
  assert.equal(mat.emissiveMap.colorSpace, THREE.SRGBColorSpace);
  assert.equal(mat.map.colorSpace, THREE.SRGBColorSpace);
  assert.equal(mat.normalMap.colorSpace, THREE.NoColorSpace);
  assert.equal(mat.normalMap.wrapS, THREE.RepeatWrapping);
  assert.equal(mat.normalMap.wrapT, THREE.ClampToEdgeWrapping);
  assert.ok(mat.normalMap.image.data[1] > 128);
  assert.deepEqual([...surfaceMaps(() => ({alpha: 0.5}), {size: 1}).map.image.data], [255, 255, 255, 128]);
  assert.equal(surfaceMaps(() => ({alpha: 1}), {size: 1}).transparent, undefined);
  assert.throws(() => surfaceMaps(u => ({alpha: u < 0.5 ? 1 : undefined}), {size: 2}), /alpha/);
});

test('solidifyGeometry preserves normalized RGBA paint across rims and clipped walls', () => {
  const sheet = new THREE.PlaneGeometry();
  sheet.setAttribute('color', new THREE.Uint8BufferAttribute([0,0,255,255, 255,0,255,0, 0,0,255,255, 255,0,255,0], 4, true));
  for (const region of [undefined, new THREE.BoxGeometry(0.55, 0.7, 1)]) {
    const {position, color} = solidifyGeometry(sheet, 0.03, {region}).attributes;
    assert.equal(color.count, position.count);
    assert.equal(color.itemSize, 4);
    for (let i = 0; i < color.count; i++) {
      assert.ok(Math.abs(color.getX(i) - (position.getX(i) + 0.5)) < 1e-5);
      assert.ok(Math.abs(color.getW(i) - (0.5 - position.getX(i))) < 1e-5);
      assert.ok(Math.abs(color.getZ(i) - 1) < 1e-5);
    }
  }
});

test('sweep checks locate missing and pinched sections and leave intact geometry alone', () => {
  const curve = new THREE.LineCurve3(new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, 1, 0));
  const hose = new THREE.Mesh(SolidSweepGeometry.alongCurve(curve, {radius: 0.1, radialSegments: 16}));
  const ev = new ManifoldEvaluator();
  const cut = (x, sy) => new THREE.Mesh(new THREE.BoxGeometry(1, sy, 1).translate(x, 0, 0));
  const warnings = [], save = console.warn;
  console.warn = msg => warnings.push(msg);
  try {
    const original = Array.from(hose.geometry.index.array);
    const pinch = ev.fitAgainst(hose, cut(0.48, 0.2));
    const split = ev.fitAgainst(hose, cut(0, 0.2));
    const loss = ev.fitAgainst(new THREE.Mesh(new THREE.BoxGeometry()), cut(0.2, 2));
    const clean = ev.fitAgainst(hose, cut(1.5, 1));
    assert.ok(loss.geometry.index.count);
    assert.deepEqual(checkSweepFit(clean, curve, {radius: 0.1}), []);
    assert.deepEqual(checkSweepFit(hose, curve, {radius: t => 0.1}), []);
    const [issue] = checkSweepFit(pinch, curve, {radius: 0.1});
    assert.ok(issue.at > 0.44 && issue.at < 0.56 && issue.fraction < 0.45 && issue.fraction > 0.32);
    assert.equal(checkSweepFit(split.geometry, curve, {radius: 0.1})[0].fraction, 0);
    assert.deepEqual(checkSweepFit(split, curve, {radius: 0.1, end: 0.4}), []);
    assert.throws(() => checkSweepFit(hose, curve, {radius: -1}), /radius/);
    assert.throws(() => checkSweepFit(hose, curve, {radius: 1, samples: 0}), /samples/);
    assert.deepEqual(Array.from(hose.geometry.index.array), original);
    assert.ok(warnings.some(w => w.includes('sweep diameter')));
    assert.ok(warnings.some(w => w.includes('split from 1 to 2')));
    assert.ok(warnings.some(w => w.includes('removed 80.0%')));
    assert.equal(warnings.length, 3);
    // An end seating is intentional. Keep the full run available to explicit probes.
    const seated = ev.fitAgainst(hose, new THREE.Mesh(new THREE.BoxGeometry(1, 0.1, 1).translate(0, 1, 0)));
    assert.equal(warnings.length, 3);
    assert.equal(checkSweepFit(seated, curve, {radius: 0.1})[0].fraction, 0);
    assert.deepEqual(checkSweepFit(seated, curve, {radius: 0.1, end: 0.9}), []);
  } finally { console.warn = save; }
});

test('visibility respects hierarchy, selected details, glass and open sight lines', () => {
  const root = new THREE.Group(), part = new THREE.Group();
  const led = new THREE.Mesh(new THREE.SphereGeometry(0.1), new THREE.MeshStandardMaterial({emissive: 0xffcc00}));
  led.name = 'led';
  const cover = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshPhysicalMaterial());
  root.add(part); part.add(led, cover);
  root.rotation.z = 0.4; root.position.x = 2; part.scale.set(-1, 1.1, 1);
  assert.deepEqual(checkVisibility(root).map(i => i.mesh), ['led']);
  cover.material.transmission = 1;
  assert.deepEqual(checkVisibility(root), []);
  cover.material.transmission = 0;
  cover.material.transparent = true;
  assert.deepEqual(checkVisibility(root), []);
  cover.material.transparent = false;
  led.material.emissive.set(0);
  assert.deepEqual(checkVisibility(root), []);
  const selected = {include: mesh => mesh === led};
  assert.equal(checkVisibility(root, selected).length, 1);
  led.position.x = 0.65;
  assert.deepEqual(checkVisibility(root, selected), []);
  part.visible = false;
  assert.deepEqual(checkVisibility(root, selected), []);
});

test('a buried emissive group and a split inside a bundle survive merging as diagnostics', () => {
  const lamp = new THREE.MeshStandardMaterial({emissive: 0xffcc66, name: 'status'});
  const shell = new THREE.MeshStandardMaterial();
  const body = new THREE.Mesh(mergeGeometries([
    new THREE.TorusGeometry(0.25, 0.04), new THREE.BoxGeometry()
  ], true), [lamp, shell]);
  assert.deepEqual(checkVisibility(body).map(i => i.material), ['status']);
  shell.visible = false;
  assert.deepEqual(checkVisibility(body), []);

  const path = new THREE.LineCurve3(new THREE.Vector3(0, -1, 0), new THREE.Vector3(0, 1, 0));
  const tube = SolidSweepGeometry.alongCurve(path, {radius: 0.05});
  const bundle = new THREE.Mesh(mergeGeometries([
    tube, new THREE.CylinderGeometry(0.08, 0.08, 0.1, 16).translate(0, 0.4, 0)
  ]));
  assert.deepEqual(checkSweepFit(bundle, path, {radius: 0.05}), []);
  const save = console.warn, warnings = [];
  console.warn = w => warnings.push(w);
  try {
    const fitted = new ManifoldEvaluator().fitAgainst(bundle, new THREE.Mesh(new THREE.BoxGeometry(1, 0.15, 1)));
    assert.equal(checkSweepFit(fitted, path, {radius: 0.05})[0].fraction, 0);
    assert.match(warnings.join(' '), /split from 1 to 2/);
  } finally { console.warn = save; }
});

test('all fifteen names are exported', () => {
  for (const f of [ManifoldEvaluator, SolidSweepGeometry, solidifyGeometry, projectBoxUV, symmetrizeMesh, mirrorSubtree, bevelMesh, colorRamp, surfaceMaps, tileNoise, mergeByMaterial, checkPoseFit, checkSweepFit, checkVisibility, surfacePlacements]) assert.equal(typeof f, 'function');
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

test('a quarter turn rotates both ellipse and custom sweep axes', () => {
  const line = new THREE.LineCurve3(new THREE.Vector3(), new THREE.Vector3(0, 0, 2));
  for (const profile of [null, (t, a) => [0.4*Math.cos(a), 0.1*Math.sin(a)]]) {
    const g = SolidSweepGeometry.alongCurve(line, {profile, radius: [0.4, 0.1], up: [1, 0, 0], twist: Math.PI/2, radialSegments: 24});
    const tip = new THREE.Box3().setFromPoints(g.parameters.sections.at(-1));
    assert.ok(Math.abs(tip.max.x - 0.1) < 1e-7 && Math.abs(tip.max.y - 0.4) < 1e-7);
    assert.ok(closed(g));
  }
});

test('lofts interpolate uneven stations without overshooting or pinching the waist', () => {
  const stations = [{y: 0, rx: 0}, {y: 0.2, rx: 0.7}, {y: 0.9, rx: 0.08}, {y: 2, rx: 0.3}, {y: 3, rx: 0}];
  const g = SolidSweepGeometry.fromStations(stations, {stepsPerSpan: 8, creaseAngle: Math.PI / 4});
  assert.equal(g.parameters.sections.length, 33);
  for (let i = 0; i < 32; i++) {
    const j = Math.floor(i/8), r = g.parameters.sections[i][0].z, ends = [stations[j].rx, stations[j+1].rx];
    assert.ok(r >= Math.min(...ends) && r <= Math.max(...ends));
  }
  assert.ok(closed(g));
  assert.throws(() => SolidSweepGeometry.fromStations(stations, {stepsPerSpan: 0}), /stepsPerSpan/);
  assert.throws(() => SolidSweepGeometry.fromStations([stations[1], stations[1]], {stepsPerSpan: 3}), /strictly/);
});

test('pointed sweeps close with a fan and no zero-area faces', () => {
  const line = new THREE.LineCurve3(new THREE.Vector3(), new THREE.Vector3(0, 1, 0));
  const g = SolidSweepGeometry.alongCurve(line, {radius: t => 0.25 * (1 - t)});
  assert.ok(closed(g));
  const p = g.attributes.position, tri = new THREE.Triangle();
  for (let i = 0; i < g.index.count; i += 3) {
    tri.setFromAttributeAndIndices(p, ...g.index.array.slice(i, i+3));
    assert.ok(tri.getArea() > 0);
  }
  assert.ok(g.parameters.sections.at(-1).every(v => v.equals(line.v2)));
  assert.throws(() => SolidSweepGeometry.alongCurve(line, {radius: t => Math.abs(t - 0.5)}), /point/);
});

test('smoothUnion fills the crease, respects parent transforms and closes the mesh', () => {
  const a = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 24)), b = a.clone();
  const root = new THREE.Group();
  root.add(a, b); root.position.x = 2;
  a.position.x = -0.5; b.position.x = 0.5;
  const ev = new ManifoldEvaluator();
  const result = ev.smoothUnion(a, b, 0.5, {resolution: 24});
  assert.ok(closed(result.geometry));
  const ray = new THREE.Raycaster(new THREE.Vector3(2, 2, 0.01), new THREE.Vector3(0, -1, 0));
  const hit = ray.intersectObject(result)[0].point;
  assert.ok(hit.y > 0.96 && hit.y < 1.04);
  assert.equal(a.position.x, -0.5);
  assert.equal(result.material, a.material);
  assert.throws(() => ev.smoothUnion(a,b,-1), /radius/);
  assert.throws(() => ev.smoothUnion(a,b,0.1,{resolution: 1000}), /resolution/);
});

test('surface placements are seeded, spaced, filtered and face outwards', () => {
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 36, 24));
  mesh.geometry.setAttribute('color', mesh.geometry.attributes.normal.clone());
  const opts = {seed: 3, spacing: 0.18, filter: p => p.y > 0};
  const matrices = surfacePlacements(mesh, 40, opts);
  assert.deepEqual(matrices, surfacePlacements(mesh, 40, opts));
  const points = matrices.map(m => new THREE.Vector3().setFromMatrixPosition(m));
  matrices.forEach((m,i) => {
    assert.ok(points[i].y > 0);
    assert.ok(new THREE.Vector3(0,1,0).transformDirection(m).dot(points[i]) > 0.99);
    for (let j = 0; j < i; j++) assert.ok(points[i].distanceTo(points[j]) >= 0.18);
  });
  assert.throws(() => surfacePlacements(mesh, 2, {spacing: 3}), /placed 1/);
});

function bindTestSkin(geometry) {
  const p = geometry.attributes.position, ids = [], weights = [];
  for (let i = 0; i < p.count; i++) {
    ids.push(p.getY(i) > 0 ? 1 : 0, 0, 0, 0); weights.push(1, 0, 0, 0);
  }
  geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(ids, 4));
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));
  const skin = new THREE.SkinnedMesh(geometry);
  const bones = [new THREE.Bone(), new THREE.Bone()];
  bones[0].name = 'base_L'; bones[1].name = 'tip_L';
  skin.add(...bones); skin.bind(new THREE.Skeleton(bones));
  return skin;
}

test('fitted cuts interpolate by bone id, carry morph deltas and preserve unmoved vertices', () => {
  const g = new THREE.CylinderGeometry(0.5, 0.5, 2, 32);
  bindTestSkin(g);
  const morph = g.attributes.position.clone().applyMatrix4(new THREE.Matrix4().makeTranslation(0.1,0,0));
  morph.name = 'lift'; g.morphAttributes.position = [morph];
  const layer = solidifyGeometry(g, 0.02, {region: new THREE.BoxGeometry(2, 0.4, 2)});
  const {position, skinIndex, skinWeight} = layer.attributes;
  assert.equal(layer.morphAttributes.position[0].name, 'lift');
  for (let i = 0; i < position.count; i++) {
    const w = skinIndex.getX(i) === 1 ? skinWeight.getX(i) : skinWeight.getY(i);
    assert.ok(Math.abs(w - (position.getY(i) + 1) / 2) < 1e-5);
    assert.ok(Math.abs(skinWeight.getX(i) + skinWeight.getY(i) - 1) < 1e-6);
    assert.ok(Math.abs(layer.morphAttributes.position[0].getX(i) - position.getX(i) - 0.1) < 1e-6);
  }
  const sheet = new THREE.PlaneGeometry();
  bindTestSkin(sheet);
  sheet.morphTargetsRelative = true;
  sheet.morphAttributes.position = [new THREE.Float32BufferAttribute(new Array(12).fill(0.2), 3)];
  const thick = solidifyGeometry(sheet, 0.02);
  assert.equal(thick.attributes.skinIndex.count, thick.attributes.position.count);
  assert.ok(thick.morphTargetsRelative && thick.morphAttributes.position[0].array.every(v => Math.abs(v - 0.2) < 1e-6));
});

test('mirrored limbs have independent bones, inverse matrices and deformations', () => {
  const arm = bindTestSkin(new THREE.BoxGeometry()), reflected = mirrorSubtree(arm);
  const bone = reflected.skeleton.bones[1];
  assert.equal(bone, reflected.getObjectByName('tip_R'));
  assert.notEqual(arm.skeleton.boneInverses[1], reflected.skeleton.boneInverses[1]);
  bone.position.x = 1;
  reflected.updateMatrixWorld(true);
  assert.equal(arm.skeleton.bones[1].position.x, 0);
  const v = reflected.getVertexPosition(0, new THREE.Vector3()).applyMatrix4(reflected.matrixWorld);
  assert.ok(Math.abs(v.x + 1.5) < 1e-6);
  arm.remove(arm.skeleton.bones[0]);
  assert.throws(() => mirrorSubtree(arm), /full skeleton/);
});

test('pose checking detects a mid-clip gap and an overlap without moving the source', () => {
  const root = new THREE.Group(), a = box(1,1,1), b = box(1,1,1,1);
  a.name = 'base'; b.name = 'lid'; root.add(a,b);
  const clip = new THREE.AnimationClip('open', 1, [new THREE.NumberKeyframeTrack('lid.position[x]', [0,0.5,1], [1,1.3,0.9])]);
  const issues = checkPoseFit(root, [['base', 'lid']], {clip, samples: 3});
  assert.deepEqual(issues.map(i => [i.time, i.kind]), [[0.5,'gap'], [1,'overlap']]);
  assert.equal(b.position.x, 1);
  assert.deepEqual(checkPoseFit(root, [[a,b]]), []);
  assert.equal(checkPoseFit(root, [[a,b,0.1]])[0].kind, 'clearance');
  assert.throws(() => checkPoseFit(root, [[a,'missing']]), /unique mesh/);
  const renamed = clip.clone();
  renamed.tracks[0].name = b.uuid + '.position[x]';
  assert.deepEqual(checkPoseFit(root, [[a,b]], {clip: renamed, samples: 3}), issues);
  renamed.tracks[0].name = 'missing.position[x]';
  assert.throws(() => checkPoseFit(root, [[a,b]], {clip: renamed}), /unresolved clip/);
});

test('pose checking evaluates skinned and morphed geometry', () => {
  const root = new THREE.Group(), mesh = bindTestSkin(new THREE.BoxGeometry()), other = box(1,1,1,1);
  root.add(mesh, other);
  const clip = new THREE.AnimationClip('bend', 1, [new THREE.NumberKeyframeTrack('tip_L.position[x]', [0,1], [0,0.25])]);
  assert.equal(checkPoseFit(root, [[mesh,other]], {clip, samples: 2})[0].kind, 'overlap');
  assert.equal(mesh.skeleton.bones[1].position.x, 0);
  other.geometry.morphAttributes.position = [other.geometry.attributes.position.clone().applyMatrix4(new THREE.Matrix4().makeTranslation(0.2,0,0))];
  other.updateMorphTargets();
  other.morphTargetInfluences[0] = 1;
  assert.equal(checkPoseFit(root, [[mesh, other]])[0].kind, 'gap');
});
