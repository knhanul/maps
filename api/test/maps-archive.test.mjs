import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createArchiver, parseMountinfo, mountFor } from "../map-worker/archive.mjs";

const PORT = 18108, base = "http://127.0.0.1:" + PORT;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gma")), root = path.join(dir, "maps"), nas = path.join(dir, "nas");
const WT = "worker-test-token", SID = "sess-test";
let api;
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
function mkIncoming(v) {
  const d = path.join(root, "incoming", v); fs.mkdirSync(d, { recursive: true });
  const b = Buffer.alloc(300); b.write("PMTiles", 0, "latin1"); b[7] = 3; b[99] = 1; b[100] = 0; b[101] = 12; b.write(v, 120, "latin1");
  fs.writeFileSync(path.join(d, "gildam.pmtiles"), b);
  fs.writeFileSync(path.join(d, "release.json"), JSON.stringify({ v }) + "\n");
  fs.writeFileSync(path.join(d, "SHA256SUMS"), sha(b) + "  gildam.pmtiles\n" + sha(fs.readFileSync(path.join(d, "release.json"))) + "  release.json\n");
}
const A = (p, m = "GET", body) => fetch(base + "/v1/admin" + p, { method: m, headers: { cookie: "__Host-gildam_admin=" + SID, "x-gildam-admin": "1", "content-type": "application/json" }, body: body && JSON.stringify(body) });
const W = (p, m = "GET", body) => fetch(base + "/v1/worker" + p, { method: m, headers: { authorization: "Bearer " + WT, "content-type": "application/json" }, body: body && JSON.stringify(body) });
const waitVerified = async (v) => { for (let i = 0; i < 50; i++) { const r = (await (await A("/releases")).json()).items.find((x) => x.version === v); if (r && r.status !== "verifying") return r; await new Promise((r) => setTimeout(r, 100)); } };
const statusOf = async (v) => (await (await A("/releases")).json()).items.find((x) => x.version === v)?.status;
const jobs = async () => (await (await A("/jobs")).json()).items;
async function publish(v) {
  mkIncoming(v);
  await W("/releases/" + v + "/verify", "POST"); await waitVerified(v);
  return A("/releases/" + v + "/publish", "POST");
}
const mountinfo = (fstype) => "22 1 8:1 / / rw - ext4 /dev/sda1 rw\n40 22 0:50 / /nas rw - " + fstype + " //192.168.0.250/Nuni-service rw\n";
function archiver(extra = {}) {
  const mi = path.join(dir, "mountinfo"); fs.writeFileSync(mi, extra.mountinfo ?? mountinfo("cifs"));
  return createArchiver({ log: () => {}, env: { GILDAM_API_URL: base, GILDAM_WORKER_TOKEN: WT, MAPS_ROOT: root, NAS_MOUNT: nas, NAS_DIR: path.join(nas, "maps", "archive"), MOUNTINFO: mi, NAS_FSTYPE: extra.fstype ?? "ext4", ...(extra.env || {}) } });
}

before(async () => {
  for (const s of ["incoming", "releases"]) fs.mkdirSync(path.join(root, s), { recursive: true });
  fs.mkdirSync(nas, { recursive: true });
  fs.mkdirSync(path.join(root, "terrain", "t1"), { recursive: true }); fs.writeFileSync(path.join(root, "terrain", "t1", "terrain.pmtiles"), "terrain");
  api = spawn(process.execPath, ["--experimental-sqlite", "src/server.mjs"], { env: { ...process.env, PORT, DB_PATH: dir + "/t.sqlite", MAPS_ROOT: root, MAPS_SCHEDULER: "0", WORKER_TOKEN_SHA256: sha(WT) }, stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 800));
  const db = new DatabaseSync(dir + "/t.sqlite");
  db.prepare("INSERT INTO admin_sessions (id_hash, sub, role, nickname, created_at, expires_at) VALUES (?,?,?,?,?,?)").run(sha(SID), "admin1", "platform_admin", "관리자", Date.now(), Date.now() + 3600e3);
  db.close();
});
after(() => api.kill());

test("mountinfo parsing picks the most specific mount", () => {
  const e = parseMountinfo(mountinfo("cifs"));
  assert.equal(mountFor(e, "/nas").fstype, "cifs");
  assert.equal(mountFor(e, "/nas/maps/archive").fstype, "cifs");
  assert.equal(mountFor(e, "/maps").fstype, "ext4");
});

test("archive job copies to NAS, verifies, marks archived, removes local; publishing unblocked", async () => {
  for (const v of ["v1", "v2", "v3"]) assert.equal((await publish(v)).status, 200);
  // v1 → pending_archive, 다음 게시 차단
  assert.equal(await statusOf("v1"), "pending_archive");
  mkIncoming("v4"); await W("/releases/v4/verify", "POST"); await waitVerified("v4");
  assert.equal((await A("/releases/v4/publish", "POST")).status, 409);

  const a = archiver();
  const r = await a.once();

  assert.ok(r && !r.retry);
  assert.equal(await statusOf("v1"), "archived");
  assert.ok(fs.existsSync(path.join(nas, "maps", "archive", "v1", "gildam.pmtiles")));
  assert.ok(!fs.existsSync(path.join(root, "releases", "v1")), "local copy removed");
  const j = (await jobs()).find((x) => x.type === "archive" && x.params.version === "v1");
  assert.equal(j.status, "done");
  // 보호 대상은 그대로
  assert.ok(fs.existsSync(path.join(root, "releases", "v2", "gildam.pmtiles")));
  assert.ok(fs.existsSync(path.join(root, "releases", "v3", "gildam.pmtiles")));
  assert.equal(fs.readFileSync(path.join(root, "terrain", "t1", "terrain.pmtiles"), "utf8"), "terrain");
  assert.equal(fs.readlinkSync(path.join(root, "current")), path.join("releases", "v3"));
  // 게시 차단 해제
  assert.equal((await A("/releases/v4/publish", "POST")).status, 200);
  assert.equal(await statusOf("v2"), "pending_archive");
});

test("NAS not mounted as cifs: job goes back to queued, nothing written, local kept", async () => {
  assert.equal(await statusOf("v2"), "pending_archive");
  const a = archiver({ mountinfo: mountinfo("ext4"), fstype: "cifs" });
  const r = await a.once();
  assert.ok(r.retry);
  const j = (await jobs()).find((x) => x.type === "archive" && x.params.version === "v2");
  assert.equal(j.status, "queued");
  assert.match(j.message, /cifs/);
  assert.ok(!fs.existsSync(path.join(nas, "maps", "archive", "v2")));
  assert.ok(fs.existsSync(path.join(root, "releases", "v2")));
  assert.equal(await statusOf("v2"), "pending_archive");
});

test("retry succeeds once NAS is available", async () => {
  const a = archiver();
  const r = await a.once();
  assert.ok(r && !r.retry);
  assert.equal(await statusOf("v2"), "archived");
  assert.ok(!fs.existsSync(path.join(root, "releases", "v2")));
});

test("corrupted local copy is not archived and local is kept", async () => {
  assert.equal((await publish("v5")).status, 200); // v3 → pending_archive
  assert.equal(await statusOf("v3"), "pending_archive");
  const f = path.join(root, "releases", "v3", "gildam.pmtiles");
  const orig = fs.readFileSync(f); const bad = Buffer.from(orig); bad[200] ^= 0xff; fs.writeFileSync(f, bad);
  const a = archiver();
  await a.once();
  const j = (await jobs()).find((x) => x.type === "archive" && x.params.version === "v3");
  assert.equal(j.status, "failed");
  assert.ok(fs.existsSync(f));
  assert.ok(!fs.existsSync(path.join(nas, "maps", "archive", "v3")));
  fs.writeFileSync(f, orig);
});

test("archive job never touches current or previous", async () => {
  const rel = (await (await A("/releases")).json());
  const prev = rel.items.find((x) => x.status === "previous").version;
  const a = archiver();
  await a.runJob({ id: 9999, type: "archive", params: { version: rel.current } });
  await a.runJob({ id: 9998, type: "archive", params: { version: prev } });
  assert.ok(fs.existsSync(path.join(root, "releases", rel.current)));
  assert.ok(fs.existsSync(path.join(root, "releases", prev)));
  await a.runJob({ id: 9997, type: "archive", params: { version: "../../terrain" } });
  assert.ok(fs.existsSync(path.join(root, "terrain", "t1", "terrain.pmtiles")));
});

test("restore copies an archived release back from NAS", async () => {
  assert.equal((await A("/releases/v1/restore", "POST")).status, 202);
  const a = archiver();
  const r = await a.once();
  assert.ok(r && !r.retry);
  assert.ok(fs.existsSync(path.join(root, "releases", "v1", "gildam.pmtiles")));
  const j = (await jobs()).find((x) => x.type === "restore" && x.params.version === "v1");
  assert.equal(j.status, "done");
});

test("worker cannot requeue a generate job", async () => {
  const c = await (await A("/jobs", "POST", { type: "generate", params: { build: "latest" } })).json();
  const claimed = await (await W("/jobs/claim", "POST", { types: ["generate"] })).json();
  assert.equal(claimed.id, c.id);
  await W("/jobs/" + c.id, "POST", { status: "queued" });
  const j = (await jobs()).find((x) => x.id === c.id);
  assert.equal(j.status, "running");
  await W("/jobs/" + c.id, "POST", { status: "failed", message: "test cleanup" });
});
