/**
 * [INPUT]: Unix 秒。
 * [OUTPUT]: 微软 Edge 在线朗读握手用的 Sec-MS-GEC v2 令牌。
 * [POS]: 与桌面端 ext/subcast-core/src/edge_tts.rs 同算法、同校验值。移植自 rany2/edge-tts drm.py（LGPL-3.0，https://github.com/rany2/edge-tts）。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export const EDGE_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";

const SHA256_INITIAL = [
  0x6A09E667, 0xBB67AE85, 0x3C6EF372, 0xA54FF53A, 0x510E527F, 0x9B05688C, 0x1F83D9AB, 0x5BE0CD19,
];
const SHA256_STATE = [
  0xFD9FBEA2, 0x91243CE7, 0xBE499094, 0xCD2E1E0A, 0x6C006F49, 0x04BD35AB, 0xFEB0A7E4, 0x03EFFBD2,
];
const SHA256_SCHEDULE = [
  0xEB24BF9E, 0x1558691F, 0xA0C09EE2, 0x0CFA32BA, 0xA622EE8C, 0xD1DD9491, 0xC0DD25A0, 0xF9E70AB6,
  0xF0C31573, 0x7058CE4E, 0x7188E606, 0x00E5AB33, 0xD258B060, 0x72766564,
];
const SHA256_ROUND_CONSTANTS = [
  0x428A2F98, 0x71374491, 0xB5C0FBCF, 0xE9B5DBA5, 0x3956C25B, 0x59F111F1, 0x923F82A4, 0xAB1C5ED5,
  0xD807AA98, 0x12835B01, 0x243185BE, 0x550C7DC3, 0x72BE5D74, 0x80DEB1FE, 0x9BDC06A7, 0xC19BF174,
  0xE49B69C1, 0xEFBE4786, 0x0FC19DC6, 0x240CA1CC, 0x2DE92C6F, 0x4A7484AA, 0x5CB0A9DC, 0x76F988DA,
  0x983E5152, 0xA831C66D, 0xB00327C8, 0xBF597FC7, 0xC6E00BF3, 0xD5A79147, 0x06CA6351, 0x14292967,
  0x27B70A85, 0x2E1B2138, 0x4D2C6DFC, 0x53380D13, 0x650A7354, 0x766A0ABB, 0x81C2C92E, 0x92722C85,
  0xA2BFE8A1, 0xA81A664B, 0xC24B8B70, 0xC76C51A3, 0xD192E819, 0xD6990624, 0xF40E3585, 0x106AA070,
  0x19A4C116, 0x1E376C08, 0x2748774C, 0x34B0BCB5, 0x391C0CB3, 0x4ED8AA4A, 0x5B9CCA4F, 0x682E6FF3,
  0x748F82EE, 0x78A5636F, 0x84C87814, 0x8CC70208, 0x90BEFFFA, 0xA4506CEB, 0xBEF9A3F7, 0xC67178F2,
];
// 每两个数为一组：系数、偏移。
const CS64_COEFFICIENTS = [
  0xE82E91B1, 0xB32700D0, 0x44DE24C6, 0x88DFF51D, 0x3BEB65BC, 0x29514038, 0xC89C5933, 0xB328CBDF,
  0x8D1EC211, 0xD405B4D5, 0x314EF5D5, 0x26E55F3C, 0xE92491B1, 0x607801C6, 0xF0A5B9D5, 0x82B2C1FB,
  0x06064CF3, 0xFA51A3DA, 0xDA79FA60, 0x207CC464, 0xBED20560, 0x3C3C74F3, 0x89F9C9F8, 0xD2D14B61,
  0x35FA38C6, 0xBB04A2C1, 0xCB49E3C6, 0xC5626167,
];

const mul = Math.imul;
const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
const swap = (x: number) => rotr(x, 16);
const sigma0 = (x: number) => rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
const sigma1 = (x: number) => rotr(x, 17) ^ rotr(x, 19) ^ (x >>> 10);

function expand(w: Uint32Array, first: number) {
  for (let i = first; i < 64; i++) w[i] = sigma1(w[i - 2]) + w[i - 7] + sigma0(w[i - 15]) + w[i - 16];
}

function rounds(state: ArrayLike<number>, w: Uint32Array, first: number): Uint32Array {
  let [a, b, c, d, e, f, g, h] = Array.from(state, (x) => x | 0);
  for (let i = first; i < 64; i++) {
    const k = first === 14 && i === 14 ? 0xC9DC06A7 : SHA256_ROUND_CONSTANTS[i];
    const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + (g ^ (e & (f ^ g))) + k + w[i]) | 0;
    const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) | (c & (a | b)))) | 0;
    [h, g, f, e, d, c, b, a] = [g, f, e, (d + t1) | 0, c, b, a, (t1 + t2) | 0];
  }
  return Uint32Array.of(a, b, c, d, e, f, g, h);
}

function initialState(view: DataView): Uint32Array {
  const w = new Uint32Array(64);
  w[14] = view.getUint32(0) >>> 8;
  w[15] = view.getUint32(3);
  for (let i = 16; i < 30; i++) {
    let v = SHA256_SCHEDULE[i - 16];
    v += (sigma1(w[i - 2]) ^ (i === 16 ? 0x000B92C0 : 0)) >>> 0;
    if (i >= 21) v += w[i - 7];
    if (i === 29) v += (sigma0(w[14]) ^ 0x059C0B80) >>> 0;
    w[i] = v;
  }
  w[30] = sigma1(w[28]) + w[23] + sigma0(w[15]) + w[14] + 0xC9DC06A7 - SHA256_ROUND_CONSTANTS[14];
  expand(w, 31);
  return rounds(SHA256_STATE, w, 14).map((x, i) => x + SHA256_INITIAL[i]);
}

function digest(data: Uint8Array): DataView {
  const total = 57 + data.length;
  const tail = data.length - 7;
  const padded = new DataView(new ArrayBuffer(Math.ceil((tail + 9) / 64) * 64));
  new Uint8Array(padded.buffer).set(data.subarray(7));
  padded.setUint8(tail, 0x80);
  padded.setUint32(padded.byteLength - 4, total * 8);
  let state = initialState(new DataView(data.buffer, data.byteOffset));
  for (let at = 0; at < padded.byteLength; at += 64) {
    const w = new Uint32Array(64);
    for (let i = 0; i < 16; i++) w[i] = padded.getUint32(at + i * 4);
    expand(w, 16);
    const before = state;
    state = rounds(before, w, 0).map((x, i) => x + before[i]);
  }
  const out = new DataView(new ArrayBuffer(32));
  state.forEach((x, i) => out.setUint32(i * 4, x));
  return out;
}

function cs64(data: Uint8Array, hash: DataView): DataView {
  const keyA = hash.getUint32(0, true) | 1;
  const keyB = hash.getUint32(4, true) | 1;
  const factors = [mul(keyA, 0x82893933), mul(keyB, 0x82893933)];
  const terms: number[] = [];
  const offsets: number[] = [];
  for (let i = 0; i < CS64_COEFFICIENTS.length; i += 2) {
    terms.push(mul(CS64_COEFFICIENTS[i], factors[(i / 2) % 2]));
    offsets.push(CS64_COEFFICIENTS[i + 1]);
  }
  const words = new DataView(new ArrayBuffer(Math.ceil((data.length + 1) / 8) * 8));
  new Uint8Array(words.buffer).set(data, 1);
  for (let i = 0; i < words.byteLength / 4; i++) {
    const word = words.getUint32(i * 4, true);
    terms.push((mul(word, i % 2 ? keyB : keyA) + (i ? 0 : mul(0xF2F90B1A, factors[0]))) | 0);
    offsets.push((mul(swap(word), i % 2 ? 0xC31713DB : 0xEF0569FB) + (i ? 0 : 0x0B1A0000)) | 0);
  }
  let [swapAcc, swapLast, state, acc] = [0, 0, 0, 0];
  for (let i = 0; i < terms.length; i += 2) {
    const [x, y] = [terms[i], terms[i + 1]];
    let q = mul(swap((offsets[i] + x) | 0), 0x76F50F34);
    swapAcc = (swapAcc + mul(swap(q), 0xC3EFEA97) + q) | 0;
    q = mul(swap((offsets[i + 1] + y) | 0), 0x1881CE3C);
    swapLast = (mul(swap(q), 0x35BD1EC9) + q) | 0;
    swapAcc = (swapAcc + swapLast) | 0;
    state = (mul(state, keyA) + x) | 0;
    for (const k of [0xCF98B111, 0x87085B9F, 0x12CEB96D, 0x257E1D83]) state = mul(swap(state), k);
    acc = (acc + state) | 0;
    state = (mul(state, keyB) + y) | 0;
    for (const k of [0xA27416F5, 0xD38396FF, 0x7C932B89, 0xBFA49F69]) state = mul(swap(state), k);
    acc = (acc + state) | 0;
  }
  const out = new DataView(new ArrayBuffer(8));
  out.setUint32(0, swapLast ^ state, true);
  out.setUint32(4, swapAcc ^ acc, true);
  return out;
}

const hex = (view: DataView) => Array.from(new Uint8Array(view.buffer), (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();

/** 令牌每 5 分钟换一次。 */
export function edgeToken(unixSeconds: number): string {
  const seconds = Math.floor(unixSeconds) + 11_644_473_600;
  const data = new TextEncoder().encode(`${BigInt(seconds - (seconds % 300)) * 10_000_000n}${EDGE_CLIENT_TOKEN}`);
  const hash = digest(data);
  return `${hex(cs64(data, hash))}-${hex(hash)}`;
}
