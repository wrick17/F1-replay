import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";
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

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  for (const [key, { map }] of Object.entries(outlines)) {
    if (!map) continue;
    const data = JSON.parse(readFileSync(`public/circuits/${key}.json`, "utf8"));
    const surroundings = mirrorCircuitSurroundings(validateCircuitSurroundings(data));
    assert.equal(surroundings.circuitKey, Number(key));
    // Give TrackView the full map bounds for feature culling. Only its backdrop SVG is rasterized.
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
    const viewBox = map.map((value) => (value * SCALE) / outlineScale).join(" ");
    const encoded = await page.evaluate(
      async ({ markup, viewBox }) => {
        const doc = new DOMParser().parseFromString(markup, "text/html");
        const svg = doc.querySelector("svg:has([data-map-features])");
        if (!svg) throw new Error("No replay map layer");
        const size = 2048;
        svg.setAttribute("viewBox", viewBox);
        svg.setAttribute("width", String(size));
        svg.setAttribute("height", String(size));
        const image = new Image();
        image.src = URL.createObjectURL(
          new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml" }),
        );
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = size;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas unavailable");
        ctx.drawImage(image, 0, 0);
        URL.revokeObjectURL(image.src);
        // Fade details to the replay ground, then let the page show through at the edge.
        const pixels = ctx.getImageData(0, 0, size, size);
        const ground = [11, 18, 23];
        for (let y = 0; y < size; y++) {
          for (let x = 0; x < size; x++) {
            const i = (y * size + x) * 4;
            const edge = Math.min(x, y, size - 1 - x, size - 1 - y);
            if (edge >= 448) continue;
            const mix = Math.max(0, (edge - 64) / 384);
            for (let c = 0; c < 3; c++)
              pixels.data[i + c] = ground[c] + mix * (pixels.data[i + c] - ground[c]);
            pixels.data[i + 3] = Math.min(255, edge);
          }
        }
        ctx.putImageData(pixels, 0, 0);
        for (const quality of [0.83, 0.65, 0.48, 0.32, 0.22]) {
          const url = canvas.toDataURL("image/webp", quality);
          if (url.length < 240000 || quality === 0.22) return url;
        }
        throw new Error("WebP encoding failed");
      },
      { markup, viewBox },
    );
    assert(encoded.startsWith("data:image/webp;base64,"));
    const bytes = Buffer.from(encoded.split(",")[1], "base64");
    writeFileSync(`public/circuits/maps/${key}.webp`, bytes);
    console.log(key, bytes.length);
  }
} finally {
  await browser.close();
}
