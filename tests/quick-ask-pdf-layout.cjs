// quick-ask-suite: portable
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const { openDocument } = require("../src/quick-ask/pdfjs/index");
const { recognizePdfPage } = require("../src/quick-ask/pdf-layout");

const file = require.resolve("../src/quick-ask/pdf-layout-008/index.mjs");

test("008 is pinned and the first page loads it lazily", () => {
  assert.equal(createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
    "382995fc700852d928127f0051824bd77ca855ab81df8247f128e4b4c6940ce5");
  assert.equal(require.cache[file], undefined);
});

async function fixture(t, step, render) {
  const events = [], canvases = [];
  const warn = t.mock.method(console, "warn", () => {});
  const document = {
    async getPage(number) {
      const record = name => {
        events.push(name + number);
        step(name, number);
      };
      record("open");
      return {
        getViewport: () => ({ width: 100, height: 120, transform: [1, 0, 0, -1, 0, 120] }),
        async getTextContent() { record("text"); return { items: [], styles: {} }; },
        render: render ?? (() => ({ cancel() {}, promise: Promise.resolve().then(() => record("render")) })),
        async getOperatorList() { record("ops"); return { fnArray: [], argsArray: [] }; },
        cleanup() { record("close"); },
      };
    },
  };
  const OPS = {};
  const pdf = await openDocument(new Uint8Array(), async () => ({
    OPS, AnnotationMode: { DISABLE: 0 },
    getDocument: () => ({ promise: Promise.resolve(document), destroy() {} }),
  }));
  t.after(() => pdf.release());
  const original = globalThis.OffscreenCanvas;
  t.after(() => {
    if (original === undefined) delete globalThis.OffscreenCanvas;
    else globalThis.OffscreenCanvas = original;
  });
  globalThis.OffscreenCanvas = function(width, height) {
    const context = {
      fillRect() {}, drawImage() {},
      getImageData: (x, y, w, h) => ({ data: new Uint8Array(w * h * 4).fill(255) }),
    };
    const canvas = { width, height, getContext: () => context };
    canvases.push(canvas);
    return canvas;
  };
  const read = (number, signal, select, checkedBoxes) => recognizePdfPage(pdf,
    { number, items: [], lines: [{ text: number === 1 ? "unchanged" : "" }], checkedBoxes }, signal, select);
  return { document, OPS, events, canvases, warn, read };
}

test("checked glyphs use the same cropped and rotated viewport as the heat map", async t => {
  const { document, read } = await fixture(t, () => {});
  const page = await document.getPage(1);
  document.getPage = async () => page;
  page.getViewport = () => ({ width: 100, height: 120, rotation: 90, transform: [0, 1, 1, 0, -10, -20] });
  let boxes;
  await read(1, undefined, (_, { input }) => { boxes = input.checkedBoxes; }, [[23, 45, 39, 52]]);
  assert.deepEqual(boxes, [[35, 3, 42, 19]]);
});

test("008 gets hand-computed image boxes even with a cancellation signal", async t => {
  const { document, OPS, read, warn } = await fixture(t, () => {});
  const page = await document.getPage(1);
  document.getPage = async () => page;
  Object.assign(OPS, { transform: 1, paintImageXObject: 2 });
  page.getOperatorList = t.mock.fn(async () => ({
    fnArray: [1, 2], argsArray: [[10, 0, 0, 20, 5, 30], []],
  }));
  let images;
  await read(1, new AbortController().signal, (_, { input }) => { images = input.images; });
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(page.getOperatorList.mock.callCount(), 1);
  assert.deepEqual(images, [[5, 70, 15, 90]]);
});

test("serial rendering releases failed, successful and resampling canvases", async t => {
  const { read, events, canvases, warn } = await fixture(t, (name, n) => {
    if (n === 1 && name === "render") throw Error("render failed");
    if (n === 2 && name === "ops") throw Error("bad operator list");
  });
  await Promise.all([assert.rejects(read(1), /render failed/), assert.rejects(read(2), /bad operator list/), read(3)]);
  assert.deepEqual(events.filter(e => /open|close/.test(e)), ["open1", "close1", "open2", "close2", "open3", "close3"]);
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(canvases.length, 4);
  assert.ok(canvases.every(c => c.width === 0 && c.height === 0));
});

test("aborting a queued page skips opening it and does not poison the next call", async t => {
  const controller = new AbortController();
  const { read, events, warn } = await fixture(t, (name, n) => {
    if (n === 1 && name === "text") controller.abort();
  });
  await Promise.all([read(1), assert.rejects(read(2, controller.signal), { name: "AbortError" }), read(3)]);
  assert.deepEqual(events.filter(e => e.startsWith("open")), ["open1", "open3"]);
  assert.equal(warn.mock.callCount(), 0);
});

for (const stage of ["open", "text", "render", "ops"]) {
  test("abort after " + stage + " propagates without another stage or a warning", async t => {
    const controller = new AbortController();
    const { read, events, canvases, warn } = await fixture(t, (name, n) => {
      if (n === 1 && name === stage) controller.abort();
    });
    await assert.rejects(read(1, controller.signal), { name: "AbortError" });
    assert.deepEqual(events.slice(-2), [stage + "1", "close1"]);
    assert.equal(canvases.length, ["render", "ops"].includes(stage) ? 1 : 0);
    await read(2);
    assert.equal(events.at(-1), "close2");
    assert.equal(warn.mock.callCount(), 0);
    assert.ok(canvases.every(c => c.width === 0 && c.height === 0));
  });
}

test("Stop cancels the pending 008 drawing task and releases its listener and canvas", async t => {
  const { getEventListeners } = require("node:events");
  const controller = new AbortController();
  const task = Promise.withResolvers();
  const cancel = t.mock.fn(() => task.reject(Error("drawing cancelled")));
  const { read, events, canvases, warn } = await fixture(t, () => {}, () => {
    queueMicrotask(() => controller.abort());
    return { promise: task.promise, cancel };
  });
  await assert.rejects(read(1, controller.signal), { name: "AbortError" });
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(events.at(-1), "close1");
  assert.equal(warn.mock.callCount(), 0);
  assert.ok(canvases.every(c => !c.width && !c.height));
});

test("completed recognition removes the cancellation listener", async t => {
  const { getEventListeners } = require("node:events");
  const { read } = await fixture(t, () => {});
  const controller = new AbortController();
  await read(1, controller.signal);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

async function preparation(t, fail = () => false) {
  const { createPdfFiles } = require("../src/quick-ask/pdf-files");
  const { document, OPS, warn } = await fixture(t, () => {});
  const events = [], contents = [];
  document.numPages = 2;
  Object.assign(OPS, { transform: 1, paintImageXObject: 2 });
  const text = number => "Page " + number + " " + "body ".repeat(320).trim();
  document.getPage = async number => {
    const record = name => events.push(name + number);
    const list = { fnArray: [1, 2], argsArray: [[10, 0, 0, 20, number, 30], ["image"]] };
    return {
      view: [0, 0, 100, 120],
      getViewport() {
        record("viewport");
        return { width: 100, height: 120, rotation: 0, transform: [1, 0, 0, -1, 0, 120] };
      },
      async getTextContent() {
        record("text");
        const item = { str: text(number), transform: [10, 0, 0, 10, 5, 100], width: 90, height: 10 };
        const content = { items: [item], styles: {}, lang: "private" };
        contents.push(content);
        return content;
      },
      async getOperatorList() {
        record("ops");
        if (fail()) throw Error("bad operators");
        return list;
      },
      render() { record("draw"); return { promise: Promise.resolve() }; },
      cleanup() {
        record("close");
        list.fnArray.length = list.argsArray.length = 0;
      },
    };
  };
  const files = createPdfFiles({
    readBinary: async () => new Uint8Array(),
    loadPdfJs: async () => ({
      OPS, AnnotationMode: { DISABLE: 0 },
      getDocument: () => ({ promise: Promise.resolve(document), destroy() {} }),
    }),
  });
  return { files, events, contents, warn, text };
}

for (const mode of ["full", "picked", "selection"]) {
  test(mode + " recognition reads text and operators once and keeps both cleanups", async t => {
    const { files, events, text, warn } = await preparation(t);
    const path = "paper.pdf";
    const expected = number => ({ number, kind: "text", text: text(number) });
    if (mode === "selection") {
      await files.prepare(path, { includeImages: true, selections: [{ spans: [{ page: 1, first: 0, last: 0, count: 1 }] }] });
    } else {
      const full = mode === "full";
      const result = await files.prepare(path, { firstAttachment: full, pages: [1], includeImages: true });
      assert.deepEqual(result, { path, content: full ? "full" : "pages", totalPages: 2,
        pages: full ? [expected(1), expected(2)] : [expected(1)] });
    }
    assert.equal(warn.mock.callCount(), 0);
    const visits = events.filter(e => !e.startsWith("viewport"));
    assert.deepEqual(visits, mode === "full"
      ? ["text1", "ops1", "close1", "text2", "ops2", "close2", "draw1", "close1", "draw2", "close2"]
      : ["text1", "ops1", "close1", "draw1", "close1"]);
  });
}

test("text-only reads and searches do no layout work", async t => {
  const { openBook } = require("../src/quick-ask/pdf-tool-pages");
  const { files, events, text } = await preparation(t);
  const book = await openBook(files, "paper.pdf", true);
  t.after(() => book.release());
  assert.equal(await book.text(1), text(1));
  await files.prepare("paper.pdf", { firstAttachment: false, pages: [2], includeImages: false });
  assert.deepEqual(events, ["text1", "ops1", "close1", "text2", "ops2", "close2"]);
});

test("a failed text visit operator list is retried at layout and keeps the recognition error", async t => {
  const { files, events } = await preparation(t, () => true);
  const result = await files.prepare("paper.pdf", { firstAttachment: false, pages: [1], includeImages: true });
  assert.deepEqual(result, { error: "recognition", reason: "bad operators" });
  assert.deepEqual(events.filter(e => !e.startsWith("viewport")),
    ["text1", "ops1", "close1", "text1", "draw1", "ops1", "close1"]);
});

test("only text and computed boxes survive cleanup, for one recognition of the matching items", async t => {
  const { files, events, contents } = await preparation(t);
  const pdf = await files.open("paper.pdf");
  t.after(() => pdf.release());
  const first = await pdf.readPage(1, () => true);
  const second = await pdf.readPage(2, () => true);
  const layout = { async renderPage(page) { return { text: await page.getTextContent() }; } };
  const render = page => pdf.renderLayout(page.number, layout, null, null, page.checkedBoxes, page.items);
  const b = await render(second);
  const a = await render({ ...first });
  assert.equal(b.text, contents[1]);
  assert.equal(a.text, contents[0]);
  assert.deepEqual(b.images, [[2, 70, 12, 90]]);
  assert.deepEqual(a.images, [[1, 70, 11, 90]]);
  const again = await render(first);
  assert.notEqual(again.text, a.text);
  assert.deepEqual(again, a);
  assert.deepEqual(events.filter(e => /text|ops/.test(e)), ["text1", "ops1", "text2", "ops2", "text1", "ops1"]);
});
