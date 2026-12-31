const { multiply } = require("./glyphs");

// Transform all four corners before intersecting with the visible page.
function clipped([a, b, c, d, x, y], [left, top, right, bottom], clip) {
  const xs = [], ys = [];
  for (const u of [left, right]) for (const v of [top, bottom]) {
    xs.push(a * u + c * v + x);
    ys.push(b * u + d * v + y);
  }
  return [Math.max(clip[0], Math.min(...xs)), Math.max(clip[1], Math.min(...ys)),
    Math.min(clip[2], Math.max(...xs)), Math.min(clip[3], Math.max(...ys))];
}

function imageBoxes({ fnArray, argsArray }, ops, viewport) {
  const boxes = [], stack = [];
  let state = { matrix: viewport.transform, clip: [0, 0, viewport.width, viewport.height] };
  let pendingClip = false;
  for (const [i, op] of fnArray.entries()) {
    const args = argsArray[i];
    switch (op) {
      case ops.save:
        stack.push({ ...state });
        break;
      case ops.restore:
      case ops.paintFormXObjectEnd:
      case ops.endGroup:
        state = stack.pop() ?? state;
        break;
      case ops.transform:
        state.matrix = multiply(state.matrix, args);
        break;
      case ops.paintFormXObjectBegin:
        stack.push({ ...state });
        if (args[0]) state.matrix = multiply(state.matrix, args[0]);
        if (args[1]) state.clip = clipped(state.matrix, args[1], state.clip);
        break;
      case ops.beginGroup: {
        stack.push({ ...state });
        // The form inside the group applies the matrix to its own contents.
        const { matrix, bbox } = args[0];
        if (bbox) state.clip = clipped(matrix ? multiply(state.matrix, matrix) : state.matrix, bbox, state.clip);
        break;
      }
      case ops.clip:
      case ops.eoClip:
        pendingClip = true;
        break;
      case ops.constructPath:
        // pdf.js 5.3 emits the clip operator before the packed path bounds.
        if (pendingClip && args[2]) state.clip = clipped(state.matrix, args[2], state.clip);
        pendingClip = false;
        break;
      case ops.paintImageXObject:
      case ops.paintInlineImageXObject: {
        const box = clipped(state.matrix, [0, 0, 1, 1], state.clip);
        if (box[2] - box[0] >= 3 && box[3] - box[1] >= 3) boxes.push(box);
        break;
      }
    }
  }
  return boxes;
}

module.exports = { imageBoxes, clipped };
