import * as THREE from 'three';
import {RoundedBoxGeometry} from 'three/addons/geometries/RoundedBoxGeometry.js';

const paint = (color, metalness = 0.18, roughness = 0.32) =>
  new THREE.MeshStandardMaterial({color, metalness, roughness});

const ink = paint(0x102336);
const teal = paint(0x006a70);
const ivory = paint(0xffe7b6);
const orange = paint(0xf53c08);
const brass = paint(0xf1aa4f, 0.76);
const rubber = paint(0x101722, 0, 0.66);

function rounded(x, y, width, height, radius) {
  const r = radius, a = x - width / 2, b = x + width / 2;
  const c = y - height / 2, d = y + height / 2;
  const q = Math.PI / 2;
  return new THREE.Shape()
    .absarc(b - r, c + r, r, -q, 0)
    .absarc(b - r, d - r, r, 0, q)
    .absarc(a + r, d - r, r, q, 2 * q)
    .absarc(a + r, c + r, r, 2 * q, 3 * q)
    .closePath();
}

export function extrude(shape, depth, z) {
  return new THREE.ExtrudeGeometry(shape, {depth, bevelEnabled: false, curveSegments: 8})
    .translate(0, 0, z);
}

// The two versions share every part and outline. Only the layer function changes.
export function radio(layer) {
  const body = new THREE.Mesh(new RoundedBoxGeometry(3.9, 2.36, 1.53, 12, 0.70), teal);
  body.name = 'cabinet';

  function part(name, material, geometry, x = 0, y = 0, z = 0) {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = name;
    mesh.position.set(x, y, z);
    body.add(mesh);
    return mesh;
  }

  const box = (w, h, d, r) => new RoundedBoxGeometry(w, h, d, 4, r);
  const disc = (r, depth) => new THREE.CylinderGeometry(r, r, depth, 64).rotateX(Math.PI / 2);
  const face = rounded(0, 0, 3.82, 2.06, 0.50);
  const heights = [0.54, 0.86, 1.05, 1.23, 1.34, 1.38, 1.34, 1.23, 1.05, 0.86, 0.54];
  heights.forEach((height, i) => {
    face.holes.push(rounded(-1.72 + i * 0.174, 0.12, 0.103, height, 0.05));
  });

  const wall = 0.065;
  part('grille', ivory, layer(body.geometry, face, wall, 0));
  part('stripe', orange, layer(body.geometry, rounded(0, -0.74, 3.55, 0.14, 0.06), 0.022, wall));
  part('pinstripe', brass, layer(body.geometry, rounded(0, -0.87, 3.32, 0.038, 0.018), 0.014, wall));

  const front = 1.53 / 2 + wall;
  part('tuner', ink, box(1.10, 0.25, 0.07, 0.033), 0.70, 0.35, front + 0.035);
  for (let i = 0; i <= 24; i++) {
    const h = i % 4 ? 0.044 : 0.103;
    part('tick_' + i, ivory, new THREE.BoxGeometry(0.012, h, 0.007),
      0.22 + i * 0.04, 0.29 + h / 2, front + 0.0735);
  }
  part('needle', orange, box(0.025, 0.187, 0.014, 0.006), 0.64, 0.35, front + 0.077);

  const x = 0.89, y = -0.13;
  part('bezel', brass, disc(0.341, 0.035), x, y, front + 0.0175);
  part('dial', ink, disc(0.301, 0.14), x, y, front + 0.105);
  part('knob', teal, disc(0.256, 0.023), x, y, front + 0.1865);
  part('pointer', ivory, box(0.039, 0.155, 0.018, 0.008), x + 0.08, y + 0.15, front + 0.207)
    .rotation.z = -0.49;
  for (let i = 0; i < 2; i++) {
    part('button_' + i, i ? ink : orange, disc(0.102, 0.089), 0.32, -0.07 - 0.29 * i, front + 0.0445);
  }

  // A U-shaped handle resting on the two brass mounts.
  const handle = new THREE.Shape()
    .moveTo(-1.13, 1.264).lineTo(-1.13, 1.64).quadraticCurveTo(-1.13, 1.94, -0.83, 1.94)
    .lineTo(0.83, 1.94).quadraticCurveTo(1.13, 1.94, 1.13, 1.64)
    .lineTo(1.13, 1.264).lineTo(0.96, 1.264)
    .lineTo(0.96, 1.64).quadraticCurveTo(0.96, 1.77, 0.83, 1.77)
    .lineTo(-0.83, 1.77).quadraticCurveTo(-0.96, 1.77, -0.96, 1.64)
    .lineTo(-0.96, 1.264).closePath();
  part('handle', orange, extrude(handle, 0.18, -0.09));
  for (const sign of [-1, 1]) {
    const side = sign < 0 ? 'left' : 'right';
    part('mount_' + side, brass, box(0.32, 0.084, 0.31, 0.039), sign * 1.045, 1.222);
    part('stud_' + side, brass, disc(0.048, 0.023), sign * 1.045, 1.40, 0.1015);
    part('foot_' + side, rubber, box(0.57, 0.18, 0.42, 0.068), sign * 0.95, -1.27);
  }
  return body;
}
