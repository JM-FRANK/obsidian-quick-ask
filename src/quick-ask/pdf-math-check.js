const { MATH } = require("./pdf-math-fonts");
const data = require("./pdf-math-data");
const { createTypesetter } = require("./pdf-math-boxes");

const OPERATORS = new Set("exp log min max cos sin det tan arg sup inf lim dim ker gcd ln".split(" "));
// Only the serializer's vocabulary. In particular, AMS also provides
// commands that register operators and labels in the input jax.
const COMMANDS = new Set([
  ...Object.values(data.encodings).flat().map(entry => entry?.[2]),
  ...Object.values(data.alphabets), ...Object.values(data.accentCommands),
  ...Array.from(OPERATORS, name => "\\" + name),
  "\\ldots", "\\cdots", "\\left", "\\right", "\\limits", "\\mathit", "\\notin",
  "\\sqrt", "\\frac", "\\tfrac", "\\atop", "\\overline", "\\underline",
  "\\{", "\\}", "\\#", "\\%", "\\&", "\\_",
]);

function ungroup(text) {
  // Remove redundant braces around a scripted base, never an argument
  // (including the second argument of a fraction).
  const group = /^\{\s*(\\left\s*)?(\(|\[|\\langle|\\\||\\lbrace|\\vert|\\(hat|tilde|bar|vec|dot|ddot|check|widehat|widetilde|overline|boldsymbol|mathbf|mathcal|mathrm|mathbb)\b)/;
  const argument = /(\\(math[a-z]+|text[a-z]*|hat|tilde|bar|vec|dot|ddot|check|breve|acute|grave|widehat|widetilde|overline|underline|sqrt|t?frac|operatorname|mskip|begin|end)|[_^])$/;
  const stack = [];
  const remove = new Set();
  let previous;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "{") {
      const before = text.slice(0, i).trimEnd();
      const denominator = previous && previous.end === before.length && previous.fraction;
      stack.push({ start: i, fraction: /\\t?frac$/.test(before),
        unwrap: !denominator && !argument.test(before) && group.test(text.slice(i)) });
    } else if (text[i] === "}" && stack.length) {
      previous = stack.pop();
      previous.end = i + 1;
      if (previous.unwrap && /^\s*[_^]/.test(text.slice(i + 1))) {
        remove.add(previous.start);
        remove.add(i);
      }
    }
  }
  return text.split("").filter((_, i) => !remove.has(i)).join("");
}

function clean(latex) {
  let text = latex.replace(/\\mskip\s*-?[\d.]+\s*mu/g, " ").replace(/\{\}/g, "");
  let previous;
  do {
    previous = text;
    text = text.replace(/\\mathrm\{([A-Za-z]+)\}\s*\\mathrm\{([A-Za-z]+)\}/g,
      (all, a, b) => OPERATORS.has(a) || OPERATORS.has(b) ? all : "\\mathrm{" + a + b + "}");
  } while (text !== previous);
  return ungroup(text).replace(/\\mathrm\{([,.()[\]])\}/g, "$1")
    .replace(/\\mathrm\{([a-z]+)\}/g, (all, op) => OPERATORS.has(op) ? "\\" + op + " " : all)
    .replace(/\\nolimits/g, "").replace(/ +/g, " ").replace(/ ?([,\]\[()|]) ?/g, "$1")
    .replace(/\{ /g, "{").replace(/ \}/g, "}").trim();
}

const SAME = {
  "∥": "‖", "∣": "|", "\u0302": "^", "ˆ": "^", "\u0303": "~", "˜": "~", "\u0304": "ˉ", "¯": "ˉ",
  "\u0307": "˙", "\u0308": "¨", "∗": "*", "∖": "\\", "ℓ": "l", "ϵ": "ε", "…": ".", "·": "⋅",
  "•": "∙", "◦": "∘", "▷": "▹", "◁": "◃", "©": "◯", "○": "◯", "★": "⋆", "\ue020": "\u0338",
  "◼": "■", "’": "′",
};

function characters(glyphs, rendered) {
  const result = [];
  for (const [index, g] of glyphs.entries()) {
    let text = g.char;
    if (rendered) {
      text = text === "⋯" ? "⋅⋅⋅" : text.normalize("NFKC").replaceAll(" ", "");
      const split = text.normalize("NFD");
      if (split.includes("\u0338")) text = split;
    }
    for (const char of text) {
      if (char !== "√") result.push({ ...g, index, char: rendered ? SAME[char] ?? char : char });
    }
  }
  return result.sort((a, b) => a.x - b.x || b.y - a.y);
}

function baseline(glyphs) {
  let plain = glyphs.filter(g => !g.extension && !g.accent);
  if (!plain.length) plain = glyphs;
  const size = Math.max(...plain.map(g => g.size));
  const large = plain.filter(g => g.size > size * 0.9);
  let row = [], y;
  for (const g of large) {
    const near = large.filter(h => Math.abs(g.y - h.y) < 0.5);
    if (near.length > row.length || (near.length === row.length && g.y > y)) {
      row = near;
      y = g.y;
    }
  }
  return { size, y };
}

function sameFont(g, h) {
  const name = g.font;
  const letter = /[\p{L}\p{N}]/u.test(g.char);
  if (letter && (!name?.trim() || /^(Type\s*3|unknown|unnamed)/i.test(name))) return false;
  if (letter && /^(MSBM|BBOLD|DSROM|BBM)|Blackboard|DoubleStruck/i.test(name)) return h.variant === "double-struck";
  const bold = g.bold || /^(?:CM(?:BX|MIB|BSY|B\d|SSBX)|LM(?:BX|MIB|BSY)|EU[FS]B|LinLibertineTB)|Bold|-Medi/i.test(name);
  if (bold !== h.variant.includes("bold")) return false;
  if (!letter) return true;
  if (/^EUF|Fraktur/i.test(name)) return h.variant.includes("fraktur");
  if (/^(EUS|RSFS)|Script|Calligraphic/i.test(name) || (/^(CM|LM)B?SY/i.test(name) && /^[A-Z]$/.test(g.char))) {
    return /calligraphic|script/.test(h.variant);
  }
  if (/^(CM|LM)TT/i.test(name)) return h.variant === "monospace";
  if (/^(CM|LM)SS/i.test(name)) return h.variant.includes("sans-serif");
  return !/double-struck|fraktur|calligraphic|script|monospace|sans-serif/.test(h.variant);
}

function side(g, bar) {
  const x = g.x + g.width / 2;
  return x < bar.x0 || x > bar.x1 ? 0 : g.y > bar.y ? 1 : -1;
}

function sameLayout(pairs, rules, bars, scale) {
  // Compare the two sets of characters at each bar in matched order.
  const remaining = bars.slice();
  for (const rule of rules) {
    const index = remaining.findIndex(bar => !!bar.root === rule.root
      && pairs.every(([g, h]) => side(g, rule) === side(h, bar)));
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  const plain = [];
  for (const pair of pairs) {
    const [g, h] = pair;
    if (g.accent) {
      // TeX and CHTML include the italic skew in the accent's offset.
      const base = pairs.find(([, q]) => q.index === h.base);
      if (!base || g.y < base[0].y - 0.5 || g.y > base[0].y + g.size / 2
          || Math.abs(g.x - base[0].x - (h.x - base[1].x) * scale) > 0.03 * g.size) return false;
      continue;
    }
    let neighbour = true;
    for (let j = plain.length - 1; j >= 0; j--) {
      const [p, q] = plain[j];
      // Numerators and denominators are centred independently.
      if (g.x - p.x > 0.5 && q.x - h.x > 0.5 && !rules.some(r => side(p, r) * side(g, r) < 0)) return false;
      if (!neighbour || Math.abs(g.y - p.y) >= 0.5) continue;
      neighbour = false;
      // Justification stretches the glue around operators and relations.
      // Nothing stretches between two digits: a gap there separates numbers.
      const both = p.char + g.char;
      const limit = /^\d\d$/.test(both) ? 0.25 : 0.6;
      if (g.x - p.x - p.width > limit * p.size
          && (h.x - q.x - q.width) * scale < limit * p.size / 2 && /^[\p{L}\p{N}.,]{2}$/u.test(both)) return false;
    }
    plain.push(pair);
  }
  return true;
}

function matches(formula, boxes) {
  const roots = formula.glyphs.filter(g => g.char === "√");
  const rules = formula.rules.map(r => ({ ...r, root: roots.some(g => Math.abs(g.x + g.width - r.x0) < 0.5) }));
  const accents = formula.glyphs.filter(g => g.accent).length;
  if (boxes.accents !== accents || boxes.rules.length !== rules.length
      || boxes.rules.filter(r => r.root).length !== roots.length) return false;
  const page = characters(formula.glyphs, false);
  const output = characters(boxes.glyphs.filter(g => !g.accent || accents), true);
  if (!page.length || !output.length) return false;
  const a = baseline(page), b = baseline(output);
  const scale = a.size / b.size;
  if (!(scale > 0 && Number.isFinite(scale))) return false;
  const groups = new Map();
  for (const g of output) {
    if (!groups.has(g.char)) groups.set(g.char, []);
    groups.get(g.char).push(g);
  }
  const pairs = [];
  for (const g of page) {
    if (g.y > a.y + 0.5 && /[0-9*∗†‡]/.test(g.char) && !MATH.test(g.font)) return false;
    const group = groups.get(SAME[g.char] ?? g.char);
    const h = group?.shift();
    if (!h) return false;
    pairs.push([g, h]);
  }
  if (output.length !== pairs.length) return false;

  function errors() {
    let count = 0;
    for (const [g, h] of pairs) {
      const dy = g.y - a.y, shift = h.y - b.y;
      if (!g.extension && !h.extension && !g.accent && (Math.abs(g.size - h.size * scale) > 0.7
          || Math.abs(dy - shift * scale) > (dy * shift > 1 ? 1.2 : 1))) count++;
    }
    return count;
  }
  // A repeated letter above and below a bar can trade places in the
  // horizontal sort after centring. Keep a swap only if it improves the fit.
  let best = errors();
  for (let i = 0; best && i < pairs.length; i++) {
    for (let j = i + 1; best && j < pairs.length; j++) {
      const p = pairs[i][1], q = pairs[j][1];
      if (p.char !== q.char || Math.abs(p.x - q.x) > 1.5 || Math.abs(p.y - q.y) < 3) continue;
      pairs[i][1] = q;
      pairs[j][1] = p;
      const next = errors();
      if (next < best) best = next;
      else {
        pairs[i][1] = p;
        pairs[j][1] = q;
      }
    }
  }
  return !best && sameLayout(pairs, rules, boxes.rules, scale) && pairs.every(([g, h]) => sameFont(g, h));
}

function checkedLatex(formula, typeset) {
  if (formula.broken || formula.rows || formula.loose || formula.odd.length || !formula.latex) return null;
  const text = clean(formula.latex);
  if (!text || /[$\r\n]/.test(text) || text.match(/\\(?:[A-Za-z]+|.|$)/g)?.some(c => !COMMANDS.has(c))) return null;
  for (const latex of new Set([text, text.replaceAll("\\frac", "\\tfrac")])) {
    try {
      const boxes = typeset(latex);
      if (boxes && matches(formula, boxes)) return latex;
    } catch {
      return null;
    }
  }
  return null;
}

function createFormulaCheck(loadMathJax) {
  async function load() {
    try {
      const typeset = createTypesetter(await loadMathJax());
      const probe = typeset("\\frac{x}{2}");
      if (probe?.glyphs.length !== 2 || probe.rules.length !== 1
          || probe.glyphs[0].y <= probe.glyphs[1].y) throw Error("Unexpected MathJax boxes");
      return typeset;
    } catch (error) {
      console.warn("Quick Ask: PDF formula verification unavailable", error);
      return null;
    }
  }
  let instance;
  return async formulas => {
    if (!formulas.length) return [];
    instance ??= load();
    const typeset = await instance;
    if (!typeset) return [];
    const accepted = [];
    for (const formula of formulas) {
      const latex = checkedLatex(formula, typeset);
      if (latex) accepted.push({ glyphs: formula.glyphs, latex });
    }
    return accepted;
  };
}

module.exports = { createFormulaCheck, checkedLatex, matches };
