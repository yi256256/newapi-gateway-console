// 纯 JS PNG 生成器：内存实时绘制随机色块 + 3 位 7 段数码管数字
// 无第三方依赖，仅用 node:zlib，确保每次出题都是全新二进制
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

// 7 段数码管：每段用相对矩形表示 [x, y, w, h]（以数字框左上角为原点）
const SEG_W = 46;
const SEG_H = 92;
const TH = 11;
const SEGMENTS = {
  a: [TH, 0, SEG_W - TH * 2, TH],
  b: [SEG_W - TH, TH, TH, SEG_H / 2 - TH],
  c: [SEG_W - TH, SEG_H / 2, TH, SEG_H / 2 - TH],
  d: [TH, SEG_H - TH, SEG_W - TH * 2, TH],
  e: [0, SEG_H / 2, TH, SEG_H / 2 - TH],
  f: [0, TH, TH, SEG_H / 2 - TH],
  g: [TH, SEG_H / 2 - TH / 2, SEG_W - TH * 2, TH],
};
const DIGITS = {
  0: ['a', 'b', 'c', 'd', 'e', 'f'],
  1: ['b', 'c'],
  2: ['a', 'b', 'g', 'e', 'd'],
  3: ['a', 'b', 'g', 'c', 'd'],
  4: ['f', 'g', 'b', 'c'],
  5: ['a', 'f', 'g', 'c', 'd'],
  6: ['a', 'f', 'g', 'e', 'c', 'd'],
  7: ['a', 'b', 'c'],
  8: ['a', 'b', 'c', 'd', 'e', 'f', 'g'],
  9: ['a', 'b', 'c', 'd', 'f', 'g'],
};

class Canvas {
  constructor(w, h) {
    this.w = w;
    this.h = h;
    this.px = new Uint8Array(w * h * 4).fill(255);
  }
  fillRect(x, y, w, h, [r, g, b]) {
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(this.w, Math.round(x + w));
    const y1 = Math.min(this.h, Math.round(y + h));
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) {
        const i = (yy * this.w + xx) * 4;
        this.px[i] = r;
        this.px[i + 1] = g;
        this.px[i + 2] = b;
        this.px[i + 3] = 255;
      }
    }
  }
  toPng() {
    const raw = Buffer.alloc((this.w * 4 + 1) * this.h);
    let o = 0;
    for (let y = 0; y < this.h; y++) {
      raw[o++] = 0;
      const row = y * this.w * 4;
      for (let i = 0; i < this.w * 4; i++) raw[o++] = this.px[row + i];
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(this.w, 0);
    ihdr.writeUInt32BE(this.h, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    const idat = zlib.deflateSync(raw, { level: 9 });
    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', idat),
      chunk('IEND', Buffer.alloc(0)),
    ]);
  }
}

const PALETTE = [
  { name: 'RED', rgb: [214, 26, 26] },
  { name: 'GREEN', rgb: [22, 158, 74] },
  { name: 'BLUE', rgb: [28, 78, 216] },
];

function randomInt(min, max) {
  // min..max 闭区间，使用 CSPRNG 拒绝采样避免取模偏置
  const range = max - min + 1;
  const buf = new Uint32Array(1);
  const limit = Math.floor(0xffffffff / range) * range;
  let v;
  do {
    globalThis.crypto.getRandomValues(buf);
    v = buf[0];
  } while (v >= limit);
  return min + (v % range);
}

/**
 * 生成一张全新的识图题面 PNG。
 * @returns {{buffer: Buffer, answer: {color: string, digits: string}, dataUrl: string}}
 */
export function makeVisionPng() {
  const color = PALETTE[randomInt(0, PALETTE.length - 1)];
  const digits = String(randomInt(100, 999));

  const W = 460;
  const H = 180;
  const c = new Canvas(W, H);
  // 左侧纯色块
  c.fillRect(28, 24, 150, 132, color.rgb);
  // 右侧 3 位数字
  const startX = 214;
  const gap = 22;
  const topY = 40;
  const ink = [17, 17, 17];
  for (let i = 0; i < 3; i++) {
    const d = DIGITS[digits[i]];
    const ox = startX + i * (SEG_W + gap);
    for (const s of d) {
      const [rx, ry, rw, rh] = SEGMENTS[s];
      c.fillRect(ox + rx, topY + ry, rw, rh, ink);
    }
  }
  const buffer = c.toPng();
  return {
    buffer,
    answer: { color: color.name, digits },
    dataUrl: 'data:image/png;base64,' + buffer.toString('base64'),
  };
}

/**
 * 反向解析本模块生成的题面 PNG（仅用于本地模拟网关自测）。
 * @returns {{color:string, digits:string}}
 */
export function decodeVisionPng(buf) {
  let off = 8;
  let w = 0;
  let h = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = 1 + w * 4;
  const px = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const base = y * stride + 1;
    for (let x = 0; x < w; x++) {
      const i = base + x * 4;
      px[(y * w + x) * 3] = raw[i];
      px[(y * w + x) * 3 + 1] = raw[i + 1];
      px[(y * w + x) * 3 + 2] = raw[i + 2];
    }
  }
  const at = (x, y) => {
    const i = (Math.round(y) * w + Math.round(x)) * 3;
    return [px[i], px[i + 1], px[i + 2]];
  };
  const [r, g, b] = at(100, 90);
  let best = null;
  let bd = Infinity;
  for (const p of PALETTE) {
    const d = (p.rgb[0] - r) ** 2 + (p.rgb[1] - g) ** 2 + (p.rgb[2] - b) ** 2;
    if (d < bd) {
      bd = d;
      best = p.name;
    }
  }
  let digits = '';
  const startX = 214;
  const gap = 22;
  const topY = 40;
  const order = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  for (let i = 0; i < 3; i++) {
    const ox = startX + i * (SEG_W + gap);
    const on = new Set();
    for (const s of order) {
      const [rx, ry, rw, rh] = SEGMENTS[s];
      const [sr, sg, sb] = at(ox + rx + rw / 2, topY + ry + rh / 2);
      if (sr < 128 && sg < 128 && sb < 128) on.add(s);
    }
    let hit = '?';
    for (const [d, segs] of Object.entries(DIGITS)) {
      if (segs.length === on.size && segs.every((s) => on.has(s))) {
        hit = d;
        break;
      }
    }
    digits += hit;
  }
  return { color: best, digits };
}
