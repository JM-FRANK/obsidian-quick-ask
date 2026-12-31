const data = require("./pdf-math-data");

const MATH = /^(CM(MI|SY|EX|BSY|MIB|R|BX|B|SL)\d|MSAM|MSBM|EUFM|EUSM|RSFS|BBOLD|PazoMath|FdSymbol|mwb_cm|LMMath|LMRoman)/i;
const MATH_ONLY = /^(CM(MI|SY|EX|BSY|MIB)\d|MSAM|MSBM|EUFM|EUSM|RSFS|BBOLD|LMMath)/i;
const ACCENTS = new Set(["circumflex", "tilde", "macron", "dotaccent", "dieresis",
  "vector", "caron", "breve", "acute", "grave"]);
const SAME = {
  "ϕ": "φ", "ϵ": "ε", "∣": "|", "∥": "‖", "ı": "i", "ȷ": "j", "∗": "*", "⋅": "·",
  "−": "-", "‐": "-", "–": "-", "′": "'", "∼": "~", "˜": "~", "ˆ": "^", "∆": "Δ", "µ": "μ",
  "⟨": "<", "⟩": ">", "〈": "<", "〉": ">", "△": "Δ", "◦": "°", "⃝": "○", "⇤": "*",
  // Accents arrive combining or spacing, and TeX's ell often as a backquote.
  "\u0302": "^", "\u0303": "~", "¯": "\u0304", "ˉ": "\u0304", "`": "l",
};

function normalize(text) {
  return Array.from(text.normalize("NFKC").replaceAll(" ", ""), c => SAME[c] ?? c).join("");
}

// Python round uses ties to even. A binary float is exactly on a decimal
// half step only if multiplying by 2^(places + 1) gives an odd integer.
function rounded(value, places) {
  const n = Math.abs(value) * 2 ** (places + 1);
  if (n % 4 === 1) return Math.sign(value) * Math.floor(n * 5 ** places / 2) / 10 ** places;
  return Number(value.toFixed(places));
}

function points(bp) {
  return bp * (72.27 / 72);
}

function identify(font) {
  const name = font.replace(/^\/+/, "").replace(/^[A-Z]{6}\+/, "").toLowerCase();
  const long = /^(lm[a-z]+)(\d+)?(?:-([a-z]+))?$/.exec(name);
  if (long && data.longNames[long[1]]) {
    let family = data.longNames[long[1]];
    const shape = long[3];
    if (family === "lmr" && ["bold", "demi"].includes(shape)) family = "lmbx";
    else if (family === "lmr" && ["italic", "oblique"].includes(shape)) family = "lmri";
    else if (shape === "bold" && family === "lmmi") family = "lmmib";
    else if (shape === "bold" && family === "lmsy") family = "lmbsy";
    return [family, family + Number(long[2] ?? 10)];
  }
  return [/^([a-z]+)(?:\d+(?:\.\d+)?)?$/.exec(name)?.[1], name];
}

// Decode only the TFM columns used on this path, once per design size.
const decoded = new Map();
function metrics(name, code, size, pdfWidth) {
  if (!Object.hasOwn(data.metrics, name)) return [pdfWidth, size * 0.7, size * 0.2, 0];
  if (!decoded.has(name)) {
    decoded.set(name, data.metrics[name].map(([pattern, packed]) => {
      const bytes = atob(packed);
      const values = [];
      for (let i = 0; i < bytes.length; i += 3) {
        const word = bytes.charCodeAt(i) << 16 | bytes.charCodeAt(i + 1) << 8 | bytes.charCodeAt(i + 2);
        values.push((word << 8 >> 8) / 1048576);
      }
      return Array.from(data.patterns[pattern], c => values[c.charCodeAt(0) - 33]);
    }));
  }
  const columns = decoded.get(name);
  if (columns[0][code] == null) return [pdfWidth, size * 0.7, 0, 0];
  return columns.map(column => column[code] * size);
}

function resolveGlyph(glyph) {
  const { font, difference } = glyph;
  const [family, name] = identify(font);
  const [encoding, variant = "normal"] = Object.hasOwn(data.families, family) ? data.families[family] : [];
  const table = data.encodings[encoding];
  const named = difference && table ? table.findIndex(entry => entry?.[0] === difference) : -1;
  const code = named >= 0 ? named : data.high[encoding]?.includes(difference) ? -1 : glyph.code;
  const [symbol, unicode, command, atom = 0, role, base, rank, side, piece] = table?.[code] ?? [];
  const text = unicode || glyph.char;
  const size = points(glyph.size);
  const x = points(glyph.x);
  const y = points(glyph.y);
  const [width, height, depth, italic] = metrics(name, code, size, points(glyph.width));
  const script = /^(cm|lm)b?sy$/.test(family) && /^[A-Z]$/.test(symbol);
  const extensible = role === "DELIM_PIECE" || (role === "RADICAL" && piece)
    || (encoding === "OMX" && Object.hasOwn(data.metrics, name) && data.pieces.includes(code));
  return {
    glyph, font, size, x0: x, x1: x + width, y0: y - depth, y1: y + height, y, italic,
    encoding, variant: script ? "script" : variant, symbol, text, command, atom, role,
    base: base ?? symbol, rank, side, piece, extensible,
  };
}

function comparisonGlyph(g) {
  return {
    index: g.glyph.index, char: (g.text || "?").normalize("NFKC"),
    x: rounded(g.x0, 2), y: rounded(g.y, 2), size: rounded(g.size, 2), font: g.glyph.type3 ? "Type3" : g.font,
    width: rounded(g.x1 - g.x0, 2),
    extension: g.encoding === "OMX", accent: ACCENTS.has(g.symbol), bold: /^(CMBX|CMMIB|CMBSY|CMB\d)/.test(g.font),
  };
}

function oddCharacters(glyphs) {
  const odd = [];
  for (const g of glyphs) {
    if (g.font.startsWith("CMEX") || !g.glyph.char) continue;
    const pdf = normalize(g.glyph.char);
    const actual = normalize(g.text);
    if (pdf !== actual && !/\p{C}|\p{Z}/u.test(pdf)) odd.push(actual + "≠" + pdf);
  }
  return odd;
}

module.exports = { MATH, MATH_ONLY, resolveGlyph, comparisonGlyph, oddCharacters, points, rounded };
