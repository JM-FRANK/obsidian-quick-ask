const HEAD = /^\s*(?:(?:supplementary|extended data|appendix)\s+)?(f[il]g(?:ure)?s?\.?|tab(?:le|\.)|图|表)\s*((?:[A-Z]\.?\s*)?\d+(?:[.-]\d+)*|[IVXLCDM]+\b)/i;
const SENTENCE = /^(?:shows?|presents?|illustrates?|depicts?|gives?|lists?|summari[sz]es|compares?|reports?|and|in|is|are|we|for|with)\b|^(?:所示|显示|展示|给出|中|[,，)）])/i;

function overlap(a, b) {
  return Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
}

// Project bounds onto the baseline and its normal. Only the geometry
// used for comparisons changes; item indices always refer to PDF order.
function project(box, angle) {
  if (!angle) return box;
  const [l, t, r, b] = box;
  const u = Math.cos(angle), v = Math.sin(angle);
  return [Math.min(u * l, u * r) + Math.min(v * t, v * b), Math.min(u * t, u * b) - Math.max(v * l, v * r),
    Math.max(u * l, u * r) + Math.max(v * t, v * b), Math.max(u * t, u * b) - Math.min(v * l, v * r)];
}

function baselineRuns(items) {
  return items.map(({ text, box, baseline, angle = 0 }, index) => {
    const y = baseline && baseline[1] * Math.cos(angle) - baseline[0] * Math.sin(angle);
    return { index, text, angle, box: project(box, angle), y };
  });
}

function lineGap(a, b, em) {
  return a && Math.abs(a.angle - b.angle) < 0.1 && Math.abs(a.y - b.y) < 0.3 * em
    ? b.box[0] - a.box[2] : Infinity;
}

function rows(runs, em) {
  const bands = [];
  // A scan may assign slightly different angles to runs on one baseline.
  // Group by compatible orientations before ordering each group by height.
  const orientations = [];
  for (const run of runs.filter(r => Number.isFinite(r.y)).sort((a, b) => a.angle - b.angle)) {
    const group = orientations.at(-1);
    if (group && run.angle - group[0].angle < 0.1) group.push(run);
    else orientations.push([run]);
  }
  for (const group of orientations) for (const item of group.sort((a, b) => a.y - b.y)) {
    const band = bands.at(-1);
    if (band && Number.isFinite(lineGap(band[0], item, em))) band.push(item);
    else bands.push([item]);
  }
  const lines = [];
  for (const band of bands) {
    let line;
    for (const run of band.sort((a, b) => a.box[0] - b.box[0])) {
      const { text, box, index, angle, y } = run;
      const gap = lineGap(line, run, em);
      const separateHeading = line && gap >= 0 && (HEAD.test(line.text) && HEAD.test(text)
        || gap >= 0.6 * em && HEAD.test(runs.slice(index, index + 4).map(q => q.text).join(" ")));
      if (line && gap < 1.5 * em && !separateHeading) {
        line.text += (gap > 0.12 * em ? " " : "") + text;
        line.indices.push(index);
        const b = line.box;
        line.box = [b[0], Math.min(b[1], box[1]), Math.max(b[2], box[2]), Math.max(b[3], box[3])];
      } else {
        line = { text, box, angle, y, indices: [index] };
        lines.push(line);
      }
    }
  }
  return lines;
}

// Two titles at opposite edges can belong to successive blocks. Only
// expand a match for aligned columns or a caption inside the shared crop.
function sameKindPair(a, b, [l, t, r, bottom], em) {
  if (a.angle !== b.angle || a.type !== b.type || a.label === b.label) return false;
  const first = a.parts[0], second = b.parts[0];
  const heads = [first, second];
  if (heads.some(({ box }) => box[0] + box[2] < 2 * l || box[0] + box[2] > 2 * r)) return false;
  const margin = 1.5 * em;
  if (Math.abs(first.y - second.y) < margin) return overlap(first.box, second.box) <= 0;
  return heads.every(({ box }) => box[1] <= bottom + margin && box[3] >= t - margin)
    && heads.some(line => line.y > t + margin && line.y < bottom - margin);
}

function pdfCaptions(items, blocks, regions, em) {
  const runs = baselineRuns(items);
  const lines = rows(runs, em);
  const ordered = lines.toSorted((a, b) => a.y - b.y);
  const captions = [];
  for (const line of lines) {
    const head = HEAD.exec(line.text);
    if (!head || SENTENCE.test(line.text.slice(head[0].length).trimStart())) continue;
    const type = /^(?:tab|表)/i.test(head[1]) ? "table" : "figure";
    const parts = [line];
    let { box, y } = line;
    for (const next of ordered) {
      if (next.angle !== line.angle || next.y <= y + 0.5 * em) continue;
      if (parts.length === 9 || next.y - y > 1.75 * em) break;
      if (overlap(next.box, box) <= 0 || HEAD.test(next.text)) continue;
      parts.push(next);
      box = [Math.min(box[0], next.box[0]), box[1], Math.max(box[2], next.box[2]), next.box[3]];
      y = next.y;
    }
    captions.push({ type, angle: line.angle, options: 0, label: head[2].replace(/\s/g, ""), box, parts });
  }

  const protectedItems = new Set(captions.flatMap(c => c.parts[0].indices));
  const pairs = [];
  const choices = blocks.map(() => 0);
  const matches = blocks.map(() => []);
  for (const [i, block] of blocks.entries()) {
    if (block.type === "formula") continue;
    for (const caption of captions) {
      const { box, parts, type, angle } = caption;
      const bounds = project(block.box, angle);
      const [left, top, right, bottom] = bounds;
      const head = parts[0].box;
      const extent = head[2] - head[0] < 5 * em ? box : head;
      const across = overlap(bounds, extent);
      const side = across >= 0 && head[1] >= top && head[3] <= bottom;
      if (!side && across < 0.2 * Math.min(right - left, extent[2] - extent[0])) continue;
      const below = head[1] >= top + 0.4 * (bottom - top) ? Math.max(0, head[1] - bottom) : Infinity;
      const above = head[1] < top + 0.4 * (bottom - top) ? Math.max(0, top - box[3]) : Infinity;
      const score = Math.min(side ? 4 * em : Infinity,
        below + (type === "table" ? 0.4 * em : 0), above + (type === "table" ? 0 : 2 * em));
      if (score > 6 * em) continue;
      pairs.push({ i, caption, score });
      choices[i]++;
      caption.options++;
    }
  }
  // Match across the page before looking for additional captions in a crop.
  // The block with fewer choices goes first. Prefer the closer caption,
  // breaking ties in favour of a caption with fewer alternative blocks.
  pairs.sort((a, b) => choices[a.i] - choices[b.i] || a.score - b.score || a.caption.options - b.caption.options);
  const used = new Set();
  for (const extra of [false, true]) for (const { i, caption, score } of pairs) {
    if (used.has(caption)) continue;
    const group = matches[i];
    if (!extra && group.length) continue;
    if (extra && !group.some(c => sameKindPair(c, caption, project(blocks[i].box, caption.angle), em)
        || c.type !== caption.type && score <= 1.5 * em)) continue;
    used.add(caption);
    group.push(caption);
  }
  for (const [i, group] of matches.entries()) for (const caption of group) {
    const { parts } = caption;
    caption.indices = [];
    caption.box = parts[0].box.slice();
    for (const part of parts) {
      if (part !== parts[0] && blocks[i].members.some(j => {
        const box = project(regions[j].box, caption.angle);
        return parts[0].y < box[1] && part.y >= box[1] && overlap(box, part.box) > 0;
      })) break;
      caption.indices.push(...part.indices);
      for (const index of part.indices) protectedItems.add(index);
      caption.box[0] = Math.min(caption.box[0], part.box[0]);
      caption.box[2] = Math.max(caption.box[2], part.box[2]);
      caption.box[3] = part.box[3];
    }
  }
  return { matches, protectedItems, lines, runs };
}

module.exports = { pdfCaptions, lineGap, project };
