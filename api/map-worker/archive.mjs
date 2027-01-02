// 길담 지도 NAS 보관 워커 (컨테이너 gildam-map-archiver)
// archive 작업: releases/<버전> → NAS <NAS_DIR>/<버전>/ 복사 → NAS 에서 다시 읽어 SHA256 확인 → API 에 보관 완료 보고 → 로컬 사본 삭제
// restore 작업: NAS <버전>/ → releases/<버전> 복사 → 로컬에서 다시 읽어 SHA256 확인
// 안전장치: current·previous 지도, terrain, routing, incoming 은 절대 건드리지 않음.
//          NAS 가 CIFS 로 실제 마운트되어 있지 않으면 아무것도 쓰지 않음 (마운트가 빠지면 호스트의 빈 로컬 폴더에 쓰게 되므로).
//          실패하면 작업을 queued 로 되돌려 다시 시도할 수 있게 하고 이유를 남김.
// 환경: GILDAM_API_URL, GILDAM_WORKER_TOKEN, WORKER_ID, POLL_SEC(0=한 번만), MAPS_ROOT(/maps), NAS_DIR(/nas/maps/archive),
//       NAS_MOUNT(/nas), NAS_FSTYPE(cifs), NAS_MIN_FREE(바이트, 기본 1GB), MAX_ATTEMPTS(기본 48), RETRY_SEC(기본 300), STALE_SEC(기본 3600)
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const VER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class RetryableError extends Error {}

export function parseMountinfo(text) {
  // 형식: id parent major:minor root mountpoint options... - fstype source superopts
  const unesc = (s) => s.replace(/\\040/g, " ").replace(/\\011/g, "\t").replace(/\\134/g, "\\");
  return text.split("\n").filter(Boolean).map((l) => {
    const [left, right] = l.split(" - ");
    const lf = left.split(" "), rf = (right || "").split(" ");
    return { mountpoint: unesc(lf[4] || ""), root: unesc(lf[3] || ""), fstype: rf[0] || "", source: unesc(rf[1] || "") };
  });
}

// dir 을 포함하는 가장 구체적인 마운트
export function mountFor(entries, dir) {
  const d = path.resolve(dir);
  let best = null;
  for (const e of entries) {
    const mp = e.mountpoint;
    if (d === mp || d.startsWith(mp === "/" ? "/" : mp + "/")) {
      if (!best || mp.length >= best.mountpoint.length) best = e;
    }
  }
  return best;
}

export async function sha256(f) { const h = crypto.createHash("sha256"); for await (const c of fs.createReadStream(f)) h.update(c); return h.digest("hex"); }

export async function readSums(dir) {
  const txt = await fsp.readFile(path.join(dir, "SHA256SUMS"), "utf8").catch(() => { throw new Error("SHA256SUMS 없음: " + dir); });
  const m = new Map();
  for (const line of txt.split(/\r?\n/).filter((l) => l.trim())) {
    const x = /^([0-9a-fA-F]{64}) [ *]?(.+)$/.exec(line.trim());
    if (!x) throw new Error("SHA256SUMS 형식 오류: " + line.slice(0, 80));
    const name = x[2].replace(/^\.\//, "");
    if (name.includes("/") || name.startsWith(".")) throw new Error("허용되지 않는 파일명: " + name);
    m.set(name, x[1].toLowerCase());
  }
  if (![...m.keys()].some((n) => n.endsWith(".pmtiles"))) throw new Error("SHA256SUMS 에 .pmtiles 가 없음");
  return m;
}

// dir 안의 파일들이 SHA256SUMS 와 모두 일치하는지 다시 읽어서 확인
export async function verifyDir(dir) {
  const sums = await readSums(dir);
  let total = 0;
  for (const [name, want] of sums) {
    const f = path.join(dir, name);
    const st = await fsp.stat(f).catch(() => { throw new Error("파일 없음: " + f); });
    const got = await sha256(f);
    if (got !== want) throw new Error("SHA256 불일치: " + f);
    total += st.size;
  }
  return { files: [...sums.keys()], bytes: total };
}

// 로컬 사본 삭제. 권한이 없으면(예: 컨테이너 capability 제한) 다시 시도할 수 있는 오류로 처리
async function removeLocal(local) {
  try { await fsp.rm(local, { recursive: true, force: true }); }
  catch (e) {
    if (["EACCES", "EPERM", "EROFS"].includes(e.code)) throw new RetryableError("로컬 사본을 지우지 못함 (" + e.code + "): " + local);
    throw e;
  }
}

async function copyFileStable(src, dst) {
  await fsp.copyFile(src, dst);
  const fh = await fsp.open(dst, "r+").catch(() => null);
  if (fh) { await fh.sync().catch(() => {}); await fh.close(); }
}

// src → dst 복사. 임시 폴더에 받고 검증한 뒤 이름을 바꿈. dst 가 이미 있고 내용이 같으면 그대로 둠
export async function copyVerified(src, dst) {
  const srcInfo = await verifyDir(src);
  if (fs.existsSync(dst)) {
    try { await verifyDir(dst); return { ...srcInfo, reused: true }; }
    catch { await fsp.rm(dst, { recursive: true, force: true }); } // 이전 실패로 남은 불완전한 보관본/복원본만 지움
  }
  const tmp = path.join(path.dirname(dst), ".tmp-" + path.basename(dst));
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.mkdir(tmp, { recursive: true });
  try {
    for (const name of await fsp.readdir(src)) {
      const st = await fsp.stat(path.join(src, name));
      if (st.isFile()) await copyFileStable(path.join(src, name), path.join(tmp, name));
    }
    await verifyDir(tmp);
    await fsp.rename(tmp, dst);
  } catch (e) { await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {}); throw e; }
  const dstInfo = await verifyDir(dst); // 이름을 바꾼 뒤 다시 읽어서 확인
  return { ...dstInfo, reused: false };
}

export function createArchiver(opts = {}) {
  const E = { ...process.env, ...(opts.env || {}) };
  const api = (E.GILDAM_API_URL || "http://gildam-api:8080").replace(/\/$/, ""), tok = E.GILDAM_WORKER_TOKEN;
  const WID = E.WORKER_ID || "ovh-map-archiver";
  const MAPS = E.MAPS_ROOT || "/maps", NAS = E.NAS_DIR || "/nas/maps/archive", NAS_MOUNT = E.NAS_MOUNT || "/nas";
  const FSTYPE = E.NAS_FSTYPE || "cifs", MIN_FREE = Number(E.NAS_MIN_FREE ?? 1e9);
  const MAX_ATTEMPTS = Number(E.MAX_ATTEMPTS ?? 48);
  const MOUNTINFO = E.MOUNTINFO || "/proc/self/mountinfo";
  const log = opts.log || ((...a) => console.log(...a));
  const attempts = new Map();

  async function call(p, body, method = "POST") {
    const r = await fetch(api + "/v1/worker" + p, { method, headers: { authorization: "Bearer " + tok, "content-type": "application/json", "x-worker-id": WID }, body: method === "GET" ? undefined : JSON.stringify(body || {}) });
    if (r.status === 204) return null;
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(p + " " + r.status + " " + (j.error_description || ""));
    return j;
  }

  async function checkNas() {
    let txt;
    try { await fsp.readdir(NAS_MOUNT).catch(() => {}); txt = await fsp.readFile(MOUNTINFO, "utf8"); }
    catch (e) { throw new RetryableError("NAS 마운트 정보를 읽을 수 없음: " + e.message); }
    const m = mountFor(parseMountinfo(txt), NAS_MOUNT);
    if (!m || m.fstype !== FSTYPE) throw new RetryableError("NAS 가 " + FSTYPE + " 로 마운트되어 있지 않음 (" + NAS_MOUNT + ": " + (m ? m.fstype : "없음") + ") — 로컬 디스크에 쓰지 않도록 중단");
    try { await fsp.mkdir(NAS, { recursive: true }); await fsp.access(NAS, fs.constants.W_OK); }
    catch (e) { throw new RetryableError("NAS 보관 폴더에 쓸 수 없음: " + (e.code || e.message)); }
    return m;
  }

  const releases = () => call("/releases", null, "GET");

  function protectedVersions(rel) {
    const s = new Set(rel.items.filter((x) => x.status === "current" || x.status === "previous").map((x) => x.version));
    if (rel.current) s.add(rel.current);
    return s;
  }

  async function currentLinkTarget() {
    try { return path.basename(await fsp.readlink(path.join(MAPS, "current"))); } catch { return null; }
  }

  async function archive(job) {
    const v = String(job.params?.version || "");
    if (!VER_RE.test(v)) throw new Error("version 형식 오류: " + v);
    const rel = await releases();
    const r = rel.items.find((x) => x.version === v);
    if (protectedVersions(rel).has(v) || (await currentLinkTarget()) === v) throw new Error("보호 대상(current/previous)이라 보관하지 않음: " + v);
    if (!r) throw new Error("DB 에 없는 버전: " + v);
    const local = path.join(MAPS, "releases", v);
    const nasDir = path.join(NAS, v);
    const ref = "nas://Nuni-service/maps/archive/" + v;

    if (r.status === "archived") {
      // 이미 보관 완료로 표시됨 (예: 수동 보관). NAS 사본을 확인하고 로컬만 정리
      await checkNas();
      if (!fs.existsSync(nasDir)) throw new RetryableError("보관 완료로 표시됐지만 NAS 사본이 없음: " + nasDir);
      await verifyDir(nasDir).catch((e) => { throw new RetryableError("NAS 사본 확인 실패: " + e.message); });
      const had = fs.existsSync(local);
      if (had) await removeLocal(local);
      return { version: v, archive_ref: r.archive_ref || ref, removed_local: had, note: "이미 보관 완료 상태" };
    }
    if (r.status !== "pending_archive") throw new Error("보관 대기 상태가 아님 (" + r.status + "): " + v);

    await checkNas();
    if (fs.existsSync(local)) {
      const info = await verifyDir(local).catch((e) => { throw new Error("로컬 사본 확인 실패: " + e.message); });
      const st = await fsp.statfs(NAS);
      const free = st.bavail * st.bsize;
      if (free < info.bytes + MIN_FREE) throw new RetryableError("NAS 공간 부족: 여유 " + (free / 1e9).toFixed(1) + " GB < 필요 " + ((info.bytes + MIN_FREE) / 1e9).toFixed(1) + " GB");
      let cp;
      try { cp = await copyVerified(local, nasDir); }
      catch (e) { throw new RetryableError("NAS 복사·확인 실패: " + e.message); }
      await call("/releases/" + encodeURIComponent(v) + "/archived", { archive_ref: ref });
      // 삭제 직전에 상태와 보호 대상을 다시 확인
      const rel2 = await releases();
      const r2 = rel2.items.find((x) => x.version === v);
      if (!r2 || r2.status !== "archived") throw new Error("보관 완료 보고 후 상태가 archived 가 아님 (" + r2?.status + ") — 로컬 사본 유지");
      if (protectedVersions(rel2).has(v) || (await currentLinkTarget()) === v) throw new Error("삭제 직전 보호 대상이 됨 — 로컬 사본 유지: " + v);
      await verifyDir(nasDir);
      await removeLocal(local);
      return { version: v, archive_ref: ref, bytes: cp.bytes, reused_nas_copy: cp.reused, removed_local: true };
    }
    // 로컬이 이미 없음: NAS 사본이 확인되면 보관 완료로만 표시
    if (!fs.existsSync(nasDir)) throw new Error("로컬과 NAS 모두에 없음: " + v);
    await verifyDir(nasDir).catch((e) => { throw new RetryableError("NAS 사본 확인 실패: " + e.message); });
    await call("/releases/" + encodeURIComponent(v) + "/archived", { archive_ref: ref });
    return { version: v, archive_ref: ref, removed_local: false, note: "로컬 사본이 이미 없음" };
  }

  async function restore(job) {
    const v = String(job.params?.version || "");
    if (!VER_RE.test(v)) throw new Error("version 형식 오류: " + v);
    await checkNas();
    const nasDir = path.join(NAS, v);
    if (!fs.existsSync(nasDir)) throw new Error("NAS 보관본 없음: " + nasDir);
    const local = path.join(MAPS, "releases", v);
    if (fs.existsSync(local)) { await verifyDir(local); return { version: v, note: "로컬에 이미 있음" }; }
    let cp;
    try { cp = await copyVerified(nasDir, local); }
    catch (e) { await fsp.rm(path.join(MAPS, "releases", ".tmp-" + v), { recursive: true, force: true }).catch(() => {}); throw new RetryableError("복원 복사·확인 실패: " + e.message); }
    return { version: v, bytes: cp.bytes, restored_to: local };
  }

  async function runJob(job) {
    log("claimed", job.id, job.type, JSON.stringify(job.params));
    try {
      if (!["archive", "restore"].includes(job.type)) throw new Error("처리하지 않는 작업: " + job.type);
      const result = job.type === "archive" ? await archive(job) : await restore(job);
      await call("/jobs/" + job.id, { status: "done", progress: 1, message: "완료: " + result.version + (job.type === "archive" ? " NAS 보관" : " 복원"), result });
      attempts.delete(job.id);
      log("done", job.id, JSON.stringify(result));
      return { retry: false };
    } catch (e) {
      const n = (attempts.get(job.id) || 0) + 1; attempts.set(job.id, n);
      const retry = e instanceof RetryableError && n < MAX_ATTEMPTS;
      const msg = ((retry ? "실패 (" + n + "/" + MAX_ATTEMPTS + ", 다시 시도 예정): " : "실패: ") + e.message).slice(0, 1900);
      log("error", job.id, msg);
      await call("/jobs/" + job.id, { status: retry ? "queued" : "failed", message: msg }).catch((x) => log("report failed", x.message));
      return { retry };
    }
  }

  // 이전에 이 워커가 가져간 채 멈춘 작업을 다시 대기로
  async function recoverStale(staleSec = Number(E.STALE_SEC ?? 3600)) {
    const jobs = (await call("/jobs", null, "GET")).items || [];
    for (const j of jobs) {
      const t = Date.parse(j.heartbeat_at || j.claimed_at || 0);
      if (j.status === "running" && ["archive", "restore"].includes(j.type) && j.worker_id === "worker:" + WID && Date.now() - t > staleSec * 1000) {
        await call("/jobs/" + j.id, { status: "queued", message: "워커가 중단되어 다시 대기열에 넣음" }).catch(() => {});
        log("requeued stale", j.id);
      }
    }
  }

  async function once() {
    const job = await call("/jobs/claim", { types: ["archive", "restore"] });
    if (!job) return null;
    return runJob(job);
  }

  return { once, runJob, recoverStale, archive, restore, checkNas };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (isMain) {
  if (!process.env.GILDAM_WORKER_TOKEN) { console.error("GILDAM_WORKER_TOKEN 없음"); process.exit(1); }
  const POLL = Number(process.env.POLL_SEC ?? 60), RETRY = Number(process.env.RETRY_SEC ?? 300);
  const a = createArchiver();
  if (!POLL) { await a.once(); process.exit(0); }
  // 방금 시작한 워커는 이전에 가져간 작업을 처리 중일 수 없으므로, 자기 소유의 running 보관 작업을 바로 다시 대기열에 넣음
  await a.recoverStale(0).catch((e) => console.error("recover", e.message));
  for (;;) {
    let wait = POLL;
    try {
      for (;;) { const r = await a.once(); if (!r) break; if (r.retry) { wait = RETRY; break; } }
    } catch (e) { console.error("poll", e.message); }
    await new Promise((r) => setTimeout(r, wait * 1000));
  }
}
