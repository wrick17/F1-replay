import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import outlines from "../src/modules/home/data/circuitOutlines.json";
import { TrackView } from "../src/modules/replay/components/TrackView";
import {
  mirrorCircuitSurroundings,
  validateCircuitSurroundings,
} from "../src/modules/replay/utils/circuitSurroundings.util";
import { SCALE } from "../src/modules/replay/utils/geometry.util";
import { outlineScale } from "./build-circuit-outlines";

const GROUND = "#0b1217";
/** Share of the map over which its details fade into the page's ground. */
const FADE = 0.2;

/** Whole units (about half a pixel on a 4K screen) and relative steps: a tenth of the size. */
const compactPath = (d: string, scale: number) =>
  d
    .split("M")
    .slice(1)
    .map((part) => {
      const points = part
        .replace("Z", "")
        .trim()
        .split(/\s*L|\s+L?/)
        .map((point) => point.split(",").map((value) => Math.round(Number(value) * scale)));
      let [x, y] = points[0];
      const steps = [];
      for (const [nextX, nextY] of points.slice(1)) {
        assert(Number.isFinite(nextX) && Number.isFinite(nextY), part);
        if (nextX === x && nextY === y) continue;
        steps.push(`${nextX - x} ${nextY - y}`);
        [x, y] = [nextX, nextY];
      }
      const close = part.includes("Z") ? "z" : "";
      return steps.length
        ? `M${points[0].join(" ")}l${steps.join(" ")}${close}`.replaceAll(" -", "-")
        : "";
    })
    .join("");

for (const [key, { map }] of Object.entries(outlines)) {
  if (!map) continue;
  const data = JSON.parse(readFileSync(`public/circuits/${key}.json`, "utf8"));
  const surroundings = mirrorCircuitSurroundings(validateCircuitSurroundings(data));
  assert.equal(surroundings.circuitKey, Number(key));
  // Give TrackView the full map bounds for feature culling. Only its backdrop is kept.
  const [x, y, w, h] = map.map((value) => value / outlineScale);
  const markup = renderToStaticMarkup(
    createElement(TrackView, {
      surroundings,
      trackPath: [
        { x, y, z: 0 },
        { x: x + w, y: y + h, z: 0 },
      ],
      driverStates: {},
      driverNames: {},
      driverTeams: {},
      selectedDrivers: [],
    }),
  );
  const scale = outlineScale / SCALE;
  const backdrop = markup.slice(markup.indexOf("<g"), markup.indexOf("</svg>"));
  // Neighbours with the same look share one group, which keeps the drawing order.
  let shapes = "";
  let look = "";
  for (const [, attributes] of backdrop.matchAll(/<path ([^>]*?)\/?>/g)) {
    const d = compactPath(attributes.match(/\bd="([^"]*)"/)?.[1] ?? "", scale);
    if (!d) continue;
    const nextLook = attributes
      .replace(/\bd="[^"]*"/, "")
      .replace(/stroke-width="([^"]*)"/, (_, width) => `stroke-width="${(width * scale).toFixed(1)}"`)
      .replace(/\s+/g, " ")
      .trim();
    if (nextLook !== look) {
      shapes += `${look && "</g>"}<g ${nextLook}>`;
      look = nextLook;
    }
    shapes += `<path d="${d}"/>`;
  }
  assert(shapes, `No map for circuit ${key}`);
  const [left, top, width, height] = map;
  const fades = [
    [0, 0, 1, 0],
    [1, 0, 0, 0],
    [0, 0, 0, 1],
    [0, 1, 0, 0],
  ].map(
    ([x1, y1, x2, y2], i) =>
      `<linearGradient id="f${i}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"><stop offset=".03" stop-color="${GROUND}"/><stop offset="${FADE}" stop-color="${GROUND}" stop-opacity="0"/></linearGradient>`,
  );
  const area = `x="${left}" y="${top}" width="${width}" height="${height}"`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${map.join(" ")}" width="${width}" height="${height}"><defs>${fades.join("")}</defs><g fill="none" stroke-linecap="round" stroke-linejoin="round">${shapes}</g></g>${fades.map((_, i) => `<rect ${area} fill="url(#f${i})"/>`).join("")}</svg>\n`;
  writeFileSync(`public/circuits/maps/${key}.svg`, svg);
  console.log(key, svg.length, Bun.gzipSync(svg).length);
}
