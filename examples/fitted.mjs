import {solidifyGeometry} from 'three-kit/extras';
import {extrude, radio} from './radio.mjs';

// Project each outline through the front half of the same curved cabinet.
export default radio((body, outline, thickness, baseOffset) => {
  const region = extrude(outline, 1, 0);
  return solidifyGeometry(body, thickness, {region, baseOffset, creaseAngle: Math.PI / 4});
});
