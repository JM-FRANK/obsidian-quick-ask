// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { imageBoxes } = require("../src/quick-ask/pdfjs/image-boxes");
const recorded = require("./fixtures/quick-ask-pdf/images.json");

test("pdf.js 5.3.34 image placements in images.pdf", () => {
  assert.deepEqual(imageBoxes(recorded, recorded.ops, recorded.viewport), [
    [10, 15, 30, 30],   // plain
    [50, 30, 60, 60],   // quarter turn
    [15, 95, 37, 105],  // clipped
    [53, 132, 68, 146], // form matrix and transparency group bounds
    // The next image is only two points wide.
    [80, 107, 92, 120], // inline, after restore
  ]);
});

test("clip to the viewport, keep three points, ignore masks and repeats", () => {
  const { ops, viewport } = recorded;
  const list = {
    fnArray: [ops.transform, ops.paintImageXObject, 83, 88, 87],
    argsArray: [[5, 0, 0, 3, -2, 0], [], [], [], []],
  };
  assert.deepEqual(imageBoxes(list, ops, viewport), [[0, 197, 3, 200]]);
});
