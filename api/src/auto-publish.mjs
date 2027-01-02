// 자동 게시·자동 삭제 (2027-01-02)
// 주간 생성 작업으로 만든 지도가 검증을 통과하면 안전 검사를 거쳐 자동 게시하고, 게시되지 않은 채 남은 더 오래된 incoming 지도를 지움.
// 끄기: MAPS_AUTO_PUBLISH=0 (자동 게시·자동 삭제 모두 끔), MAPS_AUTO_DELETE=0 (자동 삭제만 끔)
import fs from "node:fs";
import path from "node:path";
import { readTile, lonLatToTile } from "./pmtiles-read.mjs";

export const AUTO_SIZE_TOLERANCE = 0.15;
// 대한민국 본토·제주·울릉·독도를 덮는지 확인하는 기준 범위
export const KOREA_COVER = [124.6, 33.1, 131.87, 38.6];
// 타일 표본: [이름, 경도, 위도, 줌]
export const SAMPLE_TILES = [
  ["서울 z10", 126.978, 37.5665, 10],
  ["서울 z14", 126.978, 37.5665, 14],
  ["부산 z12", 129.075, 35.18, 12],
  ["제주 z12", 126.53, 33.5, 12],
  ["독도 z10", 131.87, 37.24, 10],
];

export function autoConfig(env = process.env) {
  const on = (v, d) => (v == null || v === "" ? d : !["0", "false", "off", "no"].includes(String(v).toLowerCase()));
  const publish = on(env.MAPS_AUTO_PUBLISH, true);
  return { publish, delete: publish && on(env.MAPS_AUTO_DELETE, true) };
}

// 안전 검사. 결과: { ok, checks: [{name, ok, detail}], reasons: [] }
export async function checkPublishGates({ dir, currentFile, currentSize, hashFile, pmtilesHeader, pendingArchive }) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  // 1) 체크섬
  try {
    const sums = fs.readFileSync(path.join(dir, "SHA256SUMS"), "utf8");
    let n = 0;
    for (const line of sums.split(/\r?\n/).filter((l) => l.trim())) {
      const m = /^([0-9a-fA-F]{64}) [ *]?(.+)$/.exec(line.trim());
      if (!m) throw new Error("SHA256SUMS 형식 오류");
      const got = await hashFile(path.join(dir, m[2]));
      if (got !== m[1].toLowerCase()) throw new Error("SHA256 불일치: " + m[2]);
      n++;
    }
    if (!n) throw new Error("SHA256SUMS 비어 있음");
    add("체크섬", true, n + "개 파일 일치");
  } catch (e) { add("체크섬", false, e.message); }

  const file = path.join(dir, "gildam.pmtiles");
  let h = null, cur = null;
  // 2) 헤더·범위·줌
  try {
    h = await pmtilesHeader(file);
    if (currentFile && fs.existsSync(currentFile)) cur = await pmtilesHeader(currentFile);
    const b = h.bounds;
    const covers = b[0] <= KOREA_COVER[0] && b[1] <= KOREA_COVER[1] && b[2] >= KOREA_COVER[2] && b[3] >= KOREA_COVER[3];
    const problems = [];
    if (h.tile_type !== "mvt") problems.push("타일 형식 " + h.tile_type);
    if (!covers) problems.push("범위가 대한민국 전체를 덮지 않음 [" + b.join(",") + "]");
    if (cur && h.max_zoom !== cur.max_zoom) problems.push("최대 줌 " + h.max_zoom + " (현재 지도 " + cur.max_zoom + ")");
    if (!h.addressed_tiles) problems.push("타일 수 0");
    add("헤더·범위", problems.length === 0, problems.length ? problems.join("; ") : "z" + h.min_zoom + "–" + h.max_zoom + ", 범위 [" + b.join(",") + "]");
  } catch (e) { add("헤더·범위", false, e.message); }

  // 3) 크기
  try {
    const size = fs.statSync(file).size;
    if (!currentSize) add("크기", true, (size / 1e6).toFixed(0) + " MB (비교할 현재 지도 없음)");
    else {
      const ratio = size / currentSize;
      const ok = Math.abs(ratio - 1) <= AUTO_SIZE_TOLERANCE;
      add("크기", ok, (size / 1e6).toFixed(0) + " MB, 현재 지도 대비 " + ((ratio - 1) * 100).toFixed(1) + "% (허용 ±" + AUTO_SIZE_TOLERANCE * 100 + "%)");
    }
  } catch (e) { add("크기", false, e.message); }

  // 4) 표본 타일
  try {
    const missing = [], found = [];
    for (const [name, lon, lat, z] of SAMPLE_TILES) {
      const [x, y] = lonLatToTile(lon, lat, z);
      const t = readTile(file, z, x, y);
      if (!t || !t.bytes) missing.push(name); else found.push(name);
    }
    add("표본 타일", missing.length === 0, missing.length ? "데이터 없음: " + missing.join(", ") : found.length + "곳 확인");
  } catch (e) { add("표본 타일", false, e.message); }

  // 5) 보관 대기
  add("보관 대기", !pendingArchive.length, pendingArchive.length ? "NAS 보관 대기 중: " + pendingArchive.join(", ") : "없음");

  const reasons = checks.filter((c) => !c.ok).map((c) => c.name + ": " + c.detail);
  return { ok: reasons.length === 0, checks, reasons };
}
