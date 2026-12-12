# Modeling with Three Kit

Use ordinary Three.js objects, transforms and materials. Import helpers from `three-kit/extras` where you need them. The kit leaves Three.js classes and prototypes alone.

## Start with one surface

This module makes a glazed orb with a dark collar and a raised brass stripe. Change the radius or the profile of the orb once and rebuild. Both layers follow the same surface. The boxes select the regions to keep. Their outlines determine the width of each band.

```js
import * as THREE from 'three';
import {colorRamp, solidifyGeometry, surfaceMaps, tileNoise} from 'three-kit/extras';

const shape = new THREE.SphereGeometry(0.5, 64, 40);
const glaze = colorRamp([[0, '#16253d'], [0.6, '#227585'], [1, '#b0e0d2']]);
const finish = surfaceMaps((u, v) => ({
  color: glaze(v),
  roughness: 0.24 + 0.09 * tileNoise(u, v, 38)
}), {size: [512, 256], wrapT: THREE.ClampToEdgeWrapping});

const orb = new THREE.Mesh(shape, new THREE.MeshStandardMaterial(finish));
orb.name = 'orb';
const collarDepth = 0.012;

function band(name, width, thickness, baseOffset, color) {
  const geometry = solidifyGeometry(shape, thickness, {
    region: new THREE.BoxGeometry(2, width, 2),
    baseOffset,
    creaseAngle: Math.PI / 4
  });
  const metal = new THREE.MeshStandardMaterial({color, metalness: 0.82, roughness: 0.3});
  const mesh = new THREE.Mesh(geometry, metal);
  mesh.name = name;
  orb.add(mesh);
}

band('collar', 0.14, collarDepth, 0, 0x343140);
band('stripe', 0.028, 0.004, collarDepth, 0xd8a457);
export default orb;
```

Import the default export and add it to a lit scene. Use an environment map so the metal has something to reflect. Orbit to a grazing view and check both edges of the stripe.

## Keep curved parts together

- **Armor and trim** — Use the original geometry in its local coordinates for every layer. Set `baseOffset` to the total thickness under that piece. Side-by-side stripes share an offset. A badge on the stripe above starts at `collarDepth + 0.004`. Keep the badge inside the stripe's footprint.
- **Front panels** — A region cuts everything it crosses. Stop it inside the body to avoid a second panel on the back. Make it deep enough to include the whole wall. `fitAgainst` can trim an overlap, but it cannot fill a gap.
- **Ribs and veins** — For a flared membrane, use `ParametricGeometry` from `three/addons/geometries/ParametricGeometry.js`. Sample the same surface function along each rib. Give the sheet thickness with `solidifyGeometry`. Inspect the rim and underside before adding smaller detail.

## Shape organic forms

Use `SolidSweepGeometry.fromStations` for a continuous silhouette with a narrow neck or a swelling tip. Order the stations along Y. A zero radius at the end closes a point. For a bent stem, use `SolidSweepGeometry.alongCurve` with a varying radius. Check the inside of tight bends for pinching.

For a soft junction between closed static meshes, use `new ManifoldEvaluator().smoothUnion(a, b, radius)`. It remeshes in world coordinates. Check slender features at the chosen resolution before adding surface detail. Use `surfacePlacements` with a seed, spacing and a filter to distribute details on selected faces.

## Paint the surface

Use the coordinate that follows the form. The orb repeats around U and clamps V at the poles. On a petal, run V from the throat to the edge. On a long sweep, check the UV direction with a two-color ramp before painting veins. For a continuous pattern across several pieces, sample one common coordinate frame.

- **Color and grain** — `colorRamp` interpolates in linear light by default. Pass `{space: THREE.SRGBColorSpace}` for sRGB interpolation. Both return a working-space `THREE.Color`. Keep roughness and height in data maps. Match `surfaceMaps` tile dimensions to the modeled surface so grain keeps the same physical scale.
- **Vertex paint** — Enable `vertexColors` on the material. `solidifyGeometry` carries RGB and RGBA onto new walls and interpolates cut vertices. Clone a shared material before changing flags for just one mesh.
- **Thin translucent surfaces** — Return `alpha` from the same sample as `color`. The helper packs coverage in the color map and enables blending when needed. For a sharp cutout, set `transparent: false, alphaTest: 0.5` after spreading the maps. Check overlapping translucent pieces from several angles for sorting artifacts.
- **Glass and glow** — Use `THREE.MeshPhysicalMaterial` with full opacity and transmission for clear glass. Put the background in the scene so it appears through the glass. For a luminous pattern, return `emissive` from the sampler and set `emissiveIntensity` on the material. Light nearby surfaces separately.

## Route cables before cutting

Keep the path and radius you used to build a hose. Leave clearance for the widest rib and each clip. For a cable outside a rib, its centerline needs at least the rib radius plus the cable radius. Check the outside of the cable against the available envelope too. If it cannot fit, reroute it or model a deliberate channel.

Use `fitAgainst` to seat the ends. It subtracts everything inside the target, including the middle of a cable. Check a merged bundle with `checkSweepFit(bundle, path, {radius, start: 0.1, end: 0.9})` for each path in the bundle's local frame. Choose the interval to match the actual sockets. A clean overlap check alone cannot confirm that the cable survived the cut.

Run `checkVisibility(root)` on the assembled model to look for buried lights. Pass `{include: (mesh, mat) => mat.name === 'badge'}` to inspect a decorative material instead. Inspect flagged surfaces from the outside and through any glass. A narrow viewing angle can fall between samples.

## Check the result

Inspect the silhouette and seams from the front, side and underside, then at game distance. For moving parts, use `checkPoseFit` on named pairs of closed meshes throughout a clip. Check poses between keyframes. Keep independently moving pieces separate if you use `mergeByMaterial` on the static parts.

After export, reopen the GLB in the target renderer. Compare it over light and dark backgrounds. Verify gradient direction, texture scale, cutout edges, glass transmission and the view through any overlapping layers. Renderer support for transmission varies.
