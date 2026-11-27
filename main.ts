// png-squeeze-01 entry (@anspeldam): recompress each 1280x720 RGBA screenshot into the smallest
// lossless PNG the scorer's decoder reads (bit depth 8, non-interlaced, colour types 0/2/3/4/6,
// chunks IHDR/PLTE/tRNS/IDAT/IEND only). Every pixel's RGBA must survive exactly, including the
// RGB of fully transparent pixels.
//
// Method, per image, all choices by measured bytes (deterministic, no clock/random):
//   1. Decode the stored input PNG (inflate + unfilter, expanded to RGBA).
//   2. Analyse: opaque? grey? at most 256 RGBA colours? one fully-transparent key value?
//   3. Build the lossless forms that can hold the image: palette (by frequency, by luminance)
//      when <=256 colours; grey / grey+alpha / RGB / RGBA channels otherwise, with a tRNS key
//      when a single transparent value allows dropping the alpha channel.
//   4. For each form, filter the rows several ways (fixed filters, minimum-signed-sum,
//      fewest-distinct-pairs, lowest row entropy) and screen them with zlib level 6.
//   5. Re-deflate the finalists at level 9 and also run a brute-force per-row filter search
//      (each row's two lowest-entropy filters weighed by deflate after the bytes already
//      chosen) on the best form; try the remaining deflate settings on the winner and write
//      the smallest complete PNG.
//
// Node built-ins only. One run answers every instance in /input (MAKEFUN_INPUT_DIR /
// MAKEFUN_OUTPUT_DIR override the roots for local runs, as in the kit starter).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---------- CRC-32 (PNG's) ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG decode (the subset the contest uses; input is stored colour type 6) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  // Unfilter row by row into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 4;
      rgba[d] = lut[e];
      rgba[d + 1] = lut[e + 1];
      rgba[d + 2] = lut[e + 2];
      rgba[d + 3] = lut[e + 3];
    }
  }
  return { width, height, rgba };
}

// ---------- PNG encode ----------
function chunkOf(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngBytes(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colourType;
  const parts = [Uint8Array.from(SIGNATURE), chunkOf('IHDR', ihdr)];
  if (plte !== null) parts.push(chunkOf('PLTE', plte));
  if (trns !== null) parts.push(chunkOf('tRNS', trns));
  parts.push(chunkOf('IDAT', idat));
  parts.push(chunkOf('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---------- Image analysis ----------
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

// The single fully-transparent value (grey byte or RGB triple) that a tRNS chunk can key on:
// every pixel opaque or exactly that value at alpha 0, and no opaque pixel shares the value.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// Palette form with entries ordered transparent-first, then by `order` ('count' or 'luminance').
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(u32.length);
  for (let i = 0; i < u32.length; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, kind: order === 'count' ? 'palette-count' : 'palette-luminance' };
}

// The lossless forms worth screening for this image.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms; // palette holds a non-grey image in a third of the bytes or less
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  forms.push({ colourType: ct, bpp: CHANNELS[ct], samples: samplesOf(rgba, ct), plte: null, trns, kind: 'channels' });
  return forms;
}

// ---------- Filtering ----------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

const pairSeen = new Uint32Array(65536);
let pairStamp = 0;
function pairsOf(row) {
  pairStamp++;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (pairSeen[pair] !== pairStamp) {
      pairSeen[pair] = pairStamp;
      n++;
    }
  }
  return n;
}

// Row-entropy cost: maximise sum(c*log2(c)) over the row's byte histogram (lower entropy wins).
const MAX_ROW = 1280 * 4;
const CLOG = new Float64Array(MAX_ROW + 1);
for (let c = 1; c <= MAX_ROW; c++) CLOG[c] = c * Math.log2(c);
const hist = new Int32Array(256);
function entropyScore(row) {
  hist.fill(0);
  for (let i = 0; i < row.length; i++) hist[row[i]]++;
  let s = 0;
  for (let b = 0; b < 256; b++) if (hist[b] > 0) s += CLOG[hist[b]];
  return -s; // lower is better, like the other costs
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

// Filtered raw data with one fixed filter type for every row.
function filteredFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// The three per-row heuristic filterings in one pass: each row's five trials are filtered once,
// costed three ways (minimum signed sum, fewest distinct byte pairs, lowest byte entropy), and
// each heuristic's winning trial is copied into its own raw buffer. Lower type wins a tie.
function filteredHeuristics(samples, width, height, bpp) {
  const stride = width * bpp;
  const size = height * (stride + 1);
  const raws = { minsum: new Uint8Array(size), pairs: new Uint8Array(size), entropy: new Uint8Array(size) };
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let bestMinsum = Infinity;
    let bestPairs = Infinity;
    let bestEntropy = Infinity;
    let typeMinsum = 0;
    let typePairs = 0;
    let typeEntropy = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const row = trial[t].subarray(1);
      const cMinsum = signedSum(row);
      if (cMinsum < bestMinsum) {
        bestMinsum = cMinsum;
        typeMinsum = t;
      }
      const cPairs = pairsOf(row);
      if (cPairs < bestPairs) {
        bestPairs = cPairs;
        typePairs = t;
      }
      const cEntropy = entropyScore(row);
      if (cEntropy < bestEntropy) {
        bestEntropy = cEntropy;
        typeEntropy = t;
      }
    }
    raws.minsum.set(trial[typeMinsum], at);
    raws.pairs.set(trial[typePairs], at);
    raws.entropy.set(trial[typeEntropy], at);
  }
  return raws;
}

// Brute-force per-row filter search: each row's five filters are shortlisted to the two with the
// lowest byte entropy, then weighed by deflate after the 32 KiB already chosen (level 4); the
// smaller stream wins, the lower filter type on a tie.
function filteredBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const costs = [0, 0, 0, 0, 0];
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      costs[t] = entropyScore(trial[t].subarray(1));
    }
    const shortlist = [0, 1, 2, 3, 4].sort((a, b) => costs[a] - costs[b] || a - b).slice(0, 2);
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = shortlist[0];
    let best = Infinity;
    for (const t of shortlist) {
      const len = deflateSync(
        trial[t],
        before.length === 0
          ? { level: BRUTE_LEVEL, memLevel: 9 }
          : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
      ).length;
      if (len < best || (len === best && t < type)) {
        best = len;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------- Compression search ----------
const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS = { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
// Extra deflate settings tried on the winning filtered data only.
const WINNER_OPTS = [
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_FIXED },
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
];
const FIXED_OVERHEAD = 8 + 25 + 12 + 12; // signature + IHDR + IDAT framing + IEND

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// The filtered candidates worth screening for a form. A frequency-ordered palette is screened
// unfiltered only (its indices are categorical; filtering them adds noise), a luminance-ordered
// palette also gets the per-row heuristics, and channel forms get fixed filters too.
function candidatesOf(form, width, height) {
  const out = [];
  const add = (choice, data) => out.push({ form, choice, data });
  add(0, filteredFixed(form.samples, width, height, form.bpp, 0));
  if (form.kind === 'palette-count') return out;
  const heur = filteredHeuristics(form.samples, width, height, form.bpp);
  add('minsum', heur.minsum);
  add('pairs', heur.pairs);
  add('entropy', heur.entropy);
  if (form.kind === 'channels') {
    add(1, filteredFixed(form.samples, width, height, form.bpp, 1));
    add(2, filteredFixed(form.samples, width, height, form.bpp, 2));
    add(4, filteredFixed(form.samples, width, height, form.bpp, 4));
  }
  return out;
}

function squeeze(rgba, width, height) {
  const forms = formsOf(rgba);
  // Screen every candidate at level 6.
  const screened = [];
  for (const form of forms) {
    const chunks = chunkBytes(form);
    for (const cand of candidatesOf(form, width, height)) {
      const z = deflateSync(cand.data, SCREEN_OPTS);
      screened.push({ ...cand, weight: z.length + chunks });
    }
  }
  screened.sort((a, b) => a.weight - b.weight);
  // Finalists: the two best screened candidates, plus a brute-force search on the best form.
  const finalists = screened.slice(0, 2);
  const bestForm = screened[0].form;
  finalists.push({ form: bestForm, choice: 'brute', data: filteredBrute(bestForm.samples, width, height, bestForm.bpp) });
  let best = null;
  for (const cand of finalists) {
    const chunks = chunkBytes(cand.form);
    const z = deflateSync(cand.data, FINAL_OPTS);
    const total = z.length + chunks + FIXED_OVERHEAD;
    if (best === null || total < best.total) {
      best = { form: cand.form, data: cand.data, idat: new Uint8Array(z.buffer, z.byteOffset, z.length), total };
    }
  }
  // Squeeze the winner's filtered data with the remaining deflate settings.
  const chunks = chunkBytes(best.form);
  for (const opts of WINNER_OPTS) {
    const z = deflateSync(best.data, opts);
    const total = z.length + chunks + FIXED_OVERHEAD;
    if (total < best.total) {
      best = { ...best, idat: new Uint8Array(z.buffer, z.byteOffset, z.length), total };
    }
  }
  return pngBytes(width, height, best.form.colourType, best.form.plte, best.form.trns, best.idat);
}

// ---------- Main ----------
for (const id of readdirSync(IN_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png'))));
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
