import {extrude, radio} from './radio.mjs';

// Place each extrusion on the front plane of the cabinet.
export default radio((body, outline, thickness, baseOffset) => {
  body.computeBoundingBox();
  return extrude(outline, thickness, body.boundingBox.max.z + baseOffset);
});
