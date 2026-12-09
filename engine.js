/* Run Sequencer engine (Web Worker): NZ address lookup, truck road routing, stop-order optimiser.
   Map data © OpenStreetMap contributors (ODbL), incl. LINZ addresses. */
'use strict';
let G = null, A = null, REGION = null;
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// ---------------- loading ----------------
async function fetchBin(url, label) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(label + ' ' + r.status);
  const total = +r.headers.get('Content-Length') || 0;
  if (!r.body || !total) return new Uint8Array(await r.arrayBuffer());
  const rd = r.body.getReader(); const chunks = []; let got = 0;
  for (;;) { const { done, value } = await rd.read(); if (done) break; chunks.push(value); got += value.length; postMessage({ type: 'progress', label, got, total }); }
  const out = new Uint8Array(got); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length } return out;
}
// data files are gzip + base64 text (the host only serves text/known types)
async function fetchPacked(url, label) {
  const txt = new TextDecoder().decode(await fetchBin(url, label));
  const bin = atob(txt.trim()); const gz = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) gz[i] = bin.charCodeAt(i);
  const ds = new Blob([gz]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(ds).arrayBuffer());
}
function parseGraph(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const N = dv.getUint32(4, true), E = dv.getUint32(8, true), S = dv.getUint32(12, true);
  let o = 16; const buf = u8.buffer, base = u8.byteOffset;
  const take = (T, n) => { const a = new T(buf.slice(base + o, base + o + n * T.BYTES_PER_ELEMENT)); o += n * T.BYTES_PER_ELEMENT; o += (4 - o % 4) % 4; return a };
  const ver = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
  const lat = take(Int32Array, N), lng = take(Int32Array, N), off = take(Uint32Array, N + 1), tgt = take(Uint32Array, E), met = take(Uint32Array, E), sho = take(Uint32Array, E), shp = take(Int32Array, S), sec = take(Uint16Array, E), shn = take(Uint16Array, E), shr = take(Uint8Array, E);
  const ecl = ver === 'RSG2' ? take(Uint8Array, E) : null;
  // grid index for snapping (0.01 deg cells)
  const cell = new Map();
  for (let i = 0; i < N; i++) { const k = Math.floor(lat[i] / 1e4) * 100000 + Math.floor(lng[i] / 1e4); let a = cell.get(k); if (!a) cell.set(k, a = []); a.push(i) }
  return { N, E, lat, lng, off, tgt, met, sho, shp, sec, shn, shr, ecl, cell };
}
function parseAddr(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const NS = dv.getUint32(4, true), NR = dv.getUint32(8, true), LB = dv.getUint32(12, true), UB = dv.getUint32(16, true);
  let o = 20; const dec = new TextDecoder();
  const names = dec.decode(u8.subarray(o, o + LB)).split('\n'); o += LB; o += (4 - o % 4) % 4;
  const nums = dec.decode(u8.subarray(o, o + UB)).split('\n'); o += UB; o += (4 - o % 4) % 4;
  const buf = u8.buffer, base = u8.byteOffset;
  const take = (T, n) => { const a = new T(buf.slice(base + o, base + o + n * 4)); o += n * 4; return a };
  const si = take(Uint32Array, NR), lat = take(Int32Array, NR), lng = take(Int32Array, NR);
  const streets = names.map(n => { const [st, sub, city] = n.split('\t'); return { st, sub: norm(sub), city: norm(city), from: 0, to: 0 } });
  for (let i = 0; i < NR; i++) { const s = streets[si[i]]; if (!s.to) s.from = i; s.to = i + 1 }
  const byName = new Map();
  streets.forEach((s, i) => { const k = streetKey(s.st); let a = byName.get(k); if (!a) byName.set(k, a = []); a.push(i) });
  return { streets, nums: nums.map(norm), lat, lng, byName };
}

// ---------------- address matching ----------------
const TYPE = { rd: 'road', st: 'street', str: 'street', ave: 'avenue', av: 'avenue', dr: 'drive', drv: 'drive', pl: 'place', cres: 'crescent', cr: 'crescent', cresc: 'crescent', tce: 'terrace', ter: 'terrace', hwy: 'highway', ln: 'lane', cl: 'close', ct: 'court', crt: 'court', gr: 'grove', gve: 'grove', pde: 'parade', sq: 'square', blvd: 'boulevard', esp: 'esplanade', wy: 'way', rise: 'rise', hts: 'heights', mews: 'mews', loop: 'loop', cir: 'circle', vw: 'view', qy: 'quay', bvd: 'boulevard' };
const TYPEWORDS = new Set(['road', 'street', 'avenue', 'drive', 'place', 'crescent', 'terrace', 'highway', 'lane', 'close', 'court', 'grove', 'parade', 'square', 'boulevard', 'esplanade', 'way', 'rise', 'heights', 'mews', 'loop', 'circle', 'view', 'quay', 'track', 'glade', 'green', 'walk', 'mall', 'row', 'key', 'common', 'link', 'reach', 'ridge', 'grange', 'vale', 'park', 'gardens', 'point', 'line', 'valley', 'access', 'downs', 'flat', 'motorway', 'brae', 'crest', 'strand', 'promenade', 'nook', 'end', 'heights', 'steps']);
function streetKey(s) {
  let w = norm(s).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  w = w.map((x, i) => (i === w.length - 1 || TYPE[x] && i > 0) && TYPE[x] ? TYPE[x] : x);
  if (w[0] === 'mt') w[0] = 'mount';
  if (w[0] === 'st' && w.length > 2) w[0] = 'saint';
  return w.join(' ');
}
function parseFme(addr) {
  // returns {unit, num, words[]} or null
  const segs = norm(addr).replace(/[^a-z0-9/ ,-]/g, ' ').split(',').map(s => s.trim()).filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    const m = segs[i].match(/^(?:(?:unit|flat|shop|apt|suite)\s*)?(?:([0-9]+[a-z]?)\s*[/-]\s*)?([0-9]+[a-z]?)(?:\s*-\s*[0-9]+[a-z]?)?\s+(.+)$/);
    if (m) {
      const rest = [m[3], ...segs.slice(i + 1)].join(' ');
      return { unit: m[1] || '', num: m[2], words: rest.split(/\s+/).filter(Boolean), tail: segs.slice(i + 1).join(' ') };
    }
  }
  return null;
}
// Screen-read suburbs can have a letter or two wrong ("Tyrmore" → Lynmore): snap to the nearest known locality name.
let LOCS = null;
function lev(a, b) { if (Math.abs(a.length - b.length) > 2) return 9; const d = Array(b.length + 1).fill(0).map((_, i) => i); for (let i = 1; i <= a.length; i++) { let p = d[0]; d[0] = i; for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, p + (a[i - 1] === b[j - 1] ? 0 : 1)); p = t } } return d[b.length] }
function fixSuburb(sub) {
  if (!A || !sub) return sub; const q = norm(sub).replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim(); if (q.length < 4) return sub;
  if (!LOCS) { LOCS = new Map(); for (const s of A.streets) { if (s.sub) LOCS.set(s.sub, s.sub); if (s.city) LOCS.set(s.city, s.city) } }
  if (LOCS.has(q)) return sub;
  let best = null, bd = 9; const lim = q.length >= 7 ? 2 : 1;
  for (const k of LOCS.keys()) { const d = lev(q, k); if (d < bd) { bd = d; best = k } }
  return bd <= lim ? best : sub;
}
// A town/suburb name ("Matarangi") or a street with no number ("Matarangi Drive") -> a point
function placeOne(q) {
  if (!A || !q) return null;
  const t = norm(q).replace(/,?\s*new zealand$/, '').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim(); if (!t) return null;
  const tc = s => s.replace(/\b\w/g, c => c.toUpperCase());
  const loc = norm(fixSuburb(t)).replace(/[^a-z ]/g, ' ').trim();
  let la = 0, lo = 0, n = 0;
  for (const s of A.streets) if (s.sub === loc || (!s.sub && s.city === loc)) for (let i = s.from; i < s.to; i += 3) { la += A.lat[i]; lo += A.lng[i]; n++ }
  if (!n) for (const s of A.streets) if (s.city === loc) for (let i = s.from; i < s.to; i += 3) { la += A.lat[i]; lo += A.lng[i]; n++ }
  if (n) return { lat: la / n / 1e6, lng: lo / n / 1e6, label: tc(loc), q: 'place' };
  const parts = t.split(' ');
  for (let k = parts.length; k >= 1; k--) {
    const ids = A.byName.get(streetKey(parts.slice(0, k).join(' '))); if (!ids) continue;
    const rest = parts.slice(k).join(' ');
    const sid = ids.find(id => rest && (A.streets[id].sub.includes(rest) || A.streets[id].city.includes(rest))) ?? ids[0];
    const s = A.streets[sid], i = (s.from + s.to) >> 1;
    return { lat: A.lat[i] / 1e6, lng: A.lng[i] / 1e6, label: tc(s.st || parts.slice(0, k).join(' ')) + (s.sub ? ', ' + tc(s.sub) : ''), q: 'street' };
  }
  return null;
}
function geocodeOne(it) {
  if (!A) return null;
  const p = parseFme(it.addr);
  if (!p) return null;
  // candidate street names: shortest prefix ending in a street-type word, else progressively shorter prefixes found in the index
  const W = p.words.map(x => x === 'rd' && false ? x : x);
  const cands = [];
  for (let n = Math.min(W.length, 6); n >= 1; n--) {
    const k = streetKey(W.slice(0, n).join(' '));
    if (A.byName.has(k)) cands.push({ k, n });
  }
  if (!cands.length) return null;
  if (!TYPEWORDS.has(cands[0].k.split(' ').pop()) && cands.some(c => TYPEWORDS.has(c.k.split(' ').pop()))) {}
  // prefer the candidate that ends in a type word, then longest
  cands.sort((a, b) => (TYPEWORDS.has(b.k.split(' ').pop()) - TYPEWORDS.has(a.k.split(' ').pop())) || b.n - a.n);
  const name = cands[0];
  const extra = norm([W.slice(name.n).join(' '), it.suburb || '', p.tail || ''].join(' ')).replace(/[^a-z ]/g, ' ');
  const sub = norm(it.suburb || '').replace(/[^a-z ]/g, ' ').trim();
  const ids = A.byName.get(name.k);
  const scoreLoc = s => {
    let sc = 0;
    if (sub && s.sub && (s.sub === sub || s.sub.startsWith(sub) || sub.startsWith(s.sub))) sc += 4;
    if (sub && s.city && (s.city === sub || s.city.startsWith(sub) || sub.startsWith(s.city))) sc += 3;
    if (s.sub && extra.includes(s.sub)) sc += 2;
    if (s.city && extra.includes(s.city)) sc += 2;
    return sc;
  };
  const near = it.near; // [lat,lng] centre of the suburb/town FME gave, or null
  const dkm = (i, pt) => Math.hypot((A.lat[i] / 1e6 - pt[0]) * 111, (A.lng[i] / 1e6 - pt[1]) * 88);
  const midOf = s => (s.from + s.to) >> 1;
  // rank every street record with this name: locality words first, then closeness to the suburb centre
  const ranked = ids.map(id => { const s = A.streets[id]; const d = near ? dkm(midOf(s), near) : 0; return { id, s, d, sc: scoreLoc(s) * 10 - Math.min(40, d) } }).sort((x, y) => y.sc - x.sc);
  const top = ranked[0];
  if (near && top.d > 30 && scoreLoc(top.s) === 0) return null;          // same street name, wrong town
  // same street can be split across suburb records: search all records of this name within 15 km of the best one
  const anchor = midOf(top.s), apt = [A.lat[anchor] / 1e6, A.lng[anchor] / 1e6];
  const pool = ranked.filter(r => r === top || dkm(midOf(r.s), apt) < 15).map(r => r.s);
  const want = [p.unit ? p.unit + '/' + p.num : '', p.num].filter(Boolean);
  for (const w of want) for (const s of pool) for (let i = s.from; i < s.to; i++) if (A.nums[i] === w) return hit(i, s, 'exact', p);
  for (const s of pool) for (let i = s.from; i < s.to; i++) if (A.nums[i].endsWith('/' + p.num) || A.nums[i].split('/')[0] === p.num) return hit(i, s, 'exact', p);
  const base = parseInt(p.num, 10); let bi = -1, bd = 1e9, bs = null;
  for (const s of pool) for (let i = s.from; i < s.to; i++) { const n = parseInt(A.nums[i].split('/').pop(), 10); if (isNaN(n)) continue; const d = Math.abs(n - base) + ((n - base) % 2 ? 0.5 : 0); if (d < bd) { bd = d; bi = i; bs = s } }
  if (bi < 0) return null;
  if (near && dkm(bi, near) > 30) return null;
  return hit(bi, bs, bd <= 10 ? 'near' : 'street', p);
  function hit(i, s, q, p) { return { lat: A.lat[i] / 1e6, lng: A.lng[i] / 1e6, q, city: titleCase(s.city || s.sub || ''), sub: titleCase(s.sub || ''), label: `${A.nums[i].toUpperCase()} ${s.st}${s.sub ? ', ' + titleCase(s.sub) : ''}${s.city && s.city !== s.sub ? ', ' + titleCase(s.city) : ''}` } }
}
const titleCase = s => s.replace(/\b\w/g, c => c.toUpperCase());

// ---------------- routing ----------------
function snap(lat, lng) {
  const la = Math.round(lat * 1e6), ln = Math.round(lng * 1e6), cy = Math.floor(la / 1e4), cx = Math.floor(ln / 1e4);
  let best = -1, bd = Infinity;
  for (let r = 0; r <= 6 && (best < 0 || r <= 1); r++) {
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      const a = G.cell.get((cy + dy) * 100000 + (cx + dx)); if (!a) continue;
      for (const i of a) { const d = (G.lat[i] - la) ** 2 + ((G.lng[i] - ln) * 0.79) ** 2; if (d < bd) { bd = d; best = i } }
    }
  }
  return { node: best, m: Math.sqrt(bd) * 0.111 };
}
// binary heap Dijkstra; stops when all targets settled
let DIST = null, PRED = null, PEDGE = null, DONE = null, HEAPN = null, HEAPK = null;
function dijkstra(src, targets, keepPred) {
  const N = G.N;
  if (!DIST || DIST.length !== N) { DIST = new Float64Array(N); PRED = new Int32Array(N); PEDGE = new Int32Array(N); DONE = new Uint8Array(N); HEAPN = new Int32Array(G.E + N); HEAPK = new Float64Array(G.E + N) }
  DIST.fill(Infinity); DONE.fill(0); if (keepPred) PRED.fill(-1);
  const want = new Set(targets); let left = want.size; if (want.has(src)) left--;
  let hs = 0;
  const push = (n, k) => { let i = hs++; while (i > 0) { const p = (i - 1) >> 1; if (HEAPK[p] <= k) break; HEAPN[i] = HEAPN[p]; HEAPK[i] = HEAPK[p]; i = p } HEAPN[i] = n; HEAPK[i] = k };
  const pop = () => { const n = HEAPN[0], k = HEAPK[0]; const ln = HEAPN[--hs], lk = HEAPK[hs]; let i = 0; for (;;) { let c = 2 * i + 1; if (c >= hs) break; if (c + 1 < hs && HEAPK[c + 1] < HEAPK[c]) c++; if (HEAPK[c] >= lk) break; HEAPN[i] = HEAPN[c]; HEAPK[i] = HEAPK[c]; i = c } HEAPN[i] = ln; HEAPK[i] = lk; return n };
  DIST[src] = 0; push(src, 0);
  while (hs) {
    const u = pop(); if (DONE[u]) continue; DONE[u] = 1;
    if (want.has(u) && u !== src && --left <= 0) break;
    const du = DIST[u];
    for (let e = G.off[u], e2 = G.off[u + 1]; e < e2; e++) {
      const v = G.tgt[e]; const nd = du + G.sec[e];
      if (nd < DIST[v]) { DIST[v] = nd; if (keepPred) { PRED[v] = u; PEDGE[v] = e } push(v, nd) }
    }
  }
}
function pathGeom(a, b, out) {
  // after dijkstra(a, [b], true)
  const nodes = []; for (let v = b; v !== -1 && v !== a; v = PRED[v]) nodes.push(v); nodes.reverse();
  let met = 0, prev = a;
  out.push([G.lat[a], G.lng[a]]);
  for (const v of nodes) {
    const e = PEDGE[v]; met += G.met[e];
    const so = G.sho[e], sn = G.shn[e], pts = [];
    for (let k = 0; k < sn; k++) pts.push([G.shp[(so + k) * 2], G.shp[(so + k) * 2 + 1]]);
    if (G.shr[e]) pts.reverse();
    out.push(...pts, [G.lat[v], G.lng[v]]); prev = v;
  }
  return met;
}

let MAT = null; // {key, pts, snaps, T (sec), D? }
function buildMatrix(pts) {
  const key = pts.map(p => p[0].toFixed(5) + ',' + p[1].toFixed(5)).join('|');
  if (MAT && MAT.key === key) return MAT;
  const sn = pts.map(p => snap(p[0], p[1]));
  const nodes = sn.map(s => s.node), n = pts.length;
  const T = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    dijkstra(nodes[i], nodes, false);
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const off = (sn[i].m + sn[j].m) / (20 / 3.6); // walk/crawl the snap gap at ~20 km/h
      T[i * n + j] = (isFinite(DIST[nodes[j]]) ? DIST[nodes[j]] : 1e6) + off;
    }
    postMessage({ type: 'progress', label: 'Drive times', got: i + 1, total: n });
  }
  MAT = { key, pts, sn, nodes, T, n };
  return MAT;
}

// ---------------- optimiser ----------------
// cost of a full order (array of stop indices 1..n-1); 0 = depot
function makeEval(M, o) {
  const n = M.n, T = M.T;
  return order => {
    let t = o.start * 60, cost = 0, prev = 0, late = 0, pickBeforeDel = 0, seenPick = false, inv = 0, maxRank = 0;
    for (let k = 0; k < order.length; k++) {
      const s = order[k];
      t += T[prev * n + s];
      if (o.due && o.due[s] != null && o.dueAware) { const L = t - o.due[s] * 60; if (L > 0) late += 600 + L * 0.02 }
      if (o.pickLast) { if (o.type[s] === 'P') seenPick = true; else if (seenPick) pickBeforeDel++ }
      if (o.rank) { const r = o.rank[s]; if (r < maxRank) inv++; else maxRank = r }
      t += o.svc[s] * 60; prev = s;
    }
    if (o.home) t += T[prev * n + (o.end || 0)];
    cost = t - o.start * 60 + late + pickBeforeDel * 36000 + inv * 36000;
    return cost;
  };
}
function optimise(M, o) {
  const n = M.n, T = M.T, ids = []; for (let i = 1; i < n; i++) if (i !== o.end) ids.push(i);
  const ev = makeEval(M, o);
  if (ids.length <= 1) return ids;
  let best = null, bestC = Infinity;
  const t0 = Date.now(), budget = Math.min(4000, 400 + ids.length * 80);
  let restarts = 0;
  // deterministic seed so the same sheet gives the same answer
  let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  while (restarts < 3 || Date.now() - t0 < budget) {
    // construction: nearest neighbour (first), then randomised cheapest insertion
    let order;
    if (restarts === 0) { order = []; const left = new Set(ids); let cur = 0; const rk = j => o.rank ? o.rank[j] : 0; while (left.size) { const minR = Math.min(...[...left].map(rk)); let bj = -1, bd = Infinity; for (const j of left) { if (rk(j) !== minR) continue; const d = T[cur * n + j]; if (d < bd) { bd = d; bj = j } } order.push(bj); left.delete(bj); cur = bj } }
    else { const sh = ids.slice().sort(() => rnd() - 0.5); order = [sh[0]]; for (let q = 1; q < sh.length; q++) { let bp = 0, bc = Infinity; for (let p = 0; p <= order.length; p++) { order.splice(p, 0, sh[q]); const c = ev(order); if (c < bc) { bc = c; bp = p } order.splice(p, 1) } order.splice(bp, 0, sh[q]) } }
    let c = ev(order), improved = true;
    while (improved) {
      improved = false;
      // 2-opt (segment reversal)
      for (let i = 0; i < order.length - 1; i++) for (let j = i + 1; j < order.length; j++) {
        const cand = order.slice(0, i).concat(order.slice(i, j + 1).reverse(), order.slice(j + 1));
        const cc = ev(cand); if (cc < c - 0.5) { order = cand; c = cc; improved = true }
      }
      // or-opt: move a run of 1-3 stops elsewhere
      for (let len = 1; len <= 3; len++) for (let i = 0; i + len <= order.length; i++) {
        const seg = order.slice(i, i + len), rest = order.slice(0, i).concat(order.slice(i + len));
        for (let p = 0; p <= rest.length; p++) {
          if (p === i) continue;
          for (const s of [seg, seg.slice().reverse()]) { const cand = rest.slice(0, p).concat(s, rest.slice(p)); const cc = ev(cand); if (cc < c - 0.5) { order = cand; c = cc; improved = true } }
        }
      }
      if (Date.now() - t0 > budget * 2) break;
    }
    if (c < bestC) { bestC = c; best = order }
    restarts++;
    if (restarts > 400) break;
  }
  return best;
}

function lateCount(M, order, o) {
  let t = o.start * 60, prev = 0, late = 0; const n = M.n;
  for (const s of order) { t += M.T[prev * n + s]; if (o.due && o.due[s] != null && t > o.due[s] * 60) late++; t += o.svc[s] * 60; prev = s }
  return late;
}
function legsFor(M, order, home, end) {
  const seqIdx = [0, ...order, ...(home ? [end || 0] : [])];
  const legSec = [], legM = [], geom = [], back = [];
  for (let k = 1; k < seqIdx.length; k++) {
    const isBack = home && k === seqIdx.length - 1, out = isBack ? back : geom;
    const a = M.nodes[seqIdx[k - 1]], b = M.nodes[seqIdx[k]];
    legSec.push(M.T[seqIdx[k - 1] * M.n + seqIdx[k]]);
    if (a === b) { legM.push(0); continue }
    dijkstra(a, [b], true);
    const g = []; legM.push(pathGeom(a, b, g));
    // thin geometry for transfer
    for (let i = 0; i < g.length; i++) if (i % 2 === 0 || i === g.length - 1) out.push(g[i]);
  }
  return { legSec, legM, geom, back };
}

onmessage = async ev => {
  const m = ev.data;
  try {
    if (m.cmd === 'load') {
      if (REGION === m.region && G && A) { postMessage({ id: m.id, ok: true, cached: true }); return }
      G = A = null; MAT = null;
      const [g, a] = await Promise.all([fetchPacked(m.base + m.region + '/graph.txt', 'Road network'), fetchPacked(m.base + m.region + '/addr.txt', 'Address list')]);
      G = parseGraph(g); A = parseAddr(a); LOCS = null; REGION = m.region; DIST = null;
      postMessage({ id: m.id, ok: true, nodes: G.N, addresses: A.nums.length });
    } else if (m.cmd === 'geocode') {
      postMessage({ id: m.id, ok: true, res: m.items.map(it => ({ id: it.id, r: geocodeOne({ ...it, suburb: fixSuburb(it.suburb) }) })) });
    } else if (m.cmd === 'place') {
      postMessage({ id: m.id, ok: true, r: placeOne(m.q) });
    } else if (m.cmd === 'optimise') {
      const M = buildMatrix(m.pts);
      const order = optimise(M, m.opt);
      const L = legsFor(M, order, m.opt.home, m.opt.end);
      let alt = null;
      const hasDue = m.opt.due && m.opt.due.some(v => v != null);
      if (hasDue) {
        const o2 = { ...m.opt, dueAware: !m.opt.dueAware };
        const order2 = optimise(M, o2);
        const L2 = legsFor(M, order2, m.opt.home, m.opt.end);
        alt = { dueAware: o2.dueAware, km: L2.legM.reduce((a, b) => a + b, 0) / 1000, driveMin: L2.legSec.reduce((a, b) => a + b, 0) / 60, late: lateCount(M, order2, m.opt) };
      }
      postMessage({ id: m.id, ok: true, order, ...L, late: lateCount(M, order, m.opt), alt });
    } else if (m.cmd === 'roads') {
      // road lines inside a box, filtered by class for the zoom level; one polyline per two-way street segment
      if (!G) { postMessage({ id: m.id, ok: false, error: 'no data' }); return }
      const [la0, la1, lo0, lo1] = m.bbox.map(v => Math.round(v * 1e6)), minCls = m.minCls;
      const pts = [[], [], [], []], offs = [[0], [0], [0], [0]];
      let count = 0;
      for (let u = 0; u < G.N && count < 60000; u++) {
        const ui = G.lat[u] >= la0 && G.lat[u] <= la1 && G.lng[u] >= lo0 && G.lng[u] <= lo1;
        for (let e = G.off[u], e2 = G.off[u + 1]; e < e2; e++) {
          const v = G.tgt[e];
          if (!ui && !(G.lat[v] >= la0 && G.lat[v] <= la1 && G.lng[v] >= lo0 && G.lng[v] <= lo1)) continue;
          if (v < u) { let rev = false; for (let f = G.off[v], f2 = G.off[v + 1]; f < f2; f++) if (G.tgt[f] === u) { rev = true; break } if (rev) continue }
          let cls; if (G.ecl) cls = G.ecl[e]; else { const kmh = G.met[e] / Math.max(1, G.sec[e]) * 3.6; cls = kmh >= 74 ? 3 : kmh >= 56 ? 2 : kmh >= 40 ? 1 : 0 }
          if (cls < minCls) continue;
          const P = pts[cls];
          P.push(G.lat[u], G.lng[u]);
          const so = G.sho[e], sn = G.shn[e];
          if (G.shr[e]) for (let k = sn - 1; k >= 0; k--) P.push(G.shp[(so + k) * 2], G.shp[(so + k) * 2 + 1]);
          else for (let k = 0; k < sn; k++) P.push(G.shp[(so + k) * 2], G.shp[(so + k) * 2 + 1]);
          P.push(G.lat[v], G.lng[v]); offs[cls].push(P.length / 2); count++;
        }
      }
      const out = pts.map((p, i) => ({ c: new Int32Array(p), o: new Uint32Array(offs[i]) }));
      postMessage({ id: m.id, ok: true, roads: out, count }, out.flatMap(x => [x.c.buffer, x.o.buffer]));
    } else if (m.cmd === 'legs') {
      const M = buildMatrix(m.pts);
      postMessage({ id: m.id, ok: true, order: m.order, ...legsFor(M, m.order, m.home, m.end) });
    }
  } catch (e) { postMessage({ id: m.id, ok: false, error: String(e && e.message || e) }) }
};
