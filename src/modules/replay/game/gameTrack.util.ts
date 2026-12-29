import { kerbRise3D } from "../utils/replayCarMotion3d.util";
import type { ReplayTrackPlan3D } from "../utils/replayTrackPlan3d.util";
import { gravelOuter, roadHalfWidth, roadHeight } from "../utils/replayWorldContext3d.util";
import type { CarBody, GameTrack, TrackPlace } from "./game.types";

/** From a barrier's line to the boards on it, and to the front of the tyres before some of them. */
const BOARDS_M = 0.05;
const TYRES_M = 1.05;
/** A shorter row of tyres is not drawn. */
const TYRE_ROW_M = 4;
/** Walls this far above or below the road belong to the other deck of a crossing. */
const DECK_M = 2.5;
/** A wall reaches this far into a car only past its end, for a step is shorter. */
const PAST_END_M = 0.5;
/** Walls are looked up by square; each knows those that a car with its middle in it can touch. */
const SQUARE_M = 8;
const CAR_REACH_M = 3.2;
/** The drawn run-off falls away at this rate beyond `gravelOuter`, down to this above the ground. */
const FALL = 0.3;
const GROUND_LIFT_M = 0.14;

const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const newPlace = (): TrackPlace => ({ segment: 0, fraction: 0, alongM: 0, offsetM: 0, yaw: 0 });

/** A straight piece of wall between two points, with its unit normal towards the road. */
export type WallPiece = {
  a: { x: number; y: number; z: number };
  b: { x: number; y: number; z: number };
  nx: number;
  nz: number;
  /** Height of the road beside it. */
  roadY: number;
};

/** Where a car touches a wall, and the way and distance out of it. */
export type WallTouch = { x: number; z: number; nx: number; nz: number; depth: number };

export type WalledTrack = GameTrack & {
  /** The deepest touch of a box around a car with the walls of its own deck. */
  wallTouch(car: CarBody, halfLength: number, halfWidth: number, on: TrackPlace): WallTouch | null;
  /** Walls that close the gaps between the barriers, as at the pit lane. The replay has none. */
  closures: readonly WallPiece[];
};

/** Queries on the circuit as it is drawn, in metres. */
export const createGameTrack = (
  plan: ReplayTrackPlan3D,
  metersToWorld: number,
  terrainY: (x: number, z: number) => number,
): WalledTrack => {
  const { samples, sides, venue, onBridge } = plan;
  const count = samples.length - 1;
  const read = (value: (index: number) => number) =>
    Float64Array.from({ length: count + 1 }, (_, index) => value(index));
  const px = read((i) => samples[i].point.x / metersToWorld);
  const pz = read((i) => samples[i].point.z / metersToWorld);
  const py = read((i) => ((samples[i].point.y ?? 0) + roadHeight) / metersToWorld);
  const run = (i: number) => Math.hypot(samples[i].tangent.x, samples[i].tangent.z) || 1;
  const tx = read((i) => samples[i].tangent.x / run(i));
  const tz = read((i) => samples[i].tangent.z / run(i));
  const distances = samples.map((sample) => sample.distance);
  const lengthM = distances[count];
  const halfWidthM = roadHalfWidth / metersToWorld;
  const flatM = gravelOuter / metersToWorld;

  const metres = (values: number[]) => values.map((value) => value / metersToWorld);
  const bands = sides.map((side) => ({
    kerb: metres(side.kerb),
    tarmac: metres(side.tarmac),
    gravel: metres(side.gravel),
  }));
  /** Index 0 of the plan's sides has negative offsets. */
  const sideOf = (offsetM: number) => (offsetM < 0 ? 0 : 1);
  const across = (values: ArrayLike<number>, { segment, fraction }: TrackPlace) =>
    mix(values[segment], values[segment + 1], fraction);

  const project: GameTrack["project"] = (x, z, previous, out = newPlace()) => {
    let i = previous
      ? previous.segment
      : Math.max(0, plan.nearMain(x * metersToWorld, z * metersToWorld, lengthM).segment);
    let before = 0;
    let after = 0;
    let direction = 0;
    // The road's cross sections are straight, so a point lies between two of them.
    for (let step = 0; step < count; step++) {
      before = (x - px[i]) * tx[i] + (z - pz[i]) * tz[i];
      after = (x - px[i + 1]) * tx[i + 1] + (z - pz[i + 1]) * tz[i + 1];
      const next = before < 0 ? -1 : after > 0 ? 1 : 0;
      // Inside a tight bend the cross sections meet; stop there instead of going back and forth.
      if (!next || next === -direction) break;
      direction = next;
      i = (i + next + count) % count;
    }
    const t = Math.max(0, Math.min(1, before / (before - after || 1)));
    const ax = mix(tx[i], tx[i + 1], t);
    const az = mix(tz[i], tz[i + 1], t);
    out.segment = i;
    out.fraction = t;
    out.alongM = mix(distances[i], distances[i + 1], t);
    out.yaw = Math.atan2(ax, az);
    out.offsetM =
      ((x - mix(px[i], px[i + 1], t)) * az - (z - mix(pz[i], pz[i + 1], t)) * ax) /
      Math.hypot(ax, az);
    return out;
  };

  const pointOf = ({ segment: i, fraction: t, yaw }: TrackPlace, offsetM: number) => ({
    x: mix(px[i], px[i + 1], t) + Math.cos(yaw) * offsetM,
    z: mix(pz[i], pz[i + 1], t) - Math.sin(yaw) * offsetM,
  });

  const heightAt: GameTrack["heightAt"] = (place) => {
    const y = across(py, place);
    const reach = Math.abs(place.offsetM);
    const over = reach - halfWidthM;
    const width = across(bands[sideOf(place.offsetM)].kerb, place) - halfWidthM;
    if (over > 0 && over < width) return y + kerbRise3D(over, width);
    if (reach <= flatM || (onBridge(place.segment) && onBridge(place.segment + 1))) return y;
    const { x, z } = pointOf(place, place.offsetM);
    const ground = terrainY(x * metersToWorld, z * metersToWorld) / metersToWorld;
    return Math.max(Math.min(y, ground + GROUND_LIFT_M), y - (reach - flatM) * FALL);
  };

  const pieces: WallPiece[] = [];
  const closures: WallPiece[] = [];
  const dividers = sides.map((side) => side.divider);
  const shared = (band: number, i: number) => {
    const hit = dividers[band][i];
    if (!hit || !dividers[hit.band][hit.j] || hit.j >= i) return;
    return hit;
  };
  /** Metres from the centre line to the walls of a side beside each sample. */
  const reaches = sides.map(({ side, barrier, outer, impact }, band) => {
    const line = barrier.map((value) => value / metersToWorld);
    const tyres = new Uint8Array(count + 1);
    for (let from = 0; from <= count; from++) {
      let to = from;
      while (to <= count && line[to] && impact[to] > 0.3) to++;
      if (to > from && distances[to - 1] - distances[from] > TYRE_ROW_M) tyres.fill(1, from, to);
      from = to;
    }
    const reach = new Float64Array(count + 1).fill(Number.POSITIVE_INFINITY);
    const add = (a: WallPiece["a"], b: WallPiece["b"], segment: number, open: boolean) => {
      const length = Math.hypot(b.x - a.x, b.z - a.z);
      if (length < 1e-6) return;
      const nx = (-side * (b.z - a.z)) / length;
      const nz = (side * (b.x - a.x)) / length;
      const piece = { a, b, nx, nz, roadY: py[segment] };
      pieces.push(piece);
      if (open) closures.push(piece);
    };
    let first: WallPiece["a"] | undefined;
    let last: WallPiece["a"] | undefined;
    for (let i = 0; i < count; i++) {
      const face = tyres[i] && tyres[i + 1] ? TYRES_M : BOARDS_M;
      const end = (fraction: 0 | 1) => {
        const j = i + fraction;
        const away = line[j]
          ? line[j] - face
          : (dividers[band][j]?.away ?? outer[j] / metersToWorld);
        reach[j] = Math.min(reach[j], away);
        const join = shared(band, j);
        if (join) {
          const k = join.j;
          const width = dividers[join.band][k]?.away ?? 0;
          const offset = sides[join.band].side * width;
          return { x: px[k] + tz[k] * offset, z: pz[k] - tx[k] * offset, y: py[k] };
        }
        const yaw = Math.atan2(tx[j], tz[j]);
        const place = { segment: i, fraction, alongM: distances[j], offsetM: side * away, yaw };
        return { ...pointOf(place, side * away), y: heightAt(place) };
      };
      const a = end(0);
      const b = end(1);
      // The end of a row of tyres.
      if (last) add(last, a, i, false);
      first ??= a;
      const start = shared(band, i),
        finish = shared(band, i + 1);
      if (!start || !finish || start.band !== finish.band) add(a, b, i, !line[i] || !line[i + 1]);
      last = b;
    }
    if (first && last) add(last, first, 0, false);
    return reach;
  });
  const squareOf = (x: number, z: number) =>
    Math.floor(x / SQUARE_M) * 100_000 + Math.floor(z / SQUARE_M);
  const squares = new Map<number, WallPiece[]>();
  for (const piece of pieces) {
    const { a, b } = piece;
    const low = (p: number, q: number) => Math.floor((Math.min(p, q) - CAR_REACH_M) / SQUARE_M);
    const high = (p: number, q: number) => Math.floor((Math.max(p, q) + CAR_REACH_M) / SQUARE_M);
    for (let i = low(a.x, b.x); i <= high(a.x, b.x); i++)
      for (let j = low(a.z, b.z); j <= high(a.z, b.z); j++) {
        const key = i * 100_000 + j;
        const list = squares.get(key);
        if (list) list.push(piece);
        else squares.set(key, [piece]);
      }
  }
  // Inside a tight bend another piece of the wall can stand before the one beside the sample.
  const walls = reaches.map((reach, index) =>
    reach.map((most, i) => {
      const x = sides[index].side * tz[i];
      const z = -sides[index].side * tx[i];
      let nearest = most;
      for (let away = 0; away < most + CAR_REACH_M; away += CAR_REACH_M)
        for (const { a, b, roadY } of squares.get(squareOf(px[i] + x * away, pz[i] + z * away)) ??
          []) {
          if (Math.abs(roadY - py[i]) > DECK_M) continue;
          const along = b.x - a.x;
          const up = b.z - a.z;
          const cross = x * up - z * along;
          if (Math.abs(cross) < 1e-9) continue;
          const t = ((a.x - px[i]) * up - (a.z - pz[i]) * along) / cross;
          const on = ((a.x - px[i]) * z - (a.z - pz[i]) * x) / cross;
          if (t > 0 && on >= 0 && on <= 1) nearest = Math.min(nearest, t);
        }
      return nearest;
    }),
  );

  const wallTouch: WalledTrack["wallTouch"] = (car, halfLength, halfWidth, on) => {
    const sin = Math.sin(car.yaw);
    const cos = Math.cos(car.yaw);
    const roadY = across(py, on);
    let touch: WallTouch | null = null;
    for (const piece of squares.get(squareOf(car.x, car.z)) ?? []) {
      if (Math.abs(piece.roadY - roadY) > DECK_M) continue;
      // Both ends as the car sees them, ahead and to the left.
      const ax = piece.a.x - car.x;
      const az = piece.a.z - car.z;
      const bx = piece.b.x - car.x;
      const bz = piece.b.z - car.z;
      const ahead = ax * sin + az * cos;
      const left = ax * cos - az * sin;
      const aheadBy = bx * sin + bz * cos - ahead;
      const leftBy = bx * cos - bz * sin - left;
      // The part of the wall that lies within the car.
      let from = 0;
      let to = 1;
      for (const [start, change, half] of [
        [ahead, aheadBy, halfLength],
        [left, leftBy, halfWidth],
      ]) {
        if (Math.abs(change) < 1e-9) {
          if (Math.abs(start) >= half) to = -1;
          continue;
        }
        const one = (-half - start) / change;
        const two = (half - start) / change;
        from = Math.max(from, Math.min(one, two));
        to = Math.min(to, Math.max(one, two));
      }
      if (from >= to) continue;
      const side = ax * piece.nx + az * piece.nz > 0 ? -1 : 1;
      let nx = piece.nx * side;
      let nz = piece.nz * side;
      let depth =
        halfLength * Math.abs(sin * nx + cos * nz) +
        halfWidth * Math.abs(cos * nx - sin * nz) -
        Math.abs(ax * nx + az * nz);
      const shorter = (way: number, x: number, z: number) => {
        if (way < depth) [depth, nx, nz] = [way, x, z];
      };
      const past = depth > PAST_END_M;
      // The end of a wall can be nearer to a side of the car than the wall is deep.
      shorter(halfWidth - Math.min(left, left + leftBy), -cos, sin);
      shorter(halfWidth + Math.max(left, left + leftBy), cos, -sin);
      if (past) {
        shorter(halfLength - Math.min(ahead, ahead + aheadBy), -sin, -cos);
        shorter(halfLength + Math.max(ahead, ahead + aheadBy), sin, cos);
      }
      if (touch && depth <= touch.depth) continue;
      const middle = (from + to) / 2;
      touch = {
        x: piece.a.x + (piece.b.x - piece.a.x) * middle,
        z: piece.a.z + (piece.b.z - piece.a.z) * middle,
        nx,
        nz,
        depth,
      };
    }
    return touch;
  };

  return {
    wallTouch,
    closures,
    lengthM,
    halfWidthM,
    racingLine: plan.racingLine,
    project,
    pointAt: (alongM, offsetM) => {
      const at = ((alongM % lengthM) + lengthM) % lengthM;
      let low = 0;
      let high = count;
      while (high - low > 1) {
        const middle = (low + high) >>> 1;
        if (distances[middle] <= at) low = middle;
        else high = middle;
      }
      const fraction = (at - distances[low]) / (distances[low + 1] - distances[low] || 1);
      const yaw = Math.atan2(
        mix(tx[low], tx[low + 1], fraction),
        mix(tz[low], tz[low + 1], fraction),
      );
      const place: TrackPlace = { segment: low, fraction, alongM: at, offsetM, yaw };
      return { ...pointOf(place, offsetM), place };
    },
    surfaceAt: (place) => {
      const reach = Math.abs(place.offsetM);
      if (reach <= halfWidthM) return "road";
      const { kerb, tarmac, gravel } = bands[sideOf(place.offsetM)];
      if (reach <= across(kerb, place)) return "kerb";
      if (reach <= across(tarmac, place)) return "tarmac";
      if (reach <= across(gravel, place)) return "gravel";
      return venue.verge === "paved" ? "tarmac" : venue.verge === "sand" ? "gravel" : "grass";
    },
    wallsAt: (place) => ({ right: -across(walls[0], place), left: across(walls[1], place) }),
    wallYawAt: ({ segment: i, yaw }, side) => {
      const wall = walls[sideOf(side)];
      const x = px[i + 1] - px[i] + side * (tz[i + 1] * wall[i + 1] - tz[i] * wall[i]);
      const z = pz[i + 1] - pz[i] - side * (tx[i + 1] * wall[i + 1] - tx[i] * wall[i]);
      // Inside a tight bend a short piece can fold back.
      return x * tx[i] + z * tz[i] > 0 ? Math.atan2(x, z) : yaw;
    },
    heightAt,
    slopeAt: ({ segment: i }) => (py[i + 1] - py[i]) / (distances[i + 1] - distances[i] || 1),
  };
};
