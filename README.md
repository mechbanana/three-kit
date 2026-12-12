# three-kit · 3D modeling for Three.js

Build meshes in JavaScript with watertight CSG booleans, bevels, curve sweeps and lofts. Fit panels and trim to curved surfaces using the same geometry you already render. The results are ordinary [Three.js](https://threejs.org/) meshes and buffer geometries.

| Three.js · flat extrusions | Three.js + three-kit · fitted layers |
|:---:|:---:|
| [![Radio with a flat grille that stands away from the rounded corners](examples/flat.png)](examples/flat.mjs) | [![Radio with a grille and two stripes that wrap around the curved shell](examples/fitted.png)](examples/fitted.mjs) |
| [View the flat version](examples/flat.mjs) | [View the fitted version](examples/fitted.mjs) |

Both radios use the [same 44 parts](examples/radio.mjs), materials, camera and lighting. Look at the left edge of the grille. A straight `ExtrudeGeometry` meets the cabinet in the middle and leaves a gap at the corners. [`solidifyGeometry`](#solidifygeometry) uses the cabinet’s surface for the grille, then offsets both stripes by the grille’s thickness.

<details>
<summary>Compare the fit from the side</summary>

| Flat grille | Fitted grille |
|:---:|:---:|
| ![A wedge-shaped gap between the grille and the cabinet](examples/flat-side.png) | ![The grille follows the cabinet around the top and bottom corners](examples/fitted-side.png) |

</details>

[Modeling guide](NATURALNESS.md) · Build a curved shell, fit two layers of trim and finish the surface with a gradient. The guide also covers organic forms, glass, transparency and checks for moving parts.

## Install

```sh
npm install three@~0.187.0 github:mechbanana/three-kit
```

Install directly from GitHub. The package has no npm registry listing yet. It uses `three` as a peer dependency and includes [manifold-3d](https://github.com/elalish/manifold) 3.5.5 and [three-mesh-bvh](https://github.com/gkjohnson/three-mesh-bvh). Importing `three-kit/extras` loads WebAssembly with top-level `await`. Use Node.js 20+ or a browser build that supports ES2022 modules.

## Quick start

Cut a hole in a plate and chamfer its edges. Add this to an existing scene with a camera and lights.

```js
import * as THREE from 'three';
import {ManifoldEvaluator, bevelMesh} from 'three-kit/extras';

const material = new THREE.MeshStandardMaterial({color: 0x008c91});
const evaluator = new ManifoldEvaluator();
const plate = new THREE.Mesh(new THREE.BoxGeometry(1, 0.1, 1), material);
const hole = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 1, 32), material);

const cut = evaluator.subtract(plate, hole);
scene.add(bevelMesh(cut, 0.01, {style: 'chamfer'}));
```

To try the radio, copy the three `.mjs` files from [examples](examples/) into an `examples` folder next to your scene module. Switch the import to `./examples/flat.mjs` to compare.

```js
import radio from './examples/fitted.mjs';

scene.add(radio);
```

The kit leaves Three.js bindings and prototypes unchanged. The examples below assume you have a `scene` and a `material`.

[Organic modeling guide](#organic-surfaces-and-moving-parts) · [Fitted armor and trim](#fitted-armor-and-trim)

## What is in it

| Name | Use it to |
|---|---|
| [`ManifoldEvaluator`](#manifoldevaluator) | join, subtract or intersect solids, or [blend base shapes](#blend-base-shapes) |
| [`surfacePlacements`](#place-details-along-a-surface) | distribute oriented details with a minimum spacing |
| [`checkPoseFit`](#check-the-moving-assembly) | inspect contacts and clearances through a clip |
| [`bevelMesh`](#bevelmesh) | chamfer or fillet the edges of a solid, after its booleans |
| [`SolidSweepGeometry`](#solidsweepgeometry) | sweep a profile along a curve, or loft stations, into a closed solid |
| [`solidifyGeometry`](#solidifygeometry) | thicken a sheet or [fit armor and trim](#fitted-armor-and-trim) to a curved mesh |
| [`projectBoxUV`](#projectboxuv) | give a solid clean box-projected UVs |
| [`symmetrizeMesh`](#symmetrizemesh) | mirror one half of a mesh into a closed symmetric solid |
| [`mirrorSubtree`](#mirrorsubtree) | mirror a whole hierarchy and swap its `_L` and `_R` names |
| `colorRamp(stops, {space})` | sample a gradient at any position, for a texture or vertex colors |
| `surfaceMaps(sample, {tile, size, name, wrapS, wrapT})` | make base color, opacity, emissive, roughness-metalness and normal maps in one pass |
| `tileNoise(u, v, cells, {seed, octaves})` | noise that wraps with the tile, so there is no seam |
| `checkSweepFit(mesh, curve, {radius})` | find narrow or missing sections of a round cable after fitting |
| `checkVisibility(root)` | look for covered lights or selected decorative surfaces |
| `mergeByMaterial(root, {keep})` | join a model into one mesh per material, keeping the nodes that must stay apart |

Booleans and bevels work on closed solids. Ordinary boolean results carry the first input's world transform. Add them to the scene root.

## ManifoldEvaluator

Boolean operations on [manifold-3d](https://github.com/elalish/manifold). The `union`, `subtract` and `intersect` methods return a new indexed mesh. They evaluate the geometry relative to the first mesh and keep materials as geometry groups.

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

`SolidSweepGeometry.alongCurve(curve, options)` carries a profile along a 2D or 3D `THREE.Curve` using rotation-minimising frames. A 2D path lies in the XY plane. A closed profile can repeat its first point, as in `shape.getPoints(24)`.

| Option | Default | Meaning |
|---|---|---|
| `steps` | `16` | samples along the curve |
| `radialSegments` | `12` | points around the default round profile |
| `radius` | `0.05` | a radius, a pair of ellipse radii, or a function of the distance fraction `t` returning either |
| `profile` | round | an array of `[x, y]` or `{x, y}` points, or a function `(t, angle) => [x, y]` in local units. Replaces `radius` |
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

const hose = new THREE.Mesh(SolidSweepGeometry.alongCurve(curve, {
  radius: t => 0.04 - 0.02 * t, steps: 48, radialSegments: 24, creaseAngle: Math.PI / 4
}), material);
const bar = new THREE.Mesh(SolidSweepGeometry.alongCurve(curve, {profile: [[-0.04, -0.02], [0.04, -0.02], [0.04, 0.02], [-0.04, 0.02]]}), material);
scene.add(hose, bar);
```

Increase `steps` for tight bends and `radialSegments` for round silhouettes. Smooth normals use corner angles to keep highlights even across triangulated quads. Keep the tube radius smaller than the radius of each bend. A tube can still intersect itself along a winding path.

`SolidSweepGeometry.fromStations(stations, options)` lofts cross-sections stacked along `y`. Give at least two stations with `y` and `rx`. Use `rz` for depth or `rzF` and `rzB` for separate front and back depths. The optional `n` sets the superellipse exponent. Higher values give boxier sections. `rot` turns the actual section in radians about the Y axis through its centre (`cx`, `cz`). Options include `radialSegments` (`16`), `capStart`, `capEnd`, `swapUv`, `symmetricAxis` and `creaseAngle`. Automatic X symmetry applies when all stations have zero X offset and zero rotation.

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

`solidifyGeometry(geometry, thickness, options)` gives an open surface a wall and stitches its rims. With `region` it also makes fitted plates and trim from an existing surface. It returns a new `BufferGeometry`.

| Argument | Default | Meaning |
|---|---|---|
| `thickness` | `0.01` | shell thickness in geometry units; a negative value flips the side |
| `options.region` | none | local `THREE.Box3` or closed `BufferGeometry` that cuts the outline of the layer |
| `options.baseOffset` | `0` | distance from the original surface in geometry units. Use the combined thickness of the layers beneath this one |
| `options.offset` | `1` with a region, otherwise `0` | `0` centres the shell on the sheet, `1` puts it on the normal side, `-1` on the other |
| `options.creaseAngle` | `0` | smooth-shade edges flatter than this, in radians; `0` is flat |

```js
import {solidifyGeometry} from 'three-kit/extras';

const cape = new THREE.Mesh(solidifyGeometry(new THREE.PlaneGeometry(1, 1.5, 8, 12), 0.02), material);
scene.add(cape);
```

### Fitted armor and trim

Use the same geometry for the body, the plate and the stripe. The kit offsets the complete surface first and then cuts each outline. The plate inherits the body's curvature and the stripe starts on the outer face of the plate.

```js
import * as THREE from 'three';
import {solidifyGeometry} from 'three-kit/extras';

const body = new THREE.Mesh(new THREE.SphereGeometry(0.5, 64, 40), material);
const plateThickness = 0.025;
function band(height, thickness, baseOffset, color) {
  const region = new THREE.BoxGeometry(1.5, height, 1.5).rotateZ(-0.15);
  const geometry = solidifyGeometry(body.geometry, thickness, {
    region, baseOffset, creaseAngle: Math.PI / 4
  });
  body.add(new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({color})));
}

band(0.32, plateThickness, 0, 0x148e91);
band(0.05, 0.006, plateThickness, 0xffb24a);
scene.add(body);
```

Shape the region in the body's local coordinates. Extend it through the full wall. For a front panel, stop the region before the back of the body. Keep the stripe inside the plate's outline. Use thin layers relative to the tightest bend. Deep offsets at folds can intersect themselves.

**Stacking more details.** Add up only the layers directly under each piece. A second stripe beside the first uses `baseOffset: plateThickness`. A badge on top of the first stripe uses `baseOffset: plateThickness + 0.006`. Rebuild all the layers if you change the body.

**Check the fit in profile.** Follow the seam from end to end, especially around tight bends. The [flat radio grille](examples/flat-side.png) touches in the middle and lifts at the corners. The [fitted grille](examples/fitted-side.png) follows the cabinet all the way around the bend. If you see an unintended gap, check the source geometry and offsets. `fitAgainst` removes overlap and cannot fill a gap.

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

## Procedural surfaces

`surfaceMaps(sample, options)` calls the sampler once per texel, at the centre of the pixel. Return the same fields at every point. Choose any combination of `color`, `alpha`, `emissive`, `roughness`, `metalness` and `height`. Heights and the physical tile size use the same units. Both `size` and `tile` accept a number or a pair. Use `tileNoise` for repeatable noise that wraps at tile edges.

```js
import {surfaceMaps, tileNoise} from 'three-kit/extras';

const paint = new THREE.MeshStandardMaterial({
  color: 0x2d7878,
  ...surfaceMaps((u, v) => {
    const grain = tileNoise(u, v, 32, {seed: 7, octaves: 3});
    return {roughness: 0.3 + 0.2 * grain, height: 0.0001 * grain};
  }, {size: 512, tile: 0.25})
});
```

### Gradients, glow and transparency

For a petal with a warm throat and a translucent rim, let the surface's V coordinate follow the growth direction. Clamp that axis so the two ends never bleed into each other. U can still repeat around the rim.

```js
import * as THREE from 'three';
import {colorRamp, surfaceMaps} from 'three-kit/extras';

const tint = colorRamp([[0, '#ffbf62'], [0.7, '#fdb898'], [1, '#985384']]);
const petal = new THREE.MeshStandardMaterial({
  ...surfaceMaps((u, v) => ({
    color: tint(v),
    alpha: 1 - 0.3 * v * v,
    emissive: new THREE.Color('#ff8034').multiplyScalar(1 - v)
  }), {size: [256, 512], wrapT: THREE.ClampToEdgeWrapping}),
  emissiveIntensity: 0.35
});
```

`colorRamp` takes at least two strictly increasing positions and clamps outside them. The default interpolation is linear light. Pass `{space: THREE.SRGBColorSpace}` for sRGB interpolation. Both return a working-space `THREE.Color`. Reuse a target with `tint(v, target)` in a hot loop. You can also use the result for vertex colors. `solidifyGeometry` carries RGB and RGBA attributes onto rims and interpolates them on cut faces. Enable `vertexColors` on the material and `transparent` for a blended vertex fade.

`surfaceMaps` stores color and emission as sRGB textures. Numeric tones from 0 to 1 are grayscale. Alpha uses linear coverage in the base map, so it travels through GLB export. When any pixel is translucent, the returned parameters enable `transparent`. For crisp holes use `transparent: false, alphaTest: 0.5` after the spread. A mask alone gives a white map that you can tint. Set `emissiveIntensity` for the glow strength.

For glass, start with `new THREE.MeshPhysicalMaterial({transmission: 0.95, roughness: 0.08, thickness: 0.01, ior: 1.46})` and a lit environment. Keep opacity at 1. Check both sides against light and dark backgrounds in your target viewer. Glass depends on renderer support for transmission. Blended surfaces can sort incorrectly where they intersect.

## Checking fitted detail

`fitAgainst` warns if a cut splits a solid, removes over half the volume, or leaves less than 60% of a simple round sweep's diameter along its middle 80%. The automatic path check applies to an unmodified, capped, constant-radius `alongCurve` geometry. For assemblies with overlapping components the piece check compares their union where practical. Cavities and large meshes (over 128 components or 50,000 triangles) use shell counts instead. Warnings leave the fitted geometry unchanged.

```js
import {checkSweepFit, checkVisibility} from 'three-kit/extras';

const pinches = checkSweepFit(fittedCable, curve, {
  radius: 0.006, start: 0.1, end: 0.9, samples: 240, minFraction: 0.65
});
const buriedLights = checkVisibility(model);
```

Pass a closed mesh or geometry and a 3D curve in the same local frame. Use a positive radius or a function of normalized arc length. The defaults sample the entire run at 96 midpoints and report spans below 65% of the requested diameter. Each result gives the sampled range `from` and `to`, the worst location `at`, its local `point`, the intended `diameter` and the retained `fraction`. Choose `start` and `end` to omit intentional sockets. Run it once per route on merged geometry.

The estimate uses eight lines through the center at each station. It measures the narrowest continuous span containing the center. When a cut removes the center, it reports the longest surviving span on those lines. Nearby solids in the same mesh can mask a gap. Increase the sample count for narrow ribs and inspect suspect sections in profile.

`checkVisibility` casts rays from up to 32 triangle centers per emissive material group. It returns `{mesh, material, start, samples}` for groups with no sampled view outside. Use `{include: (mesh, mat) => mat.name === 'badge', samples: 64}` to choose targets and `occluder: mesh => mesh.visible` to filter blockers. The test skips skinned, instanced and actively morphed meshes and treats transparent, transmitting and cutout materials as possible openings. It cannot guarantee visibility from a particular camera.

## Merging static parts

`mergeByMaterial(root, {keep: ['door', 'socket_*']})` changes and returns the supplied hierarchy. It joins compatible static meshes by material and honours draw ranges, layers, shadows and render order. It preserves animation targets and their local coordinate systems, tagged nodes, hidden nodes, collision proxies and named exceptions. Geometry inside a kept group can still merge. Attach any animation clips to the hierarchy before merging, or use `keep` for parts animated externally.

## Organic surfaces and moving parts

### Shape a continuous silhouette

`fromStations` defaults to one interval per span. For interpolated lofts, use strictly increasing or decreasing heights.

Use a few cross-sections for the outline. `stepsPerSpan` adds rings between stations with a shape-preserving cubic curve. The curve passes through each station and respects local minima and maxima, even at uneven heights. Set both radii to zero at either end for a point. Keep at least one full ring.

```js
import {SolidSweepGeometry} from 'three-kit/extras';

const bud = SolidSweepGeometry.fromStations([
  {y: 0, rx: 0.04},
  {y: 0.4, rx: 0.08, cx: 0.04},
  {y: 0.7, rx: 0.24, rz: 0.18, cx: 0.08},
  {y: 0.9, rx: 0.18, rz: 0.13, cx: 0.09},
  {y: 1, rx: 0, cx: 0.09}
], {stepsPerSpan: 6, radialSegments: 36, creaseAngle: Math.PI / 3});
```

For a horn, root or fin, use `alongCurve` with `radius: t => [0.12 * (1 - t), 0.04 * (1 - t)]`. Set `twist: Math.PI / 2` to rotate the oval by a quarter turn. Use a profile function `(t, angle) => [x, y]` for a changing cross-section.

### Share a surface with its ribs and edging

Define one function for a flared leaf or a scalloped shade. Sample that same function along a seam for raised trim, or hold the angle fixed to run a vein up the surface. Changing the shape then moves the details with it.

```js
import * as THREE from 'three';
import {ParametricGeometry} from 'three/addons/geometries/ParametricGeometry.js';
import {solidifyGeometry, SolidSweepGeometry} from 'three-kit/extras';

function canopy(u, v, p = new THREE.Vector3()) {
  const a = 2 * Math.PI * u;
  const r = 0.07 + 0.9 * v * v;
  const y = 0.8 * (1 - (1 - v) ** 2) + 0.08 * v ** 3 * Math.cos(6 * a);
  return p.set(r * Math.sin(a), y, r * Math.cos(a));
}

const sheet = new ParametricGeometry(canopy, 96, 32);
const shell = solidifyGeometry(sheet, 0.012, {creaseAngle: Math.PI / 3});
const rim = new THREE.CatmullRomCurve3(
  Array.from({length: 96}, (_, i) => canopy(i / 96, 1)), true
);
const lip = SolidSweepGeometry.alongCurve(rim, {
  radius: 0.014, steps: 144, closeLoop: true, creaseAngle: Math.PI / 3
});
```

### Blend base shapes

`new ManifoldEvaluator().smoothUnion(chest, neck, 0.08, {resolution: 48})` blends two closed static meshes. The radius sets the transition width in world units. The result is a new mesh with world-space vertices, smooth normals, box UVs and the first material of the first input. Pass `material` to choose another.

The blend samples a distance field and rebuilds the surface. Resolution sets the approximate number of cells along the longest dimension, from 8 to 128 (default 40). Smaller features can disappear. Blend the large forms first, check the silhouette, then add veins, joints, surface detail and skinning. Use ordinary `union` to keep crisp edges and material groups.

### Place details along a surface

```js
import {surfacePlacements} from 'three-kit/extras';

const frames = surfacePlacements(body, 48, {
  seed: 7, spacing: 0.04,
  filter: (point, normal, uv) => point.y > 0,
  direction: new THREE.Vector3(0, 1, 0)
});
const scales = new THREE.InstancedMesh(scaleGeometry, material, frames.length);
frames.forEach((frame, i) => scales.setMatrixAt(i, frame));
body.add(scales);
```

Each local `Matrix4` puts the origin on the rest surface and faces +Y along the normal. +Z follows the tangent projection of `direction`, a vector or a function of position, normal and UV. `weight` can name a nonnegative vertex attribute. Spacing measures straight-line distance between origins. If the requested count cannot fit within `maxAttempts` (default 40 times the count), the helper reports how many fit. Instances follow the parent transform. Skinning individual scales needs separate bindings.

### Check the moving assembly

```js
import {checkPoseFit} from 'three-kit/extras';

const issues = checkPoseFit(creature, [
  [shoulder, collar],       // keep contact
  [fin, shell, 0.015]       // leave at least this much clearance
], {clip: swim, samples: 17, tolerance: 0.0001});
```

Pairs use mesh references or unique names. Use a third value of zero for parts allowed to separate. The helper samples the clip including both ends, or checks the current pose once when the clip is omitted. It measures closed meshes in world space, including bone and morph deformation. It returns an array of issues with the pair, time in seconds and `kind` (`gap`, `clearance` or `overlap`). Gaps report a lower bound. `tolerance` defaults to 0.00001 world units. `volumeTolerance` defaults to 1e-10 cubic units. Sampling can miss motion between frames. Increase `samples` near fast bends.

Include the entire skeleton under the root for pose checks and `mirrorSubtree`. A mirrored rig has its own bones and inverse bind matrices. `solidifyGeometry` transfers skin weights and morph deltas onto the fitted geometry. Bind the resulting `SkinnedMesh` to the same skeleton and bind matrix as the body and drive matching morph influences.

## Compatibility

- three.js `~0.187.0`. Minor releases of three.js can break the API, so the peer range is tight.
- Tested in Node 24 and in a Vite production build running in Chromium. Vite finds and ships the manifold wasm without configuration. Other bundlers are untested.
- Works with objects from [three-bvh-csg](https://github.com/gkjohnson/three-bvh-csg) 0.0.19, which is optional and not a dependency.

## Source

`extras.mjs` is exported unchanged (sha256 `e67aeaaa2bd7b30e367c1f059395ea8a1ebe2a364d4462159aaecb96df8017f5`) from the project it was written in; fixes happen there and are re-exported here.

## License

MIT. Use, adapt and redistribute freely; keep the copyright notice in copies.
