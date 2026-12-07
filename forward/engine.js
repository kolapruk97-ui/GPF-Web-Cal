// ================================================================
//  GPF Forward Test engine (Phase 1)
//  รันวันละครั้ง (GitHub Actions) → เติมผลวัน NAV ใหม่ลง forward/log.json แบบ append-only
//
//  หลักการ (จาก backtest lessons):
//   1. ใช้ "โค้ดสัญญาณตัวจริงของแอป" จากไฟล์ที่แช่แข็ง (frozen/*.html) — sha256 ถูกจดใน log
//      ห้ามแก้ไฟล์ frozen · แก้กลยุทธ์ = เพิ่มสายใหม่ ไม่ทับสายเดิม
//   2. append-only: วันที่ประมวลผลแล้วไม่คิดใหม่ (FRED ถูก revise ภายหลังได้ → ถ้าคิดใหม่จะไม่ใช่ forward จริง)
//   3. timing เหมือนคนใช้แอป: สัญญาณจาก NAV วัน i → สลับที่ NAV วัน i+2 (T+2) · quota 12/ปี · G≤25 (ในตัวแอป)
//   4. ไม่มีข้อมูลพอร์ตจริงใน log (repo public) — แอปคำนวณพอร์ตจริงเองจากชีต TX
//
//  ใช้:
//   node forward/engine.js                       # NAV จาก env NAV_CSV_URL, FRED จาก fredgraph
//   node forward/engine.js --nav file.csv --fred file.csv --out log.json --now 2026-12-07
//   (--fred รับ CSV แบบแท็บ FRED ของชีต: คอลัมน์คู่ date,value)
// ================================================================
'use strict';
const fs = require('fs');
const path = require('path');
const { loadFrozenApp } = require('./vmapp');

const ROOT = __dirname;
const args = process.argv.slice(2);
const arg = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const OUT = arg('--out', path.join(ROOT, 'log.json'));
const NOW = arg('--now', null);
const START = arg('--start', '2026-12-02');   // วัน NAV แรกของ forward test (วันเริ่มเก็บ) · --start ใช้ตรวจย้อนหลังเท่านั้น
const INIT = arg('--init', null) ? JSON.parse(arg('--init')) : null;   // ทดสอบ: holdings ก่อนวันเริ่ม
const FRED_IDS = ['DGS10', 'DFII10', 'T10YIE', 'BAMLH0A0HYM2', 'BAMLC0A0CM', 'DTWEXBGS', 'DCOILWTICO', 'DTB3', 'T10Y3M', 'WALCL', 'NFCI', 'DPSACBW027SBOG', 'OVXCLS'];

// ---- สายที่ติดตาม (เพิ่มได้ ห้ามแก้ของเดิม) ----
const TH50_PRESETS = { F100: { F: 1 }, TH50_F50: { TH: 0.5, F: 0.5 }, F75_G25: { F: 0.75, G: 0.25 }, TH50_F25_G25: { TH: 0.5, F: 0.25, G: 0.25 }, F50_TH25_G25: { F: 0.5, TH: 0.25, G: 0.25 } };
const LINES = [
  { id: 'v31_app', label: 'V31 ทำตามแอปเป๊ะ', kind: 'v29', frozen: 'V31_6d7a19f2.html', rule: 'app',
    note: 'computeSignalV29 + makeDecisionV29 ของแอป · สลับทุกครั้งที่แอปบอก SWITCH (diff ≥10%, quota เหลือ)' },
  { id: 'v31_hyst_th50', label: 'V31 รอยืนยัน + TH≤50', kind: 'v29', frozen: 'V31_6d7a19f2.html', rule: 'hyst', presets: TH50_PRESETS,
    note: 'โค้ดเดียวกัน แต่คิดสลับเฉพาะตอน regime เปลี่ยนและคงอยู่ 10 วันทำการ · preset เพดาน TH 50%' },
  // V28 (GPF_ALL.html commit f4c72d8) ยังไม่ได้ใส่: แอป V28 ผูกกับสถานะ UI (LEARNED online learning,
  //   position/trailing stop จาก TX) — ต้องขับ runSignal แบบเต็มก่อนถึงจะเรียกว่า "เป๊ะ" · ไฟล์แช่แข็งเตรียมไว้แล้ว frozen/V28_4db94797.html
  { id: 'bh_a75', label: 'ถือ A75', kind: 'bh', alloc: { A75: 1 } },
  { id: 'bh_a65', label: 'ถือ A65', kind: 'bh', alloc: { A65: 1 } },
  { id: 'bh_f75g25', label: 'ถือ F75:G25', kind: 'bh', alloc: { F: 0.75, G: 0.25 } },
];

// ---------------- data ----------------
async function getText(url) {
  const r = await fetch(url, { cache: 'no-store', headers: { 'User-Agent': 'gpf-forward-test' } });
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url.split('?')[0]);
  const t = await r.text();
  if (t.trim().startsWith('<')) throw new Error('ได้ HTML ไม่ใช่ CSV: ' + url.split('?')[0]);
  return t;
}
async function loadNavCsv() {
  const f = arg('--nav', null);
  if (f) return fs.readFileSync(f, 'utf8');
  const u = process.env.NAV_CSV_URL;
  if (!u) throw new Error('ไม่มี NAV: ใส่ --nav <file> หรือ env NAV_CSV_URL (GitHub Secret)');
  return getText(u);
}
// FRED → { id: [{date,value}] } (รูปเดียวกับที่แอปได้จากแท็บ FRED)
async function loadFred() {
  const f = arg('--fred', null);
  const out = {};
  if (f) {
    const lines = fs.readFileSync(f, 'utf8').replace(/\r/g, '').split('\n').filter(Boolean);
    const hdr = lines[0].split(',');
    const rows = lines.slice(1).map(l => l.split(','));
    const ser = n => new Date(Math.round(n) * 864e5 + Date.UTC(1899, 11, 30)).toISOString().slice(0, 10);
    for (let c = 0; c + 1 < hdr.length; c += 2) {
      const id = (hdr[c + 1] || '').trim(); if (!id) continue;
      const pts = [];
      for (const r of rows) {
        const s = (r[c] || '').trim(); const v = parseFloat(r[c + 1]);
        if (!s || !isFinite(v)) continue;
        const d = /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : /^\d+(\.\d+)?$/.test(s) ? ser(+s) : null;
        if (d) pts.push({ date: d, value: v });
      }
      pts.sort((a, b) => (a.date < b.date ? -1 : 1)); out[id] = pts;
    }
    return out;
  }
  for (const id of FRED_IDS) {
    try {
      let t;
      for (let k = 1; ; k++) {   // ลองใหม่ 3 ครั้ง (fredgraph ล่มชั่วคราวบ่อย)
        try { t = await getText('https://fred.stlouisfed.org/graph/fredgraph.csv?id=' + id); break; }
        catch (e) { if (k >= 3) throw e; await new Promise(r => setTimeout(r, 3000 * k)); }
      }
      const pts = [];
      for (const l of t.replace(/\r/g, '').split('\n').slice(1)) {
        const [d, v] = l.split(','); const x = parseFloat(v);
        if (d && isFinite(x)) pts.push({ date: d, value: x });
      }
      out[id] = pts;
    } catch (e) { console.warn('FRED ' + id + ': ' + e.message); out[id] = []; }
  }
  return out;
}

// ★ ด่านข้อมูล FRED: series ที่ detectRegimeV29 ใช้ตัดสิน regime ต้องมีครบและไม่เก่าเกิน
//   ไม่มีด่านนี้ = fredgraph ล่มวันไหน แอปคืน NEUTRAL เงียบๆ แล้ว log (append-only) บันทึกสัญญาณผิดถาวร
//   ไม่ผ่าน → หยุดทั้งรอบ ไม่เขียน log (exit 1 ให้ Actions ขึ้นแดง) แล้วรอบหน้าลองใหม่
const FRED_REQUIRED = ['DGS10', 'BAMLH0A0HYM2', 'DTWEXBGS', 'WALCL', 'DFII10'];
const FRED_MAX_LAG_DAYS = 14;   // DTWEXBGS/WALCL ออกรายสัปดาห์ → ช้ากว่า NAV ได้ ~1 สัปดาห์
function checkFred(fred, navDate) {
  const bad = [];
  const lim = new Date(navDate + 'T00:00:00Z').getTime() - FRED_MAX_LAG_DAYS * 864e5;
  for (const id of FRED_REQUIRED) {
    const p = fred[id];
    if (!p || p.length < 61) { bad.push(id + ' ไม่มีข้อมูล/น้อยเกิน (' + (p ? p.length : 0) + ' จุด)'); continue; }
    const last = p[p.length - 1].date;
    if (new Date(last + 'T00:00:00Z').getTime() < lim) bad.push(id + ' ล่าสุด ' + last + ' เก่ากว่า NAV ' + navDate + ' เกิน ' + FRED_MAX_LAG_DAYS + ' วัน');
  }
  return bad;
}

// ---------------- helpers ----------------
const r6 = x => Math.round(x * 1e6) / 1e6;
const lbl = w => Object.entries(w).filter(([, x]) => x > 0.004).sort((a, b) => b[1] - a[1])
  .map(([k, x]) => (k === 'Money_Market' ? 'MM' : k === 'Global_Bond' ? 'GB' : k === 'Base_Plan' ? 'BP' : k) + Math.round(x * 100)).join(':');
const maxDiff = (a, b) => { let m = 0; for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) m = Math.max(m, Math.abs((a[k] || 0) - (b[k] || 0))); return m; };
// NAV ล่าสุดที่มีจริงของกอง f ณ แถว i หรือก่อนหน้า (ช่องว่าง/0 = ยังไม่มีค่า → ย้อนหา)
function navAt(M, f, i) { for (let k = i; k >= 0; k--) { const v = M[k] && M[k][f]; if (v > 0) return v; } return null; }
// ★ เดิมใช้ค่าของแถวก่อนหน้าตรงๆ → ถ้า NAV หายวันเดียว ผลตอบแทน 2 วันหายทั้งคู่ (A75 คลาด 1.15 จุด)
//   ตอนนี้เทียบ NAV ล่าสุดที่มีจริง ณ วันก่อน กับ ณ วันนี้ → ช่องว่างแค่เลื่อนผลไปวันที่มีค่า ไม่หาย
function drift(w, M, iPrev, i) {
  let g = 0; const nw = {};
  for (const [f, x] of Object.entries(w)) {
    const p = navAt(M, f, iPrev), c = navAt(M, f, i);
    const r = p > 0 && c > 0 ? c / p : 1;
    nw[f] = x * r; g += x * r;
  }
  for (const f in nw) nw[f] /= g;
  return { w: nw, g };
}

// ---------------- line drivers ----------------
const appCache = {};
function app(file) {
  if (!appCache[file]) {
    const A = loadFrozenApp(path.join(ROOT, 'frozen', file), NOW);
    // จำ preset ต้นฉบับตั้งแต่โหลด — สายที่เปลี่ยน preset ใช้แอปชุดเดียวกัน (เดิมจำทีหลัง → ถ้าสาย preset แก้ก่อนจะจำค่าที่ถูกแก้)
    try { A._presetsOrig = A.run('typeof EQUITY_PRESETS==="object"?JSON.stringify(EQUITY_PRESETS):null'); } catch (_) { A._presetsOrig = null; }
    appCache[file] = A;
  }
  return appCache[file];
}

// V29/V30/V31 family — เรียก computeSignalV29 + makeDecisionV29 ของแอปตรงๆ
function signalV29(line, NAV, i, fred, w, quotaUsed) {
  const A = app(line.frozen);
  const P = line.presets ? JSON.stringify(line.presets) : A._presetsOrig;   // ตั้งทุกครั้ง ไม่พึ่งลำดับสาย
  A.run('(()=>{for(const k of Object.keys(EQUITY_PRESETS))delete EQUITY_PRESETS[k];Object.assign(EQUITY_PRESETS,' + P + ');})()');
  A.ctx.__in = { nav: NAV.navMatrix.slice(0, i + 1), dates: NAV.dates.slice(0, i + 1), plans: NAV.plans, fred, w, q: quotaUsed };
  // grid ของแอป = % จำนวนเต็มจาก holdings (allocToIntPct) — เหมือน applyAutoSync
  return A.run(`(()=>{const I=__in;const ip=allocToIntPct(I.w);const grid={};for(const[k,v]of Object.entries(ip))if(v>0)grid[k]=v/100;
    const sig=computeSignalV29(I.nav,I.dates,I.plans,0,I.fred,grid);
    const d=makeDecisionV29(sig,'',I.q,QUOTA_PER_YR,grid);
    return {regime:d.regime,action:d.action,target:d.targetAlloc,preset:d.bestPreset||null,diff:d.maxDiff,eq:d.equityWt};})()`);
}

// ---------------- main ----------------
async function main() {
  const navCsv = await loadNavCsv();
  const fred = await loadFred();
  const base = app(LINES[0].frozen);
  A_setNav(base, navCsv);
  const NAV = base.run('__NAV');
  const di = NAV.dates.findIndex(x => x >= START);
  if (di < 0) throw new Error('NAV ไม่มีวันเริ่ม ' + START);

  let log = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
  if (!log) log = { schema: 1, start: START, created: new Date().toISOString(), lines: {} };
  const fredLast = {}; for (const [k, v] of Object.entries(fred)) fredLast[k] = v.length ? v[v.length - 1].date : null;
  const lastNav = NAV.dates[NAV.dates.length - 1];
  const fredBad = checkFred(fred, lastNav);
  if (fredBad.length && !args.includes('--allow-bad-fred')) {
    throw new Error('ข้อมูล FRED ไม่พร้อม — ไม่บันทึกรอบนี้ (log ไม่ถูกแตะ):\n  ' + fredBad.join('\n  '));
  }
  let added = 0;
  const errors = [];

  for (const L of LINES) {
    let rec = log.lines[L.id];
    if (!rec) {
      rec = log.lines[L.id] = { label: L.label, kind: L.kind, rule: L.rule || null, note: L.note || null,
        frozen: L.frozen ? { file: L.frozen, sha256: app(L.frozen).sha256 } : null, presets: L.presets || null,
        state: null, days: [], signals: [], switches: [] };
    }
    if (rec.frozen && rec.frozen.sha256 !== app(L.frozen).sha256) { errors.push(L.id + ': ไฟล์ frozen ถูกแก้ (sha256 ไม่ตรง) — ข้ามสายนี้'); continue; }
    if (rec.error) continue;
    try {
      let st = rec.state;
      for (let i = di; i < NAV.dates.length; i++) {
        const d = NAV.dates[i];
        if (st && d <= st.lastDate) continue;
        const row = NAV.navMatrix[i];
        if (!st) {
          // วันเริ่ม: B&H ถือตามสัดส่วน · สายสัญญาณเข้าเป้าหมายของสัญญาณวันแรก (ไม่นับ quota — เหมือนเลือกแผนตอนเริ่ม)
          let w = L.alloc ? { ...L.alloc } : null, s0 = null;
          if (!w) {
            // fixed point: ถือแผนที่แอปแนะนำ แล้วถามแอปซ้ำด้วย holdings นั้น (vol ของแอปคิดจากกองที่ถือ)
            s0 = signalV29(L, NAV, i, fred, INIT || { Money_Market: 1 }, 0);
            for (let k = 0; k < 3; k++) { const s1 = signalV29(L, NAV, i, fred, s0.target, 0); if (maxDiff(s1.target, s0.target) < 1e-9) break; s0 = s1; }
            w = { ...s0.target };
          }
          st = rec.state = { lastDate: d, idx: 1, w, year: d.slice(0, 4), quota: 0, pending: null, hyst: { prev: s0 ? s0.regime : null, cand: null, cc: 0 } };
          rec.days.push([d, 1]);
          if (s0) { rec.signals.push({ d, regime: s0.regime, action: 'START', target: lbl(s0.target), preset: s0.preset, diff: null }); rec.switches.push({ sig: d, exec: d, from: null, to: lbl(w), start: true }); }
          added++; continue;
        }
        // 1) ราคาเปลี่ยน
        const iPrev = NAV.dates.indexOf(st.lastDate);
        if (iPrev < 0) throw new Error('วันล่าสุดใน log (' + st.lastDate + ') ไม่อยู่ในชีต NAV แล้ว');
        const dr = drift(st.w, NAV.navMatrix, iPrev, i);
        st.w = dr.w; st.idx = r6(st.idx * dr.g);
        if (d.slice(0, 4) !== st.year) { st.year = d.slice(0, 4); st.quota = 0; }
        // 2) สลับที่ค้างอยู่ (T+2)
        if (st.pending && i >= NAV.dates.indexOf(st.pending.sig) + 2) {
          rec.switches.push({ sig: st.pending.sig, exec: d, from: lbl(st.w), to: lbl(st.pending.target) });
          st.w = { ...st.pending.target }; st.quota++; st.pending = null;
        }
        // 3) สัญญาณวันนี้ (สายที่ไม่ใช่ B&H)
        if (L.kind === 'v29') {
          const s = signalV29(L, NAV, i, fred, st.w, st.quota + (st.pending ? 1 : 0));
          let act = s.action;
          if (L.rule === 'hyst') {
            const h = st.hyst;
            let fire = false;
            if (s.regime !== h.prev) { if (s.regime === h.cand) h.cc++; else { h.cand = s.regime; h.cc = 1; } if (h.cc >= 10) { fire = true; h.prev = s.regime; h.cand = null; h.cc = 0; } }
            else { h.cand = null; h.cc = 0; }
            if (!fire && (act === 'SWITCH' || act === 'EXIT_CRISIS')) act = 'HOLD(รอยืนยัน)';
          }
          const go = (act === 'SWITCH' || act === 'EXIT_CRISIS') && !st.pending;
          if (go) st.pending = { sig: d, target: s.target };
          rec.signals.push({ d, regime: s.regime, action: act, target: lbl(s.target), preset: s.preset, diff: s.diff != null ? Math.round(s.diff * 100) : null, eq: s.eq });
        }
        st.lastDate = d;
        rec.days.push([d, st.idx]);
        added++;
      }
    } catch (e) {
      errors.push(L.id + ': ' + e.message);
      if (!rec.days.length) { rec.error = e.message; }
    }
  }
  log.updatedAt = new Date().toISOString();
  log.navLast = lastNav;
  log.fredLast = fredLast;
  log.runs = (log.runs || []).concat([{ at: log.updatedAt, navLast: lastNav, added, errors }]).slice(-60);
  fs.writeFileSync(OUT, JSON.stringify(log, null, 1) + '\n');
  console.log(`forward: NAV ล่าสุด ${lastNav} · เพิ่ม ${added} วัน-สาย · error ${errors.length}`);
  for (const e of errors) console.log('  ! ' + e);
  for (const [id, r] of Object.entries(log.lines)) {
    const last = r.days[r.days.length - 1];
    console.log(`  ${id.padEnd(16)} ${last ? last[0] + ' ' + ((last[1] - 1) * 100).toFixed(2) + '%' : '-'}  สลับ ${r.switches.filter(s => !s.start).length}  ${r.state && r.state.w ? lbl(r.state.w) : ''}${r.error ? '  ERROR ' + r.error : ''}`);
  }
  return { log, errors };
}

// parse NAV ด้วย loadNavFromCSV ของแอปเอง
function A_setNav(A, csv) {
  A.ctx.__csv = csv;
  A.run('var __NAV=loadNavFromCSV(__csv);');
}

if (require.main === module) main().catch(e => { console.error('forward engine ล้มเหลว:', e.stack || e.message); process.exit(1); });
module.exports = { main, LINES, START, checkFred, navAt, drift, signalV29, app };
