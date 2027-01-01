const { pdfRegionLines } = require("./pdf-regions");

let detect;
let pending = Promise.resolve();

async function recognize(pdf, page, signal, select) {
  signal?.throwIfAborted();
  const layout = require("./pdf-layout-008/index.mjs");
  detect ??= layout.createDetector(Uint8Array.from(atob(layout.encodedWeights), ch => ch.charCodeAt(0)));
  const canvases = [];
  // Track both of 008's canvases even if rendering or resampling fails.
  function createCanvas(width, height) {
    signal?.throwIfAborted();
    const canvas = new OffscreenCanvas(width, height);
    canvases.push(canvas);
    return canvas;
  }
  try {
    const { canvas, rasterScale, ...input } = await pdf.renderLayout(page.number, layout, createCanvas, signal, page.checkedBoxes, page.items);
    const grid = layout.geometry(input);
    const gray = layout.grayscale(canvas, grid, createCanvas, rasterScale);
    // Consume the grid on this page only. Nothing retained by the whole
    // document or the detector queue should hold onto the selection data.
    const selection = select ? {} : undefined;
    const result = pdfRegionLines(page, input, detect(input, gray), grid.size, selection);
    select?.(result, selection);
    return result;
  } finally {
    for (const canvas of canvases) canvas.width = canvas.height = 0;
  }
}

function recognizePdfPage(pdf, page, signal, select) {
  const result = pending.then(() => recognize(pdf, page, signal, select));
  pending = result.then(() => {}, () => {});
  return result;
}

module.exports = { recognizePdfPage };
