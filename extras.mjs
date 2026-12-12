// Kit extras runtime: ManifoldEvaluator. A closed-solid boolean on manifold-3d for the objects of the REAL three-bvh-csg package (Brush, Operation, OperationGroup and the
// operation constants are that package's own; nothing of them is re-implemented here). It has the same call shape as the package's Evaluator (evaluate(a, b, operation),
// evaluateHierarchy(root, target), the same attributes, useGroups, consolidateGroups and removeUnusedMaterials fields) and returns a watertight, indexed mesh.
// The gap it fills: three-bvh-csg splits triangles itself and does not promise a watertight (closed, manifold) result on coplanar or touching input; manifold-3d does.
import * as THREE from 'three';
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js';
import {MeshSurfaceSampler} from 'three/addons/math/MeshSurfaceSampler.js';
import {clone as cloneSkeleton} from 'three/addons/utils/SkeletonUtils.js';
import {MeshBVH} from 'three-mesh-bvh';
import Module from 'manifold-3d';

const wasm = await Module();
wasm.setup();
const {Manifold, Mesh: ManifoldMesh} = wasm;

// the values of three-bvh-csg's own constants (a test compares them with the package's exports)
const ADDITION = 0, SUBTRACTION = 1, REVERSE_SUBTRACTION = 2, INTERSECTION = 3, DIFFERENCE = 4;

// fallback Brush-compatible mesh when an input was not constructed from the real Brush/Operation class
class SolidMesh extends THREE.Mesh {
  constructor(geometry, material) { super(geometry, material); this.isBrush = true; }
  prepareGeometry() {}
  markUpdated() {}
  isDirty() { return false; }
  disposeCacheData() {}
}
const makeBrush = (protoSource, geometry, material) => {
  const Ctor = protoSource?.isOperation ? Object.getPrototypeOf(protoSource.constructor)
    : protoSource?.isBrush && typeof protoSource.prepareGeometry === 'function' ? protoSource.constructor : SolidMesh;
  return new Ctor(geometry, material);
};

const ATTR = {position: 3, uv: 2, uv1: 2, normal: 3, tangent: 4, color: 3};
const resolveWidths = (names, ...geos) => names.map(k => (k === 'position' || k === 'normal') ? 3 : (geos.find(g => g?.attributes?.[k])?.attributes?.[k]?.itemSize ?? ATTR[k] ?? 3));

function updateAncestors(obj) {
  let r = obj;
  while (r.parent) r = r.parent;
  r.updateMatrixWorld(true);
}

// One brush as a manifold-3d solid in the frame given by `toFrame` (a Matrix4), always emitting a uniform attribute layout matching `names`/`widths`.
function toManifold(brush, toFrame, names, widths, label, useGroups = true) {
  let g = brush.geometry;
  if (!g?.attributes?.position) throw new Error(`ManifoldEvaluator: ${label} has no position attribute`);
  if (names.includes('normal') && !g.attributes.normal) g = applyCreasedNormals(g, 0);
  const pos = g.attributes.position;
  const n = pos.count, m = toFrame, nm = new THREE.Matrix3().getNormalMatrix(m), det = m.determinant();
  const numProp = widths.reduce((a, b) => a + b, 0), vp = new Float32Array(n * numProp), v = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    let o = i * numProp;
    for (let k = 0; k < names.length; k++) {
      const nmKey = names[k], w = widths[k], a = g.attributes[nmKey];
      if (nmKey === 'position') { v.fromBufferAttribute(pos, i).applyMatrix4(m); vp[o++] = v.x; vp[o++] = v.y; vp[o++] = v.z; }
      else if (nmKey === 'normal') { if (a) { v.fromBufferAttribute(a, i).applyMatrix3(nm).normalize(); vp[o++] = v.x; vp[o++] = v.y; vp[o++] = v.z; } else { vp[o++] = 0; vp[o++] = 1; vp[o++] = 0; } }
      else if (nmKey === 'tangent') {
        if (a) {
          v.set(a.getX(i), a.getY(i), a.getZ(i)).transformDirection(m);
          if (w >= 1) vp[o++] = v.x;
          if (w >= 2) vp[o++] = v.y;
          if (w >= 3) vp[o++] = v.z;
          if (w >= 4) vp[o++] = (a.itemSize >= 4 ? a.getW(i) : 1) * (det < 0 ? -1 : 1);
          for (let c = 4; c < w; c++) vp[o++] = 0;
        } else {
          const def = [1, 0, 0, 1];
          for (let c = 0; c < w; c++) vp[o++] = def[c] ?? 0;
        }
      }
      else if (a) for (let c = 0; c < w; c++) vp[o++] = c < a.itemSize ? a.getComponent(i, c) : (nmKey === 'color' && c === 3 ? 1 : 0);
      else for (let c = 0; c < w; c++) vp[o++] = (nmKey === 'color' && c === 3 ? 1 : 0);
    }
  }
  // Weld by position so box/extrude corners merge while duplicated corner UVs and normals stay in vp.
  let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) { lo[c] = Math.min(lo[c], vp[i * numProp + c]); hi[c] = Math.max(hi[c], vp[i * numProp + c]); }
  const q = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-9) * 1e-7, first = new Map(), rep = new Uint32Array(n), from = [], to = [];
  for (let i = 0; i < n; i++) {
    const key = `${Math.round(vp[i * numProp] / q)},${Math.round(vp[i * numProp + 1] / q)},${Math.round(vp[i * numProp + 2] / q)}`, f = first.get(key);
    if (f === undefined) { first.set(key, i); rep[i] = i; } else { rep[i] = f; from.push(i); to.push(f); }
  }
  const index = g.index, ntri = (index ? index.count : n) / 3, groups = useGroups && g.groups?.length ? g.groups.map(x => ({...x})) : [{start: 0, count: ntri * 3, materialIndex: 0}];
  const tris = [], runIndex = [], runGroup = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const s = groups[gi].start / 3, c = Math.min(groups[gi].count, ntri * 3 - groups[gi].start) / 3;
    const before = tris.length;
    for (let t = s; t < s + c; t++) {
      const a = index ? index.getX(t * 3) : t * 3, b = index ? index.getX(t * 3 + 1) : t * 3 + 1, cc = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      if (rep[a] === rep[b] || rep[b] === rep[cc] || rep[a] === rep[cc]) continue;
      if (det < 0) tris.push(a, cc, b); else tris.push(a, b, cc);
    }
    if (tris.length > before) { runIndex.push(before); runGroup.push(gi); }
  }
  const id0 = Manifold.reserveIDs(groups.length);
  const mesh = new ManifoldMesh({numProp, vertProperties: vp, triVerts: Uint32Array.from(tris), mergeFromVert: Uint32Array.from(from), mergeToVert: Uint32Array.from(to), runIndex: Uint32Array.from(runIndex), runOriginalID: Uint32Array.from(runGroup.map(gi => id0 + gi))});
  let man;
  try { man = Manifold.ofMesh(mesh); } catch (e) { throw new Error(`ManifoldEvaluator: ${label} is not a closed manifold solid (${e.message || e}); a solid cut needs closed geometry such as a Box, Cylinder, Sphere or Extrude (or LoopSubdivision with {split: false}), not a plane or an open surface. This one is a ${g.type}; for a hose, seam or piping use SolidSweepGeometry.alongCurve(curve, {radius}), which is capped where TubeGeometry is open`); }
  if (man.status() !== 'NoError') throw new Error(`ManifoldEvaluator: ${label} is not a closed manifold solid (${man.status()}); a solid cut needs closed geometry such as a Box, Cylinder, Sphere or Extrude (or LoopSubdivision with {split: false}), not a plane or an open surface. This one is a ${g.type}; for a hose, seam or piping use SolidSweepGeometry.alongCurve(curve, {radius}), which is capped where TubeGeometry is open`);
  return {man, names, widths, numProp, id0, groups};
}

const operationName = op => ['ADDITION', 'SUBTRACTION', 'REVERSE_SUBTRACTION', 'INTERSECTION', 'DIFFERENCE', 'HOLLOW_SUBTRACTION', 'HOLLOW_INTERSECTION'][op] ?? String(op);

function signedVolumeOf(posAttr, indexArr) {
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), cross = new THREE.Vector3();
  const nTri = (indexArr ? indexArr.length : posAttr.count) / 3;
  let vol = 0;
  for (let t = 0; t < nTri; t++) {
    const i0 = indexArr ? indexArr[t * 3] : t * 3;
    const i1 = indexArr ? indexArr[t * 3 + 1] : t * 3 + 1;
    const i2 = indexArr ? indexArr[t * 3 + 2] : t * 3 + 2;
    a.fromBufferAttribute(posAttr, i0);
    b.fromBufferAttribute(posAttr, i1);
    c.fromBufferAttribute(posAttr, i2);
    cross.crossVectors(b, c);
    vol += a.dot(cross) / 6;
  }
  return vol;
}

function flipTriangleWinding(indexArr) {
  for (let i = 0; i < indexArr.length; i += 3) {
    const tmp = indexArr[i + 1];
    indexArr[i + 1] = indexArr[i + 2];
    indexArr[i + 2] = tmp;
  }
  return indexArr;
}

function validateCreaseAngle(creaseAngle, caller = 'creaseAngle') {
  if (!Number.isFinite(creaseAngle) || creaseAngle < 0 || creaseAngle > Math.PI) {
    throw new Error(`${caller}: creaseAngle must be in radians in [0, Math.PI] (got ${creaseAngle}; for degrees use deg * Math.PI / 180)`);
  }
}

// Copy stored components, not decoded colours/weights, when UVs or normals split a vertex.
function remapAttribute(attr, order) {
  const {array, itemSize, normalized} = attr;
  const stride = attr.isInterleavedBufferAttribute ? attr.data.stride : itemSize;
  const offset = attr.isInterleavedBufferAttribute ? attr.offset : 0;
  const values = new array.constructor(order.length * itemSize);
  for (let i = 0; i < order.length; i++) {
    const start = order[i] * stride + offset;
    for (let j = 0; j < itemSize; j++) values[i * itemSize + j] = array[start + j];
  }
  const Attribute = attr.isFloat16BufferAttribute ? THREE.Float16BufferAttribute : THREE.BufferAttribute;
  const out = new Attribute(values, itemSize, normalized);
  out.name = attr.name;
  if (attr.gpuType !== undefined) out.gpuType = attr.gpuType;
  return out;
}

function applyCreasedNormals(geometry, creaseAngle) {
  validateCreaseAngle(creaseAngle, 'applyCreasedNormals');
  const pos = geometry.attributes.position;
  if (!pos || pos.count === 0) return geometry;
  const idx = geometry.index?.array;
  const nTri = (idx ? idx.length : pos.count) / 3;
  const cosThr = creaseAngle > 0 ? Math.cos(creaseAngle) : 1 - 1e-6; // 0: only coplanar faces share a normal
  geometry.computeBoundingBox();
  const sz = geometry.boundingBox.getSize(new THREE.Vector3());
  const S = Math.max(sz.x, sz.y, sz.z, 1e-9);
  const Q = 1e-6 * S;
  const qKey = new Array(pos.count);
  const byPos = new Map();
  for (let i = 0; i < pos.count; i++) {
    const k = `${Math.round(pos.getX(i) / Q)},${Math.round(pos.getY(i) / Q)},${Math.round(pos.getZ(i) / Q)}`;
    qKey[i] = k;
  }
  const triN = new Float32Array(nTri * 3);
  // Weight a smooth face by its corner angle. A quad's diagonal must not give its two corners twice the influence.
  const angles = creaseAngle > 0 ? new Float32Array(nTri * 3) : null;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), fn = new THREE.Vector3();
  for (let t = 0; t < nTri; t++) {
    const i0 = idx ? idx[t * 3] : t * 3;
    const i1 = idx ? idx[t * 3 + 1] : t * 3 + 1;
    const i2 = idx ? idx[t * 3 + 2] : t * 3 + 2;
    a.fromBufferAttribute(pos, i0); b.fromBufferAttribute(pos, i1); c.fromBufferAttribute(pos, i2);
    fn.crossVectors(e1.subVectors(b, a), e2.subVectors(c, a));
    const len = fn.length();
    if (angles) {
      const dot = e1.dot(e2);
      angles[t * 3] = Math.atan2(len, dot);
      angles[t * 3 + 1] = Math.atan2(len, e1.lengthSq() - dot);
      angles[t * 3 + 2] = Math.atan2(len, e2.lengthSq() - dot);
    }
    if (len > 0) fn.divideScalar(len);
    triN[t * 3] = fn.x; triN[t * 3 + 1] = fn.y; triN[t * 3 + 2] = fn.z;
    let corner = t * 3;
    for (const vi of [i0, i1, i2]) {
      const k = qKey[vi];
      let arr = byPos.get(k);
      if (!arr) { arr = []; byPos.set(k, arr); }
      arr.push(corner++);
    }
  }
  const attrNames = Object.keys(geometry.attributes).filter(k => k !== 'normal');
  const order = [], outNorm = [], outIdx = [], cornerMap = new Map();
  for (let t = 0; t < nTri; t++) {
    const nx = triN[t * 3], ny = triN[t * 3 + 1], nz = triN[t * 3 + 2];
    for (let c0 = 0; c0 < 3; c0++) {
      const vi = idx ? idx[t * 3 + c0] : t * 3 + c0;
      const list = byPos.get(qKey[vi]);
      let sx = 0, sy = 0, sz0 = 0;
      for (let m = 0; m < list.length; m++) {
        const corner = list[m], offset = corner - corner % 3;
        const x2 = triN[offset], y2 = triN[offset + 1], z2 = triN[offset + 2];
        if (nx * x2 + ny * y2 + nz * z2 >= cosThr) {
          const w = angles ? angles[corner] : 1;
          sx += x2 * w; sy += y2 * w; sz0 += z2 * w;
        }
      }
      if (!Math.hypot(sx, sy, sz0)) for (const corner of list) { // zero-area face
        const offset = corner - corner % 3;
        sx += triN[offset]; sy += triN[offset + 1]; sz0 += triN[offset + 2];
      }
      if (!Math.hypot(sx, sy, sz0)) sy = 1;
      const sl = Math.hypot(sx, sy, sz0);
      const fx = sx / sl, fy = sy / sl, fz = sz0 / sl;
      const ck = `${vi}|${Math.round(fx * 1e5)},${Math.round(fy * 1e5)},${Math.round(fz * 1e5)}`;
      let id = cornerMap.get(ck);
      if (id === undefined) {
        id = outNorm.length / 3;
        cornerMap.set(ck, id);
        order.push(vi);
        outNorm.push(fx, fy, fz);
      }
      outIdx.push(id);
    }
  }
  const out = new THREE.BufferGeometry();
  for (const k of attrNames) out.setAttribute(k, remapAttribute(geometry.attributes[k], order));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(outNorm, 3));
  const vertCount = outNorm.length / 3;
  out.setIndex(vertCount > 65535 ? new THREE.Uint32BufferAttribute(outIdx, 1) : new THREE.Uint16BufferAttribute(outIdx, 1));
  for (const g of geometry.groups || []) out.addGroup(g.start, g.count, g.materialIndex);
  return out;
}

function countSliversManifold(man, S) {
  const gm = man.getMesh(), v = gm.vertProperties, t = gm.triVerts, np = gm.numProp;
  const minA2 = 2e-12 * S * S;
  let sl = 0;
  for (let i = 0; i < t.length; i += 3) {
    const a = t[i] * np, b = t[i + 1] * np, c = t[i + 2] * np;
    const e0x = v[b] - v[a], e0y = v[b + 1] - v[a + 1], e0z = v[b + 2] - v[a + 2];
    const e1x = v[c] - v[a], e1y = v[c + 1] - v[a + 1], e1z = v[c + 2] - v[a + 2];
    const e2x = v[c] - v[b], e2y = v[c + 1] - v[b + 1], e2z = v[c + 2] - v[b + 2];
    const a2 = Math.hypot(e0y * e1z - e0z * e1y, e0z * e1x - e0x * e1z, e0x * e1y - e0y * e1x);
    const ml2 = Math.max(
      e0x * e0x + e0y * e0y + e0z * e0z,
      e1x * e1x + e1y * e1y + e1z * e1z,
      e2x * e2x + e2y * e2y + e2z * e2z,
    );
    if (a2 < minA2 || (a2 > 0 && ml2 / a2 > 80)) sl++;
  }
  return sl;
}

// Meshes a boolean returned: closed by construction. checks.mjs reads the same registry and warns if one is not watertight (nothing is added to the object itself).
const SOLIDS = (globalThis[Symbol.for('three-kit.solids')] ??= new WeakSet());

// A boolean leaves needle triangles (two corners nearly on one point). Each edge shorter than tol x the part's size is collapsed, only where the surface stays manifold
// (the two ends share no neighbour beyond the two faces on that edge) and no face turns over. Every corner keeps its own uv, normal and material group.
function collapseShortEdges(rows, posAt, index, groups, tol) {
  const at = (i, k) => rows[i][posAt + k], lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < rows.length; i++) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], at(i, k)); hi[k] = Math.max(hi[k], at(i, k)); }
  const S = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-9), eps = tol * S;
  const ids = new Map(), cls = [], members = [];
  for (let i = 0; i < rows.length; i++) {
    const key = `${at(i, 0)},${at(i, 1)},${at(i, 2)}`;   // exactly one point; points merely close are an edge for the collapse below
    let c = ids.get(key);
    if (c === undefined) { c = members.length; ids.set(key, c); members.push([]); }
    cls[i] = c; members[c].push(i);
  }
  const n = index.length / 3, tri = Array.from({length: n}, (_, t) => [index[t * 3], index[t * 3 + 1], index[t * 3 + 2]]), alive = new Uint8Array(n).fill(1), around = members.map(() => new Set());
  tri.forEach((v, t) => v.forEach(i => around[cls[i]].add(t)));
  const first = c => members[c][0];
  const length = (a, b) => Math.hypot(at(first(a), 0) - at(first(b), 0), at(first(a), 1) - at(first(b), 1), at(first(a), 2) - at(first(b), 2));
  const cross = (a, b, c) => { const u = [0, 1, 2].map(k => at(b, k) - at(a, k)), w = [0, 1, 2].map(k => at(c, k) - at(a, k)); return [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]; };
  const neighbours = c => { const out = new Set(); for (const t of around[c]) for (const i of tri[t]) if (cls[i] !== c) out.add(cls[i]); return out; };
  const drop = t => { alive[t] = 0; for (const i of tri[t]) around[cls[i]].delete(t); };
  const collapse = (a, b) => {   // b onto a
    const shared = [...around[b]].filter(t => around[a].has(t));
    if (shared.length !== 2) return false;
    const apex = new Set(shared.flatMap(t => tri[t].map(i => cls[i]).filter(c => c !== a && c !== b))), na = neighbours(a), common = [...neighbours(b)].filter(c => na.has(c));
    if (apex.size !== 2 || common.length !== 2 || !common.every(c => apex.has(c))) return false;
    for (const t of around[b]) {
      if (around[a].has(t)) continue;
      const before = cross(...tri[t]), after = cross(...tri[t].map(i => (cls[i] === b ? first(a) : i)));
      if (Math.hypot(...before) > eps * eps && before[0] * after[0] + before[1] * after[1] + before[2] * after[2] <= 0) return false;
    }
    shared.forEach(drop);
    for (const i of members[b]) { for (let k = 0; k < 3; k++) rows[i][posAt + k] = at(first(a), k); cls[i] = a; members[a].push(i); }
    for (const t of around[b]) around[a].add(t);
    members[b] = []; around[b] = new Set();
    return true;
  };
  let removed = 0;
  for (let pass = 0; pass < 4; pass++) {
    const before = removed;
    for (let t = 0; t < n; t++) {
      if (!alive[t]) continue;
      const c = tri[t].map(i => cls[i]);
      if (c[0] === c[1] || c[1] === c[2] || c[0] === c[2]) { drop(t); removed++; continue; }   // two corners on one point: it covers nothing, and by position it is no part of the surface
      const L = [length(c[0], c[1]), length(c[1], c[2]), length(c[2], c[0])], k = L.indexOf(Math.min(...L));
      if (L[k] < eps && (collapse(c[k], c[(k + 1) % 3]) || collapse(c[(k + 1) % 3], c[k]))) removed++;
    }
    if (removed === before) break;
  }
  if (!removed) return;
  // rewrite rows, index and groups with only what survived
  const map = new Map(), kept = [], outIndex = [], outGroups = [];
  for (const g of groups) {
    const start = outIndex.length;
    for (let t = g.start / 3; t < (g.start + g.count) / 3; t++) {
      if (!alive[t]) continue;
      for (const i of tri[t]) { let j = map.get(i); if (j === undefined) { j = kept.length; map.set(i, j); kept.push(rows[i]); } outIndex.push(j); }
    }
    if (outIndex.length > start) outGroups.push({start, count: outIndex.length - start, materialIndex: g.materialIndex});
  }
  rows.length = 0; for (const r of kept) rows.push(r);
  index.length = 0; for (const i of outIndex) index.push(i);
  groups.length = 0; for (const g of outGroups) groups.push(g);
}

// If a boolean left position-coincident pinched seams (detected under checks.mjs's 3e-7 weld tolerance), re-import once through welded Manifold.ofMesh to split cleanly.
function repairPinchedManifold(man) {
  const mesh = man.getMesh();
  if (!mesh.triVerts.length) return null;
  const np0 = mesh.numProp, vp0 = mesh.vertProperties, tv0 = mesh.triVerts, nv0 = vp0.length / np0;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < nv0; i++) for (let c = 0; c < 3; c++) { const v = vp0[i * np0 + c]; if (v < lo[c]) lo[c] = v; if (v > hi[c]) hi[c] = v; }
  const q = Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2], 1e-9) * 3e-7;
  const fst = new Map(), rep = new Uint32Array(nv0), from = [], to = [];
  for (let i = 0; i < nv0; i++) {
    const k = `${Math.round(vp0[i * np0] / q)},${Math.round(vp0[i * np0 + 1] / q)},${Math.round(vp0[i * np0 + 2] / q)}`, f = fst.get(k);
    if (f === undefined) { fst.set(k, i); rep[i] = i; } else { rep[i] = f; from.push(i); to.push(f); }
  }
  const edgeCount = new Map();
  for (let t = 0; t < tv0.length; t += 3) {
    const a = rep[tv0[t]], b = rep[tv0[t + 1]], c = rep[tv0[t + 2]];
    if (a === b || b === c || a === c) continue;
    const e1 = `${a}>${b}`, e2 = `${b}>${c}`, e3 = `${c}>${a}`;
    edgeCount.set(e1, (edgeCount.get(e1) || 0) + 1);
    edgeCount.set(e2, (edgeCount.get(e2) || 0) + 1);
    edgeCount.set(e3, (edgeCount.get(e3) || 0) + 1);
  }
  let bad = false;
  for (const [k, cnt] of edgeCount) {
    const [a, b] = k.split('>');
    if (cnt !== 1 || edgeCount.get(`${b}>${a}`) !== 1) { bad = true; break; }
  }
  if (!bad) return null;
  const rtris = [], ridx = [], rids = [];
  for (let r = 0; r < mesh.runOriginalID.length; r++) {
    const before = rtris.length;
    for (let i = mesh.runIndex[r]; i < mesh.runIndex[r + 1]; i += 3) {
      const a = tv0[i], b = tv0[i + 1], c = tv0[i + 2];
      if (rep[a] === rep[b] || rep[b] === rep[c] || rep[a] === rep[c]) continue;
      rtris.push(a, b, c);
    }
    if (rtris.length > before) { ridx.push(before); rids.push(mesh.runOriginalID[r]); }
  }
  if (!rtris.length) return null;
  let cleaned = null;
  try {
    cleaned = Manifold.ofMesh(new ManifoldMesh({
      numProp: np0, vertProperties: vp0, triVerts: Uint32Array.from(rtris),
      mergeFromVert: Uint32Array.from(from), mergeToVert: Uint32Array.from(to),
      runIndex: Uint32Array.from(ridx), runOriginalID: Uint32Array.from(rids),
    }));
    if (cleaned.status() === 'NoError' && cleaned.numTri() > 0) return cleaned;
  } catch { /* keep original manifold if welded re-import fails */ }
  if (cleaned) cleaned.delete();
  return null;
}

// Zero-displacement coplanar diagonal edge flip to eliminate high-aspect-ratio grazing slivers without shifting vertices or breaking groups/seams.
function flipSliversInGeometry(geometry, cosMin = 0.9995, maxPasses = 6) {
  const pos = geometry?.attributes?.position, idxAttr = geometry?.index;
  if (!pos || !idxAttr || idxAttr.count < 6) return 0;
  const idx = Array.from(idxAttr.array), nTri = idx.length / 3;
  const triGrp = new Int32Array(nTri).fill(0);
  const groups = geometry.groups?.length ? geometry.groups : [{start: 0, count: idx.length, materialIndex: 0}];
  for (let g = 0; g < groups.length; g++) {
    const s = Math.floor(groups[g].start / 3), e = Math.min(nTri, Math.floor((groups[g].start + groups[g].count) / 3));
    for (let t = s; t < e; t++) triGrp[t] = g;
  }
  geometry.computeBoundingBox();
  const sz = geometry.boundingBox.getSize(new THREE.Vector3());
  const S = Math.max(sz.x, sz.y, sz.z, 1e-9), Q = 3e-7 * S, posTol = 1e-6 * S, minArea = 1e-18 * S * S;
  const first = new Map(), rep = new Uint32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    const k = `${Math.round(pos.getX(i) / Q)},${Math.round(pos.getY(i) / Q)},${Math.round(pos.getZ(i) / Q)}`;
    let r = first.get(k);
    if (r === undefined) { r = i; first.set(k, r); }
    rep[i] = r;
  }
  const uv = geometry.attributes.uv, nrm = geometry.attributes.normal, tang = geometry.attributes.tangent;
  const attrsMatch = (i1, i2) => {
    if (i1 === i2) return true;
    if (Math.abs(pos.getX(i1) - pos.getX(i2)) > posTol || Math.abs(pos.getY(i1) - pos.getY(i2)) > posTol || Math.abs(pos.getZ(i1) - pos.getZ(i2)) > posTol) return false;
    if (uv && (Math.abs(uv.getX(i1) - uv.getX(i2)) > 1e-4 || Math.abs(uv.getY(i1) - uv.getY(i2)) > 1e-4)) return false;
    if (nrm && (Math.abs(nrm.getX(i1) - nrm.getX(i2)) > 1e-3 || Math.abs(nrm.getY(i1) - nrm.getY(i2)) > 1e-3 || Math.abs(nrm.getZ(i1) - nrm.getZ(i2)) > 1e-3)) return false;
    if (tang) {
      for (let d = 0; d < tang.itemSize; d++) {
        if (Math.abs(tang.getComponent(i1, d) - tang.getComponent(i2, d)) > 1e-3) return false;
      }
    }
    return true;
  };
  const arScore = (a, b, c) => {
    const ax = pos.getX(a), ay = pos.getY(a), az = pos.getZ(a);
    const bx = pos.getX(b), by = pos.getY(b), bz = pos.getZ(b);
    const cx = pos.getX(c), cy = pos.getY(c), cz = pos.getZ(c);
    const e0x = bx - ax, e0y = by - ay, e0z = bz - az;
    const e1x = cx - ax, e1y = cy - ay, e1z = cz - az;
    const e2x = cx - bx, e2y = cy - by, e2z = cz - bz;
    const crx = e0y * e1z - e0z * e1y, cry = e0z * e1x - e0x * e1z, crz = e0x * e1y - e0y * e1x;
    const a2 = Math.hypot(crx, cry, crz);
    const ml2 = Math.max(e0x * e0x + e0y * e0y + e0z * e0z, e1x * e1x + e1y * e1y + e1z * e1z, e2x * e2x + e2y * e2y + e2z * e2z);
    return {a2, ar: a2 > minArea ? ml2 / a2 : Infinity, nx: a2 > minArea ? crx / a2 : 0, ny: a2 > minArea ? cry / a2 : 0, nz: a2 > minArea ? crz / a2 : 0};
  };
  let totalFlips = 0;
  for (let pass = 0; pass < maxPasses; pass++) {
    const he = new Map();
    for (let t = 0; t < nTri; t++) {
      const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
      const ra = rep[a], rb = rep[b], rc = rep[c];
      he.set(`${ra}:${rb}`, [t, a, b, c]);
      he.set(`${rb}:${rc}`, [t, b, c, a]);
      he.set(`${rc}:${ra}`, [t, c, a, b]);
    }
    const touched = new Uint8Array(nTri), created = new Set();
    let flips = 0;
    for (let t = 0; t < nTri; t++) {
      if (touched[t]) continue;
      const vs = [idx[t * 3], idx[t * 3 + 1], idx[t * 3 + 2]];
      const s1 = arScore(vs[0], vs[1], vs[2]);
      if (s1.ar <= 40) continue;
      let best = null;
      for (let e = 0; e < 3; e++) {
        const u = vs[e], v = vs[(e + 1) % 3], w = vs[(e + 2) % 3];
        const ru = rep[u], rv = rep[v], rw = rep[w];
        const opp = he.get(`${rv}:${ru}`);
        if (!opp) continue;
        const [t2, v2, u2, d] = opp, rd = rep[d];
        if (touched[t2] || t2 === t || rd === rw || triGrp[t2] !== triGrp[t]) continue;
        if (!attrsMatch(u, u2) || !attrsMatch(v, v2)) continue;
        const dk = rw < rd ? `${rw}:${rd}` : `${rd}:${rw}`;
        if (he.has(`${rw}:${rd}`) || he.has(`${rd}:${rw}`) || created.has(dk)) continue;
        const s2 = arScore(v2, u2, d);
        if (s1.a2 > minArea && s2.a2 > minArea) {
          if (s1.nx * s2.nx + s1.ny * s2.ny + s1.nz * s2.nz < cosMin) continue;
        } else if (s1.a2 <= minArea && s2.a2 <= minArea) {
          continue;
        }
        const refN = s1.a2 >= s2.a2 ? s1 : s2;
        const nA = arScore(u, d, w), nB = arScore(d, v, w);
        if (nA.a2 <= minArea || nB.a2 <= minArea) continue;
        if (nA.nx * refN.nx + nA.ny * refN.ny + nA.nz * refN.nz < cosMin || nB.nx * refN.nx + nB.ny * refN.ny + nB.nz * refN.nz < cosMin) continue;
        const oldMax = Math.max(s1.ar, s2.ar), newMax = Math.max(nA.ar, nB.ar);
        if (newMax < oldMax * 0.95 && (!best || newMax < best.newMax)) best = {t2, u, v, w, d, dk, newMax};
      }
      if (best) {
        idx[t * 3] = best.u; idx[t * 3 + 1] = best.d; idx[t * 3 + 2] = best.w;
        idx[best.t2 * 3] = best.d; idx[best.t2 * 3 + 1] = best.v; idx[best.t2 * 3 + 2] = best.w;
        touched[t] = 1; touched[best.t2] = 1; created.add(best.dk);
        flips++;
      }
    }
    totalFlips += flips;
    if (!flips) break;
  }
  if (totalFlips > 0) {
    geometry.setIndex(pos.count > 65535 ? new THREE.Uint32BufferAttribute(idx, 1) : new THREE.Uint16BufferAttribute(idx, 1));
  }
  return totalFlips;
}

// Look for a clear line of sight from a detail to the exterior. This is a
// static geometry probe, independent of the camera, lighting and texture values.
export function checkVisibility(root, {include, occluder, samples = 32} = {}) {
  if (!root?.isObject3D || !Number.isSafeInteger(samples) || samples < 1 || (include && typeof include !== 'function')) {
    throw new Error('checkVisibility: expected an Object3D, positive integer samples and an optional include function');
  }
  root.updateWorldMatrix(true, true);
  const targets = [], blockers = [];
  root.traverseVisible(mesh => {
    const g = mesh.geometry, pos = g?.attributes?.position;
    if (!mesh.isMesh || !pos || mesh.isInstancedMesh || mesh.isSkinnedMesh ||
        mesh.morphTargetInfluences?.some(Boolean) || !mesh.matrixWorld.determinant()) return;
    const count = g.index?.count ?? pos.count, groups = Array.isArray(mesh.material)
      ? g.groups : [{start: 0, count, materialIndex: 0}];
    const opaque = [];
    for (const group of groups) {
      const mat = Array.isArray(mesh.material) ? mesh.material[group.materialIndex] : mesh.material;
      if (!mat?.visible) continue;
      const start = Math.max(group.start, g.drawRange.start);
      const end = Math.min(group.start + group.count, g.drawRange.start + g.drawRange.count, count);
      const size = Math.floor((end - start) / 3);
      if (size < 1) continue;
      if (include ? include(mesh, mat) : mat.emissiveIntensity > 0 && mat.emissive?.getHex() !== 0) {
        targets.push({mesh, mat, start, size});
      }
      // A hole in a cutout or a transparent layer could expose another part.
      if (!mat.transparent && !mat.transmission && !mat.alphaTest && !mat.alphaHash && mat.colorWrite !== false) {
        opaque.push({start, size});
      }
    }
    if (opaque.length && (!occluder || occluder(mesh))) blockers.push({mesh, opaque});
  });
  if (!targets.length) return [];
  for (const b of blockers) {
    const g = b.mesh.geometry, pos = g.attributes.position;
    b.inverse = b.mesh.matrixWorld.clone().invert();
    b.box = new THREE.Box3().setFromBufferAttribute(pos).applyMatrix4(b.mesh.matrixWorld);
  }
  const ray = new THREE.Ray(), local = new THREE.Ray(), tri = new THREE.Triangle();
  const blocked = b => {
    if (!ray.intersectsBox(b.box)) return false;
    if (!b.tree) {
      const g = b.mesh.geometry, support = new THREE.BufferGeometry();
      support.setAttribute('position', g.attributes.position);
      const indices = [];
      for (const {start, size} of b.opaque) for (let i = start; i < start + 3 * size; i++) {
        indices.push(g.index ? g.index.getX(i) : i);
      }
      support.setIndex(indices);
      b.tree = new MeshBVH(support);
    }
    local.copy(ray).applyMatrix4(b.inverse);
    return !!b.tree.raycastFirst(local, THREE.DoubleSide);
  };
  const axes = [];
  for (let i = 0; i < 3; i++) for (const sign of [1, -1]) axes.push(new THREE.Vector3().setComponent(i, sign));
  const visible = ({mesh, mat, start, size}) => {
    const g = mesh.geometry, n = Math.min(samples, size), normal = new THREE.Vector3();
    const point = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      const j = start + 3 * Math.floor((i + 0.5) * size / n);
      tri.setFromAttributeAndIndices(g.attributes.position, ...[j, j+1, j+2].map(k => g.index ? g.index.getX(k) : k));
      for (const p of [tri.a, tri.b, tri.c]) p.applyMatrix4(mesh.matrixWorld);
      tri.getNormal(normal);
      if (!normal.lengthSq()) continue;
      if ((mesh.matrixWorld.determinant() < 0) !== (mat.side === THREE.BackSide)) normal.negate();
      tri.getMidpoint(point);
      const offset = Math.sqrt(tri.getArea()) * 1e-5;
      for (const dir of [normal, ...axes]) {
        const dot = dir.dot(normal);
        if (Math.abs(dot) < 1e-6 || (mat.side !== THREE.DoubleSide && dot < 0)) continue;
        ray.direction.copy(dir);
        ray.origin.copy(point).addScaledVector(dir, offset);
        if (!blockers.some(blocked)) return true;
      }
    }
    return false;
  };
  return targets.filter(t => !visible(t)).map(({mesh, mat, start, size}) =>
    ({mesh: mesh.name, material: mat.name, start, samples: Math.min(samples, size)}));
}

// Compare a round cable with its intended path, in geometry-local units.
// Walk through the signed front/back hits on each diameter so overlapping
// sleeves count once and an empty gap between two pieces never counts as metal.
export function checkSweepFit(mesh, curve, options = {}) {
  const {radius, samples = 96, minFraction = 0.65, start = 0, end = 1} = options;
  const g = mesh?.isMesh ? mesh.geometry : mesh;
  if (!g?.attributes?.position || !curve?.getPointAt || !curve?.getTangentAt ||
      !Number.isSafeInteger(samples) || samples < 1 || ![start, end, minFraction].every(Number.isFinite) ||
      start < 0 || end > 1 || start >= end || minFraction <= 0 || minFraction > 1) {
    throw new Error('checkSweepFit: expected geometry, curve, positive samples, 0 <= start < end <= 1 and minFraction in (0, 1]');
  }
  const support = new THREE.BufferGeometry();
  support.setAttribute('position', g.attributes.position);
  support.setIndex(g.index);
  const tree = (g.index?.count ?? g.attributes.position.count) ? new MeshBVH(support, {indirect: true}) : null;
  const ray = new THREE.Ray(), u = new THREE.Vector3(), v = new THREE.Vector3();
  const issues = [];
  let run;
  for (let i = 0; i < samples; i++) {
    const t = start + (end - start) * ((i + 0.5) / samples);
    const r = typeof radius === 'function' ? radius(t) : radius;
    const p = curve.getPointAt(t), tangent = curve.getTangentAt(t);
    if (!(Number.isFinite(r) && r > 0 && p.isVector3 && tangent.isVector3 && tangent.lengthSq() > 0)) {
      throw new Error('checkSweepFit: expected a 3D path with a tangent and positive finite radius at ' + t);
    }
    u.set(0, 1, 0);
    if (Math.abs(tangent.y) > 0.9) u.set(1, 0, 0);
    u.cross(tangent).normalize();
    v.crossVectors(tangent, u).normalize();
    let centered = 2 * r, longest = 0;
    for (let k = 0; k < 8; k++) {
      const a = (k + 0.137) * Math.PI / 8;
      ray.direction.copy(u).multiplyScalar(Math.cos(a)).addScaledVector(v, Math.sin(a));
      ray.origin.copy(p).addScaledVector(ray.direction, -r);
      // Start outside the solid by traversing the ray from infinity back to -r.
      const hits = tree ? tree.raycast(ray, THREE.DoubleSide).sort((a, b) => b.distance - a.distance) : [];
      let depth = 0, far = 0, centerSpan = 0;
      const segment = near => {
        longest = Math.max(longest, far - near);
        if (near <= r && far >= r) centerSpan = far - near;
      };
      for (const hit of hits) {
        const side = hit.face.normal.dot(ray.direction);
        if (Math.abs(side) < 1e-9) continue;
        const prev = depth;
        depth += Math.sign(side);
        if (!prev && depth) far = Math.min(2 * r, hit.distance);
        if (prev && !depth) segment(hit.distance);
      }
      if (depth) segment(0);
      centered = Math.min(centered, centerSpan);
    }
    // A cut past the axis leaves some rays entirely empty. In that case
    // report the largest surviving off-axis span instead of claiming a gap.
    const fraction = (centered || longest) / (2 * r);
    if (fraction >= minFraction) { run = null; continue; }
    if (!run) {
      run = {from: t, to: t, at: t, fraction, diameter: 2 * r, point: p.toArray()};
      issues.push(run);
    }
    run.to = t;
    if (fraction < run.fraction) Object.assign(run, {at: t, fraction, diameter: 2 * r, point: p.toArray()});
  }
  return issues;
}

// These hints stay outside geometry, userData and GLB files. Only an unmodified
// round sweep can be tested automatically. For merged parts pass the original
// path explicitly to checkSweepFit.
const sweepPaths = new WeakMap();

function fitStats(man) {
  const parts = man.decompose();
  let joined, solids;
  try {
    // A merged cable and its overlapping clips start as several shells.
    // Count their connected union, or cutting through the cable can appear
    // to *decrease* the piece count. Never union a negative cavity away.
    const positive = parts.filter(c => c.volume() > 0);
    const stats = {volume: Math.abs(man.volume()), shells: positive.length};
    if (positive.length < 2) return {...stats, pieces: positive.length};
    if (positive.length !== parts.length || parts.length > 128 || man.numTri() > 50000) return stats;
    joined = Manifold.union(parts);
    if (joined.status() !== 'NoError') return stats;
    solids = joined.decompose();
    return {...stats, pieces: solids.filter(c => c.volume() > 0).length};
  } finally {
    for (const part of solids || []) part.delete();
    joined?.delete();
    for (const part of parts) part.delete();
  }
}

function fitWarnings(part, geometry, before, after) {
  const issues = [];
  // Compare like with like when a cavity or complexity bound precludes a union.
  const key = before.pieces != null && after.pieces != null ? 'pieces' : 'shells';
  if (after[key] > before[key]) issues.push('split from ' + before[key] + ' to ' + after[key] + (key === 'pieces' ? ' solids' : ' shells'));
  if (before.volume > 0 && after.volume < 0.5 * before.volume) {
    issues.push('removed ' + (100 * (1 - after.volume / before.volume)).toFixed(1) + '% of the volume');
  }
  const path = sweepPaths.get(part.geometry);
  if (path && path.position === part.geometry.attributes.position && path.version === path.position.version &&
      after.volume < before.volume * (1 - 1e-6)) {
    const opts = {radius: path.radius, start: 0.1, end: 0.9, minFraction: 0.6};
    const worst = checkSweepFit(geometry, path.curve, opts).sort((a,b) => a.fraction - b.fraction)[0];
    if (worst && !checkSweepFit(part.geometry, path.curve, opts).length) {
      issues.push('only ' + Math.round(worst.fraction * 100) + '% of the sweep diameter remains at t=' + worst.at.toFixed(3));
    }
  }
  if (!issues.length) return;
  const message = "fitAgainst '" + (part.name || 'part') + "': " + issues.join(', ') + '. Inspect the cut and route exposed runs clear of their supports.';
  if (globalThis.__kitNote) globalThis.__kitNote('fit-loss', message);
  else console.warn('ManifoldEvaluator: ' + message);
}

export class ManifoldEvaluator {
  constructor() {
    this.attributes = ['position', 'uv', 'normal'];
    this.useGroups = true;
    this.consolidateGroups = true;
    this.removeUnusedMaterials = true;
    this.simplifyTolerance = 5e-5;
    this.debug = {enabled: false, init() {}, complete() {}, reset() {}};
    this._useCDTClipping = false;   // accepted and ignored: manifold-3d has no triangle splitter to choose
  }
  get useCDTClipping() { return this._useCDTClipping; }
  set useCDTClipping(v) { this._useCDTClipping = Boolean(v); }
  getGroupRanges(geometry) {
    return !this.useGroups || !geometry?.groups?.length ? [{start: 0, count: Infinity, materialIndex: 0}] : geometry.groups.map(g => ({...g}));
  }
  reset() {}

  evaluate(a, b, operations, targetBrushes = makeBrush(a)) {
    const wasArray = Array.isArray(targetBrushes), ops = Array.isArray(operations) ? operations : [operations], targets = wasArray ? targetBrushes : [targetBrushes];
    if (targets.length !== ops.length) throw new Error('ManifoldEvaluator: operations and target array passed as different sizes.');
    updateAncestors(a); updateAncestors(b);
    const identity = new THREE.Matrix4(), toA = new THREE.Matrix4().multiplyMatrices(a.matrixWorld.clone().invert(), b.matrixWorld);
    const names = this.attributes.length ? [...this.attributes] : ['position'], widths = resolveWidths(names, a.geometry, b.geometry);
    const live = new Set();
    try {
      const solid = (brush, frame, label) => this._brushState(brush, frame, names, widths, label, live);
      const A = solid(a, identity, 'brush a'), B = solid(b, toA, 'brush b');
      targets.forEach((target, i) => {
        const out = this._combineSolids(A, B, ops[i], () => [solid(a, identity, 'brush a'), solid(b, toA, 'brush b')], live);
        this._emitMesh(target, a.matrixWorld, out, names, widths, live);
      });
    } finally {
      for (const m of live) m.delete();
    }
    return wasArray ? targets : targets[0];
  }

  evaluateHierarchy(root, target = null) {
    updateAncestors(root);
    const flatChildren = (obj, out = []) => {
      for (const ch of obj.children || []) {
        if (ch.isOperationGroup) flatChildren(ch, out);
        else if (ch.isOperation || ch.isBrush) out.push(ch);
      }
      return out;
    };
    const firstBrush = root.isBrush ? root : flatChildren(root).find(c => c.isBrush);
    if (!target) target = makeBrush(firstBrush || root);
    const allGeos = [];
    const collectGeos = o => {
      if (o.isBrush && o.geometry) allGeos.push(o.geometry);
      for (const ch of o.children || []) collectGeos(ch);
    };
    collectGeos(root);
    const names = this.attributes.length ? [...this.attributes] : ['position'], widths = resolveWidths(names, ...allGeos);
    const rootInv = root.matrixWorld.clone().invert(), live = new Set();
    const drop = s => { live.delete(s.man); s.man.delete(); };
    try {
      const evalNode = (node, limit = Infinity) => {
        let acc = null;
        if (node.isBrush && node.geometry) {
          const toRoot = new THREE.Matrix4().multiplyMatrices(rootInv, node.matrixWorld);
          acc = this._brushState(node, toRoot, names, widths, node.name || 'brush', live);
        }
        const children = flatChildren(node);
        for (let i = 0; i < Math.min(limit, children.length); i++) {
          const ch = children[i], sub = evalNode(ch);
          if (!sub) continue;
          const op = ch.operation ?? ADDITION;
          if (!acc) { acc = sub; continue; }
          const next = this._combineSolids(acc, sub, op, () => [evalNode(node, i), evalNode(ch)], live);
          drop(acc); drop(sub);
          acc = next;
        }
        return acc;
      };
      const res = evalNode(root);
      if (!res) throw new Error('ManifoldEvaluator.evaluateHierarchy: hierarchy has no Operation geometry');
      return this._emitMesh(target, root.matrixWorld, res, names, widths, live);
    } finally {
      for (const m of live) m.delete();
    }
  }

  _evaluateChain(base, others, op) {
    updateAncestors(base);
    for (const o of others) updateAncestors(o);
    const all = [base, ...others];
    const names = this.attributes.length ? [...this.attributes] : ['position'];
    const widths = resolveWidths(names, ...all.map(m => m.geometry));
    const baseInv = base.matrixWorld.clone().invert();
    const identity = new THREE.Matrix4();
    const live = new Set();
    const drop = s => { live.delete(s.man); s.man.delete(); };
    try {
      let acc = this._brushState(base, identity, names, widths, base.name || 'base', live);
      for (let i = 0; i < others.length; i++) {
        const other = others[i];
        const frame = new THREE.Matrix4().multiplyMatrices(baseInv, other.matrixWorld);
        const sub = this._brushState(other, frame, names, widths, other.name || `operand_${i}`, live);
        const next = this._combineSolids(acc, sub, op, () => [
          this._brushState(base, identity, names, widths, base.name || 'base', live),
          this._brushState(other, frame, names, widths, other.name || `operand_${i}`, live),
        ], live);
        drop(acc); drop(sub);
        acc = next;
      }
      const out = this._emitMesh(makeBrush(base), base.matrixWorld, acc, names, widths, live);
      if (!Array.isArray(base.material) && Array.isArray(out.material) && out.material.length === 1) {
        out.material = out.material[0];
        out.geometry.clearGroups();
      }
      if (base.name) out.name = base.name;
      return out;
    } finally {
      for (const m of live) m.delete();
    }
  }

  union(first, ...rest) {
    const list = [first, ...rest].flat().filter(Boolean);
    if (!list.length) throw new Error('ManifoldEvaluator.union: requires at least one mesh or brush.');
    return this._evaluateChain(list[0], list.slice(1), ADDITION);
  }

  // A field blend remeshes the surface. Do it on the base forms before rigging,
  // fitting small details or painting UVs. Distances are in world units.
  smoothUnion(a, b, radius, {resolution = 40, material = Array.isArray(a.material) ? a.material[0] : a.material} = {}) {
    if (!Number.isFinite(radius) || radius <= 0) throw new Error('smoothUnion: radius must be positive and finite');
    if (!Number.isInteger(resolution) || resolution < 8 || resolution > 128) throw new Error('smoothUnion: resolution must be an integer from 8 to 128');
    const bounds = new THREE.Box3(), p = new THREE.Vector3();
    const fields = [a, b].map(mesh => {
      if (!mesh?.isMesh || mesh.isSkinnedMesh || mesh.isInstancedMesh || Object.keys(mesh.geometry.morphAttributes).length) {
        throw new Error('smoothUnion: use closed static meshes before binding or adding morphs');
      }
      updateAncestors(mesh);
      const {man} = toManifold(mesh, mesh.matrixWorld, ['position'], [3], 'smoothUnion input', false);
      const g = new THREE.BufferGeometry();
      try {
        if (!(man.volume() > 0)) throw new Error('smoothUnion: expected an outward closed solid');
        const data = man.getMesh();
        g.setAttribute('position', new THREE.Float32BufferAttribute(data.vertProperties, 3));
        g.setIndex(new THREE.Uint32BufferAttribute(data.triVerts, 1));
      } finally { man.delete(); }
      g.computeBoundingBox();
      bounds.union(g.boundingBox);
      const bvh = new MeshBVH(g), hit = {};
      // The first boundary crossed by a ray from inside is an outward face.
      const ray = new THREE.Ray(p, new THREE.Vector3(1, 0.37139, 0.15749).normalize());
      return () => {
        const d = bvh.closestPointToPoint(p, hit).distance;
        if (!g.boundingBox.containsPoint(p)) return -d;
        const crossing = bvh.raycastFirst(ray, THREE.DoubleSide);
        return crossing && crossing.face.normal.dot(ray.direction) > 0 ? d : -d;
      };
    });
    const size = bounds.getSize(new THREE.Vector3()), extent = Math.max(size.x, size.y, size.z);
    if (!(extent > 0) || radius > extent) throw new Error('smoothUnion: use a blend radius no larger than the model');
    const pitch = extent / resolution;
    bounds.expandByScalar(radius / 4 + 2 * pitch);
    const solid = Manifold.levelSet(([x, y, z]) => {
      p.set(x, y, z);
      const u = fields[0](), v = fields[1](), h = Math.max(radius - Math.abs(u - v), 0);
      return Math.max(u, v) + h*h / (4 * radius);
    }, {min: bounds.min.toArray(), max: bounds.max.toArray()}, pitch);
    try {
      if (solid.status() !== 'NoError' || solid.isEmpty()) throw new Error('smoothUnion: empty or invalid surface, increase resolution');
      const gm = solid.getMesh(), geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(gm.vertProperties, 3));
      geometry.setIndex(gm.vertProperties.length / 3 > 65535 ? new THREE.Uint32BufferAttribute(gm.triVerts, 1) : new THREE.Uint16BufferAttribute(gm.triVerts, 1));
      geometry.computeVertexNormals();
      projectBoxUV(geometry);
      SOLIDS.add(geometry);
      return new THREE.Mesh(geometry, material);
    } finally { solid.delete(); }
  }

  subtract(base, ...cutters) {
    if (!base) throw new Error('ManifoldEvaluator.subtract: requires a base mesh or brush.');
    const list = cutters.flat().filter(Boolean);
    return this._evaluateChain(base, list, SUBTRACTION);
  }

  intersect(first, ...rest) {
    const list = [first, ...rest].flat().filter(Boolean);
    if (!list.length) throw new Error('ManifoldEvaluator.intersect: requires at least one mesh or brush.');
    return this._evaluateChain(list[0], list.slice(1), INTERSECTION);
  }

  fitAgainst(part, targets, options = {}) {
    if (!part?.geometry) throw new Error('ManifoldEvaluator.fitAgainst: part must be a mesh with geometry.');
    const {preserveMaterial = true} = options;
    const raw = (Array.isArray(targets) ? targets : [targets]).flat().filter(Boolean);
    const seen = new Set([part]), targetMeshes = [];
    for (const t of raw) {
      if (t.isMesh && t.geometry) {
        if (!seen.has(t)) { seen.add(t); targetMeshes.push(t); }
      } else if (typeof t.traverse === 'function') {
        t.traverse(o => {
          if (o.isMesh && o.geometry && !seen.has(o)) { seen.add(o); targetMeshes.push(o); }
        });
      }
    }
    updateAncestors(part);
    for (const t of targetMeshes) updateAncestors(t);
    const partInv = part.matrixWorld.clone().invert();
    const identity = new THREE.Matrix4();
    const partBaseMat = Array.isArray(part.material) ? part.material[0] : part.material;
    const names = this.attributes.length ? [...this.attributes] : ['position'];
    const widths = resolveWidths(names, part.geometry, ...targetMeshes.map(t => t.geometry));
    const live = new Set();
    const drop = s => { live.delete(s.man); s.man.delete(); };
    let out;
    try {
      let acc = this._brushState(part, identity, names, widths, part.name || 'part', live);
      const before = targetMeshes.length ? fitStats(acc.man) : null;
      for (let i = 0; i < targetMeshes.length; i++) {
        const t = targetMeshes[i];
        const tb = (preserveMaterial || !t.material)
          ? Object.assign(Object.create(Object.getPrototypeOf(t)), t, {material: partBaseMat})
          : t;
        const toPartLocal = new THREE.Matrix4().multiplyMatrices(partInv, t.matrixWorld);
        const sub = this._brushState(tb, toPartLocal, names, widths, t.name || `target_${i}`, live);
        const next = this._combineSolids(acc, sub, SUBTRACTION, () => [
          this._brushState(part, identity, names, widths, part.name || 'part', live),
          this._brushState(tb, toPartLocal, names, widths, t.name || `target_${i}`, live),
        ], live);
        drop(acc); drop(sub);
        acc = next;
      }
      const after = before && fitStats(acc.man);
      out = makeBrush(part);
      this._emitMesh(out, identity, acc, names, widths, live);
      if (before && out.geometry.index?.count) fitWarnings(part, out.geometry, before, after);
    } finally {
      for (const m of live) m.delete();
    }
    if (preserveMaterial && !Array.isArray(part.material) && Array.isArray(out.material) && out.material.length === 1) {
      out.material = out.material[0];
      out.geometry.clearGroups();
    }
    if (!out.geometry.index?.count) {
      const message = `fitAgainst left nothing of '${part.name || 'part'}': it lies wholly inside the targets, so it returns an empty mesh`;
      if (globalThis.__kitNote) globalThis.__kitNote('empty-fit', message); else console.warn(`ManifoldEvaluator: ${message}`);
    }
    out.name = part.name;
    out.position.copy(part.position);
    out.quaternion.copy(part.quaternion);
    out.scale.copy(part.scale);
    out.updateMatrix();
    out.matrixWorld.copy(part.matrixWorld);
    return out;
  }

  _brushState(brush, toFrame, names, widths, label, live) {
    const s = toManifold(brush, toFrame, names, widths, label, this.useGroups);
    live.add(s.man);
    const mats = this.useGroups
      ? (Array.isArray(brush.material) ? brush.material : Array.from({length: Math.max(0, ...s.groups.map(gr => gr.materialIndex)) + 1}, () => brush.material))
      : [Array.isArray(brush.material) ? brush.material[0] : brush.material];
    const slot = new Map(), flip = new Map();
    s.groups.forEach((gr, gi) => { slot.set(s.id0 + gi, this.useGroups ? gr.materialIndex : 0); flip.set(s.id0 + gi, false); });
    return {man: s.man, mats, slot, flip};
  }

  _combineSolids(A, B, op, copies, live) {
    const mats = [...A.mats, ...B.mats], offset = A.mats.length;
    const slot = new Map(), flip = new Map();
    const tag = (S, matOff, inv) => {
      for (const [id, s] of S.slot) {
        slot.set(id, this.useGroups ? s + matOff : 0);
        flip.set(id, inv ? !S.flip.get(id) : S.flip.get(id));
      }
    };
    let result;
    if (op === ADDITION) { result = A.man.add(B.man); tag(A, 0, false); tag(B, offset, false); }
    else if (op === SUBTRACTION) { result = A.man.subtract(B.man); tag(A, 0, false); tag(B, offset, true); }
    else if (op === REVERSE_SUBTRACTION) { result = B.man.subtract(A.man); tag(A, 0, true); tag(B, offset, false); }
    else if (op === INTERSECTION) { result = A.man.intersect(B.man); tag(A, 0, false); tag(B, offset, false); }
    else if (op === DIFFERENCE) {
      const [A2, B2] = copies();
      const left = A.man.subtract(B.man), right = B2.man.subtract(A2.man);
      try { result = left.add(right); } finally { left.delete(); right.delete(); live.delete(A2.man); A2.man.delete(); live.delete(B2.man); B2.man.delete(); }
      tag(A, 0, false); tag(B, offset, true); tag(A2, 0, true); tag(B2, offset, false);
    } else throw new Error(`ManifoldEvaluator: ${operationName(op)} leaves non-manifold surfaces by design; use SUBTRACTION or INTERSECTION for a closed solid`);
    live.add(result);
    if (result.status() !== 'NoError') throw new Error(`ManifoldEvaluator: ${operationName(op)} produced ${result.status()}`);
    if (result.numTri() > 0) {
      const bb = result.boundingBox();
      const S = Math.max(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2], 1e-9);
      const minThick = Math.max(result.tolerance() * 4, 5e-7 * S);
      const parts = result.decompose();
      try {
        const kept = [];
        for (const c of parts) {
          const av = Math.abs(c.volume()), a = c.surfaceArea();
          if (av > 0 && a > 0 && (2 * av / a) > minThick) kept.push(c);
        }
        if (kept.length !== parts.length) {
          const cleaned = Manifold.compose(kept);
          live.delete(result); result.delete();
          result = cleaned; live.add(result);
        }
      } finally {
        for (const c of parts) c.delete();
      }
    }
    return {man: result, mats, slot, flip};
  }

  _emitMesh(target, matrixWorld, state, names, widths, live) {
    let man = state.man;
    const {mats, slot, flip} = state;
    const vRef = Math.abs(man.volume());
    const canonical = new Map(), canon = s => { if (!this.useGroups || !this.consolidateGroups) return s; if (!canonical.has(mats[s])) canonical.set(mats[s], s); return canonical.get(mats[s]); };
    const usedMats = new Set();
    let hasFlipped = false;
    for (const id of man.getMesh().runOriginalID) {
      const s = slot.get(id) ?? 0;
      usedMats.add(this.useGroups ? canon(s) : 0);
      if (flip.get(id)) hasFlipped = true;
    }
    const singleMat = usedMats.size <= 1;
    const onlySlot = usedMats.size ? [...usedMats][0] : 0;

    // Run simplify inside 64-bit WASM before pinched repair so micro-chord collapses never suffer Float32 quantization drift.
    let usedAsOrig = false;
    if (this.simplifyTolerance > 0 && man.numTri() > 0) {
      const bb = man.boundingBox();
      const S = Math.max(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2], 1e-9);
      const sl0 = countSliversManifold(man, S);
      if (sl0 > 0) {
        let base = null, cand = null;
        try {
          base = singleMat ? man.asOriginal() : man;
          cand = base.simplify(this.simplifyTolerance * S);
          if (singleMat && base) { base.delete(); base = null; }
          const dv = Math.abs(Math.abs(cand.volume()) - vRef) / Math.max(vRef, 1e-12);
          if (cand.status() === 'NoError' && cand.numTri() > 0 && dv < 5e-4 && countSliversManifold(cand, S) < sl0) {
            live.delete(man); man.delete();
            man = cand; live.add(man);
            cand = null;
            usedAsOrig = singleMat;
          }
        } catch { /* keep original manifold */ } finally {
          if (singleMat && base) base.delete();
          if (cand) cand.delete();
        }
      }
    }

    const repaired = repairPinchedManifold(man);
    if (repaired) {
      live.delete(man); man.delete();
      man = repaired; live.add(man);
    }

    const mesh = man.getMesh();
    const np = mesh.numProp, vp = mesh.vertProperties, tv = mesh.triVerts, nTri = tv.length / 3;
    const triSlot = new Int32Array(nTri), triFlip = new Uint8Array(nTri);
    if (usedAsOrig) {
      triSlot.fill(onlySlot);
    } else {
      for (let r = 0; r < mesh.runOriginalID.length; r++) {
        for (let t = mesh.runIndex[r] / 3; t < mesh.runIndex[r + 1] / 3; t++) {
          triSlot[t] = slot.get(mesh.runOriginalID[r]) ?? 0;
          triFlip[t] = flip.get(mesh.runOriginalID[r]) ? 1 : 0;
        }
      }
    }

    const order = usedAsOrig
      ? Array.from({length: nTri}, (_, t) => t)
      : Array.from({length: nTri}, (_, t) => t).sort((x, y) => (this.useGroups ? canon(triSlot[x]) - canon(triSlot[y]) : 0) || x - y);
    const compact = new Map(), outMats = [], groups = [], corner = new Map(), rows = [], index = [];
    let posAt = 0, normalAt = -1, tangentAt = -1, tangentW = 0, at = 0;
    names.forEach((nm, k) => {
      if (nm === 'position') posAt = at;
      if (nm === 'normal') normalAt = at;
      if (nm === 'tangent') { tangentAt = at; tangentW = widths[k]; }
      at += widths[k];
    });
    for (let oi = 0; oi < nTri; oi++) {
      const t = order[oi], s = usedAsOrig ? onlySlot : (this.useGroups ? canon(triSlot[t]) : 0);
      const triRows = [], triKeys = [];
      for (let c = 0; c < 3; c++) {
        triRows.push(Array.from(vp.subarray(tv[t * 3 + c] * np, tv[t * 3 + c] * np + np)));
      }
      let needFlip = Boolean(triFlip[t]);
      if (usedAsOrig && hasFlipped && normalAt >= 0) {
        const p0 = triRows[0], p1 = triRows[1], p2 = triRows[2];
        const ux = p1[posAt] - p0[posAt], uy = p1[posAt + 1] - p0[posAt + 1], uz = p1[posAt + 2] - p0[posAt + 2];
        const vx = p2[posAt] - p0[posAt], vy = p2[posAt + 1] - p0[posAt + 1], vz = p2[posAt + 2] - p0[posAt + 2];
        const fnx = uy * vz - uz * vy, fny = uz * vx - ux * vz, fnz = ux * vy - uy * vx;
        const nx = p0[normalAt] + p1[normalAt] + p2[normalAt];
        const ny = p0[normalAt + 1] + p1[normalAt + 1] + p2[normalAt + 1];
        const nz = p0[normalAt + 2] + p1[normalAt + 2] + p2[normalAt + 2];
        if (fnx * nx + fny * ny + fnz * nz < 0) needFlip = true;
      }
      for (let c = 0; c < 3; c++) {
        const row = triRows[c];
        if (needFlip) {
          if (normalAt >= 0) for (let k = 0; k < 3; k++) row[normalAt + k] = -row[normalAt + k];
          if (tangentAt >= 0) for (let k = 0; k < Math.min(3, tangentW); k++) row[tangentAt + k] = -row[tangentAt + k];
        }
        triKeys.push(row.join(','));
      }
      if (triKeys[0] === triKeys[1] || triKeys[1] === triKeys[2] || triKeys[0] === triKeys[2]) continue;
      if (!compact.has(s)) { compact.set(s, outMats.length); outMats.push(mats[s]); }
      const matIdx = compact.get(s), last = groups[groups.length - 1];
      if (last && last.materialIndex === matIdx) last.count += 3; else groups.push({start: index.length, count: 3, materialIndex: matIdx});
      for (let c = 0; c < 3; c++) {
        let id = corner.get(triKeys[c]);
        if (id === undefined) { id = rows.length; corner.set(triKeys[c], id); rows.push(triRows[c]); }
        index.push(id);
      }
    }
    if (this.simplifyTolerance > 0 && index.length) collapseShortEdges(rows, posAt, index, groups, this.simplifyTolerance);
    const geometry = new THREE.BufferGeometry();
    let off = 0;
    names.forEach((nm, k) => {
      const w = widths[k], arr = new Float32Array(rows.length * w);
      rows.forEach((row, i) => {
        if (nm === 'normal') { const l = Math.hypot(row[off], row[off + 1], row[off + 2]) || 1; for (let c = 0; c < 3; c++) arr[i * 3 + c] = row[off + c] / l; }
        else if (nm === 'tangent') {
          const n3 = Math.min(3, w), l = n3 === 3 ? (Math.hypot(row[off], row[off + 1], row[off + 2]) || 1) : 1;
          for (let c = 0; c < n3; c++) arr[i * w + c] = row[off + c] / l;
          if (w >= 4) arr[i * w + 3] = row[off + 3] < 0 ? -1 : 1;
          for (let c = 4; c < w; c++) arr[i * w + c] = row[off + c];
        } else for (let c = 0; c < w; c++) arr[i * w + c] = row[off + c];
      });
      geometry.setAttribute(nm, new THREE.BufferAttribute(arr, w));
      off += w;
    });
    geometry.setIndex(rows.length > 65535 ? new THREE.Uint32BufferAttribute(index, 1) : new THREE.Uint16BufferAttribute(index, 1));
    if (this.useGroups) groups.forEach(gr => geometry.addGroup(gr.start, gr.count, gr.materialIndex));
    flipSliversInGeometry(geometry);
    if (index.length) SOLIDS.add(geometry);
    target.geometry = geometry;
    target.material = this.useGroups ? (this.removeUnusedMaterials ? outMats : mats) : mats[0];
    target.disposeCacheData?.();
    target.markUpdated?.();
    matrixWorld.decompose(target.position, target.quaternion, target.scale);
    target.updateMatrix();
    target.matrixWorld.copy(matrixWorld);
    live.delete(man); man.delete();
    return target;
  }
}

// Shape-preserving cubic Hermite interpolation. Use actual spacing, and flatten
// the tangent at extrema so a thin waist never overshoots to a negative radius.
function interpolateStations(rows, steps) {
  if (!Number.isInteger(steps) || steps < 1) throw new Error('stepsPerSpan must be a positive integer');
  if (steps === 1) return rows;
  const dy = rows.slice(1).map((s, i) => s.y - rows[i].y);
  if (!dy.every(h => h * dy[0] > 0)) throw new Error('Interpolated stations need strictly increasing or decreasing y');
  const result = [];
  for (let i = 0; i < dy.length; i++) {
    result.push(rows[i]);
    for (let j = 1; j < steps; j++) result.push({y: rows[i].y + dy[i] * j / steps});
  }
  result.push(rows.at(-1));
  for (const key of ['cx', 'cz', 'rx', 'rzF', 'rzB', 'n', 'rot']) {
    const d = dy.map((h, i) => (rows[i + 1][key] - rows[i][key]) / h);
    const slope = rows.map((_, i) => {
      if (!i) return d[0];
      if (i === d.length) return d.at(-1);
      if (d[i - 1] * d[i] <= 0) return 0;
      const a = 2 * dy[i] + dy[i - 1], b = dy[i] + 2 * dy[i - 1];
      return (a + b) / (a / d[i - 1] + b / d[i]);
    });
    for (let i = 0; i < dy.length; i++) for (let j = 1; j < steps; j++) {
      const t = j / steps, u = 1 - t;
      result[i * steps + j][key] = u*u*(1+2*t)*rows[i][key] + t*t*(1+2*u)*rows[i+1][key]
        + dy[i]*t*u*(u*slope[i] - t*slope[i+1]);
    }
  }
  return result;
}

export class SolidSweepGeometry extends THREE.BufferGeometry {
  constructor(sections = [], options = {}) {
    const {
      capStart = true,
      capEnd = true,
      closeLoop = false,
      swapUv = false,
      symmetricAxis = null,
      creaseAngle = 0,
    } = options;
    super();
    this.type = 'SolidSweepGeometry';
    validateCreaseAngle(creaseAngle, 'SolidSweepGeometry');
    this.parameters = {sections, options: {capStart, capEnd, closeLoop, swapUv, symmetricAxis, creaseAngle}};
    if (!sections || sections.length === 0) return;
    if (sections.length < 2) throw new Error('SolidSweepGeometry: need at least 2 sections.');
    const M = sections[0]?.length ?? 0;
    if (M < 3) throw new Error('SolidSweepGeometry: each section must have at least 3 points.');
    const rings = sections.map((sec, si) => {
      if (!sec || sec.length !== M) throw new Error(`SolidSweepGeometry: section ${si} length (${sec?.length}) does not match ${M}.`);
      return sec.map((p, pi) => {
        const v = p instanceof THREE.Vector3 ? p.clone() : new THREE.Vector3(p?.[0], p?.[1], p?.[2]);
        if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) {
          throw new Error(`SolidSweepGeometry: section[${si}][${pi}] has non-finite coordinates (${v.x}, ${v.y}, ${v.z})`);
        }
        return v;
      });
    });
    const rows = closeLoop ? [...rings, rings[0].map(p => p.clone())] : rings;
    const R = rows.length;
    const tips = rows.map(row => row.every(p => p.equals(row[0])));
    if (tips.some((tip, i) => tip && (closeLoop || (i !== 0 && i !== R - 1))) || tips.every(Boolean)) {
      throw new Error('SolidSweepGeometry: a point is only valid at the ends of a non-loop sweep with at least one full ring');
    }
    const centroids = rows.map(r => {
      const c = new THREE.Vector3();
      for (const p of r) c.add(p);
      return c.divideScalar(M);
    });
    const vCoord = new Float64Array(R);
    let totalLen = 0;
    for (let i = 1; i < R; i++) { totalLen += centroids[i].distanceTo(centroids[i - 1]); vCoord[i] = totalLen; }
    for (let i = 0; i < R; i++) vCoord[i] = totalLen > 1e-12 ? vCoord[i] / totalLen : (i / (R - 1));

    const cols = M + 1;
    const positions = [], uvs = [], indices = [];
    for (let i = 0; i < R; i++) {
      const ring = rows[i];
      const uRing = new Float64Array(cols);
      let perim = 0;
      for (let j = 1; j <= M; j++) { perim += ring[j % M].distanceTo(ring[j - 1]); uRing[j] = perim; }
      for (let j = 0; j < cols; j++) {
        const p = ring[j % M];
        const u = perim > 1e-12 ? uRing[j] / perim : (j / M);
        const v = vCoord[i];
        positions.push(p.x, p.y, p.z);
        if (swapUv) uvs.push(v, u); else uvs.push(u, v);
      }
    }
    const axIdx = symmetricAxis === 'x' || symmetricAxis === 'y' || symmetricAxis === 'z' ? 'xyz'.indexOf(symmetricAxis) : -1;
    const comp = (p, k) => (k === 0 ? p.x : k === 1 ? p.y : p.z);
    for (let i = 0; i < R - 1; i++) {
      const rA = rows[i], rB = rows[i + 1];
      for (let j = 0; j < M; j++) {
        const a = i * cols + j, b = a + 1, c = (i + 1) * cols + j + 1, d = (i + 1) * cols + j;
        // A collapsed ring has one tip position, with a UV per wedge and no cap.
        if (tips[i]) { indices.push(a, c, d); continue; }
        if (tips[i + 1]) { indices.push(a, b, d); continue; }
        if (axIdx >= 0) {
          const mid = 0.25 * (comp(rA[j], axIdx) + comp(rA[(j + 1) % M], axIdx) + comp(rB[(j + 1) % M], axIdx) + comp(rB[j], axIdx));
          if (mid < -1e-9) indices.push(a, b, c, a, c, d);
          else indices.push(a, b, d, b, c, d);
        } else {
          indices.push(a, b, d, b, c, d);
        }
      }
    }
    const wallTriEnd = indices.length;

    const addCap = (ring, reverseOrder) => {
      const cent = new THREE.Vector3();
      for (const p of ring) cent.add(p);
      cent.divideScalar(M);
      const capN = new THREE.Vector3();
      for (let j = 0; j < M; j++) {
        const p0 = ring[j], p1 = ring[(j + 1) % M];
        capN.x += (p0.y - p1.y) * (p0.z + p1.z);
        capN.y += (p0.z - p1.z) * (p0.x + p1.x);
        capN.z += (p0.x - p1.x) * (p0.y + p1.y);
      }
      if (capN.lengthSq() < 1e-18) capN.set(0, 1, 0); else capN.normalize();
      if (reverseOrder) capN.negate();
      const ref = Math.abs(capN.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
      const right = new THREE.Vector3().crossVectors(ref, capN).normalize();
      const up = new THREE.Vector3().crossVectors(capN, right).normalize();
      const pts2d = ring.map(p => {
        const d = new THREE.Vector3().subVectors(p, cent);
        return new THREE.Vector2(d.dot(right), d.dot(up));
      });
      let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
      for (const q of pts2d) {
        if (q.x < uMin) uMin = q.x; if (q.x > uMax) uMax = q.x;
        if (q.y < vMin) vMin = q.y; if (q.y > vMax) vMax = q.y;
      }
      const spanU = Math.max(uMax - uMin, 1e-9), spanV = Math.max(vMax - vMin, 1e-9);
      const base = positions.length / 3;
      const pushVert = (p, uv2) => {
        positions.push(p.x, p.y, p.z);
        const u = (uv2.x - uMin) / spanU, v = (uv2.y - vMin) / spanV;
        if (swapUv) uvs.push(v, u); else uvs.push(u, v);
      };
      for (let j = 0; j < M; j++) pushVert(ring[j], pts2d[j]);

      // Star-shapedness test in the 2D cap plane: preserves exact symmetric fan when valid, falls back to earcut otherwise.
      let fanSign = 0, starOk = true;
      for (let j = 0; j < M; j++) {
        const p0 = pts2d[j], p1 = pts2d[(j + 1) % M];
        const cr = p0.x * p1.y - p0.y * p1.x;
        if (Math.abs(cr) <= 1e-12) { starOk = false; break; }
        const s = cr > 0 ? 1 : -1;
        if (fanSign === 0) fanSign = s; else if (s !== fanSign) { starOk = false; break; }
      }
      const capTris = [];
      if (starOk) {
        const ci = positions.length / 3;
        pushVert(cent, new THREE.Vector2(0, 0));
        for (let j = 0; j < M; j++) {
          const j1 = (j + 1) % M;
          // At row 0 (capStart), side quads traverse j -> j+1, so cap must traverse j+1 -> j.
          // At row R-1 (capEnd), side quads traverse j+1 -> j, so cap must traverse j -> j+1.
          if (reverseOrder) capTris.push([ci, base + j1, base + j]);
          else capTris.push([ci, base + j, base + j1]);
        }
      } else {
        const tris = THREE.ShapeUtils.triangulateShape(pts2d, []);
        let forwardEdge = false, backwardEdge = false;
        for (const [i0, i1, i2] of tris) {
          for (const [e0, e1] of [[i0, i1], [i1, i2], [i2, i0]]) {
            if ((e0 + 1) % M === e1) forwardEdge = true;
            else if ((e1 + 1) % M === e0) backwardEdge = true;
          }
        }
        const needFlip = reverseOrder ? (forwardEdge && !backwardEdge) : (backwardEdge && !forwardEdge);
        for (const [i0, i1, i2] of tris) {
          if (needFlip) capTris.push([base + i0, base + i2, base + i1]);
          else capTris.push([base + i0, base + i1, base + i2]);
        }
      }
      for (const t of capTris) indices.push(t[0], t[1], t[2]);
    };

    if (!closeLoop) {
      if (capStart && !tips[0]) addCap(rows[0], true);
      if (capEnd && !tips[R - 1]) addCap(rows[R - 1], false);
    }

    this.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    this.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    if (closeLoop || (capStart && capEnd)) {
      if (signedVolumeOf(this.attributes.position, indices) < 0) flipTriangleWinding(indices);
    }
    const vertCount = positions.length / 3;
    this.setIndex(vertCount > 65535 ? new THREE.Uint32BufferAttribute(indices, 1) : new THREE.Uint16BufferAttribute(indices, 1));
    if (wallTriEnd > 0) {
      const creased = applyCreasedNormals(this, creaseAngle);
      for (const k of Object.keys(this.attributes)) this.deleteAttribute(k);
      for (const [k, v] of Object.entries(creased.attributes)) this.setAttribute(k, v);
      this.setIndex(creased.index);
    }
  }

  static alongCurve(curve, options = {}) {
    const {
      steps = 16,
      radialSegments = 12,
      radius = 0.05,
      profile = null,
      twist = 0,
      up = null,
      capStart = true,
      capEnd = true,
      closeLoop = false,
      swapUv = false,
      symmetricAxis = null,
      creaseAngle = 0,
      ...ignored
    } = options;
    // a warning, not a throw: models already built pass TubeGeometry's name and must still build the same
    for (const k of Object.keys(ignored)) {
      const message = `SolidSweepGeometry.alongCurve ignores '${k}': segments along the curve are 'steps' (default 16), around it 'radialSegments'`;
      if (globalThis.__kitNote) globalThis.__kitNote('ignored-option', message); else console.warn(message);
    }
    validateCreaseAngle(creaseAngle, 'SolidSweepGeometry.alongCurve');
    if (!Number.isInteger(steps) || steps < (closeLoop ? 3 : 1)) throw new Error('SolidSweepGeometry.alongCurve: use at least one step, or three for a loop.');
    if (!Array.isArray(profile) && (!Number.isInteger(radialSegments) || radialSegments < 3)) throw new Error('SolidSweepGeometry.alongCurve: radialSegments must be an integer >= 3.');
    // Shape.getPoints() often repeats the first point. The wall already has its own UV seam.
    const outline = Array.isArray(profile) ? profile.map(p => new THREE.Vector2(p.x ?? p[0], p.y ?? p[1])) : null;
    if (outline?.length > 1 && outline[0].distanceTo(outline.at(-1)) <= 1e-12) outline.pop();
    const as3D = p => p.isVector2 ? new THREE.Vector3(p.x, p.y, 0) : p;
    const pts = [], tan = [];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      pts.push(as3D(curve.getPointAt(t)));
      tan.push(as3D(curve.getTangentAt(t)).normalize());
    }
    const N = new Array(steps + 1), B = new Array(steps + 1);
    let n0;
    if (up) {
      const u = up instanceof THREE.Vector3 ? up.clone() : new THREE.Vector3(up[0], up[1], up[2]);
      n0 = u.addScaledVector(tan[0], -u.dot(tan[0]));
      if (n0.lengthSq() < 1e-10) n0 = null;
      else n0.normalize();
    }
    if (!n0) {
      const ref = Math.abs(tan[0].y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
      n0 = new THREE.Vector3().crossVectors(ref, tan[0]).normalize();
    }
    N[0] = n0;
    B[0] = new THREE.Vector3().crossVectors(tan[0], N[0]).normalize();
    const q = new THREE.Quaternion();
    for (let i = 0; i < steps; i++) {
      q.setFromUnitVectors(tan[i], tan[i + 1]);
      const ni = N[i].clone().applyQuaternion(q);
      ni.addScaledVector(tan[i + 1], -ni.dot(tan[i + 1]));
      if (ni.lengthSq() < 1e-12) ni.copy(N[i]);
      ni.normalize();
      N[i + 1] = ni;
      B[i + 1] = new THREE.Vector3().crossVectors(tan[i + 1], ni).normalize();
    }
    if (closeLoop) {
      const phi = Math.atan2(N[steps].dot(B[0]), N[steps].dot(N[0]));
      for (let i = 1; i <= steps; i++) {
        const ang = -phi * (i / steps);
        const rotQ = new THREE.Quaternion().setFromAxisAngle(tan[i], ang);
        N[i] = N[i].clone().applyQuaternion(rotQ).normalize();
        B[i] = new THREE.Vector3().crossVectors(tan[i], N[i]).normalize();
      }
    }
    const ringCount = closeLoop ? steps : steps + 1;
    const sections = [];
    for (let i = 0; i < ringCount; i++) {
      const t = i / steps, c = pts[i], ni = N[i], bi = B[i];
      const tw = typeof twist === 'function' ? twist(t) : twist * t;
      const ring = [];
      if (outline) {
        const ca = Math.cos(tw), sa = Math.sin(tw);
        for (const {x: px, y: py} of outline) {
          const lx = px * ca - py * sa, ly = px * sa + py * ca;
          ring.push(new THREE.Vector3().copy(c).addScaledVector(ni, lx).addScaledVector(bi, ly));
        }
      } else {
        const rv = typeof radius === 'function' ? radius(t) : radius;
        const [rx, rz] = Array.isArray(rv) ? rv : [rv, rv];
        if (typeof profile !== 'function' && (![rx, rz].every(x => Number.isFinite(x) && x >= 0) || (!rx !== !rz))) {
          throw new Error('SolidSweepGeometry: use positive radii or zero for a pointed end');
        }
        const ca = Math.cos(tw), sa = Math.sin(tw);
        for (let j = 0; j < radialSegments; j++) {
          const a = (j / radialSegments) * Math.PI * 2;
          const pt = typeof profile === 'function' ? profile(t, a) : [Math.cos(a) * rx, Math.sin(a) * rz];
          const x = pt.x ?? pt[0], y = pt.y ?? pt[1];
          ring.push(new THREE.Vector3().copy(c).addScaledVector(ni, x * ca - y * sa).addScaledVector(bi, x * sa + y * ca));
        }
      }
      sections.push(ring);
    }
    const geometry = new SolidSweepGeometry(sections, {capStart, capEnd, closeLoop, swapUv, symmetricAxis, creaseAngle});
    if (!profile && radius > 0 && typeof radius === 'number' && !closeLoop && capStart && capEnd) {
      const position = geometry.attributes.position;
      // An immutable polyline of the actual stations, including for custom curves.
      const path = new THREE.CurvePath();
      for (let i = 1; i < pts.length; i++) path.add(new THREE.LineCurve3(pts[i-1], pts[i]));
      sweepPaths.set(geometry, {position, version: position.version, radius, curve: path});
    }
    return geometry;
  }

  static fromStations(stations, options = {}) {
    const {
      radialSegments = 16,
      capStart = true,
      capEnd = true,
      swapUv = false,
      symmetricAxis = 'auto',
      creaseAngle = 0,
    } = options;
    if (!Array.isArray(stations) || stations.length < 2) {
      throw new Error('SolidSweepGeometry.fromStations: stations must be an array of at least 2 objects with {y, rx[, rz, rzF, rzB, n, cx, cz, rot]}');
    }
    if (!Number.isInteger(radialSegments) || radialSegments < 3) {
      throw new Error(`SolidSweepGeometry.fromStations: radialSegments must be an integer >= 3 (got ${radialSegments})`);
    }
    validateCreaseAngle(creaseAngle, 'SolidSweepGeometry.fromStations');
    const spow = (v, p) => Math.sign(v) * Math.pow(Math.abs(v), p);
    const rows = stations.map((st, i) => {
      const tip = st?.rx === 0 && (i === 0 || i === stations.length - 1);
      if (!st || typeof st !== 'object' || !Number.isFinite(st.y) || !Number.isFinite(st.rx) || (st.rx <= 0 && !tip)) {
        const got = st && typeof st === 'object' ? `{${Object.keys(st).join(', ')}}` : String(st);
        throw new Error(`SolidSweepGeometry.fromStations: station[${i}] requires finite y and positive rx (expected {y, rx[, rz, rzF, rzB, n, cx, cz, rot]}; got ${got})`);
      }
      const cx = st.cx ?? 0, cz = st.cz ?? 0;
      const rx = st.rx, rzF = st.rzF ?? st.rz ?? st.rx, rzB = st.rzB ?? rzF;
      const nExp = st.n ?? 2.0, rot = st.rot ?? 0;
      if (tip ? rzF !== 0 || rzB !== 0 : ![rzF, rzB].every(v => Number.isFinite(v) && v > 0)) {
        throw new Error(`SolidSweepGeometry.fromStations: station[${i}] requires positive finite rzF/rz and rzB, or zero depth at a point`);
      }
      if (!Number.isFinite(cx) || !Number.isFinite(cz)) throw new Error(`SolidSweepGeometry.fromStations: station[${i}] requires finite cx/cz (got ${cx}, ${cz})`);
      if (!Number.isFinite(rot)) throw new Error(`SolidSweepGeometry.fromStations: station[${i}] requires finite rot (got ${rot})`);
      if (!Number.isFinite(nExp) || nExp <= 0) throw new Error(`SolidSweepGeometry.fromStations: station[${i}] requires positive finite n (got ${nExp})`);
      return {y: st.y, rx, rzF, rzB, cx, cz, n: nExp, rot};
    });
    const sections = interpolateStations(rows, options.stepsPerSpan ?? 1).map(st => {
      const {rx, rzF, rzB, cx, cz, n, rot} = st;
      const p = 2 / n, cos = Math.cos(rot), sin = Math.sin(rot);
      const ring = [];
      for (let j = 0; j < radialSegments; j++) {
        const a = (j / radialSegments) * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const rz = ca >= 0 ? rzF : rzB;
        const x = rx * spow(sa, p), z = rz * spow(ca, p);
        ring.push(new THREE.Vector3(cx + cos * x + sin * z, st.y, cz + cos * z - sin * x));
      }
      return ring;
    });
    const sym = symmetricAxis === 'auto' ? (stations.every(s => !s.cx && !s.rot) ? 'x' : null) : symmetricAxis;
    return new SolidSweepGeometry(sections, {capStart, capEnd, closeLoop: false, swapUv, symmetricAxis: sym, creaseAngle});
  }
}

// Carry colors and deformation data through cut faces. Bone numbers are categorical:
// interpolate influences by bone, never by column in the four-weight tuple.
function transferSurfaceData(source, target, origin) {
  const {skinIndex, skinWeight} = source.attributes;
  const count = target.attributes.position.count;
  const ids = new Uint32Array(count * 3), weights = new Float32Array(count * 3);
  if (origin) {
    for (let i = 0; i < count; i++) { ids[i * 3] = origin.getX(i); weights[i * 3] = 1; }
  } else {
    // Project both walls onto the undeformed support. Sampling the inflated
    // shell would bias the two weights differently near bevels and end caps.
    const support = new THREE.BufferGeometry();
    support.setAttribute('position', source.attributes.position);
    support.setIndex(source.index);
    const tree = new MeshBVH(support, {indirect: true}), tri = new THREE.Triangle();
    const p = new THREE.Vector3(), bary = new THREE.Vector3(), hit = {};
    for (let i = 0; i < count; i++) {
      tree.closestPointToPoint(p.fromBufferAttribute(target.attributes.position, i), hit);
      const indices = [0, 1, 2].map(k => support.index ? support.index.getX(3 * hit.faceIndex + k) : 3 * hit.faceIndex + k);
      tri.setFromAttributeAndIndices(support.attributes.position, ...indices);
      if (!tri.getBarycoord(hit.point, bary)) throw new Error('solidifyGeometry: degenerate support triangle');
      for (let k = 0; k < 3; k++) {
        ids[3*i+k] = indices[k];
        weights[3*i+k] = Math.max(0, bary.getComponent(k));
      }
    }
  }
  if (skinIndex || skinWeight) {
    if (skinIndex?.itemSize !== 4 || skinWeight?.itemSize !== 4) throw new Error('solidifyGeometry: expected four skin indices and weights per vertex');
    const indices = new Uint16Array(count * 4), values = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
      const byBone = new Map();
      for (let j = i * 3; j < i * 3 + 3; j++) for (let k = 0; k < 4; k++) {
        const bone = skinIndex.getComponent(ids[j], k), w = weights[j] * skinWeight.getComponent(ids[j], k);
        if (w > 0) byBone.set(bone, (byBone.get(bone) || 0) + w);
      }
      const top = [...byBone].sort((a, b) => b[1] - a[1]).slice(0, 4);
      const sum = top.reduce((total, pair) => total + pair[1], 0);
      if (!(sum > 0)) throw new Error('solidifyGeometry: vertex has no bone influences');
      top.forEach(([bone, w], k) => { indices[i*4+k] = bone; values[i*4+k] = w / sum; });
    }
    target.setAttribute('skinIndex', new THREE.BufferAttribute(indices, 4));
    target.setAttribute('skinWeight', new THREE.BufferAttribute(values, 4));
  }
  const interpolate = (attr, base, dst) => {
    const size = attr.itemSize, values = new Float32Array(count * size);
    for (let i = 0; i < count; i++) for (let k = 0; k < size; k++) {
      // Absolute targets inherit the new layer's rest position and normal.
      const delta = !source.morphTargetsRelative && base && dst && k < dst.itemSize;
      let value = delta ? dst.getComponent(i, k) : 0;
      for (let j = 3*i; j < 3*i+3; j++) {
        value += weights[j] * (attr.getComponent(ids[j], k) - (delta ? base.getComponent(ids[j], k) : 0));
      }
      values[i*size+k] = value;
    }
    const mapped = new THREE.BufferAttribute(values, size);
    mapped.name = attr.name;
    return mapped;
  };
  if (source.attributes.color) target.setAttribute('color', interpolate(source.attributes.color));
  target.morphTargetsRelative = source.morphTargetsRelative;
  for (const [key, list] of Object.entries(source.morphAttributes)) {
    target.morphAttributes[key] = list.map(attr => interpolate(attr, source.attributes[key], target.attributes[key]));
  }
  return target;
}

export function solidifyGeometry(geometry, thickness = 0.01, options = {}) {
  const pos = geometry?.attributes?.position;
  if (!pos || pos.count === 0) throw new Error('solidifyGeometry: geometry has no position attribute');
  if (!Number.isFinite(thickness) || thickness === 0) throw new Error('solidifyGeometry: thickness must be a non-zero finite number');
  const {region = null, baseOffset = 0, offset = region ? 1 : 0, creaseAngle = 0} = options;
  validateCreaseAngle(creaseAngle, 'solidifyGeometry');
  if (!Number.isFinite(baseOffset) || !Number.isFinite(offset)) throw new Error('solidifyGeometry: baseOffset and offset must be finite.');
  if (region !== null && !region?.isBufferGeometry && !region?.isBox3) throw new Error('solidifyGeometry: region must be a local Box3 or closed BufferGeometry.');
  const effOff = thickness < 0 ? -offset : offset;
  const tAbs = Math.abs(thickness);
  const dOuter = baseOffset + tAbs * (0.5 + 0.5 * effOff);
  const dInner = baseOffset - tAbs * (0.5 - 0.5 * effOff);

  const n = pos.count, idx = geometry.index?.array, nTri = (idx ? idx.length : n) / 3;
  geometry.computeBoundingBox();
  const sz = geometry.boundingBox.getSize(new THREE.Vector3());
  const Q = Math.max(sz.x, sz.y, sz.z, 1e-9) * 1e-7;
  const first = new Map(), rep = new Uint32Array(n), uniquePos = [];
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const k = `${Math.round(x / Q)},${Math.round(y / Q)},${Math.round(z / Q)}`;
    let id = first.get(k);
    if (id === undefined) { id = uniquePos.length / 3; first.set(k, id); uniquePos.push(x, y, z); }
    rep[i] = id;
  }
  const nU = uniquePos.length / 3;
  const vNorm = new Float64Array(nU * 3);
  const incident = region ? Array.from({length: nU}, () => []) : null;
  const pA = new THREE.Vector3(), pB = new THREE.Vector3(), pC = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), e3 = new THREE.Vector3(), fn = new THREE.Vector3();
  const halfEdges = new Map();
  for (let t = 0; t < nTri; t++) {
    const ia = idx ? idx[t * 3] : t * 3, ib = idx ? idx[t * 3 + 1] : t * 3 + 1, ic = idx ? idx[t * 3 + 2] : t * 3 + 2;
    const ra = rep[ia], rb = rep[ib], rc = rep[ic];
    if (ra === rb || rb === rc || ra === rc) continue;
    pA.set(uniquePos[ra * 3], uniquePos[ra * 3 + 1], uniquePos[ra * 3 + 2]);
    pB.set(uniquePos[rb * 3], uniquePos[rb * 3 + 1], uniquePos[rb * 3 + 2]);
    pC.set(uniquePos[rc * 3], uniquePos[rc * 3 + 1], uniquePos[rc * 3 + 2]);
    fn.crossVectors(e1.subVectors(pB, pA), e2.subVectors(pC, pA));
    const fl = fn.length();
    if (fl > 1e-18) {
      fn.divideScalar(fl);
      const ang = (u, v) => {
        const lu = u.length(), lv = v.length();
        if (lu < 1e-12 || lv < 1e-12) return 0;
        return Math.acos(Math.max(-1, Math.min(1, u.dot(v) / (lu * lv))));
      };
      const wA = ang(e1.subVectors(pB, pA), e2.subVectors(pC, pA));
      const wB = ang(e1.subVectors(pC, pB), e3.subVectors(pA, pB));
      const wC = Math.max(0, Math.PI - wA - wB);
      const face = incident && fn.clone();
      for (const [r, w] of [[ra, wA], [rb, wB], [rc, wC]]) {
        if (incident) incident[r].push(face);
        vNorm[r * 3] += fn.x * w; vNorm[r * 3 + 1] += fn.y * w; vNorm[r * 3 + 2] += fn.z * w;
      }
    }
    for (const [u, v, iu, iv] of [[ra, rb, ia, ib], [rb, rc, ib, ic], [rc, ra, ic, ia]]) {
      const key = `${u}>${v}`;
      if (!halfEdges.has(key)) halfEdges.set(key, {u, v, iu, iv});
    }
  }
  for (let r = 0; r < nU; r++) {
    const l = Math.hypot(vNorm[r * 3], vNorm[r * 3 + 1], vNorm[r * 3 + 2]);
    if (l > 1e-12) { vNorm[r * 3] /= l; vNorm[r * 3 + 1] /= l; vNorm[r * 3 + 2] /= l; }
    else { vNorm[r * 3] = 0; vNorm[r * 3 + 1] = 1; vNorm[r * 3 + 2] = 0; }
    if (incident && incident[r].length) {
      // Fit the displacement to the neighbouring offset planes. A unit bisector
      // alone makes a band on a capped cylinder about 30% too thin.
      const direction = e1.fromArray(vNorm, r * 3), faces = incident[r];
      for (let pass = 0; pass < 12; pass++) {
        const correction = e2.set(0, 0, 0);
        for (const n of faces) correction.addScaledVector(n, 1 - direction.dot(n));
        correction.divideScalar(faces.length);
        direction.add(correction);
        if (correction.lengthSq() < 1e-14) break;
      }
      direction.clampLength(0, 2).toArray(vNorm, r * 3);
    }
  }

  const uvAttr = geometry.attributes.uv;
  const outPos = [], outUv = [], outIdx = [];
  const carry = geometry.attributes.color || geometry.attributes.skinIndex || geometry.attributes.skinWeight || Object.keys(geometry.morphAttributes).length;
  const sources = carry && !region ? Array.from({length: 2*n}, (_, i) => i % n) : null;
  const pushVertex = (x, y, z, u, v) => {
    const idxOut = outPos.length / 3;
    outPos.push(x, y, z);
    outUv.push(u, v);
    return idxOut;
  };
  const getUv = i => (uvAttr ? [uvAttr.getX(i), uvAttr.getY(i)] : [(pos.getX(i) - geometry.boundingBox.min.x) / (sz.x || 1), (pos.getY(i) - geometry.boundingBox.min.y) / (sz.y || 1)]);

  // Outer shell vertices: 0..n-1, Inner shell vertices: n..2n-1 (from welded uniquePos so UV seams share exact coordinates)
  for (let i = 0; i < n; i++) {
    const r = rep[i], [u, v] = getUv(i);
    pushVertex(uniquePos[r * 3] + vNorm[r * 3] * dOuter, uniquePos[r * 3 + 1] + vNorm[r * 3 + 1] * dOuter, uniquePos[r * 3 + 2] + vNorm[r * 3 + 2] * dOuter, u, v);
  }
  for (let i = 0; i < n; i++) {
    const r = rep[i], [u, v] = getUv(i);
    pushVertex(uniquePos[r * 3] + vNorm[r * 3] * dInner, uniquePos[r * 3 + 1] + vNorm[r * 3 + 1] * dInner, uniquePos[r * 3 + 2] + vNorm[r * 3 + 2] * dInner, u, v);
  }
  for (let t = 0; t < nTri; t++) {
    const a = idx ? idx[t * 3] : t * 3, b = idx ? idx[t * 3 + 1] : t * 3 + 1, c = idx ? idx[t * 3 + 2] : t * 3 + 2;
    if (rep[a] === rep[b] || rep[b] === rep[c] || rep[a] === rep[c]) continue;
    outIdx.push(a, b, c);
  }
  for (let t = 0; t < nTri; t++) {
    const a = idx ? idx[t * 3] : t * 3, b = idx ? idx[t * 3 + 1] : t * 3 + 1, c = idx ? idx[t * 3 + 2] : t * 3 + 2;
    if (rep[a] === rep[b] || rep[b] === rep[c] || rep[a] === rep[c]) continue;
    outIdx.push(n + a, n + c, n + b);
  }
  // Stitch open boundary loops with crisp rim quads.
  for (const e of halfEdges.values()) {
    if (halfEdges.has(`${e.v}>${e.u}`)) continue;
    const uo = e.iu, vo = e.iv, ui = n + e.iu, vi = n + e.iv;
    const u0 = getUv(e.iu), v0 = getUv(e.iv);
    const rvO = pushVertex(outPos[vo * 3], outPos[vo * 3 + 1], outPos[vo * 3 + 2], v0[0], v0[1]);
    const ruO = pushVertex(outPos[uo * 3], outPos[uo * 3 + 1], outPos[uo * 3 + 2], u0[0], u0[1]);
    const ruI = pushVertex(outPos[ui * 3], outPos[ui * 3 + 1], outPos[ui * 3 + 2], u0[0], Math.max(0, u0[1] - 0.05));
    const rvI = pushVertex(outPos[vi * 3], outPos[vi * 3 + 1], outPos[vi * 3 + 2], v0[0], Math.max(0, v0[1] - 0.05));
    sources?.push(e.iv, e.iu, e.iu, e.iv);
    outIdx.push(rvO, ruO, ruI, rvO, ruI, rvI);
  }

  let res = new THREE.BufferGeometry();
  res.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
  res.setAttribute('uv', new THREE.Float32BufferAttribute(outUv, 2));
  if (signedVolumeOf(res.attributes.position, outIdx) < 0) flipTriangleWinding(outIdx);
  const vertCount = outPos.length / 3;
  res.setIndex(vertCount > 65535 ? new THREE.Uint32BufferAttribute(outIdx, 1) : new THREE.Uint16BufferAttribute(outIdx, 1));
  if (sources) res.setAttribute('_source', new THREE.Uint32BufferAttribute(sources, 1));
  res = applyCreasedNormals(res, creaseAngle);
  const origin = res.attributes._source;
  if (sources) res.deleteAttribute('_source');
  if (!region) return carry ? transferSurfaceData(geometry, res, origin) : res;

  // Cut AFTER offsetting the complete surface. Adjacent layers then use the very same
  // points and normals along their shared skin, even when their outlines differ.
  let mask = region;
  if (region.isBox3) {
    const size = region.getSize(new THREE.Vector3()), center = region.getCenter(new THREE.Vector3());
    if (!size.toArray().every(v => v > 0 && Number.isFinite(v))) throw new Error('solidifyGeometry: region must have positive finite dimensions.');
    mask = new THREE.BoxGeometry(size.x, size.y, size.z).translate(center.x, center.y, center.z);
  }
  const ev = new ManifoldEvaluator();
  ev.useGroups = false;
  ev.simplifyTolerance = 0;
  const layer = ev.intersect(new THREE.Mesh(res), new THREE.Mesh(mask)).geometry;
  if (!layer.index.count) throw new Error('solidifyGeometry: region misses the layer. Extend it through the surface in local coordinates.');
  return carry ? transferSurfaceData(geometry, layer) : layer;
}

export function projectBoxUV(geometry, options = {}) {
  const pos = geometry?.attributes?.position;
  if (!pos || pos.count === 0) return geometry;
  const {scale = null, normalized = true, overwrite = true} = options;
  const existingUv = geometry.attributes.uv;
  if (!overwrite && existingUv && existingUv.count === pos.count) {
    let finite = true;
    for (let i = 0; i < existingUv.array.length; i++) if (!Number.isFinite(existingUv.array[i])) { finite = false; break; }
    if (finite) return geometry;
  }
  geometry.computeBoundingBox();
  const bb = geometry.boundingBox, sz = bb.getSize(new THREE.Vector3());
  const sx = sz.x || 1, sy = sz.y || 1, sz0 = sz.z || 1;
  const idx = geometry.index?.array;
  const nTri = (idx ? idx.length : pos.count) / 3;
  const groups = geometry.groups?.length ? geometry.groups.map(g => ({...g})) : [{start: 0, count: nTri * 3, materialIndex: 0}];
  const attrNames = Object.keys(geometry.attributes).filter(k => k !== 'uv');
  const order = [], outUv = [], outIdx = [], newGroups = [], cornerMap = new Map();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3(), fn = new THREE.Vector3();

  const proj = (vi, plane, topUp) => {
    const x = pos.getX(vi), y = pos.getY(vi), z = pos.getZ(vi);
    if (scale > 0) {
      if (plane === 0) return [x / scale, topUp ? -z / scale : z / scale];
      if (plane === 1) return [z / scale, y / scale];
      return [x / scale, y / scale];
    }
    const px = normalized ? (x - bb.min.x) / sx : x;
    const py = normalized ? (y - bb.min.y) / sy : y;
    const pz = normalized ? (topUp ? (bb.max.z - z) / sz0 : (z - bb.min.z) / sz0) : (topUp ? -z : z);
    if (plane === 0) return [px, pz];
    if (plane === 1) return [pz, py];
    return [px, py];
  };
  for (const gr of groups) {
    const t0 = Math.floor(gr.start / 3), tEnd = Math.min(nTri, Math.floor((gr.start + Math.min(gr.count, nTri * 3 - gr.start)) / 3));
    const gStart = outIdx.length;
    for (let t = t0; t < tEnd; t++) {
      const i0 = idx ? idx[t * 3] : t * 3, i1 = idx ? idx[t * 3 + 1] : t * 3 + 1, i2 = idx ? idx[t * 3 + 2] : t * 3 + 2;
      a.fromBufferAttribute(pos, i0); b.fromBufferAttribute(pos, i1); c.fromBufferAttribute(pos, i2);
      fn.crossVectors(e1.subVectors(b, a), e2.subVectors(c, a));
      const nx = Math.abs(fn.x), ny = Math.abs(fn.y), nz = Math.abs(fn.z);
      const plane = ny >= nx && ny >= nz ? 0 : (nx >= nz ? 1 : 2);
      const topUp = fn.y > 0;
      for (const vi of [i0, i1, i2]) {
        const [u, v] = proj(vi, plane, topUp);
        const ck = `${vi}|${Math.round(u * 1e6)},${Math.round(v * 1e6)}`;
        let id = cornerMap.get(ck);
        if (id === undefined) {
          id = outUv.length / 2;
          cornerMap.set(ck, id);
          order.push(vi);
          outUv.push(u, v);
        }
        outIdx.push(id);
      }
    }
    const count = outIdx.length - gStart;
    if (count > 0 && geometry.groups?.length) newGroups.push({start: gStart, count, materialIndex: gr.materialIndex});
  }

  for (const k of attrNames) geometry.setAttribute(k, remapAttribute(geometry.attributes[k], order));
  for (const [k, targets] of Object.entries(geometry.morphAttributes)) {
    geometry.morphAttributes[k] = targets.map(attr => remapAttribute(attr, order));
  }
  const vertCount = outUv.length / 2;
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(outUv, 2));
  geometry.setIndex(vertCount > 65535 ? new THREE.Uint32BufferAttribute(outIdx, 1) : new THREE.Uint16BufferAttribute(outIdx, 1));
  geometry.clearGroups();
  for (const g of newGroups) geometry.addGroup(g.start, g.count, g.materialIndex);
  return geometry;
}

export function symmetrizeMesh(mesh, options = {}) {
  const {axis = 'x', keepPositive = true} = options;
  if (!['x', 'y', 'z'].includes(axis)) throw new Error(`symmetrizeMesh: axis must be 'x', 'y', or 'z' (got '${axis}')`);
  if (!mesh?.geometry) throw new Error('symmetrizeMesh: mesh must have geometry');
  updateAncestors(mesh);
  const ev = new ManifoldEvaluator();
  const names = ev.attributes.length ? [...ev.attributes] : ['position'];
  const widths = resolveWidths(names, mesh.geometry);
  let normalAt = -1, tangentAt = -1, tangentW = 0, at = 0;
  names.forEach((nm, k) => { if (nm === 'normal') normalAt = at; if (nm === 'tangent') { tangentAt = at; tangentW = widths[k]; } at += widths[k]; });
  const ax = 'xyz'.indexOf(axis), planeN = [ax === 0 ? 1 : 0, ax === 1 ? 1 : 0, ax === 2 ? 1 : 0];
  const live = new Set();
  try {
    const A = ev._brushState(mesh, mesh.matrixWorld, names, widths, mesh.name || 'mesh', live);
    const [posHalf, negHalf] = A.man.splitByPlane(planeN, 0);
    live.add(posHalf); live.add(negHalf);
    const half = keepPositive ? posHalf : negHalf;
    const discard = keepPositive ? negHalf : posHalf;
    live.delete(A.man); A.man.delete();
    live.delete(discard); discard.delete();
    const hm = half.getMesh();
    if (hm.triVerts.length === 0) {
      const empty = makeBrush(mesh, new THREE.BufferGeometry(), mesh.material);
      empty.name = mesh.name;
      return empty;
    }
    const bb = half.boundingBox();
    const S = Math.max(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2], 1e-9);
    const snapEps = Math.max(S * 1e-7, 1e-9);
    const np = hm.numProp, nv = hm.vertProperties.length / np;
    const hVp = new Float32Array(hm.vertProperties), mVp = new Float32Array(hm.vertProperties);
    const mTv = new Uint32Array(hm.triVerts);
    for (let i = 0; i < nv; i++) {
      if (Math.abs(hVp[i * np + ax]) < snapEps) {
        hVp[i * np + ax] = 0;
        mVp[i * np + ax] = 0;
      } else {
        mVp[i * np + ax] = -mVp[i * np + ax];
      }
      if (normalAt >= 0) mVp[i * np + normalAt + ax] = -mVp[i * np + normalAt + ax];
      if (tangentAt >= 0) {
        mVp[i * np + tangentAt + ax] = -mVp[i * np + tangentAt + ax];
        if (tangentW >= 4) mVp[i * np + tangentAt + 3] = -mVp[i * np + tangentAt + 3];
      }
    }
    for (let t = 0; t < mTv.length; t += 3) {
      const tmp = mTv[t + 1]; mTv[t + 1] = mTv[t + 2]; mTv[t + 2] = tmp;
    }
    const hM = Manifold.ofMesh(new ManifoldMesh({
      numProp: np, vertProperties: hVp, triVerts: hm.triVerts,
      mergeFromVert: hm.mergeFromVert, mergeToVert: hm.mergeToVert,
      runIndex: hm.runIndex, runOriginalID: hm.runOriginalID,
    }));
    live.add(hM);
    const mM = Manifold.ofMesh(new ManifoldMesh({
      numProp: np, vertProperties: mVp, triVerts: mTv,
      mergeFromVert: hm.mergeFromVert, mergeToVert: hm.mergeToVert,
      runIndex: hm.runIndex, runOriginalID: hm.runOriginalID,
    }));
    live.add(mM);
    live.delete(half); half.delete();
    const joined = hM.add(mM);
    live.add(joined);
    live.delete(hM); hM.delete();
    live.delete(mM); mM.delete();
    if (joined.status() !== 'NoError') throw new Error(`symmetrizeMesh: mirror union produced ${joined.status()}`);
    const out = makeBrush(mesh);
    ev._emitMesh(out, new THREE.Matrix4(), {man: joined, mats: A.mats, slot: A.slot, flip: A.flip}, names, widths, live);
    if (!Array.isArray(mesh.material) && Array.isArray(out.material) && out.material.length === 1) {
      out.material = out.material[0];
      out.geometry.clearGroups();
    }
    out.name = mesh.name;
    return out;
  } finally {
    for (const m of live) m.delete();
  }
}

// The three.js skeleton clone resolves bones inside its root. Catch a partial
// armature before it could leave a clone bound to missing or original bones.
function cloneRig(root) {
  const members = new Set();
  root.traverse(o => members.add(o));
  for (const mesh of members) {
    if (!mesh.isSkinnedMesh) continue;
    if (!mesh.skeleton || mesh.skeleton.bones.some(bone => !members.has(bone))) {
      throw new Error('Include the full skeleton under the root when cloning a skinned mesh');
    }
  }
  const clone = cloneSkeleton(root);
  clone.traverse(o => {
    if (o.isSkinnedMesh) o.skeleton.boneInverses = o.skeleton.boneInverses.map(m => m.clone());
  });
  return clone;
}

export function mirrorSubtree(object, options = {}) {
  const {axis = 'x', pairs = ['_L', '_R']} = options;
  if (!['x', 'y', 'z'].includes(axis)) throw new Error(`mirrorSubtree: axis must be 'x', 'y', or 'z' (got '${axis}')`);
  const cloned = cloneRig(object);
  if (cloned.matrixAutoUpdate) cloned.updateMatrix();
  const ref = new THREE.Matrix4().makeScale(axis === 'x' ? -1 : 1, axis === 'y' ? -1 : 1, axis === 'z' ? -1 : 1);
  cloned.matrix.premultiply(ref);
  cloned.matrix.decompose(cloned.position, cloned.quaternion, cloned.scale);
  cloned.matrixWorldNeedsUpdate = true;
  if (Array.isArray(pairs) && pairs.length === 2 && pairs[0] && pairs[1]) {
    const [A, B] = pairs, esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rA = new RegExp(`${esc(A)}([A-Za-z0-9]*)$`), rB = new RegExp(`${esc(B)}([A-Za-z0-9]*)$`);
    cloned.traverse(o => {
      if (!o.name) return;
      if (rA.test(o.name)) o.name = o.name.replace(rA, B + '$1');
      else if (rB.test(o.name)) o.name = o.name.replace(rB, A + '$1');
    });
  }
  return cloned;
}

// Local transforms ready for mesh.add(child) or InstancedMesh.setMatrixAt.
// Orient +Y outwards and project +Z along the requested growth direction.
export function surfacePlacements(mesh, count, options = {}) {
  const {seed = 0, spacing = 0, direction = new THREE.Vector3(0, 0, 1), filter,
    weight, maxAttempts = count * 40} = options;
  if (!mesh?.isMesh || mesh.isInstancedMesh || !Number.isInteger(count) || count < 0 ||
    !Number.isInteger(seed) || !Number.isFinite(spacing) || spacing < 0 ||
    !Number.isInteger(maxAttempts) || maxAttempts < count) throw new Error('surfacePlacements: invalid mesh, count, seed, spacing or maxAttempts');
  if (!count) return [];
  const sampler = new MeshSurfaceSampler(mesh);
  if (weight) {
    const attr = mesh.geometry.getAttribute(weight);
    if (!attr) throw new Error('surfacePlacements: missing weight attribute ' + weight);
    for (let i = 0; i < attr.count; i++) if (!(attr.getX(i) >= 0)) throw new Error('surfacePlacements: negative or invalid weight');
    sampler.setWeightAttribute(weight);
  }
  let state = seed >>> 0;
  sampler.setRandomGenerator(() => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  }).build();
  const area = sampler.distribution.at(-1);
  if (!Number.isFinite(area) || area <= 0) throw new Error('surfacePlacements: empty sampling area');
  const placements = [], cells = new Map();
  const cellKey = (x, y, z) => x + ',' + y + ',' + z;
  function crowded(position) {
    const [x, y, z] = position.toArray().map(t => Math.floor(t / spacing));
    if (![x, y, z].every(v => Math.abs(v) < Number.MAX_SAFE_INTEGER - 1)) throw new Error('surfacePlacements: spacing too small for mesh coordinates');
    for (let i = x-1; i <= x+1; i++) for (let j = y-1; j <= y+1; j++) for (let k = z-1; k <= z+1; k++) {
      const points = cells.get(cellKey(i, j, k));
      if (points?.some(p => p.distanceToSquared(position) < spacing * spacing)) return true;
    }
    const key = cellKey(x, y, z);
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(position);
    return false;
  }
  for (let attempt = 0; attempt < maxAttempts && placements.length < count; attempt++) {
    const p = new THREE.Vector3(), n = new THREE.Vector3(), uv = new THREE.Vector2();
    sampler.sample(p, n, undefined, uv);
    if (!n.lengthSq() || (filter && !filter(p, n, uv)) || (spacing && crowded(p))) continue;
    const axis = typeof direction === 'function' ? direction(p, n, uv) : direction;
    if (!axis?.isVector3 || !Number.isFinite(axis.lengthSq())) throw new Error('surfacePlacements: direction must provide a finite Vector3');
    const x = new THREE.Vector3().crossVectors(n, axis);
    if (x.lengthSq() < 1e-12) x.crossVectors(n, Math.abs(n.x) < 0.9 ? new THREE.Vector3(1,0,0) : new THREE.Vector3(0,1,0));
    x.normalize();
    const z = new THREE.Vector3().crossVectors(x, n);
    placements.push(new THREE.Matrix4().makeBasis(x, n, z).setPosition(p));
  }
  if (placements.length < count) throw new Error('surfacePlacements: placed ' + placements.length + ' of ' + count + ', check spacing, mask or maxAttempts');
  return placements;
}

// Check just the named interfaces. Evaluate on an isolated rig so posing it
// cannot leave the source model or a live mixer in a different state.
export function checkPoseFit(root, pairs, options = {}) {
  const {clip, samples = 9, tolerance = 1e-5, volumeTolerance = 1e-10} = options;
  if (!Array.isArray(pairs) || !pairs.length || !Number.isInteger(samples) || samples < 2 ||
      ![tolerance, volumeTolerance].every(v => Number.isFinite(v) && v >= 0)) throw new Error('checkPoseFit: invalid pairs, samples or tolerance');
  const copy = cloneRig(root), refs = new Map(), byName = new Map();
  function mapObjects(src, dst) {
    refs.set(src, dst);
    // Clips may target a UUID instead of a name. The temporary copy has its
    // own scene and mixer, and must not share animated materials either.
    dst.uuid = src.uuid;
    if (clip && src.material) dst.material = Array.isArray(src.material) ? src.material.map(m => m.clone()) : src.material.clone();
    if (src.name) byName.set(src.name, byName.has(src.name) ? null : dst);
    src.children.forEach((child, i) => mapObjects(child, dst.children[i]));
  }
  mapObjects(root, copy);
  const resolve = key => {
    const mesh = typeof key === 'string' ? byName.get(key) : refs.get(key);
    if (!mesh?.isMesh || mesh.isInstancedMesh) throw new Error('checkPoseFit: expected a mesh or unique mesh name inside root');
    return mesh;
  };
  const tests = pairs.map(([a, b, clearance]) => {
    const left = resolve(a), right = resolve(b);
    if (left === right || (clearance !== undefined && !(Number.isFinite(clearance) && clearance >= 0))) throw new Error('checkPoseFit: invalid pair or clearance');
    return [left, right, clearance];
  });
  const parent = new THREE.Group();
  if (root.parent) {
    root.parent.updateWorldMatrix(true, false);
    parent.matrixAutoUpdate = false;
    parent.matrix.copy(root.parent.matrixWorld);
  }
  parent.add(copy);
  const mixer = new THREE.AnimationMixer(copy);
  if (clip) {
    if (!Number.isFinite(clip.duration) || clip.duration < 0) throw new Error('checkPoseFit: invalid clip duration');
    for (const track of clip.tracks) {
      const {nodeName} = THREE.PropertyBinding.parseTrackName(track.name);
      if (!THREE.PropertyBinding.findNode(copy, nodeName)) throw new Error('checkPoseFit: unresolved clip track ' + track.name);
    }
    const action = mixer.clipAction(clip);
    action.setLoop(THREE.LoopOnce, 1).play();
    action.clampWhenFinished = true;
  }
  const issues = [], frames = clip ? samples : 1;
  for (let i = 0; i < frames; i++) {
    const time = clip ? clip.duration * i / (frames - 1) : 0;
    if (clip) mixer.setTime(time);
    parent.updateMatrixWorld(true);
    const solids = new Map();
    function solid(mesh) {
      if (solids.has(mesh)) return solids.get(mesh);
      const g = mesh.geometry, p = new THREE.Vector3();
      const posed = new THREE.BufferGeometry(), pos = new THREE.Float32BufferAttribute(new Float32Array(3 * g.attributes.position.count), 3);
      for (let k = 0; k < pos.count; k++) {
        mesh.getVertexPosition(k, p);
        pos.setXYZ(k, p.x, p.y, p.z);
      }
      posed.setAttribute('position', pos);
      posed.setIndex(g.index);
      const {man} = toManifold({geometry: posed}, mesh.matrixWorld, ['position'], [3], mesh.name || 'pose', false);
      solids.set(mesh, man);
      if (!(man.volume() > 0)) throw new Error('checkPoseFit: expected outward, closed solids at time ' + time);
      return man;
    }
    try {
      for (const [a, b, clearance] of tests) {
        const l = solid(a), r = solid(b), overlap = l.intersect(r);
        let volume;
        try {
          if (overlap.status() !== 'NoError') throw new Error('checkPoseFit: invalid intersection at time ' + time);
          volume = overlap.volume();
        } finally { overlap.delete(); }
        const pair = [a.name, b.name];
        if (volume > volumeTolerance) issues.push({pair, time, kind: 'overlap', volume});
        else {
          const gap = l.minGap(r, Math.max(tolerance * 2, clearance ?? 0, 1e-8));
          if (clearance === undefined && gap > tolerance) issues.push({pair, time, kind: 'gap', gapAtLeast: gap});
          if (clearance !== undefined && gap + tolerance < clearance) issues.push({pair, time, kind: 'clearance', gap});
        }
      }
    } finally { for (const man of solids.values()) man.delete(); }
  }
  return issues;
}

export function bevelMesh(mesh, radius, options = {}) {
  if (!mesh?.geometry?.attributes?.position) throw new Error('bevelMesh: mesh must have geometry with a position attribute');
  if (!Number.isFinite(radius) || radius <= 0) throw new Error(`bevelMesh: radius must be a positive finite number (got ${radius})`);
  const {
    style = 'chamfer',
    edges = 'convex',
    segments = style === 'fillet' ? 8 : 4,
    creaseAngle = 0,
    simplifyTolerance = 1e-4,
    uv = true,
  } = options;
  if (style !== 'chamfer' && style !== 'fillet') throw new Error(`bevelMesh: style must be 'chamfer' or 'fillet' (got '${style}')`);
  if (edges !== 'convex' && edges !== 'concave' && edges !== 'both') throw new Error(`bevelMesh: edges must be 'convex', 'concave', or 'both' (got '${edges}')`);
  if (!Number.isInteger(segments) || segments < 4) {
    throw new Error(`bevelMesh: segments is the bevel-kernel sphere resolution and must be an integer >= 4 (4 = chamfer, 8+ = fillet; got ${segments})`);
  }
  validateCreaseAngle(creaseAngle, 'bevelMesh');
  if (!Number.isFinite(simplifyTolerance) || simplifyTolerance < 0) throw new Error(`bevelMesh: simplifyTolerance must be a non-negative finite number (got ${simplifyTolerance})`);

  updateAncestors(mesh);
  const ax = Math.abs(mesh.scale.x), ay = Math.abs(mesh.scale.y), az = Math.abs(mesh.scale.z);
  const maxS = Math.max(ax, ay, az);
  if (maxS < 1e-12) throw new Error('bevelMesh: mesh has zero scale');
  const uniformScale = Math.abs(ax - ay) <= 1e-5 * maxS && Math.abs(ay - az) <= 1e-5 * maxS;
  const toFrame = uniformScale ? new THREE.Matrix4() : new THREE.Matrix4().makeScale(mesh.scale.x, mesh.scale.y, mesh.scale.z);
  const localRadius = uniformScale ? radius / maxS : radius;

  const live = new Set();
  try {
    const base = toManifold(mesh, toFrame, ['position'], [3], mesh.name || 'bevelMesh', false);
    live.add(base.man);
    const bb = base.man.boundingBox();
    const S = Math.max(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2], 1e-9);
    const effTol = simplifyTolerance > 0 ? Math.min(simplifyTolerance * S, 0.05 * localRadius) : 0;
    const kernel = Manifold.sphere(localRadius, segments);
    live.add(kernel);

    const safeSimplify = man => {
      if (!(effTol > 0)) return man;
      let s = null;
      try {
        s = man.simplify(effTol);
        if (s.status() === 'NoError' && s.numTri() > 0 && s.volume() > 0) {
          live.delete(man); man.delete();
          live.add(s);
          return s;
        }
      } catch { /* keep unsimplified manifold */ }
      if (s) s.delete();
      return man;
    };
    const advance = (prev, next, phase) => {
      live.add(next);
      live.delete(prev); prev.delete();
      if (next.status() !== 'NoError') throw new Error(`bevelMesh: ${phase} produced ${next.status()}`);
      if (next.numTri() === 0 || next.volume() <= 0) {
        throw new Error(`bevelMesh: radius ${radius} collapsed '${mesh.name || 'mesh'}' during ${phase}; radius must be smaller than half the thinnest wall thickness`);
      }
      return safeSimplify(next);
    };

    let cur = safeSimplify(base.man);
    if (edges === 'convex' || edges === 'both') {
      cur = advance(cur, cur.minkowskiDifference(kernel), 'convex erosion');
      cur = advance(cur, cur.minkowskiSum(kernel), 'convex dilation');
    }
    if (edges === 'concave' || edges === 'both') {
      cur = advance(cur, cur.minkowskiSum(kernel), 'concave dilation');
      cur = advance(cur, cur.minkowskiDifference(kernel), 'concave erosion');
    }

    const gm = cur.getMesh();
    if (!gm.triVerts.length) throw new Error(`bevelMesh: result mesh '${mesh.name || 'mesh'}' is empty`);
    let geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(gm.vertProperties), 3));
    const idx = Array.from(gm.triVerts);
    if (signedVolumeOf(geo.attributes.position, idx) < 0) flipTriangleWinding(idx);
    const vc = gm.vertProperties.length / 3;
    geo.setIndex(vc > 65535 ? new THREE.Uint32BufferAttribute(idx, 1) : new THREE.Uint16BufferAttribute(idx, 1));
    flipSliversInGeometry(geo);
    geo = applyCreasedNormals(geo, creaseAngle);
    if (uv !== false) projectBoxUV(geo, typeof uv === 'object' && uv !== null ? uv : {});

    const outMat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const out = makeBrush(mesh, geo, outMat);
    out.name = mesh.name;
    out.position.copy(mesh.position);
    out.quaternion.copy(mesh.quaternion);
    if (uniformScale) out.scale.copy(mesh.scale);
    else out.scale.set(1, 1, 1);
    out.updateMatrix();
    return out;
  } finally {
    for (const m of live) m.delete();
  }
}

// ---- surface maps ----
const hash2 = (x, y, seed) => {
  let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(seed + 1, 1274126177);
  h = Math.imul(h ^ (h >>> 13), 1103515245);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

// Smooth value noise in 0..1 that wraps where u and v wrap, so a tile made with it has no seam. period: cells across the tile, or [x, y].
export function tileNoise(u, v, period = 8, options = {}) {
  const {seed = 0, octaves = 1} = options, [px, py] = Array.isArray(period) ? period : [period, period];
  if (!Number.isSafeInteger(octaves) || octaves < 1) throw new Error('tileNoise: octaves must be a positive integer.');
  const {lerp} = THREE.MathUtils;
  let sum = 0, total = 0;
  for (let o = 0; o < octaves; o++) {
    const nx = Math.max(1, Math.round(px)) * 2 ** o, ny = Math.max(1, Math.round(py)) * 2 ** o, x = u * nx, y = v * ny, i = Math.floor(x), j = Math.floor(y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('tileNoise: coordinates and scaled periods must be finite.');
    const fx = (x - i) * (x - i) * (3 - 2 * (x - i)), fy = (y - j) * (y - j) * (3 - 2 * (y - j));
    const at = (a, b) => hash2(((a % nx) + nx) % nx, ((b % ny) + ny) % ny, seed + o * 101);
    sum += lerp(lerp(at(i, j), at(i + 1, j), fx), lerp(at(i, j + 1), at(i + 1, j + 1), fx), fy) / 2 ** o;
    total += 1 / 2 ** o;
  }
  return sum / total;
}

// Colors follow THREE.Color conventions. The returned color is always ready for
// a linear vertex attribute or a surfaceMaps sample, even with sRGB interpolation.
export function colorRamp(stops, {space = THREE.LinearSRGBColorSpace} = {}) {
  if (!Array.isArray(stops) || stops.length < 2) throw new Error('colorRamp: expected at least two [position, color] stops');
  const srgb = space === THREE.SRGBColorSpace;
  if (!srgb && space !== THREE.LinearSRGBColorSpace) throw new Error('colorRamp: expected LinearSRGBColorSpace or SRGBColorSpace');
  const points = stops.map((stop, i) => {
    if (!Array.isArray(stop) || !Number.isFinite(stop[0]) || (i && stop[0] <= stops[i-1][0])) {
      throw new Error('colorRamp: positions must be finite and strictly increasing');
    }
    const value = stop[1];
    if (!(value?.isColor || typeof value === 'string' || Number.isFinite(value))) throw new Error('colorRamp: missing or invalid color');
    const color = new THREE.Color(value);
    return [stop[0], srgb ? color.convertLinearToSRGB() : color];
  });
  return (t, target = new THREE.Color()) => {
    if (!Number.isFinite(t)) throw new Error('colorRamp: expected a finite position');
    let i = 1;
    while (i < points.length - 1 && t > points[i][0]) i++;
    const [a, left] = points[i-1], [b, right] = points[i];
    target.lerpColors(left, right, THREE.MathUtils.clamp((t - a) / (b - a), 0, 1));
    return srgb ? target.convertSRGBToLinear() : target;
  };
}

const SURFACE_FIELDS = ['color', 'alpha', 'emissive', 'roughness', 'metalness', 'height'];

// MeshStandardMaterial parameters made from one function of (u, v): spread them into the material.
// color and emissive accept tones (0..1) or THREE.Color inputs. Alpha is linear coverage.
// tile is the size of one repeat in model units: give projectBoxUV(geometry, {scale: tile}) the same number.
// The normal map follows glTF's convention, which is what the GLB's readers expect.
export function surfaceMaps(sample, options = {}) {
  const {size = 512, tile = 1, name = 'surface', wrapS = THREE.RepeatWrapping, wrapT = THREE.RepeatWrapping} = options;
  const [w, h] = Array.isArray(size) ? size : [size, size], [tx, ty] = Array.isArray(tile) ? tile : [tile, tile];
  if (![w, h].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('surfaceMaps: size must contain positive integer dimensions.');
  const first = sample(0.5 / w, 0.5 / h) || {}, stray = Object.keys(first).filter(k => !SURFACE_FIELDS.includes(k));
  if (first.height !== undefined && ![tx, ty].every(n => Number.isFinite(n) && n > 0)) throw new Error('surfaceMaps: tile dimensions must be finite and positive.');
  if (stray.length || !Object.keys(first).length) throw new Error(`surfaceMaps: the sample returns ${stray.length ? `'${stray.join("', '")}'` : 'nothing'}; its fields are ${SURFACE_FIELDS.join(', ')}`);
  const has = k => first[k] !== undefined, absent = SURFACE_FIELDS.filter(k => !has(k)), tint = new THREE.Color();
  const color = (has('color') || has('alpha')) && new Uint8Array(w * h * 4);
  const emissive = has('emissive') && new Uint8Array(w * h * 4);
  const orm = (has('roughness') || has('metalness')) && new Uint8Array(w * h * 4), height = has('height') && new Float32Array(w * h);
  let transparent = false;
  const finite = (value, field, x, y) => {
    if (!Number.isFinite(value)) throw new Error(`surfaceMaps: ${field} is ${value} at u=${(x + 0.5) / w}, v=${(y + 0.5) / h}`);
    return value;
  };
  const byte = (value, field, x, y) => Math.round(Math.min(1, Math.max(0, finite(value, field, x, y))) * 255);
  const writeColor = (data, i, c, field, x, y, alpha = 255) => {
    // A tone is 0..1. An integer above 1 can only be a hex color.
    if (c?.isColor || typeof c === 'string' || (Number.isInteger(c) && c > 1)) {
      const hex = tint.set(c).getHex(THREE.SRGBColorSpace);
      data.set([hex >> 16, (hex >> 8) & 255, hex & 255, alpha], i * 4);
    } else {
      const g = byte(c, field, x, y);
      data.set([g, g, g, alpha], i * 4);
    }
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, s = i === 0 ? first : sample((x + 0.5) / w, (y + 0.5) / h);
    for (const k of absent) if (s[k] !== undefined) throw new Error(`surfaceMaps: '${k}' is returned for some texels only; return it for every texel`);
    if (color) {
      const alpha = has('alpha') ? byte(s.alpha, 'alpha', x, y) : 255;
      if (alpha < 255) transparent = true;
      writeColor(color, i, has('color') ? s.color : 1, 'color', x, y, alpha);
    }
    if (emissive) writeColor(emissive, i, s.emissive, 'emissive', x, y);
    // a channel the sample does not give stays 1, so the material's own roughness or metalness still applies
    if (orm) orm.set([255, has('roughness') ? byte(s.roughness, 'roughness', x, y) : 255, has('metalness') ? byte(s.metalness, 'metalness', x, y) : 255, 255], i * 4);
    if (height) height[i] = finite(s.height, 'height', x, y);
  }
  const texture = (data, suffix, colorSpace) => {
    const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
    Object.assign(t, {name: `${name}_${suffix}`, colorSpace, wrapS, wrapT, magFilter: THREE.LinearFilter, minFilter: THREE.LinearMipmapLinearFilter, generateMipmaps: true, anisotropy: 8, needsUpdate: true});
    return t;
  };
  const out = {};
  if (color) out.map = texture(color, 'color', THREE.SRGBColorSpace);
  if (transparent) out.transparent = true;
  if (emissive) {
    out.emissiveMap = texture(emissive, 'emissive', THREE.SRGBColorSpace);
    out.emissive = 0xffffff;
  }
  if (orm) {
    out.roughnessMap = out.metalnessMap = texture(orm, 'orm', THREE.NoColorSpace);
    if (has('roughness')) out.roughness = 1;
    if (has('metalness')) out.metalness = 1;
  }
  if (height) {
    const normal = new Uint8Array(w * h * 4);
    // Mirroring repeats the edge texel for the one-pixel stencil, just like clamping.
    const edge = (i, n, wrap) => wrap === THREE.RepeatWrapping ? (i + n) % n : THREE.MathUtils.clamp(i, 0, n - 1);
    const at = (x, y) => height[edge(y, h, wrapT) * w + edge(x, w, wrapS)];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const sx = (at(x + 1, y) - at(x - 1, y)) / ((2 * tx) / w), sy = (at(x, y + 1) - at(x, y - 1)) / ((2 * ty) / h), k = 127.5 / Math.hypot(sx, sy, 1);
      normal.set([Math.round(127.5 - sx * k), Math.round(127.5 + sy * k), Math.round(127.5 + k), 255], (y * w + x) * 4);
    }
    out.normalMap = texture(normal, 'normal', THREE.NoColorSpace);
  }
  return out;
}

// ---- delivery join ----
// One material group of a mesh as its own indexed geometry in `matrix`'s frame (a mirrored matrix keeps the faces outward).
function piece(geometry, start, count, matrix) {
  const index = geometry.index, total = index ? index.count : geometry.attributes.position.count;
  const map = new Map(), order = [], out = [];
  for (let i = start; i < Math.min(start + count, total); i++) {
    const v = index ? index.getX(i) : i;
    if (!map.has(v)) { map.set(v, order.length); order.push(v); }
    out.push(map.get(v));
  }
  const g = new THREE.BufferGeometry();
  for (const [key, a] of Object.entries(geometry.attributes)) g.setAttribute(key, remapAttribute(a, order));
  if (matrix.determinant() < 0) {
    for (let i = 0; i + 2 < out.length; i += 3) [out[i + 1], out[i + 2]] = [out[i + 2], out[i + 1]];
    const tangent = g.attributes.tangent;
    if (tangent?.itemSize === 4) for (let i = 0; i < tangent.count; i++) tangent.setW(i, -tangent.getW(i));
  }
  g.setIndex(out);
  return g.applyMatrix4(matrix);
}

// Join a model's static meshes into one mesh per material, for delivery. Changes the object you pass and returns it.
// A node stays its own node (and joins only what is inside it) when `keep` names it (name, glob or RegExp), its name starts UBX_,
// it carries userData, it is invisible, or an animation clip drives it. Empties, lights, skinned and instanced meshes are left as they are.
export function mergeByMaterial(root, options = {}) {
  const patterns = [/^UBX_/, ...[options.keep ?? []].flat().map(k => (k instanceof RegExp ? k : new RegExp(`^${k.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`)))];
  const driven = new Set();
  root.traverse(o => o.animations.forEach(clip => clip.tracks.forEach(t => driven.add(THREE.PropertyBinding.parseTrackName(t.name).nodeName))));
  const mergeable = o => o.isMesh && !o.isSkinnedMesh && !o.isInstancedMesh && !o.isBatchedMesh && !Object.keys(o.geometry.morphAttributes).length;
  const walkable = o => o.type === 'Group' || o.type === 'Object3D' || mergeable(o);
  // An animation writes local transforms. Reparenting its target would change every keyframe.
  const kept = new Set([root]);
  root.traverse(o => {
    if (walkable(o) && (o.isMesh || o.children.length) && !o.animations.length &&
        !driven.has(o.name) && !driven.has(o.uuid) && !Object.keys(o.userData).length && o.visible &&
        !patterns.some(p => (p.global || p.sticky ? new RegExp(p) : p).test(o.name))) return;
    for (let node = o; node && !kept.has(node); node = node.parent) kept.add(node);
  });
  updateAncestors(root);
  const join = owner => {
    const inverse = owner.matrixWorld.clone().invert(), buckets = new Map();
    const take = node => {
      for (const child of [...node.children]) {
        if (kept.has(child)) {
          if (walkable(child)) join(child);
          continue;
        }
        take(child);
        if (mergeable(child)) {
          const materials = [child.material].flat(), matrix = inverse.clone().multiply(child.matrixWorld);
          const {drawRange, index, attributes} = child.geometry;
          const groups = Array.isArray(child.material) ? child.geometry.groups : [{start: 0, count: Infinity}];
          const flags = {castShadow: child.castShadow, receiveShadow: child.receiveShadow, renderOrder: child.renderOrder, frustumCulled: child.frustumCulled};
          for (const group of groups) {
            const material = materials[group.materialIndex ?? 0];
            if (!material) continue;
            const start = Math.max(drawRange.start, group.start, 0);
            const end = Math.min(drawRange.start + drawRange.count, group.start + group.count, index?.count ?? attributes.position.count);
            const count = 3 * Math.floor((end - start) / 3);
            if (count <= 0) continue;
            const g = piece(child.geometry, start, count, matrix);
            const key = [material.uuid, child.layers.mask, ...Object.values(flags), ...Object.entries(g.attributes).map(([k, a]) => `${k}:${a.itemSize}:${a.array.constructor.name}:${a.normalized}`).sort()].join('|');
            if (!buckets.has(key)) buckets.set(key, {material, flags, mask: child.layers.mask, parts: [], from: new Set()});
            buckets.get(key).parts.push(g);
            buckets.get(key).from.add(child.name);
          }
        }
        child.removeFromParent();
      }
    };
    take(owner);
    for (const {material, flags, mask, parts, from} of buckets.values()) {
      // a mesh joined from one source keeps its name; names stay unique
      const base = from.size === 1 && [...from][0] ? [...from][0] : `${owner.name || 'merged'}_${material.name || 'part'}`;
      let name = base, k = 2;
      while (root.getObjectByName(name)) name = `${base}_${k++}`;
      const mesh = new THREE.Mesh(parts.length === 1 ? parts[0] : mergeGeometries(parts), material);
      mesh.name = name;
      Object.assign(mesh, flags);
      mesh.layers.mask = mask;
      owner.add(mesh);
    }
  };
  join(root);
  return root;
}
