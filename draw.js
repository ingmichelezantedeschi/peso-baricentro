/* Peso e baricentro – motore di disegno
 * Geometria IFC (web-ifc) -> viste ortogonali con linee nascoste rimosse -> tavola A3 (primitive in mm)
 * -> PDF (jsPDF) e DXF R12.  Nessuna dipendenza dal visualizzatore: funziona anche in Node per i test.
 */
(function (root) {
  'use strict';

  // ------------------------------------------------------------------ IFC
  const IFC = {api: null, models: new Map()};

  async function initIfc(WebIFC, wasmPath) {
    if (IFC.api) return IFC.api;
    const api = new WebIFC.IfcAPI();
    if (wasmPath) api.SetWasmPath(wasmPath, true);
    await api.Init(undefined, true);
    IFC.api = api; IFC.W = WebIFC;
    return api;
  }

  /** Apre un IFC e costruisce la mappa GlobalId -> expressID e la scomposizione degli assiemi */
  function openIfc(key, bytes) {
    const api = IFC.api, W = IFC.W;
    if (IFC.models.has(key)) return IFC.models.get(key);
    const id = api.OpenModel(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), {COORDINATE_TO_ORIGIN: false});
    const g2e = new Map(), ids = api.GetLineIDsWithType(id, W.IFCPRODUCT, true);
    for (let i = 0; i < ids.size(); i++) { const e = ids.get(i); const l = api.GetLine(id, e, false); if (l && l.GlobalId) g2e.set(l.GlobalId.value, e); }
    const kids = new Map(), rels = api.GetLineIDsWithType(id, W.IFCRELAGGREGATES);
    for (let i = 0; i < rels.size(); i++) { const l = api.GetLine(id, rels.get(i), false); const p = l.RelatingObject.value; kids.set(p, (kids.get(p) || []).concat(l.RelatedObjects.map(o => o.value))); }
    const bolts = new Set(); try { const b = api.GetLineIDsWithType(id, W.IFCMECHANICALFASTENER, true); for (let i = 0; i < b.size(); i++) bolts.add(b.get(i)); } catch (e) {}
    const m = {id, g2e, kids, bolts, cache: new Map()};
    IFC.models.set(key, m);
    return m;
  }

  /** Mesh di un elemento in coordinate IFC Z-up (metri), con origine di riferimento ref per la precisione */
  function meshOf(m, eid, ref) {
    ref = m.ref || (m.ref = ref); // un solo punto di riferimento per modello: la cache resta coerente
    if (m.cache.has(eid)) return m.cache.get(eid);
    const api = IFC.api, fm = api.GetFlatMesh(m.id, eid), P = [], I = [];
    for (let k = 0; k < fm.geometries.size(); k++) {
      const pg = fm.geometries.get(k), geo = api.GetGeometry(m.id, pg.geometryExpressID);
      const v = api.GetVertexArray(geo.GetVertexData(), geo.GetVertexDataSize());
      const ix = api.GetIndexArray(geo.GetIndexData(), geo.GetIndexDataSize());
      const T = pg.flatTransformation, base = P.length / 3;
      for (let j = 0; j < v.length; j += 6) {
        const x = v[j], y = v[j + 1], z = v[j + 2];
        const X = T[0] * x + T[4] * y + T[8] * z + T[12], Y = T[1] * x + T[5] * y + T[9] * z + T[13], Z = T[2] * x + T[6] * y + T[10] * z + T[14];
        P.push(X - ref[0], -Z - ref[1], Y - ref[2]); // web-ifc è Y-up: riportiamo a Z-up (X, -Z, Y)
      }
      for (let j = 0; j < ix.length; j++) I.push(ix[j] + base);
    }
    const r = {pos: new Float64Array(P), idx: new Uint32Array(I), bolt: m.bolts.has(eid)};
    m.cache.set(eid, r);
    return r;
  }

  /** Espande un elemento negli elementi con geometria (assiemi -> pezzi) */
  function leaves(m, eid, out) {
    const k = m.kids.get(eid);
    if (k && k.length) k.forEach(c => leaves(m, c, out)); else out.add(eid);
    return out;
  }

  function volCentroid(mesh) {
    const p = mesh.pos, ix = mesh.idx; let V = 0, cx = 0, cy = 0, cz = 0;
    for (let j = 0; j < ix.length; j += 3) {
      const a = ix[j] * 3, b = ix[j + 1] * 3, c = ix[j + 2] * 3;
      const ax = p[a], ay = p[a + 1], az = p[a + 2], bx = p[b], by = p[b + 1], bz = p[b + 2], qx = p[c], qy = p[c + 1], qz = p[c + 2];
      const v = (ax * (by * qz - bz * qy) - ay * (bx * qz - bz * qx) + az * (bx * qy - by * qx)) / 6;
      V += v; cx += v * (ax + bx + qx) / 4; cy += v * (ay + by + qy) / 4; cz += v * (az + bz + qz) / 4;
    }
    if (Math.abs(V) < 1e-12) { // superficie aperta: media dei vertici
      let n = p.length / 3; cx = cy = cz = 0; for (let i = 0; i < p.length; i += 3) { cx += p[i]; cy += p[i + 1]; cz += p[i + 2]; }
      return {V: 0, c: [cx / n, cy / n, cz / n]};
    }
    return {V: Math.abs(V), c: [cx / V, cy / V, cz / V]};
  }
  function bboxOf(meshes) {
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    meshes.forEach(m => { const p = m.pos; for (let i = 0; i < p.length; i += 3) for (let d = 0; d < 3; d++) { const v = p[i + d]; if (v < mn[d]) mn[d] = v; if (v > mx[d]) mx[d] = v; } });
    return {mn, mx};
  }

  // ------------------------------------------------------------------ vettori
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

  // ------------------------------------------------------------------ spigoli significativi
  /** inviluppo convesso di punti 2D (catena monotona) */
  function hull2(pts) { const P = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]); if (P.length < 3) return P;
    const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]), lo = [], up = [];
    for (const p of P) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
    for (let i = P.length - 1; i >= 0; i--) { const p = P[i]; while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
    up.pop(); lo.pop(); return lo.concat(up); }
  function featureEdges(mesh, angleDeg) {
    const p = mesh.pos, ix = mesh.idx, key = new Map(), weld = new Int32Array(p.length / 3);
    for (let i = 0; i < p.length / 3; i++) {
      const k = Math.round(p[i * 3] * 2e3) + ',' + Math.round(p[i * 3 + 1] * 2e3) + ',' + Math.round(p[i * 3 + 2] * 2e3);
      let w = key.get(k); if (w === undefined) { w = i; key.set(k, i); } weld[i] = w;
    }
    const edges = new Map(), cosT = Math.cos(angleDeg * Math.PI / 180);
    const nrm = [];
    for (let t = 0; t < ix.length; t += 3) {
      const a = weld[ix[t]], b = weld[ix[t + 1]], c = weld[ix[t + 2]];
      if (a === b || b === c || a === c) { nrm.push(null); continue; }
      const A = [p[a * 3], p[a * 3 + 1], p[a * 3 + 2]], B = [p[b * 3], p[b * 3 + 1], p[b * 3 + 2]], C = [p[c * 3], p[c * 3 + 1], p[c * 3 + 2]];
      const n = norm(cross([B[0] - A[0], B[1] - A[1], B[2] - A[2]], [C[0] - A[0], C[1] - A[1], C[2] - A[2]])); nrm.push(n);
      for (const [u, v] of [[a, b], [b, c], [c, a]]) { const k = u < v ? u * 4194304 + v : v * 4194304 + u; const e = edges.get(k); if (e) e.push(n); else edges.set(k, [n]); }
    }
    const out = [];
    edges.forEach((ns, k) => {
      const u = Math.floor(k / 4194304), v = k % 4194304;
      let keep = ns.length !== 2; if (!keep) keep = dot(ns[0], ns[1]) < cosT;
      if (keep) out.push([p[u * 3], p[u * 3 + 1], p[u * 3 + 2], p[v * 3], p[v * 3 + 1], p[v * 3 + 2]]);
    });
    return out;
  }

  // ------------------------------------------------------------------ proiezione con linee nascoste
  /** view: {f: direzione di vista, up}; restituisce segmenti visibili in (u,v) metri */
  function hiddenLine(meshes, edgeSets, view, res) {
    const f = norm(view.f), r = norm(cross(f, view.up)), up = cross(r, f);
    // centro dei pezzi: le proiezioni lavorano su coordinate piccole (precisione anche con origini UTM)
    let n0 = 0; const c0 = [0, 0, 0]; meshes.forEach(m => { for (let i = 0; i < m.pos.length; i += 3) { c0[0] += m.pos[i]; c0[1] += m.pos[i + 1]; c0[2] += m.pos[i + 2]; n0++; } });
    if (n0) { c0[0] /= n0; c0[1] /= n0; c0[2] /= n0; }
    const P0 = [c0[0] * r[0] + c0[1] * r[1] + c0[2] * r[2], c0[0] * up[0] + c0[1] * up[1] + c0[2] * up[2], c0[0] * f[0] + c0[1] * f[1] + c0[2] * f[2]];
    const prjL = (x, y, z) => { x -= c0[0]; y -= c0[1]; z -= c0[2]; return [x * r[0] + y * r[1] + z * r[2], x * up[0] + y * up[1] + z * up[2], x * f[0] + y * f[1] + z * f[2]]; };
    const prj = (x, y, z) => { const q = prjL(x, y, z); return [q[0] + P0[0], q[1] + P0[1], q[2] + P0[2]]; };
    // estensione
    let umin = Infinity, umax = -Infinity, vmin = Infinity, vmax = -Infinity;
    const PP = meshes.map(m => { const q = new Float64Array(m.pos.length); for (let i = 0; i < m.pos.length; i += 3) { const s = prjL(m.pos[i], m.pos[i + 1], m.pos[i + 2]); q[i] = s[0]; q[i + 1] = s[1]; q[i + 2] = s[2]; if (s[0] < umin) umin = s[0]; if (s[0] > umax) umax = s[0]; if (s[1] < vmin) vmin = s[1]; if (s[1] > vmax) vmax = s[1]; } return q; });
    const span = Math.max(umax - umin, vmax - vmin, 1e-6), px = span / res;
    const W = Math.max(2, Math.ceil((umax - umin) / px) + 3), H = Math.max(2, Math.ceil((vmax - vmin) / px) + 3);
    const zb = new Float64Array(W * H).fill(Infinity);
    const gx = u => (u - umin) / px + 1, gy = v => (v - vmin) / px + 1;
    meshes.forEach((m, mi) => {
      const q = PP[mi], ix = m.idx;
      for (let t = 0; t < ix.length; t += 3) {
        const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
        const x0 = gx(q[a]), y0 = gy(q[a + 1]), z0 = q[a + 2], x1 = gx(q[b]), y1 = gy(q[b + 1]), z1 = q[b + 2], x2 = gx(q[c]), y2 = gy(q[c + 1]), z2 = q[c + 2];
        const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0); if (Math.abs(area) < 1e-9) continue;
        const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2))), maxX = Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2)));
        const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2))), maxY = Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2)));
        for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
          const w0 = ((x1 - x) * (y2 - y) - (x2 - x) * (y1 - y)) / area, w1 = ((x2 - x) * (y0 - y) - (x0 - x) * (y2 - y)) / area, w2 = 1 - w0 - w1;
          if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
          const z = w0 * z0 + w1 * z1 + w2 * z2, k = y * W + x; if (z < zb[k]) zb[k] = z;
        }
      }
    });
    const depthAt = (x, y) => { // minimo nell'intorno 3x3: tollera i bordi dei triangoli
      let z = Infinity; const xi = Math.round(x), yi = Math.round(y);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = xi + dx, Y = yi + dy; if (X >= 0 && Y >= 0 && X < W && Y < H) { const v = zb[Y * W + X]; if (v < z) z = v; } }
      return z;
    };
    const eps = px * 2.5, segs = [];
    edgeSets.forEach(es => es.forEach(e => {
      const A = prjL(e[0], e[1], e[2]), B = prjL(e[3], e[4], e[5]);
      const L = Math.hypot(B[0] - A[0], B[1] - A[1]) / px; const n = Math.max(2, Math.ceil(L * 1.5));
      let start = -1;
      for (let i = 0; i <= n; i++) {
        const t = i / n, u = A[0] + (B[0] - A[0]) * t, v = A[1] + (B[1] - A[1]) * t, d = A[2] + (B[2] - A[2]) * t;
        const vis = d <= depthAt(gx(u), gy(v)) + eps;
        if (vis && start < 0) start = t;
        if ((!vis || i === n) && start >= 0) { const t1 = vis ? t : (i - 1) / n; if (t1 > start) segs.push([A[0] + (B[0] - A[0]) * start, A[1] + (B[1] - A[1]) * start, A[0] + (B[0] - A[0]) * t1, A[1] + (B[1] - A[1]) * t1]); start = -1; }
      }
    }));
    const out = mergeSegs(segs, px * 0.3).map(q => [q[0] + P0[0], q[1] + P0[1], q[2] + P0[0], q[3] + P0[1]]);
    return {segs: out, umin: umin + P0[0], umax: umax + P0[0], vmin: vmin + P0[1], vmax: vmax + P0[1], prj};
  }
  function mergeSegs(segs, tol) { // elimina i doppioni di segmenti coincidenti
    const seen = new Set(), out = [];
    for (const s of segs) { const k = [s[0], s[1], s[2], s[3]].map(v => Math.round(v / tol)).join(','), k2 = [s[2], s[3], s[0], s[1]].map(v => Math.round(v / tol)).join(','); if (seen.has(k) || seen.has(k2)) continue; seen.add(k); out.push(s); }
    return out;
  }

  // ------------------------------------------------------------------ tavola
  const SCALES = [1, 2, 5, 10, 20, 25, 50, 75, 100, 125, 150, 200, 250, 500, 750, 1000, 1500, 2000, 2500, 5000];
  const nf = (v, d) => v.toLocaleString('it-IT', {minimumFractionDigits: d, maximumFractionDigits: d});
  const LOGO = {data: 'data:image/png;base64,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', w: 242, h: 78};
  const LOGO_METALSAN = {data: 'data:image/png;base64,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', w: 354, h: 132};
  /** loghi dei clienti, accanto a WSC: si sceglie nel pannello (Dati di progetto) */
  const CLIENT_LOGOS = {METALSAN: LOGO_METALSAN, SCL: {"w": 846, "h": 270, "data": "data:image/png;base64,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F+PGRUREREREwQmdPuVx5cYOzpZ0n0lERERERMFJ3l3dExERERGRPwarRyAiIiIiIqLgJCIiIiIiouAkIiIiIiKi4CQiIiIiIqLgJCIiIiIiouAkIiIiIiKi4CQiIiIiIqLgJCIiIiIiouAkIiIiIiIilykSSU9BRK7IdF+nt37c6OGIyC19BFp8FEp6TSMiNxicoj7GiMiVpUuDkzF9eDLdt0VErvvDT8ofbLqwZFKCGPVcROTmglNlnJ6CiFxznEqklL+O+gywiHCDJ07GgDEkfZZGRG46OE1MracgIh915tSfLBkMMSWa1DJPLU0MBCKp/4zwJaU+EZFfT0jm7RqeMRhroSigLEllCc6BtWcnUv2plIjIdQSnQidOIvIRJ0t9Kc924SmQCKm/45RIKS2CEwpOIvIx1bz3BKvkXA5RF4PTWX9YROTjgtOzeKynICLcxMxOYx0l+uSMiNygGGE2y28iIjcZnP63+aeegohwtfsF+WQpkmhSIKZEbQvWimW+qCZsVCuMbYU1Nt97ujAFS0SE3zIIoj856gdBeA/TKbx6ld+Oj6Fp8q9z7vyvFxH52OD037O/6SmIyJWvHThjaGPgOHraGFkvxjxY/pL/Gu3xHytjNuo1KlMQiEQS9qzEp6HlIvJhoSmlXMHra3gx5oD05k0OTD//TPrb3+Cnn+D4ON99Go3yrx9W9kREPiY4/Y//h56CiFyJNYbCGHxsedNO8TFwp1olLjn2qrsUKyO+vvOV0pGI3IjTv/890TRwdET68Uf48Ud49SoHp6WlfOcpRo0pF5HrCU4/hed6CiJyxWtMhtJY5rEhNscQW35yDbt8ybwI2LrQQxKRGzNyDkKAkxPS0RH8618wn+ez7H7inoKTiFzfAlyvpyAiVxIxJCwxNZA8pJaYPC0tySSMs3pIIsLN1YW7MeUhYNo233kaDo3weo0jItcYnEAvbETkahyGAkvAwuDN9beXdK9ARLjJ60/dx5jBPie8P7s9WZb5REonTiJyHcHJKjiJCFev6tnBF9OFqMXQB+UmEbnhBdxAXoZrzFmAGg6U0CdwROTaqnpG97ZFhCuPI48mvyVjMcbmb2Py6xYlJxG50Y9B3XjPPijFmE+YhiPLdcdJRFTVE5FP42VLruel7i1/XydOIsLvN75cROQmgpP2qIjIxy3AzV9SF6LMYi2ugpOI3PJiueGS3Hf9mIjIVYOTXteICB9xvyCdy0ep+34a9GhERG5xUe7wxOmyHxMRuXpVTx9MROS64tP5GCUiIiLCZzMUS0RERERERBScREREREREFJxEREREREQUnERERERERBScREREREREFJxEREREREQUnERERERERBScREREREREFJxEREREREREwUlEREREROS3+381+YgiJ7J7XQAAAABJRU5ErkJggg=="}, BATEG: {"w": 606, "h": 201, "data": "data:image/png;base64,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"}};
  /** impostazioni condivise dei cartigli: cliente e dati di progetto */
  const SHEET = {client: 'METALSAN', custom: null, info: {}};
  function setSheet(o) { if (!o) return; if (o.client !== undefined) SHEET.client = o.client; if (o.custom !== undefined) SHEET.custom = o.custom; if (o.info) SHEET.info = {...o.info}; }
  /** loghi nell'angolo in basso a destra del cartiglio: WSC e, a sinistra, il logo del cliente */
  const LOGO_K = 1.2; // loghi ingranditi del 20 %
  function logoLeft() { // bordo sinistro dei loghi, per non scriverci sopra
    const x = 406 - 26 * LOGO_K, lg = SHEET.client === 'ALTRO' ? SHEET.custom : CLIENT_LOGOS[SHEET.client];
    if (SHEET.client === 'NESSUNO' || !SHEET.client) return x - 2;
    if (lg && lg.data && lg.w && lg.h) return x - 3 - lg.w * Math.min(38 * LOGO_K / lg.w, 11.5 * LOGO_K / lg.h) - 2;
    return x - 3 - 38 - 2;
  }
  function logos(P, ty) {
    const w = 26 * LOGO_K, h = w * LOGO.h / LOGO.w, x = 406 - w;
    P.push({t: 'image', p: [x, ty + 2], w, h, data: LOGO.data});
    const lg = SHEET.client === 'ALTRO' ? SHEET.custom : CLIENT_LOGOS[SHEET.client];
    if (SHEET.client === 'NESSUNO' || !SHEET.client) return;
    if (lg && lg.data && lg.w && lg.h) { const hb = 11.5 * LOGO_K, k = Math.min(38 * LOGO_K / lg.w, hb / lg.h), w2 = lg.w * k, h2 = lg.h * k; P.push({t: 'image', p: [x - 3 - w2, ty + 1.5 + (hb - h2) / 2], w: w2, h: h2, data: lg.data}); }
    else { const nm = SHEET.client === 'ALTRO' ? ((SHEET.custom && SHEET.custom.name) || '') : SHEET.client; if (nm) P.push({t: 'text', p: [x - 3 - 19 * LOGO_K, ty + 6], txt: nm, s: 4.2 * LOGO_K, layer: 'TESTI', align: 'center', bold: true}); }
  }
  /**
   * colonna destra del cartiglio con i dati di progetto: opera, committente, commessa, elaborato, revisione, firme, data.
   * x0: inizio della colonna; extra: righe proprie della tavola (gruppo, macroconcio, scala); footer: riga piccola in basso.
   */
  // ------------------------------------------------------------------ CARTIGLIO WSC (dal file CartiglioA3.dxf: 410 × 30 mm sul bordo inferiore del foglio)
  const CLIENT_NAMES = {METALSAN: 'METALSAN', SCL: 'SCL Costruzioni', BATEG: 'BATEG'};
  // tavole in francese quando il cliente è BATEG: i testi si traducono all'uscita (PDF e DXF)
  const FR = [
    ['TITOLO ELABORATO', 'TITRE DU DOCUMENT'], ['MOTIVO EMISSIONE', "OBJET DE L'ÉMISSION"], ['COMMITTENTE', "MAÎTRE D'OUVRAGE"], ['COMMESSA', 'AFFAIRE'], ['CLIENTE', 'CLIENT'],
    ['VERIFICATO', 'VÉRIFIÉ'], ['APPROVATO', 'APPROUVÉ'], ['ESEGUITO', 'ÉTABLI'], ['ELABORATO', 'DOCUMENT'], ['FASE', 'PHASE'], ['REV.', 'IND.'], ['DATA', 'DATE'],
    ['Schema di sollevamento', 'Schéma de levage'], ['Posizionamento golfari', 'Positionnement des oreilles de levage'], ['Golfare di sollevamento', 'Oreille de levage'],
    ['Appoggi provvisori a terra', 'Appuis provisoires au sol'], ['PIANTA DISPOSIZIONE BLOCCHI', 'VUE EN PLAN DISPOSITION DES CALES'], ['Pianta - posizione dei golfari', 'Vue en plan - position des oreilles'],
    ['SEZIONE TRASVERSALE', 'COUPE TRANSVERSALE'], ['VISTA 3D (non in scala)', 'VUE 3D (sans échelle)'], ['VISTA LATERALE', 'VUE LATÉRALE'], ['DETTAGLIO CIANFRINO', 'DÉTAIL DU CHANFREIN'],
    ['Dettaglio in pianta', 'Détail en plan'], ['PROSPETTO', 'ÉLÉVATION'], ['PIANTA', 'VUE EN PLAN'], ['SEZIONE', 'COUPE'], ['SCALA', 'ÉCHELLE'],
    ['PUNTI DI PRESA E FUNI', 'POINTS DE LEVAGE ET ÉLINGUES'], ['GOLFARI E FUNI', 'OREILLES ET ÉLINGUES'], ['Punti di presa a', 'Points de levage à'], ['Golfari a', 'Oreilles à'], ['Punti di presa', 'Points de levage'], ['punti di presa', 'points de levage'],
    ['Sollevamento con 2 gru (tandem)', 'Levage à 2 grues (tandem)'], ['Sollevamento con gru singola', 'Levage avec une grue'], ['gancio a quota', 'crochet à la cote'],
    ['Gancio sopra il baricentro, quota', 'Crochet au-dessus du CdG, cote'], ['Gancio gru', 'Crochet grue'], ['Gancio', 'Crochet'], ['gancio', 'crochet'],
    ['asse baricentro', 'axe du CdG'], ['COG nel modello', 'CdG dans le modèle'], ['COG nel gruppo', 'CdG dans le groupe'], ['COG a quota', 'CdG à la cote'], ['COG', 'CdG'],
    ['Quote in mm. COG sui volumi reali dei pezzi.', 'Cotes en mm. CdG calculé sur les volumes réels des pièces.'], ['Quote in mm', 'Cotes en mm'],
    ['Carico t', 'Charge t'], ['Tiro max', 'Effort max'], ['Tiro t', 'Effort t'], ['Fune m', 'Élingue m'], ['Angolo', 'Angle'], ['Grillo', 'Manille'], ['grillo', 'manille'],
    ['nelle verifiche', 'dans les vérifications'], ['piano di appoggio', "plan d'appui"], ['lato concio precedente', 'côté tronçon précédent'], ['AVANZAMENTO', 'AVANCEMENT'],
    ['Peso totale', 'Poids total'], ['di cui bulloneria', 'dont boulonnerie'], ['non conteggiata', 'non comptée'], ['Origine gruppo', 'Origine du groupe'],
    ['Materiale: acciaio', 'Matériau : acier'], ['lamiera sp.', 'tôle ép.'], ['per perno', 'pour axe'], ['Foro', 'Trou'], ['piena penetrazione', 'pleine pénétration'],
    ['Doppio cianfrino a V (K)', 'Double chanfrein en V (K)'], ['spalla', 'talon'], ['spazio fune', 'espace élingue'], ['saldata a cordoni d\'angolo', "soudée par cordons d'angle"],
    ['Saldatura', 'Soudure'], ['Verifica', 'Vérification'], ['Blocchi d\'appoggio', "Cales d'appui"], ['dalla fine del sotto-concio', "de l'extrémité du sous-tronçon"], ['regola generale', 'règle générale'],
    ['Quota rel.', 'Cote rel.'], ['Reaz.', 'Réact.'], ['asse piatt. inf.', 'axe sem. inf.'], ['Appoggi', 'Appuis'], ['APPOGGI', 'APPUIS'], ['Blocchi', 'Cales'], ['blocchi', 'cales'],
    ['macroconcio', 'macro-tronçon'], ['Concio', 'Tronçon'], ['concio', 'tronçon'], ['Trave', 'Poutre'], ['trave', 'poutre'], ['piattabanda', 'semelle'],
    ['Golfari', 'Oreilles'], ['golfari', 'oreilles'], ['Golfare', 'Oreille'], ['golfare', 'oreille'], ['MARCA', 'REPÈRE'], ['marca', 'repère'], ['Dettaglio', 'Détail'],
    ['Sollevamento', 'Levage'], ['Gru', 'Grue'], ['gru', 'grue'], ['Peso', 'Poids'], ['peso', 'poids'], ['scala', 'échelle'], ['gruppo', 'groupe'], ['carico', 'charge'],
    ['a quota', 'à la cote'], ['quota', 'cote'], ['Data', 'Date'], ['Rev.', 'Ind.'], ['Elab.', 'Doc.'], ['Commessa', 'Affaire'], ['Committente', "Maître d'ouvrage"],
    ['Redatto', 'Établi'], ['Contr.', 'Vérif.'], ['Appr.', 'Appr.'], ['NOTE', 'NOTES'], ['fila', 'file'], ['sinistra', 'gauche'], ['destra', 'droite'],
    ['gennaio', 'janvier'], ['febbraio', 'février'], ['marzo', 'mars'], ['aprile', 'avril'], ['maggio', 'mai'], ['giugno', 'juin'], ['luglio', 'juillet'], ['agosto', 'août'],
    ['settembre', 'septembre'], ['ottobre', 'octobre'], ['novembre', 'novembre'], ['dicembre', 'décembre']];
  const FR_RX = (() => { const L = []; FR.forEach(([a, b]) => { L.push([a, b]); const A = a.toUpperCase(), B = b.toUpperCase(); if (A !== a) L.push([A, B]); });
    L.sort((x, y) => y[0].length - x[0].length);
    const esc = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), W = 'A-Za-zÀ-ÿ';
    return L.map(([a, b]) => [new RegExp(`(^|[^${W}])${esc(a)}(?![${W}])`, 'g'), b]); })();
  function trFR(t) { let s = String(t); FR_RX.forEach(([rx, b]) => { s = s.replace(rx, (m, pre) => pre + b); }); return s; }
  const isFR = () => SHEET.client === 'BATEG' || (SHEET.info && SHEET.info.lang === 'fr');
  function langPrims(prims) { if (!isFR()) return prims; return Object.assign(prims.map(p => p && typeof p.txt === 'string' && /[A-Za-z]/.test(p.txt) ? {...p, txt: trFR(p.txt)} : p), {styled: prims.styled, sheetScale: prims.sheetScale, blockTag: prims.blockTag}); }
  const MESI = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
  /** cartiglio di tutte le tavole; title = titolo dell'elaborato; notes = righe brevi sopra il cartiglio, a sinistra */
  function cartWSC(P, title, notes) {
    const I = SHEET.info || {}, X0 = 5, Y0 = 5, today = new Date().toLocaleDateString('it-IT');
    // nome della tavola per i blocchi del DXF: elemento (concio, marca) e, per le tavole diverse dal posizionamento, il tipo
    if (!P.blockTag) { const t = String(title || ''), m = /^(.*?) - (.*)$/.exec(t), kind = m ? m[1] : '', name = m ? m[2] : t;
      P.blockTag = /^Posizionamento golfari/i.test(kind) ? name : /sollevamento/i.test(kind) ? (/^Golfare/i.test(kind) ? 'Golfare ' : 'Sollevamento ') + name : /^Appoggi/i.test(kind) ? 'Appoggi ' + name : name; }
    // bordo del foglio A3 (fuori dalla cornice)
    P.push({t: 'line', a: [0, 0], b: [420, 0], layer: 'CORNICE', w: 0.1}, {t: 'line', a: [420, 0], b: [420, 297], layer: 'CORNICE', w: 0.1}, {t: 'line', a: [420, 297], b: [0, 297], layer: 'CORNICE', w: 0.1}, {t: 'line', a: [0, 297], b: [0, 0], layer: 'CORNICE', w: 0.1});
    const tx = (x, y, txt, cap, opt = {}) => { if (!txt) return; const s = cap / 0.73, wmax = opt.w; let t = String(txt);
      if (wmax) { const per = cap * 0.62, n = Math.floor(wmax / per); if (t.length > n) { if (opt.shrink && cap * n / t.length >= cap * 0.75) return tx(x, y, t, cap * n / t.length, {...opt, shrink: false}); t = t.slice(0, Math.max(1, n - 1)) + '…'; } }
      P.push({t: 'text', p: [X0 + x, Y0 + y], txt: t, s, layer: opt.red ? 'CARTROSSO' : 'TESTI', align: opt.align || 'left', bold: !!opt.b, role: opt.b ? 'cartB' : 'cart'}); };
    const ln = (a, b) => P.push({t: 'line', a: [X0 + a[0], Y0 + a[1]], b: [X0 + b[0], Y0 + b[1]], layer: 'CORNICE', w: 0.25});
    P.push({t: 'fillrect', x: X0, y: Y0, w: 177, h: 30, fill: [237, 237, 237], layer: 'CARTGRIGIO'});
    [[[0, 30], [410, 30]], [[177, 30], [177, 0]], [[289, 30], [289, 0]], [[289, 25], [410, 25]], [[289, 20], [410, 20]], [[177, 15], [410, 15]], [[289, 10], [410, 10]],
      [[349.5, 30], [349.5, 10]], [[374.26, 10], [374.26, 0]], [[235, 15], [235, 0]]].forEach(([a, b]) => ln(a, b));
    // loghi allineati a sinistra nel riquadro grigio: cliente, poi WSC (ridotto del 20 %)
    let lx = 6; const lg = SHEET.client === 'ALTRO' ? SHEET.custom : CLIENT_LOGOS[SHEET.client];
    // da sinistra: prima WSC, poi il logo del committente/cliente
    { const w = 40, h = w * LOGO.h / LOGO.w; P.push({t: 'image', p: [X0 + lx, Y0 + 15 - h / 2], w, h, data: LOGO.data}); lx += w + 8; }
    if (SHEET.client !== 'NESSUNO' && lg && lg.data && lg.w && lg.h) { const k = Math.min(48 / lg.w, 18 / lg.h), w = lg.w * k, h = lg.h * k; P.push({t: 'image', p: [X0 + lx, Y0 + 15 - h / 2], w, h, data: lg.data}); }
    const client = SHEET.client === 'ALTRO' ? (SHEET.custom && SHEET.custom.name) || '' : CLIENT_NAMES[SHEET.client] || '';
    const wrap2 = (t, n) => { t = String(t || ''); if (t.length <= n) return [t]; const i = t.lastIndexOf(' ', n); return i > 0 ? [t.slice(0, i), t.slice(i + 1)] : [t.slice(0, n), t.slice(n)]; };
    tx(179, 26.5, 'COMMESSA', 2.5, {b: true});
    const com = [I.commessa || I.opera || '', I.opera && I.opera !== I.commessa ? I.opera : I.localita || ''];
    tx(179.1, 22.8, com[0], 2.5, {w: 108}); tx(179.1, 19.3, com[1], 2.5, {w: 108});
    tx(179, 11.5, 'COMMITTENTE', 2.5, {b: true}); wrap2(I.committente, 30).forEach((t, i) => tx(179.1, 7.8 - i * 3.5, t, 2.5, {w: 55}));
    tx(237, 11.5, 'CLIENTE', 2.5, {b: true}); tx(237.1, 7.8, client, 2.5, {w: 50});
    const R2 = (y, a, va, b, vb) => { tx(291, y, a, 2.5, {b: true}); tx(322.8, y, va, 2.5, {w: 26}); if (b) { tx(351.5, y, b, 2.5, {b: true}); tx(375.8, y, vb, 2.5, {w: 33}); } };
    R2(26.5, 'REV.', I.rev, 'ESEGUITO', I.redatto); R2(21.5, 'DATA', I.data || today, 'VERIFICATO', I.controllato); R2(16.5, 'MOTIVO EMISSIONE', I.motivo, 'APPROVATO', I.approvato);
    tx(291, 11.5, 'FASE', 2.5, {b: true}); tx(322.8, 11.5, I.fase, 2.5, {w: 26}); tx(351.5, 11.5, 'ELABORATO', 2.5, {b: true}); tx(375.8, 11.2, I.elaborato, 2.5, {w: 30, red: true, shrink: true});
    tx(291, 6.5, 'TITOLO ELABORATO', 2.5, {b: true}); tx(331.6, 1.8, String(title || '').toUpperCase(), 3, {w: 82, red: true, shrink: true, align: 'center'});
    tx(376.3, 6.5, 'DATA', 2.5, {b: true});
    { const m = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})$/.exec(String(I.data || today).trim()); tx(392.1, 1.8, m ? `${MESI[+m[2] - 1] || ''} ${m[3].length === 2 ? '20' + m[3] : m[3]}` : (I.data || today), 2.5, {align: 'center', w: 32}); }
    (notes || []).filter(Boolean).slice(0, 2).forEach((t, i) => P.push({t: 'text', p: [14, 43.5 - i * 4], txt: t, s: 2 / 0.73, layer: 'TESTI', align: 'left'}));
  }
  function cartRight(P, x0, ty, th, project, extra, footer) {
    const I = SHEET.info || {}, today = new Date().toLocaleDateString('it-IT'), j = (...a) => a.filter(Boolean).join(' · ');
    const xl = logoLeft(), cw = (t, sz) => t.length * sz * 1.3 * 0.46; // larghezza indicativa del testo (mm)
    const fit = (t, sz, Wd) => { const n = Math.floor(Wd / (sz * 1.3 * 0.46)); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
    // stesse righe in tutte le tavole: opera, committente, commessa, elaborato e revisione, righe della tavola, data
    const rows = [
      {txt: I.opera || project || '', s: 2.6, b: true, k: 1},
      {txt: j(I.committente ? 'Committente: ' + I.committente : '', I.localita), s: 2.2, k: 1},
      {txt: I.commessa ? 'Commessa ' + I.commessa : '', s: 2.2, k: 1},
      {txt: j(I.elaborato ? 'Elab. ' + I.elaborato : '', I.rev ? 'Rev. ' + I.rev : ''), s: 2.2, k: 1},
      ...(extra || []).filter(Boolean).map(t => ({txt: t, s: 2.2, k: 2})),
      {txt: 'Data ' + (I.data || today), s: 2.1, k: 1}].filter(r => r.txt);
    const sign = j(I.redatto ? 'Redatto ' + I.redatto : '', I.controllato ? 'Contr. ' + I.controllato : '', I.approvato ? 'Appr. ' + I.approvato : '');
    // firme in basso, su due righe se non stanno a sinistra dei loghi
    const sLines = !sign ? [] : cw(sign, 2.0) <= xl - x0 ? [sign] : [I.redatto ? 'Redatto ' + I.redatto : '', j(I.controllato ? 'Contr. ' + I.controllato : '', I.approvato ? 'Appr. ' + I.approvato : '')].filter(Boolean);
    const yLow = ty + 3 + sLines.length * 3.4 + 2.2, step = 4.2;
    const nMax = Math.max(2, Math.floor((ty + th - 5 - yLow) / step) + 1);
    let use = rows; if (use.length > nMax) use = use.filter(r => r.k < 2);
    use = use.slice(0, nMax);
    use.forEach((r, i) => { const y = ty + th - 5 - i * step, Wd = (y < ty + 1.5 + 11.5 * LOGO_K + 2.5 ? xl : 406) - x0;
      P.push({t: 'text', p: [x0, y], txt: fit(r.txt, r.s, Wd), s: r.s * 1.3, layer: 'TESTI', align: 'left', bold: !!r.b}); });
    if (sLines.length) sLines.forEach((t, i) => P.push({t: 'text', p: [x0, ty + 3 + (sLines.length - 1 - i) * 3.4], txt: fit(t, 2.0, xl - x0), s: 2.0 * 1.3, layer: 'TESTI', align: 'left'}));
    else if (footer) P.push({t: 'text', p: [x0, ty + 3], txt: footer, s: 1.8 * 1.3, layer: 'TESTI', align: 'left'});
  }


  /** quota relativa in m con segno: ±0,00 / +1,23 / −0,45 */
  const lvl = v => Math.abs(v) < 0.005 ? '±0,00' : (v > 0 ? '+' : '−') + nf(Math.abs(v), 2);
  /** ±0,00 delle tavole di sollevamento: intradosso della piattabanda inferiore in corrispondenza del baricentro (coord. locali, z dal COG) */
  function zeroLevel(local) {
    let z0 = Infinity, zAll = Infinity;
    for (const m of local) for (let i = 0; i < m.pos.length; i += 3) { const z = m.pos[i + 2]; if (z < zAll) zAll = z; if (Math.abs(m.pos[i]) < 1.0 && z < z0) z0 = z; }
    return isFinite(z0) ? z0 : zAll;
  }

  /**
   * d = {meshes:[{pos,idx,bolt}] (coord. viewer, metri, relative a ref), ref:[x,y,z], cog:[x,y,z] assoluto,
   *      origin:{x,y,z}, rot (gradi), name, weight, boltWeight, nPieces, marks:[...], group, project, model, drawBolts}
   */
  function buildSheet(d) {
    const rot = (d.rot || 0) * Math.PI / 180, cr = Math.cos(rot), sr = Math.sin(rot);
    const o = [d.origin.x - d.ref[0], d.origin.y - d.ref[1], d.origin.z - d.ref[2]];
    const toL = (x, y, z) => { const dx = x - o[0], dy = y - o[1]; return [dx * cr + dy * sr, -dx * sr + dy * cr, z - o[2]]; };
    const draw = d.meshes.filter(m => d.drawBolts || !m.bolt);
    const local = draw.map(m => { const q = new Float64Array(m.pos.length); for (let i = 0; i < q.length; i += 3) { const s = toL(m.pos[i], m.pos[i + 1], m.pos[i + 2]); q[i] = s[0]; q[i + 1] = s[1]; q[i + 2] = s[2]; } return {pos: q, idx: m.idx}; });
    const edges = local.map(m => featureEdges(m, 25));
    const cogL = toL(d.cog[0] - d.ref[0], d.cog[1] - d.ref[1], d.cog[2] - d.ref[2]);
    const VIEWS = {
      front: {f: [0, 1, 0], up: [0, 0, 1], title: 'PROSPETTO', ax: ['X', 'Z']},
      plan: {f: [0, 0, -1], up: [0, 1, 0], title: 'PIANTA', ax: ['X', 'Y']},
      side: {f: [1, 0, 0], up: [0, 0, 1], title: 'SEZIONE (vista dall\'inizio dell\'asse X)', ax: ['Y', 'Z']},
      iso: {f: [1, 0.85, -0.75], up: [0, 0, 1], title: 'VISTA 3D (non in scala)'}
    };
    const res = 1400, H = {};
    for (const k in VIEWS) H[k] = hiddenLine(local, edges, VIEWS[k], k === 'iso' ? 1600 : res);

    // riquadri (mm, origine in basso a sinistra del foglio A3 orizzontale 420x297)
    const R = {front: [12, 128, 246, 112], plan: [12, 50, 246, 76], side: [260, 128, 148, 112], iso: [260, 50, 148, 76]};
    // la pianta prende metà della colonna: ridistribuisco in base alle proporzioni reali
    const wd = H.front.umax - H.front.umin || 1, hFront = H.front.vmax - H.front.vmin || 1, hPlan = H.plan.vmax - H.plan.vmin || 1;
    const top = 287, bot = 50, colH = top - bot, ratio = hFront / (hFront + hPlan);
    const fh = Math.min(colH - 60, Math.max(60, colH * ratio)), ph = colH - fh;
    R.front = [12, top - fh, 246, fh]; R.plan = [12, bot, 246, ph];
    R.side = [262, top - 122, 146, 122]; R.iso = [262, bot, 146, colH - 122];
    const need = k => { const h = H[k], r = R[k]; return Math.max((h.umax - h.umin) / (r[2] - 34), (h.vmax - h.vmin) / (r[3] - 26)) * 1000; };
    const needMax = Math.max(need('front'), need('plan'), need('side'));
    const S = SCALES.find(s => s >= needMax) || Math.ceil(needMax);
    const P = []; // primitive
    const L = (a, b, layer, w) => P.push({t: 'line', a, b, layer: layer || 'CONTORNI', w: w || 0.25});
    const T = (p, txt, size, layer, align) => P.push({t: 'text', p, txt: String(txt), s: (size || 2.5) * 1.25, layer: layer || 'TESTI', align: align || 'left'});
    const C = (c, r, layer) => P.push({t: 'circle', c, r, layer: layer || 'BARICENTRO'});
    const SEC = (c, r, a0, a1, layer) => P.push({t: 'sector', c, r, a0, a1, layer: layer || 'BARICENTRO'});
    const rect = (x, y, w, h, layer, wt) => { L([x, y], [x + w, y], layer, wt); L([x + w, y], [x + w, y + h], layer, wt); L([x + w, y + h], [x, y + h], layer, wt); L([x, y + h], [x, y], layer, wt); };
    const cogSym = (c, r) => { C(c, r); SEC(c, r, 0, 90); SEC(c, r, 180, 270); L([c[0] - r * 1.6, c[1]], [c[0] + r * 1.6, c[1]], 'BARICENTRO', 0.18); L([c[0], c[1] - r * 1.6], [c[0], c[1] + r * 1.6], 'BARICENTRO', 0.18); };

    // cornice
    rect(5, 5, 410, 287, 'CORNICE', 0.5);

    function placeView(k, scaleDen) {
      const h = H[k], r = R[k];
      const k2 = scaleDen ? 1000 / scaleDen : Math.min((r[2] - 16) / (h.umax - h.umin || 1), (r[3] - 16) / (h.vmax - h.vmin || 1));
      const cu = (h.umin + h.umax) / 2, cv = (h.vmin + h.vmax) / 2;
      const ox = r[0] + r[2] / 2 + (scaleDen ? -6 : 0), oy = r[1] + r[3] / 2 + (scaleDen ? 6 : -2);
      const map = (u, v) => [ox + (u - cu) * k2, oy + (v - cv) * k2];
      h.segs.forEach(s => L(map(s[0], s[1]), map(s[2], s[3]), k === 'iso' ? 'VISTA_3D' : 'CONTORNI', 0.3));
      T([r[0] + 2, r[1] + r[3] - 4], VIEWS[k].title + (scaleDen ? '   1:' + S : ''), 2.8, 'TESTI');
      const c3 = h.prj(cogL[0], cogL[1], cogL[2]), cp = map(c3[0], c3[1]);
      cogSym(cp, 2.2);
      if (!scaleDen) { T([cp[0] + 3.5, cp[1] + 2.5], 'COG', 2.5, 'BARICENTRO'); return; }
      // quote: orizzontale sotto, verticale a destra
      const p0 = map(h.umin, h.vmin), p1 = map(h.umax, h.vmax);
      const yq = p0[1] - 7, xq = p1[0] + 7;
      const hdim = (xa, xb, y, txt) => dimOf(P, {a: [xa, y], b: [xb, y], d: [xb, y], ang: 0, txt}, () => { L([xa, y], [xb, y], 'QUOTE', 0.18); L([xa, y - 1.5], [xa, y + 1.5], 'QUOTE', 0.18); L([xb, y - 1.5], [xb, y + 1.5], 'QUOTE', 0.18); T([(xa + xb) / 2, y + 1], txt, 2.2, 'QUOTE', 'center'); });
      const vdim = (ya, yb, x, txt) => dimOf(P, {a: [x, ya], b: [x, yb], d: [x, yb], ang: 90, txt}, () => { L([x, ya], [x, yb], 'QUOTE', 0.18); L([x - 1.5, ya], [x + 1.5, ya], 'QUOTE', 0.18); L([x - 1.5, yb], [x + 1.5, yb], 'QUOTE', 0.18); T([x + 1.5, (ya + yb) / 2], txt, 2.2, 'QUOTE', 'left'); });
      const mm = v => nf(v * 1000, 0);
      // richiami
      L([p0[0], p0[1] - 1], [p0[0], yq - 2], 'QUOTE', 0.13); L([p1[0], p0[1] - 1], [p1[0], yq - 2], 'QUOTE', 0.13); L([cp[0], cp[1] - 2.5], [cp[0], yq - 2], 'QUOTE', 0.13);
      L([p1[0] + 1, p0[1]], [xq + 2, p0[1]], 'QUOTE', 0.13); L([p1[0] + 1, p1[1]], [xq + 2, p1[1]], 'QUOTE', 0.13); L([cp[0] + 2.5, cp[1]], [xq + 2, cp[1]], 'QUOTE', 0.13);
      hdim(p0[0], cp[0], yq, mm(c3[0] - h.umin)); hdim(cp[0], p1[0], yq, mm(h.umax - c3[0])); hdim(p0[0], p1[0], yq - 6, mm(h.umax - h.umin));
      vdim(p0[1], cp[1], xq, mm(c3[1] - h.vmin)); vdim(cp[1], p1[1], xq, mm(h.vmax - c3[1])); vdim(p0[1], p1[1], xq + 12, mm(h.vmax - h.vmin));
      const ax = VIEWS[k].ax, cl = {X: cogL[0], Y: cogL[1], Z: cogL[2]};
      T([cp[0] - 3, cp[1] + 4], `COG  ${ax[0]} ${nf(cl[ax[0]], 3)}  ${ax[1]} ${nf(cl[ax[1]], 3)}`, 2.4, 'BARICENTRO', 'right');
      // origine del gruppo, se cade nel riquadro
      const o3 = h.prj(0, 0, 0), op = map(o3[0], o3[1]);
      if (op[0] > r[0] + 2 && op[0] < r[0] + r[2] - 2 && op[1] > r[1] + 2 && op[1] < r[1] + r[3] - 6) {
        L([op[0] - 3, op[1] - 3], [op[0] + 3, op[1] + 3], 'ORIGINE', 0.25); L([op[0] - 3, op[1] + 3], [op[0] + 3, op[1] - 3], 'ORIGINE', 0.25); T([op[0] + 3, op[1] - 4], '0,0,0', 2.2, 'ORIGINE');
      }
      // freccia degli assi
      const ax0 = [r[0] + 6, r[1] + 6]; L(ax0, [ax0[0] + 8, ax0[1]], 'TESTI', 0.18); L(ax0, [ax0[0], ax0[1] + 8], 'TESTI', 0.18);
      const sgn = (k === 'side') ? '-' : ''; T([ax0[0] + 9, ax0[1] - 1], sgn + ax[0], 2.2); T([ax0[0] - 1, ax0[1] + 9.5], ax[1], 2.2);
    }
    placeView('front', S); placeView('plan', S); placeView('side', S); placeView('iso', 0);
    for (const k of ['front', 'plan', 'side', 'iso']) rect(...R[k], 'CORNICE', 0.18);

    // dati del baricentro sopra il cartiglio, poi il cartiglio
    { const cg = cogL, ca = d.cog, rowsN = [
      [['Baricentro', d.name], ['Peso totale', `${nf(d.weight, 1)} kg (${nf(d.weight / 1000, 3)} t)`], ['di cui bulloneria', d.boltWeight > 0 ? `${nf(d.boltWeight, 1)} kg (da volume)` : 'non conteggiata']],
      [['Pezzi', String(d.nPieces)], ['COG nel gruppo', `X ${nf(cg[0], 3)}  Y ${nf(cg[1], 3)}  Z ${nf(cg[2], 3)} m`], ['COG nel modello', `X ${nf(ca[0], 3)}  Y ${nf(ca[1], 3)}  Z ${nf(ca[2], 3)} m`]],
      [['Origine gruppo', `X ${nf(d.origin.x, 3)}  Y ${nf(d.origin.y, 3)}  Z ${nf(d.origin.z, 3)}  rot. ${nf(d.rot || 0, 2)}°`], ['Gruppo', `${d.group || ''} · scala 1:${S}`], ['Elementi', (d.marks || []).join(', ')]]];
      rowsN.forEach((col, ci) => col.forEach((r, ri) => { const x = 14 + ci * 132, y = 45.5 - ri * 3.0; T([x, y], r[0], 1.5, 'TESTI'); T([x + 25, y], String(r[1]).length > 62 ? String(r[1]).slice(0, 61) + '…' : r[1], 1.5, 'TESTI'); })); }
    T([14, 36.6], 'Quote in mm. COG sui volumi reali dei pezzi.', 1.5, 'TESTI');
    cartWSC(P, `Baricentro ${d.name}`);
    return {prims: P, scale: S, cogLocal: cogL};
  }
  function wrap(s, n) { const out = []; let cur = ''; s.split(', ').forEach(w => { if ((cur + ', ' + w).length > n && cur) { out.push(cur + ','); cur = w; } else cur = cur ? cur + ', ' + w : w; }); if (cur) out.push(cur); return out; }

  // ------------------------------------------------------------------ VISTE (blocchi nel DXF)
  function tagViews(P, views) {
    const vs = views.filter(v => v.S); const pts = p => [p.a, p.b, p.c, p.p, p.d, ...(p.pts || []), ...((p.paths || []).flat())].filter(Boolean);
    const inBox = (q, b) => q[0] >= b[0] - 0.01 && q[0] <= b[0] + b[2] + 0.01 && q[1] >= b[1] - 0.01 && q[1] <= b[1] + b[3] + 0.01;
    const viewOf = p => { const q = pts(p); if (!q.length) return null; return vs.find(v => q.every(x => inBox(x, v.box))) || null; };
    const byDim = new Map(); P.forEach(p => { if (p.t === 'dim') { const v = viewOf(p); if (v) byDim.set(p.id, v); } });
    P.forEach(p => { if (p.layer === 'CORNICE' || p.t === 'image' || p.t === 'fillrect') return; if (p.t === 'text' && (p.role || (!p.rot && TITLE_RE.test(p.txt)))) return;
      const v = p.dim != null ? byDim.get(p.dim) : p.t === 'dim' ? byDim.get(p.id) : viewOf(p); if (v) p.view = {name: v.name, S: v.S, o: [v.box[0], v.box[1]]}; });
  }

  // ------------------------------------------------------------------ QUOTE DXF
  // le primitive disegnate da draw() diventano, nel DXF, una quota vera (DIMENSION) con il suo blocco *D;
  // nel PDF si disegnano come sempre. a, b = origini delle linee di riferimento; d = punto sulla linea di quota.
  let DIMSEQ = 0;
  function dimOf(P, info, draw) { const i0 = P.length; draw(); const id = ++DIMSEQ; for (let i = i0; i < P.length; i++) P[i].dim = id; P.push({t: 'dim', id, ...info}); }
  /**
   * Disegno di una quota nello stile "Wsc-Quote" del riferimento (in mm di carta), uguale nel PDF e nel blocco *D del DXF:
   * linee di riferimento dall'oggetto alla linea di quota, linea di quota senza prolungamenti, terminale "Wsc - Quota"
   * (tratto lungo la quota, tratto lungo il riferimento, tratto a 45°, ±1 mm), testo alto 2 mm, 1 mm sopra la linea, allineato alla quota.
   * Quote angolari (kind 'ang'): arco di raggio r attorno a c fra a0 e a1 (gradi), terminali agli estremi, testo fuori dall'arco.
   */
  const DIM_TXT = 2, DIM_GAP = 1;
  function dimPrims(d) {
    const out = [], L = (a, b) => out.push({t: 'line', a, b, layer: 'QUOTE', w: 0.18}), rd = Math.PI / 180;
    const tick = (c, rot) => out.push({t: 'tick', c, rot, layer: 'QUOTE'});
    const txt = String(d.txt == null ? '' : d.txt);
    if (d.kind === 'ang') {
      const c = d.c, r = d.r, a0 = d.a0, a1 = d.a1, at = a => [c[0] + r * Math.cos(a * rd), c[1] + r * Math.sin(a * rd)];
      (d.lines || []).forEach(a => L(c, [c[0] + (r + 1.5) * Math.cos(a * rd), c[1] + (r + 1.5) * Math.sin(a * rd)]));
      out.push({t: 'arc', c, r, a0, a1, layer: 'QUOTE', w: 0.18}); tick(at(a0), a0 + 90); tick(at(a1), a1 + 90);
      const am = (a0 + a1) / 2; let rot = am - 90; while (rot > 90) rot -= 180; while (rot <= -90) rot += 180;
      if (txt) out.push({t: 'text', p: [c[0] + (r + DIM_GAP + DIM_TXT / 2) * Math.cos(am * rd), c[1] + (r + DIM_GAP + DIM_TXT / 2) * Math.sin(am * rd)], txt, s: DIM_TXT / 0.75, layer: 'QUOTE', role: 'quote', align: 'center', rot, dimTxt: true});
      return out;
    }
    const a = d.a, b = d.b, D = d.d;
    let u = d.al ? [b[0] - a[0], b[1] - a[1]] : [Math.cos((d.ang || 0) * rd), Math.sin((d.ang || 0) * rd)]; const lu = Math.hypot(u[0], u[1]) || 1; u = [u[0] / lu, u[1] / lu];
    const on = q => { const t = (q[0] - D[0]) * u[0] + (q[1] - D[1]) * u[1]; return [D[0] + u[0] * t, D[1] + u[1] * t]; };
    const A = on(a), B = on(b);
    [[a, A], [b, B]].forEach(([q, Q]) => { if (Math.hypot(Q[0] - q[0], Q[1] - q[1]) > 0.05) L(q, Q); });
    L(A, B); const ang = Math.atan2(u[1], u[0]) / rd; tick(A, ang); tick(B, ang);
    let rot = ang; while (rot > 90) rot -= 180; while (rot <= -90) rot += 180;
    const up = [-Math.sin(rot * rd), Math.cos(rot * rd)], m = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2], h = DIM_GAP + DIM_TXT / 2;
    if (txt) out.push({t: 'text', p: [m[0] + up[0] * h, m[1] + up[1] * h], txt, s: DIM_TXT / 0.75, layer: 'QUOTE', role: 'quote', align: 'center', rot, dimTxt: true});
    return out;
  }
  /** terminale "Wsc - Quota" (±1 mm di carta) come segmenti */
  const tickSegs = (c, rot, k = 1) => { const r = rot * Math.PI / 180, cs = Math.cos(r), sn = Math.sin(r), T = (x, y) => [c[0] + k * (x * cs - y * sn), c[1] + k * (x * sn + y * cs)];
    return [[T(-1, 0), T(1, 0)], [T(0, -1), T(0, 1)], [T(-0.7071, -0.7071), T(0.7071, 0.7071)]]; };

  // ------------------------------------------------------------------ STILE DELLE TAVOLE
  // dal disegno di riferimento WSC 0059_V1_PD0006_B: titoli in Arial con "SCALA 1:n" sotto, quote e note in
  // carattere stretto e inclinato (Wsc-Quote: romans 0,8, inclinazione 5°), quote con terminale a "+/",
  // cartiglio in Arial Narrow, etichette blu in riquadro, baricentro in rosso, assi tratto-punto.
  const STY = {
    pdf: {FUNI: [0, 60, 220], FUNI2: [128, 0, 170], GOLFARI: [70, 70, 70], ASSI: [120, 120, 120], CONTORNI: [0, 0, 0], VISTA_3D: [120, 120, 120], QUOTE: [0, 0, 0], BARICENTRO: [220, 30, 30],
      ORIGINE: [0, 130, 60], TESTI: [0, 0, 0], TITOLI: [0, 0, 0], SCALA: [110, 110, 110], CORNICE: [0, 0, 0], SEZIONI: [0, 60, 220], TAGLIO: [0, 0, 0], APPOGGI: [60, 60, 60], CONCI: [130, 130, 130], CARTROSSO: [165, 0, 0], CARTGRIGIO: [237, 237, 237], RETINO: [250, 150, 140], SEZLINE: [0, 0, 0], RETINI8: [128, 128, 128]},
    // layer DXF: nome, colore ACI, tipo di linea del layer, colore della singola entità (facoltativo)
    dxf: {CONTORNI: ['-Wsc AccProsp', 7, 'CONTINUOUS'], VISTA_3D: ['-Wsc Retini 8', 8, 'CONTINUOUS'], QUOTE: ['-Wsc Quote', 5, 'CONTINUOUS'],
      TESTI: ['-Wsc TestoB', 7, 'CONTINUOUS'], TITOLI: ['07_TITOLI', 4, 'CONTINUOUS'], SCALA: ['07_TITOLI', 4, 'CONTINUOUS', 2], ASSI: ['-Wsc Assi', 61, 'TRATTOPUNTO'],
      FUNI: ['-Wsc Funi', 5, 'CONTINUOUS'], FUNI2: ['-Wsc Funi', 5, 'CONTINUOUS', 200], GOLFARI: ['-Wsc AccSez', 3, 'CONTINUOUS'], BARICENTRO: ['-Wsc TestoR', 12, 'CONTINUOUS', 10], ORIGINE: ['-Wsc TestoR', 12, 'CONTINUOUS', 3],
      SEZIONI: ['-Wsc TestoR', 12, 'CONTINUOUS', 160], CORNICE: ['-Wsc Cartiglio', 7, 'CONTINUOUS'], TAGLIO: ['-Wsc AccSez', 3, 'CONTINUOUS'], APPOGGI: ['-Wsc AccSez', 3, 'CONTINUOUS'],
      CONCI: ['-Wsc Retini 8', 8, 'CONTINUOUS'], CARTIGLIO: ['-Wsc TestoB', 7, 'CONTINUOUS'], CARTROSSO: ['-Wsc TestoR', 12, 'CONTINUOUS'], CARTGRIGIO: ['-Wsc TestoR', 12, 'CONTINUOUS', 254],
      RETINO: ['-Wsc Architet', 11, 'CONTINUOUS'], SEZLINE: ['-Wsc Linee sez', 4, 'DIVIDI2'], RETINI8: ['-Wsc Retini 8', 8, 'CONTINUOUS']},
    // tipi di linea: nel DXF quelli del riferimento (polilinea unica, tipo di linea del layer); nel PDF lo stesso disegno, in mm di carta
    lt: {TRATTOPUNTO: [0.5, -0.25, 0, -0.25], NASCOSTA: [0.25, -0.125], DIVIDI2: [0.25, -0.125, 0, -0.125, 0, -0.125]},
    ltPdf: {TRATTOPUNTO: [3, 0.8, 0.25, 0.8], NASCOSTA: [2, 1], DIVIDI2: [2, 0.6, 0.25, 0.6, 0.25, 0.6]},
    // caratteri: nel PDF Helvetica (scala orizzontale e corsivo), nel DXF gli stili di testo del disegno di riferimento
    font: {quote: {pdf: 'italic', hs: 0.82, dxf: 'Wsc-Quote'}, titolo: {pdf: 'normal', hs: 1, dxf: 'ARIAL'}, scala: {pdf: 'normal', hs: 0.9, dxf: 'ROMANS'},
      cart: {pdf: 'normal', hs: 0.84, dxf: 'Wsc-Cart00'}, cartB: {pdf: 'bold', hs: 0.84, dxf: 'Wsc-Cart01'}}
  };
  const TITLE_RE = /^([A-ZÀ-Ü][^]*?)\s{2,}((?:\d+:\d+)|(?:1:\d+))$/;
  /** applica lo stile del disegno di riferimento alle primitive di una tavola (non modifica l'originale) */
  function styleSheet(prims) {
    if (prims.styled) return prims;
    const out = []; out.styled = true;
    prims = prims.map((p, i) => { if (p.t !== 'tbox') return p; const q = prims.slice(i + 1, i + 4).find(x => x.t === 'text' && x.txt === p.txt && Math.abs(x.p[0] - p.p[0]) < 0.01 && Math.abs(x.p[1] - p.p[1]) < 0.01); return q ? {...p, fs: q.s, role: q.role, bold: q.bold, align: q.align || p.align} : p; });
    for (const p0 of prims) {
      const p = {...p0};
      if (p.t === 'text' && p.role) { out.push(p); continue; }
      if (p.t === 'text') {
        const m = !p.rot && TITLE_RE.exec(p.txt);
        if (m && p.p[1] >= 36 && /^(PIANTA|PROSPETTO|SEZIONE|DETTAGLIO|VISTA|SCHEMA|POSIZION)/i.test(m[1])) { // titolo (3,5 mm) + "SCALA 1:n" (3 mm) sotto, come nel riferimento
          const s = 3 / 0.75, y0 = p.p[1] + 0.5; // titolo Arial 3 mm, scala romans 2,5 mm (come nel riferimento)
          out.push({...p, p: [p.p[0], y0], txt: m[1].trim().toUpperCase().replace(/ – /g, ' - '), s, layer: 'TITOLI', bold: false, role: 'titolo'});
          out.push({...p, p: [p.p[0], y0 - 4.3], txt: 'SCALA ' + m[2], s: 2.5 / 0.75, layer: 'SCALA', bold: false, role: 'scala'}); continue;
        }
        if (p.p[1] < 35.5 && !p.rot) p.role = p.bold ? 'cartB' : 'cart'; // cartiglio (tutte le tavole: 5–35 mm)
        else if (/^SCALA \d/.test(p.txt)) { p.layer = 'SCALA'; p.role = 'scala'; }
        else if ((p.bold || p.s >= 2.6) && p.layer === 'TESTI' && /^(PIANTA|PROSPETTO|SEZIONE|DETTAGLIO|VISTA|SCHEMA)/.test(p.txt)) { p.layer = 'TITOLI'; p.role = 'titolo'; p.bold = false; p.s = 3 / 0.75; }
        else p.role = 'quote';
      }
      out.push(p);
    }
    return out;
  }
  // ------------------------------------------------------------------ PDF
  const LW = {FUNI: [214, 0, 147], FUNI2: [128, 0, 170], GOLFARI: [180, 120, 0], ASSI: [120, 120, 120], CONTORNI: [0, 0, 0], VISTA_3D: [40, 40, 40], QUOTE: [0, 90, 160], BARICENTRO: [200, 30, 30], ORIGINE: [0, 130, 60], TESTI: [20, 20, 20], CORNICE: [0, 0, 0], SEZIONI: [0, 140, 60], TAGLIO: [0, 0, 0], APPOGGI: [60, 60, 60], CONCI: [120, 120, 120]};
  function toPdf(doc, prims, addPage) {
    if (addPage) doc.addPage('a3', 'landscape');
    prims = langPrims(styleSheet(prims));
    const Hh = 297, Y = y => Hh - y;
    const setFont = p => { const f = STY.font[p.role || 'quote'] || STY.font.quote; let st = f.pdf; if (p.bold && f.pdf === 'italic') st = 'bolditalic'; else if (p.bold) st = 'bold';
      doc.setFont('helvetica', st); doc.setFontSize(p.s / 0.3528); return f.hs; };
    const ltOf = p => p.ltype || (STY.dxf[p.layer] && STY.dxf[p.layer][2] !== 'CONTINUOUS' ? STY.dxf[p.layer][2] : null);
    const path = (pts, close) => { pts.forEach((q, i) => i ? doc.lineTo(q[0], Y(q[1])) : doc.moveTo(q[0], Y(q[1]))); if (close) doc.close(); };
    const draw = p => {
      const c = STY.pdf[p.layer] || [0, 0, 0];
      if (p.t === 'note') { p.lines.forEach((l, i) => draw({t: 'text', p: [p.p[0], p.p[1] - p.s * 0.36 - i * p.lh], txt: l, s: p.s, layer: p.layer, align: 'left'})); return; }
      if (p.t === 'tick') { doc.setDrawColor(...c); doc.setLineWidth(0.18); tickSegs(p.c, p.rot).forEach(([a, b]) => doc.line(a[0], Y(a[1]), b[0], Y(b[1]))); return; }
      if (p.t === 'pline') { if (p.pts.length < 2) return; const lt = ltOf(p), pat = lt && STY.ltPdf[lt]; doc.setDrawColor(...c); doc.setLineWidth(p.w || 0.25);
        if (pat) doc.setLineDashPattern(pat, 0); path(p.pts, p.closed); doc.stroke(); if (pat) doc.setLineDashPattern([], 0); return; }
      if (p.t === 'hatch') { doc.setFillColor(...(p.fill || c)); p.paths.forEach(q => path(q, true)); if (p.paths.length > 1) doc.fillEvenOdd(); else doc.fill(); return; }
      if (p.t === 'line') { doc.setDrawColor(...c); doc.setLineWidth(p.w); if (p.lt) doc.setLineDashPattern(p.lt, 0); doc.line(p.a[0], Y(p.a[1]), p.b[0], Y(p.b[1])); if (p.lt) doc.setLineDashPattern([], 0); }
      else if (p.t === 'circle') { doc.setDrawColor(...c); doc.setLineWidth(p.w || 0.25); doc.circle(p.c[0], Y(p.c[1]), p.r, 'S'); }
      else if (p.t === 'sector') {
        doc.setFillColor(...c); const pts = [[p.c[0], Y(p.c[1])]];
        for (let a = p.a0; a <= p.a1 + 0.01; a += 10) pts.push([p.c[0] + p.r * Math.cos(a * Math.PI / 180), Y(p.c[1] + p.r * Math.sin(a * Math.PI / 180))]);
        const lines = []; for (let i = 1; i < pts.length; i++) lines.push([pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]]);
        doc.lines(lines, pts[0][0], pts[0][1], [1, 1], 'F', true);
      } else if (p.t === 'arc') { doc.setDrawColor(...c); doc.setLineWidth(p.w || 0.25); const n = Math.max(8, Math.ceil(Math.abs(p.a1 - p.a0) / 4)); let q = null;
        for (let i = 0; i <= n; i++) { const a = (p.a0 + (p.a1 - p.a0) * i / n) * Math.PI / 180, r = [p.c[0] + p.r * Math.cos(a), Y(p.c[1] + p.r * Math.sin(a))]; if (q) doc.line(q[0], q[1], r[0], r[1]); q = r; }
      } else if (p.t === 'poly') { if (p.pts.length < 3) return; doc.setFillColor(...(p.fill || c)); const q = p.pts.map(a => [a[0], Y(a[1])]), lines = [];
        for (let i = 1; i < q.length; i++) lines.push([q[i][0] - q[i - 1][0], q[i][1] - q[i - 1][1]]);
        doc.lines(lines, q[0][0], q[0][1], [1, 1], 'F', true);
      } else if (p.t === 'image') { try { doc.addImage(p.data, 'PNG', p.p[0], Y(p.p[1] + p.h), p.w, p.h); } catch (e) {}
      } else if (p.t === 'tbox' && p.box) { const [w, h] = p.box, x0 = p.align === 'right' ? p.p[0] - w : p.align === 'center' ? p.p[0] - w / 2 : p.p[0];
        doc.setFillColor(255, 255, 255); doc.setDrawColor(...c); doc.setLineWidth(0.2); doc.rect(x0, Y(p.p[1]) - h / 2, w, h, 'FD');
      } else if (p.t === 'tbox') { // riquadro con sfondo bianco sotto un testo (etichette)
        const fs = p.fs || p.s / 1.3, hs = setFont({...p, s: fs, role: p.role || 'quote', bold: p.bold === undefined ? true : p.bold});
        const w = doc.getTextWidth(p.txt) * Math.max(hs, 0.97), cap = fs * 0.72, pd = Math.max(0.8, cap * 0.45); // largo anche se il visualizzatore non comprime il testo
        const x0 = p.align === 'right' ? p.p[0] - w : p.align === 'center' ? p.p[0] - w / 2 : p.p[0]; doc.setFillColor(255, 255, 255); doc.setDrawColor(...c); doc.setLineWidth(0.2);
        doc.rect(x0 - pd, Y(p.p[1]) - cap / 2 - pd, w + 2 * pd, cap + 2 * pd, 'FD');
      } else if (p.t === 'text') { doc.setTextColor(...c); const hs = setFont(p), w = doc.getTextWidth(p.txt) * hs, o = p.align === 'center' ? -w / 2 : p.align === 'right' ? -w : 0, a = (p.rot || 0) * Math.PI / 180;
        const x = (p.a && !p.rot ? p.a[0] : p.p[0]) + o * Math.cos(a), y = p.p[1] + o * Math.sin(a);
        const cy = p.s * 0.36, bx = x - Math.sin(a) * cy, by = y - Math.cos(a) * cy; // linea di base: maiuscole centrate sul punto
        doc.text(p.txt, bx, Y(by), {angle: p.rot || 0, baseline: 'alphabetic', horizontalScale: hs}); }
      else if (p.t === 'fillrect') { doc.setFillColor(...(p.fill || c)); doc.rect(p.x, Y(p.y + p.h), p.w, p.h, 'F'); }
    };
    for (const p of prims) {
      if (p.dim != null) continue;                       // quote: ridisegnate nello stile WSC dalla loro definizione
      if (p.t === 'dim') { dimPrims(p).forEach(draw); continue; }
      draw(p);
    }
  }


  // ------------------------------------------------------------------ DXF (R12, unità = mm reali per le viste in scala)
  const DXFCOL = {FUNI: 6, FUNI2: 200, GOLFARI: 2, ASSI: 8, CONTORNI: 7, VISTA_3D: 8, QUOTE: 4, BARICENTRO: 1, ORIGINE: 3, TESTI: 7, CORNICE: 7, SEZIONI: 3, TAGLIO: 7, APPOGGI: 8, CONCI: 9};
  function toDxf(prims, S) { return toDxfMulti([{prims, S}]); }
  function toDxfMulti(sheets) {
    const LT = {CONTINUOUS: ['Solid line', []], TRATTOPUNTO: ['Tratto punto __ . __ .', [0.5, -0.25, 0, -0.25]], NASCOSTA: ['Nascosta __ __ __', [0.25, -0.125]], DIVIDI2: ['Dividi (.5x) __..__..', [0.25, -0.125, 0, -0.125, 0, -0.125]]};
    const STYLES = [['STANDARD', 'romans.shx', 0.8, 5], ['Wsc-Quote', 'romans.shx', 0.8, 5], ['ROMANS', 'romans.shx', 0.9, 0], ['ARIAL', 'arial.ttf', 1, 0], ['Wsc-Cart00', 'ARIALN.TTF', 1, 0], ['Wsc-Cart01', 'ARIALNB.TTF', 1, 0]];
    const fontOf = r => (STY.font[r] || STY.font.quote);
    // ---- 1) per ogni tavola: primitive con lo stile, quote e blocchi riconosciuti
    const blockDefs = new Map(); // nome -> {ents: [...primitive in coordinate DXF], attr}
    const dimStyles = new Map(); // nome -> {S: unità DXF per mm di carta, lfac}
    // "Wsc-Quote 20-mm" come nel riferimento: DIMSCALE = unità per mm di carta / 10; DIMLFAC solo se la quota è in una scala diversa
    const dsName = (vs, f) => { const lf = vs / f, n = `Wsc-Quote ${vs}-mm` + (Math.abs(lf - 1) > 1e-6 ? ` (in 1-${Math.round(f)})` : ''); if (!dimStyles.has(n)) dimStyles.set(n, {S: f, lfac: lf}); return n; };
    const entOut = [];           // [{kind: 'prim'|'insert'|'dim', ...}] in coordinate DXF
    let ox = 0, dseq = 0, sheetN = 0, TAG = '';
    // nomi dei blocchi unici anche fra file diversi: al nome si aggiunge la tavola (es. "PB_VISTA_PIANTA_Concio P1-P2")
    const tagged = n => TAG ? `${n}_${TAG}` : n;
    const sigOf = ents => JSON.stringify(ents.map(e0 => { const e = e0.p || e0; return [e.t, e.layer, ...(e.a || []), ...(e.b || []), ...(e.c || []), e.r, e.a0, e.a1, e.txt, ...(e.p || []), ...((e.pts || []).flat())].map(v => typeof v === 'number' ? Math.round(v * 100) / 100 : v); }));
    const defineBlock = (base, ents, attr) => { // nome con numero progressivo per forme diverse, stesso nome per forme uguali
      const key = TAG + '|' + sigOf(ents) + '|' + (attr ? attr.tag : '');
      for (const [n, d] of blockDefs) if (d.key === key) return n;
      if (base === 'PB_CARTIGLIO') { let n = tagged(base), j = 1; while (blockDefs.has(n)) n = tagged(`${base}_${++j}`); blockDefs.set(n, {key, ents, attr}); return n; }
      let i = 1; while (blockDefs.has(tagged(`${base}_${i}`))) i++; const n = tagged(`${base}_${i}`);
      blockDefs.set(n, {key, ents, attr}); return n; };
    // gruppo di primitive (foglio o vista) -> entità DXF. f = unità DXF per mm di carta; M = carta -> coordinate DXF del gruppo
    function group(P, f, M) {
      const out = [], used = new Set();
      const trB = (p, base) => { const T = q => [(q[0] - base[0]) * f, (q[1] - base[1]) * f], c = {...p}; // relativo a un punto base (blocchi)
        if (p.a && p.t === 'line') { c.a = T(p.a); c.b = T(p.b); } if (p.c) { c.c = T(p.c); if (p.r != null) c.r = p.r * f; } if (p.p) c.p = T(p.p); if (p.pts) c.pts = p.pts.map(T); if (p.paths) c.paths = p.paths.map(q => q.map(T)); if (p.s) c.s = p.s * f; if (p.fs) c.fs = p.fs * f; if (p.t === 'note') { c.mw = p.mw * f; c.lh = p.lh * f; } c.f = f;
        if (p.t === 'fillrect') { const q = T([p.x, p.y]); c.x = q[0]; c.y = q[1]; c.w = p.w * f; c.h = p.h * f; } return c; };
      const trM = p => { const c = trB(p, [0, 0]), T = q => M(q); if (p.a && p.t === 'line') { c.a = T(p.a); c.b = T(p.b); } if (p.c) c.c = T(p.c); if (p.p) c.p = T(p.p); if (p.pts) c.pts = p.pts.map(T); if (p.paths) c.paths = p.paths.map(q => q.map(T));
        if (p.t === 'fillrect') { const q = T([p.x, p.y]); c.x = q[0]; c.y = q[1]; } return c; };
      // quote
      const dims = new Map(); P.forEach((p, i) => { if (p.dim != null) { if (!dims.has(p.dim)) dims.set(p.dim, []); dims.get(p.dim).push(p); used.add(i); } });
      P.forEach(p => { if (p.t !== 'dim') return;
        if (p.kind === 'ang') { const bn = `*D${++dseq}`, ds = dsName(f, f); blockDefs.set(bn, {key: bn, ents: dimPrims(p).map(q => ({kind: 'prim', p: trM(q)})), anon: true});
          out.push({kind: 'dim', ang3: true, bn, ds, c: M(p.c), p1: M([p.c[0] + Math.cos(p.a0 * Math.PI / 180), p.c[1] + Math.sin(p.a0 * Math.PI / 180)]), p2: M([p.c[0] + Math.cos(p.a1 * Math.PI / 180), p.c[1] + Math.sin(p.a1 * Math.PI / 180)]),
            d: M([p.c[0] + p.r * Math.cos((p.a0 + p.a1) / 2 * Math.PI / 180), p.c[1] + p.r * Math.sin((p.a0 + p.a1) / 2 * Math.PI / 180)]), over: String(p.txt || '')}); return; }
        const dir = p.al ? [p.b[0] - p.a[0], p.b[1] - p.a[1]] : [Math.cos((p.ang || 0) * Math.PI / 180), Math.sin((p.ang || 0) * Math.PI / 180)], dl = Math.hypot(dir[0], dir[1]) || 1;
        const Lp = Math.abs(((p.b[0] - p.a[0]) * dir[0] + (p.b[1] - p.a[1]) * dir[1]) / dl);
        const txt = String(p.txt == null ? '' : p.txt), mN = /(\d+(?:[.,]\d+)?)/.exec(txt); let over = txt || ' ', vs = f;
        if (mN && Lp > 0.01) { const N = parseFloat(mN[1].replace(',', '.')), r = N / Lp, sc = SCALES.concat([300, 400]).find(x => Math.abs(x - r) <= x * 0.012);
          if (sc && !/[.,]/.test(mN[1])) { vs = sc; over = txt.slice(0, mN.index) + '<>' + txt.slice(mN.index + mN[1].length); if (over === '<>') over = ''; } }
        const ds = dsName(vs, f);
        const bn = `*D${++dseq}`; blockDefs.set(bn, {key: bn, ents: dimPrims(p).map(q => ({kind: 'prim', p: trM(q)})), anon: true});
        const tq = dimPrims(p).find(q => q.t === 'text');
        out.push({kind: 'dim', bn, ds, al: !!p.al, ang: p.ang || 0, a: M(p.a), b: M(p.b), d: M(p.d), tp: tq ? M(tq.p) : null, over}); });
      // cartiglio (fascia in basso)
      { const idx = []; P.forEach((p, i) => { if (used.has(i) || p.t === 'dim' || p.t === 'image') return; const ys = (p.t === 'fillrect' ? [[p.x, p.y + p.h]] : [p.a, p.b, p.c, p.p, ...(p.pts || [])].filter(Boolean)).map(q => q[1]); if (ys.length && Math.max(...ys) <= 35.5) idx.push(i); });
        if (idx.length) { idx.forEach(i => used.add(i)); const n = defineBlock('PB_CARTIGLIO', idx.map(i => ({kind: 'prim', p: trB(P[i], [5, 5])}))); out.push({kind: 'insert', name: n, p: M([5, 5]), sc: 1, rot: 0, layer: 'CORNICE'}); } }
      // etichette: riquadro (polilinea chiusa) e testo (MTEXT centrato), come nel riferimento
      P.forEach((p, i) => { if (used.has(i) || p.t !== 'tbox') return; const j = P.findIndex((q, jj) => jj > i && jj <= i + 3 && q.t === 'text' && q.txt === p.txt && Math.abs(q.p[0] - p.p[0]) < 0.01 && Math.abs(q.p[1] - p.p[1]) < 0.01); if (j < 0) return;
        used.add(i); used.add(j); out.push({kind: 'prim', p: trM(p)}, {kind: 'prim', p: {...trM(P[j]), lab: true}}); });
      // simbolo del baricentro
      P.forEach((p, i) => { if (used.has(i) || p.t !== 'sector') return; const c = p.c, r = p.r, near = q => q && Math.hypot(q[0] - c[0], q[1] - c[1]) < 1e-3;
        const grp = []; P.forEach((q, j) => { if (used.has(j)) return; if ((q.t === 'sector' || q.t === 'circle') && near(q.c) && Math.abs(q.r - r) < 1e-3) grp.push(j);
          else if (q.t === 'line' && q.layer === 'BARICENTRO' && near([(q.a[0] + q.b[0]) / 2, (q.a[1] + q.b[1]) / 2]) && Math.hypot(q.b[0] - q.a[0], q.b[1] - q.a[1]) <= 3.3 * r) grp.push(j); });
        grp.forEach(j => used.add(j)); out.push({kind: 'insert', name: defineBlock('PB_COG', grp.map(j => ({kind: 'prim', p: trB(P[j], c)}))), p: M(c), sc: 1, rot: 0, layer: 'BARICENTRO'}); });
      // spigoli della piattabanda
      P.forEach((p, i) => { if (used.has(i) || p.t !== 'circle' || p.layer !== 'QUOTE' || p.r > 1) return; used.add(i);
        out.push({kind: 'insert', name: defineBlock('PB_SPIGOLO', [{kind: 'prim', p: trB(p, p.c)}]), p: M(p.c), sc: 1, rot: 0, layer: 'QUOTE'}); });
      // golfari
      { const gi = []; P.forEach((p, i) => { if (!used.has(i) && (p.layer === 'GOLFARI' || p.layer === 'RETINO') && p.t !== 'text') gi.push(i); });
        const bb = i => { const p = P[i], q = [p.a, p.b, p.p, ...(p.pts || []), ...((p.paths || []).flat())].filter(Boolean); if (p.c) q.push([p.c[0] - p.r, p.c[1] - p.r], [p.c[0] + p.r, p.c[1] + p.r]); return [Math.min(...q.map(v => v[0])), Math.min(...q.map(v => v[1])), Math.max(...q.map(v => v[0])), Math.max(...q.map(v => v[1]))]; };
        const box = new Map(gi.map(i => [i, bb(i)])), grpOf = new Map(); let ng = 0;
        gi.forEach(i => { if (grpOf.has(i)) return; const st = [i]; grpOf.set(i, ++ng);
          while (st.length) { const a = box.get(st.pop()); gi.forEach(j => { if (grpOf.has(j)) return; const b = box.get(j); if (b[0] <= a[2] + 0.3 && b[2] >= a[0] - 0.3 && b[1] <= a[3] + 0.3 && b[3] >= a[1] - 0.3) { grpOf.set(j, ng); st.push(j); } }); } });
        for (let gN = 1; gN <= ng; gN++) { const mem = gi.filter(i => grpOf.get(i) === gN); if (mem.length < 2) continue; const bx = mem.map(i => box.get(i));
          const c = [(Math.min(...bx.map(b => b[0])) + Math.max(...bx.map(b => b[2]))) / 2, (Math.min(...bx.map(b => b[1])) + Math.max(...bx.map(b => b[3]))) / 2];
          mem.forEach(i => used.add(i)); out.push({kind: 'insert', name: defineBlock('PB_GOLFARE', mem.map(i => ({kind: 'prim', p: trB(P[i], c)}))), p: M(c), sc: 1, rot: 0, layer: 'GOLFARI'}); } }
      // blocchi annidati: primitive con lo stesso p.sub (es. il macroconcio di una vista) in un blocco inserito in (0,0)
      { const subs = new Map(); P.forEach((p, i) => { if (used.has(i) || !p.sub || p.t === 'dim' || p.t === 'image') return; if (!subs.has(p.sub)) subs.set(p.sub, []); subs.get(p.sub).push(i); });
        subs.forEach((idx, sub) => { idx.forEach(i => used.add(i)); let bn = tagged(`PB_${sub}`), j = 1; while (blockDefs.has(bn)) bn = tagged(`PB_${sub}_${++j}`);
          blockDefs.set(bn, {key: bn, ents: idx.map(i => ({kind: 'prim', p: trM(P[i])}))}); out.unshift({kind: 'insert', name: bn, p: [0, 0], sc: 1, rot: 0, layer: 'CONTORNI'}); }); } // sotto: etichette e coprenti sopra
      P.forEach((p, i) => { if (!used.has(i) && p.t !== 'dim' && p.t !== 'image') out.push({kind: 'prim', p: trM(p)}); });
      return out;
    }
    for (const sh of sheets) {
      const P = langPrims(styleSheet(sh.prims)), k = sh.sheetScale || sh.prims.sheetScale || sh.S, ox0 = ox;
      TAG = String(sh.tag || sh.prims.blockTag || '').replace(/[<>\/\\":;?*|=,`]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 120);
      // viste: blocchi in millimetri reali, inseriti nel foglio con il fattore di scala della vista
      const views = new Map(); P.forEach(p => { if (p.view) { if (!views.has(p.view.name)) views.set(p.view.name, {v: p.view, P: []}); views.get(p.view.name).P.push(p); } });
      const rest = P.filter(p => !p.view), dimIdsInView = new Set(); views.forEach(({P: VP}) => VP.forEach(p => { if (p.t === 'dim') dimIdsInView.add(p.id); }));
      for (const [name, {v, P: VP}] of views) {
        const ents = group(VP, v.S, q => [(q[0] - v.o[0]) * v.S, (q[1] - v.o[1]) * v.S]);
        let bn = tagged(`PB_VISTA_${name}`), i = 1; while (blockDefs.has(bn)) bn = tagged(`PB_VISTA_${name}_${++i}`);
        blockDefs.set(bn, {key: bn, ents});
        entOut.push({kind: 'insert', name: bn, p: [v.o[0] * k + ox0, v.o[1] * k], sc: k / v.S, rot: 0, layer: 'CONTORNI'});
      }
      group(rest.filter(p => !(p.dim != null && dimIdsInView.has(p.dim))), k, q => [q[0] * k + ox0, q[1] * k]).forEach(e => entOut.push(e));
      // immagini (loghi) non vanno nel DXF
      ox += (420 + 30) * k;
    }
    // ---- 2) scrittura: DXF AutoCAD 2000 (AC1015) con polilinee leggere, retini, MTEXT e quote associate ai loro stili
    const o = [], g = (c, v) => o.push(String(c), String(v)), f = v => (Math.abs(v) < 5e-7 ? 0 : v).toFixed(4).replace(/\.?0+$/, '') || '0';
    let HS = 0x20; const nh = () => (HS++).toString(16).toUpperCase();
    const TB = {}; ['VPORT', 'LTYPE', 'LAYER', 'STYLE', 'VIEW', 'UCS', 'APPID', 'DIMSTYLE', 'BLOCK_RECORD'].forEach(n => { TB[n] = nh(); });
    const hRoot = nh(), hGroup = nh(), hLayD = nh(), hPSN = nh(), hPH = nh(), hLayM = nh(), hLayP = nh(), hWV = nh();
    const order = [...blockDefs.keys()].sort((x, y) => (x.startsWith('PB_VISTA') ? 1 : 0) - (y.startsWith('PB_VISTA') ? 1 : 0)); // i blocchi annidati vengono prima delle viste
    const BR = new Map(['*Model_Space', '*Paper_Space', 'Wsc - Quota', ...order].map(n => [n, nh()]));
    const LTALL = {ByBlock: ['', []], ByLayer: ['', []], Continuous: ['Solid line', []], ...Object.fromEntries(Object.entries(STY.lt).map(([n, pat]) => [n, [LT[n][0], pat]]))};
    const hLT = Object.fromEntries(Object.keys(LTALL).map(n => [n, nh()]));
    const LAY = new Map([['0', [7, 'Continuous']], ['Defpoints', [7, 'Continuous']]]); Object.values(STY.dxf).forEach(([n, c, lt]) => { if (!LAY.has(n)) LAY.set(n, [c, lt === 'CONTINUOUS' ? 'Continuous' : lt]); });
    const hST = Object.fromEntries(STYLES.map(s => [s[0], nh()]));
    const DS = new Map([['Standard', null], ...dimStyles]);
    const ownerMS = BR.get('*Model_Space');
    const ltOfLayer = lay => (STY.dxf[lay] || STY.dxf.CONTORNI)[2];
    const ent = (type, ow, p, lay) => { const d = STY.dxf[lay || p.layer] || STY.dxf.CONTORNI; g(0, type); g(5, nh()); g(330, ow); g(100, 'AcDbEntity'); g(8, d[0]);
      if (p.ltype && p.ltype !== d[2]) g(6, p.ltype); const col = p.color != null ? p.color : d[3]; if (col != null) g(62, col); };
    const mt = t => ascii(t);
    const lw = (ow, p, pts, closed, lay) => { ent('LWPOLYLINE', ow, p, lay); g(100, 'AcDbPolyline'); g(90, pts.length); g(70, (closed ? 1 : 0) + 128); g(43, 0); pts.forEach(q => { g(10, f(q[0])); g(20, f(q[1])); }); };
    const hatch = (ow, p, paths) => { ent('HATCH', ow, p); g(100, 'AcDbHatch'); g(10, 0); g(20, 0); g(30, 0); g(210, 0); g(220, 0); g(230, 1); g(2, 'SOLID'); g(70, 1); g(71, 0); g(91, paths.length);
      paths.forEach((q, i) => { g(92, i ? 2 : 3); g(72, 0); g(73, 1); g(93, q.length); q.forEach(v => { g(10, f(v[0])); g(20, f(v[1])); }); g(97, 0); }); g(75, 0); g(76, 1); g(98, 0); };
    // coprente (WIPEOUT) rettangolare: nasconde ciò che c'è sotto il riquadro di un'etichetta
    const wipe = (ow, p, q) => { const xs = q.map(v => v[0]), ys = q.map(v => v[1]), x0 = Math.min(...xs), y0 = Math.min(...ys), w = Math.max(...xs) - x0, h = Math.max(...ys) - y0; if (!(w > 0 && h > 0)) return;
      ent('WIPEOUT', ow, p); g(100, 'AcDbWipeout'); g(90, 0); g(10, f(x0)); g(20, f(y0)); g(30, 0); g(11, f(w)); g(21, 0); g(31, 0); g(12, 0); g(22, f(h)); g(32, 0); g(13, 1); g(23, 1);
      g(340, 0); g(70, 7); g(280, 1); g(281, 50); g(282, 50); g(283, 0); g(360, 0); g(71, 1); g(91, 2); g(14, -0.5); g(24, 0.5); g(14, 0.5); g(24, -0.5); };
    const solid = (ow, p, q) => { ent('SOLID', ow, p); g(100, 'AcDbTrace'); [10, 11, 12, 13].forEach((c, i) => { g(c, f(q[i][0])); g(c + 10, f(q[i][1])); g(c + 20, 0); }); };
    const ins = (ow, name, at, sc, rot, lay) => { ent('INSERT', ow, {}, lay); g(100, 'AcDbBlockReference'); g(2, name); g(10, f(at[0])); g(20, f(at[1])); g(30, 0); g(41, f(sc)); g(42, f(sc)); g(43, f(sc)); g(50, f(rot || 0)); };
    const text = (ow, p) => {
      const al = p.align === 'center' ? 1 : p.align === 'right' ? 2 : 0, ra = (p.rot || 0) * Math.PI / 180, ft = fontOf(p.role);
      if (p.lab || p.dimTxt) { // MTEXT centrato sul punto (etichette e testi delle quote)
        ent('MTEXT', ow, p); g(100, 'AcDbMText'); g(10, f(p.p[0])); g(20, f(p.p[1])); g(30, 0); g(40, f(p.s * 0.75)); g(41, 0); g(71, p.lab && p.align === 'left' ? 4 : p.lab && p.align === 'right' ? 6 : 5); g(72, 1); g(1, mt(p.txt)); g(7, ft.dxf); g(11, f(Math.cos(ra))); g(21, f(Math.sin(ra))); g(31, 0); return; }
      const bx = p.p[0] + Math.sin(ra) * p.s * 0.35, by = p.p[1] - Math.cos(ra) * p.s * 0.35;
      ent('TEXT', ow, p); g(100, 'AcDbText'); g(10, f(bx)); g(20, f(by)); g(30, 0); g(40, f(p.s * 0.75)); g(1, ascii(p.txt)); if (p.rot) g(50, f(p.rot));
      g(41, ft.dxf === 'Wsc-Quote' ? 0.8 : ft.dxf === 'ROMANS' ? 0.9 : 1); if (ft.dxf === 'Wsc-Quote') g(51, 5); g(7, ft.dxf); if (al) { g(72, al); g(11, f(bx)); g(21, f(by)); g(31, 0); } g(100, 'AcDbText'); };
    const prim = (p, ow) => {
      if (p.t === 'line') { ent('LINE', ow, p); g(100, 'AcDbLine'); g(10, f(p.a[0])); g(20, f(p.a[1])); g(30, 0); g(11, f(p.b[0])); g(21, f(p.b[1])); g(31, 0); }
      else if (p.t === 'arc') { ent('ARC', ow, p); g(100, 'AcDbCircle'); g(10, f(p.c[0])); g(20, f(p.c[1])); g(30, 0); g(40, f(p.r)); g(100, 'AcDbArc'); g(50, f(((p.a0 % 360) + 360) % 360)); g(51, f(((p.a1 % 360) + 360) % 360)); }
      else if (p.t === 'circle') { ent('CIRCLE', ow, p); g(100, 'AcDbCircle'); g(10, f(p.c[0])); g(20, f(p.c[1])); g(30, 0); g(40, f(p.r)); }
      else if (p.t === 'sector') { const pts = [p.c]; for (let a = p.a0; a <= p.a1 + 1e-6; a += Math.min(5, p.a1 - p.a0)) pts.push([p.c[0] + p.r * Math.cos(a * Math.PI / 180), p.c[1] + p.r * Math.sin(a * Math.PI / 180)]); hatch(ow, p, [pts]); }
      else if (p.t === 'pline') { if (p.pts.length > 1) lw(ow, p, p.pts, p.closed); }
      else if (p.t === 'hatch') hatch(ow, p, p.paths);
      else if (p.t === 'tick') ins(ow, 'Wsc - Quota', p.c, (p.f || 1) / 10, p.rot, p.layer);
      else if (p.t === 'poly') { const fl = p.fill; if (fl && fl[0] > 245 && fl[1] > 245 && fl[2] > 245) return; // fondo bianco delle etichette: nel DXF no
        const q = fl && Math.abs(fl[0] - fl[1]) < 8 && Math.abs(fl[1] - fl[2]) < 8 ? {...p, color: fl[0] < 60 ? 7 : fl[0] < 150 ? 252 : 253} : fl && p.layer === 'CONCI' ? {...p, color: aciOf(fl)} : p;
        if (p.pts.length === 3) solid(ow, q, [p.pts[0], p.pts[1], p.pts[2], p.pts[2]]); else if (p.pts.length > 3) hatch(ow, q, p.pts.length ? [p.pts] : []); }
      else if (p.t === 'tbox') { let q;
        if (p.box) { const [w, h] = p.box, x0 = p.align === 'right' ? p.p[0] - w : p.align === 'center' ? p.p[0] - w / 2 : p.p[0]; q = [[x0, p.p[1] - h / 2], [x0 + w, p.p[1] - h / 2], [x0 + w, p.p[1] + h / 2], [x0, p.p[1] + h / 2]]; }
        else { const fs = p.fs || p.s / 1.3, w = p.txt.length * fs * 0.55 * 0.82, pd = fs * 0.72 * 0.45, x0 = p.align === 'right' ? p.p[0] - w : p.align === 'center' ? p.p[0] - w / 2 : p.p[0], ch = fs * 0.36 + pd;
          q = [[x0 - pd, p.p[1] - ch], [x0 + w + pd, p.p[1] - ch], [x0 + w + pd, p.p[1] + ch], [x0 - pd, p.p[1] + ch]]; }
        wipe(ow, p, q); lw(ow, p, q, true); }
      else if (p.t === 'fillrect') solid(ow, p, [[p.x, p.y], [p.x + p.w, p.y], [p.x, p.y + p.h], [p.x + p.w, p.y + p.h]]);
      else if (p.t === 'text') text(ow, p);
      else if (p.t === 'note') { const h = p.s * 0.75; ent('MTEXT', ow, p); g(100, 'AcDbMText'); g(10, f(p.p[0])); g(20, f(p.p[1])); g(30, 0); g(40, f(h)); g(41, f(p.mw)); g(71, 1); g(72, 1);
        g(1, ascii(p.txt)); g(7, fontOf(p.role).dxf); g(73, 2); g(44, f(Math.max(0.25, Math.min(4, p.lh / (1.6667 * h))))); }
    };
    const writeEnt = (e, ow) => {
      if (e.kind === 'prim') prim(e.p, ow);
      else if (e.kind === 'insert') ins(ow, e.name, e.p, e.sc, e.rot, e.layer);
      else if (e.kind === 'dim') { ent('DIMENSION', ow, {}, 'QUOTE'); g(100, 'AcDbDimension'); g(2, e.bn);
        if (e.ang3) { g(10, f(e.d[0])); g(20, f(e.d[1])); g(30, 0); g(11, f(e.d[0])); g(21, f(e.d[1])); g(31, 0); g(70, 5 + 32); g(71, 5); if (e.over) g(1, mt(e.over)); g(3, e.ds);
          g(100, 'AcDb3PointAngularDimension'); g(13, f(e.p1[0])); g(23, f(e.p1[1])); g(33, 0); g(14, f(e.p2[0])); g(24, f(e.p2[1])); g(34, 0); g(15, f(e.c[0])); g(25, f(e.c[1])); g(35, 0); return; }
        g(10, f(e.d[0])); g(20, f(e.d[1])); g(30, 0); const tp = e.tp || e.d; g(11, f(tp[0])); g(21, f(tp[1])); g(31, 0);
        g(70, (e.al ? 1 : 0) + 32 + 128); g(71, 5); if (e.over !== '') g(1, mt(e.over)); g(3, e.ds);
        g(100, 'AcDbAlignedDimension'); g(13, f(e.a[0])); g(23, f(e.a[1])); g(33, 0); g(14, f(e.b[0])); g(24, f(e.b[1])); g(34, 0);
        if (!e.al) { g(50, f(e.ang)); g(100, 'AcDbRotatedDimension'); } } };
    // ---- corpo (le maniglie servono prima dell'intestazione)
    const tab = (name, n, extra) => { g(0, 'TABLE'); g(2, name); g(5, TB[name]); g(330, 0); g(100, 'AcDbSymbolTable'); g(70, n); if (extra) extra(); };
    const rec = (type, h, tname, sub, hcode = 5) => { g(0, type); g(hcode, h); g(330, TB[tname]); g(100, 'AcDbSymbolTableRecord'); g(100, sub); };
    g(0, 'SECTION'); g(2, 'CLASSES');
    [['ACDBDICTIONARYWDFLT', 'AcDbDictionaryWithDefault'], ['ACDBPLACEHOLDER', 'AcDbPlaceHolder'], ['LAYOUT', 'AcDbLayout']].forEach(([a, b]) => { g(0, 'CLASS'); g(1, a); g(2, b); g(3, 'ObjectDBX Classes'); g(90, 0); g(280, 0); g(281, 0); });
    g(0, 'CLASS'); g(1, 'WIPEOUTVARIABLES'); g(2, 'AcDbWipeoutVariables'); g(3, 'WipeOut'); g(90, 0); g(280, 0); g(281, 0);
    g(0, 'CLASS'); g(1, 'WIPEOUT'); g(2, 'AcDbWipeout'); g(3, 'WipeOut'); g(90, 127); g(280, 0); g(281, 1);
    g(0, 'ENDSEC');
    g(0, 'SECTION'); g(2, 'TABLES');
    const extW = Math.max(ox - 30 * (sheets[0] ? (sheets[0].sheetScale || sheets[0].prims.sheetScale || sheets[0].S) : 1), 1), extH = 297 * (sheets[0] ? (sheets[0].sheetScale || sheets[0].prims.sheetScale || sheets[0].S) : 1);
    tab('VPORT', 1); rec('VPORT', nh(), 'VPORT', 'AcDbViewportTableRecord'); g(2, '*Active'); g(70, 0); g(10, 0); g(20, 0); g(11, 1); g(21, 1); g(12, f(extW / 2)); g(22, f(extH / 2)); g(13, 0); g(23, 0); g(14, 10); g(24, 10); g(15, 10); g(25, 10);
    g(16, 0); g(26, 0); g(36, 1); g(17, 0); g(27, 0); g(37, 0); g(40, f(extH * 1.1)); g(41, f(Math.max(1.4, extW / extH))); g(42, 50); g(43, 0); g(44, 0); g(50, 0); g(51, 0); g(71, 0); g(72, 1000); g(73, 1); g(74, 3); g(75, 0); g(76, 0); g(77, 0); g(78, 0); g(0, 'ENDTAB');
    tab('LTYPE', Object.keys(LTALL).length);
    for (const [n, [ds, pat]] of Object.entries(LTALL)) { rec('LTYPE', hLT[n], 'LTYPE', 'AcDbLinetypeTableRecord'); g(2, n); g(70, 0); g(3, ds); g(72, 65); g(73, pat.length); g(40, f(pat.reduce((a, x) => a + Math.abs(x), 0))); pat.forEach(x => { g(49, f(x)); g(74, 0); }); }
    g(0, 'ENDTAB');
    tab('LAYER', LAY.size);
    for (const [n, [c, lt]] of LAY) { rec('LAYER', nh(), 'LAYER', 'AcDbLayerTableRecord'); g(2, n); g(70, 0); g(62, c); g(6, lt); if (n === 'Defpoints') g(290, 0); g(370, -3); g(390, hPH); }
    g(0, 'ENDTAB');
    tab('STYLE', STYLES.length);
    STYLES.forEach(([n, fnt, w, ob]) => { rec('STYLE', hST[n], 'STYLE', 'AcDbTextStyleTableRecord'); g(2, n); g(70, 0); g(40, 0); g(41, w); g(50, ob); g(71, 0); g(42, 2.5); g(3, fnt); g(4, ''); });
    g(0, 'ENDTAB');
    tab('VIEW', 0); g(0, 'ENDTAB'); tab('UCS', 0); g(0, 'ENDTAB');
    tab('APPID', 1); rec('APPID', nh(), 'APPID', 'AcDbRegAppTableRecord'); g(2, 'ACAD'); g(70, 0); g(0, 'ENDTAB');
    // stili di quota "Wsc-Quote n-mm" del riferimento: terminale a blocco "Wsc - Quota", testo 2 mm sopra la linea, valori misurati
    tab('DIMSTYLE', DS.size, () => g(100, 'AcDbDimStyleTable'));
    for (const [n, d] of DS) { rec('DIMSTYLE', nh(), 'DIMSTYLE', 'AcDbDimStyleTableRecord', 105); g(2, n); g(70, 0); g(3, ''); g(4, '');
      if (!d) { g(40, 1); g(41, 2.5); g(42, 0.625); g(43, 3.75); g(44, 1.25); g(140, 2.5); g(147, 0.625); g(77, 1); g(271, 2); g(340, hST.STANDARD); continue; }
      g(40, f(d.S / 10)); g(41, 1); g(42, 0.1); g(43, 3.75); g(44, 0.2); g(45, 0); g(46, 0.1); g(47, 0); g(48, 0); g(140, 20); g(141, 2.5); g(142, 0); g(143, 0.03937007874); g(144, f(d.lfac)); g(145, 0); g(146, 1); g(147, 10); g(148, 0);
      g(71, 0); g(72, 0); g(73, 0); g(74, 0); g(75, 0); g(76, 0); g(77, 1); g(78, 8); g(79, 3); g(170, 0); g(171, 3); g(172, 1); g(173, 0); g(174, 0); g(175, 0); g(176, 256); g(177, 256); g(178, 7); g(179, 1);
      g(271, 0); g(272, 0); g(273, 2); g(274, 3); g(275, 0); g(276, 0); g(277, 2); g(278, 44); g(279, 2); g(280, 0); g(281, 0); g(282, 0); g(283, 0); g(284, 8); g(285, 0); g(286, 0); g(288, 0); g(289, 3);
      g(340, hST['Wsc-Quote']); g(342, BR.get('Wsc - Quota')); g(371, -2); g(372, -2); }
    g(0, 'ENDTAB');
    tab('BLOCK_RECORD', BR.size);
    for (const [n, h] of BR) { rec('BLOCK_RECORD', h, 'BLOCK_RECORD', 'AcDbBlockTableRecord'); g(2, n); if (n === '*Model_Space') g(340, hLayM); else if (n === '*Paper_Space') g(340, hLayP); }
    g(0, 'ENDTAB'); g(0, 'ENDSEC');
    // ---- blocchi
    g(0, 'SECTION'); g(2, 'BLOCKS');
    const blk = (n, flags, body) => { const h = BR.get(n); g(0, 'BLOCK'); g(5, nh()); g(330, h); g(100, 'AcDbEntity'); g(8, '0'); g(100, 'AcDbBlockBegin'); g(2, n); g(70, flags); g(10, 0); g(20, 0); g(30, 0); g(3, n); g(1, '');
      if (body) body(h); g(0, 'ENDBLK'); g(5, nh()); g(330, h); g(100, 'AcDbEntity'); g(8, '0'); g(100, 'AcDbBlockEnd'); };
    blk('*Model_Space', 0); blk('*Paper_Space', 0);
    // terminale di quota del riferimento: tratto lungo la quota, tratto lungo la linea di riferimento, tratto a 45° (±10 unità, colore DaBlocco)
    blk('Wsc - Quota', 0, h => [[-10, 0, 10, 0], [0, -10, 0, 10], [-7.0711, -7.0711, 7.0711, 7.0711]].forEach(([x1, y1, x2, y2]) => { g(0, 'LINE'); g(5, nh()); g(330, h); g(100, 'AcDbEntity'); g(8, '0'); g(62, 0); g(100, 'AcDbLine'); g(10, x1); g(20, y1); g(30, 0); g(11, x2); g(21, y2); g(31, 0); }));
    for (const n of order) { const d = blockDefs.get(n); blk(n, d.anon ? 1 : 0, h => d.ents.forEach(e => writeEnt(e, h))); }
    g(0, 'ENDSEC');
    // ---- entità
    g(0, 'SECTION'); g(2, 'ENTITIES');
    entOut.forEach(e => writeEnt(e, ownerMS));
    g(0, 'ENDSEC');
    // ---- oggetti: dizionari e layout richiesti da AutoCAD 2000
    g(0, 'SECTION'); g(2, 'OBJECTS');
    g(0, 'DICTIONARY'); g(5, hRoot); g(330, 0); g(100, 'AcDbDictionary'); g(281, 1); g(3, 'ACAD_GROUP'); g(350, hGroup); g(3, 'ACAD_LAYOUT'); g(350, hLayD); g(3, 'ACAD_PLOTSTYLENAME'); g(350, hPSN); g(3, 'ACAD_WIPEOUT_VARS'); g(350, hWV);
    g(0, 'DICTIONARY'); g(5, hGroup); g(330, hRoot); g(100, 'AcDbDictionary'); g(281, 1);
    g(0, 'DICTIONARY'); g(5, hLayD); g(330, hRoot); g(100, 'AcDbDictionary'); g(281, 1); g(3, 'Model'); g(350, hLayM); g(3, 'Layout1'); g(350, hLayP);
    g(0, 'ACDBDICTIONARYWDFLT'); g(5, hPSN); g(330, hRoot); g(100, 'AcDbDictionary'); g(281, 1); g(3, 'Normal'); g(350, hPH); g(100, 'AcDbDictionaryWithDefault'); g(340, hPH);
    g(0, 'ACDBPLACEHOLDER'); g(5, hPH); g(330, hPSN);
    g(0, 'WIPEOUTVARIABLES'); g(5, hWV); g(330, hRoot); g(100, 'AcDbWipeoutVariables'); g(70, 0); // cornici dei coprenti spente
    [[hLayM, 'Model', 1, 0, '*Model_Space', 1024], [hLayP, 'Layout1', 1, 1, '*Paper_Space', 0]].forEach(([h, nm, f70, tab71, br, ps70]) => {
      g(0, 'LAYOUT'); g(5, h); g(330, hLayD); g(100, 'AcDbPlotSettings'); g(1, ''); g(4, 'A3'); g(6, ''); g(40, 7.5); g(41, 20); g(42, 7.5); g(43, 20); g(44, 420); g(45, 297); g(46, 0); g(47, 0); g(48, 0); g(49, 0);
      g(140, 0); g(141, 0); g(142, 1); g(143, 1); g(70, ps70); g(72, 1); g(73, 0); g(74, 5); g(7, ''); g(75, 16); g(147, 1); g(148, 0); g(149, 0);
      g(100, 'AcDbLayout'); g(1, nm); g(70, f70); g(71, tab71); g(10, 0); g(20, 0); g(11, 420); g(21, 297); g(12, 0); g(22, 0); g(32, 0); g(14, 0); g(24, 0); g(34, 0); g(15, 0); g(25, 0); g(35, 0);
      g(146, 0); g(13, 0); g(23, 0); g(33, 0); g(16, 1); g(26, 0); g(36, 0); g(17, 0); g(27, 1); g(37, 0); g(76, 0); g(330, BR.get(br)); });
    g(0, 'ENDSEC'); g(0, 'EOF');
    const body = o.splice(0);
    g(0, 'SECTION'); g(2, 'HEADER');
    g(9, '$ACADVER'); g(1, 'AC1015'); g(9, '$DWGCODEPAGE'); g(3, 'ANSI_1252'); g(9, '$INSBASE'); g(10, 0); g(20, 0); g(30, 0);
    g(9, '$EXTMIN'); g(10, 0); g(20, 0); g(30, 0); g(9, '$EXTMAX'); g(10, f(extW)); g(20, f(extH)); g(30, 0);
    g(9, '$LTSCALE'); g(40, 1); g(9, '$PSLTSCALE'); g(70, 1); g(9, '$TEXTSTYLE'); g(7, 'STANDARD'); g(9, '$CLAYER'); g(8, '0'); g(9, '$DIMSTYLE'); g(2, 'Standard');
    g(9, '$LUNITS'); g(70, 2); g(9, '$LUPREC'); g(70, 0); g(9, '$INSUNITS'); g(70, 4); g(9, '$MEASUREMENT'); g(70, 1); g(9, '$HANDSEED'); g(5, (HS + 1).toString(16).toUpperCase());
    g(0, 'ENDSEC');
    return o.concat(body).join('\r\n') + '\r\n';
  }
  // tavolozza AutoCAD (ACI 10-249: 24 tinte ogni 15°, valori pieni e pastello) per i riempimenti colorati
  const ACI = (() => { const out = []; const hsv = (h, s, v) => { const c = v * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = v - c; const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x]; return [(r + m) * 255, (g + m) * 255, (b + m) * 255]; };
    const V = [1, 0.65, 0.5, 0.3, 0.15]; for (let n = 10; n <= 249; n++) { const h = Math.floor((n - 10) / 10) * 15, k = n % 10, v = V[k >> 1]; out.push([n, hsv(h, k % 2 ? 0.5 : 1, v)]); } return out; })();
  const aciOf = rgb => ACI.reduce((b, [n, c]) => { const d = (c[0] - rgb[0]) ** 2 + (c[1] - rgb[1]) ** 2 + (c[2] - rgb[2]) ** 2; return d < b[1] ? [n, d] : b; }, [7, Infinity])[0];
  // testi DXF in ASCII: simboli AutoCAD (%%d, %%p, %%c) e lettere accentate come \U+XXXX (lette da AutoCAD in TEXT e MTEXT)
  function ascii(s) { return s.replace(/°/g, '%%d').replace(/±/g, '%%p').replace(/[^\x20-\x7e%]/g, ch => ({'·': '-', '₀': '0', 'Ø': '%%c', '–': '-', '−': '-', '’': "'"}[ch]
    || (ch.charCodeAt(0) < 0x10000 ? '\\U+' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0') : '?'))); }


  // ------------------------------------------------------------------ GOLFARI
  /**
   * Analizza un macroconcio per il posizionamento dei golfari.
   * meshes: [{pos (relative a ref), idx, bolt}], cogR: baricentro relativo a ref.
   * Restituisce un oggetto con travi rilevate, assi trasversali (diaframmi/irrigidimenti) e funzioni di calcolo.
   */
  function liftModel(meshes, cogR, opt = {}) {
    const cell = opt.cell || 0.05;
    // asse longitudinale (PCA in pianta)
    let sxx = 0, syy = 0, sxy = 0, n = 0;
    meshes.forEach(m => { const p = m.pos; for (let i = 0; i < p.length; i += 9) { const x = p[i] - cogR[0], y = p[i + 1] - cogR[1]; sxx += x * x; syy += y * y; sxy += x * y; n++; } });
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy), ax = [Math.cos(ang), Math.sin(ang)], pv = [-ax[1], ax[0]];
    const toUV = (x, y) => { const dx = x - cogR[0], dy = y - cogR[1]; return [dx * ax[0] + dy * ax[1], dx * pv[0] + dy * pv[1]]; };
    const fromUV = (u, v) => [cogR[0] + u * ax[0] + v * pv[0], cogR[1] + u * ax[1] + v * pv[1]];
    // elementi: ingombro locale e classe
    const els = meshes.map((m, i) => {
      const p = m.pos; let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (let k = 0; k < p.length; k += 3) { const [u, v] = toUV(p[k], p[k + 1]); if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v; if (p[k + 2] < z0) z0 = p[k + 2]; if (p[k + 2] > z1) z1 = p[k + 2]; }
      const small = m.bolt || (u1 - u0 < 0.25 && v1 - v0 < 0.25);
      return {i, m, u0, u1, v0, v1, z0, z1, small, label: m.label || ''};
    });
    let U0 = Infinity, U1 = -Infinity, V0 = Infinity, V1 = -Infinity;
    els.forEach(e => { if (e.small) return; U0 = Math.min(U0, e.u0); U1 = Math.max(U1, e.u1); V0 = Math.min(V0, e.v0); V1 = Math.max(V1, e.v1); });
    const NU = Math.ceil((U1 - U0) / cell) + 2, NV = Math.ceil((V1 - V0) / cell) + 2;
    const zt = new Float32Array(NU * NV).fill(-Infinity), owner = new Int32Array(NU * NV).fill(-1);
    const gu = u => (u - U0) / cell, gv = v => (v - V0) / cell;
    // mappa delle superfici superiori (facce rivolte verso l'alto), esclusi pioli e bulloni
    els.forEach(e => {
      if (e.small) return; const p = e.m.pos, ix = e.m.idx;
      for (let t = 0; t < ix.length; t += 3) {
        const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
        const e1 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]], e2 = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
        const nz = e1[0] * e2[1] - e1[1] * e2[0], nl = Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], nz);
        if (!nl || Math.abs(nz) / nl < 0.7) continue;
        const A = toUV(p[a], p[a + 1]), B = toUV(p[b], p[b + 1]), C = toUV(p[c], p[c + 1]);
        const x0 = gu(A[0]), y0 = gv(A[1]), x1 = gu(B[0]), y1 = gv(B[1]), x2 = gu(C[0]), y2 = gv(C[1]);
        const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0); if (Math.abs(area) < 1e-9) continue;
        const za = p[a + 2], zb = p[b + 2], zc = p[c + 2];
        for (let y = Math.max(0, Math.floor(Math.min(y0, y1, y2))); y <= Math.min(NV - 1, Math.ceil(Math.max(y0, y1, y2))); y++)
          for (let x = Math.max(0, Math.floor(Math.min(x0, x1, x2))); x <= Math.min(NU - 1, Math.ceil(Math.max(x0, x1, x2))); x++) {
            const w0 = ((x1 - x) * (y2 - y) - (x2 - x) * (y1 - y)) / area, w1 = ((x2 - x) * (y0 - y) - (x0 - x) * (y2 - y)) / area, w2 = 1 - w0 - w1;
            if (w0 < -0.02 || w1 < -0.02 || w2 < -0.02) continue;
            const z = w0 * za + w1 * zb + w2 * zc, k = x * NV + y; if (z > zt[k]) { zt[k] = z; owner[k] = e.i; }
          }
      }
    });
    // profilo trasversale a una progressiva u: tratti di piattabanda (superficie al livello superiore)
    function strips(u) {
      const xc = Math.round(gu(u)); if (xc < 0 || xc >= NU) return [];
      // mediana su 5 colonne: elimina oggetti isolati (golfari esistenti, pioli)
      const zrow = new Float32Array(NV), col = [];
      for (let y = 0; y < NV; y++) { col.length = 0; for (let x = Math.max(0, xc - 2); x <= Math.min(NU - 1, xc + 2); x++) col.push(zt[x * NV + y]); col.sort((a, b) => a - b); zrow[y] = col[Math.floor(col.length / 2)]; }
      // tratti piani (quota quasi costante)
      const runs = []; let s = 0;
      for (let y = 1; y <= NV; y++) {
        const brk = y === NV || !isFinite(zrow[y]) !== !isFinite(zrow[s]) || (isFinite(zrow[y]) && Math.abs(zrow[y] - zrow[y - 1]) > 0.02);
        if (brk) { const e = y - 1; let zm = -Infinity; for (let k = s; k <= e; k++) zm = Math.max(zm, zrow[k]); runs.push({s, e, z: zm}); s = y; }
      }
      // unisce tratti alla stessa quota separati da piccole interruzioni (piatti verticali sottili)
      const fin = runs.filter(r => isFinite(r.z));
      const merged = [];
      fin.forEach(r => { const l = merged[merged.length - 1]; if (l && r.s - l.e <= 3 && Math.abs(r.z - l.z) < 0.03) { l.e = r.e; l.z = Math.max(l.z, r.z); } else merged.push({...r}); });
      // piattabanda: tratto piano più alto di quanto c'è ai lati, largo 0.15-1.6 m
      const out = [];
      merged.forEach((r, i) => {
        const w = (r.e - r.s + 1) * cell; if (w < 0.15 || w > 1.6) return;
        let left = -Infinity, right = -Infinity;
        for (let k = Math.max(0, r.s - 6); k < r.s; k++) if (isFinite(zrow[k])) left = Math.max(left, zrow[k]);
        for (let k = r.e + 1; k <= Math.min(NV - 1, r.e + 6); k++) if (isFinite(zrow[k])) right = Math.max(right, zrow[k]);
        if (left > r.z - 0.08 || right > r.z - 0.08) return;
        out.push({v: V0 + ((r.s + r.e) / 2) * cell, w, z: r.z});
      });
      return out;
    }
    const g0 = strips(0);
    // traccia la linea di ogni trave lungo u (travi curve: si segue la piattabanda passo passo)
    const track = g0.map(st => { const m = new Map(); m.set(0, st); return m; });
    function girderAt(gi, u) {
      const step = 0.5, key = Math.round(u / step); const m = track[gi];
      if (m.has(key)) return m.get(key);
      const dir = key > 0 ? 1 : -1; let k = 0, prev = m.get(0);
      while (k !== key) { k += dir; if (m.has(k)) { prev = m.get(k); continue; }
        const ss = strips(k * step); let best = null; ss.forEach(s => { if (!best || Math.abs(s.v - prev.v) < Math.abs(best.v - prev.v)) best = s; });
        const cur = best && Math.abs(best.v - prev.v) < 0.6 ? best : {v: prev.v, w: prev.w, z: prev.z, missing: true};
        m.set(k, cur); prev = cur; }
      return m.get(key);
    }
    // verifica: una trave vera prosegue per buona parte del concio (scarta incroci di controventi, piatti isolati)
    { const keep = [];
      g0.forEach((_, gi) => { let tot = 0, ok = 0, jumps = 0, prev = null; const ws = [];
        for (let u = U0 + 1; u < U1 - 1; u += 0.5) { tot++; const q = girderAt(gi, u); if (!q.missing) { ok++; ws.push(q.w); } if (prev != null && Math.abs(q.v - prev) > 0.1) jumps++; prev = q.v; }
        ws.sort((x, y) => x - y); const wmed = ws.length ? ws[ws.length >> 1] : 0;
        // trave: presente per il 60% della lunghezza, linea regolare (non salta da un elemento all'altro), piattabanda larga almeno 22 cm
        if (!tot || (ok / tot >= 0.6 && jumps / tot < 0.35 && wmed >= 0.22)) keep.push(gi); });
      // due tracce che finiscono sulla stessa piattabanda: se ne tiene una
      const uniq = []; keep.forEach(gi => { if (!uniq.some(gj => Math.abs(g0[gj].v - g0[gi].v) < 0.3)) uniq.push(gi); });
      if (uniq.length && uniq.length < g0.length) { const g2 = uniq.map(i => g0[i]), t2 = uniq.map(i => track[i]); g0.length = 0; g2.forEach(x => g0.push(x)); track.length = 0; t2.forEach(x => track.push(x)); } }
    // assi trasversali: elementi sottili in senso longitudinale e alti (diaframmi, irrigidimenti, fazzoletti dei traversi)
    const stations = g0.map(() => []);
    els.forEach(e => {
      if (e.small || e.u1 - e.u0 > 0.15 || e.z1 - e.z0 < 0.3) return;
      const uc = (e.u0 + e.u1) / 2;
      g0.forEach((_, gi) => { const g = girderAt(gi, uc); if (e.v1 > g.v - g.w / 2 - 0.3 && e.v0 < g.v + g.w / 2 + 0.3) stations[gi].push({u: uc, el: e.i}); });
    });
    stations.forEach((arr, gi) => { arr.sort((a, b) => a.u - b.u); const merged = [];
      arr.forEach(s => { const l = merged[merged.length - 1]; if (l && s.u - l.u < 0.08) { l.u = (l.u * l.n + s.u) / (l.n + 1); l.n++; } else merged.push({u: s.u, n: 1, el: s.el}); });
      stations[gi] = merged; });
    // punto sulla piattabanda della trave gi alla progressiva u, con verifica dell'appoggio
    // sezione di un solo elemento con il piano u: bordi della sua faccia superiore (vicino alla sua quota più alta)
    const sectEl = (o, uu) => { const m = els[o].m, P = m.pos, I = m.idx, pts = [];
      for (let t = 0; t < I.length; t += 3) for (let e = 0; e < 3; e++) { const a = I[t + e], b = I[t + (e + 1) % 3], A = toUV(P[a * 3], P[a * 3 + 1]), B = toUV(P[b * 3], P[b * 3 + 1]), ua = A[0] - uu, ub = B[0] - uu;
        if ((ua < 0) === (ub < 0) || ua === ub) continue; const f = ua / (ua - ub); pts.push([A[1] + f * (B[1] - A[1]), P[a * 3 + 2] + f * (P[b * 3 + 2] - P[a * 3 + 2])]); }
      if (!pts.length) return {lo: NaN, hi: NaN, w: NaN, z: NaN};
      const zmax = Math.max(...pts.map(q => q[1])); let lo = Infinity, hi = -Infinity; pts.forEach(q => { if (q[1] > zmax - 0.1) { lo = Math.min(lo, q[0]); hi = Math.max(hi, q[0]); } });
      return {lo, hi, w: hi - lo, z: zmax}; };
    // larghezza propria di un piatto: la più frequente lungo tutto il piatto (le alette per i controventi sono tratti brevi)
    const elW = new Map();
    function plateW(o) {
      if (elW.has(o)) return elW.get(o); const e = els[o], hist = new Map();
      for (let u = e.u0 + 0.1; u < e.u1 - 0.1; u += 0.25) { const r = sectEl(o, u); if (!(r.w >= 0.15 && r.w <= 1.6)) continue; const k = Math.round(r.w * 200); hist.set(k, (hist.get(k) || 0) + 1); }
      let best = null, bc = 0; hist.forEach((c, k) => { if (c > bc) { bc = c; best = k; } });
      const w = best ? best / 200 : NaN; elW.set(o, w); return w; }
    /**
     * asse vero della piattabanda superiore alla progressiva u: si prende il solo piatto che sta sotto l'asse della trave
     * e se ne misurano i bordi con il piano u. Piatti accostati (fazzoletti dei controventi) non contano; se il piatto
     * stesso ha un'aletta in quel punto, il bordo dell'aletta si sostituisce con quello del piatto alla sua larghezza propria.
     */
    const flCache = new Map();
    function flangeAt(gi, u) {
      const key = gi + ':' + Math.round(u * 20); if (flCache.has(key)) return flCache.get(key);
      const g = girderAt(gi, u); let out = {...g, exact: false};
      const cnt = new Map(), x0 = Math.round(gu(u)), y0 = Math.round(gv(g.v));
      for (let x = x0 - 2; x <= x0 + 2; x++) for (let y = y0 - 4; y <= y0 + 4; y++) { if (x < 0 || y < 0 || x >= NU || y >= NV) continue; const o = owner[x * NV + y]; if (o >= 0 && !els[o].small && Math.abs(zt[x * NV + y] - g.z) < 0.08) cnt.set(o, (cnt.get(o) || 0) + 1 / (1 + Math.abs(y - y0))); }
      const cands = [...cnt.entries()].sort((a, b) => b[1] - a[1]).map(e => e[0]);
      let pl = null;
      search: for (const o of cands) for (const uu of [u, u - 0.1, u + 0.1, u - 0.25, u + 0.25]) { const r = sectEl(o, uu);
        if (r.w >= 0.15 && r.w <= 1.8 && g.v > r.lo - 0.05 && g.v < r.hi + 0.05) { if (!(plateW(o) >= 0.3)) continue search; pl = {o, r, uu}; break search; } } // piatti stretti (coprigiunti, piattini): non sono la piattabanda
      if (pl) {
        const W = plateW(pl.o); let {lo, hi} = pl.r;
        if (isFinite(W) && Math.abs((hi - lo) - W) > 0.01) { // aletta o rientro in questo punto: bordi attesi dalle sezioni vicine senza aletta
          const e = els[pl.o], near = d => { const uu = u + d; if (uu < e.u0 + 0.05 || uu > e.u1 - 0.05) return null; const r = sectEl(pl.o, uu); return Math.abs(r.w - W) <= 0.01 ? {d, ...r} : null; };
          let A = null, B = null; for (const d of [0.2, 0.4, 0.6, 0.9, 1.2, 1.6, 2.0, 2.5]) { if (!A) A = near(-d); if (!B) B = near(d); if (A && B) break; }
          const ex = (k) => A && B ? A[k] + (B[k] - A[k]) * (-A.d) / (B.d - A.d) : (A || B) ? (A || B)[k] : null;
          const loE = ex('lo'), hiE = ex('hi');
          if (loE != null && hiE != null) { if (Math.abs(lo - loE) > Math.abs(hi - hiE)) lo = hi - W; else hi = lo + W; }
          else if ((hi - lo) > W) { if (Math.abs(lo - g.v) > Math.abs(hi - g.v)) lo = hi - W; else hi = lo + W; }
        }
        out = {...g, v: (lo + hi) / 2, w: hi - lo, el: pl.o, exact: true};
      }
      flCache.set(key, out); return out;
    }
    function pointAt(gi, u, lugL = 0.55, lugW = 0.15) {
      const g = flangeAt(gi, u); const v = g.v;
      let tot = 0, ok = 0, zsum = 0, own = new Map();
      for (let du = -lugL / 2; du <= lugL / 2 + 1e-9; du += cell) for (let dv = -lugW / 2; dv <= lugW / 2 + 1e-9; dv += cell) {
        const x = Math.round(gu(u + du)), y = Math.round(gv(v + dv)); tot++;
        if (x < 0 || y < 0 || x >= NU || y >= NV) continue; const z = zt[x * NV + y];
        if (z > g.z - 0.06) { ok++; zsum += z; const o = owner[x * NV + y]; own.set(o, (own.get(o) || 0) + 1); }
      }
      let main = -1, mc = 0; own.forEach((c, o) => { if (c > mc) { mc = c; main = o; } });
      const z = ok ? zsum / ok : g.z;
      // pioli/bulloni nell'impronta del golfare
      let studs = 0;
      els.forEach(e => { if (!e.small) return; const uc = (e.u0 + e.u1) / 2, vc = (e.v0 + e.v1) / 2;
        if (Math.abs(uc - u) < lugL / 2 + 0.03 && Math.abs(vc - v) < lugW / 2 + 0.06 && e.z1 > z - 0.02 && e.z0 < z + 0.4) studs++; });
      const xy = fromUV(u, v);
      return {gi, u, v, fexact: !!g.exact, fw: g.w, x: xy[0], y: xy[1], z, d: Math.hypot(u, v), support: tot ? ok / tot : 0, el: main >= 0 ? els[main].m : null, studs, missing: !!g.missing};
    }
    const L = U1 - U0;
    return {ax, pv, girders: g0, stations, pointAt, girderAt, flangeAt, strips, length: L, umin: U0, umax: U1, cell, toUV, fromUV, cogR, _dbg: {zt, NU, NV, U0, V0, els}};
  }

  /** propone i golfari: n = 2 o 4; girders = indici delle travi; R = distanza imposta (null = automatico sugli assi) */
  function placeLugs(lm, cfg) {
    const n = cfg.n, gs = cfg.girders, target = cfg.target || lm.length / 6, axial = cfg.metric !== 'radial';
    const metric = (u, v) => axial ? Math.abs(u) : Math.hypot(u, v);
    const sides = [-1, 1], slots = []; gs.forEach(g => sides.forEach(s => slots.push({g, s})));
    if (cfg.R) { // distanza imposta: si risolve la progressiva che dà quella distanza dal baricentro
      const pts = slots.map(({g, s}) => { if (axial) return lm.pointAt(g, s * cfg.R, cfg.lugL, cfg.lugW);
        let lo = 0, hi = s > 0 ? lm.umax : -lm.umin;
        for (let k = 0; k < 40; k++) { const mid = (lo + hi) / 2, p = lm.pointAt(g, s * mid); if (p.d < cfg.R) lo = mid; else hi = mid; }
        return lm.pointAt(g, s * (lo + hi) / 2, cfg.lugL, cfg.lugW); });
      return {mode: 'manuale', R: cfg.R, points: pts, alternatives: []};
    }
    // automatico: per ogni raggio candidato si sceglie l'asse più vicino per ogni trave e lato
    const cand = new Set(); const dists = slots.map(({g, s}) => lm.stations[g].filter(st => st.u * s > 0.5).map(st => ({u: st.u, d: metric(st.u, lm.girderAt(g, st.u).v)})));
    dists.forEach(arr => arr.forEach(x => cand.add(Math.round(x.d * 1000) / 1000)));
    const combos = [];
    cand.forEach(R => {
      if (dists.some(a => !a.length)) return;
      const pick = dists.map(a => a.reduce((b, x) => Math.abs(x.d - R) < Math.abs(b.d - R) ? x : b));
      const ds = pick.map(p => p.d), dev = Math.max(...ds) - Math.min(...ds), mean = ds.reduce((a, b) => a + b, 0) / ds.length;
      const key = pick.map(p => p.u.toFixed(2)).join('|'); if (combos.some(c => c.key === key)) return;
      combos.push({key, pick, dev, mean});
    });
    // costo: vicinanza alla distanza obiettivo, scarto fra i golfari oltre 5 cm, appoggio incompleto, pioli/bulloni nell'impronta
    combos.forEach(c => {
      const pts = c.pick.map((p, i) => lm.pointAt(slots[i].g, p.u, cfg.lugL, cfg.lugW));
      const bad = pts.some(p => p.support < 0.9), studs = pts.reduce((a, p) => a + p.studs, 0);
      c.cost = 2 * Math.abs(c.mean - target) / Math.max(target, 1) + 8 * Math.max(0, c.dev - 0.05) + (bad ? 5 : 0) + (studs ? 1 : 0);
    });
    combos.sort((a, b) => a.cost - b.cost);
    const top = combos.slice(0, 8).map(c => ({dev: c.dev, mean: c.mean, us: c.pick.map(p => p.u)}));
    const best = top[cfg.alt || 0];
    if (!best) return {mode: 'auto', points: [], alternatives: [], error: 'nessun asse di diaframma o irrigidimento trovato sui due lati del baricentro'};
    return {mode: 'auto', R: best.mean, dev: best.dev, points: slots.map((sl, i) => lm.pointAt(sl.g, best.us[i])), alternatives: top};
  }

  /** carichi e funi: P per golfare (ripartizione statica), lunghezza, angolo, tiro */
  /**
   * Carichi sui golfari e tiri delle funi. Le funi convergono nel gancio, sulla verticale del baricentro: i momenti si annullano da soli,
   * restano ΣFz = W e ΣFx = ΣFy = 0. Con 4 golfari (iperstatico) si prende la ripartizione bilineare e la si corregge col minimo scarto
   * finché soddisfa esattamente le tre equazioni. Con 2 golfari il risultato vale solo se il baricentro è sulla linea dei golfari (misalign).
   */
  function slingForces(points, W, hookZ) {
    const n = points.length, h = points.map(p => Math.max(0.05, hookZ - p.z)); let P, misalign = 0;
    if (n === 2) { const [a, b] = points, da = Math.abs(a.u) / h[0], db = Math.abs(b.u) / h[1]; P = [W * db / (da + db), W * da / (da + db)];
      const ex = b.u - a.u, ey = b.v - a.v, el = Math.hypot(ex, ey) || 1; misalign = Math.abs(a.u * ey - a.v * ex) / el; }
    else { // ripartizione bilineare di partenza (trasversale poi longitudinale)
      const byG = {}; points.forEach((p, i) => (byG[p.gi] ||= []).push(i)); const G = Object.keys(byG);
      const vA = Math.abs(points[byG[G[0]][0]].v), vB = Math.abs(points[byG[G[1]][0]].v);
      const WA = W * vB / (vA + vB), WB = W * vA / (vA + vB); P = new Array(n);
      [[G[0], WA], [G[1], WB]].forEach(([g, Wg]) => { const [i, j] = byG[g]; const di = Math.abs(points[i].u), dj = Math.abs(points[j].u); P[i] = Wg * dj / (di + dj); P[j] = Wg * di / (di + dj); });
      // correzione col minimo scarto: P = P0 + Aᵀλ con A·P = [W, 0, 0]
      const A = [points.map(() => 1), points.map((p, i) => p.u / h[i]), points.map((p, i) => p.v / h[i])], bb = [W, 0, 0];
      const r = bb.map((v, k) => v - A[k].reduce((s2, a2, i) => s2 + a2 * P[i], 0));
      const M = A.map(ra => A.map(rb => ra.reduce((s2, x, i) => s2 + x * rb[i], 0)));
      const lam = solve3(M, r); if (lam) P = P.map((v, i) => v + A[0][i] * lam[0] + A[1][i] * lam[1] + A[2][i] * lam[2]);
    }
    const out = points.map((p, i) => { const Ls = Math.hypot(p.d, h[i]), alpha = Math.atan2(h[i], p.d) * 180 / Math.PI; return {P: P[i], Ls, alpha, T: P[i] / Math.sin(alpha * Math.PI / 180)}; });
    let fx = 0, fy = 0, fz = 0; points.forEach((p, i) => { fx -= P[i] * p.u / h[i]; fy -= P[i] * p.v / h[i]; fz += P[i]; });
    out.misalign = misalign; out.residual = Math.hypot(fx, fy, fz - W); out.negative = P.some(v => v < 0);
    return out;
  }
  function solve3(M, r) { const det = m => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
    const D0 = det(M); if (Math.abs(D0) < 1e-12) return null; return [0, 1, 2].map(c => det(M.map((row, i) => row.map((v, j) => j === c ? r[i] : v))) / D0); }

  // ------------------------------------------------------------------ APPOGGI PROVVISORI A TERRA (premontaggio dei conci)
  /**
   * Intradosso del macroconcio sulla stessa griglia di liftModel: quota minima delle facce orizzontali.
   * Dà la piattabanda inferiore sotto l'anima di ogni trave e il punto di appoggio (sella) con la verifica del contatto.
   */
  function supportModel(lm) {
    const {U0, V0, NU, NV, els} = lm._dbg, cell = lm.cell, toUV = lm.toUV;
    const gu = u => (u - U0) / cell, gv = v => (v - V0) / cell;
    const zb = new Float32Array(NU * NV).fill(Infinity);
    els.forEach(e => {
      if (e.small) return; const p = e.m.pos, ix = e.m.idx;
      for (let t = 0; t < ix.length; t += 3) {
        const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
        const e1 = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]], e2 = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
        const nz = e1[0] * e2[1] - e1[1] * e2[0], nl = Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], nz);
        if (!nl || Math.abs(nz) / nl < 0.7) continue;
        const A = toUV(p[a], p[a + 1]), B = toUV(p[b], p[b + 1]), C = toUV(p[c], p[c + 1]);
        const x0 = gu(A[0]), y0 = gv(A[1]), x1 = gu(B[0]), y1 = gv(B[1]), x2 = gu(C[0]), y2 = gv(C[1]);
        const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0); if (Math.abs(area) < 1e-9) continue;
        const za = p[a + 2], zb2 = p[b + 2], zc = p[c + 2];
        for (let y = Math.max(0, Math.floor(Math.min(y0, y1, y2))); y <= Math.min(NV - 1, Math.ceil(Math.max(y0, y1, y2))); y++)
          for (let x = Math.max(0, Math.floor(Math.min(x0, x1, x2))); x <= Math.min(NU - 1, Math.ceil(Math.max(x0, x1, x2))); x++) {
            const w0 = ((x1 - x) * (y2 - y) - (x2 - x) * (y1 - y)) / area, w1 = ((x2 - x) * (y0 - y) - (x0 - x) * (y2 - y)) / area, w2 = 1 - w0 - w1;
            if (w0 < -0.02 || w1 < -0.02 || w2 < -0.02) continue;
            const z = w0 * za + w1 * zb2 + w2 * zc, k = x * NV + y; if (z < zb[k]) zb[k] = z;
          }
      }
    });
    // profilo trasversale dell'intradosso alla progressiva u (mediana su 5 colonne: toglie bulloni e piccoli pezzi)
    function row(u) {
      const xc = Math.round(gu(u)); if (xc < 0 || xc >= NU) return null;
      const zr = new Float32Array(NV), col = [];
      for (let y = 0; y < NV; y++) { col.length = 0; for (let x = Math.max(0, xc - 2); x <= Math.min(NU - 1, xc + 2); x++) col.push(zb[x * NV + y]); col.sort((a, b) => a - b); zr[y] = col[Math.floor(col.length / 2)]; }
      return zr;
    }
    // piattabande inferiori: tratti piani più bassi di quanto c'è ai lati, larghi 0,15–1,6 m
    function flanges(u) {
      const zr = row(u); if (!zr) return [];
      const runs = []; let s = 0;
      for (let y = 1; y <= NV; y++) {
        const brk = y === NV || isFinite(zr[y]) !== isFinite(zr[s]) || (isFinite(zr[y]) && Math.abs(zr[y] - zr[y - 1]) > 0.015);
        if (brk) { let zm = Infinity; for (let k = s; k < y; k++) zm = Math.min(zm, zr[k]); runs.push({s, e: y - 1, z: zm}); s = y; }
      }
      const merged = [];
      runs.filter(r => isFinite(r.z)).forEach(r => { const l = merged[merged.length - 1]; if (l && r.s - l.e <= 3 && Math.abs(r.z - l.z) < 0.03) { l.e = r.e; l.z = Math.min(l.z, r.z); } else merged.push({...r}); });
      const out = [];
      merged.forEach(r => {
        const w = (r.e - r.s + 1) * cell; if (w < 0.15 || w > 1.6) return;
        let left = Infinity, right = Infinity;
        for (let k = Math.max(0, r.s - 6); k < r.s; k++) left = Math.min(left, zr[k]);
        for (let k = r.e + 1; k <= Math.min(NV - 1, r.e + 6); k++) right = Math.min(right, zr[k]);
        if (left < r.z + 0.05 || right < r.z + 0.05) return;
        out.push({v: V0 + ((r.s + r.e) / 2) * cell, w, z: r.z});
      });
      return out;
    }
    const cache = new Map();
    // taglio di un elemento con il piano trasversale alla progressiva u: punti (v, z)
    function cutU(e, u) {
      const p = e.m.pos, ix = e.m.idx, out = [], U = new Float64Array(p.length / 3), V = new Float64Array(p.length / 3);
      for (let i = 0; i < U.length; i++) { const w = toUV(p[3 * i], p[3 * i + 1]); U[i] = w[0]; V[i] = w[1]; }
      for (let t = 0; t < ix.length; t += 3) for (let j = 0; j < 3; j++) { const a = ix[t + j], b = ix[t + (j + 1) % 3], da = U[a] - u, db = U[b] - u;
        if ((da <= 0) !== (db <= 0)) { const k = da / (da - db); out.push([V[a] + (V[b] - V[a]) * k, p[3 * a + 2] + (p[3 * b + 2] - p[3 * a + 2]) * k]); } }
      return out;
    }
    /**
     * La piattabanda vera, un elemento alla volta: nel profilo dell'intradosso la piattabanda e i fazzoletti dei controventi
     * saldati a filo sembrano un unico tratto piano, più largo e spostato verso l'interno. Si prende il piatto lungo
     * (almeno 1,5 m lungo l'asse) che passa per u ed è al livello del tratto, e se ne misura il bordo con un taglio trasversale.
     */
    function trueFlange(u, run, web) {
      let best = null;
      // il piatto è lungo e in pendenza: la sua quota minima non è quella della fila, si controlla al taglio
      els.forEach(e => { if (e.small || e.u1 - e.u0 < 1.5 || e.u0 > u - 0.02 || e.u1 < u + 0.02 || e.z0 > run.z + 0.06 || e.z1 < run.z - 0.06) return;
        if (e.v0 > run.v + run.w / 2 + 0.05 || e.v1 < run.v - run.w / 2 - 0.05) return;
        const pts = cutU(e, u); if (pts.length < 2) return; let zmin = Infinity; pts.forEach(q => { if (q[1] < zmin) zmin = q[1]; });
        // larghezza dal taglio intero del piatto (sottile): vale anche con la piattabanda inclinata in senso trasversale
        let lo = Infinity, hi = -Infinity, zmax = -Infinity; pts.forEach(q => { if (q[0] < lo) lo = q[0]; if (q[0] > hi) hi = q[0]; if (q[1] > zmax) zmax = q[1]; });
        const w = hi - lo; if (!(w >= 0.15 && w <= 1.6) || zmax - zmin > 0.15 + 0.12 * w || Math.abs(zmin - run.z) > 0.06) return;
        const c = (lo + hi) / 2, sc = (e.u1 - e.u0) - 2 * Math.abs(c - web); // il piatto più lungo, vicino all'anima
        if (!best || sc > best.sc) best = {v: c, w, sc}; });
      return best;
    }
    /** piattabanda inferiore della trave gi alla progressiva u (la più vicina all'asse dell'anima) */
    function bottomAt(gi, u) {
      const key = gi + ':' + Math.round(u / cell); if (cache.has(key)) return cache.get(key);
      const g = lm.girderAt(gi, u); let best = null;
      flanges(u).forEach(f => { const d = Math.abs(f.v - g.v); if (d < f.w / 2 + 0.3 && (!best || d < Math.abs(best.v - g.v))) best = f; });
      if (best) { const tf = trueFlange(u, best, g.v); if (tf) best = {...best, v: tf.v, w: tf.w}; }
      const r = best ? {v: best.v, w: best.w, z: best.z, web: g.v, top: g.z, missing: false} : {v: g.v, w: g.w, z: NaN, web: g.v, top: g.z, missing: true};
      cache.set(key, r); return r;
    }
    /** appoggio in asse alla piattabanda inferiore della trave gi alla progressiva u: blocco Ls (lungo l'asse) × Bs (trasversale).
     *  Con anime inclinate la piattabanda inferiore non sta sotto quella superiore: il blocco va sotto quella inferiore. */
    function pointBelow(gi, u, Ls = 0.8, Bs = 0.8) {
      let b = bottomAt(gi, u);
      if (b.missing) for (const du of [0.1, -0.1, 0.2, -0.2]) { const q = bottomAt(gi, u + du); if (!q.missing) { b = q; break; } }
      const v = b.missing ? b.web : b.v;
      // piano dell'intradosso della piattabanda nell'intorno (pendenze longitudinale e trasversale)
      const zAt = (uu, vv) => { const x = Math.round(gu(uu)), y = Math.round(gv(vv)); return x < 0 || y < 0 || x >= NU || y >= NV ? NaN : zb[x * NV + y]; };
      const hw = Math.max(cell, (b.w || 0.4) / 2 - 1.5 * cell), z0c = zAt(u, v);
      const fin = (a, c) => isFinite(a) && isFinite(c) && Math.abs(a - c) < 0.2;
      const zvp = zAt(u, v + hw), zvm = zAt(u, v - hw), zup = zAt(u + 0.3, v), zum = zAt(u - 0.3, v);
      const sv = fin(zvp, zvm) ? (zvp - zvm) / (2 * hw) : 0, su = fin(zup, zum) ? (zup - zum) / 0.6 : 0, zc = isFinite(z0c) ? z0c : b.z;
      let tot = 0, ok = 0;
      for (let du = -Ls / 2; du <= Ls / 2 + 1e-9; du += cell) for (let dv = -Bs / 2; dv <= Bs / 2 + 1e-9; dv += cell) {
        const x = Math.round(gu(u + du)), y = Math.round(gv(v + dv)); tot++;
        if (x < 0 || y < 0 || x >= NU || y >= NV) continue;
        if (Math.abs(zb[x * NV + y] - (zc + su * du + sv * dv)) < 0.02) ok++;
      }
      // bulloni (teste, dadi) sotto la piattabanda nell'impronta della sella
      let bolts = 0;
      els.forEach(e => { if (!e.small) return; const uc = (e.u0 + e.u1) / 2, vc = (e.v0 + e.v1) / 2;
        if (Math.abs(uc - u) < Ls / 2 + 0.03 && Math.abs(vc - v) < Bs / 2 + 0.03 && e.z0 < b.z + 0.03 && e.z1 > b.z - 0.2) bolts++; });
      const xy = lm.fromUV(u, v);
      return {gi, u, v, web: b.web, x: xy[0], y: xy[1], z: b.z, bf: {v: b.v, w: b.w}, top: b.top, support: tot ? ok / tot : 0, bolts, missing: b.missing};
    }
    return {bottomAt, pointBelow, flanges};
  }

  /**
   * Appoggi dei conci affiancati: due file per concio, sotto le anime delle travi scelte, in asse ai diaframmi/irrigidimenti.
   * conci: [{u0, u1, ucog}] in ordine lungo l'asse. Lato giunto: a dJ dal giunto. Lato libero: a 'free' m dall'estremità,
   * oppure (free vuoto) simmetrico rispetto al baricentro del concio; concio isolato: a 0,21 L dalle estremità.
   * custom['k:lato'] = progressiva imposta per quella fila (spostamenti a mano).
   */
  function placeSupports(lm, sm, conci, cfg) {
    const gs = cfg.girders, dJ = cfg.dJ != null ? cfg.dJ : 1.5, Ls = cfg.Ls || 0.4, Bs = cfg.Bs || 0.4, out = [];
    const stIn = (gi, c) => lm.stations[gi].map(s => s.u).filter(u => u > c.u0 + 0.2 && u < c.u1 - 0.2);
    const nearest = (arr, u) => arr.reduce((b, x) => b == null || Math.abs(x - u) < Math.abs(b - u) ? x : b, null);
    // fila sugli assi comuni alle travi: costo = distanza dal punto voluto + disallineamento fra le travi
    const snap = (t, c, lo = -Infinity, hi = Infinity) => {
      const cand = []; gs.forEach(gi => stIn(gi, c).forEach(u => { if (u >= lo && u <= hi) cand.push(u); }));
      if (!cand.length) return {u: Math.max(lo, Math.min(hi, t)), snapped: false};
      let best = null, bc = Infinity;
      cand.forEach(u => { let cost = Math.abs(u - t); gs.forEach(gi => { const n = nearest(stIn(gi, c), u); cost += 2 * Math.min(n == null ? 0.5 : Math.abs(n - u), 0.5); }); if (cost < bc) { bc = cost; best = u; } });
      return {u: best, snapped: true};
    };
    conci.forEach((c, k) => {
      const L = c.u1 - c.u0, jl = k > 0, jr = k < conci.length - 1, lines = [null, null], tg = [null, null];
      const fixed = side => cfg.custom && cfg.custom[k + ':' + side] != null ? cfg.custom[k + ':' + side] : null;
      // lato giunto: a dJ dal giunto, mai più vicino (spazio per il giunto di montaggio)
      if (jl) { tg[0] = c.u0 + dJ; lines[0] = fixed(0) != null ? {u: fixed(0)} : snap(tg[0], c, c.u0 + dJ - 0.02, c.ucog - 0.3); }
      if (jr) { tg[1] = c.u1 - dJ; lines[1] = fixed(1) != null ? {u: fixed(1)} : snap(tg[1], c, c.ucog + 0.3, c.u1 - dJ + 0.02); }
      // lato libero: distanza imposta dall'estremità, oppure simmetrico rispetto al baricentro (concio isolato: 0,21 L)
      [0, 1].forEach(side => { if (lines[side]) return;
        const other = lines[1 - side];
        let t = cfg.free > 0 ? (side ? c.u1 - cfg.free : c.u0 + cfg.free) : other ? 2 * c.ucog - other.u : (side ? c.u1 - 0.21 * L : c.u0 + 0.21 * L);
        t = side ? Math.min(c.u1 - 0.3, Math.max(t, c.ucog + 0.3)) : Math.max(c.u0 + 0.3, Math.min(t, c.ucog - 0.3)); tg[side] = t;
        lines[side] = fixed(side) != null ? {u: fixed(side)} : side ? snap(t, c, c.ucog + 0.3) : snap(t, c, -Infinity, c.ucog - 0.3); });
      [0, 1].forEach(side => {
        const t = tg[side], forced = fixed(side), line = lines[side];
        gs.forEach(gi => {
          const st = stIn(gi, c); let u = line.u;
          if (forced == null) { const okJ = x => !(side === 0 && jl && x < c.u0 + dJ - 0.02) && !(side === 1 && jr && x > c.u1 - dJ + 0.02);
            const n = nearest(st.filter(okJ), line.u); if (n != null && Math.abs(n - line.u) < 0.3) u = n; }
          const p = sm.pointBelow(gi, u, Ls, Bs);
          p.near = st.length ? Math.min(...st.map(s => Math.abs(s - u))) : null;
          out.push({...p, k, side, target: t, moved: forced != null});
        });
      });
    });
    return out;
  }

  /**
   * Reazioni degli appoggi di un concio rigido su appoggi di uguale rigidezza: R = a + b·du + c·dv,
   * con ΣR = W e momenti nulli attorno al baricentro (du, dv dal baricentro). Appoggi allineati: si risolve lungo la linea.
   */
  function supportReactions(pts, W, uc, vc) {
    const du = pts.map(p => p.u - uc), dv = pts.map(p => p.v - vc), n = pts.length, S = a => a.reduce((s, x) => s + x, 0);
    const M = [[n, S(du), S(dv)], [S(du), S(du.map(x => x * x)), S(du.map((x, i) => x * dv[i]))], [S(dv), S(du.map((x, i) => x * dv[i])), S(dv.map(x => x * x))]];
    let R = null, misalign = 0;
    const sol = n >= 3 ? solve3(M, [W, 0, 0]) : null;
    if (sol) R = du.map((x, i) => sol[0] + sol[1] * x + sol[2] * dv[i]);
    else { // appoggi su una linea: equilibrio lungo la linea, il baricentro deve stare sulla linea
      const a = pts[0], b = pts[n - 1], ex = b.u - a.u, ey = b.v - a.v, el = Math.hypot(ex, ey) || 1, t = [ex / el, ey / el];
      const ds = pts.map((p, i) => du[i] * t[0] + dv[i] * t[1]), s1 = S(ds), s2 = S(ds.map(x => x * x)), det = n * s2 - s1 * s1;
      R = Math.abs(det) > 1e-9 ? ds.map(x => (W * s2 - W * s1 * x) / det) : pts.map(() => W / n);
      misalign = Math.abs((uc - a.u) * ey - (vc - a.v) * ex) / el;
    }
    return {R, misalign, negative: R.some(r => r < 0)};
  }

  // ------------------------------------------------------------------ SAGOMA ESTERNA (solo contorno)
  /** Proiezione con la sola sagoma esterna: impronta dei pezzi riempita, contorno esterno semplificato. Stesso formato di hiddenLine. */
  function silhouette(meshes, view, res) {
    const f = norm(view.f), r = norm(cross(f, view.up)), up = cross(r, f);
    let n0 = 0; const c0 = [0, 0, 0]; meshes.forEach(m => { for (let i = 0; i < m.pos.length; i += 3) { c0[0] += m.pos[i]; c0[1] += m.pos[i + 1]; c0[2] += m.pos[i + 2]; n0++; } });
    if (n0) { c0[0] /= n0; c0[1] /= n0; c0[2] /= n0; }
    const P0 = [dot(c0, r), dot(c0, up), dot(c0, f)];
    const prjL = (x, y, z) => { x -= c0[0]; y -= c0[1]; z -= c0[2]; return [x * r[0] + y * r[1] + z * r[2], x * up[0] + y * up[1] + z * up[2], x * f[0] + y * f[1] + z * f[2]]; };
    const prj = (x, y, z) => { const q = prjL(x, y, z); return [q[0] + P0[0], q[1] + P0[1], q[2] + P0[2]]; };
    let umin = Infinity, umax = -Infinity, vmin = Infinity, vmax = -Infinity;
    const PP = meshes.map(m => { const q = new Float64Array(m.pos.length); for (let i = 0; i < m.pos.length; i += 3) { const s = prjL(m.pos[i], m.pos[i + 1], m.pos[i + 2]); q[i] = s[0]; q[i + 1] = s[1]; if (s[0] < umin) umin = s[0]; if (s[0] > umax) umax = s[0]; if (s[1] < vmin) vmin = s[1]; if (s[1] > vmax) vmax = s[1]; } return q; });
    const span = Math.max(umax - umin, vmax - vmin, 1e-6), px = span / res;
    const W = Math.ceil((umax - umin) / px) + 5, H = Math.ceil((vmax - vmin) / px) + 5;
    const gx = u => (u - umin) / px + 2, gy = v => (v - vmin) / px + 2;
    let mask = new Uint8Array(W * H);
    const plot = (x, y) => { x = Math.round(x); y = Math.round(y); if (x >= 0 && y >= 0 && x < W && y < H) mask[y * W + x] = 1; };
    const line = (x0, y0, x1, y1) => { const n = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)))); for (let i = 0; i <= n; i++) plot(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n); };
    meshes.forEach((m, mi) => { const q = PP[mi], ix = m.idx;
      for (let t = 0; t < ix.length; t += 3) {
        const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
        const x0 = gx(q[a]), y0 = gy(q[a + 1]), x1 = gx(q[b]), y1 = gy(q[b + 1]), x2 = gx(q[c]), y2 = gy(q[c + 1]);
        line(x0, y0, x1, y1); line(x1, y1, x2, y2); line(x2, y2, x0, y0); // anche le lamiere viste di taglio
        const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0); if (Math.abs(area) < 1e-9) continue;
        for (let y = Math.max(0, Math.floor(Math.min(y0, y1, y2))); y <= Math.min(H - 1, Math.ceil(Math.max(y0, y1, y2))); y++)
          for (let x = Math.max(0, Math.floor(Math.min(x0, x1, x2))); x <= Math.min(W - 1, Math.ceil(Math.max(x0, x1, x2))); x++) {
            const w0 = ((x1 - x) * (y2 - y) - (x2 - x) * (y1 - y)) / area, w1 = ((x2 - x) * (y0 - y) - (x0 - x) * (y2 - y)) / area, w2 = 1 - w0 - w1;
            if (w0 >= -1e-6 && w1 >= -1e-6 && w2 >= -1e-6) mask[y * W + x] = 1;
          }
      } });
    // chiusura morfologica (dilata + erode) per unire fessure di 1-2 pixel
    const morph = (src, val) => { const out = new Uint8Array(W * H); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let v = val ? 0 : 1;
      for (let dy = -1; dy <= 1 && (val ? !v : v); dy++) for (let dx = -1; dx <= 1; dx++) { const X = x + dx, Y = y + dy; const s = X >= 0 && Y >= 0 && X < W && Y < H ? src[Y * W + X] : 0; if (val ? s : !s) { v = val ? 1 : 0; break; } }
      out[y * W + x] = v; } return out; };
    mask = morph(morph(mask, true), false);
    // esterno: riempimento dal bordo; tutto ciò che non è esterno è "pieno" (i fori interni scompaiono)
    const outside = new Uint8Array(W * H), stack = [];
    for (let x = 0; x < W; x++) { stack.push(x, (H - 1) * W + x); } for (let y = 0; y < H; y++) { stack.push(y * W, y * W + W - 1); }
    while (stack.length) { const k = stack.pop(); if (outside[k] || mask[k]) continue; outside[k] = 1; const x = k % W, y = (k - x) / W;
      if (x > 0) stack.push(k - 1); if (x < W - 1) stack.push(k + 1); if (y > 0) stack.push(k - W); if (y < H - 1) stack.push(k + W); }
    const fill = (x, y) => x >= 0 && y >= 0 && x < W && y < H && !outside[y * W + x] ? 1 : 0;
    // marching squares sul contorno del pieno
    const segs = [];
    for (let y = -1; y < H; y++) for (let x = -1; x < W; x++) {
      const a = fill(x, y), b = fill(x + 1, y), c = fill(x + 1, y + 1), d = fill(x, y + 1), code = a | b << 1 | c << 2 | d << 3;
      if (code === 0 || code === 15) continue;
      const T = [x + 0.5, y], Rr = [x + 1, y + 0.5], Bm = [x + 0.5, y + 1], Lf = [x, y + 0.5];
      const S = {1: [[Lf, T]], 2: [[T, Rr]], 3: [[Lf, Rr]], 4: [[Rr, Bm]], 5: [[Lf, T], [Rr, Bm]], 6: [[T, Bm]], 7: [[Lf, Bm]], 8: [[Bm, Lf]], 9: [[Bm, T]], 10: [[T, Rr], [Bm, Lf]], 11: [[Bm, Rr]], 12: [[Rr, Lf]], 13: [[Rr, T]], 14: [[T, Lf]]}[code];
      S.forEach(sg => segs.push(sg));
    }
    // concatena i segmenti in polilinee e le semplifica (Douglas-Peucker, tolleranza 0,8 pixel)
    const key = p => p[0] * 2 + ',' + p[1] * 2, adj = new Map();
    segs.forEach((sg, i) => { [0, 1].forEach(e => { const k = key(sg[e]); if (!adj.has(k)) adj.set(k, []); adj.get(k).push(i); }); });
    const used = new Uint8Array(segs.length), polys = [];
    for (let i = 0; i < segs.length; i++) { if (used[i]) continue; used[i] = 1; const pl = [segs[i][0], segs[i][1]];
      for (const end of [1, 0]) { let guard = 0; while (guard++ < 1e6) { const tip = end ? pl[pl.length - 1] : pl[0]; const nb = (adj.get(key(tip)) || []).find(j => !used[j]); if (nb == null) break; used[nb] = 1;
        const sg = segs[nb], nxt = key(sg[0]) === key(tip) ? sg[1] : sg[0]; if (end) pl.push(nxt); else pl.unshift(nxt); } }
      polys.push(pl); }
    const dp = (pts, tol) => { if (pts.length < 3) return pts; let dm = 0, im = 0; const [ax, ay] = pts[0], [bx, by] = pts[pts.length - 1], L = Math.hypot(bx - ax, by - ay) || 1e-9;
      for (let i = 1; i < pts.length - 1; i++) { const dd = Math.abs((bx - ax) * (ay - pts[i][1]) - (ax - pts[i][0]) * (by - ay)) / L; if (dd > dm) { dm = dd; im = i; } }
      return dm > tol ? dp(pts.slice(0, im + 1), tol).slice(0, -1).concat(dp(pts.slice(im), tol)) : [pts[0], pts[pts.length - 1]]; };
    const toUV = p => [(p[0] - 2) * px + umin + P0[0], (p[1] - 2) * px + vmin + P0[1]];
    const out = [];
    polys.forEach(pl => { if (pl.length < 4) return; const h = Math.floor(pl.length / 2), sp = dp(pl.slice(0, h + 1), 0.8).slice(0, -1).concat(dp(pl.slice(h), 0.8)); for (let i = 1; i < sp.length; i++) { const a = toUV(sp[i - 1]), b = toUV(sp[i]); out.push([a[0], a[1], b[0], b[1]]); } });
    return {segs: out, umin: umin + P0[0], umax: umax + P0[0], vmin: vmin + P0[1], vmax: vmax + P0[1], prj};
  }

  // ------------------------------------------------------------------ CONTORNI PER ELEMENTO (sagoma con elementi dietro)
  /** Prepara gli spigoli saldati di un pezzo con le normali delle facce adiacenti. */
  function edgeNormals(mesh) {
    const p = mesh.pos, ix = mesh.idx, key = new Map(), weld = new Int32Array(p.length / 3);
    for (let i = 0; i < p.length / 3; i++) { const k = Math.round(p[i * 3] * 2e3) + ',' + Math.round(p[i * 3 + 1] * 2e3) + ',' + Math.round(p[i * 3 + 2] * 2e3); let w = key.get(k); if (w === undefined) { w = i; key.set(k, i); } weld[i] = w; }
    const edges = new Map();
    for (let t = 0; t < ix.length; t += 3) {
      const a = weld[ix[t]], b = weld[ix[t + 1]], c = weld[ix[t + 2]]; if (a === b || b === c || a === c) continue;
      const A = [p[a * 3], p[a * 3 + 1], p[a * 3 + 2]], B = [p[b * 3], p[b * 3 + 1], p[b * 3 + 2]], C = [p[c * 3], p[c * 3 + 1], p[c * 3 + 2]];
      const n = norm(cross([B[0] - A[0], B[1] - A[1], B[2] - A[2]], [C[0] - A[0], C[1] - A[1], C[2] - A[2]]));
      for (const [u, v] of [[a, b], [b, c], [c, a]]) { const k = u < v ? u * 4194304 + v : v * 4194304 + u; const e = edges.get(k); if (e) e.push(n); else edges.set(k, [n]); }
    }
    const out = []; edges.forEach((ns, k) => { const u = Math.floor(k / 4194304), v = k % 4194304; out.push({s: [p[u * 3], p[u * 3 + 1], p[u * 3 + 2], p[v * 3], p[v * 3 + 1], p[v * 3 + 2]], ns}); });
    return out;
  }
  /** Spigoli di contorno di un pezzo per una direzione di vista: bordo tra facce rivolte all'osservatore e facce non rivolte. */
  function contourEdges(en, f) {
    const out = [];
    en.forEach(e => { if (e.ns.length !== 2) { if (e.ns.some(n => dot(n, f) < -1e-3)) out.push(e.s); return; }
      const a = dot(e.ns[0], f) < -1e-3, b = dot(e.ns[1], f) < -1e-3; if (a !== b) out.push(e.s); });
    return out;
  }
  /** Toglie i frammenti di contorno: concatena i segmenti che si toccano e scarta le catene più corte di minLen (m). */
  function dropShort(segs, minLen, tol) {
    const key = (u, v) => Math.round(u / tol) + ',' + Math.round(v / tol), par = segs.map((_, i) => i), at = new Map();
    const find = i => { while (par[i] !== i) { par[i] = par[par[i]]; i = par[i]; } return i; };
    segs.forEach((sg, i) => [key(sg[0], sg[1]), key(sg[2], sg[3])].forEach(k => { const j = at.get(k); if (j === undefined) at.set(k, i); else par[find(i)] = find(j); }));
    const len = new Map(); segs.forEach((sg, i) => { const r = find(i); len.set(r, (len.get(r) || 0) + Math.hypot(sg[2] - sg[0], sg[3] - sg[1])); });
    return segs.filter((_, i) => len.get(find(i)) >= minLen);
  }

  /** Pezzi minuti da escludere dalla sagoma: bulloni, pioli, rondelle (due lati sotto 6 cm e lunghezza sotto 40 cm). */
  function isMinute(m) {
    if (m.bolt) return true;
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < m.pos.length; i += 3) for (let d = 0; d < 3; d++) { const v = m.pos[i + d]; if (v < lo[d]) lo[d] = v; if (v > hi[d]) hi[d] = v; }
    const s = [0, 1, 2].map(d => hi[d] - lo[d]).sort((a, b) => a - b);
    return s[1] < 0.06 && s[2] < 0.4;
  }

  // ------------------------------------------------------------------ VERIFICA GOLFARE EN 1993-1-8 (stesse formule del foglio MET-044_Calcolo_golfari)
  // acciaio: fy, fu per t<=40 mm, fy, fu per t>40 mm, beta_w (prospetto 4.1)
  const STEELS = {S235: [235, 360, 215, 360, 0.8], S275: [275, 430, 255, 410, 0.85], S355: [355, 510, 335, 470, 0.9], S420: [420, 520, 390, 520, 1.0], S460: [460, 540, 430, 540, 1.0]};
  const LUG_GEO_DEFAULT = {rot: false, vside: false, hv: 30, holeAuto: false, gap: 5, L: 250, t: 20, d: 40, d0: 50, R: 75, ev: 76, as: 7, n: 2, mat: 'S355', gM0: 1.05, gM2: 1.25, gM6: 1.0, gtot: 2, pOut: 0.1, bw: 0, prep: 'fillet', bev: 45, root: 0};
  /** g: geometria in mm e materiale; F: {FEk kN (tiro caratteristico), aV gradi (fune sull'orizzontale), aH gradi (fune rispetto al piano del golfare)} */
  function lugCheck(g, F) {
    const st = STEELS[g.mat] || STEELS.S355, t = g.t, L = g.L, d = g.d, d0 = g.d0, ev = g.ev, as = g.as, n = g.n;
    const fy = t <= 40 ? st[0] : st[2], fu = t <= 40 ? st[1] : st[3], bw = g.bw > 0 ? g.bw : st[4], E = 210000;
    const a = Math.max(1e-6, g.R - 0.5 * d0), c = a, rad = x => x * Math.PI / 180; // foro più grande della piastra: verifica non soddisfatta
    const FEk = F.FEk, FEd = g.gtot * FEk, Hs = FEd * g.pOut;
    const VEd = FEd * Math.sin(rad(F.aV)), HEd = FEd * Math.cos(rad(F.aV)), Hx = HEd * Math.cos(rad(F.aH)), Hy = HEd * Math.sin(rad(F.aH)) + Hs;
    const it = [];
    const push = (key, label, ed, rd, unit) => it.push({key, label, ed, rd, unit, r: ed / rd});
    // §3.13.1 geometria (tipo A)
    push('a', 'Distanza bordo foro a (§3.13.1)', FEd * 1000 * g.gM0 / (2 * t * fy) + 2 * d0 / 3, a, 'mm');
    push('c', 'Distanza bordo foro c (§3.13.1)', FEd * 1000 * g.gM0 / (2 * t * fy) + d0 / 3, c, 'mm');
    // §3.13.2 rifollamento
    push('fb', 'Rifollamento SLU (§3.13.2)', FEd, 1.5 * t * d * fy / g.gM0 / 1000, 'kN');
    push('fbs', 'Rifollamento SLE (§3.13.2)', FEk, 0.6 * t * d * fy / g.gM6 / 1000, 'kN');
    // pressione di contatto (§3.13.2): non richiesta, tolta
    // sezione 1-1: taglio
    push('v11', 'Taglio sezione 1-1', FEd, 2 * t * a * (fy / Math.sqrt(3)) / g.gM0 / 1000, 'kN');
    // sezione 2-2: Von Mises
    const A = L * t, Wy = t * L * L / 6, Wx = L * t * t / 6, My = Hx * ev / 1000, Mx = Hy * ev / 1000;
    const sig = VEd * 1000 / A + My * 1e6 / Wy + Mx * 1e6 / Wx, tau = Hx * 1000 / A + Hy * 1000 / A;
    push('s22', 'Von Mises sezione 2-2', Math.sqrt(sig * sig + 3 * tau * tau), fy / g.gM0, 'MPa');
    // giunto a doppio cianfrino a V (K) a piena penetrazione: resistenza pari a quella della parte più debole (§4.7.1)
    if (g.prep === 'K') { const s22 = it[it.length - 1]; push('w', 'Saldatura piena penetrazione K (§4.7.1)', s22.ed, s22.rd, 'MPa');
      return {fy, fu, bw, a, FEk, FEd, VEd, Hx, Hy, items: it, max: Math.max(...it.map(x => x.r))}; }
    // saldature §4.5.3.3
    const As = L * as * n, Wys = as * L * L * n / 6, Wxs = L * as * t / 2 * n, k = n * as;
    const fn = (VEd * 1000 / As + My * 1e6 / Wys + Mx * 1e6 / Wxs) * k, ftx = Hx * 1000 / As * k, fty = Hy * 1000 / As * k;
    push('w', 'Saldature (§4.5.3.3)', Math.hypot(fn, ftx, fty), fu / Math.sqrt(3) / (bw * g.gM2) * k, 'N/mm');
    return {fy, fu, bw, a, FEk, FEd, VEd, Hx, Hy, items: it, max: Math.max(...it.map(x => x.r))};
  }

  // ------------------------------------------------------------------ DISEGNO D'OFFICINA DEL GOLFARE (piastra con foro, saldata a cordoni d'angolo)
  /** g: geometria in mm {L, t, R, ev, d, d0, as, n, mat}; info: {name, project, count, ecMax, shackle} */
  function buildLugShop(g, info = {}) {
    const L = g.L, t = g.t, R = g.R, ev = g.ev, d0 = g.d0, H = ev + R, K = g.prep === 'K', root = Math.min(t, Math.max(0, g.root || 0)), bev = Math.min(80, Math.max(15, g.bev || 45));
    const hK = K ? (t - root) / 2 * Math.tan(bev * Math.PI / 180) : 0, z = K ? 0 : g.as * Math.SQRT2;
    const sh = g.sh && g.sh.C ? g.sh : null, thS = (g.theta || 0) * Math.PI / 180, hv = g.vside ? Math.max(0, Math.min(+g.hv || 0, ev)) : 0;
    const Htot = sh ? Math.max(H, ev + (sh.C + sh.D) * Math.cos(thS)) : H, Wtot = sh ? Math.max(L, 2 * ((sh.C + sh.D) * Math.sin(thS) + sh.D)) : L;
    const S = [1, 2, 2.5, 5, 10].find(s => (Wtot + 90) / s <= 270 && (Htot + 60) / s <= 150 && (Math.max(t + 2 * z, sh ? sh.E + 2 * sh.D : 0) + 20) / s <= 100) || 10, k = 1 / S;
    const P = [];
    const Ln = (a, b, layer, w) => P.push({t: 'line', a, b, layer: layer || 'CONTORNI', w: w || 0.35});
    const T = (p, txt, size, layer, align) => P.push({t: 'text', p, txt: String(txt), s: (size || 2.5) * 1.3, layer: layer || 'TESTI', align: align || 'left'});
    const Ci = (c, r, layer, w) => P.push({t: 'circle', c, r, layer: layer || 'CONTORNI', w: w || 0.35});
    const Arc = (c, r, a0, a1, layer, w) => P.push({t: 'arc', c, r, a0, a1, layer: layer || 'CONTORNI', w: w || 0.35});
    const rect = (x, y, w, h, layer, wt) => { Ln([x, y], [x + w, y], layer, wt); Ln([x + w, y], [x + w, y + h], layer, wt); Ln([x + w, y + h], [x, y + h], layer, wt); Ln([x, y + h], [x, y], layer, wt); };
    const dash = (a, b, layer, w, on = 3, off = 1.5) => { const ly = layer || 'ASSI'; P.push({t: 'pline', pts: [a, b], layer: ly, w: w || 0.13, ltype: ly === 'ASSI' ? null : 'NASCOSTA'}); }; // un'unica polilinea tratteggiata
    const axis = (a, b) => dash(a, b, 'ASSI', 0.15, 6, 1.5);
    const tick = (p, ang) => { const c = Math.cos(ang), s = Math.sin(ang), q = 1.2; Ln([p[0] - q * (c + s), p[1] - q * (s - c)], [p[0] + q * (c + s), p[1] + q * (s - c)], 'QUOTE', 0.25); };
    const hd = (xa, xb, y, yref, txt) => dimOf(P, {a: [xa, yref], b: [xb, yref], d: [xb, y], ang: 0, txt}, () => { Ln([xa, yref], [xa, y - 1.5 * Math.sign(y - yref)], 'QUOTE', 0.15); Ln([xb, yref], [xb, y - 1.5 * Math.sign(y - yref)], 'QUOTE', 0.15); Ln([xa - 2, y], [xb + 2, y], 'QUOTE', 0.2); tick([xa, y], Math.PI / 4); tick([xb, y], Math.PI / 4); T([(xa + xb) / 2, y + 2], txt, 2.6, 'QUOTE', 'center'); });
    const vd = (ya, yb, x, xref, txt) => dimOf(P, {a: [xref, ya], b: [xref, yb], d: [x, yb], ang: 90, txt}, () => { Ln([xref, ya], [x - 1.5 * Math.sign(x - xref), ya], 'QUOTE', 0.15); Ln([xref, yb], [x - 1.5 * Math.sign(x - xref), yb], 'QUOTE', 0.15); Ln([x, ya - 2], [x, yb + 2], 'QUOTE', 0.2); tick([x, ya], Math.PI / 4); tick([x, yb], Math.PI / 4); T([x - 1.5, (ya + yb) / 2], txt, 2.6, 'QUOTE', 'right'); });
    rect(5, 5, 410, 287, 'CORNICE', 0.5);
    // ---- prospetto
    const RF = [12, 112, 290, 175]; rect(...RF, 'CORNICE', 0.18);
    T([RF[0] + 3, RF[1] + RF[3] - 5], `PROSPETTO   1:${S}`, 2.8);
    const ox = RF[0] + RF[2] / 2 + 10, oy = RF[1] + 30, m = (x, y) => [ox + x * k, oy + y * k];
    const C = [0, ev];
    // tangenti dagli spigoli di base alla circonferenza
    const tang = s => { const Px = s * L / 2, dx = Px - C[0], dy = hv - C[1], D = Math.hypot(dx, dy);
      if (D <= R) { const yy = ev - Math.sqrt(Math.max(0, R * R - (L / 2) ** 2)); return {p: [Px, yy], a: Math.atan2(yy - ev, Px) * 180 / Math.PI}; }
      const phi = Math.atan2(dy, dx), be = Math.acos(R / D), c1 = phi + be, c2 = phi - be;
      const p1 = [C[0] + R * Math.cos(c1), C[1] + R * Math.sin(c1)], p2 = [C[0] + R * Math.cos(c2), C[1] + R * Math.sin(c2)];
      const pick = s * p1[0] > s * p2[0] ? [p1, c1] : [p2, c2]; return {p: pick[0], a: pick[1] * 180 / Math.PI}; };
    const tr = tang(1), tl = tang(-1);
    Ln(m(-L / 2, 0), m(L / 2, 0), 'CONTORNI', 0.5);
    if (hv > 0) { Ln(m(L / 2, 0), m(L / 2, hv), 'CONTORNI', 0.5); Ln(m(-L / 2, 0), m(-L / 2, hv), 'CONTORNI', 0.5); }
    Ln(m(L / 2, hv), m(...tr.p), 'CONTORNI', 0.5); Ln(m(-L / 2, hv), m(...tl.p), 'CONTORNI', 0.5);
    if (hv > 0) { const xq = m(L / 2, 0)[0] + 10; Ln([xq, oy - 2], [xq, m(0, hv)[1] + 2], 'QUOTE', 0.2); tick([xq, oy], Math.PI / 4); tick([xq, m(0, hv)[1]], Math.PI / 4); T([xq + 1.5, (oy + m(0, hv)[1]) / 2], nf(hv, 0), 2.4, 'QUOTE'); }
    let a0 = tr.a, a1 = tl.a; while (a1 < a0) a1 += 360; Arc(m(...C), R * k, a0, a1, 'CONTORNI', 0.5);
    Ci(m(...C), d0 / 2 * k, 'CONTORNI', 0.5);
    axis(m(-R - 12, ev), m(R + 12, ev)); axis(m(0, -10), m(0, H + 12));
    if (sh) { // grillo visto di taglio, inclinato come la fune (linee sottili tratteggiate)
      const ux = Math.sin(thS), uy = Math.cos(thS), pp = (r, w) => m(r * ux + w * uy, ev + r * uy - w * ux), hw = sh.D / 2, rb = sh.C + sh.D / 2;
      dash(pp(0, -hw), pp(rb, -hw), 'FUNI', 0.25, 2, 1); dash(pp(0, hw), pp(rb, hw), 'FUNI', 0.25, 2, 1);
      P.push({t: 'circle', c: pp(rb, 0), r: sh.D / 2 * k, layer: 'FUNI', w: 0.25}); P.push({t: 'circle', c: pp(0, 0), r: (sh.B / 2 + sh.D * 0.45) * k, layer: 'FUNI', w: 0.25});
      const gp = sh.C - R; Ln(pp(R, 0), pp(sh.C, 0), gp > 0 ? 'QUOTE' : 'BARICENTRO', 0.6);
      const lp = pp((R + sh.C) / 2, 0), dl = thS >= 0 ? -1 : 1, e2 = [lp[0] + dl * 22, lp[1] + 4]; Ln(lp, e2, 'QUOTE', 0.15); Ln(e2, [e2[0] + dl * 26, e2[1]], 'QUOTE', 0.15);
      T([e2[0] + dl * 1, e2[1] + 2], `spazio fune ${nf(gp, 0)}`, 2.3, gp > 0 ? 'QUOTE' : 'BARICENTRO', dl < 0 ? 'right' : 'left'); T([e2[0] + dl * 1, e2[1] - 3.5], sh.name || 'grillo', 1.9, 'FUNI', dl < 0 ? 'right' : 'left');
    }
    // saldature in prospetto (cordoni alla base)
    if (K) { Ln(m(-L / 2, hK), m(L / 2, hK), 'CONTORNI', 0.3); T(m(L / 2 + 4, 3), 'K', 2.4, 'QUOTE'); }
    else { Ln(m(-L / 2 - z, 0), m(L / 2 + z, 0), 'CONTORNI', 0.25); T(m(L / 2 + z + 4, -3 * S), `a${nf(g.as, 0)}`, 2.4, 'QUOTE'); }
    // quote
    hd(m(-L / 2, 0)[0], m(L / 2, 0)[0], oy - 14, oy - 1, `L = ${nf(L, 0)}`);
    vd(oy, m(0, ev)[1], m(-L / 2, 0)[0] - 10, m(-R, ev)[0] - 2, `ev = ${nf(ev, 0)}`);
    vd(oy, m(0, H)[1], m(-L / 2, 0)[0] - 24, m(0, H)[0] - 2, `H = ${nf(H, 0)}`);
    { const an = Math.PI / 4, pa = m(C[0] + R * Math.cos(an), C[1] + R * Math.sin(an)), pc = m(...C), pe = [pa[0] + 10, pa[1] + 10];
      Ln(pc, pa, 'QUOTE', 0.2); Ln(pa, pe, 'QUOTE', 0.2); Ln(pe, [pe[0] + 14, pe[1]], 'QUOTE', 0.2); T([pe[0] + 1, pe[1] + 2], `R ${nf(R, 0)}`, 2.6, 'QUOTE'); }
    { const an = -Math.PI * 0.8, pa = m(C[0] + d0 / 2 * Math.cos(an), C[1] + d0 / 2 * Math.sin(an)), pe = [pa[0] - 22, pa[1] - 8];
      Ln(pa, pe, 'QUOTE', 0.2); Ln(pe, [pe[0] - 22, pe[1]], 'QUOTE', 0.2); T([pe[0] - 21, pe[1] + 2], `Ø ${nf(d0, 1)} foro`, 2.6, 'QUOTE'); }
    // ---- dettaglio del cianfrino (in alto a sinistra nel riquadro del prospetto)
    if (K) {
      const box = [RF[0] + 4, RF[1] + RF[3] - 70, 84, 58], hh = hK + Math.max(12, t * 0.6);
      const SD = [5, 4, 3, 2, 1, 0.5, 0.4, 0.25, 0.2].find(f => (t + 24) * f <= box[2] - 8 && (hh + 10) * f + 16 <= box[3] - 6) || 0.2;
      const dx0 = box[0] + box[2] / 2, dy0 = box[1] + 12, dm = (x, y) => [dx0 + x * SD, dy0 + y * SD];
      T([box[0] + 1, box[1] + box[3] - 2], `DETTAGLIO CIANFRINO   ${SD >= 1 ? SD + ':1' : '1:' + Math.round(1 / SD)}`, 2.4);
      // piastra tagliata in alto (linea di interruzione a zig-zag)
      Ln(dm(-t / 2, hh), dm(-t / 6, hh + 1.2), 'CONTORNI', 0.2); Ln(dm(-t / 6, hh + 1.2), dm(t / 6, hh - 1.2), 'CONTORNI', 0.2); Ln(dm(t / 6, hh - 1.2), dm(t / 2, hh), 'CONTORNI', 0.2);
      [[-t / 2, hh], [-t / 2, hK], [-root / 2, 0]].reduce((a, q) => { Ln(dm(...a), dm(...q), 'CONTORNI', 0.5); return q; });
      [[t / 2, hh], [t / 2, hK], [root / 2, 0]].reduce((a, q) => { Ln(dm(...a), dm(...q), 'CONTORNI', 0.5); return q; });
      if (root > 0) Ln(dm(-root / 2, 0), dm(root / 2, 0), 'CONTORNI', 0.5);
      Ln(dm(-t / 2 - 10, 0), dm(t / 2 + 10, 0), 'CONTORNI', 0.5); T(dm(t / 2 + 3, -4), 'piattabanda', 2.0);
      dash(dm(-t / 2, hK), dm(-t / 2, 0), 'CONTORNI', 0.12, 1.5, 1); dash(dm(t / 2, hK), dm(t / 2, 0), 'CONTORNI', 0.12, 1.5, 1);
      // quote: t, altezza del cianfrino, angolo, spalla
      hd(dm(-t / 2, hh)[0], dm(t / 2, hh)[0], dm(0, hh)[1] + 7, dm(0, hh)[1] + 2, `t = ${nf(t, 0)}`);
      vd(dm(0, 0)[1], dm(0, hK)[1], dm(-t / 2, 0)[0] - 7, dm(-t / 2, 0)[0] - 1, nf(hK, 1));
      T([dm(t / 2, hK)[0] + 2, dm(t / 2, hK)[1] - 4], `${nf(bev, 0)}°`, 2.4, 'QUOTE');
      { const a1 = dm(t / 2, hK), r1 = 6; Arc(dm(t / 2, hK), r1, 180 + bev, 270, 'QUOTE', 0.2); }
      T([dx0, box[1] + 3], `c = ${nf(root, 0)} mm · piena penetrazione`, 2.0, 'QUOTE', 'center');
    }
    // ---- vista laterale
    const RS = [304, 112, 104, 175]; rect(...RS, 'CORNICE', 0.18);
    T([RS[0] + 3, RS[1] + RS[3] - 5], `VISTA LATERALE   1:${S}`, 2.8);
    const sx = RS[0] + RS[2] / 2, sm = (x, y) => [sx + x * k, oy + y * k];
    if (K) { const pts = [[-t / 2, H], [t / 2, H], [t / 2, hK], [root / 2, 0], [-root / 2, 0], [-t / 2, hK]]; pts.forEach((q, i) => { const r2 = pts[(i + 1) % pts.length]; if (!(i === 3 && root === 0)) Ln(sm(...q), sm(...r2), 'CONTORNI', 0.5); }); }
    else rect(sm(-t / 2, 0)[0], oy, t * k, H * k, 'CONTORNI', 0.5);
    dash(sm(-t / 2, ev - d0 / 2), sm(t / 2, ev - d0 / 2), 'CONTORNI', 0.2); dash(sm(-t / 2, ev + d0 / 2), sm(t / 2, ev + d0 / 2), 'CONTORNI', 0.2);
    axis(sm(-t / 2 - 8, ev), sm(t / 2 + 8, ev)); axis(sm(0, -8), sm(0, H + 10));
    Ln(sm(-t / 2 - z - 25, 0), sm(t / 2 + z + 25, 0), 'CONTORNI', 0.35); T(sm(t / 2 + z + 2, -10), 'piattabanda', 2.0, 'TESTI');
    if (K) [-1, 1].forEach(s => { // cianfrino riempito, con raccordo di sovrametallo
      const a = sm(s * t / 2, hK), b = sm(s * root / 2, 0), c = sm(s * (t / 2 + hK * 0.35), 0); Ln(a, c, 'CONTORNI', 0.35);
      for (let f = 0.15; f < 1; f += 0.15) { const y = hK * f, x0 = root / 2 + (t - root) / 2 * f, x1 = t / 2 + hK * 0.35 * (1 - f); Ln(sm(s * x0, y), sm(s * x1, y), 'CONTORNI', 0.1); } });
    else [-1, 1].forEach(s => { if (g.n < 2 && s < 0) return; const a = sm(s * t / 2, z), b = sm(s * (t / 2 + z), 0), c = sm(s * t / 2, 0); Ln(a, b, 'CONTORNI', 0.35); Ln(b, c, 'CONTORNI', 0.35); Ln(c, a, 'CONTORNI', 0.35); });
    if (sh) { const xa = sh.A / 2 + sh.D / 2, xe = sh.E / 2 + sh.D / 2, yb = ev + sh.C - sh.E / 2;
      [-1, 1].forEach(q => dash(sm(q * xa, ev), sm(q * xe, yb), 'FUNI', 0.25, 2, 1));
      for (let a = 0; a < 180; a += 12) { const a0 = a * Math.PI / 180, a1 = Math.min(180, a + 12) * Math.PI / 180; Ln(sm(xe * Math.cos(a0), yb + xe * Math.sin(a0)), sm(xe * Math.cos(a1), yb + xe * Math.sin(a1)), 'FUNI', 0.25); }
      Ln(sm(-xa - sh.D, ev), sm(xa + sh.D, ev), 'FUNI', 0.25); }
    hd(sm(-t / 2, 0)[0], sm(t / 2, 0)[0], m(0, H)[1] + 8, m(0, H)[1] + 1, `t = ${nf(t, 0)}`);
    if (K) { const p = sm(t / 2, hK * 0.5), e = [p[0] + 12, p[1] + 16]; Ln(p, e, 'QUOTE', 0.2); Ln(e, [e[0] + 30, e[1]], 'QUOTE', 0.2); T([e[0] + 1, e[1] + 2], `K  ${nf(bev, 0)}°  c ${nf(root, 0)}`, 2.4, 'QUOTE'); T([e[0] + 1, e[1] - 3.5], 'piena penetrazione', 2.0, 'QUOTE');
      vd(oy, sm(0, hK)[1], sm(-t / 2, 0)[0] - 8, sm(-t / 2, 0)[0] - 1, nf(hK, 0)); }
    else { const p = sm(t / 2 + z * 0.4, z * 0.4), e = [p[0] + 12, p[1] + 14]; Ln(p, e, 'QUOTE', 0.2); Ln(e, [e[0] + 18, e[1]], 'QUOTE', 0.2); T([e[0] + 1, e[1] + 2], `a = ${nf(g.as, 0)}${g.n >= 2 ? '  2 lati' : ''}`, 2.4, 'QUOTE'); }
    // ---- pianta
    const RP = [12, 50, 290, 60]; rect(...RP, 'CORNICE', 0.18);
    T([RP[0] + 3, RP[1] + RP[3] - 5], `PIANTA   1:${S}`, 2.8);
    const py = RP[1] + RP[3] / 2 - 4, pm = (x, y) => [ox + x * k, py + y * k];
    rect(pm(-L / 2, -t / 2)[0], pm(0, -t / 2)[1], L * k, t * k, 'CONTORNI', 0.5);
    if (false) [-1, 1].forEach(s => { if (g.n < 2 && s < 0) return; Ln(pm(-L / 2, s * (t / 2 + z)), pm(L / 2, s * (t / 2 + z)), 'CONTORNI', 0.25); for (let x = -L / 2; x <= L / 2 + 0.1; x += Math.max(4 * S, L / 40)) Ln(pm(x, s * t / 2), pm(x, s * (t / 2 + z)), 'CONTORNI', 0.12); });
    axis(pm(-L / 2 - 10, 0), pm(L / 2 + 10, 0)); axis(pm(0, -t / 2 - 10), pm(0, t / 2 + 10));
    dash(pm(-d0 / 2, -t / 2), pm(-d0 / 2, t / 2), 'CONTORNI', 0.2); dash(pm(d0 / 2, -t / 2), pm(d0 / 2, t / 2), 'CONTORNI', 0.2);
    // ---- note
    const RN = [304, 50, 104, 60]; rect(...RN, 'CORNICE', 0.18);
    let ny = RN[1] + RN[3] - 6; const note = (txt, sz) => { T([RN[0] + 3, ny], txt, sz || 2.1); ny -= (sz || 2.1) * 1.3 + 2; };
    note('NOTE', 2.6);
    note(`Materiale: acciaio ${g.mat}, lamiera sp. ${nf(t, 0)} mm`);
    note(`Foro Ø ${nf(d0, 1)} mm per perno Ø ${nf(g.d, 1)} mm${info.shackle ? ' (' + info.shackle + ')' : ''}`); if (g.holeAuto) note('Foro dimensionato sul grillo maggiore');
    if (K) note(`Doppio cianfrino a V (K) ${nf(bev, 0)}°, spalla c = ${nf(root, 0)} mm, piena penetrazione`);
    else note(`Saldatura a cordone d'angolo a = ${nf(g.as, 0)} mm`);
    if (info.count) note(`Quantità: ${info.count} pezzi`);
    note('Quote in mm');
    // ---- cartiglio
    cartWSC(P, `Golfare di sollevamento - ${info.name || ''}`, [`Piastra ${nf(L, 0)} × ${nf(H, 0)} × ${nf(t, 0)} mm · ${g.mat} · foro Ø ${nf(d0, 0)} · scala 1:${S}`]);
    return {prims: P, scale: S};
  }

  // ------------------------------------------------------------------ DISEGNO DI POSIZIONAMENTO DEI GOLFARI (pianta + sezioni)
  /**
   * d = {meshes (rel. ref, solo il corpo di riferimento), ref, ax, cog (ass.), lugs:[{n, x, y, z, gv, gw}] (gv/gw: asse e larghezza piattabanda, m, nel riferimento di ax),
   *      refLabel, name, project, geo:{L, t, ev, R} (mm)}
   */
  function buildLugLayout(d) {
    const ax = d.ax, pv = [-ax[1], ax[0]], c0 = d.cog;
    const toL = (x, y, z) => { const dx = x - c0[0], dy = y - c0[1]; return [dx * ax[0] + dy * ax[1], dx * pv[0] + dy * pv[1], z - c0[2]]; };
    const local = d.meshes.filter(m => !isMinute(m)).map(m => { const q = new Float64Array(m.pos.length); for (let i = 0; i < q.length; i += 3) { const s = toL(m.pos[i] + d.ref[0], m.pos[i + 1] + d.ref[1], m.pos[i + 2] + d.ref[2]); q[i] = s[0]; q[i + 1] = s[1]; q[i + 2] = s[2]; } return {pos: q, idx: m.idx}; });
    const ctx = d.ctxMeshes ? d.ctxMeshes.filter(m => !isMinute(m)).map(m => { const q = new Float64Array(m.pos.length); for (let i = 0; i < q.length; i += 3) { const s2 = toL(m.pos[i] + d.ref[0], m.pos[i + 1] + d.ref[1], m.pos[i + 2] + d.ref[2]); q[i] = s2[0]; q[i + 1] = s2[1]; q[i + 2] = s2[2]; } return {pos: q, idx: m.idx}; }) : null;
    const all = ctx || local;
    let U0 = Infinity, U1 = -Infinity; local.forEach(m => { for (let i = 0; i < m.pos.length; i += 3) { if (m.pos[i] < U0) U0 = m.pos[i]; if (m.pos[i] > U1) U1 = m.pos[i]; } });
    const g = d.geo, Lp = g.L / 1000, tp = g.t / 1000, Hp = (g.ev + g.R) / 1000;
    const lugs = d.lugs.map(l => ({...l, L: toL(l.x, l.y, l.z)})).sort((a, b) => a.L[0] - b.L[0]);
    // bordi reali della piattabanda sotto ogni golfare: dal taglio della geometria alla progressiva del golfare
    lugs.forEach(l => { if (l.exact != null) return; let lo = Infinity, hi = -Infinity;
      all.forEach(m => cutLines(m, 0, l.L[0] - 0.12).forEach(sg => sg.forEach(q => { if (Math.abs(q[2] - l.L[2]) < 0.08 && Math.abs(q[1] - l.gv) < l.gw / 2 + 0.25) { lo = Math.min(lo, q[1]); hi = Math.max(hi, q[1]); } })));
      if (isFinite(lo) && hi - lo > 0.1 && l.L[1] > lo && l.L[1] < hi) { l.gw = hi - lo; l.gv = (hi + lo) / 2; l.web = l.web ?? null; } });
    const P = [];
    const Ln = (a, b, layer, w) => P.push({t: 'line', a, b, layer: layer || 'CONTORNI', w: w || 0.25});
    const T = (p, txt, size, layer, align) => P.push({t: 'text', p, txt: String(txt), s: (size || 2.5) * 1.4, layer: layer || 'TESTI', align: align || 'left'});
    const rect = (x, y, w, h, layer, wt) => { Ln([x, y], [x + w, y], layer, wt); Ln([x + w, y], [x + w, y + h], layer, wt); Ln([x + w, y + h], [x, y + h], layer, wt); Ln([x, y + h], [x, y], layer, wt); };
    const dashed = (a, b, layer) => { const ly = layer || 'ASSI'; P.push({t: 'pline', pts: [a, b], layer: ly, w: 0.13, ltype: ly === 'ASSI' ? null : 'NASCOSTA'}); }; // un'unica polilinea tratteggiata
    const tick = p => Ln([p[0] - 1, p[1] - 1], [p[0] + 1, p[1] + 1], 'QUOTE', 0.3);
    // quote nello stile WSC: disegnate da dimPrims (PDF) e scritte come DIMENSION (DXF)
    const hd = (xa, xb, y, txt, ya, yb) => dimOf(P, {a: [xa, ya != null ? ya : y], b: [xb, yb != null ? yb : y], d: [xb, y], ang: 0, txt}, () => {});
    const vd = (ya, yb, x, txt, xa, xb) => dimOf(P, {a: [xa != null ? xa : x, ya], b: [xb != null ? xb : x, yb], d: [x, yb], ang: 90, txt}, () => {});
    // linee tratteggiate e tratto-punto: un'unica polilinea con il tipo di linea del layer (assi: TRATTOPUNTO; interruzioni: DIVIDI2)
    const PL = (pts, layer, w, closed) => P.push({t: 'pline', pts, layer, w: w || 0.15, closed: !!closed});
    const HT = (paths) => P.push({t: 'hatch', paths, layer: 'RETINO'});
    // titolo della vista (Arial 3 mm) e scala (romans 2,5 mm) come nel riferimento; y = linea di base del titolo
    const title = (x, y, txt, S, extra) => { P.push({t: 'text', p: [x, y + 1.44], txt: txt.toUpperCase(), s: 3 / 0.75, layer: 'TITOLI', role: 'titolo', align: 'left'});
      P.push({t: 'text', p: [x, y - 4.06 + 1.2], txt: `SCALA 1:${S}`, s: 2.5 / 0.75, layer: 'SCALA', role: 'scala', align: 'left'});
      if (extra) P.push({t: 'text', p: [x, y - 8.36 + 1.2], txt: extra, s: 2.5 / 0.75, layer: 'SCALA', role: 'scala', align: 'left'}); };
    const mm = v => String(Math.round(Math.abs(v) * 1000)); // mm interi, senza separatore delle migliaia
    const pick = x => SCALES.find(s => s >= x) || 5000;
    rect(5, 5, 410, 287, 'CORNICE', 0.5);
    // ---- pianta
    const RP = [12, 157, 396, 135]; Ln([5, 157], [413, 157], 'CORNICE', 0.18); const VIEWS_L = []; // pianta senza riquadro, separata dalle sezioni da una linea
    const PLAN = {f: [0, 0, -1], up: [0, 1, 0]};
    const h0 = hiddenLine(all, all.map(m => contourEdges(edgeNormals(m), norm(PLAN.f))), PLAN, 1600), HP = {...h0, segs: dropShort(h0.segs, 0.3, 0.01)};
    // con riferimento alla marca: contorno della marca evidenziato sopra il resto della struttura
    const HM = ctx ? (h => ({...h, segs: dropShort(h.segs, 0.2, 0.01)}))(hiddenLine(all, local.map(m => contourEdges(edgeNormals(m), norm(PLAN.f))), PLAN, 1600)) : null;
    // ---- riferimento dei golfari: spigolo esterno della piattabanda superiore, dal lato del golfare
    // (R = dallo spigolo al centro del golfare; s = lungo la congiungente dei due spigoli esterni, quota continua)
    const vMid = (() => { let a = Infinity, b = -Infinity; local.forEach(m => { for (let i = 1; i < m.pos.length; i += 3) { if (m.pos[i] < a) a = m.pos[i]; if (m.pos[i] > b) b = m.pos[i]; } }); return isFinite(a) ? (a + b) / 2 : 0; })();
    const girders = []; { const by = new Map(); lugs.forEach(l => { const k = l.g || ('v' + Math.round(l.gv * 2)); if (!by.has(k)) by.set(k, []); by.get(k).push(l); }); by.forEach(ls => girders.push(ls)); }
    girders.forEach(ls => { const l0 = ls[0], so = Math.abs(l0.gv - vMid) < 0.3 ? 1 : Math.sign(l0.gv - vMid);
      const ends = flangeEnds(local, l0.L[0], l0.gv, l0.gw / 2, so, d.lm, l0.gi); if (!ends) { ls.skip = true; return; } ls.cm = ends[0]; ls.cp = ends[1]; ls.so = so;
      ls.dubbio = !/^marca /.test(d.refLabel || '') && (ends[1].u - ends[0].u) < 0.6 * (U1 - U0); }); // trave molto più corta del concio: spigoli da controllare
    const SP = [100, 200, 250, 500, 1000, 2000].find(sc => (HP.umax - HP.umin) * 1000 / sc <= RP[2] - 24 && (HP.vmax - HP.vmin) * 1000 / sc <= RP[3] - 52) || 5000, k2 = 1000 / SP;
    const cu = (HP.umin + HP.umax) / 2, cv = (HP.vmin + HP.vmax) / 2, ox = RP[0] + RP[2] / 2, oy = RP[1] + RP[3] / 2 - 4;
    const map = (u, v) => [ox + (u - cu) * k2, oy + (v - cv) * k2], pm = p => { const q = HP.prj(p[0], p[1], p[2]); return map(q[0], q[1]); };
    HP.segs.forEach(sg => Ln(map(sg[0], sg[1]), map(sg[2], sg[3]), ctx ? 'VISTA_3D' : 'CONTORNI', ctx ? 0.18 : 0.3));
    if (HM) HM.segs.forEach(sg => Ln(map(sg[0], sg[1]), map(sg[2], sg[3]), 'CONTORNI', 0.55));
    const isMark = /^marca /.test(d.refLabel || '');
    title(9, 285.8, 'Pianta - posizione dei golfari', SP, 'Quote in mm'); VIEWS_L.push({name: 'PIANTA', S: SP, box: [RP[0], RP[1], RP[2], RP[3] - 16]});
    if (isMark) { const q = [RP[0] + 3, RP[1] + RP[3] - 21], tx = `MARCA ${d.refLabel.replace(/^marca /, '')}`; P.push({t: 'tbox', p: q, txt: tx, s: 4.6 * 1.4, layer: 'SEZIONI'}); T(q, tx, 3.5, 'SEZIONI'); P[P.length - 1].bold = true; }
    // impronta delle piastre dei golfari
    lugs.forEach(l => {
      const ph = l.phi || 0, cu2 = Math.cos(ph), sv2 = Math.sin(ph), cn = [[-Lp / 2, -tp / 2], [Lp / 2, -tp / 2], [Lp / 2, tp / 2], [-Lp / 2, tp / 2]].map(([a, b2]) => pm([l.L[0] + a * cu2 - b2 * sv2, l.L[1] + a * sv2 + b2 * cu2, 0]));
      HT([cn]); PL(cn, 'GOLFARI', 0.35, true); // impronta con retino (stile WSC architettonico)
    });
    // quote allineate (anche inclinate): testo sempre sopra la linea di quota
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1]], add = (a, b, k) => [a[0] + b[0] * k, a[1] + b[1] * k], dot = (a, b) => a[0] * b[0] + a[1] * b[1];
    const unit = (a, b) => { const v = sub(b, a), l = Math.hypot(v[0], v[1]) || 1; return [v[0] / l, v[1] / l]; };
    const txtRot = (q, txt, dir) => { let ang = Math.atan2(dir[1], dir[0]) * 180 / Math.PI; if (ang > 90) ang -= 180; if (ang <= -90) ang += 180;
      const a = ang * Math.PI / 180, up = [-Math.sin(a), Math.cos(a)]; T(add(q, up, 1.4), txt, 2.0, 'QUOTE', 'center'); P[P.length - 1].rot = ang; };
    const alDim = (A, B, n, off, txt) => { const A2 = add(A, n, off), B2 = add(B, n, off), u = unit(A2, B2);
      dimOf(P, {a: A, b: B, d: B2, al: true, txt}, () => {
      Ln(add(A, n, 0.8), add(A2, n, 1.2), 'QUOTE', 0.12); Ln(add(B, n, 0.8), add(B2, n, 1.2), 'QUOTE', 0.12);
      Ln(add(A2, u, -1.5), add(B2, u, 1.5), 'QUOTE', 0.18); tick(A2); tick(B2); txtRot([(A2[0] + B2[0]) / 2, (A2[1] + B2[1]) / 2], txt, u); }); return [A2, B2]; };
    const ext = {up: -Infinity, dn: Infinity}, labels = [];
    const mmLoc = (a, b) => String(Math.round(Math.hypot(a[0] - b[0], a[1] - b[1]) * 1000));
    girders.forEach(ls => { if (ls.skip) return;
      const cm = ls.cm, cp = ls.cp, A = pm([cm.u, cm.v, 0]), B = pm([cp.u, cp.v, 0]), u = unit(A, B), C0 = map(cu, cv);
      let n = [-u[1], u[0]]; if (dot(n, sub(A, C0)) < 0) n = [u[1], -u[0]];
      const len = Math.hypot(B[0] - A[0], B[1] - A[1]);
      // sporgenza del disegno oltre la congiungente, per tenere le quote fuori dal disegno
      let hmax = 0; HP.segs.forEach(sg => [[sg[0], sg[1]], [sg[2], sg[3]]].forEach(q0 => { const q = map(q0[0], q0[1]), t = dot(sub(q, A), u), h = dot(sub(q, A), n); if (t > -2 && t < len + 2 && h > hmax && h < 25) hmax = h; }));
      [A, B].forEach(q => P.push({t: 'circle', c: q, r: 0.6, layer: 'QUOTE', w: 0.2}));
      const sorted = [...ls].sort((a, b) => a.L[0] - b.L[0]), cu0 = (cm.u + cp.u) / 2;
      const rFar = hmax;
      // s: quota continua lungo la congiungente, da spigolo a spigolo passando per i golfari
      const off = rFar + 8, L2 = add(A, n, off), uL = [cp.u - cm.u, cp.v - cm.v], lL = Math.hypot(uL[0], uL[1]) || 1;
      const sLoc = q => ((q[0] - cm.u) * uL[0] + (q[1] - cm.v) * uL[1]) / lL;
      const pts = [{p: A, s: 0}, ...sorted.map(l => ({p: pm(l.L), s: sLoc(l.L), l})), {p: B, s: lL}];
      const angU = Math.atan2(u[1], u[0]) * 180 / Math.PI;
      pts.forEach((q, i) => { if (!i) return; const pr = pts[i - 1], t0 = dot(sub(pr.p, A), u), t1 = dot(sub(q.p, A), u), F0 = add(L2, u, t0), F1 = add(L2, u, t1), a = pr.l, b = q.l;
        const lab = String(Math.round((q.s - pr.s) * 1000));
        dimOf(P, {a: pr.p, b: q.p, d: F1, ang: angU, txt: lab}, () => {}); });
      // quota totale da spigolo a spigolo, fuori dalla catena
      const L3 = add(L2, n, 6); dimOf(P, {a: A, b: B, d: add(L3, u, len), ang: angU, txt: String(Math.round(lL * 1000))}, () => {});
      const far = [add(L3, n, 3), add(add(L3, u, len), n, 3)];
      const side = n[1] >= 0 ? 'up' : 'dn'; far.forEach(q => { ext[side] = side === 'up' ? Math.max(ext[side], q[1]) : Math.min(ext[side], q[1]); });
      sorted.forEach(l => labels.push({l, side, n, u: l.L[0] <= cu0 ? u : [-u[0], -u[1]], h: (hmax + off) / 2, A}));
    });
    { const dub = girders.filter(ls => ls.skip || ls.dubbio); if (dub.length) T([RP[0] + 3, RP[1] + 4], `ATTENZIONE: spigoli della piattabanda non trovati con certezza per ${dub.map(ls => ls.map(l => 'G' + l.n).join('-')).join(', ')}: controllare le quote.`, 2.2, 'BARICENTRO'); }
    if (!isFinite(ext.up)) ext.up = map(0, HP.vmax)[1] + 4;
    // etichette G fuori dal disegno e dalle quote, con freccia verso il golfare
    // etichette come nel riferimento: testo 2 mm in un riquadro, tratto orizzontale di 2,3 mm e richiamo inclinato con freccia piena
    labels.forEach(({l, n, u, h, A}) => { const c = pm(l.L), tx = 'G' + l.n, bw = Math.max(5.4, tx.length * 1.35 + 2.7), bh = 3.8;
      const base = add(A, n, h), sx = Math.sign(u[0] || 1), q0 = add(base, u, dot(sub(c, base), u) + 6.4 + bw / 2); // dal lato del centro della trave
      P.push({t: 'tbox', p: q0, txt: tx, s: 2 / 0.75, layer: 'SEZIONI', bold: false, align: 'center', box: [bw, bh]});
      P.push({t: 'text', p: q0, txt: tx, s: 2 / 0.75, layer: 'SEZIONI', role: 'quote', align: 'center'});
      const tail = [q0[0] - sx * bw / 2, q0[1]], elb = [tail[0] - sx * 2.3, tail[1]], dir = unit(elb, c), nn = [-dir[1], dir[0]];
      Ln(tail, elb, 'SEZIONI', 0.18); Ln(elb, add(c, dir, -1.2), 'SEZIONI', 0.18); P.push({t: 'poly', pts: [c, add(add(c, dir, -1.56), nn, 0.45), add(add(c, dir, -1.56), nn, -0.45)], layer: 'SEZIONI'}); });
    // ---- sezioni trasversali sui golfari
    // riquadri come nel riferimento: da x 8 a 411, 4,25 mm fra l'uno e l'altro, da y 38 a 155, sezione sopra e dettaglio sotto (divisione a y 95)
    const nS = lugs.length, GAP = 4.25, W = (403 - GAP * (Math.max(1, nS) - 1)) / Math.max(1, nS), YS = 57;
    [...lugs].sort((a, b) => a.n - b.n).forEach((l, i) => {
      const r = [8 + (W + GAP) * i, 38, W, 117]; rect(...r, 'CORNICE', 0.18);
      const rs = [r[0], r[1] + YS, r[2], r[3] - YS]; // sezione in alto, dettaglio in pianta in basso
      Ln([r[0], r[1] + YS], [r[0] + r[2], r[1] + YS], 'CORNICE', 0.18);
      VIEWS_L.push({name: `SEZIONE_G${l.n}`, box: [rs[0], rs[1], rs[2], rs[3] - 9.5]}, {name: `DETTAGLIO_G${l.n}`, box: [r[0], r[1], r[2], YS - 9.5]});
      const at = l.L[0] - 0.12, view = {f: [1, 0, 0], up: [0, 0, 1]}, half = l.gw / 2 + 0.2;
      const lat = [[1, 1, l.gv - half], [1, -1, l.gv + half], [2, 1, l.L[2] - 0.3]]; // solo la parte alta della trave
      const latM = all.map(m => clipMesh(m, lat)), cuts = []; latM.forEach(m => cutLines(m, 0, at).forEach(c => cuts.push(c)));
      const pl = [...lat, [0, 1, at + 1e-4], [0, -1, at + 0.5]], beyond = all.map(m => clipMesh(m, pl)).filter(m => m.idx.length);
      const onClip = q => pl.some(([a, , v]) => Math.abs(q[a] - v) < 1e-5);
      const edges = beyond.map(m => contourEdges(edgeNormals(m), norm(view.f)).filter(e => !(onClip([e[0], e[1], e[2]]) && onClip([e[3], e[4], e[5]]))));
      const cm = {pos: new Float64Array(cuts.flat(2)), idx: new Uint32Array(0)};
      const hs = hiddenLine((beyond.length ? beyond : []).concat([cm]), edges, view, 1200), segs = dropShort(hs.segs, 0.03, 0.003);
      const cutS = cuts.map(c => { const a = hs.prj(...c[0]), b = hs.prj(...c[1]); return [a[0], a[1], b[0], b[1]]; });
      let u0 = hs.umin, u1 = hs.umax, v0 = hs.vmin, v1 = Math.max(hs.vmax, hs.prj(l.L[0], l.L[1], l.L[2] + Hp)[1]);
      const S = Math.max(20, pick(Math.max((u1 - u0) / (rs[2] - 30), (v1 - v0) / (rs[3] - 24)) * 1000)), k = 1000 / S; // come il dettaglio in pianta
      const ccu = (u0 + u1) / 2, ccv = (v0 + v1) / 2, sx = rs[0] + rs[2] / 2, sy = rs[1] + rs[3] / 2 - 11;
      const mp = (u, v) => [sx + (u - ccu) * k, sy + (v - ccv) * k], sp = p => { const q = hs.prj(p[0], p[1], p[2]); return mp(q[0], q[1]); };
      segs.forEach(sg => Ln(mp(sg[0], sg[1]), mp(sg[2], sg[3]), 'CONTORNI', 0.25));
      cutS.forEach(sg => Ln(mp(sg[0], sg[1]), mp(sg[2], sg[3]), 'TAGLIO', 0.6));
      title(r[0] + 2, r[1] + r[3] - 6.18, `Sezione G${l.n}`, S); VIEWS_L.find(v => v.name === `SEZIONE_G${l.n}`).S = S;
      // interruzione dell'anima tagliata in basso (linea DIVIDI2, come nel riferimento)
      { const zc = l.L[2] - 0.3, us = []; cuts.forEach(c => c.forEach(q => { if (Math.abs(q[2] - zc) < 2e-3) us.push(sp(q)[0]); }));
        if (us.length > 1) { const y = sp([l.L[0], l.L[1], zc])[1], x0 = Math.min(...us), x1 = Math.max(...us); PL([[x0 - 1.2, y], [x1 + 1.2, y]], 'SEZLINE', 0.2); } }
      // golfare visto di taglio (spessore t, altezza H) sulla piattabanda
      const wv = Math.abs(Lp * Math.sin(l.phi || 0)) + Math.abs(tp * Math.cos(l.phi || 0)), gb = sp([l.L[0], l.L[1] - wv / 2, l.L[2]]), gt = sp([l.L[0], l.L[1] + wv / 2, l.L[2] + Hp]);
      { const fx = Math.abs(Math.sin(l.phi || 0)) > 0.3 ? Math.abs(Math.sin(l.phi || 0)) : 1, cx = sp([l.L[0], l.L[1], l.L[2]])[0], by = gb[1], kk = k / 1000;
        const pr = (x, y) => [cx + x * fx * kk * (sp([l.L[0], l.L[1] + 1, l.L[2]])[0] > cx ? 1 : -1), by + y * kk], Lm = g.L, Rm = g.R, evm = g.ev, hvm = g.vside ? Math.min(+g.hv || 0, evm) : 0;
        const tg = sgn => { const Px = sgn * Lm / 2, dy = hvm - evm, D = Math.hypot(Px, dy); if (D <= Rm) return [Px, evm - Math.sqrt(Math.max(0, Rm * Rm - Lm * Lm / 4))]; const phi = Math.atan2(dy, Px), be = Math.acos(Rm / D), c1 = [Rm * Math.cos(phi + be), evm + Rm * Math.sin(phi + be)], c2 = [Rm * Math.cos(phi - be), evm + Rm * Math.sin(phi - be)]; return sgn * c1[0] > sgn * c2[0] ? c1 : c2; };
        const tr = tg(1), tl = tg(-1), poly = [[-Lm / 2, 0], [Lm / 2, 0], [Lm / 2, hvm], tr];
        let a0 = Math.atan2(tr[1] - evm, tr[0]), a1 = Math.atan2(tl[1] - evm, tl[0]); while (a1 < a0) a1 += 2 * Math.PI;
        for (let j = 1; j < 24; j++) { const a = a0 + (a1 - a0) * j / 24; poly.push([Rm * Math.cos(a), evm + Rm * Math.sin(a)]); }
        poly.push(tl, [-Lm / 2, hvm]);
        const hole = []; for (let j = 0; j < 32; j++) { const a = j / 32 * 2 * Math.PI; hole.push(pr(g.d0 / 2 * Math.cos(a), evm + g.d0 / 2 * Math.sin(a))); }
        const outl = poly.map(q => pr(...q)); HT([outl, hole]); PL(outl, 'GOLFARI', 0.45, true); PL(hole, 'GOLFARI', 0.35, true); }
      const ca = sp([l.L[0], l.L[1], l.L[2]]); PL([[ca[0], ca[1] + (gt[1] - gb[1]) + 4], [ca[0], ca[1] - 14]], 'ASSI', 0.15);
      // quote: dai bordi della piattabanda all'asse del golfare; asse anima; altezza del golfare
      const eL = sp([l.L[0], l.gv - l.gw / 2, l.L[2]]), eR = sp([l.L[0], l.gv + l.gw / 2, l.L[2]]), yq = gt[1] + 6;
      const xs = [eL[0], ca[0], eR[0]].sort((a, b) => a - b);
      hd(xs[0], xs[1], yq, mm(Math.abs(l.L[1] - (xs[0] === eL[0] ? l.gv - l.gw / 2 : l.gv + l.gw / 2))), eL[1] + 1, ca[1] + 1);
      hd(xs[1], xs[2], yq, mm(Math.abs((xs[2] === eR[0] ? l.gv + l.gw / 2 : l.gv - l.gw / 2) - l.L[1])), ca[1] + 1, eR[1] + 1);
      hd(xs[0], xs[2], yq + 5, mm(l.gw), eL[1] + 1, eR[1] + 1);
      vd(gb[1], gt[1], Math.max(gb[0], gt[0]) + 4, String(Math.round(g.ev + g.R)), Math.max(gb[0], gt[0]), Math.max(gb[0], gt[0]));
      // ---- dettaglio in pianta del golfare, allineato alla sezione (stessa scala in orizzontale)
      { const ph = l.phi || 0, cph = Math.cos(ph), sph = Math.sin(ph);
        const Sd = pick(Math.max((l.gw + 0.1) / (r[2] - 26), (Lp * Math.abs(cph) + 0.12) / 26) * 1000), kd = 1000 / Sd, dx0 = r[0] + r[2] / 2 - 4, dy0 = r[1] + 27;
        const sgn = sp([l.L[0], l.L[1] + 1, l.L[2]])[0] > sp([l.L[0], l.L[1], l.L[2]])[0] ? 1 : -1, X = v => dx0 + sgn * (v - l.L[1]) * kd, Yd = du => dy0 + du * kd;
        title(r[0] + 2, r[1] + YS - 6.18, `Dettaglio in pianta G${l.n}`, Sd); VIEWS_L.find(v => v.name === `DETTAGLIO_G${l.n}`).S = Sd;
        const span = Math.min(Lp * 0.6 + 0.04, 15 / kd), vL = l.gv - l.gw / 2, vR = l.gv + l.gw / 2;
        [vL, vR].forEach(v => Ln([X(v), Yd(-span)], [X(v), Yd(span)], 'CONTORNI', 0.4));
        [-span, span].forEach(du => PL([[X(vL), Yd(du)], [X(vR), Yd(du)]], 'SEZLINE', 0.2)); // vista in pianta interrotta
        PL([[X(l.gv), Yd(-span)], [X(l.gv), Yd(span)]], 'ASSI', 0.15);
        const cn = [[-Lp / 2, -tp / 2], [Lp / 2, -tp / 2], [Lp / 2, tp / 2], [-Lp / 2, tp / 2]].map(([a, b2]) => [X(l.L[1] + a * sph + b2 * cph), Yd(a * cph - b2 * sph)]);
        HT([cn]); PL(cn, 'GOLFARI', 0.45, true);
        const vE1 = l.L[1] - Lp / 2 * sph, vE2 = l.L[1] + Lp / 2 * sph, E1 = [X(vE1), Yd(-Lp / 2 * cph)], E2 = [X(vE2), Yd(Lp / 2 * cph)];
        PL([E1, E2], 'ASSI', 0.15);
        // quote a catena dal bordo sinistro al bordo destro della piattabanda (in vista): estremità, centro, estremità
        const pts = [[X(vL), vL], [X(vE1), vE1], [X(vE2), vE2], [X(vR), vR]].sort((a, b) => a[0] - b[0]).filter((q, j, arr) => j === 0 || Math.abs(q[0] - arr[j - 1][0]) > 0.3);
        const yq2 = Yd(-span) - 5, yRef = q => q[0] === X(vE1) ? E1[1] : q[0] === X(vE2) ? E2[1] : Yd(-span);
        for (let j = 1; j < pts.length; j++) hd(pts[j - 1][0], pts[j][0], yq2, mm(Math.abs(pts[j][1] - pts[j - 1][1])), yRef(pts[j - 1]), yRef(pts[j]));
        hd(X(vL) < X(vR) ? X(vL) : X(vR), X(vL) < X(vR) ? X(vR) : X(vL), yq2 - 5, mm(l.gw), null, null); // larghezza della piattabanda
        if (Math.abs(ph) > 0.01) { // angolo tra asse della trave (verticale nel dettaglio) e asse della piastra, quotato con un arco
          const C0 = [X(l.L[1]), Yd(0)], rr = Math.min(14, Lp / 2 * kd + 5), dirP = [E2[0] - C0[0], E2[1] - C0[1]], aP = Math.atan2(dirP[1], dirP[0]), aA = Math.PI / 2;
          const b0 = Math.min(aP, aA) * 180 / Math.PI, b1 = Math.max(aP, aA) * 180 / Math.PI; // quota angolare fra asse della trave e asse della piastra
          dimOf(P, {kind: 'ang', c: C0, r: rr, a0: b0, a1: b1, lines: [b0, b1], txt: `${nf(Math.abs(ph) * 180 / Math.PI, 1)}°`}, () => {}); }
        else T([Math.max(X(vL), X(vR)) + 2, dy0], 'lungo l\'asse', 1.8, 'GOLFARI');
      }
    });
    // cartiglio
    cartWSC(P, `Posizionamento golfari - ${/^marca /.test(d.refLabel || '') ? 'marca ' + d.refLabel.replace(/^marca /, '') : d.name}`);
    tagViews(P, VIEWS_L);
    P.sheetScale = 100; // foglio A3 a 1:100 nel DXF, viste come blocchi in scala
    return {prims: P, scale: SP, sheetScale: 100};
  }

  /**
   * Unisce i conci del gruppo (ognuno letto col suo riferimento) in un unico riferimento R0 e prepara travi, assi e intradosso.
   * parts: [{name, meshes (rel. ref), ref, cog (assoluto), W (t)}]. I conci tornano ordinati lungo l'asse.
   */
  function supportSetup(parts) {
    const R0 = parts[0].ref, meshes = [], owner = [];
    parts.forEach((p, k) => { const o = [0, 1, 2].map(i => p.ref[i] - R0[i]);
      p.meshes.forEach(m => { const q = new Float64Array(m.pos.length); for (let i = 0; i < q.length; i += 3) { q[i] = m.pos[i] + o[0]; q[i + 1] = m.pos[i + 1] + o[1]; q[i + 2] = m.pos[i + 2] + o[2]; } meshes.push({...m, pos: q}); owner.push(k); }); });
    // origine delle progressive sul baricentro del concio più pesante: mai su un giunto, dove la piattabanda è interrotta o coperta dai coprigiunti
    const big = parts.reduce((b, p) => p.W > b.W ? p : b, parts[0]), cogR = [0, 1, 2].map(i => big.cog[i] - R0[i]);
    const lm = liftModel(meshes, cogR, {});
    if (!lm.girders.length) throw new Error('nessuna trave riconosciuta nei conci del gruppo');
    const sm = supportModel(lm);
    const conci = parts.map((p, k) => { let u0 = Infinity, u1 = -Infinity;
      lm._dbg.els.forEach(e => { if (owner[e.i] !== k || e.small) return; u0 = Math.min(u0, e.u0); u1 = Math.max(u1, e.u1); });
      const cu = lm.toUV(p.cog[0] - R0[0], p.cog[1] - R0[1]);
      return {src: k, name: p.name, W: p.W, u0, u1, ucog: cu[0], vcog: cu[1], zcog: p.cog[2] - R0[2]}; }).sort((a, b) => (a.u0 + a.u1) - (b.u0 + b.u1));
    return {R0, meshes, owner, lm, sm, conci};
  }

  /**
   * Appoggi di UN macroconcio: i conci sono i tratti di trave fra un giunto e l'altro, ricavati dalle marche (assiemi) delle travi.
   * items: [{ms (rel. ref), pid (identificativo dell'assieme)}], ref, cog (ass.), W (t)
   */
  function supportSetupMacro(items, ref, cog, W) {
    const R0 = ref, meshes = items.map(i => i.ms), cogR = [0, 1, 2].map(i => cog[i] - R0[i]);
    const lm = liftModel(meshes, cogR, {});
    if (!lm.girders.length) throw new Error('nessuna trave riconosciuta nel macroconcio');
    const sm = supportModel(lm), els = lm._dbg.els;
    // ingombro di ogni assieme lungo l'asse e sulla trasversale
    const byP = new Map(); els.forEach(e => { if (e.small) return; const pid = items[e.i].pid; let b = byP.get(pid); if (!b) { b = {pid, u0: Infinity, u1: -Infinity, v0: Infinity, v1: -Infinity, idx: []}; byP.set(pid, b); }
      b.u0 = Math.min(b.u0, e.u0); b.u1 = Math.max(b.u1, e.u1); b.v0 = Math.min(b.v0, e.v0); b.v1 = Math.max(b.v1, e.v1); b.idx.push(e.i); });
    // tratti di trave: assiemi lunghi (> 2 m) che stanno su una trave riconosciuta
    const segs = []; byP.forEach(b => { if (b.u1 - b.u0 < 2) return; const um = (b.u0 + b.u1) / 2;
      lm.girders.forEach((g, gi) => { const gv = lm.girderAt(gi, um).v; if (gv > b.v0 - 0.1 && gv < b.v1 + 0.1 && b.v1 - b.v0 < 2.5) segs.push({...b, gi}); }); });
    // giunti: estremità interne dei tratti, raggruppate fra le travi (entro 0,8 m)
    const U0 = lm.umin, U1 = lm.umax, ends = [];
    segs.forEach(s => [s.u0, s.u1].forEach(u => { if (u > U0 + 1 && u < U1 - 1) ends.push(u); }));
    ends.sort((a, b) => a - b); const J = [];
    ends.forEach(u => { const l = J[J.length - 1]; if (l && u - l.max < 0.8) { l.max = u; l.us.push(u); } else J.push({max: u, us: [u]}); });
    const joints = J.map(j => j.us.reduce((a, b) => a + b, 0) / j.us.length);
    const cuts = [U0, ...joints, U1], conci = [];
    // giunti ed estremità di ogni trave (i giunti delle travi possono essere sfalsati, le testate oblique):
    // giunti dai suoi pezzi, estremità sul suo asse (centro della testata)
    const gcuts = lm.girders.map((_, gi) => { const e = []; segs.filter(s => s.gi === gi).forEach(s => [s.u0, s.u1].forEach(u => { if (u > U0 + 1 && u < U1 - 1) e.push(u); }));
      e.sort((a, b) => a - b); const G = []; e.forEach(u => { const l = G[G.length - 1]; if (l && u - l.max < 0.8) { l.max = u; l.us.push(u); } else G.push({max: u, us: [u]}); });
      const gj = G.map(x => x.us.reduce((a, b) => a + b, 0) / x.us.length);
      const jj = joints.map(j => { const n = gj.reduce((b, x) => b == null || Math.abs(x - j) < Math.abs(b - j) ? x : b, null); return n != null && Math.abs(n - j) < 1.5 ? n : j; });
      let a = U0, b = U1; try { a = girderEnd(lm, gi, -1).u; b = girderEnd(lm, gi, 1).u; } catch (err) {}
      return [a, ...jj, b]; });
    for (let k = 0; k < cuts.length - 1; k++) {
      const u0 = cuts[k], u1 = cuts[k + 1]; let V = 0; const C = [0, 0, 0];
      meshes.forEach((m, i) => { if (els[i].small) return; const vc = volCentroid(m); const uv = lm.toUV(vc.c[0], vc.c[1]); if (uv[0] < u0 || uv[0] >= u1) return; V += vc.V; for (let d = 0; d < 3; d++) C[d] += vc.V * vc.c[d]; });
      const c = V > 0 ? C.map(x => x / V) : [...lm.fromUV((u0 + u1) / 2, 0), cogR[2]], uv = lm.toUV(c[0], c[1]);
      const pids = [...new Set(segs.filter(s => (s.u0 + s.u1) / 2 > u0 && (s.u0 + s.u1) / 2 < u1).map(s => s.pid))];
      conci.push({k, name: 'Concio ' + (k + 1), u0, u1, ucog: uv[0], vcog: uv[1], zcog: c[2], V, pids});
    }
    const Vt = conci.reduce((a, c) => a + c.V, 0) || 1; conci.forEach(c => { c.W = W * c.V / Vt; });
    const cu = lm.toUV(cogR[0], cogR[1]);
    return {macro: true, R0, meshes, lm, sm, conci, W, ucog: cu[0], vcog: cu[1], joints, gcuts};
  }
  /**
   * File di appoggi del macroconcio (rev: si parte dall'altra estremità):
   * concio 1: a dJ prima del giunto e una fila simmetrica rispetto al suo baricentro; conci intermedi: a dJ prima del giunto successivo;
   * ultimo concio: a dEnd dall'estremità. Ogni fila sull'asse di diaframma/irrigidimento più adatto.
   */
  function placeSupportsMacro(lm, sm, conci, cfg, gcuts) {
    const gs = cfg.girders, dJ = cfg.dJ != null ? cfg.dJ : 1.5, dEnd = cfg.free > 0 ? cfg.free : (cfg.dJ != null ? cfg.dJ : 1.5), dStart = cfg.free > 0 ? cfg.free : dEnd, Ls = cfg.Ls || 0.8, Bs = cfg.Bs || 0.8, rev = !!cfg.rev, out = [];
    const S = rev ? -1 : 1, n = conci.length;
    const ord = rev ? [...conci].reverse() : conci;              // ordine di lavoro: dal concio 1
    const lo = c => rev ? c.u1 : c.u0, hi = c => rev ? c.u0 : c.u1;   // inizio/fine nel verso di lavoro
    const stAll = gi => lm.stations[gi].map(s => s.u);
    const nearest = (arr, u) => arr.reduce((b, x) => b == null || Math.abs(x - u) < Math.abs(b - u) ? x : b, null);
    const inC = (c, u) => u > Math.min(c.u0, c.u1) + 0.2 && u < Math.max(c.u0, c.u1) - 0.2;
    // fila esattamente alla distanza data dal giunto (o dall'estremità): regola di cantiere, senza agganciarsi agli irrigidimenti
    const snap = t => t;
    const rows = []; // {k (indice reale del concio), side, t, u, tg: posizione su ogni trave}
    // ogni trave dai SUOI giunti e dalle SUE estremità (sull'asse): gcuts[gi][k] = inizio del concio k, gcuts[gi][k + 1] = fine
    const gc = gi => (gcuts && gcuts[gi]) || [conci[0].u0, ...conci.slice(1).map(c => c.u0), conci[n - 1].u1];
    const gLo = (gi, c) => rev ? gc(gi)[c.k + 1] : gc(gi)[c.k], gHi = (gi, c) => rev ? gc(gi)[c.k] : gc(gi)[c.k + 1];
    const tg = f => Object.fromEntries(gs.map(gi => [gi, f(gi)]));
    ord.forEach((c, j) => {
      const last = j === n - 1, first = j === 0;
      if (!last) { const t = hi(c) - S * dJ; rows.push({k: c.k, side: 0, t, u: snap(t, c), tg: tg(gi => gHi(gi, c) - S * dJ), role: 'giunto'}); }
      else { const t = hi(c) - S * dEnd; rows.push({k: c.k, side: 0, t, u: snap(t, c), tg: tg(gi => gHi(gi, c) - S * dEnd), role: 'estremità finale'}); }
      if (first) { const t = lo(c) + S * dStart; rows.push({k: c.k, side: 1, t, u: snap(t, c), tg: tg(gi => gLo(gi, c) + S * dStart), role: 'estremità iniziale'}); }
    });
    rows.sort((a, b) => S * (a.u - b.u));
    rows.forEach(r => { const key = r.k + ':' + r.side; if (cfg.custom && cfg.custom[key] != null) { r.u = cfg.custom[key]; r.moved = true; } });
    rows.forEach(r => gs.forEach(gi => {
      const u = r.moved ? r.u : r.tg[gi], st = stAll(gi).filter(x => inC(conci[r.k], x));
      const p = sm.pointBelow(gi, u, Ls, Bs); p.near = st.length ? Math.min(...st.map(s => Math.abs(s - u))) : null;
      out.push({...p, k: r.k, side: r.side, target: r.t, moved: !!r.moved, role: r.role}); }));
    return out;
  }

  /** estremità della trave gi sul suo asse (centro della testata della piattabanda superiore); dir +1: estremità con u maggiore */
  function girderEnd(lm, gi, dir) { const els = lm._dbg.els;
    let u = (dir > 0 ? lm.umax : lm.umin) - dir * 1.0, g = lm.girderAt(gi, u); // da dentro la trave (con le testate oblique il bordo del macroconcio è più avanti)
    for (let i = 0; i < 12 && g.missing; i++) { u -= dir * 0.5; g = lm.girderAt(gi, u); }
    const z = g.z, faces = [];
    // facce orizzontali dei pezzi vicini alla piattabanda superiore della trave, in (u, v, z)
    els.forEach(e => { if (e.small || e.z1 < z - 0.3 || e.z0 > z + 0.3 || e.v0 > g.v + 1.2 || e.v1 < g.v - 1.2) return; const p = e.m.pos, ix = e.m.idx;
      for (let t = 0; t < ix.length; t += 3) { const q = [0, 1, 2].map(j => { const i = ix[t + j] * 3; const w = lm.toUV(p[i], p[i + 1]); return [w[0], w[1], p[i + 2]]; });
        const e1 = [q[1][0] - q[0][0], q[1][1] - q[0][1], q[1][2] - q[0][2]], e2 = [q[2][0] - q[0][0], q[2][1] - q[0][1], q[2][2] - q[0][2]];
        const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]], nl = Math.hypot(...n);
        if (nl && Math.abs(n[2]) / nl >= 0.9) faces.push(q); } });
    // intersezione delle facce con la retta a = val (a = 1: v costante, tratti lungo u; a = 0: u costante, tratti lungo v)
    const cut = (a, val) => { const out = []; faces.forEach(q => { const hit = [];
      for (let j = 0; j < 3; j++) { const A = q[j], B = q[(j + 1) % 3]; if ((A[a] - val) * (B[a] - val) <= 0 && A[a] !== B[a]) { const k = (val - A[a]) / (B[a] - A[a]); hit.push([A[1 - a] + (B[1 - a] - A[1 - a]) * k, A[2] + (B[2] - A[2]) * k]); } }
      if (hit.length < 2) return; hit.sort((x, y) => x[0] - y[0]); out.push(hit); }); return out; };
    const zOk = (zz, uu) => Math.abs(zz - z) < 0.05 + 0.03 * Math.abs(uu - u);
    // lungo l'asse (v): da dentro la trave si prosegue sui tratti contigui (fessure fino a 12 cm) fino all'estremità
    const along = v => { const segs = []; cut(1, v).forEach(h => { const far = dir > 0 ? h[h.length - 1] : h[0]; if (zOk(far[1], far[0])) segs.push([h[0][0], h[h.length - 1][0]]); });
      segs.sort((a, b) => dir > 0 ? a[0] - b[0] : b[1] - a[1]); let cur = u;
      segs.forEach(sg => { if (dir > 0 ? (sg[0] <= cur + 0.12 && sg[1] > cur) : (sg[1] >= cur - 0.12 && sg[0] < cur)) cur = dir > 0 ? sg[1] : sg[0]; }); return cur; };
    // di traverso, poco prima dell'estremità: centro della piattabanda (tratti contigui attorno a v0)
    const across = (uc, v0) => { const iv = []; cut(0, uc).forEach(h => { if (zOk(h[0][1], uc)) iv.push([h[0][0], h[h.length - 1][0]]); }); if (!iv.length) return null;
      iv.sort((a, b) => a[0] - b[0]); const M = []; iv.forEach(x => { const l = M[M.length - 1]; if (l && x[0] <= l[1] + 0.02) l[1] = Math.max(l[1], x[1]); else M.push([...x]); });
      const k = M.find(x => x[0] <= v0 && x[1] >= v0) || M.reduce((b, x) => Math.abs((x[0] + x[1]) / 2 - v0) < Math.abs((b[0] + b[1]) / 2 - v0) ? x : b);
      const w = k[1] - k[0]; return w > 0.15 && w < 1.8 ? (k[0] + k[1]) / 2 : null; };
    // asse della trave vicino alla testata: centri di due tagli trasversali a piattabanda intera (a 1,2 e 0,7 m dall'estremità),
    // prolungato fino alla testata (anche obliqua): il centro della testata è dove l'asse incontra il bordo
    let v = g.v, ext = along(v);
    for (let it = 0; it < 4; it++) { const ua = ext - dir * 1.2, ub = ext - dir * 0.7, va = across(ua, v), vb = across(ub, v); if (va == null || vb == null) break;
      const vax = uu => vb + (vb - va) / (ub - ua) * (uu - ub), vn = vax(ext); if (Math.abs(vn - v) < 0.0005) break; v = vn; ext = along(v); }
    const xy = lm.fromUV(ext, v); return {u: ext, v, x: xy[0], y: xy[1], z};
  }
  /**
   * Sistema di riferimento "locale" per il tracciamento a terra: origine P1 = centro dell'estremità della piattabanda superiore
   * della trave centrale all'inizio (nel verso di lavoro), asse x verso P2 = centro dell'estremità opposta, y ortogonale (antiorario).
   * Il centro dell'estremità si trova intersecando le facce superiori della piattabanda con la linea d'asse della trave.
   */
  function supportLocal(st, cfg) {
    const {lm, meshes} = st, els = lm._dbg.els, ng = lm.girders.length;
    const byV = lm.girders.map((g, gi) => ({gi, v: lm.girderAt(gi, 0).v})).sort((a, b) => a.v - b.v);
    const gc = ng % 2 ? byV[(ng - 1) / 2] : byV.slice(ng / 2 - 1, ng / 2 + 1).sort((a, b) => Math.abs(a.v - (st.vcog || 0)) - Math.abs(b.v - (st.vcog || 0)))[0];
    const gi = gc.gi;
    const end = dir => girderEnd(lm, gi, dir);
    const a = end(cfg.rev ? 1 : -1), b = end(cfg.rev ? -1 : 1);
    const L = Math.hypot(b.x - a.x, b.y - a.y) || 1, ex = [(b.x - a.x) / L, (b.y - a.y) / L], ey = [-ex[1], ex[0]];
    const loc = (x, y) => [(x - a.x) * ex[0] + (y - a.y) * ex[1], (x - a.x) * ey[0] + (y - a.y) * ey[1]];
    return {gi, p1: a, p2: b, len: L, ex, ey, loc};
  }
  /** coordinate georeferenziate da quelle locali, con P1 e P2 dati nel sistema del cantiere */
  function localToGeo(g1, g2, xl, yl) {
    const L = Math.hypot(g2[0] - g1[0], g2[1] - g1[1]) || 1, ex = [(g2[0] - g1[0]) / L, (g2[1] - g1[1]) / L];
    return [g1[0] + xl * ex[0] - yl * ex[1], g1[1] + xl * ex[1] + yl * ex[0]];
  }

  /** sagoma della trave gi fra u0 e u1: [u, quota estradosso, quota intradosso] */
  function girderProfile(lm, sm, gi, u0, u1) {
    const out = [], n = Math.max(2, Math.ceil((u1 - u0) / 0.25));
    for (let i = 0; i <= n; i++) { const u = u0 + 0.02 + (u1 - u0 - 0.04) * i / n, b = sm.bottomAt(gi, u); if (!b.missing && isFinite(b.top)) out.push([u, b.top, b.z]); }
    return out;
  }
  /**
   * Appoggi completi: posizione, reazioni per concio, quote relative, coordinate assolute.
   * cfg: {girders, dJ, free, Ls, Bs, custom, names: {gi: 'T1'}}
   */
  function computeSupports(st, cfg) {
    const {lm, sm, conci, R0} = st, pts = st.macro ? placeSupportsMacro(lm, sm, conci, cfg, st.gcuts) : placeSupports(lm, sm, conci, cfg);
    const warn = [];
    if (st.macro) { // il macroconcio è un corpo rigido su tutti gli appoggi
      const r = supportReactions(pts, st.W, st.ucog, st.vcog); pts.forEach((p, i) => { p.R = r.R[i]; });
      conci.forEach(c => { c.misalign = 0; c.negative = false; }); st.misalign = r.misalign; st.negative = r.negative;
      if (r.negative) conci.forEach((c, k) => { if (pts.some(p => p.k === k && p.R < 0)) c.negative = true; });
    } else
    conci.forEach((c, k) => { const ps = pts.filter(p => p.k === k), ok = ps.filter(p => isFinite(p.z));
      const r = supportReactions(ps, c.W, c.ucog, c.vcog); ps.forEach((p, i) => { p.R = r.R[i]; });
      c.misalign = r.misalign; c.negative = r.negative; });
    const zmin = Math.min(...pts.filter(p => isFinite(p.z)).map(p => p.z));
    pts.forEach(p => { p.g = (cfg.names || {})[p.gi] || 'T' + (p.gi + 1); });
    if (st.macro) { const S = cfg.rev ? -1 : 1, ru = {}; pts.forEach(p => { const key = p.k + ':' + p.side; if (ru[key] == null) ru[key] = p.u; });
      pts.sort((a, b) => S * (ru[a.k + ':' + a.side] - ru[b.k + ':' + b.side]) || a.g.localeCompare(b.g, 'it', {numeric: true})); }
    else pts.sort((a, b) => a.k - b.k || a.side - b.side || a.g.localeCompare(b.g, 'it', {numeric: true}));
    pts.forEach((p, i) => { p.n = i + 1;
      p.dz = isFinite(p.z) ? (Math.abs(p.z - zmin) < 0.0005 ? '±0,000' : '+' + nf(p.z - zmin, 3)) : '–'; p.dzm = isFinite(p.z) ? p.z - zmin : NaN;
      p.X = p.x + R0[0]; p.Y = p.y + R0[1]; p.Z = p.z + R0[2];
      const nt = []; if (p.missing) nt.push('intradosso non trovato'); else if (p.support < 0.9) nt.push(`contatto ${Math.round(p.support * 100)}%`);
      if (p.bolts) nt.push('bulloni'); if (p.near != null && p.near > 0.1) nt.push('fuori asse irrig.'); if (p.R < 0) nt.push('reazione < 0');
      p.note = nt.join(', '); });
    return pts;
  }


  // ------------------------------------------------------------------ PRESA GENERICA: una o più gru, punti di presa scelti a mano
  function gaussSolve(A, b) { const n = b.length, M = A.map((r, i) => [...r, b[i]]);
    for (let c = 0; c < n; c++) { let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r; if (Math.abs(M[p][c]) < 1e-12) return null; [M[c], M[p]] = [M[p], M[c]];
      for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; } }
    return M.map((r, i) => r[n] / r[i]); }
  /**
   * pts: [{c (gru), x, y, z}] (m, assoluti), W (t), cog [x,y,z]; cfg {mode: 'L' | 'A', val (m o gradi sull'orizzontale), eq (funi tutte lunghe L)}.
   * Ganci: sulla verticale del centro dei punti di ogni gru (o, con eq, nel punto da cui tutte le funi sono lunghe L);
   * quota: con l'angolo nessuna fune scende sotto l'angolo dato, con la lunghezza nessuna fune supera L.
   * Tiri: equilibrio del corpo rigido (forze e momenti rispetto al baricentro) e risultante verticale su ogni gancio,
   * risolti ai minimi quadrati partendo dalla ripartizione rigida dei carichi verticali sui punti.
   */
  function genLift(pts, W, cog, cfg) {
    const warn = [], cr = [...new Set(pts.map(p => p.c))].sort((a, b) => a - b), val = +cfg.val;
    if (!pts.length) return {hooks: [], rows: [], warn: ['nessun punto di presa']};
    // posizione in pianta dei ganci: sulla verticale del centro dei punti di ogni gru; con "balance" si spostano quanto basta
    // perché il baricentro stia sulla linea dei ganci (2 gru) o sotto il gancio (1 gru): equilibrio senza rotazione del carico
    const XY = cr.map(c => { const P = pts.filter(p => p.c === c), n = P.length; return [P.reduce((a, p) => a + p.x, 0) / n, P.reduce((a, p) => a + p.y, 0) / n]; });
    const shift = XY.map(() => [0, 0]);
    if (cfg.balance) {
      if (XY.length === 1) shift[0] = [cog[0] - XY[0][0], cog[1] - XY[0][1]];
      else if (XY.length === 2) { const ex = XY[1][0] - XY[0][0], ey = XY[1][1] - XY[0][1], el = Math.hypot(ex, ey) || 1, nx = -ey / el, ny = ex / el;
        const off = (cog[0] - XY[0][0]) * nx + (cog[1] - XY[0][1]) * ny; shift[0] = shift[1] = [off * nx, off * ny]; }
    }
    const hooks = cr.map((c, ci) => { const P = pts.filter(p => p.c === c), n = P.length, cx = XY[ci][0] + shift[ci][0], cy = XY[ci][1] + shift[ci][1];
      let H = [cx, cy, 0];
      if (cfg.mode === 'H') H[2] = P.reduce((a, p) => a + p.z, 0) / n + val; // gancio in asse ai punti, all'altezza data sopra la loro quota media
      else if (cfg.mode === 'A') { const t = Math.tan(Math.max(5, Math.min(89, val)) * Math.PI / 180); H[2] = Math.max(...P.map(p => p.z + Math.hypot(p.x - cx, p.y - cy) * t)); }
      else { const L = val, rmax = Math.max(...P.map(p => Math.hypot(p.x - cx, p.y - cy)));
        if (!(L > rmax + 0.05)) { warn.push(`Gru ${c + 1}: funi troppo corte, servono più di ${nf(rmax, 2)} m`); H[2] = Math.max(...P.map(p => p.z)) + 0.5; }
        else H[2] = Math.min(...P.map(p => p.z + Math.sqrt(L * L - (p.x - cx) ** 2 - (p.y - cy) ** 2)));
        if (cfg.eq && n >= 2 && L > rmax) { // punto da cui tutte le funi sono lunghe L (Gauss-Newton)
          for (let it = 0; it < 40; it++) { const J = [], r = []; P.forEach(p => { const d = [H[0] - p.x, H[1] - p.y, H[2] - p.z], l = Math.hypot(...d) || 1e-9; J.push(d.map(x => x / l)); r.push(l - L); });
            const JtJ = [0, 1, 2].map(i => [0, 1, 2].map(j => J.reduce((a, q) => a + q[i] * q[j], 0) + (i === j ? 1e-6 : 0))), Jtr = [0, 1, 2].map(i => J.reduce((a, q, k) => a + q[i] * r[k], 0));
            const dx = gaussSolve(JtJ, Jtr); if (!dx) break; H = H.map((v, i) => v - dx[i]); if (Math.hypot(...dx) < 1e-7) break; } } }
      return {c, x: H[0], y: H[1], z: H[2], n, moved: Math.hypot(shift[ci][0], shift[ci][1])}; });
    const hk = c => hooks.find(h => h.c === c);
    const rows = pts.map((p, i) => { const h = hk(p.c), d = [h.x - p.x, h.y - p.y, h.z - p.z], L = Math.hypot(...d);
      return {i, c: p.c, x: p.x, y: p.y, z: p.z, L, u: d.map(x => x / L), alpha: Math.asin(Math.min(1, d[2] / L)) * 180 / Math.PI, r: Math.hypot(d[0], d[1])}; });
    // ripartizione di partenza: carichi verticali dei punti come appoggi di un corpo rigido
    const sr = supportReactions(rows.map(q => ({u: q.x, v: q.y})), W, cog[0], cog[1]);
    const T0 = rows.map((q, i) => Math.max(0, sr.R[i]) / Math.max(0.05, Math.sin(q.alpha * Math.PI / 180)));
    // equazioni: ΣF = (0,0,W), ΣM rispetto al baricentro = 0, risultante orizzontale nulla su ogni gancio
    const A = [], b = [], n = rows.length;
    for (let k = 0; k < 3; k++) { A.push(rows.map(q => q.u[k])); b.push(k === 2 ? W : 0); }
    for (let k = 0; k < 3; k++) { A.push(rows.map(q => { const r = [q.x - cog[0], q.y - cog[1], q.z - cog[2]], f = q.u, m = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]]; return m[k]; })); b.push(0); }
    hooks.forEach(h => { for (let k = 0; k < 2; k++) { A.push(rows.map(q => q.c === h.c ? q.u[k] : 0)); b.push(0); } });
    const big = 1e6, N = [...Array(n)].map((_, i) => [...Array(n)].map((_, j) => big * A.reduce((a, r) => a + r[i] * r[j], 0) + (i === j ? 1 : 0)));
    const rhs = [...Array(n)].map((_, i) => big * A.reduce((a, r, k) => a + r[i] * b[k], 0) + T0[i]);
    const T = gaussSolve(N, rhs) || T0; rows.forEach((q, i) => { q.T = T[i]; q.V = T[i] * q.u[2]; });
    hooks.forEach(h => { const qs = rows.filter(q => q.c === h.c); h.V = qs.reduce((a, q) => a + q.V, 0); h.Hx = qs.reduce((a, q) => a + q.T * q.u[0], 0); h.Hy = qs.reduce((a, q) => a + q.T * q.u[1], 0); h.share = h.V / W; });
    const res = A.map((r, k) => r.reduce((a, x, i) => a + x * T[i], 0) - b[k]);
    const fRes = Math.hypot(res[0], res[1], res[2]), mRes = Math.hypot(res[3], res[4], res[5]);
    if (rows.some(q => q.T < -0.05)) warn.push('una fune risulta compressa: il baricentro è fuori dai punti di presa o i ganci sono mal posizionati');
    if (mRes > 0.02 * W) warn.push(`equilibrio non raggiunto (momento residuo ${nf(mRes, 1)} t·m): il carico ruoterebbe fino a portare il baricentro sotto la linea dei ganci`);
    if (hooks.length === 2) { const [a, c2] = hooks, ex = c2.x - a.x, ey = c2.y - a.y, el = Math.hypot(ex, ey) || 1; hooks.off = Math.abs((cog[0] - a.x) * ey - (cog[1] - a.y) * ex) / el;
      if (hooks.off > 0.1) warn.push(`il baricentro è a ${nf(hooks.off, 2)} m dalla linea fra i due ganci: in sollevamento il carico ruota`); }
    if (hooks.length === 1) { const h = hooks[0], off = Math.hypot(h.x - cog[0], h.y - cog[1]); if (off > 0.1) warn.push(`il gancio è a ${nf(off, 2)} m dalla verticale del baricentro: il carico si inclina`); }
    return {hooks, rows, warn, fRes, mRes};
  }

  // ------------------------------------------------------------------ TAVOLA DEGLI APPOGGI A TERRA
  /**
   * Prospetto della trave esterna con i conci e i loro baricentri, sezione A-A su una fila di appoggi,
   * pianta 1-1 (dall'alto) e 2-2 (intradosso), tabella con coordinate e reazioni.
   * d = {meshes (rel. ref), toUV (x,y rel. ref → u,v), conci:[{name, u0, u1, ucog, zcog, zb, W}],
   *      sups:[{n, k, gi, g, u, v, z, R, dz, X, Y, Z}], girders:[{gi, name, v}], pros:{gi, name}, prof:[[[u, ztop, zbot]...] per concio],
   *      Ls, Bs, Hs, sec:{u, label}, name, project}
   */
  function buildSupportSheet(d) {
    const local = d.meshes.filter(m => !isMinute(m)).map(m => { const q = new Float64Array(m.pos.length); for (let i = 0; i < q.length; i += 3) { const s = d.toUV(m.pos[i], m.pos[i + 1]); q[i] = s[0]; q[i + 1] = s[1]; q[i + 2] = m.pos[i + 2]; } return {pos: q, idx: m.idx}; });
    let U0 = Infinity, U1 = -Infinity, V0 = Infinity, V1 = -Infinity, Z1 = -Infinity;
    local.forEach(m => { for (let i = 0; i < m.pos.length; i += 3) { const u = m.pos[i], v = m.pos[i + 1], z = m.pos[i + 2]; if (u < U0) U0 = u; if (u > U1) U1 = u; if (v < V0) V0 = v; if (v > V1) V1 = v; if (z > Z1) Z1 = z; } });
    const sups = d.sups.filter(s => isFinite(s.z)), Ls = d.Ls, Bs = d.Bs;
    const zLow = Math.min(...sups.map(s => s.z)), zG = zLow - d.Hs;
    const P = [];
    const Ln = (a, b, layer, w) => P.push({t: 'line', a, b, layer: layer || 'CONTORNI', w: w || 0.25});
    const T = (p, txt, size, layer, align) => P.push({t: 'text', p, txt: String(txt), s: (size || 2.5) * 1.3, layer: layer || 'TESTI', align: align || 'left'});
    const LB = (p, txt, size) => { P.push({t: 'tbox', p, txt: String(txt), s: size * 1.3, layer: 'APPOGGI', align: 'center'}); P.push({t: 'text', p, txt: String(txt), s: size * 1.3, layer: 'APPOGGI', align: 'center', bold: true}); }; // nome appoggio su fondo bianco in rettangolo
    const QB = (p, txt, size) => { P.push({t: 'tbox', p, txt: String(txt), s: size * 1.3, layer: 'QUOTE', align: 'left', top: true}); P.push({t: 'text', p, txt: String(txt), s: size * 1.3, layer: 'QUOTE', align: 'left', bold: true, top: true}); }; // quota relativa accanto al nome
    const TB = (p, txt, size, layer, align) => { P.push({t: 'tbox', p, txt: String(txt), s: size * 1.3, layer: layer || 'SEZIONI', align: align || 'left'}); T(p, txt, size, layer || 'SEZIONI', align); P[P.length - 1].bold = true; };
    const rect = (x, y, w, h, layer, wt) => { Ln([x, y], [x + w, y], layer, wt); Ln([x + w, y], [x + w, y + h], layer, wt); Ln([x + w, y + h], [x, y + h], layer, wt); Ln([x, y + h], [x, y], layer, wt); };
    const poly = (pts, fill, layer) => P.push({t: 'poly', pts, fill, layer: layer || 'APPOGGI'});
    const box = (xa, ya, xb, yb, fill, layer, wt) => { const q = [[xa, ya], [xb, ya], [xb, yb], [xa, yb]]; if (fill) poly(q, fill, layer); q.forEach((p, i) => Ln(p, q[(i + 1) % 4], layer || 'APPOGGI', wt || 0.35)); };
    const dashed = (a, b, layer, w) => { const ly = layer || 'ASSI'; P.push({t: 'pline', pts: [a, b], layer: ly, w: w || 0.13, ltype: ly === 'ASSI' ? null : 'NASCOSTA'}); }; // un'unica polilinea tratteggiata
    const tick = p => Ln([p[0] - 0.8, p[1] - 0.8], [p[0] + 0.8, p[1] + 0.8], 'QUOTE', 0.3);
    const hd = (xa, xb, y, txt) => dimOf(P, {a: [xa, y], b: [xb, y], d: [xb, y], ang: 0, txt}, () => { Ln([xa - 1.2, y], [xb + 1.2, y], 'QUOTE', 0.18); tick([xa, y]); tick([xb, y]); if (txt) T([(xa + xb) / 2, y + 1.1], txt, xb - xa > 9 ? 2.1 : 1.7, 'QUOTE', 'center'); });
    const chain = (xs, y, ext) => { xs = [...xs].sort((a, b) => a.x - b.x).filter((q, i, a) => i === 0 || q.x - a[i - 1].x > 0.05); for (let i = 1; i < xs.length; i++) hd(xs[i - 1].x, xs[i].x, y, mm(xs[i].u - xs[i - 1].u)); if (ext != null) xs.forEach(q => Ln([q.x, ext], [q.x, y + (ext > y ? 1 : -1)], 'QUOTE', 0.1)); };
    const vd = (ya, yb, x, txt, left) => dimOf(P, {a: [x, ya], b: [x, yb], d: [x, yb], ang: 90, txt}, () => { Ln([x, ya - 1.2], [x, yb + 1.2], 'QUOTE', 0.18); tick([x, ya]); tick([x, yb]); T([x + (left ? -1 : 1), (ya + yb) / 2], txt, 2.1, 'QUOTE', left ? 'right' : 'left'); });
    const mm = v => String(Math.round(Math.abs(v) * 1000));
    const pick = x => [...SCALES, 300, 400].sort((a, b) => a - b).find(s => s >= x) || 5000;
    const title = (x, y, txt, S) => { TB([x, y], txt, 3.0, 'TESTI', 'center'); if (S) T([x, y - 5.2], `SCALA 1:${S}`, 1.9, 'ASSI', 'center'); };
    const FILL = [[160, 222, 245], [246, 196, 232], [160, 236, 196], [250, 224, 160], [205, 196, 246], [246, 206, 176]], GREY = [195, 195, 195];
    rect(5, 5, 410, 287, 'CORNICE', 0.5);

    // ---- impaginazione: viste longitudinali a sinistra, sezione con le note a destra, tabella su due colonne in basso
    const nS = d.sups.length, nH = Math.ceil(nS / 2), rowH = nH > 16 ? 4.0 : nH > 12 ? 4.8 : 6.0, ts = rowH >= 6 ? 3.45 : rowH >= 4.8 ? 2.8 : 2.3;
    const NOTE_S = 2.45, tabH = 10 + (nH + 1) * rowH + 14;
    const yB1 = 50 + tabH + 2, Hv = 287 - yB1;           // altezza disponibile per le viste
    const zr = Z1 - zG, vr = V1 - V0, WL = 276;           // colonna sinistra: viste longitudinali
    const kL = (WL - 48) / (U1 - U0), kH = (Hv - 70) / (zr + vr), SP = pick(1000 / Math.min(kL, kH)), k = 1000 / SP;
    const spare = Math.max(0, Hv - 70 - (zr + vr) * k) / 2;
    const hF = zr * k + 36 + spare, hP2 = Hv - hF;
    const RF = [12, 287 - hF, WL, hF], RP2 = [12, yB1, WL, hP2];
    const RS = [12 + WL + 2, yB1, 408 - (14 + WL), Hv], RT = [12, 50, 396, tabH];
    [RF, RP2, RS, RT].forEach(r => rect(...r, 'CORNICE', 0.18));
    const ptitle = (r, txt, S) => { T([r[0] + 2, r[1] + r[3] - 4], txt + (S ? '   1:' + S : ''), 2.8); };
    const xo = 12 + 30 + (WL - 40 - (U1 - U0) * k) / 2, X = u => xo + (u - U0) * k;
    const xL = X(U0), xR = X(U1), VIEWS = [];
    // nota su più righe: nel PDF righe separate, nel DXF un unico testo multilinea (MTEXT) largo wmax; y = centro della prima riga
    const note = (x, y, txt, size, wmax) => { const lines = wrap(txt, size, wmax), s = size * 1.3; P.push({t: 'note', p: [x, y + s * 0.36], txt, lines, s, mw: wmax, lh: 4.2, layer: 'TESTI'}); return y - 4.2 * lines.length; };
    const wrap = (txt, size, wmax) => { const out = []; let cur = ''; txt.split(' ').forEach(w => { const t = (cur + ' ' + w).trim(); if (t.length * size * 1.3 * 0.37 > wmax && cur) { out.push(cur); cur = w; } else cur = t; }); return out.concat(cur ? [cur] : []); };

    // ---- PROSPETTO della trave esterna (vista dal lato della trave, progressive crescenti verso destra)
    let yc = RF[1] + RF[3] - spare / 2;
    ptitle(RF, `PROSPETTO ${d.pros.name}`, SP);
    const yLab = yc - 10, yTopCh = yc - 14, yGeoTop = yc - 17, Y = z => yGeoTop - (Z1 - z) * k;
    const FRONT = {f: [0, 1, 0], up: [0, 0, 1]};
    const HE = hiddenLine(local, local.map(m => featureEdges(m, 25)), FRONT, 2200);
    // sagome colorate dei conci (sotto le linee)
    d.prof.forEach((pr, kk) => { if (pr.length < 2) return; const pts = pr.map(q => [X(q[0]), Y(q[1])]).concat([...pr].reverse().map(q => [X(q[0]), Y(q[2])])); poly(pts, FILL[kk % FILL.length], 'CONCI'); P[P.length - 1].sub = 'MACROCONCIO_PROSPETTO'; });
    // appoggi della trave del prospetto (sotto le linee)
    const sp = sups.filter(s => s.gi === d.pros.gi);
    sp.forEach(s => box(X(s.u - Ls / 2), Y(s.z), X(s.u + Ls / 2), Y(zG), GREY));
    dropShort(HE.segs, 0.15, 0.01).forEach(sg => { Ln([X(sg[0]), Y(sg[1])], [X(sg[2]), Y(sg[3])], 'CONTORNI', 0.22); P[P.length - 1].sub = 'MACROCONCIO_PROSPETTO'; });
    Ln([xL - 8, Y(zG)], [xR + 8, Y(zG)], 'CONTORNI', 0.4); T([xL - 9, Y(zG) + 1], 'piano di appoggio', 1.8, 'ASSI', 'right');
    // conci: nome, giunti, baricentri (senza quote)
    // giunti ed estremità della trave del prospetto (i suoi, non quelli medi del macroconcio)
    const pc = d.pcuts && d.pcuts.length === d.conci.length + 1 ? d.pcuts : [d.conci[0].u0, ...d.conci.slice(1).map(c => c.u0), d.conci[d.conci.length - 1].u1];
    const joints = pc.slice(1, -1);
    d.conci.forEach((c, kk) => {
      const xm = X((c.u0 + c.u1) / 2), hw = Math.min(16, (X(c.u1) - X(c.u0)) / 2 - 0.5); P.push({t: 'poly', pts: [[xm - hw, yLab - 2.2], [xm + hw, yLab - 2.2], [xm + hw, yLab + 2.8], [xm - hw, yLab + 2.8]], fill: FILL[kk % FILL.length], layer: 'CONCI'});
      T([xm, yLab], hw > 9 ? c.name : c.name.replace('Concio ', 'C'), 2.1, 'TESTI', 'center'); P[P.length - 1].bold = true;
      const xc = X(c.ucog), ycg = Y(c.zcog);
      P.push({t: 'circle', c: [xc, ycg], r: 1.1, layer: 'BARICENTRO', w: 0.3}); P.push({t: 'sector', c: [xc, ycg], r: 1.1, a0: 0, a1: 90, layer: 'BARICENTRO'}); P.push({t: 'sector', c: [xc, ycg], r: 1.1, a0: 180, a1: 270, layer: 'BARICENTRO'});
      T([xc + 1.8, ycg + 1.2], 'CdG', 1.9, 'BARICENTRO');
    });
    joints.forEach(u => dashed([X(u), yTopCh + 1], [X(u), Y(zG) - 2], 'ASSI', 0.2));
    // in basso: distanza di ogni blocco dalla fine del suo sotto-concio
    const yBotCh = Y(zG) - 10.5;
    sp.forEach(s => { const x = X(s.u), y = Y(s.z), ue = pc.reduce((b, e) => Math.abs(e - s.u) < Math.abs(b - s.u) ? e : b, pc[0]);
      poly([[x, y], [x - 1.3, y + 2], [x + 1.3, y + 2]], [0, 0, 0], 'APPOGGI'); T([x + Ls / 2 * k + 0.8, y - 2.8], s.dz, 2.0, 'QUOTE'); LB([x, Y(zG) - 4.6], 'A' + s.n, 2.6);
      const xe = X(ue); [x, xe].forEach(xx => Ln([xx, Y(zG)], [xx, yBotCh - 1], 'QUOTE', 0.1)); hd(Math.min(x, xe), Math.max(x, xe), yBotCh, mm(s.u - ue)); });
    T([xL + 4, yBotCh - 7], `Blocchi d'appoggio a ${mm(d.dJ != null ? d.dJ : 1.5)} mm dalla fine del sotto-concio (regola generale)`, 2.0, 'TESTI');
    // segni delle sezioni
    const xs = X(d.sec.u); [[yTopCh + 3, 'A'], [yBotCh - 4, 'A']].forEach(([y, t]) => { Ln([xs, y - 1.5], [xs, y + 1.5], 'SEZIONI', 0.6); T([xs - 1.2, y], t, 2.4, 'SEZIONI', 'right'); P[P.length - 1].bold = true; });

    // ---- PIANTA dall'alto: macroconcio grigio leggero, blocchi, punti P1 e P2 e assi del sistema locale
    { const R = RP2; ptitle(R, 'PIANTA DISPOSIZIONE BLOCCHI', SP);
      const yG = R[1] + R[3] - 20 - spare / 2, Yp = v => yG - (V1 - v) * k, view = {f: [0, 0, -1], up: [0, 1, 0]};
      const h0 = hiddenLine(local, local.map(m => contourEdges(edgeNormals(m), norm(view.f))), view, 2200);
      dropShort(h0.segs, 0.25, 0.01).forEach(sg => { Ln([X(sg[0]), Yp(sg[1])], [X(sg[2]), Yp(sg[3])], 'RETINI8', 0.1); P[P.length - 1].sub = 'MACROCONCIO_PIANTA'; });
      sups.forEach(s => box(X(s.u - Ls / 2), Yp(s.v - Bs / 2), X(s.u + Ls / 2), Yp(s.v + Bs / 2), GREY, 'APPOGGI', 0.25));
      const gv = [...d.girders].sort((a, b) => a.v - b.v);
      gv.forEach(g => { const y = Yp(g.v); P.push({t: 'circle', c: [xL - 19, y], r: 2.8, layer: 'SEZIONI', w: 0.3}); T([xL - 19, y], g.name, 2.1, 'SEZIONI', 'center'); P[P.length - 1].bold = true; dashed([xL - 16, y], [xR + 4, y], 'ASSI', 0.12); });
      const gTop = gv[gv.length - 1].gi, yOut = Yp(V1) + 5; // trave in alto: nome sopra l'ingombro della struttura, con richiamo
      sups.forEach(s => { const q = s.gi === gTop ? [X(s.u), yOut] : [X(s.u), Yp(s.v + Bs / 2) + 2.6]; if (s.gi === gTop) Ln([X(s.u), Yp(s.v + Bs / 2)], [X(s.u), yOut - 1.2], 'APPOGGI', 0.15); LB(q, 'A' + s.n, 2.8); QB([q[0] + 2.6 + String(s.n).length * 1.9, q[1]], s.dz, 2.4); });
      if (d.loc) { const L = d.loc, pp = q => { const w = d.toUV(q.x, q.y); return [X(w[0]), Yp(w[1])]; }, a = pp(L.p1), b = pp(L.p2);
        const dl = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, ex = [(b[0] - a[0]) / dl, (b[1] - a[1]) / dl], ey = [-ex[1], ex[0]];
        const mark = c => { P.push({t: 'circle', c, r: 0.9, layer: 'BARICENTRO', w: 0.25}); Ln([c[0] - 1.4, c[1]], [c[0] + 1.4, c[1]], 'BARICENTRO', 0.2); Ln([c[0], c[1] - 1.4], [c[0], c[1] + 1.4], 'BARICENTRO', 0.2); };
        const arrow = (tip, u) => { const n = [-u[1], u[0]], bb = [tip[0] - 2.3 * u[0], tip[1] - 2.3 * u[1]]; P.push({t: 'poly', pts: [tip, [bb[0] + 0.8 * n[0], bb[1] + 0.8 * n[1]], [bb[0] - 0.8 * n[0], bb[1] - 0.8 * n[1]]], fill: [220, 30, 30], layer: 'BARICENTRO'}); };
        const tx = [b[0] + 7 * ex[0], b[1] + 7 * ex[1]], ty = [a[0] + 13 * ey[0], a[1] + 13 * ey[1]];
        P.push({t: 'pline', pts: [a, tx], layer: 'BARICENTRO', w: 0.3, ltype: 'TRATTOPUNTO'}); arrow(tx, ex);
        Ln(a, ty, 'BARICENTRO', 0.3); arrow(ty, ey); mark(a); mark(b);
        T([tx[0] + 1.5 * ex[0] - 1.5 * ey[0], tx[1] - 3.5], 'x', 4.0, 'BARICENTRO', 'center'); P[P.length - 1].bold = true;
        T([ty[0] - 2.8, ty[1] - 1.5], 'y', 4.0, 'BARICENTRO', 'center'); P[P.length - 1].bold = true;
        const n1 = L.n1 || 'P1', n2 = L.n2 || 'P2';
        // P1: riquadro a sinistra dei cerchi delle travi; P2: sotto la pianta, vicino al punto
        const yBelow = Yp(V0) - 4;
        const lab = (c, side, head, lines) => { const w = Math.max(7, head.length * 2.6 + 3), h = 6.5;
          const x0 = side < 0 ? Math.max(R[0] + 1.5, Math.min(c[0] - 8 - w, xL - 19 - 2.8 - 1.5 - w)) : Math.min(R[0] + R[2] - 1.5 - w, Math.max(R[0] + 1.5, c[0] - w + 6)), y0 = side < 0 ? c[1] + 3 : yBelow - h;
          P.push({t: 'poly', pts: [[x0, y0], [x0 + w, y0], [x0 + w, y0 + h], [x0, y0 + h]], fill: [255, 255, 255], layer: 'BARICENTRO'}); rect(x0, y0, w, h, 'BARICENTRO', 0.18);
          if (side < 0) { const xe = Math.max(x0 + w, Math.min(c[0] - 3, xL - 12)); if (xe > x0 + w) Ln([x0 + w, y0 + 3], [xe, y0 + 3], 'BARICENTRO', 0.15); Ln([xe, y0 + 3], [c[0] - 0.6, c[1] + 0.6], 'BARICENTRO', 0.15); } // sopra i cerchi delle travi
          else Ln([Math.min(x0 + w - 2, Math.max(x0 + 2, c[0])), y0 + h], [c[0], c[1] - 0.9], 'BARICENTRO', 0.15);
          T([x0 + w / 2, y0 + h / 2], head, 3.2, 'BARICENTRO', 'center'); P[P.length - 1].bold = true; };
        const s1 = ex[0] >= 0 ? -1 : 1;
        lab(a, s1, n1); lab(b, -s1, n2); }
    }

    // ---- SEZIONE A-A sulla fila di appoggi scelta, con le note di montaggio sotto
    { const R = RS, HS = R[3] * 0.55, RSd = [R[0], R[1] + R[3] - HS, R[2], HS];
      const at = d.sec.u - 0.12, view = {f: [1, 0, 0], up: [0, 0, 1]};
      const cuts = []; local.forEach(m => cutLines(m, 0, at).forEach(c => cuts.push(c)));
      const pl = [[0, 1, at + 1e-4], [0, -1, at + 0.6]], beyond = local.map(m => clipMesh(m, pl)).filter(m => m.idx.length);
      const onClip = q => pl.some(([a, , v]) => Math.abs(q[a] - v) < 1e-5);
      const edges = beyond.map(m => contourEdges(edgeNormals(m), norm(view.f)).filter(e => !(onClip([e[0], e[1], e[2]]) && onClip([e[3], e[4], e[5]]))));
      const cm = {pos: new Float64Array(cuts.flat(2)), idx: new Uint32Array(0)};
      const hs = hiddenLine(beyond.concat([cm]), edges, view, 1400), segs = dropShort(hs.segs, 0.05, 0.004);
      const line = d.sec.key ? sups.filter(s => s.k + ':' + s.side === d.sec.key) : sups.filter(s => Math.abs(s.u - d.sec.u) < 0.35); // la fila, anche se sfalsata fra le travi
      const u0 = Math.min(hs.umin, ...line.map(s => -s.v - Bs)), u1 = Math.max(hs.umax, ...line.map(s => -s.v + Bs)), v0 = zG, v1 = hs.vmax;
      const S2 = Math.max(100, pick(Math.max((u1 - u0) / (R[2] - 10), (v1 - v0) / (HS - 30)) * 1000)), k2 = 1000 / S2; // al 100 se ci sta
      const cx = R[0] + R[2] / 2, cy = RSd[1] + 14 + (HS - 30) / 2, mp = (U, V) => [cx + (U - (u0 + u1) / 2) * k2, cy + (V - (v0 + v1) / 2) * k2];
      ptitle(R, 'SEZIONE A-A', S2);
      line.forEach(s => { const a = mp(-s.v - Bs / 2, s.z), b = mp(-s.v + Bs / 2, zG); box(a[0], a[1], b[0], b[1], GREY); });
      segs.forEach(sg => { Ln(mp(sg[0], sg[1]), mp(sg[2], sg[3]), 'CONTORNI', 0.22); P[P.length - 1].sub = 'MACROCONCIO_SEZIONE'; });
      cuts.forEach(c => { const a = hs.prj(...c[0]), b = hs.prj(...c[1]); Ln(mp(a[0], a[1]), mp(b[0], b[1]), 'TAGLIO', 0.5); P[P.length - 1].sub = 'MACROCONCIO_SEZIONE'; });
      const g0 = mp(u0, zG), g1 = mp(u1, zG); Ln([g0[0] - 3, g0[1]], [g1[0] + 3, g1[1]], 'CONTORNI', 0.4);
      VIEWS.push({name: 'SEZIONE_A-A', S: S2, box: [R[0], R[1], R[2], R[3] - 9.5]});
      // asse della piattabanda inferiore su ogni blocco
      line.forEach(s => { const q0 = mp(-s.v, zG), q1 = mp(-s.v, s.z); P.push({t: 'pline', pts: [[q0[0], q0[1] - 3], [q1[0], q1[1] + 7]], layer: 'BARICENTRO', w: 0.18, ltype: 'TRATTOPUNTO'}); });
      if (line.length) { const s0 = line.reduce((a, s) => mp(-s.v, 0)[0] < mp(-a.v, 0)[0] ? s : a), q = mp(-s0.v - Bs / 2, (s0.z + zG) / 2); T([q[0] - 1.5, q[1]], 'asse piatt. inf.', 1.8, 'BARICENTRO', 'right'); }
      line.forEach(s => { const q = mp(-s.v, s.z); poly([q, [q[0] - 1.2, q[1] + 1.8], [q[0] + 1.2, q[1] + 1.8]], [0, 0, 0], 'APPOGGI'); T([q[0] + Bs / 2 * k2 + 0.8, q[1] + 2], s.dz, 2.0, 'QUOTE'); LB([q[0], g0[1] - 4.4], 'A' + s.n, 2.6); });
      const ys = g0[1] - 9, xsA = line.map(s => ({u: -s.v, x: mp(-s.v, 0)[0]}));
      if (xsA.length > 1) chain(xsA, ys, null);
      T([R[0] + 2, R[1] + R[3] - 13], 'fila: ' + d.sec.label, 2.0, 'ASSI');
      // note
      let y = RSd[1] - 6; T([R[0] + 2, y], 'NOTE', NOTE_S); P[P.length - 1].bold = true; y -= 5;
      ['1. I blocchi d\'appoggio sono posti in asse alla piattabanda inferiore di ogni trave.',
       '2. Prima dello sgancio dalla gru dei conci delle travi laterali, si prevede il montaggio dei traversi tra la trave centrale e la trave laterale, in modo da impedire il ribaltamento della trave laterale.']
        .forEach(t => { y = note(R[0] + 2, y, t, NOTE_S, R[2] - 6) - 1.4; }); }

    // ---- tabella degli appoggi: su due colonne, coordinate nel sistema locale
    { const top = RT[1] + RT[3], cols = [['App.', 14, 'l'], ['Concio', 32, 'l'], ['Trave', 18, 'l'], ['Quota rel. m (z)', 42, 'r'], ['x loc. m', 40, 'r'], ['y loc. m', 40, 'r']];
      const W = cols.reduce((a, c) => a + c[1], 0), f3 = v => isFinite(v) ? nf(v, 3) : '–';
      T([RT[0] + 2, top - 4.5], 'APPOGGI', 2.8);
      const y0 = top - 8.5, halves = [d.sups.slice(0, nH), d.sups.slice(nH)];
      halves.forEach((rows, h) => { const x0 = RT[0] + 2 + h * 198;
        let x = x0; cols.forEach(c => { T([c[2] === 'r' ? x + c[1] - 2 : x + 1.2, y0 - rowH / 2 - 0.3], c[0], ts, 'TESTI', c[2] === 'r' ? 'right' : 'left'); P[P.length - 1].bold = true; x += c[1]; });
        Ln([x0, y0 - rowH - 0.4], [x0 + W, y0 - rowH - 0.4], 'CORNICE', 0.2);
        rows.forEach((s, i) => { const y = y0 - rowH * (i + 1.5) - 0.6, cells = ['A' + s.n, d.conci[s.k].name, s.g, s.dz, f3(s.xl), f3(s.yl)];
          let xx = x0; cells.forEach((t, j) => { const c = cols[j]; T([c[2] === 'r' ? xx + c[1] - 2 : xx + 1.2, y], t, ts, 'TESTI', c[2] === 'r' ? 'right' : 'left'); if (j === 0) P[P.length - 1].bold = true; xx += c[1]; });
          if (i < rows.length - 1 && rows[i + 1].k !== s.k) Ln([x0, y - rowH / 2], [x0 + W, y - rowH / 2], 'CORNICE', 0.1); }); });
      Ln([RT[0] + 199, y0 + 2], [RT[0] + 199, y0 - rowH * (nH + 1) - 1], 'CORNICE', 0.15);
      const yTo = d.loc && d.loc.yTo ? ` verso ${d.loc.yTo}` : '', nm = d.loc ? d.loc.name : 'T2', n1 = (d.loc && d.loc.n1) || 'P1', n2 = (d.loc && d.loc.n2) || 'P2';
      let y = RT[1] + 10;
      [`– x, y nel sistema locale (origine ${n1}, asse x da ${n1} a ${n2}, y ortogonale${yTo}), ${n1} e ${n2} punti georeferenziati, centri delle estremità della piattabanda superiore di ${nm}; quote all'intradosso della piattabanda inferiore.`,
       '– Il piano di riferimento di montaggio del concio è impostato alla quota 0,00 relativa al punto più basso del macroconcio. Se prevista la traslazione del macroconcio con carrellone, tutte le quote relative (z) devono essere aumentate del margine necessario per poter inserire il carrellone.']
        .forEach(t => { y = note(RT[0] + 2, y, t, NOTE_S, 388); }); }

    // ---- cartiglio
    cartWSC(P, `Appoggi provvisori a terra - ${d.name}`);
    // DXF: foglio A3 a 1:100, ogni finestra (tranne il cartiglio) è un blocco in mm reali inserito con fattore 100/scala;
    // dentro le viste il macroconcio è un blocco a sé
    VIEWS.push({name: 'PROSPETTO', S: SP, box: [RF[0], RF[1], RF[2], RF[3] - 9.5]}, {name: 'PIANTA', S: SP, box: [RP2[0], RP2[1], RP2[2], RP2[3] - 9.5]}, {name: 'TABELLA', S: 100, box: RT});
    tagViews(P, VIEWS); P.sheetScale = 100;
    // le campiture vanno sotto le linee
    const fills = P.filter(p => p.t === 'poly' && p.layer === 'CONCI'), grey = P.filter(p => p.t === 'poly' && p.layer === 'APPOGGI' && p.fill !== undefined && p.fill[0] > 100), rest = P.filter(p => !fills.includes(p) && !grey.includes(p));
    const labs = rest.filter((p, i) => p.top || (p.layer === 'APPOGGI' && (p.t === 'tbox' || (p.t === 'text' && p.bold && rest[i - 1] && rest[i - 1].t === 'tbox')))), rest2 = rest.filter(p => !labs.includes(p));
    const out = [...fills, ...grey, ...rest2, ...labs]; out.sheetScale = 100; out.blockTag = P.blockTag;
    return {prims: out, scale: SP, sheetScale: 100}; // i nomi degli appoggi sopra a tutto
  }

  // ------------------------------------------------------------------ TAVOLA "SAGOMA": pianta + 4 sezioni sotto i golfari
  /** Ritaglia un pezzo con piani assiali: planes = [[asse, segno, valore]] tiene i punti con segno*(p[asse]-valore) >= 0. */
  function clipMesh(m, planes) {
    const P = [], I = [];
    for (let t = 0; t < m.idx.length; t += 3) {
      let poly = [0, 1, 2].map(j => { const i = m.idx[t + j] * 3; return [m.pos[i], m.pos[i + 1], m.pos[i + 2]]; });
      for (const [a, sg, v] of planes) {
        const out = []; for (let i = 0; i < poly.length; i++) {
          const A = poly[i], B = poly[(i + 1) % poly.length], da = sg * (A[a] - v), db = sg * (B[a] - v);
          if (da >= 0) out.push(A);
          if ((da >= 0) !== (db >= 0)) { const k = da / (da - db); out.push([A[0] + (B[0] - A[0]) * k, A[1] + (B[1] - A[1]) * k, A[2] + (B[2] - A[2]) * k]); }
        }
        poly = out; if (poly.length < 3) break;
      }
      if (poly.length < 3) continue;
      const b = P.length / 3; poly.forEach(q => P.push(q[0], q[1], q[2]));
      for (let i = 1; i < poly.length - 1; i++) I.push(b, b + i, b + i + 1);
    }
    return {pos: new Float64Array(P), idx: new Uint32Array(I)};
  }
  /** Linee di taglio: intersezione dei triangoli con il piano p[asse] = valore. */
  /**
   * Spigoli esterni della piattabanda superiore di una trave, alle due estremità.
   * Si parte dalla sezione al golfare (u0, centro v0, semilarghezza hw) e si segue la piattabanda con tagli trasversali;
   * so = lato esterno (+1 / −1 in v). Restituisce [{u, v, z} all'estremità con u minore, {…} con u maggiore].
   */
  function flangeEnds(meshes, u0, v0, hw, so, lm, gi) {
    const ms = meshes.map(m => { let a = Infinity, b = -Infinity, c = Infinity, e = -Infinity; for (let i = 0; i < m.pos.length; i += 3) { if (m.pos[i] < a) a = m.pos[i]; if (m.pos[i] > b) b = m.pos[i]; if (m.pos[i + 1] < c) c = m.pos[i + 1]; if (m.pos[i + 1] > e) e = m.pos[i + 1]; } return {m, a, b, wv: e - c}; });
    const U0 = Math.min(...ms.map(x => x.a)), U1 = Math.max(...ms.map(x => x.b));
    // bordo esterno di un piatto al taglio u: si guarda un elemento alla volta (pezzi accostati, fazzoletti,
    // coprigiunti, mensole e pioli non si mescolano) e si prende il piatto il cui bordo esterno è più vicino a e
    const edgeAt = (u, e) => { if (u <= U0 || u >= U1) return null; let best = null;
      ms.forEach(x => { if (u <= x.a || u >= x.b || x.wv < 0.1 || x.wv > 2.5) return; const pts = []; cutLines(x.m, 0, u).forEach(sg => sg.forEach(q => pts.push(q))); if (!pts.length) return;
        let zt = -Infinity; pts.forEach(q => { if (q[2] > zt) zt = q[2]; }); let lo = Infinity, hi = -Infinity;
        pts.forEach(q => { if (q[2] > zt - 0.1) { if (q[1] < lo) lo = q[1]; if (q[1] > hi) hi = q[1]; } });
        const w = hi - lo; if (!(w <= 1.8)) return; /* anche tratti stretti: all'estremità obliqua il taglio prende solo una punta del piatto */ const v = so > 0 ? hi : lo, dd = Math.abs(v - e);
        if (dd < 0.12 && (!best || dd < best.dd)) best = {v, z: zt, dd}; });
      return best; };
    const refine = (uIn, uOut, e) => { let good = null; for (let i = 0; i < 24; i++) { const m = (uIn + uOut) / 2, f = edgeAt(m, e); if (f) { uIn = m; good = {u: m, f}; } else uOut = m; } return good; };
    const run = dir => {
      const lim = dir < 0 ? U0 : U1, inside = u => dir < 0 ? u > lim : u < lim;
      let u = u0 + 0.00731 * dir, e = v0 + so * hw, f = edgeAt(u, e); if (!f) return null;
      e = f.v; let good = {u, f};
      if (lm && gi != null) { // la linea della trave la dà il modello dei golfari (passo 0,5 m); lo spigolo si trova sui pezzi vicino alla fine
        let uu = u, miss = 0;
        for (let it = 0; it < 400; it++) { const un = uu + dir * 0.5; if (!inside(un)) break; const g = lm.girderAt(gi, un);
          if (g.missing) { if (++miss >= 2) break; uu = un; continue; } miss = 0; uu = un;
          const eg = g.v + so * g.w / 2, fe = edgeAt(un, Math.abs(eg - e) < 0.2 ? eg : e); if (fe && Math.abs(fe.v - e) < 0.2) { e = fe.v; good = {u: un, f: fe}; } }
        u = good.u;
      }
      // si prosegue a passi brevi fino a dove il bordo esterno finisce (le fessure dei giunti fino a 12 cm si saltano)
      const step = 0.1;
      for (let it = 0; it < 6000; it++) { let un = u + dir * step, fn = inside(un) ? edgeAt(un, e) : null;
        if (!fn) for (const k of [0.04, 0.08, 0.12]) { const u2 = un + dir * k; const f2 = inside(u2) ? edgeAt(u2, e) : null; if (f2) { un = u2; fn = f2; break; } }
        if (!fn) { const r = refine(u, inside(un) ? un : lim - dir * 1e-6, e); if (r) good = r; break; }
        u = un; e = fn.v; good = {u, f: fn}; }
      return {u: good.u, v: good.f.v, z: good.f.z};
    };
    const a = run(-1), b = run(1);
    return a && b ? [a, b] : null;
  }
  function cutLines(m, a, v) {
    const out = [];
    for (let t = 0; t < m.idx.length; t += 3) {
      const V = [0, 1, 2].map(j => { const i = m.idx[t + j] * 3; return [m.pos[i], m.pos[i + 1], m.pos[i + 2]]; }), pts = [];
      for (let i = 0; i < 3; i++) { const A = V[i], B = V[(i + 1) % 3], da = A[a] - v, db = B[a] - v;
        if ((da > 0) !== (db > 0)) { const k = da / (da - db); pts.push([A[0] + (B[0] - A[0]) * k, A[1] + (B[1] - A[1]) * k, A[2] + (B[2] - A[2]) * k]); } }
      if (pts.length === 2) out.push(pts);
    }
    return out;
  }
  function buildOutlineSheet(d) {
    const ax = d.ax, pv = [-ax[1], ax[0]], c0 = d.cog;
    const toL = (x, y, z) => { const dx = x - c0[0], dy = y - c0[1]; return [dx * ax[0] + dy * ax[1], dx * pv[0] + dy * pv[1], z - c0[2]]; };
    const local = d.meshes.filter(m => !isMinute(m)).map(m => { const q = new Float64Array(m.pos.length); for (let i = 0; i < q.length; i += 3) { const s = toL(m.pos[i] + d.ref[0], m.pos[i + 1] + d.ref[1], m.pos[i + 2] + d.ref[2]); q[i] = s[0]; q[i + 1] = s[1]; q[i + 2] = s[2]; } return {pos: q, idx: m.idx}; });
    const lugs = d.lugs.map((l, i) => ({...l, n: i + 1, L: toL(l.x, l.y, l.z)})), hook = toL(d.hook[0], d.hook[1], d.hook[2]);
    const z0 = zeroLevel(local), zr = z => z - z0; // quote relative al ±0,00
    const groupBy = (vals, tol) => { const o = []; [...vals].sort((a, b) => a.v - b.v).forEach(x => { const l = o[o.length - 1]; if (l && x.v - l[l.length - 1].v < tol) l.push(x); else o.push([x]); }); return o; };
    // pianta (come prima)
    const PLAN = {f: [0, 0, -1], up: [0, 1, 0]};
    const hp0 = hiddenLine(local, local.map(m => contourEdges(edgeNormals(m), norm(PLAN.f))), PLAN, 1600);
    const HP = {...hp0, segs: dropShort(hp0.segs, 0.4, 0.01)};
    // sezioni: trasversali sulle progressive dei golfari (guardando +u), longitudinali lungo le travi dei golfari (guardando +v)
    const uG = groupBy(lugs.map(l => ({v: l.L[0], l})), 2.5), vG = groupBy(lugs.map(l => ({v: l.L[1], l})), 2.0);
    const uLo = Math.min(...lugs.map(l => l.L[0])) - 2.5, uHi = Math.max(...lugs.map(l => l.L[0])) + 2.5;
    const secs = [];
    uG.forEach(g => { const us = g.map(x => x.v), c = Math.min(...us) - 0.15;
      secs.push({kind: 'T', axis: 0, at: c, far: Math.max(...us) + 0.6, lat: [], view: {f: [1, 0, 0], up: [0, 0, 1]}, lugs: g.map(x => x.l)}); });
    vG.slice().reverse().forEach(g => { const vs = g.map(x => x.v), c = Math.min(...vs) - 0.8;
      secs.push({kind: 'L', axis: 1, at: c, far: c + 2.2, lat: [[0, 1, uLo], [0, -1, uHi]], view: {f: [0, 1, 0], up: [0, 0, 1]}, lugs: g.map(x => x.l)}); });
    secs.forEach((sc, i) => {
      sc.n = i + 1;
      const latM = sc.lat.length ? local.map(m => clipMesh(m, sc.lat)) : local;
      const cuts = []; latM.forEach(m => cutLines(m, sc.axis, sc.at).forEach(c => cuts.push(c)));
      const pl = [...sc.lat, [sc.axis, 1, sc.at + 1e-4], [sc.axis, -1, sc.far]];
      const beyond = local.map(m => clipMesh(m, pl)).filter(m => m.idx.length);
      const onClip = q => pl.some(([a, , v]) => Math.abs(q[a] - v) < 1e-5);
      const edges = beyond.map(m => contourEdges(edgeNormals(m), norm(sc.view.f)).filter(e => !(onClip([e[0], e[1], e[2]]) && onClip([e[3], e[4], e[5]]))));
      // anche le linee di taglio entrano nella mesh di riferimento per le estensioni
      const ref = beyond.length ? beyond : [{pos: new Float64Array(cuts.flat(2)), idx: new Uint32Array(0)}];
      const h = hiddenLine(ref.concat([{pos: new Float64Array(cuts.flat(2)), idx: new Uint32Array(0)}]), edges, sc.view, 1400);
      sc.h = {...h, segs: dropShort(h.segs, 0.08, 0.005)};
      sc.cut = cuts.map(c => { const a = h.prj(...c[0]), b = h.prj(...c[1]); return [a[0], a[1], b[0], b[1]]; });
    });
    // estensioni (con golfari) e scale
    const extOf = (h, pts) => { let u0 = h.umin, u1 = h.umax, v0 = h.vmin, v1 = h.vmax; pts.forEach(p => { const q = h.prj(p[0], p[1], p[2]); u0 = Math.min(u0, q[0]); u1 = Math.max(u1, q[0]); v0 = Math.min(v0, q[1]); v1 = Math.max(v1, q[1] + 1.2); }); return {u0, u1, v0, v1}; };
    const top = 287, bot = 50;
    const R = {plan: [12, 197, 270, 90], tab: [284, 197, 124, 90]};
    const nT = secs.filter(x => x.kind === 'T').length, nL = secs.length - nT;
    let iT = 0, iL = 0;
    secs.forEach(sc => { if (sc.kind === 'T') { const w = 396 / Math.max(1, nT); sc.r = [12 + w * iT++, 124, w - 2, 71]; } else { const w = 396 / Math.max(1, nL); sc.r = [12 + w * iL++, bot, w - 2, 72]; } });
    const EP = extOf(HP, [hook, ...lugs.map(l => l.L)]); EP.v1 -= 1.2;
    const need = (e, r) => Math.max((e.u1 - e.u0) / (r[2] - 24), (e.v1 - e.v0) / (r[3] - 22)) * 1000;
    const pick = x => SCALES.find(s => s >= x) || 5000;
    const SP = pick(Math.max((EP.u1 - EP.u0) / (R.plan[2] - 50), (EP.v1 - EP.v0) / (R.plan[3] - 46)) * 1000);
    secs.forEach(sc => { sc.e = extOf(sc.h, sc.lugs.map(l => l.L)); });
    const ST = pick(Math.max(0, ...secs.filter(x => x.kind === 'T').map(sc => need(sc.e, sc.r))));
    const SL = pick(Math.max(0, ...secs.filter(x => x.kind === 'L').map(sc => need(sc.e, sc.r))));
    const P = [];
    const Ln = (a, b, layer, w) => P.push({t: 'line', a, b, layer: layer || 'CONTORNI', w: Math.max(0.18, (w || 0.25) * 1.5)});
    const T = (p, txt, size, layer, align) => P.push({t: 'text', p, txt: String(txt), s: (size || 2.5) * 1.5, layer: layer || 'TESTI', align: align || 'left'});
    const C = (c, r, layer, w) => P.push({t: 'circle', c, r, layer: layer || 'BARICENTRO', w: w || 0.35});
    const SEC = (c, r, a0, a1, layer) => P.push({t: 'sector', c, r, a0, a1, layer: layer || 'BARICENTRO'});
    const rect = (x, y, w, h, layer, wt) => { Ln([x, y], [x + w, y], layer, wt); Ln([x + w, y], [x + w, y + h], layer, wt); Ln([x + w, y + h], [x, y + h], layer, wt); Ln([x, y + h], [x, y], layer, wt); };
    const cogSym = (c, r) => { C(c, r); SEC(c, r, 0, 90); SEC(c, r, 180, 270); };
    const dashed = (a, b, layer) => { const ly = layer || 'ASSI'; P.push({t: 'pline', pts: [a, b], layer: ly, w: 0.13, ltype: ly === 'ASSI' ? null : 'NASCOSTA'}); }; // un'unica polilinea tratteggiata
    const mm = v => nf(Math.abs(v) * 1000, 0);
    const hd = (xa, xb, y, txt) => dimOf(P, {a: [xa, y], b: [xb, y], d: [xb, y], ang: 0, txt}, () => { Ln([xa, y], [xb, y], 'QUOTE', 0.18); Ln([xa, y - 1.3], [xa, y + 1.3], 'QUOTE', 0.18); Ln([xb, y - 1.3], [xb, y + 1.3], 'QUOTE', 0.18); T([(xa + xb) / 2, y + 1], txt, 2.1, 'QUOTE', 'center'); });
    const vd = (ya, yb, x, txt, left) => dimOf(P, {a: [x, ya], b: [x, yb], d: [x, yb], ang: 90, txt}, () => { Ln([x, ya], [x, yb], 'QUOTE', 0.18); Ln([x - 1.3, ya], [x + 1.3, ya], 'QUOTE', 0.18); Ln([x - 1.3, yb], [x + 1.3, yb], 'QUOTE', 0.18); T([x + (left ? -1.5 : 1.5), (ya + yb) / 2], txt, 2.1, 'QUOTE', left ? 'right' : 'left'); });
    const mapper = (h, e, r, S) => { const k2 = 1000 / S, cu = (e.u0 + e.u1) / 2, cv = (e.v0 + e.v1) / 2, ox = r[0] + r[2] / 2, oy = r[1] + r[3] / 2 - 1;
      const map = (u, v) => [ox + (u - cu) * k2, oy + (v - cv) * k2]; return {k2, map, pm: p => { const q = h.prj(p[0], p[1], p[2]); return map(q[0], q[1]); }}; };
    rect(5, 5, 410, 287, 'CORNICE', 0.5);
    rect(...R.plan, 'CORNICE', 0.18); rect(...R.tab, 'CORNICE', 0.18); secs.forEach(sc => rect(...sc.r, 'CORNICE', 0.18));
    // ---- pianta
    { const r = R.plan, {k2, map, pm} = mapper(HP, EP, r, SP), hpp = pm(hook), cp = pm([0, 0, 0]);
      HP.segs.forEach(sg => { Ln(map(sg[0], sg[1]), map(sg[2], sg[3]), 'CONTORNI', 0.3); P[P.length - 1].sub = 'MACROCONCIO_PIANTA'; });
      T([r[0] + 2, r[1] + r[3] - 4], 'PIANTA   1:' + SP, 2.8);
      dashed([r[0] + 4, cp[1]], [r[0] + r[2] - 4, cp[1]]); dashed([cp[0], r[1] + 4], [cp[0], r[1] + r[3] - 8]);
      const ext = {top: map(0, HP.vmax)[1], bot: map(0, HP.vmin)[1], left: map(HP.umin, 0)[0], right: map(HP.umax, 0)[0]};
      lugs.forEach(l => { const lp = pm(l.L); Ln(lp, hpp, 'FUNI', 0.7); C(lp, Math.max(1.3, 0.15 * k2), 'GOLFARI', 0.6); const ox = lp[0] < cp[0] ? -1 : 1, up = l.L[1] >= 0, q = [lp[0] + ox * 9, up ? ext.top + 15.5 : ext.bot - 17.5];
        Ln(lp, [q[0], q[1] + (up ? -1.5 : 3.5)], 'FUNI', 0.15); P.push({t: 'tbox', p: q, txt: 'F' + l.n, s: 3.2 * 1.5, layer: 'FUNI', align: 'center'}); P.push({t: 'text', p: q, txt: 'F' + l.n, s: 3.2 * 1.5, layer: 'FUNI', align: 'center', bold: true});
        const yq = up ? ext.top + 8.5 : ext.bot - 8.5; Ln(lp, [lp[0], yq + (up ? 1.5 : -1.5)], 'QUOTE', 0.12); hd(Math.min(lp[0], cp[0]), Math.max(lp[0], cp[0]), yq, `X ${mm(l.L[0])}`);
        const xq = ox < 0 ? ext.left - 7 : ext.right + 7; Ln(lp, [xq + (ox < 0 ? -1.5 : 1.5), lp[1]], 'QUOTE', 0.12); vd(Math.min(lp[1], cp[1]), Math.max(lp[1], cp[1]), xq, `Y ${mm(l.L[1])}`, ox < 0);
        if (false) T([0, 0], 'F' + l.n, 2.4, 'FUNI', ox < 0 ? 'right' : 'left'); });
      cogSym(cp, 2.6); { const tx = `COG = ${nf(d.weight, 1)} t`, tp = [cp[0] + 11, cp[1] + 4.2], ts = 3.3; P.push({t: 'tbox', p: tp, txt: tx, s: ts, layer: 'BARICENTRO'}); P.push({t: 'text', p: tp, txt: tx, s: ts, layer: 'BARICENTRO', align: 'left'}); }
      // tracce delle sezioni
      const vMin = HP.vmin - 0.6, vMax = HP.vmax + 0.6;
      const arrow = (p, dir) => { const a = 4, b = 1.4, q = [p[0] + dir[0] * a, p[1] + dir[1] * a]; Ln(p, q, 'SEZIONI', 0.3); Ln(q, [q[0] - dir[0] * b * 1.4 + dir[1] * b, q[1] - dir[1] * b * 1.4 - dir[0] * b], 'SEZIONI', 0.3); Ln(q, [q[0] - dir[0] * b * 1.4 - dir[1] * b, q[1] - dir[1] * b * 1.4 + dir[0] * b], 'SEZIONI', 0.3); };
      secs.forEach(sc => {
        let A, B, dir;
        if (sc.kind === 'T') { A = pm([sc.at, vMin, 0]); B = pm([sc.at, vMax, 0]); dir = [1, 0]; A[1] = Math.max(A[1], r[1] + 3); B[1] = Math.min(B[1], r[1] + r[3] - 7); }
        else { A = pm([uLo, sc.at, 0]); B = pm([uHi, sc.at, 0]); dir = [0, 1]; }
        const L = Math.hypot(B[0] - A[0], B[1] - A[1]), n = Math.max(1, Math.floor(L / 6));
        for (let i = 0; i < n; i++) { const t0 = i / n, t1 = (i + 0.7) / n; Ln([A[0] + (B[0] - A[0]) * t0, A[1] + (B[1] - A[1]) * t0], [A[0] + (B[0] - A[0]) * t1, A[1] + (B[1] - A[1]) * t1], 'SEZIONI', 0.25); }
        [sc.kind === 'T' ? B : A].forEach(p => { arrow(p, dir); T(sc.kind === 'T' ? [p[0] + 4, p[1] + (p === A ? -2.5 : 1)] : [p[0] + (p === A ? -2 : 2), p[1] + 3.5], String(sc.n), 3.2, 'SEZIONI', sc.kind === 'T' ? 'left' : (p === A ? 'right' : 'left')); });
      });
    }
    // ---- sezioni
    secs.forEach(sc => {
      const r = sc.r, S = sc.kind === 'T' ? ST : SL, {k2, map, pm} = mapper(sc.h, sc.e, r, S);
      sc.h.segs.forEach(sg => { Ln(map(sg[0], sg[1]), map(sg[2], sg[3]), 'CONTORNI', 0.25); P[P.length - 1].sub = `MACROCONCIO_SEZIONE_${sc.n}`; });
      sc.cut.forEach(sg => { Ln(map(sg[0], sg[1]), map(sg[2], sg[3]), 'TAGLIO', 0.6); P[P.length - 1].sub = `MACROCONCIO_SEZIONE_${sc.n}`; });
      T([r[0] + 2, r[1] + r[3] - 4], `SEZIONE ${sc.n}-${sc.n}   1:${S}`, 2.8);
      const cp = pm([sc.kind === 'T' ? sc.at : 0, sc.kind === 'T' ? 0 : sc.at, 0]);
      dashed([cp[0], r[1] + 3], [cp[0], r[1] + r[3] - 7]); T([cp[0] + 1, r[1] + 4], 'asse baricentro', 1.7, 'ASSI');
      { const y0 = pm([0, 0, z0])[1], xl = map(sc.h.umin, 0)[0] - 3, xr = Math.min(map(sc.h.umax, 0)[0] + 3, r[0] + r[2] - 24);
        Ln([xl, y0], [xr + 12, y0], 'QUOTE', 0.25); Ln([xr + 5, y0], [xr + 3.3, y0 + 3], 'QUOTE', 0.25); Ln([xr + 5, y0], [xr + 6.7, y0 + 3], 'QUOTE', 0.25); Ln([xr + 3.3, y0 + 3], [xr + 6.7, y0 + 3], 'QUOTE', 0.25);
        T([xr + 8, y0 + 3.4], '±0,00', 2.3, 'QUOTE');
        const yc = pm([0, 0, 0])[1]; cogSym([cp[0], yc], 1.6); { const tp = [cp[0] + 2.8, yc - 3.4], tx = `COG ${lvl(zr(0))}`; P.push({t: 'tbox', p: tp, txt: tx, s: 2.0 * 1.5, layer: 'BARICENTRO'}); T(tp, tx, 2.0, 'BARICENTRO'); } }
      let yTop = -Infinity;
      sc.lugs.forEach(l => {
        const lp = pm(l.L), a = (sc.kind === 'T' ? 0.08 : 0.275) * k2, hh = 0.3 * k2;
        Ln([lp[0] - a, lp[1]], [lp[0] + a, lp[1]], 'GOLFARI', 0.35); Ln([lp[0] - a, lp[1]], [lp[0] - a * 0.5, lp[1] + hh], 'GOLFARI', 0.35);
        Ln([lp[0] + a, lp[1]], [lp[0] + a * 0.5, lp[1] + hh], 'GOLFARI', 0.35); Ln([lp[0] - a * 0.5, lp[1] + hh], [lp[0] + a * 0.5, lp[1] + hh], 'GOLFARI', 0.35);
        const tp = [lp[0], lp[1] + hh], hq = pm(hook), dx = hq[0] - tp[0], dy = hq[1] - tp[1], dl = Math.hypot(dx, dy) || 1, len = 12;
        const ep = [tp[0] + dx / dl * len, tp[1] + dy / dl * len]; Ln(tp, ep, 'FUNI', 0.45);
        { const q = [ep[0] + (dx < 0 ? -1.5 : 1.5), ep[1] + 1.5], al = dx < 0 ? 'right' : 'left'; P.push({t: 'tbox', p: q, txt: 'F' + l.n, s: 2.8 * 1.5, layer: 'FUNI', align: al}); T(q, 'F' + l.n, 2.8, 'FUNI', al); P[P.length - 1].bold = true; }
        T([lp[0] + (dx < 0 ? a + 1.5 : -a - 1.5), lp[1] + hh + 2.2], lvl(zr(l.L[2])), 1.9, 'QUOTE', dx < 0 ? 'left' : 'right');
        yTop = Math.max(yTop, ep[1]);
      });
      // quote dei golfari dall'asse del baricentro
      const yq = Math.min(yTop + 7, r[1] + r[3] - 9);
      sc.lugs.forEach(l => { const x = pm(l.L)[0]; hd(Math.min(x, cp[0]), Math.max(x, cp[0]), yq, mm(sc.kind === 'T' ? l.L[1] : l.L[0])); });
    });
    // tabella
    const t = R.tab, x0 = t[0] + 2; let y = t[1] + t[3] - 5;
    T([x0, y], 'GOLFARI E FUNI', 2.43); y -= 6;
    const cols = [0, 9, 19, 33, 46, 61, 76];
    ['', 'Trave', 'Carico t', 'Tiro t', 'Angolo', 'Fune m', 'Grillo'].forEach((h, i) => { T([x0 + cols[i], y], h, 2.0); P[P.length - 1].bold = true; }); y -= 2.5; Ln([x0, y], [t[0] + t[2] - 2, y], 'CORNICE', 0.13); y -= 5;
    lugs.forEach(l => { const row = ['F' + l.n, l.g || '', nf(l.P, 1), nf(l.T, 1), nf(l.alpha, 1) + '°', nf(l.Ls, 2)];
      row.forEach((v, j) => { T([x0 + cols[j], y], v, 2.34); if (j === 0 || j === 3) P[P.length - 1].bold = true; });
      T([x0 + cols[6], y], String(l.type || l.shackle || '–').replace(/^Grillo\s+/i, ''), 1.9); y -= 8.5; });
    y -= 1; T([x0, y], `Tiro max ${nf(Math.max(...lugs.map(l => l.T)), 1)} t${d.skl && d.skl !== 1 ? ' · SKL ' + nf(d.skl, 2) + ' nelle verifiche' : ''}`, 2.43); P[P.length - 1].bold = true; y -= 6.5;
    T([x0, y], `Gancio sopra il baricentro, quota ${lvl(zr(hook[2]))} m`, 2.17); y -= 5.5;
    T([x0, y], `COG a quota ${lvl(zr(0))} m`, 2.17); y -= 5.5;
    T([x0, y], `Golfari a ${[...new Set(lugs.map(l => lvl(zr(l.L[2]))))].join(' / ')} m`, 2.17); y -= 5.5;
    // cartiglio
    tagViews(P, [{name: 'PIANTA', S: SP, box: R.plan}, ...secs.map(sc => ({name: `SEZIONE_${sc.n}-${sc.n}`, S: sc.kind === 'T' ? ST : SL, box: sc.r})), {name: 'TABELLA', S: 100, box: R.tab}]);
    P.sheetScale = 100;
    cartWSC(P, `Schema di sollevamento - ${d.name}`, [`Peso ${nf(d.weight, 2)} t · ${lugs.length} golfari · pianta 1:${SP}, sezioni 1:${ST}${nL ? ' / 1:' + SL : ''} · gruppo ${d.group || ''} · COG nel modello  X ${nf(c0[0], 3)}  Y ${nf(c0[1], 3)}  Z ${nf(c0[2], 3)} m`]);
    return {prims: P, scale: SP, sheetScale: 100};
  }

  // ------------------------------------------------------------------ TAVOLA DI SOLLEVAMENTO (golfari e funi)
  /**
   * d = {meshes (rel. ref), ref, cog (ass.), ax:[ax,ay], lugs:[{x,y,z,label,T,P,alpha,Ls,g,type,shackle}], hook:[x,y,z],
   *      name, weight, project, model, group, drawBolts, fd}
   */
  /** golfare in prospetto: piastra con i lati tangenti al tondo, foro; la piastra è lungo l'asse (ruotata di phi se orientata verso il gancio) */
  function lugFront(l, G, pm, Ln, C, k2) {
    const Lh = +G.L / 2000, ev = +G.ev / 1000, R = +G.R / 1000, r0 = (+G.d0 || 0) / 2000, cs = Math.abs(Math.cos(l.phi || 0)) || 1;
    const P = (u, z) => pm([l.L[0] + u * cs, l.L[1], l.L[2] + z]);
    const tan = s => { const dx = s * Lh, dy = -ev, D = Math.hypot(dx, dy); if (D <= R) return [s * Lh, ev - Math.sqrt(Math.max(0, R * R - Lh * Lh))];
      const ph = Math.atan2(dy, dx), be = Math.acos(R / D), c = [ph + be, ph - be].map(a => [R * Math.cos(a), ev + R * Math.sin(a)]); return s * c[0][0] > s * c[1][0] ? c[0] : c[1]; };
    const tr = tan(1), tl = tan(-1);
    Ln(P(-Lh, 0), P(Lh, 0), 'GOLFARI', 0.35); Ln(P(Lh, 0), P(tr[0], tr[1]), 'GOLFARI', 0.35); Ln(P(-Lh, 0), P(tl[0], tl[1]), 'GOLFARI', 0.35);
    let a0 = Math.atan2(tr[1] - ev, tr[0]), a1 = Math.atan2(tl[1] - ev, tl[0]); if (a1 < a0) a1 += 2 * Math.PI;
    const N = 24; let q = P(tr[0], tr[1]); for (let i = 1; i <= N; i++) { const a = a0 + (a1 - a0) * i / N, q2 = P(R * Math.cos(a), ev + R * Math.sin(a)); Ln(q, q2, 'GOLFARI', 0.35); q = q2; }
    if (r0 > 0) C(P(0, ev), Math.max(0.3, r0 * k2), 'GOLFARI');
  }
  function buildLugSheet(d) {
    if (d.outline) return buildOutlineSheet(d);
    const ax = d.ax, pv = [-ax[1], ax[0]], c0 = d.cog;
    const toL = (x, y, z) => { const dx = x - c0[0], dy = y - c0[1]; return [dx * ax[0] + dy * ax[1], dx * pv[0] + dy * pv[1], z - c0[2]]; };
    const draw = d.meshes.filter(m => d.outline ? !isMinute(m) : (d.drawBolts || !m.bolt));
    const local = draw.map(m => { const q = new Float64Array(m.pos.length); for (let i = 0; i < q.length; i += 3) { const s = toL(m.pos[i] + d.ref[0], m.pos[i + 1] + d.ref[1], m.pos[i + 2] + d.ref[2]); q[i] = s[0]; q[i + 1] = s[1]; q[i + 2] = s[2]; } return {pos: q, idx: m.idx}; });
    const edges = d.outline ? null : local.map(m => featureEdges(m, 25)), EN = local.map(edgeNormals); // contorni: tondi e barre si vedono anche senza spigoli vivi
    const HK = (d.hooks || [d.hook]).map(h => toL(h[0], h[1], h[2])), hook = HK[0], multi = HK.length > 1; // più gru: un gancio per gru
    const lugs = d.lugs.map(l => ({...l, L: toL(l.x, l.y, l.z), H: HK[l.hk || 0]}));
    const LONG = new Set(multi ? lugs.map((l, i) => [i, +l.Ls || 0]).sort((a, c) => c[1] - a[1]).slice(0, Math.floor(lugs.length / 2)).map(x => x[0]) : []); // le funi più lunghe (4 su 8)
    const gen = !!d.hooks; let SIDEROWS = 0; // presa con gru su punti scelti
    const z0 = gen ? Math.min(...local.map(m => { let z = Infinity; for (let i = 2; i < m.pos.length; i += 3) z = Math.min(z, m.pos[i]); return z; })) : zeroLevel(local), zr = z => z - z0; // quote relative al ±0,00 (prese: sotto il pezzo)
    const VIEWS = {front: {f: [0, 1, 0], up: [0, 0, 1], title: 'PROSPETTO'}, plan: {f: [0, 0, -1], up: [0, 1, 0], title: 'PIANTA'}, side: {f: [1, 0, 0], up: [0, 0, 1], title: 'SEZIONE TRASVERSALE'}};
    const H = {}; for (const k in VIEWS) H[k] = d.outline ? (h => ({...h, segs: dropShort(h.segs, 0.4, 0.01)}))(hiddenLine(local, EN.map(en => contourEdges(en, norm(VIEWS[k].f))), VIEWS[k], 1600)) : hiddenLine(local, edges.map((e, i) => e.concat(contourEdges(EN[i], norm(VIEWS[k].f)))), VIEWS[k], 1400);
    // ingombri comprensivi di funi e gancio
    const ext = k => { const h = H[k]; let u0 = h.umin, u1 = h.umax, v0 = h.vmin, v1 = h.vmax; [...HK, ...lugs.map(l => l.L)].forEach(p => { const q = h.prj(p[0], p[1], p[2]); u0 = Math.min(u0, q[0]); u1 = Math.max(u1, q[0]); v0 = Math.min(v0, q[1]); v1 = Math.max(v1, q[1]); }); return {u0, u1, v0, v1}; };
    const E = {front: ext('front'), plan: ext('plan'), side: ext('side')};
    const top = 287, bot = 50;
    const R = {front: [12, top - 125, 270, 125], plan: [12, bot, 270, top - 125 - bot], side: [284, top - 125, 124, 125], tab: [284, bot, 124, top - 125 - bot]};
    const mU = k => k === 'plan' ? (multi ? 40 : 30) : multi ? 56 : 30, mV = k => k === 'plan' && multi ? 26 + 10 * Math.max(lugs.filter(l => l.L[1] >= 0).length, lugs.filter(l => l.L[1] < 0).length) : k === 'side' && multi ? 60 : k !== 'plan' && multi ? 46 : 26;
    const need = k => { const e = E[k], r = R[k]; return Math.max((e.u1 - e.u0) / (r[2] - mU(k)), (e.v1 - e.v0) / (r[3] - mV(k))) * 1000; };
    const S = SCALES.find(s => s >= Math.max(need('front'), need('plan'), need('side'))) || 5000;
    const P = [];
    const Ln = (a, b, layer, w) => P.push({t: 'line', a, b, layer: layer || 'CONTORNI', w: w || 0.25});
    const T = (p, txt, size, layer, align) => P.push({t: 'text', p, txt: String(txt), s: (size || 2.5) * 1.3, layer: layer || 'TESTI', align: align || 'left'});
    const C = (c, r, layer) => P.push({t: 'circle', c, r, layer: layer || 'BARICENTRO'});
    const SEC = (c, r, a0, a1, layer) => P.push({t: 'sector', c, r, a0, a1, layer: layer || 'BARICENTRO'});
    const rect = (x, y, w, h, layer, wt) => { Ln([x, y], [x + w, y], layer, wt); Ln([x + w, y], [x + w, y + h], layer, wt); Ln([x + w, y + h], [x, y + h], layer, wt); Ln([x, y + h], [x, y], layer, wt); };
    const cogSym = (c, r) => { C(c, r); SEC(c, r, 0, 90); SEC(c, r, 180, 270); };
    const dashed = (a, b, layer) => { const ly = layer || 'ASSI'; P.push({t: 'pline', pts: [a, b], layer: ly, w: 0.13, ltype: ly === 'ASSI' ? null : 'NASCOSTA'}); }; // un'unica polilinea tratteggiata
    const mm = v => nf(Math.abs(v) * 1000, 0);
    // raggruppa valori vicini (golfari di due travi quasi alla stessa progressiva): una quota con i due valori
    const clusters = vals => { const sorted = [...vals].sort((a, b) => a - b), out = [];
      sorted.forEach(v => { const l = out[out.length - 1]; if (l && Math.abs(v - l.vals[l.vals.length - 1]) < 0.25) l.vals.push(v); else out.push({vals: [v]}); });
      return out.map(c => ({v: c.vals.reduce((a, b) => a + b, 0) / c.vals.length, txt: [...new Set(c.vals.map(x => mm(x)))].join(' / ')})); };
    rect(5, 5, 410, 287, 'CORNICE', 0.5);
    for (const k of ['front', 'plan', 'side', 'tab']) rect(...R[k], 'CORNICE', 0.18);
    function place(k) {
      const h = H[k], e = E[k], r = R[k], k2 = 1000 / S;
      const cu = (e.u0 + e.u1) / 2, cv = (e.v0 + e.v1) / 2, ox = r[0] + r[2] / 2 - 4, oy = r[1] + r[3] / 2 + 2;
      const map = (u, v) => [ox + (u - cu) * k2, oy + (v - cv) * k2];
      const pm = p => { const q = h.prj(p[0], p[1], p[2]); return map(q[0], q[1]); };
      if (!d.outline && local.length <= 4000) { const f = norm(VIEWS[k].f); local.forEach(m => { const q = m.pos, pts = []; const st = Math.max(3, Math.floor(q.length / 3 / (local.length > 600 ? 60 : 400)) * 3);
          for (let i = 0; i < q.length; i += st) { const r2 = h.prj(q[i], q[i + 1], q[i + 2]); pts.push(map(r2[0], r2[1])); }
          const hl = hull2(pts); if (hl.length >= 3) { P.push({t: 'poly', pts: hl, fill: [222, 226, 232], layer: 'RETINI8'}); P[P.length - 1].sub = 'MACROCONCIO_' + VN[k]; } }); }
      h.segs.forEach(sg => { Ln(map(sg[0], sg[1]), map(sg[2], sg[3]), 'CONTORNI', d.outline ? 0.4 : 0.3); P[P.length - 1].sub = 'MACROCONCIO_' + VN[k]; });
      T([r[0] + 2, r[1] + r[3] - 4], VIEWS[k].title + (d.outline ? ' (sagoma)' : '') + '   1:' + S, 2.8);
      const cp = pm([0, 0, 0]), hp = pm(hook);
      // asse baricentro
      if (k !== 'plan') dashed([cp[0], r[1] + 4], [cp[0], r[1] + r[3] - 8], 'ASSI'), T([cp[0] + 1, r[1] + 8], 'asse baricentro', 1.8, 'ASSI');
      else { dashed([r[0] + 4, cp[1]], [r[0] + r[2] - 4, cp[1]], 'ASSI'); dashed([cp[0], r[1] + 4], [cp[0], r[1] + r[3] - 8], 'ASSI'); }
      // funi
      const grp = new Map(); // golfari che in questa vista cadono nello stesso punto: etichetta unica
      const fl = i => LONG.has(i) ? 'FUNI2' : 'FUNI'; // con più gru le funi più lunghe in viola
      lugs.forEach((l, i) => { const lp = pm([l.L[0], l.L[1], l.L[2] + (l.ev != null ? l.ev : 0.16)]), hq = pm(l.H); Ln(lp, hq, fl(i), k === 'plan' ? 1.0 : 0.6);
        let gk = [...grp.keys()].find(kk => Math.hypot(grp.get(kk).lp[0] - lp[0], grp.get(kk).lp[1] - lp[1]) < 4.5); if (gk == null) { gk = grp.size; grp.set(gk, {lp, hp: hq, ids: [], al: []}); } grp.get(gk).ids.push(i + 1); grp.get(gk).al.push(l.alpha); });
      const nRowT = 1, nRowB = 1; // righe di quote sopra/sotto la pianta
      const placed = [];
      grp.forEach(gq => { const lp = gq.lp, hq = gq.hp, mid = [(lp[0] + hq[0]) / 2, (lp[1] + hq[1]) / 2], left = lp[0] < hq[0] - 0.5, lab = gq.ids.map(x => 'F' + x).join('/');
        if (k === 'plan') { // fuori dalla struttura: sopra i golfari in alto, sotto quelli in basso, su fondo bianco
          const ext = {top: map(0, h.vmax)[1], bot: map(0, h.vmin)[1]};
          const nSide = lugs.filter(l => (l.L[1] >= 0) === (lp[1] >= cp[1])).length, up = lp[1] >= cp[1], off = multi ? 10 + 5 * nSide : 15, q = [lp[0], up ? ext.top + off : ext.bot - off - 2], sz = 3.2, ly = fl(gq.ids[0] - 1);
          Ln(lp, [q[0], q[1] + (up ? -1.5 : 3.5)], ly, 0.15);
          P.push({t: 'tbox', p: q, txt: lab, s: sz * 1.3, layer: ly, align: 'center'}); T(q, lab, sz, ly, 'center'); P[P.length - 1].bold = true;
        } else { const ly = fl(gq.ids[0] - 1), al = multi ? (left ? 'right' : 'left') : 'center', q = multi ? [mid[0] + (left ? -3.5 : 3.5), mid[1] + 1] : [mid[0] + (left ? -2.5 : 2.5), mid[1] + 1.5];
          while (placed.some(o => Math.abs(o[0] - q[0]) < (multi ? 16 : 12) && Math.abs(o[1] - q[1]) < 5.5)) q[1] -= 6; placed.push(q.slice());
          P.push({t: 'tbox', p: q, txt: lab, s: 3.0 * 1.3, layer: ly, align: al}); T(q, lab, 3.0, ly, al); P[P.length - 1].bold = true; }
        if (k === 'front' && !multi) T([lp[0] + (left ? -2 : 2), lp[1] - 6], gq.al.map(a => nf(a, 1) + '°').join(' / '), 2.1, 'QUOTE', left ? 'right' : 'left'); });
      // golfari
      lugs.forEach(l => { const lp = pm(l.L); const G = d.lugGeo; if (k === 'front' && G && +G.L > 0 && +G.R > 0 && +G.ev > 0) { lugFront(l, G, pm, Ln, C, k2); return; } if (k === 'front') { const a = 0.275 * k2, hh = 0.3 * k2; Ln([lp[0] - a, lp[1]], [lp[0] + a, lp[1]], 'GOLFARI', 0.35); Ln([lp[0] - a, lp[1]], [lp[0] - a * 0.4, lp[1] + hh], 'GOLFARI', 0.35); Ln([lp[0] + a, lp[1]], [lp[0] + a * 0.4, lp[1] + hh], 'GOLFARI', 0.35); Ln([lp[0] - a * 0.4, lp[1] + hh], [lp[0] + a * 0.4, lp[1] + hh], 'GOLFARI', 0.35); }
        else { C(lp, Math.max(0.8, 0.12 * k2), 'GOLFARI'); } });
      // gancio
      const hSeen = []; HK.forEach((H, j) => { const q = pm(H); C(q, 1.6, 'FUNI'); Ln([q[0], q[1] + 1.6], [q[0], q[1] + 6], 'FUNI', 0.35);
        const dup = hSeen.some(o => Math.hypot(o[0] - q[0], o[1] - q[1]) < 3); hSeen.push(q); if (dup) return;
        if (k !== 'plan') T([q[0] + 2.5, q[1] + 4], `Gancio ${multi ? (HK.slice(j + 1).some(H2 => Math.hypot(...pm(H2).map((v, i) => v - q[i])) < 3) ? 'gru ' + HK.map((_, i) => i + 1).slice(j).join('-') : 'gru ' + (j + 1)) : 'gru'}  ${lvl(zr(H[2]))}`, 2.2, 'FUNI');
        else if (multi) { T([q[0] + 2.5, q[1] + 2.5], 'Gru ' + (j + 1), 2.4, 'FUNI'); P[P.length - 1].bold = true; } });
      if (k !== 'plan') { // livello ±0,00 e quote dei golfari
        const y0 = pm([0, 0, z0])[1], xr = Math.min(map(h.umax, 0)[0] + 3, r[0] + r[2] - 22), xl = map(h.umin, 0)[0] - 3;
        Ln([xl, y0], [xr + 10, y0], 'QUOTE', 0.25); Ln([xr + 4, y0], [xr + 2.5, y0 + 2.6], 'QUOTE', 0.25); Ln([xr + 4, y0], [xr + 5.5, y0 + 2.6], 'QUOTE', 0.25); Ln([xr + 2.5, y0 + 2.6], [xr + 5.5, y0 + 2.6], 'QUOTE', 0.25);
        T([xr + 6.5, y0 + 3], '±0,00', 2.4, 'QUOTE');
        const seen = new Set(); lugs.forEach(l => { const lp = pm(l.L), key = Math.round(lp[0] / 6); if (seen.has(key)) return; seen.add(key); const out = lp[0] < pm(l.H)[0] ? -1 : 1; T([lp[0] + out * 3.5, lp[1] + 3.5], lvl(zr(l.L[2])), 2.0, 'QUOTE', out < 0 ? 'right' : 'left'); });
      }
      cogSym(cp, 2.0); { const tx = gen && k === 'front' ? 'COG' : `COG = ${nf(d.weight, 1)} t` + (k !== 'plan' ? ` · quota ${lvl(zr(0))} m` : ''), al = gen && k === 'front' ? 'center' : k === 'side' ? 'right' : 'left', yTop = map(0, h.vmax)[1], yBot = map(0, h.vmin)[1], tp = gen && k === 'front' ? [cp[0], yTop + 4] : gen && k === 'side' ? [cp[0] - 3, yBot - 7 - 6 * Math.max(1, new Set(lugs.map(l => Math.round(pm(l.L)[0] / 0.6))).size) - 2] : [cp[0] + (al === 'right' ? -3.5 : 3.5), cp[1] - 5.5];
        P.push({t: 'tbox', p: tp, txt: tx, s: 2.3 * 1.3, layer: 'BARICENTRO', align: al}); T(tp, tx, 2.3, 'BARICENTRO', al); }
      // quote
      const hd = (xa, xb, y, txt) => dimOf(P, {a: [xa, y], b: [xb, y], d: [xb, y], ang: 0, txt}, () => { Ln([xa, y], [xb, y], 'QUOTE', 0.18); Ln([xa, y - 1.3], [xa, y + 1.3], 'QUOTE', 0.18); Ln([xb, y - 1.3], [xb, y + 1.3], 'QUOTE', 0.18); T([(xa + xb) / 2, y + 1], txt, 2.1, 'QUOTE', 'center'); });
      const vd = (ya, yb, x, txt) => dimOf(P, {a: [x, ya], b: [x, yb], d: [x, yb], ang: 90, txt}, () => { Ln([x, ya], [x, yb], 'QUOTE', 0.18); Ln([x - 1.3, ya], [x + 1.3, ya], 'QUOTE', 0.18); Ln([x - 1.3, yb], [x + 1.3, yb], 'QUOTE', 0.18); T([x + 1.5, (ya + yb) / 2], txt, 2.1, 'QUOTE'); });
      // quote di ogni golfare dal baricentro: una quota per golfare, mai valori accoppiati
      const vTxt = []; // testi orizzontali delle quote verticali: non si sovrappongono
      const vSeen = new Set();
      const vdH = (ya, yb, x, txt, left) => { const key = [ya, yb, x].map(v => Math.round(v * 5)).join(','); if (vSeen.has(key)) return; vSeen.add(key); Ln([x, ya], [x, yb], 'QUOTE', 0.18); [ya, yb].forEach(y => { Ln([x - 1.3, y - 1.3], [x + 1.3, y + 1.3], 'QUOTE', 0.18); Ln([x - 1.3, y], [x + 1.3, y], 'QUOTE', 0.12); });
        const q = [x + (left ? -1.8 : 1.8), (ya + yb) / 2 - 1]; while (vTxt.some(o => Math.abs(o[0] - q[0]) < 14 && Math.abs(o[1] - q[1]) < 3.6)) q[1] -= 3.8; vTxt.push(q.slice());
        T(q, txt, 2.3, 'QUOTE', left ? 'right' : 'left'); };
      const vdS = (ya, yb, x, txt, left) => gen ? vdH(ya, yb, x, txt, left) : dimOf(P, {a: [x, ya], b: [x, yb], d: [x, yb], ang: 90, txt}, () => { Ln([x, ya], [x, yb], 'QUOTE', 0.18); Ln([x - 1.3, ya], [x + 1.3, ya], 'QUOTE', 0.18); Ln([x - 1.3, yb], [x + 1.3, yb], 'QUOTE', 0.18); T([x + (left ? -1.5 : 1.5), (ya + yb) / 2], txt, 2.3, 'QUOTE', left ? 'right' : 'left'); });
      const hdS = (xa, xb, y, txt) => dimOf(P, {a: [xa, y], b: [xb, y], d: [xb, y], ang: 0, txt}, () => { Ln([xa, y], [xb, y], 'QUOTE', 0.18); Ln([xa, y - 1.3], [xa, y + 1.3], 'QUOTE', 0.18); Ln([xb, y - 1.3], [xb, y + 1.3], 'QUOTE', 0.18); T([(xa + xb) / 2, y + 1.2], txt, 2.3, 'QUOTE', 'center'); });
      const nm = l => 'F' + (lugs.indexOf(l) + 1);
      if (k === 'plan') {
        const ext = {top: map(0, h.vmax)[1], bot: map(0, h.vmin)[1], left: map(h.umin, 0)[0], right: map(h.umax, 0)[0]};
        const top = lugs.filter(l => l.L[1] >= 0), bot = lugs.filter(l => l.L[1] < 0);
        // X lungo l'asse: sopra per la trave superiore, sotto per l'inferiore
        [[top, ext.top + 6, 1], [bot, ext.bot - 6, -1]].forEach(([ls, y0, sg]) => { const srt = multi ? [...ls].sort((a, c) => Math.abs(a.L[0]) - Math.abs(c.L[0])) : ls; srt.forEach((l, ii) => { const y = multi ? y0 + sg * ii * 5 : y0, lp = pm(l.L); Ln(lp, [lp[0], y + sg * 1.5], 'QUOTE', 0.12); hdS(Math.min(lp[0], cp[0]), Math.max(lp[0], cp[0]), y, `X ${mm(l.L[0])}`); }); });
        Ln([cp[0], ext.top + 7.5], [cp[0], ext.bot - 7.5], 'QUOTE', 0.12);
        // Y trasversale: a sinistra per i golfari di sinistra, a destra per quelli di destra
        const lf = lugs.filter(l => l.L[0] < 0), rt = lugs.filter(l => l.L[0] >= 0);
        [[lf, ext.left - 7, true], [rt, ext.right + 7, false]].forEach(([ls, x, left]) => ls.forEach(l => { const lp = pm(l.L); Ln(lp, [x + (left ? -1.5 : 1.5), lp[1]], 'QUOTE', 0.12); vdS(Math.min(lp[1], cp[1]), Math.max(lp[1], cp[1]), x, `Y ${mm(l.L[1])}`, left); }));
        Ln([ext.left - 8.5, cp[1]], [ext.right + 8.5, cp[1]], 'QUOTE', 0.12);
        if (d.prev && d.prev.dir) { // avanzamento: freccia verticale verso l'alto, dal lato opposto al concio precedente
          const sg = -d.prev.dir, xa = sg > 0 ? r[0] + r[2] - 22 : r[0] + 22, y0 = r[1] + r[3] - 30, y1 = y0 + 9;
          Ln([xa, y0], [xa, y1], 'BARICENTRO', 0.6); P.push({t: 'poly', pts: [[xa, y1 + 4.5], [xa - 2, y1], [xa + 2, y1]], fill: [200, 30, 30], layer: 'BARICENTRO'});
          T([xa + (sg > 0 ? -3 : 3), y0 + 4], 'AVANZAMENTO', 2.8, 'BARICENTRO', sg > 0 ? 'right' : 'left'); P[P.length - 1].bold = true; }
      }
      if (k === 'front') { // una riga per trave
        const byG = [...new Set(lugs.map(l => l.g || ''))];
        const yBot = map(0, h.vmin)[1], y0q = multi ? yBot - 9 : Math.max(...lugs.map(l => pm(l.L)[1])) + 9, sgn = multi ? -1 : 1;
        let row = 0; byG.forEach((gn, i) => { const ls = lugs.filter(l => (l.g || '') === gn), y = y0q + sgn * (multi ? row : i) * 6;
          if (multi) { const xs = [...new Set(ls.map(l => Math.round(l.L[0] * 100)))].sort((a, c) => Math.abs(a) - Math.abs(c)); xs.forEach((xv, ii) => { const l = ls.find(q => Math.round(q.L[0] * 100) === xv), x = pm(l.L)[0], yy = y + sgn * ii * 5; Ln([x, pm(l.L)[1]], [x, yy - sgn * 1.5], 'QUOTE', 0.1); hdS(Math.min(x, cp[0]), Math.max(x, cp[0]), yy, mm(l.L[0])); }); row += xs.length * 5 / 6 + 0.3; }
          else ls.forEach(l => { const x = pm(l.L)[0]; hdS(Math.min(x, cp[0]), Math.max(x, cp[0]), y, mm(l.L[0])); });
          if (!multi) T([Math.min(...ls.map(l => pm(l.L)[0]), cp[0]) - 2, y], ls.map(nm).join('-'), 2.1, 'QUOTE', 'right'); });
        HK.forEach((H, j) => { const ls = lugs.filter(l => (l.hk || 0) === j); if (!ls.length) return; const l0 = ls[0], lz = pm(l0.L), hq = pm(H);
          const xs = ls.map(l => pm(l.L)[0]), outL = !multi || hq[0] < cp[0], x = multi ? (outL ? Math.min(...xs) - 19 : Math.max(...xs) + 19) : hq[0] - 10; if (gen) vdH(lz[1], hq[1], x, mm(H[2] - l0.L[2]), outL); else vd(lz[1], hq[1], x, mm(H[2] - l0.L[2])); });
      }
      if (k === 'side' && multi) { // quote dai punti di presa all'asse del baricentro, sotto il pezzo: una riga per valore
        const yB = map(0, h.vmin)[1], xs = [];
        lugs.forEach(l => { const x = pm(l.L)[0]; if (!xs.some(o => Math.abs(o.x - x) < 0.6)) xs.push({x, l}); });
        xs.sort((a, c) => Math.abs(a.x - cp[0]) - Math.abs(c.x - cp[0])).forEach((o, ii) => { const y = yB - 7 - ii * 6;
          Ln([o.x, pm(o.l.L)[1]], [o.x, y - 1.5], 'QUOTE', 0.1); const xa = Math.min(o.x, cp[0]), xb = Math.max(o.x, cp[0]), txt = mm(o.l.L[1]);
          if (xb - xa >= 12) hdS(xa, xb, y, txt);
          else { Ln([xa - 1.5, y], [xb + 1.5, y], 'QUOTE', 0.18); [xa, xb].forEach(x => { Ln([x - 1.2, y - 1.2], [x + 1.2, y + 1.2], 'QUOTE', 0.18); Ln([x, y - 1.3], [x, y + 1.3], 'QUOTE', 0.12); });
            const right = o.x > cp[0]; T([right ? xb + 2.5 : xa - 2.5, y - 0.9], txt, 2.3, 'QUOTE', right ? 'left' : 'right'); } });
        SIDEROWS = xs.length; }
      if (k === 'side' && !multi) { // una riga per lato del baricentro (con più gru le Y sono già in pianta) (golfari a sinistra / a destra in pianta)
        const sides = [lugs.filter(l => l.L[0] < 0), lugs.filter(l => l.L[0] >= 0)].filter(a => a.length);
        const y0q = multi ? map(0, h.vmin)[1] - 9 : Math.max(...lugs.map(l => pm(l.L)[1])) + 9;
        sides.forEach((ls, i) => { const y = y0q + (multi ? -i * 6 : i * 6); ls.forEach(l => { const x = pm(l.L)[0]; hdS(Math.min(x, cp[0]), Math.max(x, cp[0]), y, mm(l.L[1])); });
          T([Math.min(...ls.map(l => pm(l.L)[0]), cp[0]) - 2, y], ls.map(nm).join('-'), 2.1, 'QUOTE', 'right'); });
      }
    }
    const VN = {front: 'PROSPETTO', plan: 'PIANTA', side: 'SEZIONE'};
    place('front'); place('plan'); place('side');
    // tabella golfari e funi
    const t = R.tab, x0 = t[0] + 2; let y = t[1] + t[3] - 5;
    T([x0, y], multi ? 'PUNTI DI PRESA E FUNI' : 'GOLFARI E FUNI', 2.8); y -= 6;
    const cols = [0, 9, 19, 33, 46, 61, 76];
    ['', multi ? 'Gru' : 'Trave', 'Carico t', 'Tiro t', 'Angolo', 'Fune m', multi ? '' : 'Grillo'].forEach((h, i) => { T([x0 + cols[i], y], h, 2.3); P[P.length - 1].bold = true; }); y -= 2.5; Ln([x0, y], [t[0] + t[2] - 2, y], 'CORNICE', 0.2); y -= 5;
    lugs.forEach((l, i) => { const row = ['F' + (i + 1), multi ? String((l.hk || 0) + 1) : (l.g || ''), nf(l.P, 1), nf(l.T, 1), nf(l.alpha, 1) + '°', nf(l.Ls, 2)];
      row.forEach((v, j) => { T([x0 + cols[j], y], v, 2.7, LONG.has(i) ? 'FUNI2' : 'TESTI'); if (j === 0 || j === 3 || (LONG.has(i) && j === 5)) P[P.length - 1].bold = true; });
      const gr = String(l.type || l.shackle || '–').replace(/^Grillo\s+/i, ''); if (!multi) T([x0 + cols[6], y], gr, 2.2); y -= 8.5; });
    y -= 1; T([x0, y], `Tiro max ${nf(Math.max(...lugs.map(l => l.T)), 1)} t${d.skl && d.skl !== 1 ? ' · SKL ' + nf(d.skl, 2) + ' nelle verifiche' : ''}`, 2.8); P[P.length - 1].bold = true; y -= 6.5;
    if (multi) HK.forEach((H, j) => { const hl = (d.hookLoads || [])[j]; T([x0, y], `Gru ${j + 1}: gancio a quota ${lvl(zr(H[2]))} m${hl != null ? ` · carico ${nf(hl, 1)} t (${nf(hl / d.weight * 100, 0)}%)` : ''}`, 2.5); P[P.length - 1].bold = true; y -= 5.5; });
    else T([x0, y], `Gancio sopra il baricentro, quota ${lvl(zr(hook[2]))} m`, 2.5), y -= 5.5;
    T([x0, y], `COG a quota ${lvl(zr(0))} m` + (gen ? ` · peso ${nf(d.weight, 2)} t` : ''), 2.5); y -= 5.5;
    T([x0, y], `${multi ? 'Punti di presa' : 'Golfari'} a ${[...new Set(lugs.map(l => lvl(zr(l.L[2]))))].join(' / ')} m`, 2.5); y -= 5.5;
    // cartiglio
    // DXF: foglio A3 a 1:100, ogni finestra (tranne il cartiglio) è un blocco in mm reali inserito con fattore 100/scala;
    // dentro le viste il macroconcio è un blocco a sé
    tagViews(P, [{name: 'PROSPETTO', S, box: R.front}, {name: 'PIANTA', S, box: R.plan}, {name: 'SEZIONE_TRASVERSALE', S, box: R.side}, {name: 'TABELLA', S: 100, box: R.tab}]);
    P.sheetScale = 100;
    cartWSC(P, `Schema di sollevamento - ${d.name}`, [`${multi ? `Sollevamento con ${HK.length} gru (tandem)` : 'Sollevamento con gru singola'} · peso ${nf(d.weight, 2)} t · ${lugs.length} ${d.pointsLabel || 'golfari'} · scala 1:${S} · gruppo ${d.group || ''} · COG nel modello  X ${nf(c0[0], 3)}  Y ${nf(c0[1], 3)}  Z ${nf(c0[2], 3)} m`]);
    return {prims: P, scale: S, sheetScale: 100};
  }

  // ------------------------------------------------------------------ IFC di funi, golfari, gancio e baricentro
  function lugIfc(d) {
    const out = []; let n = 0; const add = s => { n++; out.push(`#${n}=${s};`); return `#${n}`; };
    const G64 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$';
    const guid = () => { let s = G64[Math.floor(Math.random() * 4)]; for (let i = 0; i < 21; i++) s += G64[Math.floor(Math.random() * 64)]; return s; };
    const str = s => `'${String(s ?? '').replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/[^\x20-\x7e]/g, ch => { const c = ch.charCodeAt(0); return c < 256 ? `\\X\\${c.toString(16).toUpperCase().padStart(2, '0')}` : `\\X2\\${c.toString(16).toUpperCase().padStart(4, '0')}\\X0\\`; })}'`;
    const o = d.origin; // metri, punto di inserimento del sito
    const mmf = v => (Math.round(v * 10000) / 10).toFixed(1);
    const pt = (p) => `(${mmf(p[0] - o[0])},${mmf(p[1] - o[1])},${mmf(p[2] - o[2])})`;
    const p0 = add('IFCCARTESIANPOINT((0.,0.,0.))'), dz = add('IFCDIRECTION((0.,0.,1.))'), dx = add('IFCDIRECTION((1.,0.,0.))'), a0 = add(`IFCAXIS2PLACEMENT3D(${p0},${dz},${dx})`);
    const ctx = add(`IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,${a0},$)`), body = add(`IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,${ctx},$,.MODEL_VIEW.,$)`);
    const units = add(`IFCUNITASSIGNMENT((${add('IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.)')},${add('IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.)')},${add('IFCSIUNIT(*,.MASSUNIT.,.KILO.,.GRAM.)')}))`);
    const proj = add(`IFCPROJECT('${guid()}',$,${str(d.project || 'Sollevamento')},${str('Schema di sollevamento - ' + d.name)},$,$,$,(${ctx}),${units})`);
    const sp = add(`IFCCARTESIANPOINT((${(o[0] * 1000).toFixed(1)},${(o[1] * 1000).toFixed(1)},${(o[2] * 1000).toFixed(1)}))`);
    const spl = add(`IFCLOCALPLACEMENT($,${add(`IFCAXIS2PLACEMENT3D(${sp},${dz},${dx})`)})`);
    const site = add(`IFCSITE('${guid()}',$,'Sollevamento',$,$,${spl},$,$,.ELEMENT.,$,$,$,$,$)`);
    add(`IFCRELAGGREGATES('${guid()}',$,$,$,${proj},(${site}))`);
    const pl = add(`IFCLOCALPLACEMENT(${spl},${a0})`);
    const styles = {}; const style = hex => { if (styles[hex]) return styles[hex]; const r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255;
      const col = add(`IFCCOLOURRGB($,${r.toFixed(3)},${g.toFixed(3)},${b.toFixed(3)})`); return styles[hex] = add(`IFCSURFACESTYLE($,.BOTH.,(${add(`IFCSURFACESTYLESHADING(${col},0.)`)}))`); };
    const shape = (V, F, hex) => { const pl3 = add(`IFCCARTESIANPOINTLIST3D((${V.map(pt).join(',')}))`); const fs = add(`IFCTRIANGULATEDFACESET(${pl3},$,.T.,(${F.map(f => `(${f[0] + 1},${f[1] + 1},${f[2] + 1})`).join(',')}),$)`);
      add(`IFCSTYLEDITEM(${fs},(${style(hex)}),$)`); return add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${add(`IFCSHAPEREPRESENTATION(${body},'Body','Tessellation',(${fs}))`)}))`); };
    const pset = (obj, name, props) => { const ps = props.map(([k, v]) => add(`IFCPROPERTYSINGLEVALUE(${str(k)},$,${typeof v === 'number' ? `IFCREAL(${v.toFixed(3)})` : `IFCLABEL(${str(v)})`},$)`)); add(`IFCRELDEFINESBYPROPERTIES('${guid()}',$,$,$,(${obj}),${add(`IFCPROPERTYSET('${guid()}',$,${str(name)},$,(${ps.join(',')}))`)})`); };
    const proxy = (name, type, V, F, hex, props) => { const e = add(`IFCBUILDINGELEMENTPROXY('${guid()}',$,${str(name)},$,${str(type)},${pl},${shape(V, F, hex)},${str(name)},.NOTDEFINED.)`); if (props) pset(e, 'Sollevamento', props); return e; };
    // primitive
    const tube = (a, b, r, seg = 12) => { const ax = norm([b[0] - a[0], b[1] - a[1], b[2] - a[2]]); let t = Math.abs(ax[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]; const u = norm(cross(ax, t)), w = cross(ax, u); const V = [], F = [];
      for (let i = 0; i < seg; i++) { const an = i / seg * Math.PI * 2, c = Math.cos(an) * r, s = Math.sin(an) * r; V.push([a[0] + u[0] * c + w[0] * s, a[1] + u[1] * c + w[1] * s, a[2] + u[2] * c + w[2] * s]); V.push([b[0] + u[0] * c + w[0] * s, b[1] + u[1] * c + w[1] * s, b[2] + u[2] * c + w[2] * s]); }
      for (let i = 0; i < seg; i++) { const j = (i + 1) % seg; F.push([2 * i, 2 * j, 2 * i + 1], [2 * j, 2 * j + 1, 2 * i + 1]); }
      const ca = V.length; V.push(a); const cb = V.length; V.push(b); for (let i = 0; i < seg; i++) { const j = (i + 1) % seg; F.push([ca, 2 * j, 2 * i], [cb, 2 * i + 1, 2 * j + 1]); }
      return [V, F]; };
    const prism = (base, h) => { // base: poligono convesso [[x,y,z]...] estruso lungo il vettore h
      const nb = base.length, V = [...base, ...base.map(p => [p[0] + h[0], p[1] + h[1], p[2] + h[2]])], F = [];
      for (let i = 1; i < nb - 1; i++) { F.push([0, i + 1, i]); F.push([nb, nb + i, nb + i + 1]); }
      for (let i = 0; i < nb; i++) { const j = (i + 1) % nb; F.push([i, j, nb + j], [i, nb + j, nb + i]); }
      return [V, F]; };
    const box = (c, sx, sy, sz) => prism([[c[0] - sx / 2, c[1] - sy / 2, c[2] - sz / 2], [c[0] + sx / 2, c[1] - sy / 2, c[2] - sz / 2], [c[0] + sx / 2, c[1] + sy / 2, c[2] - sz / 2], [c[0] - sx / 2, c[1] + sy / 2, c[2] - sz / 2]], [0, 0, sz]);
    const items = [];
    const ax = [d.ax[0], d.ax[1], 0], pv = [-d.ax[1], d.ax[0], 0];
    d.lugs.forEach((l, i) => {
      const L = d.lugL || 0.55, Hh = 0.3, th = 0.035, hole = [l.x, l.y, l.z + (l.ev != null ? l.ev : 0.16)];
      const P = (u, z) => [l.x + ax[0] * u - pv[0] * th / 2, l.y + ax[1] * u - pv[1] * th / 2, l.z + z];
      const [V, F] = prism([P(-L / 2, 0), P(L / 2, 0), P(L * 0.2, Hh), P(-L * 0.2, Hh)], [pv[0] * th, pv[1] * th, 0]);
      items.push(proxy(`Golfare F${i + 1}`, l.type || 'Golfare', V, F, '#e2a900', [['Tiro_t', l.T], ['Carico_t', l.P], ['Tipo', l.type || ''], ['Grillo', l.shackle || ''], ['Trave', l.g || '']]));
      const [V2, F2] = tube(hole, d.hook, d.slingR || 0.03);
      items.push(proxy(`Fune F${i + 1}`, 'Fune di sollevamento', V2, F2, '#1f5fbf', [['Tiro_t', l.T], ['Lunghezza_m', l.Ls], ['Angolo_deg', l.alpha], ['Golfare', `F${i + 1}`]]));
    });
    const [Vh, Fh] = box([d.hook[0], d.hook[1], d.hook[2] + 0.4], 0.6, 0.4, 0.8);
    items.push(proxy('Gancio gru', 'Gancio', Vh, Fh, '#c0392b', [['Quota_m', d.hook[2]], ['Peso_sollevato_t', d.weight]]));
    const s = 0.4, c = d.cog, oct = [[c[0] + s, c[1], c[2]], [c[0] - s, c[1], c[2]], [c[0], c[1] + s, c[2]], [c[0], c[1] - s, c[2]], [c[0], c[1], c[2] + s], [c[0], c[1], c[2] - s]];
    items.push(proxy('COG ' + d.name, 'Baricentro', oct, [[0, 2, 4], [2, 1, 4], [1, 3, 4], [3, 0, 4], [2, 0, 5], [1, 2, 5], [3, 1, 5], [0, 3, 5]], '#d62728', [['Peso_t', d.weight], ['X', c[0]], ['Y', c[1]], ['Z', c[2]]]));
    add(`IFCRELCONTAINEDINSPATIALSTRUCTURE('${guid()}',$,$,$,(${items.join(',')}),${site})`);
    return `ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('ViewDefinition [ReferenceView_V1.2]'),'2;1');\nFILE_NAME(${str(d.name + '_sollevamento.ifc')},'${new Date().toISOString().slice(0, 19)}',(''),(''),'Peso e baricentro','Peso e baricentro','');\nFILE_SCHEMA(('IFC4'));\nENDSEC;\nDATA;\n` + out.join('\n') + '\nENDSEC;\nEND-ISO-10303-21;\n';
  }

  // ------------------------------------------------------------------ INSERIMENTO NEL FILE IFC ORIGINALE
  /**
   * Inserisce funi, golfari, gancio e baricentro nel testo IFC originale (IFC2X3 o IFC4).
   * setups: [{name, weight, cog, ax, hook, lugs:[{x,y,z,T,P,Ls,alpha,type,shackle,g}], lugL}] in coordinate del mondo IFC (metri).
   * Un eventuale blocco inserito in precedenza viene sostituito.
   */
  function insertIntoIfc(text, setups) {
    const B0 = '/* PESO-BARICENTRO SOLLEVAMENTO INIZIO */', B1 = '/* PESO-BARICENTRO SOLLEVAMENTO FINE */';
    const i0 = text.indexOf(B0); if (i0 >= 0) { const i1 = text.indexOf(B1, i0); if (i1 > 0) text = text.slice(0, i0) + text.slice(i1 + B1.length); }
    const schema = /FILE_SCHEMA\s*\(\s*\(\s*'IFC4/i.test(text) ? 'IFC4' : 'IFC2X3';
    const first = re => { const m = text.match(re); return m ? '#' + m[1] : null; };
    const owner = first(/#(\d+)\s*=\s*IFCOWNERHISTORY\s*\(/i);
    const body = first(/#(\d+)\s*=\s*IFCGEOMETRICREPRESENTATIONSUBCONTEXT\s*\(\s*'Body'/i) || first(/#(\d+)\s*=\s*IFCGEOMETRICREPRESENTATIONCONTEXT\s*\(/i);
    const cont = first(/#(\d+)\s*=\s*IFCBUILDINGSTOREY\s*\(/i) || first(/#(\d+)\s*=\s*IFCBUILDING\s*\(/i) || first(/#(\d+)\s*=\s*IFCSITE\s*\(/i);
    if (!body || !cont) throw new Error('struttura IFC non riconosciuta (contesto o contenitore spaziale mancante)');
    if (schema === 'IFC2X3' && !owner) throw new Error('IFC2X3 senza IfcOwnerHistory');
    const lu = text.match(/IFCSIUNIT\s*\(\s*\*\s*,\s*\.LENGTHUNIT\.\s*,\s*(\.\w+\.|\$)\s*,\s*\.METRE\.\s*\)/i);
    const scale = !lu ? 1000 : ({'.MILLI.': 1000, '.CENTI.': 100, '.DECI.': 10, '$': 1}[lu[1].toUpperCase()] || 1);
    let maxId = 0; const reId = /#(\d+)\s*=/g; let mm;
    while ((mm = reId.exec(text))) { const v = +mm[1]; if (v > maxId) maxId = v; }
    const out = []; let n = maxId; const add = s => { n++; out.push(`#${n}=${s};`); return `#${n}`; };
    const G64 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$';
    const guid = () => { let g = G64[Math.floor(Math.random() * 4)]; for (let i = 0; i < 21; i++) g += G64[Math.floor(Math.random() * 64)]; return g; };
    const str = v => `'${String(v ?? '').replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/[^\x20-\x7e]/g, ch => { const c = ch.charCodeAt(0); return c < 256 ? `\\X\\${c.toString(16).toUpperCase().padStart(2, '0')}` : `\\X2\\${c.toString(16).toUpperCase().padStart(4, '0')}\\X0\\`; })}'`;
    const OH = schema === 'IFC2X3' ? owner : '$';
    const f = v => (Math.round(v * scale * 10) / 10).toFixed(1);
    const p0 = add('IFCCARTESIANPOINT((0.,0.,0.))'), dz = add('IFCDIRECTION((0.,0.,1.))'), dx = add('IFCDIRECTION((1.,0.,0.))');
    const pl = add(`IFCLOCALPLACEMENT($,${add(`IFCAXIS2PLACEMENT3D(${p0},${dz},${dx})`)})`); // coordinate assolute del mondo
    const styles = {};
    const style = hex => { if (styles[hex]) return styles[hex]; const r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255;
      const col = add(`IFCCOLOURRGB($,${r.toFixed(3)},${g.toFixed(3)},${b.toFixed(3)})`);
      const sh = schema === 'IFC2X3' ? add(`IFCSURFACESTYLESHADING(${col})`) : add(`IFCSURFACESTYLESHADING(${col},0.)`);
      const ss = add(`IFCSURFACESTYLE($,.BOTH.,(${sh}))`);
      return styles[hex] = schema === 'IFC2X3' ? add(`IFCPRESENTATIONSTYLEASSIGNMENT((${ss}))`) : ss; };
    const shape = (V, F, hex) => {
      let item;
      if (schema === 'IFC4') { const pts = add(`IFCCARTESIANPOINTLIST3D((${V.map(v => `(${f(v[0])},${f(v[1])},${f(v[2])})`).join(',')}))`); item = add(`IFCTRIANGULATEDFACESET(${pts},$,.T.,(${F.map(t => `(${t[0] + 1},${t[1] + 1},${t[2] + 1})`).join(',')}),$)`); }
      else { const P = V.map(v => add(`IFCCARTESIANPOINT((${f(v[0])},${f(v[1])},${f(v[2])}))`));
        const faces = F.map(t => add(`IFCFACE((${add(`IFCFACEOUTERBOUND(${add(`IFCPOLYLOOP((${P[t[0]]},${P[t[1]]},${P[t[2]]}))`)},.T.)`)}))`));
        item = add(`IFCFACETEDBREP(${add(`IFCCLOSEDSHELL((${faces.join(',')}))`)})`); }
      add(`IFCSTYLEDITEM(${item},(${style(hex)}),$)`);
      return add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${add(`IFCSHAPEREPRESENTATION(${body},'Body','${schema === 'IFC4' ? 'Tessellation' : 'Brep'}',(${item}))`)}))`);
    };
    const pset = (obj, props) => { const ps = props.map(([k, v]) => add(`IFCPROPERTYSINGLEVALUE(${str(k)},$,${typeof v === 'number' ? `IFCREAL(${v.toFixed(3)})` : `IFCLABEL(${str(v)})`},$)`));
      add(`IFCRELDEFINESBYPROPERTIES('${guid()}',${OH},$,$,(${obj}),${add(`IFCPROPERTYSET('${guid()}',${OH},'PB_Sollevamento',$,(${ps.join(',')}))`)})`); };
    const tail = schema === 'IFC4' ? '.NOTDEFINED.' : '$';
    const proxy = (name, type, V, F, hex, props) => { const e = add(`IFCBUILDINGELEMENTPROXY('${guid()}',${OH},${str(name)},$,${str(type)},${pl},${shape(V, F, hex)},${str(name)},${tail})`); pset(e, props); return e; };
    const geo = solids();
    const items = [];
    setups.forEach(su => {
      const ax = [su.ax[0], su.ax[1], 0], pv = [-su.ax[1], su.ax[0], 0];
      su.lugs.forEach((l, i) => {
        const la = l.dir ? [l.dir[0], l.dir[1], 0] : ax, lp = l.dir ? [-l.dir[1], l.dir[0], 0] : pv;
        const [V, F] = geo.lug(l, la, lp, su.lugL || 0.55);
        items.push(proxy(`${su.name} - Golfare F${i + 1}`, 'PB_GOLFARE', V, F, '#e2a900', [['Sollevamento', su.name], ['Tiro_t', l.T], ['Carico_t', l.P], ['Tipo', l.type || ''], ['Grillo', l.shackle || ''], ['Trave', l.g || '']]));
        const [V2, F2] = geo.tube([l.x, l.y, l.z + (l.ev != null ? l.ev : 0.16)], su.hook, 0.03);
        items.push(proxy(`${su.name} - Fune F${i + 1}`, 'PB_FUNE', V2, F2, '#1f5fbf', [['Sollevamento', su.name], ['Tiro_t', l.T], ['Lunghezza_m', l.Ls], ['Angolo_deg', l.alpha]]));
      });
      const [Vh, Fh] = geo.box([su.hook[0], su.hook[1], su.hook[2] + 0.4], 0.6, 0.4, 0.8);
      items.push(proxy(`${su.name} - Gancio`, 'PB_GANCIO', Vh, Fh, '#c0392b', [['Sollevamento', su.name], ['Quota_m', su.hook[2]], ['Peso_t', su.weight]]));
      const [Vc, Fc] = geo.oct(su.cog, 0.4);
      items.push(proxy(`${su.name} - Baricentro`, 'PB_BARICENTRO', Vc, Fc, '#d62728', [['Sollevamento', su.name], ['Peso_t', su.weight], ['X', su.cog[0]], ['Y', su.cog[1]], ['Z', su.cog[2]]]));
    });
    add(`IFCRELCONTAINEDINSPATIALSTRUCTURE('${guid()}',${OH},'PB_Sollevamento',$,(${items.join(',')}),${cont})`);
    const k = text.lastIndexOf('ENDSEC;'); if (k < 0) throw new Error('file IFC incompleto');
    return {text: text.slice(0, k) + B0 + '\n' + out.join('\n') + '\n' + B1 + '\n' + text.slice(k), added: items.length, schema};
  }
  // solidi elementari (metri, coordinate del mondo)
  function solids() {
    const prism = (base, h) => { const nb = base.length, V = [...base, ...base.map(p => [p[0] + h[0], p[1] + h[1], p[2] + h[2]])], F = [];
      for (let i = 1; i < nb - 1; i++) { F.push([0, i + 1, i]); F.push([nb, nb + i, nb + i + 1]); }
      for (let i = 0; i < nb; i++) { const j = (i + 1) % nb; F.push([i, j, nb + j], [i, nb + j, nb + i]); }
      return [V, F]; };
    const tube = (a, b, r, seg = 10) => { const ax = norm([b[0] - a[0], b[1] - a[1], b[2] - a[2]]); const t = Math.abs(ax[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]; const u = norm(cross(ax, t)), w = cross(ax, u);
      const ring = c => Array.from({length: seg}, (_, i) => { const an = i / seg * Math.PI * 2, cc = Math.cos(an) * r, ss = Math.sin(an) * r; return [c[0] + u[0] * cc + w[0] * ss, c[1] + u[1] * cc + w[1] * ss, c[2] + u[2] * cc + w[2] * ss]; });
      return prism(ring(a).reverse(), [b[0] - a[0], b[1] - a[1], b[2] - a[2]]); };
    const box = (c, sx, sy, sz) => prism([[c[0] - sx / 2, c[1] - sy / 2, c[2] - sz / 2], [c[0] + sx / 2, c[1] - sy / 2, c[2] - sz / 2], [c[0] + sx / 2, c[1] + sy / 2, c[2] - sz / 2], [c[0] - sx / 2, c[1] + sy / 2, c[2] - sz / 2]], [0, 0, sz]);
    const lug = (l, ax, pv, L) => { const Hh = 0.3, th = 0.035; const P = (u, z) => [l.x + ax[0] * u - pv[0] * th / 2, l.y + ax[1] * u - pv[1] * th / 2, l.z + z];
      return prism([P(-L / 2, 0), P(L / 2, 0), P(L * 0.2, Hh), P(-L * 0.2, Hh)], [pv[0] * th, pv[1] * th, 0]); };
    const oct = (c, s) => [[[c[0] + s, c[1], c[2]], [c[0] - s, c[1], c[2]], [c[0], c[1] + s, c[2]], [c[0], c[1] - s, c[2]], [c[0], c[1], c[2] + s], [c[0], c[1], c[2] - s]], [[0, 2, 4], [2, 1, 4], [1, 3, 4], [3, 0, 4], [2, 0, 5], [1, 2, 5], [3, 1, 5], [0, 3, 5]]];
    return {prism, tube, box, lug, oct};
  }

  const API = {genLift, setSheet, CLIENT_LOGOS, supportSetupMacro, supportLocal, localToGeo, placeSupportsMacro, supportSetup, girderProfile, computeSupports, supportModel, placeSupports, supportReactions, buildSupportSheet, buildLugLayout, buildLugShop, lugCheck, STEELS, LUG_GEO_DEFAULT, silhouette, insertIntoIfc, buildLugSheet, lugIfc, liftModel, placeLugs, slingForces, IFC, toDxfMulti, initIfc, openIfc, meshOf, leaves, volCentroid, bboxOf, buildSheet, toPdf, toDxf, featureEdges, hiddenLine};
  if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.PBDraw = API;
})(typeof window !== 'undefined' ? window : globalThis);
