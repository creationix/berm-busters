// Course geometry in "trail coordinates":
//   s = distance along the centreline in metres (wraps at track.length)
//   d = sideways offset from the centreline in metres (+ = right of travel)
// The centreline is a closed smooth curve through the course's control points,
// resampled every metre. Hills, ramps and rollers are added to the height profile,
// so anything that drives the profile can leave the ground at a crest or a ramp lip.

import { createTerrain } from './terrain.js';

export const EDGE = { FOREST: 0, WALL: 1, CLIFF: 2 };
export const SURF = { DIRT: 0, WOOD: 1, ROCK: 2 };

const TAU = Math.PI * 2;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function catmull(p0, p1, p2, p3, t) {
  const t2 = t * t, t3 = t2 * t;
  return 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
}
// Centripetal Catmull-Rom: spacing the knots by the square root of the distance between points keeps a
// curve through unevenly spaced points from overshooting into loops (a branch's points are 10 m apart
// where it leaves the trail, then 80 m apart).
function centripetal(P0, P1, P2, P3, t, key) {
  const knot = (a, b) => Math.max(1e-3, Math.sqrt(Math.hypot(b.x - a.x, b.z - a.z)));
  const t0 = 0, t1 = knot(P0, P1), t2 = t1 + knot(P1, P2), t3 = t2 + knot(P2, P3), u = t1 + (t2 - t1) * t;
  const p0 = P0[key], p1 = P1[key], p2 = P2[key], p3 = P3[key];
  const a1 = ((t1 - u) * p0 + (u - t0) * p1) / (t1 - t0), a2 = ((t2 - u) * p1 + (u - t1) * p2) / (t2 - t1), a3 = ((t3 - u) * p2 + (u - t2) * p3) / (t3 - t2);
  const b1 = ((t2 - u) * a1 + (u - t0) * a2) / (t2 - t0), b2 = ((t3 - u) * a2 + (u - t1) * a3) / (t3 - t1);
  return ((t2 - u) * b1 + (u - t1) * b2) / (t2 - t1);
}

export function buildTrack(course) {
  const open = !!course.open;
  const sc = course.scale || 1;
  const pts = course.points.map(p => ({ x: p.x * sc, z: p.z * sc, y: p.y || 0, w: p.w || course.halfWidth || 5.5 }));
  const n = pts.length;
  const P = i => pts[open ? clamp(i, 0, n - 1) : ((i % n) + n) % n];

  // 1. Dense polyline with running length, remembering the control-point parameter u.
  const dense = [];
  const SUB = 48;
  let len = 0, prev = null;
  for (let i = 0; i < (open ? n - 1 : n); i++) {
    // Past an open end, mirror the next point instead of repeating the end, so the curve leaves straight along it.
    const mirror = (a, b) => ({ x: 2 * a.x - b.x, z: 2 * a.z - b.z, y: 2 * a.y - b.y, w: a.w });
    const P1 = P(i), P2 = P(i + 1);
    const P0 = open && course.centripetal && i === 0 ? mirror(P1, P2) : P(i - 1);
    const P3 = open && course.centripetal && i + 2 > n - 1 ? mirror(P2, P1) : P(i + 2);
    for (let j = 0; j < SUB; j++) {
      const t = j / SUB;
      const curve = course.centripetal ? key => centripetal(P0, P1, P2, P3, t, key) : key => catmull(P0[key], P1[key], P2[key], P3[key], t);
      const q = { x: curve('x'), z: curve('z'), y: curve('y'), w: curve('w'), u: i + t };
      if (prev) len += Math.hypot(q.x - prev.x, q.z - prev.z);
      q.len = len; dense.push(q); prev = q;
    }
  }
  const last = open ? pts[n - 1] : dense[0];
  const total = len + Math.hypot(last.x - prev.x, last.z - prev.z);
  dense.push({ ...last, u: open ? n - 1 : n, len: total });

  // 2. Resample every metre.
  const N = Math.max(3, Math.round(total) + (open ? 1 : 0));
  const step = total / (open ? N - 1 : N);
  const X = new Float32Array(N), Z = new Float32Array(N), baseY = new Float32Array(N), HW = new Float32Array(N), U = new Float32Array(N);
  let k = 0;
  for (let i = 0; i < N; i++) {
    const target = i * step;
    while (dense[k + 1].len < target) k++;
    const a = dense[k], b = dense[k + 1];
    const f = (target - a.len) / Math.max(1e-6, b.len - a.len);
    X[i] = a.x + (b.x - a.x) * f; Z[i] = a.z + (b.z - a.z) * f;
    baseY[i] = a.y + (b.y - a.y) * f; HW[i] = a.w + (b.w - a.w) * f; U[i] = a.u + (b.u - a.u) * f;
  }
  const wrap = i => open ? clamp(i, 0, N - 1) : ((i % N) + N) % N;

  // 3. Direction, curvature and banking.
  const PSI = new Float32Array(N), KAPPA = new Float32Array(N), BANK = new Float32Array(N);
  for (let i = 0; i < N; i++) PSI[i] = Math.atan2(Z[wrap(i + 1)] - Z[wrap(i - 1)], X[wrap(i + 1)] - X[wrap(i - 1)]);
  const angDiff = (a, b) => { let d = a - b; while (d > Math.PI) d -= TAU; while (d < -Math.PI) d += TAU; return d; };
  const rawK = new Float32Array(N);
  for (let i = 0; i < N; i++) rawK[i] = angDiff(PSI[wrap(i + 2)], PSI[wrap(i - 2)]) / (4 * step);
  for (let i = 0; i < N; i++) {
    let sum = 0; for (let j = -4; j <= 4; j++) sum += rawK[wrap(i + j)];
    KAPPA[i] = sum / 9;
  }
  for (let i = 0; i < N; i++) {
    let sum = 0; for (let j = -10; j <= 10; j++) sum += KAPPA[wrap(i + j)];
    BANK[i] = clamp((sum / 21) * 9, -0.4, 0.4);   // lean into the turn: positive = right side lower
  }

  // Convert a control-point position (e.g. 4.5 = halfway between points 4 and 5) to metres along the trail.
  function sOfU(u) {
    u = open ? clamp(u, 0, n - 1) : ((u % n) + n) % n;
    let lo = 0, hi = N - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (U[mid] <= u) lo = mid; else hi = mid - 1; }
    return lo * step;
  }

  // 4. Features: ramps, tabletops, rollers (height), wood surface, boost pads, edges.
  const FEAT = new Float32Array(N), SURFACE = new Uint8Array(N), EDGE_L = new Uint8Array(N), EDGE_R = new Uint8Array(N);
  const boosts = [], ramps = [];
  const forRange = (s0, s1, fn) => {
    const i0 = Math.floor(s0 / step), i1 = Math.ceil(s1 / step);
    for (let i = i0; i <= i1; i++) fn(wrap(i), clamp((i * step - s0) / Math.max(1e-6, s1 - s0), 0, 1));
  };
  for (const f of course.features || []) {
    const s0 = sOfU(f.at);
    if (f.type === 'kicker') {
      // Rises to a lip then stops dead: anything quick enough flies off the end.
      const L = f.len || 9, H = f.h || 1.5;
      forRange(s0 - L, s0, (i, t) => { FEAT[i] += H * t * t; SURFACE[i] = SURF.WOOD; });
      ramps.push({ type: 'kicker', s: s0, len: L, h: H });
    } else if (f.type === 'table') {
      const R = f.ramp || 7, T = f.top || 8, H = f.h || 1.4;
      // One pass over the whole shape (up-ramp, flat top, down-ramp) so no sample is counted twice.
      const span = R + T + R;
      forRange(s0 - R, s0 + T + R, (i, t) => {
        const x = t * span;
        const up = x < R ? x / R : x > R + T ? (span - x) / R : 1;
        FEAT[i] += H * (0.5 - 0.5 * Math.cos(Math.PI * up)); SURFACE[i] = SURF.WOOD;
      });
      ramps.push({ type: 'table', s: s0, len: R, h: H });
    } else if (f.type === 'rollers') {
      const C = f.count || 3, W = f.len || 11, H = f.h || 0.9;
      forRange(s0, s0 + C * W, (i, t) => { FEAT[i] += H * (0.5 - 0.5 * Math.cos(TAU * t * C)); });
    } else if (f.type === 'boost') {
      const L = f.len || 9;
      boosts.push({ s0, s1: s0 + L, d: f.d || 0, half: f.half || 2.2 });
    }
  }
  for (const e of course.edges || []) {
    const s0 = sOfU(e.from), s1 = sOfU(e.to);
    const span = s1 > s0 ? s1 - s0 : s1 + total - s0;
    forRange(s0, s0 + span, i => {
      if (e.left) EDGE_L[i] = EDGE[e.left.toUpperCase()];
      if (e.right) EDGE_R[i] = EDGE[e.right.toUpperCase()];
      if (e.surface) SURFACE[i] = SURF[e.surface.toUpperCase()];
    });
  }
  const Y = new Float32Array(N);
  for (let i = 0; i < N; i++) Y[i] = baseY[i] + FEAT[i];

  // ---- Queries ----
  const lerpArr = (A, s) => {
    const q = s / step, i = Math.floor(q), f = q - i;
    const a = A[wrap(i)], b = A[wrap(i + 1)];
    return a + (b - a) * f;
  };
  const track = {
    course, name: course.name, laps: course.laps || 3, open,
    length: total, N, step,
    X, Z, Y, baseY, HW, PSI, KAPPA, BANK, SURFACE, EDGE_L, EDGE_R, FEAT,
    boosts, ramps,
    wrapS: s => open ? clamp(s, 0, total) : ((s % total) + total) % total,
    index: s => wrap(Math.floor(s / step)),
    sOfU,
    heightAt: s => lerpArr(Y, s),
    baseHeightAt: s => lerpArr(baseY, s),
    kappaAt: s => lerpArr(KAPPA, s),
    bankAt: s => lerpArr(BANK, s),
    halfWidthAt: s => lerpArr(HW, s),
    edgeAt: (s, side) => (side < 0 ? EDGE_L : EDGE_R)[wrap(Math.round(s / step))],
    psiAt: s => {
      const q = s / step, i = Math.floor(q), f = q - i;
      const a = PSI[wrap(i)];
      return a + angDiff(PSI[wrap(i + 1)], a) * f;
    },
    // Shortest signed distance along the trail from s2 to s1.
    deltaS: (s1, s2) => { let d = (s1 - s2) % total; if (d > total / 2) d -= total; if (d < -total / 2) d += total; return d; },
    // World position of a trail coordinate. Height includes banking.
    toWorld(s, d, out = {}) {
      const psi = track.psiAt(s);
      const fx = Math.cos(psi), fz = Math.sin(psi);
      out.x = lerpArr(X, s) - fz * d;
      out.z = lerpArr(Z, s) + fx * d;
      out.y = lerpArr(Y, s) - d * Math.sin(lerpArr(BANK, s));
      out.psi = psi;
      return out;
    },
    boostAt(s, d) {
      for (const b of boosts) {
        let rel = s - b.s0; if (rel < 0) rel += total;
        if (rel <= b.s1 - b.s0 && Math.abs(d - b.d) <= b.half) return true;
      }
      return false;
    },
  };
  track.speedScale = () => 1;
  track.branches = [];
  for (const b of course.branches || []) {
    const fromS = sOfU(b.from), toS = sOfU(b.to);
    if (!(toS > fromS && toS < total - 35)) throw new Error(`Invalid branch ${b.id}`);
    const point = s => { const w = track.toWorld(s, 0); return { x: w.x, z: w.z, y: w.y, w: track.halfWidthAt(s) }; };
    const geometry = buildTrack({ open: true, centripetal: true, hidden: !!b.hidden, name: b.name, halfWidth: b.halfWidth || 3.5,
      points: [point(fromS), point(fromS + 10), ...b.points.map(p => ({ ...p, x: p.x * sc, z: p.z * sc })), point(toS - 10), point(toS)],
      features: b.features || [], edges: b.edges || [] });
    const scale = (toS - fromS) / geometry.length, local = s => clamp((s - fromS) / scale, 0, geometry.length);
    // Where the roads overlap, shape the branch like the trail (height and bank), so the two surfaces meet.
    const BLEND = 25, G = geometry;
    for (let i = 0; i < G.N; i++) {
      const l = i * G.step, a = l / BLEND, z = (G.length - l) / BLEND;
      if (a >= 1 && z >= 1) continue;
      const f = a < 1 ? a * a * (3 - 2 * a) : z * z * (3 - 2 * z), s = a < 1 ? fromS + l : toS - (G.length - l);
      G.BANK[i] = track.bankAt(s) + (G.BANK[i] - track.bankAt(s)) * f;
      G.Y[i] = track.heightAt(s) + (G.Y[i] - track.heightAt(s)) * f;
      G.baseY[i] = track.baseHeightAt(s) + (G.baseY[i] - track.baseHeightAt(s)) * f;
    }
    const path = { ...track, branches: [], geometry, ...b, fromS, toS, scale, length: total,
      toWorld: (s, d, out) => geometry.toWorld(local(s), d, out), speedScale: () => scale };
    for (const key of ['heightAt', 'baseHeightAt', 'kappaAt', 'bankAt', 'halfWidthAt', 'psiAt']) path[key] = s => geometry[key](local(s));
    path.edgeAt = (s, side) => geometry.edgeAt(local(s), side);
    path.boostAt = (s, d) => geometry.boostAt(local(s), d);
    track.branches.push(path);
  }
  track.path = id => track.branches.find(b => b.id === id) || track;
  let terrain;
  track.getTerrain = () => terrain || (terrain = createTerrain(track));
  // Off the trail the land is carved below the road (and ignores its ramps), so blend from the road's
  // edge down to the land over a short verge: the ground never steps, whichever way you cross the edge.
  const VERGE = 4;
  for (const path of [track, ...track.branches]) path.groundAt = (s, d) => {
    const w = path.toWorld(s, d), land = track.getTerrain().heightAt(w.x, w.z), hw = path.halfWidthAt(s);
    const o = Math.abs(d) - hw;
    if (o <= 0) return Math.max(w.y, land);
    if (o >= VERGE) return land;
    const edge = path.toWorld(s, Math.sign(d) * hw).y, f = o / VERGE;
    return Math.max(land, edge + (land - edge) * f * f * (3 - 2 * f));
  };
  // Where on this path a world point lies, searching `span` metres either side of the lap coordinate s.
  const nearestIndex = (geo, x, z, i0, i1) => {
    let best = Infinity, bi = i0;
    for (let i = i0; i <= i1; i++) {
      const k = geo.open ? clamp(i, 0, geo.N - 1) : ((i % geo.N) + geo.N) % geo.N;
      const dd = (x - geo.X[k]) ** 2 + (z - geo.Z[k]) ** 2;
      if (dd < best) { best = dd; bi = k; }
    }
    const dx = x - geo.X[bi], dz = z - geo.Z[bi], c = Math.cos(geo.PSI[bi]), sn = Math.sin(geo.PSI[bi]);
    return { s: bi * geo.step + dx * c + dz * sn, d: -dx * sn + dz * c };
  };
  track.project = (x, z, s, span = 40) => {
    const q = nearestIndex(track, x, z, Math.floor((s - span) / step), Math.ceil((s + span) / step));
    return { s: track.wrapS(q.s), d: q.d };
  };
  for (const b of track.branches) b.project = (x, z, s, span = 40) => {
    const g = b.geometry, l = clamp((s - b.fromS) / b.scale, 0, g.length);
    const q = nearestIndex(g, x, z, Math.floor((l - span) / g.step), Math.ceil((l + span) / g.step));
    return { s: b.fromS + clamp(q.s, 0, g.length) * b.scale, d: q.d };
  };
  return track;
}
