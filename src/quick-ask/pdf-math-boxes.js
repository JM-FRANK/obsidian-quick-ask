// The TeX font in MathJax 4 changed the horizontal offsets of accents.
// Use Computer Modern's skew kern as in the PDF and MathJax 3. Groups
// are indexed by half mu (1/36 em in cmmi10 and cmsy10, 1.15 times
// that in cmmib10 and cmbsy10). Upright fonts have no skew kern.
function setTeXSkew(font) {
  const italic = ["VWYabijkmnγκλπσωϖ", "LUguvxαμντυ", "DHKceorsyzΠΥΨδηιϵχ",
    "BCEFGMNOPQRSTXZlpqtwΓΘΞΣΦΩβζθρϕεϑϱςφ", "Iξψ", "A", "JdfΔΛ"];
  const calligraphic = ["", "ITV", "K", "DNPRUWY", "EFGHOQ", "BCLMSXZ", "J", "A"];
  function set(variant, letters, skew) {
    const { chars } = font.variant[variant];
    for (const letter of letters) {
      const code = letter.codePointAt(0);
      const data = chars[chars[code]?.[3]?.smp ?? code];
      if (Array.isArray(data)) data[3].sk = skew;
    }
  }
  // Double-struck, fraktur, sans-serif and typewriter letters.
  const { chars } = font.variant.normal;
  for (let code = 0x1D504; code <= 0x1D6A3; code++) if (Array.isArray(chars[code])) chars[code][3].sk = 0;
  set("normal", "ℂℍℕℙℚℝℤℭℌℑℜℨ", 0);
  for (const bold of [false, true]) {
    const unit = (bold ? 1.15 : 1) / 36;
    const variant = bold ? "bold-italic" : "italic";
    set(bold ? "bold" : "normal", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyzΓΔΘΛΞΠΣΥΦΨΩ0123456789", 0);
    set(bold ? "bold" : "normal", "ℓ℘", 4 * unit);
    set(variant, "h", -unit);
    italic.forEach((letters, i) => set(variant, letters, i * unit));
    calligraphic.forEach((letters, i) => set(bold ? "-tex-bold-calligraphic" : "-tex-calligraphic", letters, i * unit));
  }
}

function createInput(api, tables) {
  // AMS registers fresh macro tables globally. The new parser keeps its
  // own references, so put the note parser's registrations back at once.
  const registry = api.input.tex.MapHandler.MapHandler;
  const saved = tables.map(name => registry.getMap(name));
  let input;
  try {
    input = new api.input.tex_ts.TeX({ packages: ["base", "ams", "boldsymbol"] });
  } finally {
    for (const map of saved) if (map) registry.register(map);
  }
  // Both versions set stretchy on the shared operator definition.
  for (const entry of input.configuration.handlers.get("macro")._configuration) {
    const map = entry.item;
    if (!map.name.endsWith("mathchar0mo")) continue;
    entry.item = Object.create(map);
    entry.item.parser = (parser, token) => map.parser(parser, {
      char: token.char, attributes: { ...token.attributes },
    });
  }
  return input;
}

function createOutput4(mathJax, unknown) {
  const { CHTML } = mathJax._.output.chtml_ts;
  // CHTML 4 writes genericFont on its constructor and annotates the
  // character tables while constructing a font. Keep both writes private.
  class Output extends CHTML {}
  const Font = mathJax.startup.output.font.constructor;
  class Metrics extends Font {
    static defaultChars = structuredClone(Font.defaultChars);
    static defaultCssFonts = structuredClone(Font.defaultCssFonts);

    // Dynamic entries start a load and delete themselves before throwing
    // a retry. Only read concrete metrics, even on repeated lookups.
    getChar(name, code) {
      const char = this.variant[name].chars[code];
      if (char && !Array.isArray(char)) throw unknown;
      return char;
    }
    getDelimiter(code) {
      const delim = this.delimiters[code];
      if (delim && !("dir" in delim)) throw unknown;
      return delim;
    }
  }
  const output = new Output({ fontData: Metrics, linebreaks: { inline: false } });
  setTeXSkew(output.font);
  return output;
}

// CHTML wrappers, in points at a nominal 10 pt. Obsidian's
// renderMath exposes the rendered element, not the character positions.
function createTypesetter(mathJax) {
  const api = mathJax?._;
  const major = /^([34])\./.exec(mathJax?.version)?.[1];
  if (!api || !major) throw Error("Expected MathJax 3 or 4 internals");
  const adaptor = new api.adaptors.HTMLAdaptor.HTMLAdaptor(globalThis);
  // Unknown characters would otherwise trigger CHTML's DOM measurement.
  const unknown = new Error("No MathJax font metrics");
  const { output, horizontal, surd, tables } = major === "3"
    ? { output: new api.output.chtml_ts.CHTML({ fontURL: "." }), horizontal: 2,
      surd: w => w.childNodes[w.surd], tables: ["ams-declare-ops"] }
    : { output: createOutput4(mathJax, unknown), horizontal: "h",
      surd: w => w.surd, tables: ["new-Command", "new-Delimiter", "new-Environment"] };
  output.measureTextNode = () => { throw unknown; };
  const input = createInput(api, tables);
  const doc = new api.handlers.html.HTMLDocument.HTMLDocument(globalThis.document, adaptor, {
    InputJax: input, OutputJax: output,
  });
  return latex => {
    // STATE.CONVERT stops before output. A TeX error is local to this formula.
    const root = doc.convert(latex, { display: false, end: 20 });
    let invalid = false;
    root.walkTree(node => {
      if (node.isKind("merror")) invalid = true;
      // At TeX's minimum size a second script on an already scripted
      // atom can look identical to a script on the preceding script.
      if (node.isKind("msubsup")) {
        let base = node.childNodes[0];
        while (base.childNodes.length === 1 && (base.isKind("TeXAtom") || base.isKind("mrow"))) {
          base = base.childNodes[0];
        }
        if (base.isKind("msubsup")) invalid = true;
      }
    });
    if (invalid) return null;
    root.setTeXclass(null);
    output.setDocument(null);
    output.math = { root, display: false, outputData: {},
      metrics: { em: 16, ex: 8, containerWidth: 1e6, lineWidth: 1e6, scale: 1 } };
    output.pxPerEm = 16;
    output.nodeMap = new Map();
    try {
      return readBoxes(output.factory.wrap(root), horizontal, surd);
    } catch (error) {
      if (error === unknown) return null;
      throw error;
    } finally {
      output.nodeMap = null;
      output.math = null;
    }
  };
}

// Replay the wrapper's layout into a scratch box. append uses the current
// width as the origin. combine explicitly supplies both coordinates.
function placements(wrapper, surd) {
  const proto = Object.getPrototypeOf(wrapper.getBBox());
  const calls = [];
  const scratch = Object.assign(Object.create(proto), {
    w: 0, h: 0, d: 0, L: 0, R: 0, ic: 0, sk: 0, dx: 0, scale: 1, rscale: 1, pwidth: "",
    append(box) {
      calls.push({ box, x: this.w, y: 0 });
      proto.append.call(this, box);
    },
    combine(box, x = 0, y = 0) {
      calls.push({ box, x, y });
      proto.combine.call(this, box, x, y);
    },
  });
  wrapper.computeBBox(scratch);
  const remaining = new Map(wrapper.childNodes.map(child => [child.bbox, child]));
  if (surd) remaining.set(surd.bbox, surd);
  for (const call of calls) {
    call.child = remaining.get(call.box);
    remaining.delete(call.box);
  }
  // Radicals, in particular, combine a synthetic box for their contents.
  for (const call of calls) {
    if (call.child) continue;
    call.child = wrapper.node.isKind("msqrt") || wrapper.node.isKind("mroot")
      ? wrapper.childNodes[wrapper.base] : remaining.values().next().value;
    if (call.child) remaining.delete(call.child.bbox);
  }
  return calls;
}

function readBoxes(top, horizontal, getSurd) {
  const result = { glyphs: [], rules: [], accents: 0 };
  function put(char, x, y, size, extension, accent, variant, width = 0) {
    if (!char || /[\s\u200b\u2061-\u2064√]/u.test(char)) return;
    if (!Number.isFinite(x + y + size) || !variant) throw Error("Invalid MathJax character box");
    result.glyphs.push({ char, x, y, size, extension, accent, variant, width });
  }
  function visit(w, x, y, size, extension = false, accent = false) {
    const { node, childNodes } = w;
    const { kind, attributes } = node;
    if (kind === "text") {
      const { variant } = w.parent;
      for (const code of w.remappedText(node.getText(), variant)) {
        const [, , width, data] = w.getVariantChar(variant, code);
        put(String.fromCodePoint(code), x, y, size, extension || /^(TEX-)?S\d/.test(data?.f), accent, variant, width * size);
        x += width * size;
      }
      return;
    }
    if (kind === "mo") {
      const { stretch, variant } = w;
      if (stretch.dir && w.size === null) w.getStretchedVariant([]);
      const text = w.getText();
      if (text === "―") {
        result.rules.push({ x0: x, x1: x + w.getBBox().w * size, y: y + 0.25 * size });
        return;
      }
      if (stretch.dir && w.size < 0) {
        if (accent && stretch.dir === horizontal) return put(text, x, y, size, true, true, variant);
        const parts = stretch.stretch;
        const box = w.getBBox();
        const shifts = [box.h, 0, 0.5 - box.d, 0];
        for (const i of parts.length === 4 ? [0, 1, 3, 1, 2] : [0, 1, 2]) {
          if (parts[i]) put(String.fromCodePoint(parts[i]), x, y + shifts[i] * size, size, true, accent, variant);
        }
        return;
      }
      if ((attributes.get("symmetric") && stretch.dir !== horizontal) || attributes.get("largeop")) {
        y += w.getCenterOffset() * size;
      }
      if (node.getProperty("mathaccent")) {
        x += w.getAccentOffset() * size;
        accent = true;
      }
      for (const child of childNodes) {
        visit(child, x, y, size, extension || /op$|size/.test(variant), accent);
        x += child.getBBox().w * size;
      }
      return;
    }
    const radical = kind === "msqrt" || kind === "mroot";
    if (kind === "mfrac" && w.length2em(String(attributes.get("linethickness")), 0.06)) {
      result.rules.push({ x0: x, x1: x + w.getBBox().w * size, y: y + 0.25 * size });
    }
    const over = (kind === "mover" || kind === "munderover") && w.scriptChild && childNodes[node.over];
    const mark = over && over.coreMO()?.node;
    const accented = mark && mark.isKind("mo") && mark.getText() !== "―"
      && (mark.getProperty("mathaccent") || attributes.get("accent") === true);
    const start = result.glyphs.length;
    if (accented) result.accents++;
    const surd = radical && getSurd(w);
    for (const call of placements(w, surd)) {
      const { child, box } = call;
      if (!child || child === surd) continue;
      const ratio = box.rscale;
      // CHTML centres the two parts in CSS, after computing the box.
      const dx = kind === "mfrac" ? (w.getBBox().w - box.w * ratio) / 2 : call.x;
      if (radical && child === childNodes[w.base]) {
        result.rules.push({ x0: x + dx * size, x1: x + w.getBBox().w * size, y: y + w.getBBox().h * size, root: true });
      }
      const offset = result.glyphs.length;
      visit(child, x + (dx + box.L * ratio) * size, y + call.y * size, size * ratio,
        extension, accent || (accented && child === over));
      if (accented && child === over && result.glyphs[offset]) result.glyphs[offset].base = start;
    }
  }
  const box = top.getOuterBBox();
  visit(top, box.L * box.rscale * 10, 0, box.rscale * 10);
  return result;
}

module.exports = { createTypesetter };
