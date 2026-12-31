const { MAX_SIDE } = require('./image-resize');

// Reserve space before rasterizing. Both strips are the same width, and
// the labels on the left read upwards so even "100" fits a narrow strip.
function pageFrame({ width, height }) {
  const longest = Math.max(width, height);
  function marginAt(side) {
    const scale = Math.min(150 / 72, side / longest);
    return Math.min(32, Math.floor(width * scale * 0.03), Math.ceil(Math.min(width, height) * scale / 22));
  }
  const side = MAX_SIDE - marginAt(MAX_SIDE);
  return { side, margin: marginAt(side) };
}

function drawRuler(canvas, page, margin) {
  const { width, height } = page;
  canvas.width = width + margin;
  canvas.height = height + margin;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'black';
  const tick = Math.ceil(margin / 4);
  const thickness = margin >= 24 ? 2 : 1;
  // Fit the actual ink, including the round digits' overshoot. In a
  // narrow strip, reserving a full em would waste much of the space.
  ctx.font = 'bold 100px Arial, sans-serif';
  const digits = ctx.measureText('0123456789');
  const ink = digits.actualBoundingBoxAscent + digits.actualBoundingBoxDescent;
  const font = Math.min(100 * (margin - tick) / ink, Math.min(width, height) / 27);
  const scale = font / 100;
  const baseline = (margin - tick - ink * scale) / 2 + digits.actualBoundingBoxAscent * scale;
  ctx.font = 'bold ' + font + 'px Arial, sans-serif';
  function axis(length, reverse) {
    for (let i = 0; i <= 20; i++) {
      const x = Math.round(length * i / 20);
      const size = i % 2 ? tick / 2 : tick;
      ctx.fillRect(Math.min(x, length - thickness), margin - size, thickness, size);
      if (i % 2) continue;
      // Leave the outermost labels entirely inside their first/last
      // interval, clear of both the corner and the next centered label.
      ctx.textAlign = i === 0 ? 'left' : i === 20 ? 'right' : 'center';
      const inset = Math.min(2, length / 200);
      ctx.fillText(String((reverse ? 20 - i : i) * 5), Math.max(inset, Math.min(length - inset, x)),
        baseline, length * 0.06);
    }
  }
  ctx.setTransform(1, 0, 0, 1, margin, 0);
  axis(width, false);
  ctx.setTransform(0, -1, 1, 0, 0, height + margin);
  axis(height, true);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(page, margin, margin);
}

module.exports = { pageFrame, drawRuler };
