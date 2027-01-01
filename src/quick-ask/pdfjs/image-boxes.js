const { multiply, clipped } = require("./glyphs");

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
