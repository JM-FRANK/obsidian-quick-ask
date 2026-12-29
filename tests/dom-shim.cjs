// A deliberately small DOM for tests that need a real CodeMirror EditorView.
// CodeMirror measures and mutates elements but a test never reads pixels, so
// this stores attributes, classes, children, and text without doing layout.
// Obsidian's own export is mocked the same way in tests/helpers.cjs.

function createElement(tag = 'div') {
  const element = {
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 100,
    scrollWidth: 400,
    clientHeight: 100,
    clientWidth: 400,
    offsetHeight: 100,
    offsetWidth: 400,
    children: [],
    childNodes: [],
    parentNode: null,
    attributes: {},
    dataset: {},
    style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
    textContent: '',
    classList: {
      add(...names) { for (const name of names) element.classList._set.add(name); },
      remove(...names) { for (const name of names) element.classList._set.delete(name); },
      contains(name) { return element.classList._set.has(name); },
      toggle(name, force) {
        const on = force === undefined ? !element.classList.contains(name) : force;
        if (on) element.classList.add(name); else element.classList.remove(name);
        return on;
      },
      _set: new Set(),
    },
    // className and classList are two views of the same class set.
    get className() { return [...element.classList._set].join(' '); },
    set className(value) {
      element.classList._set = new Set(String(value).split(/\s+/).filter(Boolean));
    },
    setAttribute(name, value) { element.attributes[name] = String(value); },
    getAttribute(name) { return Object.hasOwn(element.attributes, name) ? element.attributes[name] : null; },
    removeAttribute(name) { delete element.attributes[name]; },
    hasAttribute(name) { return Object.hasOwn(element.attributes, name); },
    addEventListener(type, listener) { (element._listeners[type] ??= []).push(listener); },
    removeEventListener(type, listener) {
      element._listeners[type] = (element._listeners[type] ?? []).filter((entry) => entry !== listener);
    },
    dispatchEvent(event) {
      if (!event.target) event.target = element;
      for (const listener of element._listeners[event.type] ?? []) listener(event);
      if (event.bubbles && !event.propagationStopped) element.parentNode?.dispatchEvent?.(event);
      return true;
    },
    _listeners: {},
    appendChild(child) {
      child.parentNode = element;
      element.children.push(child);
      element.childNodes.push(child);
      return child;
    },
    insertBefore(child, before) {
      const index = element.children.indexOf(before);
      child.parentNode = element;
      if (index < 0) element.children.push(child); else element.children.splice(index, 0, child);
      element.childNodes.push(child);
      return child;
    },
    removeChild(child) {
      element.children = element.children.filter((entry) => entry !== child);
      element.childNodes = element.childNodes.filter((entry) => entry !== child);
      child.parentNode = null;
      return child;
    },
    replaceChild(next, previous) {
      const index = element.children.indexOf(previous);
      if (index >= 0) element.children[index] = next;
      next.parentNode = element;
      return previous;
    },
    remove() { if (element.parentNode) element.parentNode.removeChild(element); },
    // Obsidian extends Element with these helpers; the shim mirrors them so a
    // real view can be mounted in a test.
    empty() {
      while (element.children.length > 0) element.removeChild(element.children[0]);
      element.childNodes = [];
      element.textContent = '';
    },
    setText(text) { element.empty(); element.textContent = String(text); return element; },
    createEl(tag, options = {}) {
      const child = element.ownerDocument.createElement(tag);
      if (options.cls) child.className = options.cls;
      if (options.text !== undefined) child.textContent = String(options.text);
      return element.appendChild(child);
    },
    createDiv(options = {}) { return element.createEl('div', options); },
    addClass(...names) { element.classList.add(...names); return element; },
    removeClass(...names) { element.classList.remove(...names); return element; },
    toggleClass(name, force) { element.classList.toggle(name, force); return element; },
    contains(node) {
      if (node === element) return true;
      return element.children.some((child) => child.contains?.(node));
    },
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }),
    getClientRects: () => [],
    scrollIntoView() {},
    focus() { element.ownerDocument.activeElement = element; },
    blur() { if (element.ownerDocument.activeElement === element) element.ownerDocument.activeElement = null; },
    setSelectionRange() {},
    matches: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    cloneNode() { return createElement(tag); },
    get firstChild() { return element.children[0] ?? null; },
    get lastChild() { return element.children[element.children.length - 1] ?? null; },
    get isConnected() { return element.ownerDocument?.documentElement?.contains?.(element) ?? false; },
    get offsetWidth() { return 0; },
    get offsetHeight() { return 0; },
  };
  element.classList._set = new Set();
  return element;
}

function createDocument() {
  const doc = createElement('html');
  doc.nodeType = 9;
  doc.ownerDocument = doc;
  doc.documentElement = doc;
  doc.body = doc.appendChild(createElement('body'));
  doc.head = doc.appendChild(createElement('head'));
  doc.activeElement = doc.body;
  doc.createElement = (tag) => { const element = createElement(tag); element.ownerDocument = doc; return element; };
  doc.createTextNode = (text) => {
    const node = { nodeType: 3, textContent: String(text), parentNode: null, remove() { node.parentNode?.removeChild(node); } };
    return node;
  };
  doc.createRange = () => ({
    setStart() {}, setEnd() {}, selectNodeContents() {}, collapse() {},
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    getClientRects: () => [],
  });
  doc.elementFromPoint = () => null;
  doc.hasFocus = () => true;
  // CodeMirror reads and writes the document selection during observation.
  doc.getSelection = () => ({
    anchorNode: null,
    anchorOffset: 0,
    focusNode: null,
    focusOffset: 0,
    rangeCount: 0,
    isCollapsed: true,
    getRangeAt: () => doc.createRange(),
    removeAllRanges() {},
    addRange() {},
    collapse() {},
    toString: () => '',
  });
  doc.addEventListener = createElement('div').addEventListener.bind(doc);
  doc.removeEventListener = createElement('div').removeEventListener.bind(doc);
  return doc;
}

// Install the DOM globals CodeMirror reads. Returns a restore function.
function installDom() {
  const doc = createDocument();
  const win = {
    document: doc,
    devicePixelRatio: 1,
    innerWidth: 1024,
    innerHeight: 768,
    navigator: { userAgent: 'node-test', platform: 'test', clipboard: { writeText: async () => {} } },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame: (callback) => setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (handle) => clearTimeout(handle),
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  doc.defaultView = win;
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
  };
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.navigator = win.navigator;
  globalThis.getComputedStyle = win.getComputedStyle;
  globalThis.requestAnimationFrame = win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame;
  globalThis.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  return {
    document: doc,
    window: win,
    restore() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
      }
    },
  };
}

module.exports = { installDom, createDocument, createElement };
