import L from 'leaflet';
import { parseLevel3, value } from './parse.js';
import STATIONS from './stations.json';

const $ = (id) => document.getElementById(id);
const BUCKET = 'https://unidata-nexrad-level3.s3.amazonaws.com/';
const KM_PER_DEG = 111.195;
const LA = [34.05, -118.25];
const store = {
  get(k, d) { try { const v = localStorage.getItem('rc-' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('rc-' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

// ---------- state ----------
const S = {
  me: store.get('me', null),          // {lat, lon, label}
  manualStation: store.get('station', null),
  station: null,
  product: store.get('product', 'N0B'), // N0B rain, N0G wind
  rangeMin: store.get('range', 1440),
  cur: null,                           // scan currently drawn
  opacity: store.get('opacity2', 0.45),
  frames: [],                          // [{key, time, data?, runs?}]
  idx: 0,
  live: true,                          // follow the newest scan
  loadToken: 0,
};

// ---------- palettes ----------
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
const RAIN_STOPS = [[8, '#2b4c66'], [12, '#04c8e7'], [17, '#019ff4'], [22, '#1f3cf4'], [25, '#02e802'], [30, '#01b801'], [35, '#008a00'],
  [40, '#f5ee02'], [45, '#e5b400'], [50, '#fd8a00'], [55, '#fd0000'], [60, '#c80000'], [65, '#f800fd'], [70, '#9854c6'], [75, '#ffffff']];
const WIND_STOPS = [[-45, '#e4ffe4'], [-30, '#00f000'], [-18, '#00b000'], [-8, '#106a10'], [-1.5, '#2c3d2c'], [1.5, '#3d2c2c'],
  [8, '#7c1414'], [18, '#c80000'], [30, '#ff3a3a'], [45, '#ffe0e0']];
function ramp(stops, v) {
  if (v <= stops[0][0]) return hex(stops[0][1]);
  for (let i = 1; i < stops.length; i++) {
    if (v <= stops[i][0]) {
      const [a, ca] = stops[i - 1], [b, cb] = stops[i], t = (v - a) / (b - a), A = hex(ca), B = hex(cb);
      return A.map((x, k) => Math.round(x + (B[k] - x) * t));
    }
  }
  return hex(stops[stops.length - 1][1]);
}
// Build a byte -> color-index LUT for a frame (palette quantised to 1 dBZ / 1 m/s steps)
function lutFor(f, product) {
  const lut = new Int16Array(256).fill(-1), colors = [], seen = new Map();
  for (let b = 0; b < 256; b++) {
    let key, rgb;
    if (b === 1 && product === 'N0G') { key = 'rf'; rgb = [122, 47, 168]; }
    else {
      const v = value(f, b);
      if (v === null) continue;
      if (product === 'N0B') { if (v < RAIN_STOPS[0][0]) continue; key = Math.floor(v); rgb = ramp(RAIN_STOPS, key + 0.5); }
      else { key = Math.round(v); rgb = ramp(WIND_STOPS, key); }
    }
    if (!seen.has(key)) { seen.set(key, colors.length); colors.push(`rgb(${rgb.join(',')})`); }
    lut[b] = seen.get(key);
  }
  return { lut, colors };
}

// ---------- geometry ----------
const rad = Math.PI / 180;
function kmToLatLng(lat0, lon0, x, y) {
  const lat = lat0 + y / KM_PER_DEG;
  return [lat, lon0 + x / (KM_PER_DEG * Math.cos(lat * rad))];
}
function latLngToKm(lat0, lon0, lat, lon) {
  return [(lon - lon0) * KM_PER_DEG * Math.cos(((lat + lat0) / 2) * rad), (lat - lat0) * KM_PER_DEG];
}
function distKm(a, b) {
  const [x, y] = latLngToKm(a[0], a[1], b[0], b[1]);
  return Math.hypot(x, y);
}
const compass = (deg) => ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(((deg % 360) + 360) % 360 / 45) % 8];

// Precompute per frame: polygons (as km corner coords) grouped by colour, plus azimuth lookup
function prepare(f, product) {
  const { lut, colors } = lutFor(f, product);
  const groups = colors.map(() => []);
  const { nRad, nBins, bins, az, daz, gate } = f;
  for (let r = 0; r < nRad; r++) {
    const a0 = az[r] * rad, a1 = (az[r] + daz[r] * 1.12) * rad; // tiny overlap hides seams
    const s0 = Math.sin(a0), c0 = Math.cos(a0), s1 = Math.sin(a1), c1 = Math.cos(a1);
    const row = r * nBins;
    let b = 0;
    while (b < nBins) {
      const ci = lut[bins[row + b]];
      if (ci < 0) { b++; continue; }
      let e = b + 1;
      while (e < nBins && lut[bins[row + e]] === ci) e++;
      const R0 = b * gate, R1 = e * gate;
      groups[ci].push(R0 * s0, R0 * c0, R1 * s0, R1 * c0, R1 * s1, R1 * c1, R0 * s1, R0 * c1);
      b = e;
    }
  }
  const lookup = new Int16Array(720).fill(-1);
  for (let r = 0; r < nRad; r++) {
    const w = Math.max(1, Math.round(daz[r] * 2));
    const start = Math.round((((az[r] % 360) + 360) % 360) * 2);
    for (let k = 0; k < w; k++) lookup[(start + k) % 720] = r;
  }
  for (let s = 0; s < 720; s++) if (lookup[s] < 0) lookup[s] = lookup[(s + 719) % 720];
  return { colors, groups: groups.map((g) => Float32Array.from(g)), lookup };
}

function sample(f, prep, lat, lon) {
  const [x, y] = latLngToKm(f.lat, f.lon, lat, lon);
  const range = Math.hypot(x, y);
  const azd = ((Math.atan2(x, y) / rad) + 360) % 360;
  const bin = Math.floor(range / f.gate);
  if (bin >= f.nBins) return { out: true, range };
  const r = prep.lookup[Math.floor(azd * 2) % 720];
  if (r < 0) return { out: true, range };
  const byte = f.bins[r * f.nBins + bin];
  return { byte, v: value(f, byte), range, azd };
}

// nearest echo >= minDbz to a point; returns {d, bearing} in km/deg from the point
function nearestRain(f, lat, lon, minDbz = 20) {
  const [ux, uy] = latLngToKm(f.lat, f.lon, lat, lon);
  const minByte = Math.ceil((minDbz - f.min) / f.inc) + 2;
  let best = Infinity, bx = 0, by = 0;
  for (let r = 0; r < f.nRad; r++) {
    const a = (f.az[r] + f.daz[r] / 2) * rad, s = Math.sin(a), c = Math.cos(a), row = r * f.nBins;
    for (let b = 0; b < f.nBins; b++) {
      if (f.bins[row + b] < minByte) continue;
      const R = (b + 0.5) * f.gate, x = R * s - ux, y = R * c - uy, d = x * x + y * y;
      if (d < best) { best = d; bx = x; by = y; }
    }
  }
  if (best === Infinity) return null;
  return { d: Math.sqrt(best), bearing: ((Math.atan2(bx, by) / rad) + 360) % 360 };
}

function describeRain(dbz) {
  if (dbz === null || dbz < 15) return 'No real rain';
  if (dbz < 20) return 'Drizzle';
  if (dbz < 30) return 'Light rain';
  if (dbz < 40) return 'Moderate rain';
  if (dbz < 50) return 'Heavy rain';
  if (dbz < 58) return 'Very heavy rain';
  return 'Intense rain, possible hail';
}
// Marshall–Palmer Z = 200 R^1.6  -> inches per hour
const rainRate = (dbz) => (Math.pow(Math.pow(10, dbz / 10) / 200, 1 / 1.6) / 25.4);
const fmtRate = (r) => (r < 0.01 ? 'under 0.01 in/hr' : `about ${r < 0.1 ? r.toFixed(2) : r.toFixed(1)} in/hr`);
const mph = (ms) => Math.round(Math.abs(ms) * 2.23694);
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const kmMi = (km) => `${Math.round(km * 0.621371)} mi`;

// ---------- map ----------
const map = L.map('map', { zoomControl: false, attributionControl: true, preferCanvas: true })
  .setView(S.me ? [S.me.lat, S.me.lon] : LA, 9);
// Base maps (no API key needed). "streets" = OpenStreetMap, dimmed to a dark style with CSS.
map.createPane('labels');
map.getPane('labels').style.zIndex = 450;
map.getPane('labels').style.pointerEvents = 'none';
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/';
const BASEMAPS = {
  streets: [L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, className: 'osm-dark',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · Radar: NOAA NWS NEXRAD',
  })],
  dark: [
    L.tileLayer(ESRI + 'World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', { maxZoom: 16, maxNativeZoom: 16, attribution: 'Map &copy; Esri · Radar: NOAA NWS NEXRAD' }),
    L.tileLayer(ESRI + 'World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', { maxZoom: 16, maxNativeZoom: 16, pane: 'labels' }),
  ],
};
let baseName = null;
function setBase(name) {
  if (!BASEMAPS[name]) name = 'streets';
  if (baseName) BASEMAPS[baseName].forEach((l) => map.removeLayer(l));
  baseName = name;
  BASEMAPS[name].forEach((l) => l.addTo(map));
  store.set('base', name);
  document.querySelectorAll('#base button').forEach((b) => b.classList.toggle('on', b.dataset.b === name));
}
// if a map server starts failing, fall back to the other one
let tileErrors = 0;
Object.entries(BASEMAPS).forEach(([name, ls]) => ls[0].on('tileerror', () => {
  if (++tileErrors > 8 && baseName === name) { tileErrors = 0; setBase(name === 'streets' ? 'dark' : 'streets'); }
}));

const PAD = 0.35;
const RadarLayer = L.Layer.extend({
  onAdd(m) {
    this._c = L.DomUtil.create('canvas', 'radar-canvas');
    m.getPanes().overlayPane.appendChild(this._c);
    m.on('moveend zoomend resize viewreset', this.reset, this);
    m.on('zoomstart', () => { this._c.style.visibility = 'hidden'; });
    this.reset();
  },
  reset() {
    const m = this._map, s = m.getSize(), dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = s.x * (1 + 2 * PAD); this.h = s.y * (1 + 2 * PAD); this.dpr = dpr;
    this._c.width = Math.round(this.w * dpr); this._c.height = Math.round(this.h * dpr);
    this._c.style.width = this.w + 'px'; this._c.style.height = this.h + 'px';
    L.DomUtil.setPosition(this._c, m.containerPointToLayerPoint([-s.x * PAD, -s.y * PAD]));
    this._c.style.visibility = '';
    this.draw();
  },
  draw() {
    const ctx = this._c.getContext('2d'), m = this._map;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this._c.width, this._c.height);
    const fr = S.cur;
    if (!fr || !fr.prep) return;
    const f = fr.data, prep = fr.prep, size = m.getSize();
    const z = m.getZoom(), W = 256 * Math.pow(2, z);
    const origin = m.getPixelOrigin(), pane = m._getMapPanePos();
    const ox = -origin.x + pane.x + size.x * PAD, oy = -origin.y + pane.y + size.y * PAD;
    const lat0 = f.lat, lon0 = f.lon;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.globalAlpha = S.opacity;
    const P = (x, y) => {
      const lat = lat0 + y / KM_PER_DEG, lon = lon0 + x / (KM_PER_DEG * Math.cos(lat * rad));
      return [(lon + 180) / 360 * W + ox, (0.5 - Math.log(Math.tan(Math.PI / 4 + lat * rad / 2)) / (2 * Math.PI)) * W + oy];
    };
    prep.groups.forEach((g, ci) => {
      if (!g.length) return;
      ctx.fillStyle = prep.colors[ci];
      ctx.beginPath();
      for (let i = 0; i < g.length; i += 8) {
        let p = P(g[i], g[i + 1]); ctx.moveTo(p[0], p[1]);
        p = P(g[i + 2], g[i + 3]); ctx.lineTo(p[0], p[1]);
        p = P(g[i + 4], g[i + 5]); ctx.lineTo(p[0], p[1]);
        p = P(g[i + 6], g[i + 7]); ctx.lineTo(p[0], p[1]);
        ctx.closePath();
      }
      ctx.fill();
    });
  },
});
const radar = new RadarLayer().addTo(map);

let meMarker = null, stationMarker = null, rangeRing = null;
function drawMe() {
  if (!S.me) return;
  const icon = L.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [18, 18], iconAnchor: [9, 9] });
  if (meMarker) meMarker.setLatLng([S.me.lat, S.me.lon]);
  else meMarker = L.marker([S.me.lat, S.me.lon], { icon, zIndexOffset: 1000, interactive: false }).addTo(map);
}
function drawStation(st) {
  const icon = L.divIcon({ className: '', html: `<div class="stn">${st[0]}</div>`, iconSize: [40, 18], iconAnchor: [20, 9] });
  if (stationMarker) map.removeLayer(stationMarker);
  if (rangeRing) map.removeLayer(rangeRing);
  stationMarker = L.marker([st[3], st[4]], { icon, interactive: false }).addTo(map);
  rangeRing = L.circle([st[3], st[4]], { radius: (S.product === 'N0B' ? 460 : 300) * 1000, color: '#6f8596', weight: 1, dashArray: '3 7', fill: false, interactive: false }).addTo(map);
}

// ---------- stations ----------
function nearestStations(lat, lon) {
  return STATIONS.map((s) => ({ s, d: distKm([lat, lon], [s[3], s[4]]) })).sort((a, b) => a.d - b.d);
}
function fillStationPicker() {
  const ref = S.me ? [S.me.lat, S.me.lon] : LA;
  const list = nearestStations(ref[0], ref[1]);
  const sel = $('station');
  sel.innerHTML = '';
  const auto = document.createElement('option');
  auto.value = ''; auto.textContent = `Nearest to me (${list[0].s[0]})`;
  sel.appendChild(auto);
  for (const { s, d } of list) {
    const o = document.createElement('option');
    o.value = s[0]; o.textContent = `${s[0]} · ${s[1]}, ${s[2]} · ${kmMi(d)}`;
    sel.appendChild(o);
  }
  sel.value = S.manualStation || '';
}
function chooseStation() {
  const ref = S.me ? [S.me.lat, S.me.lon] : LA;
  const st = (S.manualStation && STATIONS.find((s) => s[0] === S.manualStation)) || nearestStations(ref[0], ref[1])[0].s;
  if (!S.station || S.station[0] !== st[0]) { S.station = st; drawStation(st); loadFrames(true); }
}

// ---------- data loading ----------
// Every scan in the chosen range is listed; a scan is downloaded only when you scrub to it.
const pad2 = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getUTCFullYear()}_${pad2(d.getUTCMonth() + 1)}_${pad2(d.getUTCDate())}`;
const MAX_CACHED = 24;
async function listKeys(id, product, since) {
  const days = [];
  for (let t = Date.UTC(new Date(since).getUTCFullYear(), new Date(since).getUTCMonth(), new Date(since).getUTCDate()); t <= Date.now(); t += 86400000) days.push(dayKey(new Date(t)));
  const lists = await Promise.all(days.map(async (day) => {
    const r = await fetch(`${BUCKET}?list-type=2&prefix=${id}_${product}_${day}`, { cache: 'no-store' });
    if (!r.ok) throw new Error('list ' + r.status);
    return [...(await r.text()).matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
  }));
  return lists.flat().map((key) => {
    const p = key.split('_').slice(2).map(Number); // YYYY MM DD hh mm ss
    return { key, time: Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4], p[5]) };
  }).filter((k) => k.time >= since).sort((a, b) => a.time - b.time);
}
function fetchFrame(fr, product) {
  if (fr.data) return Promise.resolve(fr);
  if (!fr.loading) {
    fr.loading = fetch(BUCKET + fr.key)
      .then((r) => { if (!r.ok) throw new Error('scan ' + r.status); return r.arrayBuffer(); })
      .then((ab) => { fr.data = parseLevel3(new Uint8Array(ab)); fr.prep = prepare(fr.data, product); return fr; })
      .finally(() => { fr.loading = null; evict(); });
  }
  return fr.loading;
}
// keep memory in check on phones: drop decoded scans far from where you're looking
function evict() {
  const loaded = S.frames.map((f, i) => [f, i]).filter(([f]) => f.data);
  if (loaded.length <= MAX_CACHED) return;
  const last = S.frames.length - 1;
  loaded.sort((a, b) => Math.abs(b[1] - S.idx) - Math.abs(a[1] - S.idx));
  for (const [f, i] of loaded.slice(0, loaded.length - MAX_CACHED)) {
    if (f === S.cur || i === last) continue;
    f.data = null; f.prep = null;
  }
}

async function loadFrames(fresh) {
  const token = ++S.loadToken;
  const st = S.station, product = S.product;
  if (fresh) { S.frames = []; S.idx = 0; S.cur = null; radar.draw(); renderAxis(); setLoading('Finding scans…'); }
  let list;
  try {
    list = await listKeys(st[0], product, Date.now() - S.rangeMin * 60000);
  } catch (e) {
    if (token === S.loadToken) setLoading('Can’t reach NOAA radar data. Retrying…');
    setTimeout(() => token === S.loadToken && loadFrames(fresh), 20000);
    return;
  }
  if (token !== S.loadToken) return;
  if (!list.length) { setLoading(`No recent scans from ${st[0]}. The radar may be down; pick another station.`); return; }
  setLoading('');
  mergeList(list);
  // warm the last few scans so scrubbing near "now" is instant
  for (let i = S.frames.length - 1; i >= Math.max(0, S.frames.length - 6); i--) {
    try { await fetchFrame(S.frames[i], product); } catch (e) { /* skip */ }
    if (token !== S.loadToken) return;
  }
  updateReadout();
}
// pick up scans that arrived since the last check
async function refresh() {
  if (!S.station || !S.frames.length) return;
  const token = S.loadToken, st = S.station, product = S.product;
  let list;
  try { list = await listKeys(st[0], product, S.frames[S.frames.length - 1].time - 60000); } catch (e) { return; }
  if (token !== S.loadToken) return;
  const since = Date.now() - S.rangeMin * 60000;
  const known = new Set(S.frames.map((f) => f.key));
  const added = list.filter((k) => !known.has(k.key));
  if (!added.length) { showLabels(); return; }
  mergeList(S.frames.concat(added).filter((f) => f.time >= since));
}
function mergeList(list) {
  const have = new Map(S.frames.map((f) => [f.key, f]));
  const keepKey = !S.live && S.frames[S.idx] ? S.frames[S.idx].key : null;
  S.frames = list.map((k) => have.get(k.key) || { key: k.key, time: k.time });
  const kept = keepKey ? S.frames.findIndex((f) => f.key === keepKey) : -1;
  if (kept < 0 && !S.live) setLive(true);
  renderAxis();
  show(kept >= 0 ? kept : S.frames.length - 1);
}

// ---------- timeline & UI ----------
function setLoading(t) { $('loading').textContent = t; $('loading').hidden = !t; }
const sameDay = (a, b) => a.toDateString() === b.toDateString();
function fmtWhen(t) {
  const d = new Date(t), now = new Date(), y = new Date(now - 86400000);
  const hm = fmtTime(t);
  if (sameDay(d, now)) return hm;
  if (sameDay(d, y)) return `Yesterday ${hm}`;
  return `${d.toLocaleDateString([], { weekday: 'short' })} ${hm}`;
}
function fmtAgo(t) {
  const m = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (m <= 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60), r = m % 60;
  return h < 24 ? `${h} h${r ? ` ${r} min` : ''} ago` : `${Math.floor(h / 24)} d ${h % 24} h ago`;
}
const t0 = () => S.frames[0].time;
const sliderVal = (i) => Math.round((S.frames[i].time - t0()) / 60000);
function nearestIdx(t) {
  let lo = 0, hi = S.frames.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (S.frames[mid].time <= t) lo = mid; else hi = mid; }
  return Math.abs(S.frames[hi].time - t) < Math.abs(S.frames[lo].time - t) ? hi : lo;
}
function renderAxis() {
  const n = S.frames.length;
  if (!n) { $('slider').max = 0; $('axis').innerHTML = ''; return; }
  $('slider').max = sliderVal(n - 1);
  $('slider').value = sliderVal(Math.min(S.idx, n - 1));
  const multiDay = S.frames[n - 1].time - S.frames[0].time > 30 * 3600000;
  const span = S.frames[n - 1].time - t0();
  const marks = [0, 0.25, 0.5, 0.75, 1].map((p) => t0() + p * span);
  $('axis').innerHTML = marks.map((t) => {
    const d = new Date(t);
    const lab = multiDay ? `${d.toLocaleDateString([], { weekday: 'short' })} ${d.toLocaleTimeString([], { hour: 'numeric' })}` : d.toLocaleTimeString([], { hour: 'numeric' });
    return `<span>${lab}</span>`;
  }).join('');
}
// labels follow the slider instantly; the picture follows once that scan is downloaded
function showLabels() {
  const fr = S.frames[S.idx];
  if (!fr) return;
  const latest = S.idx === S.frames.length - 1;
  $('time').textContent = fmtWhen(fr.time);
  $('rel').textContent = (fr.data ? '' : 'loading scan · ') + (latest ? `latest · ${fmtAgo(fr.time)}` : fmtAgo(fr.time));
  $('rel').classList.toggle('stale', latest && Date.now() - fr.time > 20 * 60000);
  $('rhead').parentElement.classList.toggle('waiting', fr !== S.cur);
  const rt = $('rtime');
  rt.classList.toggle('past', !S.live);
  rt.textContent = S.live ? `Live · ${fmtWhen(fr.time)}` : `Viewing ${fmtWhen(fr.time)} · ${fmtAgo(fr.time)}`;
}
let fetchTimer = null;
function show(i) {
  const n = S.frames.length;
  if (!n) return;
  S.idx = Math.max(0, Math.min(n - 1, i));
  $('slider').value = sliderVal(S.idx);
  showLabels();
  const fr = S.frames[S.idx];
  if (fr.data) { display(fr); return; }
  clearTimeout(fetchTimer);
  const product = S.product;
  fetchTimer = setTimeout(() => {
    fetchFrame(fr, product).then(() => { if (S.frames[S.idx] === fr && S.product === product) display(fr); })
      .catch(() => { if (S.frames[S.idx] === fr) $('rel').textContent = 'couldn’t load this scan'; });
  }, 90);
}
function display(fr) {
  S.cur = fr;
  radar.draw();
  showLabels();
  updateReadout();
  updateTapPopup();
}
function setLive(on) {
  S.live = on;
  $('live').classList.toggle('on', on);
  $('live').textContent = on ? 'Live' : 'Go live';
  $('live').setAttribute('aria-pressed', String(on));
}

// The answer to "what's happening at my spot" for the scan on screen
function updateReadout() {
  const head = $('rhead'), sub = $('rsub');
  const cur = S.cur;
  if (!cur || !cur.data) return;
  const f = cur.data;
  if (!S.me) { head.textContent = 'Tap ◎ to see rain at your spot'; sub.textContent = `Radar ${S.station[0]} · ${S.station[1]}`; return; }
  const dist = distKm([f.lat, f.lon], [S.me.lat, S.me.lon]);
  const verb = S.live ? '' : 'was ';
  if (S.product === 'N0G') {
    const sm = sample(f, cur.prep, S.me.lat, S.me.lon);
    if (sm.out || sm.v === null) head.textContent = 'No wind echo over you';
    else head.textContent = `${mph(sm.v)} mph ${sm.v < 0 ? 'toward' : 'away from'} the radar`;
    sub.textContent = `Radial wind about ${kmMi(dist)} from ${S.station[0]}, beam ~${beamHeightFt(dist).toLocaleString()} ft above the radar`;
    return;
  }
  const sm = sample(f, cur.prep, S.me.lat, S.me.lon);
  const here = sm.out ? null : sm.v;
  const near = nearestRain(f, S.me.lat, S.me.lon, 20);
  if (here !== null && here >= 15) {
    head.textContent = `${describeRain(here)} ${S.live ? '' : 'was '}over you`.replace('  ', ' ');
    sub.textContent = `${Math.round(here)} dBZ · ${fmtRate(rainRate(here))}`;
  } else if (near && near.d < 300) {
    let trend = '';
    const ci = S.frames.indexOf(cur);
    let oi = -1;
    for (let k = ci - 1; k >= 0; k--) { const dt = f.time - S.frames[k].time; if (dt >= 15 * 60000) { if (dt <= 40 * 60000) oi = k; break; } }
    const old = oi >= 0 ? S.frames[oi] : null;
    if (old && old.data) {
      const o = nearestRain(old.data, S.me.lat, S.me.lon, 20);
      if (o) { const dd = near.d - o.d; trend = dd < -3 ? ', moving closer' : dd > 3 ? ', moving away' : ', holding steady'; }
    } else if (old) {
      fetchFrame(old, S.product).then(() => { if (S.cur === cur) updateReadout(); }).catch(() => {});
    }
    head.textContent = near.d < 2 ? `Rain ${verb}right at the edge of your spot` : `Dry ${S.live ? 'here' : 'then'} · rain ${kmMi(near.d)} ${compass(near.bearing)}${trend}`;
    sub.textContent = 'Nearest echo of 20+ dBZ';
  } else {
    head.textContent = S.live ? 'No rain anywhere near you' : 'No rain anywhere near you then';
    sub.textContent = `Radar ${S.station[0]} saw no rain within ${kmMi(460)}`;
  }
}
// 0.5° beam height above the radar with 4/3 earth refraction
function beamHeightFt(km) {
  const Re = 6371 * 4 / 3, h = Math.sqrt(km * km + Re * Re + 2 * km * Re * Math.sin(0.5 * rad)) - Re;
  return Math.round(h * 3280.84 / 100) * 100;
}

// tap anywhere to read the value
let tapPopup = null, tapAt = null;
map.on('click', (e) => { tapAt = e.latlng; updateTapPopup(true); });
function updateTapPopup(open) {
  if (!tapAt) return;
  const fr = S.cur;
  if (!fr || !fr.prep) return;
  const sm = sample(fr.data, fr.prep, tapAt.lat, tapAt.lng);
  let txt;
  if (sm.out) txt = 'Out of radar range';
  else if (sm.byte === 1) txt = 'Range folded (no reliable data)';
  else if (sm.v === null || (S.product === 'N0B' && sm.v < RAIN_STOPS[0][0])) txt = S.product === 'N0B' ? 'No rain here' : 'No echo here';
  else if (S.product === 'N0B') txt = `<b>${Math.round(sm.v)} dBZ</b> · ${describeRain(sm.v)}<br>${sm.v >= 15 ? fmtRate(rainRate(sm.v)) : 'mist, dust or clutter'}`;
  else txt = `<b>${mph(sm.v)} mph</b> ${sm.v < 0 ? 'toward' : 'away from'} ${S.station[0]}`;
  txt += `<br><span class="muted">${kmMi(sm.range)} from ${S.station[0]}, ${fmtTime(fr.data.time)}</span>`;
  if (!tapPopup) tapPopup = L.popup({ closeButton: true, autoPan: false, className: 'tap' }).on('remove', () => { tapAt = null; tapPopup = null; });
  tapPopup.setLatLng(tapAt).setContent(txt);
  if (open) tapPopup.openOn(map);
}

function setMe(lat, lon, label) {
  S.me = { lat, lon, label };
  store.set('me', S.me);
  drawMe();
  fillStationPicker();
  chooseStation();
  updateReadout();
}
function locate(recenter) {
  if (!navigator.geolocation) { $('rhead').textContent = 'Location isn’t available in this browser'; return; }
  $('locate').classList.add('busy');
  navigator.geolocation.getCurrentPosition((p) => {
    $('locate').classList.remove('busy');
    setMe(p.coords.latitude, p.coords.longitude, 'You');
    if (recenter) map.setView([p.coords.latitude, p.coords.longitude], Math.max(map.getZoom(), 10));
  }, () => {
    $('locate').classList.remove('busy');
    if (!S.me) { $('rhead').textContent = 'Location is off'; $('rsub').textContent = 'Allow location for this site, or tap and hold the map to set your spot'; }
  }, { enableHighAccuracy: false, timeout: 12000, maximumAge: 120000 });
}
map.on('contextmenu', (e) => setMe(e.latlng.lat, e.latlng.lng, 'Pinned'));

// ---------- controls ----------
function setProduct(p) {
  S.product = p; store.set('product', p);
  document.querySelectorAll('#product button').forEach((b) => b.classList.toggle('on', b.dataset.p === p));
  $('legend-rain').hidden = p !== 'N0B';
  $('legend-wind').hidden = p !== 'N0G';
  if (S.station) { drawStation(S.station); loadFrames(true); }
}
$('product').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setProduct(b.dataset.p); });
$('station').addEventListener('change', (e) => {
  S.manualStation = e.target.value || null; store.set('station', S.manualStation);
  chooseStation();
  if (S.station) map.setView([S.station[3], S.station[4]], Math.min(map.getZoom(), 8));
});
$('live').addEventListener('click', () => { setLive(true); show(S.frames.length - 1); refresh(); });
$('slider').addEventListener('input', (e) => {
  if (!S.frames.length) return;
  const i = nearestIdx(t0() + +e.target.value * 60000);
  setLive(i === S.frames.length - 1);
  show(i);
});
$('locate').addEventListener('click', () => locate(true));
document.querySelectorAll('#range button').forEach((b) => {
  b.classList.toggle('on', +b.dataset.min === S.rangeMin);
  b.addEventListener('click', () => {
    S.rangeMin = +b.dataset.min; store.set('range', S.rangeMin);
    document.querySelectorAll('#range button').forEach((x) => x.classList.toggle('on', x === b));
    loadFrames(false);
  });
});
document.querySelectorAll('#base button').forEach((b) => b.addEventListener('click', () => setBase(b.dataset.b)));
$('opacity').value = Math.round(S.opacity * 100);
$('opacity').addEventListener('input', (e) => { S.opacity = +e.target.value / 100; store.set('opacity2', S.opacity); radar.draw(); });
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'SELECT') return;
  if (e.key === 'ArrowRight') { show(S.idx + 1); setLive(S.idx === S.frames.length - 1); }
  if (e.key === 'ArrowLeft') { setLive(false); show(S.idx - 1); }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

// ---------- boot ----------
setBase(store.get('base', 'streets'));
setLive(true);
setProduct(S.product);
fillStationPicker();
drawMe();
chooseStation();
locate(!S.me);
setInterval(refresh, 60000); // new scans every ~2–6 min
