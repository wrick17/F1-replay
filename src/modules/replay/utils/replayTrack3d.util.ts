import { materialColor, mix, smoothstep, vec3 } from "three/tsl";
import {
  BoxGeometry,
  BufferGeometry,
  CanvasTexture,
  Color,
  CylinderGeometry,
  DoubleSide,
  Float32BufferAttribute,
  type Material,
  Mesh,
  MeshStandardMaterial,
  type Node,
  PointLight,
  SRGBColorSpace,
} from "three/webgpu";
import type { ReplayAtmosphereState3D } from "./replayAtmosphere3d.util";
import { createReplayCanvas3D } from "./replayCanvas3d.util";
import type { ReplayMaterials3D } from "./replayMaterials3d.util";
import {
  planReplayTrackside3D,
  type ReplayVenue3D,
  type TrackSide3D,
} from "./replayTrackPlan3d.util";
import {
  gravelOuter,
  type ReplayWorldContext3D,
  roadHalfWidth,
  roadHeight,
} from "./replayWorldContext3d.util";
import {
  offsetTrackFrame3D,
  PIT_LANE_3D,
  pitGarageSlotM,
  rectanglePoint3D,
  type TrackFrame3D,
  type TrackPoint3D,
  type TrackSample3D,
} from "./track3d.util";

const mastHeightM = 21;

/** `mastHeight` is in world units; without a roadside spot the lamp hangs lower, over the road. */
export const replayFloodlightHeights3D = (
  pointY: number,
  terrainY: number,
  roadside: boolean,
  mastHeight = 0.02,
) => {
  const baseY = roadside && Math.abs(terrainY - pointY) < 0.012 ? terrainY : pointY;
  return { baseY, headY: baseY + (roadside ? mastHeight : mastHeight * 0.4) };
};

type Vec3 = [number, number, number];
const point3 = (p: TrackPoint3D, y = p.y ?? 0): Vec3 => [p.x, y, p.z];

/** Collects triangles of one material, so a whole circuit's concrete is one draw call. */
class Batch {
  position: number[] = [];
  index: number[] = [];
  extra: Array<{ name: string; size: number; values: number[] }>;
  constructor(...attributes: Array<[name: string, size: number]>) {
    this.extra = attributes.map(([name, size]) => ({ name, size, values: [] }));
  }
  vertex(p: Vec3, ...values: ArrayLike<number>[]) {
    this.position.push(p[0], p[1], p[2]);
    for (let i = 0; i < this.extra.length; i++) {
      const { size, values: list } = this.extra[i],
        given = values[i];
      for (let k = 0; k < size; k++) list.push(given?.[k] ?? 0);
    }
    return this.position.length / 3 - 1;
  }
  /** Corners run counter-clockwise seen from the front. */
  quad(a: Vec3, b: Vec3, c: Vec3, d: Vec3, ...values: ArrayLike<number>[][]) {
    const [i, j, k, l] = [a, b, c, d].map((p, n) => this.vertex(p, ...values.map((v) => v[n])));
    this.index.push(i, j, k, i, k, l);
  }
  mesh(material: Material, { cast = false, receive = true } = {}) {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new Float32BufferAttribute(this.position, 3));
    for (const { name, size, values } of this.extra)
      geometry.setAttribute(name, new Float32BufferAttribute(values, size));
    geometry.setIndex(this.index);
    geometry.computeVertexNormals();
    const mesh = new Mesh(geometry, material);
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    return mesh;
  }
}

/** Swap the kerb material's red and white for another venue's pair, keeping its wear. */
const tintKerb = (material: ReturnType<ReplayMaterials3D["clone"]>, venue: ReplayVenue3D) => {
  if (!venue.kerb || !material.colorNode) return;
  const [dark, light] = venue.kerb;
  const base = material.colorNode as unknown as Node<"vec3">;
  const redness = smoothstep(0.25, 0.75, base.x.sub(base.y).div(base.x.max(0.001)));
  material.colorNode = mix(
    base.mul(vec3(light[0] / 0.7, light[1] / 0.69, light[2] / 0.66)),
    vec3(...dark).mul(base.x.div(0.48)),
    redness,
  ).mul(materialColor as unknown as Node<"vec3">);
};

const BOARD_ROWS = [
  ["#f4f4f0", "#c8102e", "GRAND PRIX"],
  ["#10243f", "#ffffff", "APEX"],
  ["#c8102e", "#ffffff", "RACE CONTROL"],
  ["#f3c613", "#151515", "FULL THROTTLE"],
  ["#0d6b53", "#ffffff", "SLIPSTREAM"],
  ["#17191c", "#e9e9e6", "PODIUM"],
] as const;
/** Soft, medium and hard markings on the spare tyres. */
const TYRE_BANDS = [
  [0.6, 0.02, 0.02],
  [0.7, 0.45, 0.02],
  [0.7, 0.7, 0.68],
];
const BRAKE_BOARDS = ["200", "150", "100", "50"];

/** Neutral trackside graphics: six 8:1 hoardings, then the braking boards. */
const createBoardTexture = () => {
  const context = createReplayCanvas3D(1024);
  context.textAlign = "center";
  context.textBaseline = "middle";
  BOARD_ROWS.forEach(([ground, ink, text], row) => {
    context.fillStyle = ground;
    context.fillRect(0, row * 128, 1024, 128);
    context.fillStyle = ink;
    context.beginPath();
    context.moveTo(28, row * 128 + 100);
    context.lineTo(72, row * 128 + 28);
    context.lineTo(112, row * 128 + 28);
    context.lineTo(68, row * 128 + 100);
    context.fill();
    context.font = "italic 800 82px Arial, sans-serif";
    context.fillText(text, 560, row * 128 + 68, 820);
  });
  BRAKE_BOARDS.forEach((text, column) => {
    context.fillStyle = "#f6f6f2";
    context.fillRect(column * 256, 768, 256, 256);
    context.fillStyle = "#101113";
    context.fillRect(column * 256, 768, 256, 26);
    context.fillRect(column * 256, 998, 256, 26);
    context.font = "800 128px Arial, sans-serif";
    context.fillText(text, column * 256 + 128, 900, 226);
  });
  const texture = new CanvasTexture(context.canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
};

/** Team names for the garage fronts (two by six), then the speed limit signs. */
const createPitSignTexture = (bays: Array<{ teamName: string; color: string }>) => {
  const context = createReplayCanvas3D(1024);
  context.textAlign = "center";
  context.textBaseline = "middle";
  bays.slice(0, 12).forEach(({ teamName, color }, order) => {
    const x = (order % 2) * 512,
      y = (order >> 1) * 128;
    const { r, g, b } = new Color(color);
    context.fillStyle = color;
    context.fillRect(x, y, 512, 128);
    context.fillStyle = 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3 ? "#101214" : "#ffffff";
    context.font = "800 76px Arial, sans-serif";
    context.fillText(teamName, x + 256, y + 68, 470);
  });
  ["80", "60", "END"].forEach((text, column) => {
    const x = column * 256;
    context.fillStyle = "#f6f6f2";
    context.fillRect(x, 768, 256, 256);
    context.lineWidth = 26;
    context.strokeStyle = column < 2 ? "#c8102e" : "#101113";
    context.beginPath();
    context.arc(x + 128, 896, 104, 0, Math.PI * 2);
    context.stroke();
    context.fillStyle = "#101113";
    context.font = `800 ${column < 2 ? 120 : 72}px Arial, sans-serif`;
    context.fillText(text, x + 128, 902, 170);
  });
  const texture = new CanvasTexture(context.canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
};

export function* createReplayTrack3D(context: ReplayWorldContext3D) {
  const {
    scene,
    materials,
    metersToWorld: m,
    bridge,
    bridgeRange,
    pitPlan,
    terrainY,
    makeInstances,
    put,
    poleFrames,
    trackLights,
    verge,
  } = context;
  const plan = yield* planReplayTrackside3D(context);
  yield;
  const { venue, samples, sides, garageRow, braking, corners, onBridge, deckHalfWidth } = plan;
  const { pitHalfWidth, lane, laneAt, laneDistance, paving, row } = plan;
  const count = samples.length;

  const asphalt = new Batch(["trackSpace", 4]);
  const hard = new Batch();
  const paint = new Batch(["color", 3]);
  const kerbs = new Batch(["trackSpace", 4]);
  const runoff = new Batch(["color", 3]);
  const gravel = new Batch();
  const grass = new Batch(["color", 3], ["groundInfo", 2]);
  const concrete = new Batch(["surfaceUv", 2]);
  const slabs = new Batch(["surfaceUv", 2]);
  const armco = new Batch(["surfaceUv", 2]);
  const fence = new Batch(["surfaceUv", 2]);
  const tyres = new Batch(["surfaceUv", 2]);
  const roofs = new Batch(["surfaceUv", 2]);
  const painted = new Batch(["color", 3]);
  const glow = new Batch();
  const glass = new Batch();
  const boards = new Batch(["uv", 2]);
  const pitSigns = new Batch(["uv", 2]);
  const signal = new Batch();

  const roadY = (sample: TrackFrame3D) => (sample.point.y ?? 0) + roadHeight;
  const lift = 0.14 * m;
  /** Flat beside the road, then an even fall to the ground, and never below the ground. */
  const verticalAt = (sample: TrackFrame3D, offset: number, x: number, z: number, deck = false) => {
    const y = roadY(sample);
    const beyond = Math.abs(offset) - gravelOuter;
    if (deck || beyond <= 0) return y;
    return Math.max(terrainY(x, z) + lift, y - beyond * 0.3);
  };
  const surfacePoint = (sample: TrackSample3D, offset: number, deck = false): Vec3 => {
    const p = offsetTrackFrame3D(sample, offset);
    return [p.x, verticalAt(sample, offset, p.x, p.z, deck), p.z];
  };

  type Surface = { batch: Batch; values?: (sample: TrackSample3D, offset: number) => number[][] };
  /**
   * One lateral band along a route. Neighbouring bands share their edges, so none overlap.
   * `keep` cuts the band where another surface owns the ground.
   */
  const band = (
    { batch, values }: Surface,
    route: TrackSample3D[],
    side: number,
    from: (index: number) => number,
    to: (index: number) => number,
    keep?: (x: number, z: number) => boolean,
    raise?: (index: number, across: number) => number,
    columns?: number,
    level?: (index: number) => boolean,
  ) => {
    let previous: { section: number; columns: number; ids: number[] } | undefined;
    for (let i = 0; i < route.length - 1; i++) {
      const a = [from(i), to(i)],
        b = [from(i + 1), to(i + 1)];
      const width = Math.max(a[1] - a[0], b[1] - b[0]);
      if (width < 0.02 * m) continue;
      const steps = columns ?? Math.max(1, Math.ceil(width / (3.2 * m)));
      const deck = route === samples && onBridge(i) && onBridge(i + 1);
      const corner = (end: number, across: number): { p: Vec3; values: number[][] } => {
        const sample = route[i + end];
        const range = end ? b : a;
        const offset = side * (range[0] + (range[1] - range[0]) * across);
        const p = surfacePoint(sample, offset, deck || level?.(i + end));
        p[1] += raise?.(i + end, across) ?? 0;
        return { p, values: values?.(sample, offset) ?? [] };
      };
      const row = (end: number) =>
        Array.from({ length: steps + 1 }, (_, column) => corner(end, column / steps));
      const near = row(0),
        far = row(1);
      const flip = side < 0;
      const face = (p: Vec3, q: Vec3, r: Vec3) =>
        (q[2] - p[2]) * (r[0] - p[0]) - (q[0] - p[0]) * (r[2] - p[2]) > 1e-13;
      const inside = (p: Vec3) => !keep || keep(p[0], p[2]);
      const checks = near.length * 5;
      let kept = 0;
      if (keep)
        for (let c = 0; c < near.length; c++)
          for (const t of [0, 0.25, 0.5, 0.75, 1]) {
            const a = near[c].p,
              b = far[c].p;
            if (
              t === 1 ? keep(b[0], b[2]) : keep(a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t)
            )
              kept++;
          }
      if (keep && !kept) {
        previous = undefined;
        continue;
      }
      if (keep && kept < checks) {
        previous = undefined;
        // Cut finely: about 1.5 m cells, then bisect the edge inside each cell.
        const length = (route[i + 1].distance - route[i].distance) / 1.5;
        const slices = Math.max(2, Math.min(8, Math.ceil(length)));
        for (let c = 0; c < steps; c++) {
          const fine = Math.max(2, Math.ceil(width / steps / (1.5 * m)));
          for (let u = 0; u < fine; u++)
            for (let v = 0; v < slices; v++) {
              const cell = [
                [u, v],
                [u, v + 1],
                [u + 1, v + 1],
                [u + 1, v],
              ].map(([x, y]) =>
                mixVertex(
                  mixVertex(near[c], near[c + 1], x / fine),
                  mixVertex(far[c], far[c + 1], x / fine),
                  y / slices,
                ),
              );
              const outline = clipPolygon(cell, ({ p }) => inside(p));
              if (flip) outline.reverse();
              if (outline.length < 3) continue;
              const ids = outline.map((item) => batch.vertex(item.p, ...item.values));
              for (let k = 1; k < outline.length - 1; k++)
                if (face(outline[0].p, outline[k].p, outline[k + 1].p))
                  batch.index.push(ids[0], ids[k], ids[k + 1]);
            }
        }
        continue;
      }
      const first =
        previous?.section === i - 1 && previous.columns === steps
          ? previous.ids
          : near.map((item) => batch.vertex(item.p, ...item.values));
      const second = far.map((item) => batch.vertex(item.p, ...item.values));
      for (let c = 0; c < steps; c++) {
        const corners: Array<[number, Vec3]> = [
          [first[c], near[c].p],
          [second[c], far[c].p],
          [second[c + 1], far[c + 1].p],
          [first[c + 1], near[c + 1].p],
        ];
        if (flip) corners.reverse();
        for (const [x, y, z] of [
          [0, 1, 2],
          [0, 2, 3],
        ])
          if (face(corners[x][1], corners[y][1], corners[z][1]))
            batch.index.push(corners[x][0], corners[y][0], corners[z][0]);
      }
      previous = { section: i, columns: steps, ids: second };
    }
  };

  // Road: asphalt between the lines, and the lines themselves as their own bands.
  const lineWidth = 0.15 * m;
  const lineInner = roadHalfWidth - lineWidth;
  const sampleIndex = new Map(samples.map((sample, index) => [sample, index]));
  const road: Surface = {
    batch: asphalt,
    values: (sample, offset) => [
      [
        offset / m,
        sample.distance,
        1 + braking[sampleIndex.get(sample) ?? 0],
        plan.racingLine.offsetAt(sample.distance),
      ],
    ],
  };
  const whitePaint: Surface = { batch: paint, values: () => [[1, 1, 1]] };
  const besidePit = (margin: number) => (x: number, z: number) =>
    plan.pitDistance(x, z, pitHalfWidth + margin) >= pitHalfWidth + margin;
  const outsidePit = besidePit(-0.02 * m);
  // In tight bends one side's runoff can reach over the road itself; both levels of a bridge stay.
  const besideRoad = (x: number, z: number) => {
    if (!outsidePit(x, z)) return false;
    const { segment } = plan.nearMain(x, z, roadHalfWidth - 0.3 * m);
    return segment < 0 || onBridge(segment) || plan.underBridge(segment);
  };
  for (const side of [-1, 1] as const) {
    yield;
    const fixed = (value: number) => () => value;
    band(road, samples, side, fixed(0), fixed(lineInner));
    const lined = besidePit(0.25 * m);
    band(whitePaint, samples, side, fixed(lineInner), fixed(roadHalfWidth), lined);
    band(road, samples, side, fixed(lineInner), fixed(roadHalfWidth), (x, z) => !lined(x, z));
  }

  const stripColor = venue.strip ?? [0.03, 0.2, 0.085];
  // The runoff material carries its own green; vertex colours replace it here.
  const kerbProfile = (across: number) =>
    across < 0.3
      ? across * 0.1
      : across < 0.85
        ? 0.03 + (across - 0.3) * 0.036
        : (1 - across) * 0.33;
  // Desert venues have sand beside the road, street and marina circuits more paving.
  const dryness = venue.verge === "sand" ? 2 : verge.dryness;
  const open: Surface =
    venue.verge === "paved"
      ? { batch: hard }
      : { batch: grass, values: () => [verge.tint, [verge.stripes, dryness]] };
  for (const plan of sides) {
    yield;
    const { side } = plan;
    const at = (values: number[]) => (index: number) => values[index];
    // Blocks follow the kerb's own length, or they shrink inside a bend and stretch outside it.
    const kerbLine = samples.map((s) => offsetTrackFrame3D(s, side * (roadHalfWidth + 0.7 * m)));
    let run = 0;
    const kerbLength = new Map(
      samples.map((s, i) => {
        if (i)
          run +=
            Math.hypot(kerbLine[i].x - kerbLine[i - 1].x, kerbLine[i].z - kerbLine[i - 1].z) / m;
        return [s, run];
      }),
    );
    band(
      { batch: kerbs, values: (s, offset) => [[offset / m, kerbLength.get(s) ?? 0, 0.4]] },
      samples,
      side,
      () => roadHalfWidth,
      at(plan.kerb),
      outsidePit,
      (index, across) => (kerbProfile(across) * (plan.kerb[index] - roadHalfWidth)) / 1.5,
      6,
    );
    band(
      { batch: runoff, values: () => [stripColor] },
      samples,
      side,
      at(plan.kerb),
      at(plan.strip),
      besideRoad,
    );
    yield;
    band({ batch: hard }, samples, side, at(plan.strip), at(plan.tarmac), besideRoad);
    band({ batch: gravel }, samples, side, at(plan.tarmac), at(plan.gravel), besideRoad);
    band(open, samples, side, at(plan.gravel), at(plan.outer), besideRoad);
  }

  const wallQuad = (
    batch: Batch,
    a: Vec3,
    b: Vec3,
    bottomA: number,
    bottomB: number,
    along: [number, number],
    base: [number, number] = [bottomA, bottomB],
  ) =>
    batch.quad([a[0], bottomA, a[2]], [b[0], bottomB, b[2]], b, a, [
      [along[0], (bottomA - base[0]) / m],
      [along[1], (bottomB - base[1]) / m],
      [along[1], (b[1] - base[1]) / m],
      [along[0], (a[1] - base[0]) / m],
    ]);

  // Beyond the planned edge the ground meets the terrain: a bank, or a wall where it is steep.
  const bank = (
    route: TrackSample3D[],
    side: number,
    edge: (index: number) => number,
    taken: (x: number, z: number) => boolean,
    accept: (index: number) => boolean = () => true,
  ) => {
    const feet = route.map((sample, i) => {
      const top = surfacePoint(sample, side * edge(i));
      const drop = top[1] - terrainY(top[0], top[2]);
      const beyond = offsetTrackFrame3D(sample, side * (edge(i) + 0.4 * m));
      const infill = plan.inInfill(beyond.x, beyond.z);
      if (drop < 0.02 * m) return { top, drop: 0, foot: top, wall: false, infill };
      let width = drop * 1.7;
      let foot = offsetTrackFrame3D(sample, side * (edge(i) + width));
      // One refinement: the terrain at the foot differs from the terrain at the edge.
      width = Math.max(0.2 * m, (top[1] - terrainY(foot.x, foot.z)) * 1.7);
      foot = offsetTrackFrame3D(sample, side * (edge(i) + width));
      const wall =
        drop > 4 * m ||
        width > 9 * m ||
        [0.35, 0.7, 1].some((t) =>
          taken(top[0] + (foot.x - top[0]) * t, top[2] + (foot.z - top[2]) * t),
        );
      return {
        top,
        drop,
        infill,
        wall,
        foot: [foot.x, terrainY(foot.x, foot.z) - 0.05 * m, foot.z] as Vec3,
      };
    });
    for (let i = 0; i < route.length - 1; i++) {
      if (!accept(i) || !accept(i + 1)) continue;
      const a = feet[i],
        b = feet[i + 1];
      if (!a.drop && !b.drop) continue;
      if (a.infill || b.infill) continue;
      if (a.wall || b.wall) {
        if (Math.max(a.drop, b.drop) < 0.25 * m) continue;
        const [p, q, s, t] = side > 0 ? [b, a, i + 1, i] : [a, b, i, i + 1];
        wallQuad(
          concrete,
          p.top,
          q.top,
          p.top[1] - p.drop - 0.4 * m,
          q.top[1] - q.drop - 0.4 * m,
          side > 0
            ? [-route[s].distance, -route[t].distance]
            : [route[s].distance, route[t].distance],
        );
        continue;
      }
      const corners = [a.top, b.top, b.foot, a.foot] as [Vec3, Vec3, Vec3, Vec3];
      if (side < 0) corners.reverse();
      const four = <T>(value: T) => [value, value, value, value];
      if (open.batch === hard) hard.quad(...corners);
      else grass.quad(...corners, four(verge.tint), four([0, dryness]));
    }
  };
  const takenBeside = (x: number, z: number) =>
    plan.inCorridor(x, z, 0.1 * m) ||
    plan.pitDistance(x, z, pitHalfWidth + 0.2 * m) < pitHalfWidth + 0.2 * m ||
    plan.onApron(x, z, 0.2 * m);
  yield;
  for (const { side, outer } of sides)
    bank(
      samples,
      side,
      (index) => outer[index],
      (x, z) => takenBeside(x, z),
      (index) => !onBridge(index),
    );

  // Pit lane: its asphalt stops at the main road, and its verge stops at everything planned.
  const pitDrop = -0.012 * m;
  const metre = (value: number) => value * m;
  // The speed limit lines bound the marked lanes; without a plan they sit just outside the row.
  const limits = pitPlan
    ? [laneDistance(pitPlan.limitStartM), laneDistance(pitPlan.limitEndM)]
    : row
      ? [row.from - 30, row.to + 30]
      : [0, 0];
  const limited = (index: number) =>
    lane[index].distance > limits[0] - 0.5 && lane[index].distance < limits[1] + 0.5;
  yield;
  if (lane.length) {
    const outsideRoad = (x: number, z: number) =>
      plan.nearMain(x, z, roadHalfWidth).distance >= roadHalfWidth - 0.02 * m;
    const clearOfRoad = (x: number, z: number) =>
      plan.nearMain(x, z, roadHalfWidth + 0.5 * m).segment < 0;
    // The road's verge stops in a half circle around each end of the lane; pave that too.
    const pastEnd = (end: TrackSample3D, direction: number): TrackSample3D => {
      const x = end.point.x + end.tangent.x * direction * pitHalfWidth;
      const z = end.point.z + end.tangent.z * direction * pitHalfWidth;
      const { segment } = plan.nearMain(x, z, roadHalfWidth * 3);
      const y = segment < 0 ? end.point.y : samples[segment].point.y;
      return {
        ...end,
        point: { x, y, z },
        distance: end.distance + (direction * pitHalfWidth) / m,
      };
    };
    const last = lane[lane.length - 1];
    for (const cap of [
      [pastEnd(lane[0], -1), lane[0]],
      [last, pastEnd(last, 1)],
    ])
      for (const side of [-1, 1])
        band(
          { batch: hard },
          cap,
          side,
          () => 0,
          () => pitHalfWidth,
          (x, z) => outsideRoad(x, z) && !outsidePit(x, z),
          () => pitDrop,
          6,
          () => true,
        );
    const inner = metre(PIT_LANE_3D.innerLaneEndM);
    const laneEdge = Math.min(...paving[0], ...paving[1]) * m - 0.02 * m;
    for (const [k, side] of [-1, 1].entries()) {
      yield;
      const verge = plan.pitVerge[k];
      // On the garage side the verge starts at the paving itself, so only the far side checks it.
      // A wide verge inside a bend of the lane must not fold back over the lane.
      const outsideCorridor = (x: number, z: number) =>
        plan.pitDistance(x, z, laneEdge) >= laneEdge &&
        !plan.inCorridor(x, z, 0) &&
        (row?.side === side || !plan.onApron(x, z, 0));
      const edge = (index: number) => paving[k][index] * m;
      const level = () => true;
      const asphaltEnd = (index: number) => Math.min(edge(index), inner);
      band(
        { batch: hard },
        lane,
        side,
        () => 0,
        asphaltEnd,
        outsideRoad,
        () => pitDrop,
        undefined,
        level,
      );
      // Boxes, working strip and garage floors are one concrete slab.
      band(
        { batch: slabs, values: (sample, offset) => [[offset / m, sample.distance]] },
        lane,
        side,
        asphaltEnd,
        edge,
        outsideRoad,
        () => pitDrop,
        undefined,
        level,
      );
      const line = (from: number, to: number, when: (index: number) => boolean) =>
        band(
          whitePaint,
          lane,
          side,
          () => from * m,
          (index) => (when(index) ? to : from) * m,
          clearOfRoad,
          () => 0.004 * m,
          1,
          level,
        );
      line(PIT_LANE_3D.halfWidthM - 0.3, PIT_LANE_3D.halfWidthM - 0.15, (i) => !limited(i));
      line(PIT_LANE_3D.fastLaneHalfWidthM, PIT_LANE_3D.fastLaneHalfWidthM + 0.12, limited);
      yield;
      band(
        open,
        lane,
        side,
        edge,
        (index) => edge(index) + verge[index].width,
        outsideCorridor,
        undefined,
        undefined,
        (index) => verge[index].infill,
      );
      bank(
        lane,
        side,
        (index) => edge(index) + verge[index].width,
        (x, z) => takenBeside(x, z),
        (index) => {
          const p = offsetTrackFrame3D(lane[index], side * (edge(index) + verge[index].width));
          return !verge[index].infill && outsideCorridor(p.x, p.z);
        },
      );
    }
  }

  const beam = (
    batch: Batch,
    center: Vec3,
    size: Vec3,
    angle: number,
    values: (face: number) => number[][] = () => [],
  ) => {
    const [sx, sy, sz] = size.map((value) => value / 2);
    const at = (x: number, y: number, z: number): Vec3 => {
      const p = rectanglePoint3D({ x: center[0], z: center[2], angle }, x * sx, z * sz);
      return [p.x, center[1] + y * sy, p.z];
    };
    const faces = [
      [at(1, -1, 1), at(1, -1, -1), at(1, 1, -1), at(1, 1, 1)],
      [at(-1, -1, -1), at(-1, -1, 1), at(-1, 1, 1), at(-1, 1, -1)],
      [at(-1, 1, 1), at(1, 1, 1), at(1, 1, -1), at(-1, 1, -1)],
      [at(-1, -1, 1), at(1, -1, 1), at(1, 1, 1), at(-1, 1, 1)],
      [at(1, -1, -1), at(-1, -1, -1), at(-1, 1, -1), at(1, 1, -1)],
      [at(-1, -1, -1), at(1, -1, -1), at(1, -1, 1), at(-1, -1, 1)],
    ];
    faces.forEach((face, index) => {
      const [a, b, c, d] = face;
      batch.quad(
        a,
        b,
        c,
        d,
        ...values(index).map((value) => [value, value, value, value] as number[][]),
      );
    });
  };
  const paintedBeam = (center: Vec3, size: Vec3, angle: number, color: Color) =>
    beam(painted, center, size, angle, () => [color.toArray()]);
  const steel = new Color(0x9aa0a3),
    dark = new Color(0x1b1d20),
    pale = new Color(0xe4e5e1),
    orange = new Color(0xd9541e);

  // Barriers follow the planned line, so each run is one unbroken strip.
  type RailPoint = { p: Vec3; nx: number; nz: number; s: number; index: number };
  const posts: Array<{ p: Vec3; height: number; angle: number }> = [];
  const nearStand = (x: number, z: number) =>
    context.stands.some((stand) => {
      const dx = x - stand.x,
        dz = z - stand.z;
      const across = dx * Math.cos(stand.angle) - dz * Math.sin(stand.angle),
        along = dx * Math.sin(stand.angle) + dz * Math.cos(stand.angle);
      return (
        Math.abs(along) < (stand.lengthM / 2 + 6) * m && Math.abs(across) < stand.rows * m + 6 * m
      );
    });
  /** Cross-section points are [metres behind the face, metres above the base]. */
  const extrude = (batch: Batch, run: RailPoint[], section: [number, number][], ends = true) => {
    const at = (rail: RailPoint, [back, up]: [number, number]): Vec3 => [
      rail.p[0] + rail.nx * back * m,
      rail.p[1] + up * m,
      rail.p[2] + rail.nz * back * m,
    ];
    if (run.length < 2) return;
    // Facing from the road, +normal points away; the run's direction decides the winding.
    const [a, b] = run;
    const flip = (b.p[0] - a.p[0]) * a.nz - (b.p[2] - a.p[2]) * a.nx > 0;
    for (let i = 0; i < run.length - 1; i++)
      for (let k = 0; k < section.length - 1; k++) {
        const corners = [
          at(run[i], section[k]),
          at(run[i + 1], section[k]),
          at(run[i + 1], section[k + 1]),
          at(run[i], section[k + 1]),
        ] as [Vec3, Vec3, Vec3, Vec3];
        const uv = [
          [run[i].s, section[k][1]],
          [run[i + 1].s, section[k][1]],
          [run[i + 1].s, section[k + 1][1]],
          [run[i].s, section[k + 1][1]],
        ];
        if (flip) {
          corners.reverse();
          uv.reverse();
        }
        batch.quad(...corners, uv);
      }
    if (!ends) return;
    for (const [rail, reverse] of [
      [run[0], flip],
      [run[run.length - 1], !flip],
    ] as const) {
      const corners = [section[0], section[1], section[section.length - 2], section.at(-1)].map(
        (item) => at(rail, item as [number, number]),
      ) as [Vec3, Vec3, Vec3, Vec3];
      if (reverse) corners.reverse();
      batch.quad(
        ...corners,
        [0, 1, 1, 0].map((up, i) => [i < 2 ? 0 : 0.4, up]),
      );
    }
  };
  const concreteWall: [number, number][] = [
    [0, -0.3],
    [0.06, 1],
    [0.3, 1],
    [0.36, -0.3],
  ];
  const armcoRail: [number, number][] = [
    [0, 0],
    [0, 0.93],
    [0.08, 0.93],
    [0.08, 0],
  ];
  const splitRuns = <T extends RailPoint>(run: T[], accept: (rail: T) => boolean) => {
    const runs: T[][] = [];
    let current: T[] = [];
    for (const rail of run) {
      if (accept(rail)) current.push(rail);
      else {
        if (current.length > 1) runs.push(current);
        current = [];
      }
    }
    if (current.length > 1) runs.push(current);
    return runs;
  };
  /** Add points every `step` metres, so posts, boards and barrier ends land where planned. */
  const resample = (run: RailPoint[], step: number): RailPoint[] => {
    const result: RailPoint[] = [];
    let next = run[0].s;
    for (let i = 0; i < run.length - 1; i++) {
      const a = run[i],
        b = run[i + 1];
      for (; next < b.s; next += step) {
        const t = (next - a.s) / Math.max(1e-9, b.s - a.s);
        result.push({
          p: [0, 1, 2].map((k) => a.p[k] + (b.p[k] - a.p[k]) * t) as Vec3,
          nx: a.nx + (b.nx - a.nx) * t,
          nz: a.nz + (b.nz - a.nz) * t,
          s: next,
          index: a.index,
        });
      }
    }
    return result;
  };
  const addFence = (run: RailPoint[], from: number) => {
    extrude(
      fence,
      run,
      [
        [0.2, from],
        [0.2, 3],
        [-0.25, 3.5],
      ],
      false,
    );
    for (const rail of resample(run, 4))
      posts.push({
        p: [rail.p[0] + rail.nx * 0.26 * m, rail.p[1], rail.p[2] + rail.nz * 0.26 * m],
        height: 3.1,
        angle: Math.atan2(rail.nx, rail.nz),
      });
  };
  const addBarrier = (
    run: RailPoint[],
    kind: (rail: RailPoint) => "concrete" | "armco",
    fenced: (rail: RailPoint) => boolean,
  ) => {
    // Neighbouring kinds share the joint, so no gap opens between them.
    for (let start = 0; start < run.length - 1; ) {
      let end = start + 1;
      while (end < run.length - 1 && kind(run[end]) === kind(run[start])) end++;
      const part = run.slice(start, end + 1);
      if (kind(run[start]) === "concrete") extrude(concrete, part, concreteWall);
      else {
        extrude(armco, part, armcoRail);
        for (const rail of resample(part, 2))
          posts.push({
            p: [rail.p[0] + rail.nx * 0.16 * m, rail.p[1], rail.p[2] + rail.nz * 0.16 * m],
            height: 0.95,
            angle: Math.atan2(rail.nx, rail.nz),
          });
      }
      start = end;
    }
    for (const part of splitRuns(run, fenced)) addFence(part, 0.9);
  };
  /** A hoarding that bends with the barrier behind it, so the wall never shows through. */
  const board = (rails: RailPoint[], row: number, forward: number, bottom: number) => {
    const at = (rail: RailPoint, up: number): Vec3 => [
      rail.p[0] - rail.nx * forward * m,
      rail.p[1] + up * m,
      rail.p[2] - rail.nz * forward * m,
    ];
    const first = rails[0],
      last = rails[rails.length - 1];
    // Left and right as seen from the road, so the lettering never mirrors.
    const right = (last.p[0] - first.p[0]) * -first.nz + (last.p[2] - first.p[2]) * first.nx > 0;
    const top = 1 - row / 8,
      low = 1 - (row + 1) / 8;
    const across = (rail: RailPoint) => {
      const t = (rail.s - first.s) / Math.max(1e-9, last.s - first.s);
      return right ? t : 1 - t;
    };
    for (let i = 0; i < rails.length - 1; i++) {
      const [l, r] = right ? [rails[i], rails[i + 1]] : [rails[i + 1], rails[i]];
      boards.quad(at(l, bottom), at(r, bottom), at(r, bottom + 0.88), at(l, bottom + 0.88), [
        [across(l), low],
        [across(r), low],
        [across(r), top],
        [across(l), top],
      ]);
    }
  };
  function* barrierRun(plan: TrackSide3D) {
    const rails: Array<RailPoint & { valid: boolean; fence: boolean }> = samples.map(
      (sample, index) => {
        const offset = plan.side * (plan.barrier[index] || roadHalfWidth);
        const p = surfacePoint(sample, offset, onBridge(index));
        return {
          p,
          nx: sample.tangent.z * plan.side,
          nz: -sample.tangent.x * plan.side,
          s: sample.distance,
          index,
          valid: plan.barrier[index] > 0,
          fence: false,
        };
      },
    );
    yield;
    for (const rail of rails) rail.fence = !!venue.street || nearStand(rail.p[0], rail.p[2]);
    return splitRuns(rails, (rail) => rail.valid);
  }
  const straight = (rail: RailPoint) => plan.within(rail.s, -230, 170, 1) >= 1;
  for (const side of sides)
    for (const run of yield* barrierRun(side)) {
      yield;
      addBarrier(
        run,
        (rail) => (venue.street || straight(rail) || onBridge(rail.index) ? "concrete" : "armco"),
        (rail) => (rail as RailPoint & { fence: boolean }).fence || onBridge(rail.index),
      );
      // Tyre walls take the head-on end of a runoff.
      for (const part of splitRuns(run, (rail) => side.impact[rail.index] > 0.3))
        if ((part.at(-1)?.s ?? 0) - part[0].s > 4)
          extrude(tyres, part, [
            [-1.05, -0.1],
            [-1.05, 1],
            [-0.08, 1],
            [-0.08, -0.1],
          ]);
      yield;
      const signs = resample(run, 7.2);
      let next = 0;
      for (let i = 0; i < signs.length - 1; i++) {
        const { index, s } = signs[i];
        // Rails follow the run, so the search goes on from the last sign.
        while (next < run.length && run[next].s <= s + 0.01) next++;
        if (side.impact[index] > 0.05 || side.impact[signs[i + 1].index] > 0.05) continue;
        const block = Math.floor(s / 72);
        const chance = (Math.imul(block + 17 * side.side, 2654435761) >>> 0) / 4294967296;
        if (!straight(signs[i]) && chance > 0.42) continue;
        let end = next;
        while (end < run.length && run[end].s < signs[i + 1].s - 0.01) end++;
        const between = run.slice(next, end);
        board(
          [signs[i], ...between, signs[i + 1]],
          (block * 5 + (side.side > 0 ? 2 : 0)) % 6,
          0.04,
          0.06,
        );
      }
    }
  for (const side of [-1, 1]) {
    yield;
    const clearOfLane = besidePit(0.3 * m);
    const beside = row && row.side !== side ? 0.45 : 1.1;
    const rails = lane.map((sample, index) => {
      const offset = pitHalfWidth + beside * m;
      const p = surfacePoint(sample, side * offset);
      const valid =
        clearOfLane(p[0], p[2]) &&
        !plan.inCorridor(p[0], p[2], 0.6 * m) &&
        !plan.onApron(p[0], p[2], 0.6 * m) &&
        !context.overlapsMappedBuilding(p[0], p[2], 0.5 * m, false) &&
        plan.clearOfGarages(p[0], p[2], 0.5 * m);
      return {
        p,
        nx: sample.tangent.z * side,
        nz: -sample.tangent.x * side,
        s: sample.distance,
        index,
        valid,
      };
    });
    // Where the lane doubles back, a wall piece can cross it even between two clear samples.
    const crosses = rails.map((rail, i) => {
      const next = rails[i + 1];
      return (
        !!next &&
        [0.25, 0.5, 0.75].some(
          (t) =>
            !clearOfLane(
              rail.p[0] + (next.p[0] - rail.p[0]) * t,
              rail.p[2] + (next.p[2] - rail.p[2]) * t,
            ),
        )
      );
    });
    crosses.forEach((crossing, i) => {
      if (crossing) rails[i].valid = rails[i + 1].valid = false;
    });
    for (const run of splitRuns(rails, (rail) => rail.valid))
      addBarrier(
        run,
        () => "concrete",
        () => false,
      );
  }

  yield;
  if (bridge && bridgeRange) {
    const deck = samples.filter((_, index) => onBridge(index));
    const thickness = 1.3 * m;
    const at = (sample: TrackSample3D, offset: number, below: number): Vec3 =>
      point3(offsetTrackFrame3D(sample, offset), roadY(sample) - below);
    for (let i = 0; i < deck.length - 1; i++) {
      const a = deck[i],
        b = deck[i + 1];
      const uv = (low: number, high: number) => [
        [a.distance, low],
        [b.distance, low],
        [b.distance, high],
        [a.distance, high],
      ];
      const section = [
        [-deckHalfWidth, 0.02 * m],
        [-deckHalfWidth, thickness * 0.62],
        [-deckHalfWidth + 1.6 * m, thickness],
        [deckHalfWidth - 1.6 * m, thickness],
        [deckHalfWidth, thickness * 0.62],
        [deckHalfWidth, 0.02 * m],
      ];
      for (let k = 0; k < section.length - 1; k++)
        concrete.quad(
          at(a, section[k][0], section[k][1]),
          at(a, section[k + 1][0], section[k + 1][1]),
          at(b, section[k + 1][0], section[k + 1][1]),
          at(b, section[k][0], section[k][1]),
          uv(k, k + 1),
        );
    }
    // Piers on both sides of the opening, then abutments where the approaches begin.
    for (const t of [0.2, 0.34, 0.66, 0.8]) {
      const sample = deck[Math.round(t * (deck.length - 1))];
      const angle = Math.atan2(sample.tangent.x, sample.tangent.z);
      for (const side of [-0.55, 0.55]) {
        const p = offsetTrackFrame3D(sample, side * deckHalfWidth);
        const near = plan.nearMain(p.x, p.z, deckHalfWidth * 1.6, -1);
        if (near.distance < roadHalfWidth + 3.6 * m) continue;
        const bottom = terrainY(p.x, p.z) - 0.5 * m,
          top = roadY(sample) - thickness * 0.95;
        if (top - bottom < 0.8 * m) continue;
        beam(
          concrete,
          [p.x, (bottom + top) / 2, p.z],
          [2.4 * m, top - bottom, 1.1 * m],
          angle,
          () => [[0, 0]],
        );
      }
    }
    for (const [sample, outward] of [
      [deck[0], -1],
      [deck[deck.length - 1], 1],
    ] as const) {
      const steps = 8;
      for (let k = 0; k < steps; k++) {
        const l = at(sample, deckHalfWidth * ((2 * k) / steps - 1), 0.02 * m),
          r = at(sample, deckHalfWidth * ((2 * (k + 1)) / steps - 1), 0.02 * m);
        const [p, q] = outward > 0 ? [r, l] : [l, r];
        const low = (v: Vec3) => Math.min(v[1], terrainY(v[0], v[2])) - 0.5 * m;
        wallQuad(concrete, p, q, low(p), low(q), [k * 2, k * 2 + 2]);
        wallQuad(concrete, q, p, low(q), low(p), [k * 2, k * 2 + 2]);
      }
    }
  }

  // Flat markings rest 1 cm above the road.
  const mark = (
    sample: TrackSample3D,
    lateral: number,
    along: number,
    width: number,
    length: number,
    color: number[] = [1, 1, 1],
  ) => {
    const angle = Math.atan2(sample.tangent.x, sample.tangent.z);
    const base = offsetTrackFrame3D(sample, lateral);
    const at = (x: number, z: number): Vec3 => {
      const p = rectanglePoint3D({ ...base, angle }, (x * width) / 2, along + (z * length) / 2);
      return [
        p.x,
        roadY(sample) + (sample.tangent.y ?? 0) * (along + (z * length) / 2) + 0.012 * m,
        p.z,
      ];
    };
    paint.quad(at(-1, -1), at(-1, 1), at(1, 1), at(1, -1), [color, color, color, color]);
  };
  const sampleAt = (distance: number) => {
    const target = plan.wrap(distance);
    let low = 0,
      high = count - 1;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (samples[middle].progress <= target) low = middle;
      else high = middle;
    }
    const a = samples[low],
      b = samples[high];
    const t = (target - a.progress) / Math.max(1e-9, b.progress - a.progress);
    const blend = (x: number, y: number) => x + (y - x) * t;
    return {
      ...a,
      point: {
        x: blend(a.point.x, b.point.x),
        y: blend(a.point.y ?? 0, b.point.y ?? 0),
        z: blend(a.point.z, b.point.z),
      },
      tangent: {
        x: blend(a.tangent.x, b.tangent.x),
        y: blend(a.tangent.y ?? 0, b.tangent.y ?? 0),
        z: blend(a.tangent.z, b.tangent.z),
      },
      distance: blend(a.distance, b.distance),
      index: low,
    };
  };
  const start = sampleAt(0);
  const checks = Math.max(12, Math.round((lineInner * 2) / (0.7 * m)));
  for (let row = 0; row < 2; row++)
    for (let column = 0; column < checks; column++) {
      const shade = (row + column) % 2 ? 1 : 0.03;
      const width = (lineInner * 2) / checks;
      mark(start, -lineInner + width * (column + 0.5), (row - 0.5) * 0.6 * m, width, 0.6 * m, [
        shade,
        shade,
        shade,
      ]);
    }
  for (let slot = 0; slot < 22; slot++) {
    const sample = sampleAt(-(6 + slot * 8));
    const lateral = (slot % 2 ? -1 : 1) * roadHalfWidth * 0.42;
    mark(sample, lateral, 0, 2.5 * m, 0.18 * m);
    for (const edge of [-1, 1])
      mark(sample, lateral + edge * 1.25 * m, -0.7 * m, 0.14 * m, 1.5 * m);
  }

  const addPosts = () => {
    const mesh = makeInstances(new BoxGeometry(1, 1, 1), postMetal, posts.length);
    posts.forEach(({ p, height, angle }, index) => {
      put(
        mesh,
        index,
        p[0],
        p[1] + ((height - 0.3) / 2) * m,
        p[2],
        0.1 * m,
        (height + 0.3) * m,
        0.12 * m,
        angle,
      );
    });
    mesh.castShadow = false;
    mesh.instanceMatrix.needsUpdate = true;
  };

  const boardTexture = createBoardTexture();
  const pitSignTexture = createPitSignTexture(garageRow);
  const pitSignMaterial = new MeshStandardMaterial({ map: pitSignTexture, roughness: 0.5 });
  const signalMaterial = new MeshStandardMaterial({
    color: 0x0a3a18,
    emissive: 0x18ff5a,
    emissiveIntensity: 2,
  });
  const boardMaterial = new MeshStandardMaterial({ map: boardTexture, roughness: 0.55 });
  const paintedMaterial = new MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.5,
    metalness: 0.1,
    side: DoubleSide,
  });
  const postMetal = new MeshStandardMaterial({ color: 0x8b9193, roughness: 0.5, metalness: 0.6 });
  const glowMaterial = new MeshStandardMaterial({
    color: 0x55585a,
    emissive: 0xfff1d6,
    emissiveIntensity: 0,
    roughness: 0.4,
  });
  const glassMaterial = new MeshStandardMaterial({
    color: 0x1a2328,
    emissive: 0xffd9a0,
    emissiveIntensity: 0,
    roughness: 0.12,
    metalness: 0.6,
  });

  // Braking boards face the approaching cars, just in front of the outside barrier.
  yield;
  for (const corner of corners) {
    if (corner.approach - corner.speed < 16) continue;
    BRAKE_BOARDS.forEach((text, column) => {
      const sample = sampleAt(corner.start - Number(text));
      const side = corner.outside > 0 ? sides[1] : sides[0];
      const barrier = side.barrier[sample.index];
      if (!barrier || onBridge(sample.index) || Math.abs(sample.curvature) > 1 / 280) return;
      const offset = Math.max(roadHalfWidth + 1.4 * m, barrier - 1.5 * m);
      if (barrier - offset < 0.7 * m) return;
      const base = surfacePoint(sample, side.side * offset);
      const angle = Math.atan2(sample.tangent.x, sample.tangent.z);
      const at = (x: number, y: number): Vec3 => {
        const p = rectanglePoint3D({ x: base[0], z: base[2], angle }, x * m, 0);
        return [p.x, base[1] + y * m, p.z];
      };
      // The reader looks along +Z, where local -X is on the right.
      boards.quad(at(0.55, 0.5), at(-0.55, 0.5), at(-0.55, 1.6), at(0.55, 1.6), [
        [column / 4, 0],
        [(column + 1) / 4, 0],
        [(column + 1) / 4, 0.25],
        [column / 4, 0.25],
      ]);
      const back = rectanglePoint3D({ x: base[0], z: base[2], angle }, 0, 0.05 * m);
      paintedBeam([back.x, base[1] + 1.05 * m, back.z], [1.1 * m, 1.1 * m, 0.06 * m], angle, dark);
      for (const x of [-0.4, 0.4]) {
        const p = rectanglePoint3D({ x: base[0], z: base[2], angle }, x * m, 0.05 * m);
        paintedBeam([p.x, base[1] + 0.2 * m, p.z], [0.07 * m, 0.7 * m, 0.06 * m], angle, steel);
      }
    });
  }

  for (const hut of context.marshalPosts) {
    const at = (x: number, y: number, z: number): Vec3 => {
      const p = rectanglePoint3D(hut, x * m, z * m);
      return [p.x, hut.y + y * m, p.z];
    };
    // Open towards the road, with the light panel on the roof edge.
    paintedBeam(at(0.95, 1.1, 0), [0.1 * m, 2.6 * m, 2 * m], hut.angle, pale);
    for (const z of [-0.95, 0.95])
      paintedBeam(at(0.1, 1.1, z), [1.7 * m, 2.6 * m, 0.1 * m], hut.angle, pale);
    paintedBeam(at(0, 2.5, 0), [2.3 * m, 0.16 * m, 2.3 * m], hut.angle, orange);
    paintedBeam(at(-0.9, 0.6, 0), [0.08 * m, 1.2 * m, 1.8 * m], hut.angle, orange);
    paintedBeam(at(-1.05, 3.1, 0), [0.14 * m, 1 * m, 1.3 * m], hut.angle, dark);
  }

  // Start gantry: a truss from barrier to barrier with the five light pods.
  {
    const gantry = sampleAt(9);
    // Behind the barrier, and beyond the pit lane where that runs alongside.
    const foot = (side: TrackSide3D) => {
      let offset = (side.barrier[gantry.index] || roadHalfWidth + 0.5 * m) + 0.95 * m;
      for (let step = 0; step < 120; step++) {
        const p = offsetTrackFrame3D(gantry, side.side * offset);
        if (besidePit(0.9 * m)(p.x, p.z) && !plan.onApron(p.x, p.z, 0.9 * m)) break;
        offset += 0.25 * m;
      }
      return offset;
    };
    const [left, right] = [-foot(sides[0]), foot(sides[1])];
    const angle = Math.atan2(gantry.tangent.x, gantry.tangent.z);
    const y = roadY(gantry);
    const at = (offset: number, up: number, along = 0): Vec3 => {
      const p = rectanglePoint3D(
        { x: gantry.point.x, z: gantry.point.z, angle },
        offset,
        along * m,
      );
      return [p.x, y + up * m, p.z];
    };
    const middle = (left + right) / 2,
      width = right - left;
    for (const offset of [left, right]) {
      const p = at(offset, 0);
      const bottom = Math.min(p[1], terrainY(p[0], p[2])) - 0.5 * m;
      const top = y + 7.7 * m;
      paintedBeam([p[0], (bottom + top) / 2, p[2]], [0.5 * m, top - bottom, 0.8 * m], angle, steel);
    }
    for (const [up, along] of [
      [6.3, -0.4],
      [6.3, 0.4],
      [7.6, -0.4],
      [7.6, 0.4],
    ])
      paintedBeam(at(middle, up, along), [width, 0.14 * m, 0.14 * m], angle, steel);
    const bays = Math.max(4, Math.round(width / (1.6 * m)));
    for (let bay = 0; bay <= bays; bay++)
      paintedBeam(
        at(left + (width * bay) / bays, 6.95),
        [0.08 * m, 1.3 * m, 0.8 * m],
        angle,
        steel,
      );
    const sign = Math.min(8.8 * m, width * 0.7);
    const face = (x: number, up: number) => at(middle + (x * sign) / 2, up, -0.55);
    boards.quad(face(1, 6.4), face(-1, 6.4), face(-1, 7.5), face(1, 7.5), [
      [0, 0.875],
      [1, 0.875],
      [1, 1],
      [0, 1],
    ]);
    for (let pod = -2; pod <= 2; pod++) {
      paintedBeam(at(pod * 0.95 * m, 5.65, -0.4), [0.62 * m, 1.1 * m, 0.25 * m], angle, dark);
      for (const up of [5.35, 5.6, 5.85, 6.05])
        paintedBeam(
          at(pod * 0.95 * m, up, -0.55),
          [0.34 * m, 0.16 * m, 0.06 * m],
          angle,
          new Color(0x3a0a0a),
        );
    }
  }

  const seatColors = [0x24487a, 0xa3252c, 0xc9ccca, 0x2e6b57, 0xc98a1e].map(
    (hex) => new Color(hex),
  );
  context.stands.forEach((stand, index) => {
    const order = stand.group ?? index;
    const { rows, rowRiseM, rowDepthM, lengthM } = stand;
    const half = lengthM / 2;
    const at = (x: number, up: number, z: number): Vec3 => {
      const p = rectanglePoint3D(stand, x * m, z * m);
      return [p.x, stand.y + up * m, p.z];
    };
    const ground = (x: number, z: number) => {
      const p = rectanglePoint3D(stand, x * m, z * m);
      return (Math.min(stand.y, terrainY(p.x, p.z)) - stand.y) / m - 0.6;
    };
    const slab = (
      a: [number, number, number],
      b: [number, number, number],
      c: [number, number, number],
      d: [number, number, number],
      uv: number[][],
    ) => concrete.quad(at(...a), at(...b), at(...c), at(...d), uv);
    const across = [
      [0, 0],
      [lengthM, 0],
      [lengthM, 1],
      [0, 1],
    ];
    const main = seatColors[(order * 3 + 1) % seatColors.length];
    const accent = seatColors[(order * 3 + 3) % seatColors.length];
    for (let row = 0; row < rows; row++) {
      const x = row * rowDepthM,
        up = (row + 1) * rowRiseM,
        low = row ? up - rowRiseM : Math.min(ground(0, -half), ground(0, half));
      slab([x, low, -half], [x, low, half], [x, up, half], [x, up, -half], across);
      const next = x + rowDepthM;
      slab([x, up, -half], [x, up, half], [next, up, half], [next, up, -half], across);
      for (const z of [-half, half]) {
        const quad: [number, number, number][] = [
          [x, ground(x, z), z],
          [next, ground(next, z), z],
          [next, up, z],
          [x, up, z],
        ];
        if (z > 0) quad.reverse();
        const uv = quad.map(([px, py]) => [px, py]);
        slab(quad[1], quad[0], quad[3], quad[2], [uv[1], uv[0], uv[3], uv[2]]);
      }
      // A folded seat strip per row; the two colours make blocks, as real stands do.
      const seat = 0.36,
        blocks = Math.max(2, Math.round(lengthM / 9));
      for (let block = 0; block < blocks; block++) {
        const z0 = -half + 0.5 + ((lengthM - 1) * block) / blocks,
          z1 = -half + 0.5 + ((lengthM - 1) * (block + 1)) / blocks - 0.9;
        const color = (block + Math.floor(row / 6)) % 3 ? main : accent;
        const four = [color.toArray(), color.toArray(), color.toArray(), color.toArray()];
        painted.quad(
          at(x + 0.38, up + seat, z0),
          at(x + 0.38, up + seat, z1),
          at(x + 0.74, up + seat, z1),
          at(x + 0.74, up + seat, z0),
          four,
        );
        painted.quad(
          at(x + 0.74, up + seat, z0),
          at(x + 0.74, up + seat, z1),
          at(x + 0.79, up + 0.78, z1),
          at(x + 0.79, up + 0.78, z0),
          four,
        );
      }
    }
    const depth = rows * rowDepthM,
      height = rows * rowRiseM;
    const back = depth + 0.05;
    const wallTop = height + 1.1;
    slab(
      [depth, height, -half],
      [depth, height, half],
      [depth, wallTop, half],
      [depth, wallTop, -half],
      across,
    );
    slab(
      [back, ground(back, half), half],
      [back, ground(back, -half), -half],
      [back, wallTop, -half],
      [back, wallTop, half],
      [
        [0, 0],
        [lengthM, 0],
        [lengthM, wallTop],
        [0, wallTop],
      ],
    );
    paintedBeam(
      at(back + 0.05, height + 0.3, 0),
      [0.1 * m, 1.6 * m, lengthM * m],
      stand.angle,
      main,
    );
    paintedBeam(at(-0.05, rowRiseM + 0.55, 0), [0.06 * m, 0.9 * m, lengthM * m], stand.angle, pale);
    if (!stand.covered) return;
    const eave = height + 6.2,
      ridge = height + 4.6,
      frontX = Math.max(-0.5, depth * 0.12);
    const roofUv = [
      [-half, 0],
      [half, 0],
      [half, depth],
      [-half, depth],
    ];
    const top: [Vec3, Vec3, Vec3, Vec3] = [
      at(frontX, eave, -half - 1),
      at(frontX, eave, half + 1),
      at(back + 0.8, ridge, half + 1),
      at(back + 0.8, ridge, -half - 1),
    ];
    const under = top.map(([x, y, z]) => [x, y - 0.3 * m, z]) as typeof top;
    roofs.quad(...top, roofUv);
    roofs.quad(under[3], under[2], under[1], under[0], [...roofUv].reverse());
    for (let k = 0; k < 4; k++) {
      const n = (k + 1) % 4;
      roofs.quad(under[k], under[n], top[n], top[k], roofUv);
    }
    const frames = Math.max(2, Math.round(lengthM / 9));
    for (let k = 0; k <= frames; k++) {
      const z = -half + 0.4 + ((lengthM - 0.8) * k) / frames;
      const low = ground(back, z);
      paintedBeam(
        at(back + 0.35, (low + ridge) / 2, z),
        [0.4 * m, (ridge - low) * m, 0.3 * m],
        stand.angle,
        steel,
      );
      const a = at(back + 0.35, ridge - 0.55, z),
        b = at(frontX + 0.4, eave - 0.4, z);
      const side = 0.12 * m;
      const dx = Math.sin(stand.angle) * side,
        dz = Math.cos(stand.angle) * side;
      const shade = steel.toArray();
      for (const s of [-1, 1]) {
        const quad: [Vec3, Vec3, Vec3, Vec3] = [
          [a[0] + dx * s, a[1] - 0.45 * m, a[2] + dz * s],
          [b[0] + dx * s, b[1] - 0.12 * m, b[2] + dz * s],
          [b[0] + dx * s, b[1] + 0.1 * m, b[2] + dz * s],
          [a[0] + dx * s, a[1] + 0.25 * m, a[2] + dz * s],
        ];
        painted.quad(...quad, [shade, shade, shade, shade]);
      }
    }
  });

  // Everything in the pits is placed by distance along the lane and metres across it.
  const laneSide = row?.side ?? 1;
  // A garage is straight between its party walls, so its parts keep their order on a bent lane.
  let chord: [number, number] | null = null;
  const lanePoint = (along: number, across: number, up: number): Vec3 => {
    if (chord && along > chord[0] && along < chord[1]) {
      const [from, to] = chord;
      const a = laneSpot(from, across, up),
        b = laneSpot(to, across, up),
        t = (along - from) / (to - from);
      return [0, 1, 2].map((k) => a[k] + (b[k] - a[k]) * t) as Vec3;
    }
    return laneSpot(along, across, up);
  };
  const laneSpot = (along: number, across: number, up: number): Vec3 => {
    const frame = laneAt(along);
    const p = offsetTrackFrame3D(frame, laneSide * across * m);
    return [p.x, roadY(frame) + up * m, p.z];
  };
  type Span = [number, number];
  /** A block between two distances along the lane, so neighbours always meet. */
  const block = (
    batch: Batch,
    along: Span,
    across: Span,
    up: Span,
    values: number[][] = [],
    rise = 0,
  ) => {
    const lateral = laneSide > 0 ? across : [across[1], across[0]];
    const at = (x: number, y: number, z: number) =>
      lanePoint(along[z], lateral[x], up[y] + (lateral[x] === across[1] ? rise : 0));
    for (const [a, b, c, d] of [
      [at(1, 0, 1), at(1, 0, 0), at(1, 1, 0), at(1, 1, 1)],
      [at(0, 0, 0), at(0, 0, 1), at(0, 1, 1), at(0, 1, 0)],
      [at(0, 1, 1), at(1, 1, 1), at(1, 1, 0), at(0, 1, 0)],
      [at(0, 0, 1), at(1, 0, 1), at(1, 1, 1), at(0, 1, 1)],
      [at(1, 0, 0), at(0, 0, 0), at(0, 1, 0), at(1, 1, 0)],
      [at(0, 0, 0), at(1, 0, 0), at(1, 0, 1), at(0, 0, 1)],
    ])
      batch.quad(a, b, c, d, ...values.map((value) => [value, value, value, value]));
  };
  const solid = (along: Span, across: Span, up: Span, tone: Color) =>
    block(painted, along, across, up, [tone.toArray()]);
  const flat = (along: Span, across: Span, color: number[], raise = 0.004) => {
    const corners = [
      lanePoint(along[0], across[0], raise),
      lanePoint(along[1], across[0], raise),
      lanePoint(along[1], across[1], raise),
      lanePoint(along[0], across[1], raise),
    ] as [Vec3, Vec3, Vec3, Vec3];
    if (corners.some(([x, , z]) => plan.nearMain(x, z, roadHalfWidth).segment >= 0)) return;
    if (laneSide < 0) corners.reverse();
    paint.quad(...corners, [color, color, color, color]);
  };
  const cell = (column: number, line: number, columns: number, lines: number) => [
    [column / columns, 1 - (line + 1) / lines],
    [(column + 1) / columns, 1 - (line + 1) / lines],
    [(column + 1) / columns, 1 - line / lines],
    [column / columns, 1 - line / lines],
  ];
  const white = [1, 1, 1];
  const { fastLaneHalfWidthM, innerLaneEndM, boxOffsetM, boxEndM, garageDoorM } = PIT_LANE_3D;

  /** A tyre standing against a side wall, its axle along the lane; `inner` is the visible face. */
  const tyre = (outer: number, inner: number, across: number, up: number, band: number[]) => {
    const black = [0.012, 0.012, 0.013],
      sides = 10;
    const ring = (z: number, radius: number, k: number) => {
      const angle = (k / sides) * Math.PI * 2;
      return lanePoint(z, across + Math.cos(angle) * radius, up + Math.sin(angle) * radius);
    };
    const four = (color: number[]) => [color, color, color, color];
    for (let k = 0; k < sides; k++) {
      const wall = (a: number, b: number, color: number[]) =>
        painted.quad(
          ring(inner, a, k),
          ring(inner, a, k + 1),
          ring(inner, b, k + 1),
          ring(inner, b, k),
          four(color),
        );
      painted.quad(
        ring(outer, 0.36, k),
        ring(outer, 0.36, k + 1),
        ring(inner, 0.36, k + 1),
        ring(inner, 0.36, k),
        four(black),
      );
      wall(0.36, 0.31, black);
      wall(0.31, 0.26, band);
      wall(0.26, 0.01, [0.03, 0.031, 0.033]);
    }
  };

  yield;
  garageRow.forEach((bay, order) => {
    const color = new Color(bay.color);
    const { from, to, along, backM } = bay;
    const length = to - from,
      middle = (from + to) / 2;
    // Box: outline, team-coloured stop line and wheel marks. They follow the lane, not the garage.
    chord = null;
    const half = Math.min(3.6, length * 0.42),
      team = color.toArray();
    for (const across of [innerLaneEndM + 0.05, boxEndM - 0.17])
      for (let k = 0; k < 8; k++)
        flat(
          [along + half * (k / 4 - 1), along + half * ((k + 1) / 4 - 1)],
          [across, across + 0.12],
          white,
        );
    flat([along - half, along - half + 0.12], [innerLaneEndM + 0.17, boxEndM - 0.17], white);
    flat([along + half - 0.3, along + half], [innerLaneEndM + 0.17, boxEndM - 0.17], team);
    for (const wheel of [-1.8, 1.8])
      for (const edge of [-1, 1])
        flat(
          [along + wheel + 0.42, along + wheel + 0.54],
          [boxOffsetM + edge * 0.78 - 0.26, boxOffsetM + edge * 0.78 + 0.26],
          team,
        );

    chord = [from, to];
    // Team stand on the pit wall: raised floor, desk with screens, canopy.
    const reach = Math.min(2.9, length * 0.3);
    const stand: Span = [along - reach, along + reach];
    solid(stand, [-2.95, -2.1], [0, 0.35], dark);
    solid(stand, [-2.95, -2.75], [0.35, 1.25], color);
    solid([stand[0] + 0.2, stand[1] - 0.2], [-2.9, -2.84], [1.3, 1.75], dark);
    for (const z of [stand[0], along - 0.04, stand[1] - 0.08])
      solid([z, z + 0.08], [-2.93, -2.85], [0.35, 2.55], steel);
    solid([stand[0] - 0.15, stand[1] + 0.15], [-3.05, -2.02], [2.55, 2.68], color);
    for (let seat = 0; seat < 4; seat++) {
      const z = along + (seat - 1.5) * reach * 0.44;
      solid([z - 0.22, z + 0.22], [-2.45, -2.1], [0.35, 0.85], dark);
    }

    if (!backM) return;
    const near = garageDoorM,
      wall = 0.25,
      inside = backM - wall,
      front = near + 2.4;
    const full: Span = [from, to];
    const under = Math.min(
      0,
      ...[from, middle, to].flatMap((z) =>
        [near, backM].map((across) => {
          const p = lanePoint(z, across, 0);
          return (terrainY(p[0], p[2]) - p[1]) / m;
        }),
      ),
    );
    const plaster = new Color(0xc9cccd).lerp(color, 0.05),
      graphite = new Color(0x2b2e32),
      deck = new Color(0x8a7359),
      plant = new Color(0x35562c),
      grey = new Color(0x84898c);
    solid(full, [backM - 0.02, backM + 0.1], [under - 0.5, 0], pale);
    solid(full, [inside, backM], [0, 8.6], pale);
    for (const z of [
      [from, from + wall],
      [to - wall, to],
    ] as Span[]) {
      solid(z, [near, inside], [0, 4], plaster);
      solid(z, [front, inside], [4.45, 8.3], pale);
    }

    // Inside: dark floor, a team band on the back wall, cabinets, screens and tyre racks.
    flat([from + wall, to - wall], [near + 0.1, inside], [0.13, 0.135, 0.14]);
    flat([from + wall, to - wall], [near + 0.1, near + 0.22], team, 0.008);
    solid([from + wall, to - wall], [inside - 0.05, inside], [2.45, 3.3], color);
    // A shortened garage has no room for cabinets behind the parked cars.
    const cabinet = backM >= 19 ? 0.6 : 0;
    const units = Math.max(4, Math.round((length - 3) / 1.5));
    for (let k = 0; k < units; k++) {
      const z = from + 1.5 + ((length - 3) * k) / units,
        next = z + (length - 3) / units - 0.06;
      if (cabinet) {
        solid([z, next], [inside - cabinet, inside], [0.08, 0.95], k % 3 ? graphite : color);
        solid(
          [z + 0.08, next - 0.08],
          [inside - cabinet - 0.02, inside - cabinet],
          [0.62, 0.66],
          steel,
        );
      }
      if (k % 2) continue;
      solid([z, next], [inside - 0.1, inside], [1.35, 2.15], dark);
      solid(
        [z + 0.06, next - 0.06],
        [inside - 0.115, inside - 0.1],
        [1.41, 2.09],
        k % 4 ? new Color(0x3f7fa6) : new Color(0x9fb4bd),
      );
    }
    for (const [edge, face] of [
      [from + wall, 1],
      [to - wall, -1],
    ]) {
      // Half a car, the rack itself and half a metre to walk past.
      if (Math.abs(edge - along) < pitGarageSlotM(length) + 2.1) continue;
      const span = (a: number, b: number): Span =>
        face > 0 ? [edge + a, edge + b] : [edge - b, edge - a];
      for (const up of [0.12, 1])
        solid(span(0.05, 0.6), [near + 1.6, near + 5], [up, up + 0.05], steel);
      for (const across of [near + 1.6, near + 4.95])
        solid(span(0.05, 0.6), [across, across + 0.05], [0, 1.95], steel);
      for (let k = 0; k < 8; k++)
        tyre(
          edge + face * 0.12,
          edge + face * 0.5,
          near + 2.05 + (k % 4) * 0.84,
          k < 4 ? 0.53 : 1.41,
          TYRE_BANDS[(order + (k >> 1)) % 3],
        );
    }
    for (const slot of [-1, 1]) {
      const z = along + slot * pitGarageSlotM(length);
      solid([z - 0.7, z + 0.7], [near + 1.2, inside - 1.2], [3.2, 3.28], graphite);
      for (const edge of [-0.5, 0.5])
        block(glow, [z + edge - 0.07, z + edge + 0.07], [near + 1.4, inside - 1.4], [3.15, 3.2]);
    }

    // Doors: a pillar between the two parked cars and rolled-up shutters above.
    solid([along - 0.25, along + 0.25], [near, near + 0.4], [0, 4], pale);
    for (const [a, b] of [
      [from + wall, along - 0.25],
      [along + 0.25, to - wall],
    ])
      solid([a, b], [near + 0.1, near + 0.45], [3.45, 4], steel);
    solid(full, [near - 0.6, backM], [4, 4.45], pale);
    // Front panel, leaning back so its lettering also reads from a chasing camera.
    const lean = (up: number, out = 0) => near - 1.05 + ((up - 3.6) / 1.45) * 0.45 - out;
    const sloped = (batch: Batch, z: Span, up: Span, out: number, values: number[][]) => {
      const [l, r] = laneSide > 0 ? z : [z[1], z[0]];
      batch.quad(
        lanePoint(l, lean(up[0], out), up[0]),
        lanePoint(r, lean(up[0], out), up[0]),
        lanePoint(r, lean(up[1], out), up[1]),
        lanePoint(l, lean(up[1], out), up[1]),
        values,
      );
    };
    const tone = (value: Color) => [0, 0, 0, 0].map(() => value.toArray());
    const panels = Math.max(4, Math.round(length / 2.4));
    sloped(painted, full, [3.6, 5.05], 0, tone(graphite));
    for (let k = 0; k < panels; k++)
      sloped(
        painted,
        [from + (length * k) / panels + 0.03, from + (length * (k + 1)) / panels - 0.03],
        [3.78, 5],
        0.02,
        tone(color.clone().multiplyScalar(k % 2 ? 0.9 : 1)),
      );
    sloped(painted, full, [3.6, 3.73], 0.03, tone(pale));
    solid(full, [near - 1.05, near], [3.56, 3.6], graphite);
    solid(full, [near - 0.62, near - 0.5], [4, 5.05], graphite);
    for (const door of [-1, 1]) {
      const width = Math.min(4.6, length * 0.36),
        center = middle + (door * length) / 4;
      sloped(
        pitSigns,
        [center - width / 2, center + width / 2],
        [4.39 - width / 8, 4.39 + width / 8],
        0.05,
        cell(order % 2, order >> 1, 2, 8),
      );
    }

    // Terrace in front of a glazed hospitality floor.
    solid([from + 0.1, to - 0.1], [near - 0.4, front], [4.45, 4.48], deck);
    for (const up of [4.95, 5.45]) solid(full, [near - 0.5, near - 0.45], [up, up + 0.05], steel);
    block(glass, [from + 0.12, to - 0.12], [front, front + 0.08], [4.45, 8.3]);
    const mullions = Math.max(2, Math.round(length / 2.4));
    for (let k = 0; k <= mullions; k++) {
      const z = from + 0.05 + ((length - 0.1) * k) / mullions;
      solid([z - 0.05, z + 0.05], [front - 0.06, front], [4.45, 8.3], dark);
      solid([z - 0.03, z + 0.03], [near - 0.5, near - 0.45], [4.45, 5.5], steel);
    }
    for (const t of [0.14, 0.5, 0.86]) {
      const z = from + length * t;
      solid([z - 0.7, z + 0.7], [near - 0.3, near + 0.1], [4.48, 4.95], graphite);
      solid([z - 0.62, z + 0.62], [near - 0.24, near + 0.04], [4.95, 5.25], plant);
    }
    for (const t of [0.32, 0.68]) {
      const z = from + length * t;
      solid([z - 0.03, z + 0.03], [near + 1.07, near + 1.13], [4.48, 6.9], steel);
      solid([z - 0.45, z + 0.45], [near + 0.65, near + 1.55], [5.2, 5.25], pale);
      solid([z - 1.1, z + 1.1], [near, near + 2.2], [6.85, 6.93], t < 0.5 ? color : pale);
    }

    // Roof: membrane with seams, parapet, skylights, plant and vents.
    const eave = front - 0.7,
      rear = backM + 0.3,
      top = 8.65;
    block(roofs, full, [eave, rear], [8.3, top], [[0, 0]]);
    solid(full, [eave, eave + 0.25], [top, top + 0.4], pale);
    solid(full, [eave - 0.06, eave], [8.25, top + 0.44], color);
    solid(full, [rear - 0.25, rear], [top, top + 0.4], pale);
    solid([from, from + 0.12], [eave, rear], [top, top + 0.22], grey);
    if (order === garageRow.length - 1)
      solid([to - 0.25, to], [eave, rear], [top, top + 0.4], pale);
    const seams = Math.max(3, Math.round(length / 1.8));
    for (let k = 1; k < seams; k++) {
      const z = from + (length * k) / seams;
      solid([z - 0.03, z + 0.03], [eave + 0.25, rear - 0.25], [top, top + 0.05], grey);
    }
    solid([from + 0.12, to], [rear - 1.35, rear - 0.65], [top + 0.05, top + 0.09], steel);
    for (const t of [0.2, 0.62]) {
      const z = from + length * t;
      solid([z - 1.3, z + 1.3], [eave + 1.2, eave + 2.5], [top, top + 0.26], pale);
      block(glass, [z - 1.2, z + 1.2], [eave + 1.3, eave + 2.4], [top + 0.26, top + 0.3]);
    }
    const plantAt = from + length * (order % 2 ? 0.42 : 0.84);
    for (const shift of [-0.95, 0.95]) {
      const z = plantAt + shift;
      solid([z - 0.8, z + 0.8], [eave + 1.4, eave + 2.7], [top + 0.12, top + 1.15], steel);
      solid([z - 0.5, z + 0.5], [eave + 1.55, eave + 2.55], [top + 1.15, top + 1.2], dark);
    }
    solid([plantAt - 0.2, plantAt + 0.2], [eave + 2.7, rear - 1.4], [top + 0.2, top + 0.55], grey);
    for (const t of [0.08, 0.32, 0.74]) {
      const z = from + length * t;
      solid([z - 0.16, z + 0.16], [eave + 3.1, eave + 3.42], [top, top + 0.6], graphite);
    }
  });

  chord = null;

  yield;
  if (row) {
    const speedCell = pitPlan?.speedLimitKmh === 60 ? 1 : 0;
    const postSign = (along: number, across: number, column: number) => {
      const at = (x: number, up: number) => lanePoint(along, across + laneSide * x, up);
      // Read along the direction of travel, where the lane's positive offset is on the left.
      pitSigns.quad(at(0.45, 1.5), at(-0.45, 1.5), at(-0.45, 2.4), at(0.45, 2.4), [
        ...cell(column, 3, 4, 4),
      ]);
      solid([along + 0.03, along + 0.09], [across - 0.46, across + 0.46], [1.49, 2.41], dark);
      solid([along + 0.03, along + 0.1], [across - 0.04, across + 0.04], [0, 1.5], steel);
    };
    for (const [k, along] of limits.entries()) {
      flat([along - 0.15, along + 0.15], [-fastLaneHalfWidthM - 0.9, 2.8], white, 0.006);
      postSign(along, 3.75, k ? 2 : speedCell);
    }
    // Pit exit light, just past the end of the speed limit.
    const exit = Math.min(limits[1] + 12, lane[lane.length - 1].distance - 2);
    solid([exit, exit + 0.12], [3.69, 3.81], [0, 2.3], steel);
    solid([exit - 0.05, exit + 0.2], [3.5, 4], [2.3, 3.4], dark);
    solid([exit - 0.08, exit - 0.05], [3.6, 3.9], [2.95, 3.25], new Color(0x3a0a0a));
    block(signal, [exit - 0.08, exit - 0.05], [3.6, 3.9], [2.45, 2.75]);
  }
  // Broken edge line where the pit entry and exit cross the side of the road.
  for (let s = 0; s < plan.lap; s += 3) {
    const sample = sampleAt(s);
    if (onBridge(sample.index)) continue;
    for (const side of [-1, 1]) {
      const offset = side * (roadHalfWidth - lineWidth / 2);
      const p = offsetTrackFrame3D(sample, offset);
      if (besidePit(0.25 * m)(p.x, p.z)) continue;
      mark(sample, offset, 0, lineWidth, 1.4 * m);
    }
  }

  // Floodlights: a tapered mast, a cross-arm frame and a bank of lamps turned to the road.
  const mastHeight = mastHeightM * m;
  const poles = makeInstances(new CylinderGeometry(0.13, 0.27, 1, 8), postMetal, poleFrames.length);
  const headFrame = new Batch(["color", 3]),
    headLamps = new Batch();
  for (const up of [-0.55, 0.55]) {
    beam(headFrame, [0, up, -0.12], [4.6, 0.12, 0.12], 0, () => [steel.toArray()]);
    for (const x of [-1.8, -0.6, 0.6, 1.8]) {
      beam(headFrame, [x, up, 0.1], [0.92, 0.72, 0.3], 0, () => [dark.toArray()]);
      beam(headLamps, [x, up, 0.27], [0.8, 0.6, 0.05], 0);
    }
  }
  const frameMesh = headFrame.mesh(paintedMaterial),
    lampMesh = headLamps.mesh(glowMaterial);
  const lampMaterial = glowMaterial.clone();
  const heads = makeInstances(frameMesh.geometry, paintedMaterial, poleFrames.length);
  const lamps = makeInstances(lampMesh.geometry, lampMaterial, poleFrames.length);
  let mast = 0;
  yield;
  for (const { point, fixture } of poleFrames) {
    const x = fixture?.x ?? point.x,
      z = fixture?.z ?? point.z;
    const { baseY, headY } = replayFloodlightHeights3D(
      point.y,
      terrainY(x, z),
      !!fixture,
      mastHeight,
    );
    const facing = Math.atan2(point.x - x, point.z - z);
    if (fixture) {
      put(poles, mast, x, baseY + mastHeight / 2 - 0.2 * m, z, m, mastHeight + 0.6 * m, m);
      for (const mesh of [heads, lamps])
        put(
          mesh,
          mast,
          x + Math.sin(facing) * 0.35 * m,
          headY,
          z + Math.cos(facing) * 0.35 * m,
          m,
          m,
          m,
          facing,
          undefined,
          0.62,
        );
      mast++;
    }
    const light = new PointLight(0xffecd0, 0, 0.055, 2);
    light.position.set(
      x + Math.sin(facing) * 1.2 * m,
      headY - 0.3 * m,
      z + Math.cos(facing) * 1.2 * m,
    );
    // Equal light on the road from every mast, however far back it had to stand.
    const reach = Math.hypot(point.x - x, headY - point.y, point.z - z);
    light.userData.nightIntensity = 12.6 * reach * reach;
    light.distance = Math.max(0.055, reach * 2.6);
    trackLights.push(light);
  }
  const masts = [poles, heads, lamps];
  for (const mesh of masts) {
    mesh.count = mast;
    mesh.visible = mast > 0;
    mesh.castShadow = false;
  }
  scene.add(...trackLights);
  yield;
  addPosts();

  const kerbMaterial = materials.clone("kerb");
  tintKerb(kerbMaterial, venue);
  const add = (
    batch: Batch,
    material: Material,
    options?: { cast?: boolean; receive?: boolean },
    order = 0,
  ) => {
    if (!batch.index.length) return;
    const mesh = batch.mesh(material, options);
    mesh.renderOrder = order;
    scene.add(mesh);
  };
  const cast = { cast: true };
  yield;
  add(grass, materials.ground);
  add(gravel, materials.gravel);
  add(hard, materials.pitAsphalt);
  add(runoff, materials.clone("runoff", { color: 0xffffff }));
  add(asphalt, materials.asphalt);
  yield;
  add(kerbs, kerbMaterial);
  add(
    paint,
    materials.clone("paint", {
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -2,
    }),
    undefined,
    2,
  );
  add(concrete, materials.clone("concrete", { side: DoubleSide }), cast);
  yield;
  add(slabs, materials.clone("concrete"));
  add(armco, materials.armco, cast);
  add(tyres, materials.tyreWall, cast);
  add(roofs, materials.roof, cast);
  yield;
  add(painted, paintedMaterial, cast);
  add(glass, glassMaterial);
  add(glow, glowMaterial);
  add(boards, boardMaterial);
  add(pitSigns, pitSignMaterial);
  add(signal, signalMaterial);
  add(fence, materials.fence, { receive: false }, 5);

  return {
    plan,
    pitBoxCount: garageRow.length,
    update({ night }: ReplayAtmosphereState3D) {
      const lit = Math.max(0, night);
      lampMaterial.emissiveIntensity = lit * 9;
      glowMaterial.emissiveIntensity = 0.35 + lit * 2.4;
      glassMaterial.emissiveIntensity = lit * 0.3;
      // Day-only circuits bring masts in for a night replay; night venues keep them all day.
      for (const mesh of masts) mesh.visible = mast > 0 && (!!venue.night || lit > 0.02);
    },
    dispose() {
      boardTexture.dispose();
      pitSignTexture.dispose();
      frameMesh.geometry.dispose();
      lampMesh.geometry.dispose();
      for (const light of trackLights) light.dispose();
    },
  };
}

type Clipped = { p: Vec3; values: number[][] };
const mixVertex = (a: Clipped, b: Clipped, t: number): Clipped => ({
  p: a.p.map((value, i) => value + (b.p[i] - value) * t) as Vec3,
  values: a.values.map((list, i) => list.map((value, k) => value + (b.values[i][k] - value) * t)),
});

/** Keep the part of a small convex cell that `inside` accepts. */
const clipPolygon = (cell: Clipped[], inside: (item: Clipped) => boolean) => {
  const flags = cell.map(inside);
  if (flags.every(Boolean)) return cell;
  const result: Clipped[] = [];
  cell.forEach((item, i) => {
    const next = cell[(i + 1) % cell.length];
    if (flags[i]) result.push(item);
    if (flags[i] === flags[(i + 1) % cell.length]) return;
    let kept = flags[i] ? item : next,
      lost = flags[i] ? next : item;
    for (let step = 0; step < 9; step++) {
      const middle = mixVertex(kept, lost, 0.5);
      if (inside(middle)) kept = middle;
      else lost = middle;
    }
    result.push(kept);
  });
  return result;
};
