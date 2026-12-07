# three-kit

Extra modelling tools for [three.js](https://threejs.org): watertight booleans, bevels and fillets, closed sweeps and lofts, shell thickening, box UVs and symmetry helpers.

three-kit adds new names only. It patches nothing in three.js and re-exports nothing from it, so `THREE.Mesh` is still `THREE.Mesh` and your existing code keeps working.

```js
import * as THREE from 'three';
import {ManifoldEvaluator, bevelMesh} from 'three-kit/extras';

const evaluator = new ManifoldEvaluator();
const plate = new THREE.Mesh(new THREE.BoxGeometry(1, 0.1, 1), material);
const hole = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 1, 32), material);

const cut = evaluator.subtract(plate, hole);           // a closed, watertight Mesh
scene.add(bevelMesh(cut, 0.01, {style: 'chamfer'}));   // soften its convex edges
```

Examples below use a `scene` and a `material` (any `THREE.Material`) that you already have.

## Install

```sh
npm i three github:mechbanana/three-kit
```

three-kit is not on the npm registry yet. It needs `three` `~0.187.0` as a peer dependency and brings [`manifold-3d`](https://github.com/elalish/manifold) 3.5.5 with it.

Import from the one subpath, `three-kit/extras`. It is an ES module only. Importing it loads the manifold-3d wasm with a top-level `await`, so your bundler or runtime must support es2022 and ESM top-level await (Node 20 or newer; every current browser).

## What is in it

| Name | Use it to |
|---|---|
| [`ManifoldEvaluator`](#manifoldevaluator) | union, subtract and intersect meshes into a watertight result |
| [`bevelMesh`](#bevelmesh) | chamfer or fillet the edges of a solid, after its booleans |
| [`SolidSweepGeometry`](#solidsweepgeometry) | sweep a profile along a curve, or loft stations, into a closed solid |
| [`solidifyGeometry`](#solidifygeometry) | turn an open sheet (cloth, cape, visor) into a closed shell |
| [`projectBoxUV`](#projectboxuv) | give a solid clean box-projected UVs |
| [`symmetrizeMesh`](#symmetrizemesh) | mirror one half of a mesh into a closed symmetric solid |
| [`mirrorSubtree`](#mirrorsubtree) | mirror a whole hierarchy and swap its `_L` and `_R` names |

Booleans and bevels work on closed solids and return closed solids. All results are in world space.

## ManifoldEvaluator

Boolean operations on [manifold-3d](https://github.com/elalish/manifold). Each call returns a new indexed `THREE.Mesh` whose geometry is closed and manifold, which the `Evaluator` in [three-bvh-csg](https://github.com/gkjohnson/three-bvh-csg) does not promise. Each input's world matrix is applied first; the result sits at the origin with its vertices in world space. Materials are kept as geometry groups.

```js
import {ManifoldEvaluator} from 'three-kit/extras';

const evaluator = new ManifoldEvaluator();

const joined = evaluator.union(bodyMesh, wingMesh, tailMesh);             // one or more meshes
const drilled = evaluator.subtract(blockMesh, holeMesh, slotMesh);        // base, then any number of cutters
const overlap = evaluator.intersect(meshA, meshB);                        // the shared volume
scene.add(drilled);
```

`fitAgainst(part, targets)` trims a part where it overlaps its neighbours, which is the usual way to seat a collar or panel against curved geometry. `targets` can be a mesh, a group (every mesh inside it is used) or an array of either. The part keeps its own material.

```js
const fitted = evaluator.fitAgainst(collarMesh, torsoGroup);
```

If you already use three-bvh-csg, `ManifoldEvaluator` takes the same call shape as its `Evaluator`: `evaluate(a, b, operation, target)` and `evaluateHierarchy(root, target)`, with that package's `Brush`, `Operation` and `ADDITION`, `SUBTRACTION`, `REVERSE_SUBTRACTION`, `INTERSECTION`, `DIFFERENCE` constants. Swap the class and keep the rest.

```js
import {Brush, SUBTRACTION} from 'three-bvh-csg';

const a = new Brush(new THREE.BoxGeometry(1, 1, 1), material);
const b = new Brush(new THREE.SphereGeometry(0.6, 16, 12), material);
a.updateMatrixWorld();
b.updateMatrixWorld();
const result = evaluator.evaluate(a, b, SUBTRACTION);   // a Brush, closed
```

Properties you can set on the evaluator: `attributes` (default `['position', 'uv', 'normal']`), `useGroups`, `consolidateGroups`, `removeUnusedMaterials` (all `true`), and `simplifyTolerance` (`5e-5`).

## bevelMesh

`bevelMesh(mesh, radius, options)` softens the edges of a closed solid and returns a new, still watertight `Mesh`. Run it after your booleans, on their result.

| Option | Default | Meaning |
|---|---|---|
| `style` | `'chamfer'` | `'chamfer'` or `'fillet'` |
| `edges` | `'convex'` | which edges to soften: `'convex'`, `'concave'` or `'both'` |
| `segments` | `4` (`8` for a fillet) | resolution of the rounding, an integer of at least 4 |
| `creaseAngle` | `0` | smooth-shade edges flatter than this, in radians; `0` is flat |
| `simplifyTolerance` | `1e-4` | how far the cleanup pass may move vertices |
| `uv` | `true` | generate box UVs; `false` keeps the mesh's own UVs |

```js
import {ManifoldEvaluator, bevelMesh} from 'three-kit/extras';

const evaluator = new ManifoldEvaluator();
const block = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
const hole = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 2, 32), material);

const part = bevelMesh(evaluator.subtract(block, hole), 0.02, {style: 'fillet', edges: 'both'});
scene.add(part);
```

## SolidSweepGeometry

A `THREE.BufferGeometry` for closed, watertight sweeps and lofts, with UVs that run around and along the shape. three.js has the open `TubeGeometry` and the constant-section `ExtrudeGeometry`; this fills the gap between them.

`SolidSweepGeometry.alongCurve(curve, options)` sweeps a profile along any `THREE.Curve`, keeping the profile from twisting (rotation-minimising frames).

| Option | Default | Meaning |
|---|---|---|
| `steps` | `16` | samples along the curve |
| `radialSegments` | `12` | points around the default round profile |
| `radius` | `0.05` | radius of the default round profile |
| `profile` | round | a custom cross-section: an array of `[x, y]` or `{x, y}` points |
| `twist` | `0` | total rotation over the whole curve, in radians (or a function `t => radians`, with `t` from 0 to 1) |
| `up` | automatic | a `Vector3` (or `[x, y, z]`) that sets the starting orientation of the profile |
| `capStart`, `capEnd` | `true` | close the ends |
| `closeLoop` | `false` | join the end back to the start (a ring or torus-like shape) |
| `symmetricAxis` | `null` | `'x'`, `'y'` or `'z'`: triangulate mirror-symmetrically across that plane, so the two halves match edge for edge |
| `creaseAngle` | `0` | smooth-shade edges flatter than this, in radians from `0` to `π`; `0` is flat |
| `swapUv` | `false` | swap the U and V directions |

```js
import {SolidSweepGeometry} from 'three-kit/extras';

const curve = new THREE.CatmullRomCurve3([
  new THREE.Vector3(0, 0, 0), new THREE.Vector3(0.5, 0.5, 0), new THREE.Vector3(1, 0, 0.3),
]);

const hose = new THREE.Mesh(SolidSweepGeometry.alongCurve(curve, {radius: 0.03}), material);
const bar = new THREE.Mesh(SolidSweepGeometry.alongCurve(curve, {profile: [[-0.04, -0.02], [0.04, -0.02], [0.04, 0.02], [-0.04, 0.02]]}), material);
scene.add(hose, bar);
```

`SolidSweepGeometry.fromStations(stations, options)` lofts a body from cross-sections stacked along `y`, such as a fuselage, hull or bottle. Give at least two stations. Each is `{y, rx, rz}` (half-widths on x and z), or `rzF` and `rzB` for different front and back depth, with optional `n` (the superellipse exponent: higher is boxier), `cx`, `cz` (centre offsets) and `rot`. Options are `radialSegments` (`16`), `capStart`, `capEnd`, `symmetricAxis` (`'auto'`, which means `'x'` unless a station has a `cx` offset) and `creaseAngle`.

```js
const bottle = new THREE.Mesh(SolidSweepGeometry.fromStations([
  {y: 0.0, rx: 0.20, rz: 0.15},
  {y: 0.5, rx: 0.22, rz: 0.17, n: 3},
  {y: 0.9, rx: 0.05, rz: 0.05},
], {creaseAngle: Math.PI / 5}), material);
scene.add(bottle);
```

If you already have rings of points, `new SolidSweepGeometry(sections, options)` builds the solid from them directly: `sections` is an array of at least two sections, each with the same number (at least 3) of `Vector3` or `[x, y, z]` points.

## solidifyGeometry

`solidifyGeometry(geometry, thickness, options)` thickens an open surface into a closed shell and stitches the rims. It returns a new `BufferGeometry`.

| Argument | Default | Meaning |
|---|---|---|
| `thickness` | `0.01` | shell thickness in geometry units; a negative value flips the side |
| `options.offset` | `0` | `-1` to `1`: `0` centres the shell on the sheet, `1` puts all of it on the normal side, `-1` on the other |
| `options.creaseAngle` | `0` | smooth-shade edges flatter than this, in radians; `0` is flat |

```js
import {solidifyGeometry} from 'three-kit/extras';

const cape = new THREE.Mesh(solidifyGeometry(new THREE.PlaneGeometry(1, 1.5, 8, 12), 0.02), material);
scene.add(cape);
```

## projectBoxUV

`projectBoxUV(geometry, options)` assigns box (triplanar) UVs to a geometry in place and returns it. Groups are kept and the geometry stays watertight.

| Option | Default | Meaning |
|---|---|---|
| `normalized` | `true` | stretch each projection to `0..1` over the bounding box |
| `scale` | `null` | if above zero, UVs are world units divided by `scale` (so `scale: 0.5` tiles a texture every 0.5 units); this overrides `normalized` |
| `overwrite` | `true` | `false` leaves existing finite UVs untouched |

```js
import {projectBoxUV} from 'three-kit/extras';

const geometry = projectBoxUV(new THREE.CylinderGeometry(0.5, 0.5, 1, 24), {scale: 1});
```

## symmetrizeMesh

`symmetrizeMesh(mesh, options)` clips a mesh at an origin plane, mirrors the kept half across it and welds the two into one closed solid. Model one half, get the whole.

| Option | Default | Meaning |
|---|---|---|
| `axis` | `'x'` | the mirror plane is `x = 0`, `y = 0` or `z = 0` |
| `keepPositive` | `true` | keep the positive side; `false` keeps the negative side |

```js
import {symmetrizeMesh} from 'three-kit/extras';

const half = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1).translate(0.5, 0, 0), material);
scene.add(symmetrizeMesh(half));   // a box spanning -1 to 1 on x
```

## mirrorSubtree

`mirrorSubtree(object, options)` returns a mirrored clone of a whole hierarchy, with the rotation handedness handled and left and right names swapped (`arm_L` becomes `arm_R`, `hand_L2` becomes `hand_R2`).

| Option | Default | Meaning |
|---|---|---|
| `axis` | `'x'` | mirror across `x = 0`, `y = 0` or `z = 0` |
| `pairs` | `['_L', '_R']` | the two name suffixes to swap; `null` leaves names alone |

```js
import {mirrorSubtree} from 'three-kit/extras';

const armL = new THREE.Group();
armL.name = 'arm_L';
armL.position.x = 0.4;
armL.add(new THREE.Mesh(new THREE.CapsuleGeometry(0.05, 0.4), material));

const armR = mirrorSubtree(armL);   // named 'arm_R', at x = -0.4
scene.add(armL, armR);
```

## Compatibility

- three.js `~0.187.0`. Minor releases of three.js can break the API, so the peer range is tight.
- Tested in Node 24 and in a Vite production build running in Chromium. Vite finds and ships the manifold wasm without configuration. Other bundlers are untested.
- Works with objects from [three-bvh-csg](https://github.com/gkjohnson/three-bvh-csg) 0.0.19, which is optional and not a dependency.

## Source

`extras.mjs` is exported unchanged (sha256 `e58ba5089cc0e6f2bab410439814c99cfaef9184daca5508183f13e683767340`) from the project it was written in; fixes happen there and are re-exported here.

## License

MIT. Use, adapt and redistribute freely; keep the copyright notice in copies.
