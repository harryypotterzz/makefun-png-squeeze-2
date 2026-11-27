// png-squeeze: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// Strategy (all deterministic, fixed work per image, no clock/env reads):
//   1. Decode the stored input PNG to RGBA.
//   2. Analyse the image: opaque? grey? how many distinct colours (<=256)?
//      a single fully-transparent key colour?
//   3. Build every lossless form that can hold it:
//        - palette (colour type 3) when <=256 colours, in count order and in
//          luminance order (transparent entries first, so tRNS stays short);
//        - grey / grey+alpha / RGB / RGBA (types 0/4/2/6), with a tRNS key
//          instead of an alpha channel when the image allows it.
//   4. For each form, one filter pass over the image computes all five PNG
//      filters per row and, fused into the same loops, each row's minimum-sum
//      and fewest-distinct-pairs costs. That yields, per form, the four fixed
//      filterings (0, 1, 2, 4) plus a minimum-sum-adaptive and a
//      pairs-adaptive filtering.
//   5. Screen the candidates (filter 0, the fixed filter with the lowest
//      total minimum-sum, minimum-sum-adaptive, pairs-adaptive) with zlib
//      level 6 and keep the smallest including PLTE/tRNS chunk overhead.
//   6. Re-compress the winner once at zlib level 9 and write the PNG:
//      IHDR, PLTE, tRNS, one IDAT, IEND only.
// Node 22, built-ins only (node:fs, node:path, node:zlib), no network.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/* ------------------------------------------------------------------ */
/* CRC-32 (PNG's) and PNG writing                                      */
/* ------------------------------------------------------------------ */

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

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/* ------------------------------------------------------------------ */
/* PNG decoding to RGBA                                                */
/* ------------------------------------------------------------------ */

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  if (bytes.length < 8 || sig.some((b, i) => bytes[i] !== b)) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      header = {
        width: new DataView(data.buffer, data.byteOffset, 13).getUint32(0),
        height: new DataView(data.buffer, data.byteOffset, 13).getUint32(4),
        depth: data[8],
        colourType: data[9],
        interlace: data[12],
      };
      if (header.depth !== 8 || header.interlace !== 0 || !Object.hasOwn(CHANNELS, header.colourType)) {
        throw new Error('unsupported IHDR');
      }
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unexpected chunk ${type}`);
  }
  if (!ended || idat.length === 0 || header === null) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const expected = height * (stride + 1);
  if (raw.length !== expected) throw new Error(`inflated ${raw.length} bytes, expected ${expected}`);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} filter ${ft}`);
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
      const e = samples[i];
      if (e >= entries) throw new Error(`palette index ${e} out of range`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ */
/* Image analysis                                                      */
/* ------------------------------------------------------------------ */

// Words of the RGBA bytes (a copy when unaligned); a word is the pixel's
// key, and its bytes are read back from a Uint8Array view of the word.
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

// The one fully-transparent value (grey or RGB) the image may key by tRNS
// instead of an alpha channel, or null when there is none.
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

/* ------------------------------------------------------------------ */
/* Forms: palette and channel samples                                  */
/* ------------------------------------------------------------------ */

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
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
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

// Every lossless form the image can take, palette forms first.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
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
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

/* ------------------------------------------------------------------ */
/* Filtering: one pass per form, all five filters per row              */
/*                                                                     */
/* For each row the five trial filterings are computed (filters 0, 1,  */
/* 2 and 4 straight into their fixed buffers, filter 3 into a scratch */
/* row), each trial's minimum-sum cost and distinct-adjacent-pair      */
/* count fused into the same loop. The row of the trial with the       */
/* lowest minimum-sum goes into the minsum-adaptive buffer, the lowest */
/* pairs count into the pairs-adaptive buffer. Returns the four fixed  */
/* buffers, the two adaptive buffers, and each filter's total          */
/* minimum-sum over the image.                                         */
/* ------------------------------------------------------------------ */

const SEEN = new Uint32Array(65536);

function filterPass(samples, width, height, bpp) {
  const stride = width * bpp;
  const rawSize = height * (stride + 1);
  const fixed = [new Uint8Array(rawSize), new Uint8Array(rawSize), new Uint8Array(rawSize), new Uint8Array(rawSize)];
  const FIXED_TYPE = [0, 1, 2, 4];
  const minsumBuf = new Uint8Array(rawSize);
  const pairsBuf = new Uint8Array(rawSize);
  const scratch = new Uint8Array(stride);
  const totals = [0, 0, 0, 0, 0];
  let stamp = 0;

  // Filter one row with `type` into `out`, returning [minsum, pairs].
  const costOf = (type, cur, prev, out) => {
    let ms = 0;
    let pr = 0;
    let prevByte = 0;
    const seen = SEEN;
    const st = ++stamp;
    if (type === 0) {
      for (let i = 0; i < stride; i++) {
        const v = cur[i];
        out[i] = v;
        ms += v < 128 ? v : 256 - v;
        const pair = (prevByte << 8) | v;
        if (seen[pair] !== st) {
          seen[pair] = st;
          pr++;
        }
        prevByte = v;
      }
    } else if (type === 1) {
      for (let i = 0; i < stride; i++) {
        const v = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
        out[i] = v;
        ms += v < 128 ? v : 256 - v;
        const pair = (prevByte << 8) | v;
        if (seen[pair] !== st) {
          seen[pair] = st;
          pr++;
        }
        prevByte = v;
      }
    } else if (type === 2) {
      for (let i = 0; i < stride; i++) {
        const v = (cur[i] - (prev === null ? 0 : prev[i])) & 0xff;
        out[i] = v;
        ms += v < 128 ? v : 256 - v;
        const pair = (prevByte << 8) | v;
        if (seen[pair] !== st) {
          seen[pair] = st;
          pr++;
        }
        prevByte = v;
      }
    } else if (type === 3) {
      for (let i = 0; i < stride; i++) {
        const v = (cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1)) & 0xff;
        out[i] = v;
        ms += v < 128 ? v : 256 - v;
        const pair = (prevByte << 8) | v;
        if (seen[pair] !== st) {
          seen[pair] = st;
          pr++;
        }
        prevByte = v;
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev === null ? 0 : prev[i];
        const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
        const v = (cur[i] - paeth(a, b, c)) & 0xff;
        out[i] = v;
        ms += v < 128 ? v : 256 - v;
        const pair = (prevByte << 8) | v;
        if (seen[pair] !== st) {
          seen[pair] = st;
          pr++;
        }
        prevByte = v;
      }
    }
    return [ms, pr];
  };

  const rows = [null, null, null, null, null]; // trial row views per filter type
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let bestMs = Infinity;
    let bestMsType = 0;
    let bestPr = Infinity;
    let bestPrType = 0;
    for (let t = 0; t < 5; t++) {
      const out = t === 3 ? scratch : fixed[FIXED_TYPE.indexOf(t)].subarray(at + 1, at + 1 + stride);
      const [ms, pr] = costOf(t, cur, prev, out);
      totals[t] += ms;
      if (ms < bestMs) {
        bestMs = ms;
        bestMsType = t;
      }
      if (pr < bestPr) {
        bestPr = pr;
        bestPrType = t;
      }
      rows[t] = out;
    }
    fixed[0][at] = 0;
    fixed[1][at] = 1;
    fixed[2][at] = 2;
    fixed[3][at] = 4;
    minsumBuf[at] = bestMsType;
    pairsBuf[at] = bestPrType;
    minsumBuf.set(rows[bestMsType], at + 1);
    pairsBuf.set(rows[bestPrType], at + 1);
  }
  return { fixed, FIXED_TYPE, minsumBuf, pairsBuf, totals };
}

/* ------------------------------------------------------------------ */
/* Brute-force filter choice                                           */
/*                                                                     */
/* For one form, each row is tried under all five filters and kept     */
/* under the one whose filtered row (with its filter byte) compresses  */
/* smallest at zlib level 4 after the 32 KiB written before it as a    */
/* dictionary, the lower type on a tie. This costs five small deflates */
/* a row, so it runs only on the form the screen already picked, and   */
/* only wins when its level-6 size beats the screen's winner.          */
/* ------------------------------------------------------------------ */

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

const BRUTE_CONTEXT = 32768;

function bruteFilter(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => {
    const row = new Uint8Array(stride + 1);
    return row;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[t][0] = t;
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const opts = before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before };
      const cost = deflateSync(trial[t], opts).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

/* ------------------------------------------------------------------ */
/* Screening and final compression                                     */
/* ------------------------------------------------------------------ */

const SCREEN = { level: 6, memLevel: 8 };
// The final zlib settings tried on the winner: level 9, memory level 8,
// default and filtered strategies; the smallest stream wins. (Memory
// level 9 and the other strategies never won on the practice set.)
const FINALS = [
  { level: 9, memLevel: 8 },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
];

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen one form's candidates at level 6; return the winner's filtered
// data and its total bytes (zlib + PLTE/tRNS chunks).
function screenForm(form, width, height) {
  const { fixed, FIXED_TYPE, minsumBuf, pairsBuf, totals } = filterPass(form.samples, width, height, form.bpp);
  const chunks = chunkBytes(form);
  // Best fixed filter among 1, 2, 4 by total minimum-sum.
  let bestFixed = 1;
  let bestTotal = totals[1];
  for (const t of [2, 4]) {
    if (totals[t] < bestTotal) {
      bestTotal = totals[t];
      bestFixed = t;
    }
  }
  const candidates = [
    { data: fixed[0] },
    { data: fixed[FIXED_TYPE.indexOf(bestFixed)] },
    { data: minsumBuf },
    { data: pairsBuf },
  ];
  let best = null;
  for (const c of candidates) {
    const z = deflateSync(c.data, SCREEN);
    const bytes = z.length + chunks;
    if (best === null || bytes < best.bytes) best = { data: c.data, bytes };
  }
  return best;
}

function encodeImage(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    const s = screenForm(form, width, height);
    if (best === null || s.bytes < best.bytes) best = { form, data: s.data, bytes: s.bytes };
  }
  // Brute-force filtering, only when the winning form is grey (colour
  // type 0): that is where it ever wins on the practice set (a smooth grey
  // screenshot gains ~4%), and it costs five small deflates a row. It is
  // adopted only when its level-6 size beats the screen's winner.
  if (best.form.colourType === 0) {
    const brute = bruteFilter(best.form.samples, width, height, best.form.bpp);
    const bruteBytes = deflateSync(brute, SCREEN).length + chunkBytes(best.form);
    if (bruteBytes < best.bytes) best = { form: best.form, data: brute, bytes: bruteBytes };
  }
  let idat = null;
  for (const opts of FINALS) {
    const z = deflateSync(best.data, opts);
    if (idat === null || z.length < idat.length) idat = z;
  }
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(idat)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/* ------------------------------------------------------------------ */

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
