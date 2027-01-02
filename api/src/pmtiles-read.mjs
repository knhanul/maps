// PMTiles v3 읽기 전용 도우미: 특정 z/x/y 타일이 들어 있는지 확인 (자동 게시 안전 검사용)
import fs from "node:fs";
import zlib from "node:zlib";

function readAt(fd, offset, length) {
  const b = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, b, got, length - got, offset + got);
    if (n <= 0) break;
    got += n;
  }
  return b.subarray(0, got);
}

function decompress(buf, code) {
  if (code === 1 || code === 0) return buf;
  if (code === 2) return zlib.gunzipSync(buf);
  throw new Error("지원하지 않는 압축 방식 " + code);
}

function varint(buf, pos) {
  let result = 0, shift = 0;
  for (;;) {
    const b = buf[pos.i++];
    result += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return result;
    shift += 7;
  }
}

export function readHeader(fd) {
  const b = readAt(fd, 0, 127);
  if (b.length < 127 || b.toString("latin1", 0, 7) !== "PMTiles" || b[7] !== 3) throw new Error("PMTiles v3 헤더 아님");
  const u = (o) => Number(b.readBigUInt64LE(o));
  return {
    rootOffset: u(8), rootLength: u(16), leafOffset: u(40), leafLength: u(48), tileDataOffset: u(56),
    internalCompression: b[97], tileCompression: b[98], tileType: b[99], minZoom: b[100], maxZoom: b[101],
  };
}

function parseDirectory(buf) {
  const pos = { i: 0 };
  const n = varint(buf, pos);
  const entries = Array.from({ length: n }, () => ({ tileId: 0, runLength: 0, length: 0, offset: 0 }));
  let last = 0;
  for (let i = 0; i < n; i++) { last += varint(buf, pos); entries[i].tileId = last; }
  for (let i = 0; i < n; i++) entries[i].runLength = varint(buf, pos);
  for (let i = 0; i < n; i++) entries[i].length = varint(buf, pos);
  for (let i = 0; i < n; i++) {
    const v = varint(buf, pos);
    entries[i].offset = v === 0 ? (i > 0 ? entries[i - 1].offset + entries[i - 1].length : 0) : v - 1;
  }
  return entries;
}

function findEntry(entries, tileId) {
  let lo = 0, hi = entries.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (tileId < entries[mid].tileId) hi = mid - 1;
    else if (tileId > entries[mid].tileId) lo = mid + 1;
    else return entries[mid];
  }
  if (hi >= 0) {
    const e = entries[hi];
    if (e.runLength === 0) return e; // leaf directory
    if (tileId - e.tileId < e.runLength) return e;
  }
  return null;
}

export function zxyToTileId(z, x, y) {
  let acc = 0;
  for (let t = 0; t < z; t++) acc += 4 ** t;
  let n = 2 ** z, d = 0, rx, ry, tx = x, ty = y;
  for (let s = n / 2; s > 0; s = Math.floor(s / 2)) {
    rx = (tx & s) > 0 ? 1 : 0;
    ry = (ty & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    // rotate
    if (ry === 0) {
      if (rx === 1) { tx = s - 1 - tx; ty = s - 1 - ty; }
      const tmp = tx; tx = ty; ty = tmp;
    }
  }
  return acc + d;
}

export function lonLatToTile(lon, lat, z) {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const r = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  return [Math.min(n - 1, Math.max(0, x)), Math.min(n - 1, Math.max(0, y))];
}

// 타일이 있으면 {length, bytes} (압축 해제 후 크기), 없으면 null
export function readTile(file, z, x, y) {
  const fd = fs.openSync(file, "r");
  try {
    const h = readHeader(fd);
    if (z < h.minZoom || z > h.maxZoom) return null;
    const tileId = zxyToTileId(z, x, y);
    let dirOffset = h.rootOffset, dirLength = h.rootLength;
    for (let depth = 0; depth < 4; depth++) {
      const dir = parseDirectory(decompress(readAt(fd, dirOffset, dirLength), h.internalCompression));
      const e = findEntry(dir, tileId);
      if (!e) return null;
      if (e.runLength === 0) { dirOffset = h.leafOffset + e.offset; dirLength = e.length; continue; }
      const data = readAt(fd, h.tileDataOffset + e.offset, e.length);
      if (data.length !== e.length) throw new Error("타일 데이터가 잘림");
      const plain = decompress(data, h.tileCompression);
      return { length: e.length, bytes: plain.length };
    }
    return null;
  } finally { fs.closeSync(fd); }
}
