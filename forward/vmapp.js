// ================================================================
//  vmapp.js — โหลด <script> inline ของแอป GPF (ไฟล์ HTML ที่แช่แข็งไว้) เข้า node:vm
//  เพื่อเรียกฟังก์ชันสัญญาณ "ตัวจริงของแอป" ตรงๆ (บทเรียน: engine ต้องเป็นโค้ดเดียวกับแอป)
//  DOM stub ขั้นต่ำ: ทุก id คืน element ปลอม · ไม่ยิง DOMContentLoaded (ไม่ต้องใช้ UI)
//  ไฟล์นี้ต้องอยู่ได้เองใน repo GPF-Web-Cal (ไม่พึ่ง Live trade/tests)
// ================================================================
'use strict';
const fs = require('fs');
const vm = require('vm');
const crypto = require('crypto');

function extractInlineScript(html) {
  const re = /<script(\s[^>]*)?>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[1] && /\bsrc=/.test(m[1])) continue;
    return m[2];
  }
  throw new Error('ไม่พบ <script> inline');
}

class El {
  constructor(id) {
    this.id = id; this.innerHTML = ''; this.textContent = ''; this.innerText = ''; this.value = '';
    this.checked = false; this.disabled = false; this.style = {}; this.dataset = {}; this.children = [];
    const s = new Set();
    this.classList = { add: (...c) => c.forEach(x => s.add(x)), remove: (...c) => c.forEach(x => s.delete(x)), contains: c => s.has(c), toggle: c => (s.has(c) ? (s.delete(c), false) : (s.add(c), true)) };
  }
  addEventListener() {} removeEventListener() {} appendChild(c) { this.children.push(c); return c; }
  removeChild(c) { return c; } remove() {} setAttribute() {} getAttribute() { return null; } removeAttribute() {}
  querySelector() { return null; } querySelectorAll() { return []; } closest() { return null; } contains() { return false; }
  focus() {} blur() {} click() {} scrollIntoView() {} insertAdjacentHTML() {} append() {} prepend() {}
  getBoundingClientRect() { return { left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400 }; }
  getContext() { return new Proxy({}, { get: () => () => ({}) }); }
}

/** โหลดแอปจากไฟล์ HTML → { run(code), sha256, warnings } */
function loadFrozenApp(htmlPath, nowIso) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const sha256 = crypto.createHash('sha256').update(html.replace(/\r\n/g, '\n')).digest('hex');
  const code = extractInlineScript(html);
  const els = new Map();
  const getEl = id => { if (!els.has(id)) els.set(id, new El(id)); return els.get(id); };
  const store = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), clear: () => m.clear(), key: () => null, get length() { return m.size; } }; };
  const warnings = [];
  const RealDate = Date;
  const nowMs = nowIso ? new RealDate(nowIso + 'T12:00:00+07:00').getTime() : RealDate.now();
  class FrozenDate extends RealDate { constructor(...a) { if (a.length === 0) super(nowMs); else super(...a); } static now() { return nowMs; } }
  FrozenDate.UTC = RealDate.UTC; FrozenDate.parse = RealDate.parse;
  class ChartStub { constructor() { this.data = { datasets: [] }; this.options = {}; } update() {} destroy() {} static register() {} }
  ChartStub.Tooltip = { positioners: {} }; ChartStub.Interaction = { modes: {} };
  ChartStub.defaults = { font: {}, plugins: { legend: {}, tooltip: {} }, scale: {}, scales: {}, elements: {} };
  const sandbox = {
    console: { log() {}, info() {}, debug() {}, warn: (...a) => warnings.push(a.join(' ')), error: (...a) => warnings.push('ERROR ' + a.join(' ')), table() {}, group() {}, groupEnd() {}, time() {}, timeEnd() {} },
    document: {
      getElementById: getEl, querySelector: () => null, querySelectorAll: () => [], getElementsByClassName: () => [],
      createElement: () => new El(''), createTextNode: t => ({ textContent: t }), addEventListener() {}, removeEventListener() {},
      body: new El('body'), head: new El('head'), documentElement: new El('html'), hidden: false, readyState: 'complete',
    },
    localStorage: store(), sessionStorage: store(),
    navigator: { userAgent: 'gpf-forward', language: 'th-TH' }, location: { href: 'http://localhost/', search: '', hash: '' },
    fetch: async u => { throw new Error('fetch ปิดใน engine: ' + u); },
    Chart: ChartStub, requestAnimationFrame: cb => { cb(0); return 1; }, cancelAnimationFrame() {},
    setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
    performance: { now: () => 0 }, alert: m => warnings.push('alert ' + m), confirm: () => true,
    getComputedStyle: () => ({ getPropertyValue: () => '' }), matchMedia: () => ({ matches: false, addEventListener() {} }),
    ResizeObserver: class { observe() {} disconnect() {} }, IntersectionObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} }, DataTransfer: class {}, Blob: class {}, FileReader: class {},
    AbortController, URL, URLSearchParams, Intl, Math, JSON, Promise, Map, Set, Array, Object, String, Number, Boolean, RegExp, Error,
    Date: FrozenDate, innerWidth: 1280, innerHeight: 800, devicePixelRatio: 1,
    addEventListener() {}, removeEventListener() {}, scrollTo() {},
  };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(code, ctx, { filename: htmlPath.split(/[\\/]/).pop() + '.inline.js' });
  return { run: c => vm.runInContext(c, ctx), ctx, sha256, warnings, getEl };
}

module.exports = { loadFrozenApp, extractInlineScript };
