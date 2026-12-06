# three-kit

Watertight booleans, post-boolean 3D bevel/fillet, closed curve sweeps, shell solidify, box UV projection, and symmetry helpers, as one ES module on top of plain three.js. Nothing in three.js is changed or re-exported; every name here is new.

```sh
npm i three three-kit        # three-kit needs three ~0.187.0 and brings manifold-3d 3.5.5
```

```js
import * as THREE from 'three';
import {ManifoldEvaluator, SolidSweepGeometry, solidifyGeometry, projectBoxUV, symmetrizeMesh, mirrorSubtree, bevelMesh} from 'three-kit/extras';
const ev = new ManifoldEvaluator();
const cut = bevelMesh(ev.subtract(plateMesh, holeMesh), 0.01, {style: 'chamfer', edges: 'both', segments: 4}); // segments >= 4 sphere resolution; uv: false keeps custom UVs
const fitted = ev.fitAgainst(collarMesh, torsoGroup);                  // trim overlap against curved neighbor group
const hose = SolidSweepGeometry.alongCurve(curve, {radius: 0.03});     // static method: twist-free parallel-transport capped tube
const loft = SolidSweepGeometry.fromStations([{y: 0, rx: 0.2, rz: 0.15}, {y: 0.5, rx: 0.12, rz: 0.1}], {creaseAngle: Math.PI / 5}); // creaseAngle in radians
const plate = projectBoxUV(solidifyGeometry(new THREE.PlaneGeometry(0.4, 0.3, 4, 4), 0.015));
const symHull = symmetrizeMesh(halfHull); const armR = mirrorSubtree(armL);
```

Importing `three-kit/extras` loads the manifold-3d wasm with a top-level `await`: ES modules only, es2022 or newer.

## What each name is for

- **ManifoldEvaluator**: the REAL three-bvh-csg Evaluator splits triangles itself and does not promise a watertight (closed, manifold) result, which the kit's closed check and the GLB need; manifold-3d does. Same call shape as Evaluator (evaluate, evaluateHierarchy) plus fluent plain-Mesh helpers (union, subtract, intersect, fitAgainst) with automatic grazing seam-sliver cleanup.
- **SolidSweepGeometry**: three.js has open TubeGeometry and constant-section ExtrudeGeometry, and LoftGeometry lacks rotation-minimizing frames, symmetrical centerline diagonals, and outward volume orientation; SolidSweepGeometry builds watertight capped or closed-loop sweeps and superelliptic station lofts.
- **solidifyGeometry**: three.js has no shell thickness modifier to turn an open surface (cloth, cape, canopy, visor, skirt) into a manifold closed solid with stitched rims; solidifyGeometry offsets inner/outer shells along angle-weighted normals and stitches rim loops.
- **projectBoxUV**: three.js ConvexGeometry and extruded/cut solids lack clean triplanar/box UVs or normalized scale UVs; projectBoxUV assigns contiguous box-projected UVs while preserving groups and watertightness.
- **symmetrizeMesh**: three.js has no clip-and-weld mesh symmetrizer across an origin plane; symmetrizeMesh clips one half-space via manifold-3d and unions it with its exact reflection into a positive-scale closed solid.
- **mirrorSubtree**: cloning and reflecting a left/right limb group across x/y/z=0 while preserving rotation chirality and swapping _L/_R names in one call requires manual matrix reflection; mirrorSubtree reflects any Object3D hierarchy across the chosen origin plane and renames paired suffixes.
- **bevelMesh**: neither three.js nor three-bvh-csg provides post-boolean 3D solid chamfering or filleting on arbitrary CSG results; bevelMesh runs watertight morphological opening/closing on manifold-3d with intermediate simplification, sliver cleanup, creased normals, and box UVs.

## Source

`extras.mjs` is exported unchanged (sha256 `aa20f595c99fc03da697c254ffb75f2088f1bf66666b9151347169b833d5ec88`) from the kit it was written in; fixes go there and are re-exported here.

## License

MIT. Use, adapt and redistribute freely; keep the copyright notice (credit) in copies.
