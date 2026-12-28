import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { loadCatalog, loadManifest, loadReplayCore } from "../src/modules/archive/loader";
import { buildTrack, toReplayPlane } from "../src/modules/replay/services/trackBuilder.service";
import { computeBounds, type Point2D, SCALE } from "../src/modules/replay/utils/geometry.util";

export const outlineScale = SCALE * 4;

// Douglas-Peucker, keeping deviations below a quarter pixel at typical desktop size.
function simplify(points: Point2D[]): Point2D[] {
  const a = points[0],
    b = points[points.length - 1];
  const dx = b.x - a.x,
    dy = b.y - a.y,
    length = Math.hypot(dx, dy);
  let max = 0.65,
    split = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const x = points[i].x - a.x,
      y = points[i].y - a.y;
    const distance = length ? Math.abs(dy * x - dx * y) / length : Math.hypot(x, y);
    if (distance > max) {
      max = distance;
      split = i;
    }
  }
  return split
    ? [...simplify(points.slice(0, split + 1)).slice(0, -1), ...simplify(points.slice(split))]
    : [a, b];
}

async function generate() {
  const url = "https://f1-archive.wrick17worker.workers.dev/catalog.json";
  const catalog = await loadCatalog(url);
  const races = catalog.sessions
    .filter((s) => s.type === "Race")
    .sort((a, b) => b.year - a.year || a.round - b.round);
  const outlines: Record<number, { d: string; viewBox: number[]; map: number[] | null }> = {};
  for (const race of races) {
    const key = race.meeting.circuit_key;
    if (!key || outlines[key]) continue;
    const core = await loadReplayCore(url, await loadManifest(url, race));
    const points = buildTrack(core).trackPath.map((point) => {
      const { x, y } = toReplayPlane(point);
      return { x: x * outlineScale, y: y * outlineScale };
    });
    assert(points.length > 3, `Missing track for ${key}`);
    const line = simplify(points).map(({ x, y }) => ({ x: Math.round(x), y: Math.round(y) }));
    const { minX, minY, width, height, center } = computeBounds(line);
    const side = Math.round(Math.max(width, height) * 2.2);
    const map = existsSync(`public/circuits/${key}.json`)
      ? [center.x - side / 2, center.y - side / 2, side, side]
      : null;
    const deltas = line.slice(1, -1).map(({ x, y }, i) => `${x - line[i].x} ${y - line[i].y}`);
    const d = `M${line[0].x} ${line[0].y}l${deltas.join(" ")}z`.replaceAll(" -", "-");
    outlines[key] = { d, viewBox: [minX, minY, width, height], map };
    console.log(key, race.meeting.circuit_short_name, race.year, line.length);
  }
  assert(Object.keys(outlines).length >= 26, "Incomplete archive");
  const file = "src/modules/home/data/circuitOutlines.json";
  writeFileSync(file, JSON.stringify(outlines));
  execFileSync("node_modules/.bin/biome", ["format", "--write", file]);
}

if (import.meta.main) await generate();
