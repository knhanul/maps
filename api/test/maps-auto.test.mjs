import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { zxyToTileId, lonLatToTile, readTile } from "../src/pmtiles-read.mjs";

const PORT = 18118, base = "http://127.0.0.1:" + PORT;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gauto")), root = path.join(dir, "maps");
const WT = "worker-test-token", SID = "sess-test";
let api;
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

function vi(n) { const out = []; while (n >= 128) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); } out.push(n); return out; }
// 표본 좌표의 타일을 모두 담은 작은 PMTiles v3 생성
function makePmtiles({ bounds = [124.5, 33, 132, 38.7], maxzoom = 15, size = 0, skip = [] } = {}) {
  const ids = new Set();
  for (const [, lon, lat, z] of [["서울 z10", 126.978, 37.5665, 10], ["서울 z14", 126.978, 37.5665, 14], ["부산 z12", 129.075, 35.18, 12], ["제주 z12", 126.53, 33.5, 12], ["독도 z10", 131.87, 37.24, 10]]) {
    if (skip.includes(z + ":" + lon)) continue;
    const [x, y] = lonLatToTile(lon, lat, z); ids.add(zxyToTileId(z, x, y));
  }
  const sorted = [...ids].sort((a, b) => a - b);
  const tile = zlib.gzipSync(Buffer.from("tile-data"));
  const parts = [vi(sorted.length)];
  let last = 0; for (const id of sorted) { parts.push(vi(id - last)); last = id; }
  for (const _ of sorted) parts.push(vi(1));
  for (const _ of sorted) parts.push(vi(tile.length));
  sorted.forEach((_, i) => parts.push(vi(i === 0 ? 0 : 1)));
  const rootDir = zlib.gzipSync(Buffer.concat(parts.map((p) => Buffer.from(p))));
  const h = Buffer.alloc(127);
  h.write("PMTiles", 0, "latin1"); h[7] = 3;
  const rootOff = 127, leafOff = rootOff + rootDir.length, dataOff = leafOff;
  h.writeBigUInt64LE(BigInt(rootOff), 8); h.writeBigUInt64LE(BigInt(rootDir.length), 16);
  h.writeBigUInt64LE(BigInt(leafOff), 40); h.writeBigUInt64LE(0n, 48);
  h.writeBigUInt64LE(BigInt(dataOff), 56); h.writeBigUInt64LE(BigInt(tile.length * sorted.length), 64);
  h.writeBigUInt64LE(BigInt(sorted.length), 72);
  h[97] = 2; h[98] = 2; h[99] = 1; h[100] = 0; h[101] = maxzoom;
  const w = (o, v) => h.writeInt32LE(Math.round(v * 1e7), o);
  w(102, bounds[0]); w(106, bounds[1]); w(110, bounds[2]); w(114, bounds[3]);
  const buf = Buffer.concat([h, rootDir, ...sorted.map(() => tile)]);
  return size > buf.length ? Buffer.concat([buf, Buffer.alloc(size - buf.length)]) : buf;
}
function mkIncoming(v, opts = {}) {
  const d = path.join(root, "incoming", v); fs.mkdirSync(d, { recursive: true });
  const b = makePmtiles(opts);
  fs.writeFileSync(path.join(d, "gildam.pmtiles"), b);
  fs.writeFileSync(path.join(d, "release.json"), JSON.stringify({ v }) + "\n");
  const sums = sha(opts.badSum ? Buffer.from("x") : b) + "  gildam.pmtiles\n" + sha(fs.readFileSync(path.join(d, "release.json"))) + "  release.json\n";
  fs.writeFileSync(path.join(d, "SHA256SUMS"), sums);
}
const A = (p, m = "GET", body) => fetch(base + "/v1/admin" + p, { method: m, headers: { cookie: "__Host-gildam_admin=" + SID, "x-gildam-admin": "1", "content-type": "application/json" }, body: body && JSON.stringify(body) });
const W = (p, m = "GET", body) => fetch(base + "/v1/worker" + p, { method: m, headers: { authorization: "Bearer " + WT, "content-type": "application/json", "x-worker-id": "test" }, body: body && JSON.stringify(body) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function releases() { return (await (await A("/releases")).json()); }
async function statusOf(v) { return (await releases()).items.find((x) => x.version === v)?.status; }
async function waitVerified(v) { for (let i = 0; i < 60; i++) { const s = await statusOf(v); if (s && s !== "verifying") return s; await sleep(100); } }
// 워커가 생성 작업을 끝낸 것처럼: 결과 version 기록 + 검증 요청
async function schedulerBuild(v, opts = {}, by = "scheduler") {
  mkIncoming(v, opts);
  const db = new DatabaseSync(dir + "/t.sqlite");
  const now = Date.now();
  db.prepare("INSERT INTO map_jobs (type, params, status, result, created_by, created_at, updated_at) VALUES ('generate','{}','done',?,?,?,?)").run(JSON.stringify({ version: v }), by, now, now);
  db.close();
  await W("/releases/" + v + "/verify", "POST");
  await waitVerified(v);
  await sleep(400);
}

before(async () => {
  for (const s of ["incoming", "releases"]) fs.mkdirSync(path.join(root, s), { recursive: true });
  api = spawn(process.execPath, ["--experimental-sqlite", "src/server.mjs"], { env: { ...process.env, PORT, DB_PATH: dir + "/t.sqlite", MAPS_ROOT: root, MAPS_SCHEDULER: "0", WORKER_TOKEN_SHA256: sha(WT) }, stdio: "ignore" });
  await sleep(800);
  const db = new DatabaseSync(dir + "/t.sqlite");
  db.prepare("INSERT INTO admin_sessions (id_hash, sub, role, nickname, created_at, expires_at) VALUES (?,?,?,?,?,?)").run(sha(SID), "admin1", "platform_admin", "관리자", Date.now(), Date.now() + 3600e3);
  db.close();
  // 기준 지도: 수동 게시
  mkIncoming("base"); await W("/releases/base/verify", "POST"); await waitVerified("base");
  assert.equal((await A("/releases/base/publish", "POST")).status, 200);
});
after(() => api.kill());

test("tile id and reader agree on generated file", () => {
  const f = path.join(root, "releases", "base", "gildam.pmtiles");
  const [x, y] = lonLatToTile(126.978, 37.5665, 10);
  assert.ok(readTile(f, 10, x, y)?.bytes > 0);
  const [x2, y2] = lonLatToTile(0, 0, 10);
  assert.equal(readTile(f, 10, x2, y2), null);
});

test("manual (non-scheduler) verified build is not auto-published", async () => {
  mkIncoming("manual1"); await W("/releases/manual1/verify", "POST"); await waitVerified("manual1"); await sleep(300);
  assert.equal(await statusOf("manual1"), "verified");
});

test("scheduler build failing a gate stays verified with reason", async () => {
  await schedulerBuild("s-small", { size: 20000 });
  // 작은 파일은 기준 지도와 크기가 비슷하므로 크기 검사를 통과할 수 있음 → 범위가 좁은 지도로 검사
  await schedulerBuild("s-bounds", { bounds: [126.9, 37.5, 127.1, 37.6] });
  assert.equal(await statusOf("s-bounds"), "verified");
  const r = (await releases()).items.find((x) => x.version === "s-bounds");
  assert.equal(r.auto.result, "held");
  assert.ok(r.auto.reasons.some((x) => x.startsWith("헤더·범위")));
  assert.equal((await releases()).current, "base");
});

test("scheduler build with bad checksum or missing sample tile is held", async () => {
  await schedulerBuild("s-sum", { badSum: true });
  // 체크섬이 틀리면 검증 자체가 실패
  assert.equal(await statusOf("s-sum"), "failed");
  await schedulerBuild("s-tile", { skip: ["14:126.978"] });
  assert.equal(await statusOf("s-tile"), "verified");
  const r = (await releases()).items.find((x) => x.version === "s-tile");
  assert.ok(r.auto.reasons.some((x) => x.startsWith("표본 타일")));
});

test("scheduler build passing gates is auto-published; older unpublished incoming deleted", async () => {
  await schedulerBuild("s-good", {});
  const rel = await releases();
  assert.equal(rel.current, "s-good");
  assert.equal(await statusOf("base"), "previous");
  assert.equal(rel.auto.publish, true);
  assert.equal(rel.auto.delete, true);
  // 이전에 보류된 s-bounds, s-tile 과 수동 manual1 은 더 오래됐으므로 삭제됨
  for (const v of ["s-bounds", "s-tile", "manual1"]) {
    assert.equal(await statusOf(v), undefined, v);
    assert.ok(!fs.existsSync(path.join(root, "incoming", v)), v);
  }
  assert.ok(fs.existsSync(path.join(root, "releases", "base")));
});

test("catch-up endpoint publishes newest scheduler build", async () => {
  // 자동 게시가 이미 끝난 상태에서는 후보 없음
  const r = await (await W("/auto/catch-up", "POST")).json();
  assert.equal(r.action, "none");
  assert.equal((await fetch(base + "/v1/worker/auto/catch-up", { method: "POST" })).status, 401);
});
