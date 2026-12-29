import {
  type CarBody,
  type GameCar,
  type GameInput,
  type GameOptions,
  type GameRivals,
  type GameStart,
  type GameStats,
  NO_INPUT,
  type TrackPlace,
  type TrackSurface,
} from "./game.types";
import type { WalledTrack } from "./gameTrack.util";
import { createVehicle, readGround, stepVehicle, type VehicleGround } from "./vehicle.util";

const STEP = 1 / 240;
/** The longest pause that is caught up with, as after a slow frame. */
const LONGEST_FRAME = 0.1;
const COUNTDOWN_SECONDS = 3;
const HALF_LENGTH = 2.8;
const HALF_WIDTH = 1;
/**
 * Mass over yaw inertia of a car; all cars weigh the same. A third of the real value, because
 * bodywork that gives way and wheels on the ground take most of the turn out of a hit.
 */
const SPIN = 878 / 1150 / 3;
/** The fastest that a hit can turn a car, in radians per second. */
const HIT_SPIN = 4;
const WALL = { bounce: 0.12, friction: 0.18 };
const CONTACT = { bounce: 0.15, friction: 0.25 };
/** Cars that overlap without moving together part at this speed, in m/s, not at once. */
const PART_SPEED = 6;
/** Room around a car that is put on the road. */
const FREE_M = 0.5;
/** This close to the start line a recorded lap may already or still count the other one. */
const SEAM_M = 400;
/** Cars this far apart in height are on different decks. */
const DECK_M = 2.5;
const CORNERS = [
  [HALF_LENGTH, HALF_WIDTH],
  [HALF_LENGTH, -HALF_WIDTH],
  [-HALF_LENGTH, HALF_WIDTH],
  [-HALF_LENGTH, -HALF_WIDTH],
] as const;
/** Each tyre from the middle of the car, ahead and to the left. */
const WHEELS = [
  [1.94, 0.82],
  [1.94, -0.82],
  [-1.66, 0.76],
  [-1.66, -0.76],
] as const;

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const shortAngle = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle));

/** Adds to a yaw rate, but not beyond what a hit may cause. */
const turned = (rate: number, change: number) =>
  change > 0
    ? Math.max(rate, Math.min(HIT_SPIN, rate + change))
    : Math.min(rate, Math.max(-HIT_SPIN, rate + change));

/** How far two cars overlap as solid boxes, negative when apart, and the way from `b` to `a`. */
const overlapOf = (a: CarBody, b: CarBody) => {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const least = { depth: Number.POSITIVE_INFINITY, nx: 0, nz: 0 };
  for (const { yaw } of [a, b])
    for (const turn of [0, Math.PI / 2]) {
      const ax = Math.sin(yaw + turn);
      const az = Math.cos(yaw + turn);
      const reach = (body: CarBody) =>
        HALF_LENGTH * Math.abs(Math.cos(yaw + turn - body.yaw)) +
        HALF_WIDTH * Math.abs(Math.sin(yaw + turn - body.yaw));
      const apart = dx * ax + dz * az;
      const depth = reach(a) + reach(b) - Math.abs(apart);
      if (depth >= least.depth) continue;
      const away = apart > 0 ? -1 : 1;
      Object.assign(least, { depth, nx: away * ax, nz: away * az });
    }
  return least;
};

/** A car as it is drawn, between two steps, and its place on the road. */
export type GameView = { car: GameCar; place: TrackPlace };

type Racer = {
  driver: number;
  car: GameCar & { limitStartSpeed?: (alongM: number) => void };
  before: { x: number; z: number; yaw: number; steer: number; rolledM: number };
  view: GameView;
  place: TrackPlace;
  /** Distance raced since the start line of the first lap. */
  progressM: number;
  classificationM: number;
};

/**
 * Pushes on a body at a point `ox`, `oz` from its middle along the unit normal `nx`, `nz`.
 * With `other` the push is mutual, at `px`, `pz` from that one's middle.
 */
const collide = (
  body: CarBody,
  [ox, oz]: readonly [number, number],
  nx: number,
  nz: number,
  { bounce, friction }: typeof WALL,
  other?: CarBody,
  [px, pz]: readonly [number, number] = [0, 0],
) => {
  // A yaw rate moves a point at (ox, oz) by (oz, -ox).
  let vx = body.vx + body.yawRate * oz;
  let vz = body.vz - body.yawRate * ox;
  if (other) {
    vx -= other.vx + other.yawRate * pz;
    vz -= other.vz - other.yawRate * px;
  }
  const closing = vx * nx + vz * nz;
  if (closing >= 0) return 0;
  const push = (dx: number, dz: number, change: (share: number) => number) => {
    const arm = oz * dx - ox * dz;
    const otherArm = pz * dx - px * dz;
    const share = 1 / (1 + arm * arm * SPIN + (other ? 1 + otherArm * otherArm * SPIN : 0));
    const amount = change(share);
    body.vx += dx * amount;
    body.vz += dz * amount;
    body.yawRate = turned(body.yawRate, arm * amount * SPIN);
    if (other) {
      other.vx -= dx * amount;
      other.vz -= dz * amount;
      other.yawRate = turned(other.yawRate, -otherArm * amount * SPIN);
    }
    return amount;
  };
  const pressed = push(nx, nz, (share) => -(1 + bounce) * closing * share);
  const sliding = vz * nx - vx * nz;
  push(-nz, nx, (share) => clamp(-sliding * share, -friction * pressed, friction * pressed));
  return -closing;
};

export type GameEntry = GameStart & { estimatedLap?: boolean };

/**
 * One game: a fixed step, contacts, laps and places. It knows nothing of the scene, and what
 * happens does not depend on how often `update` is called.
 */
export const createGame = ({
  track,
  options,
  starts,
  rivals,
  wetness,
}: {
  track: WalledTrack;
  options: GameOptions;
  /** Every car on the road, in any order; the player's is among them. */
  starts: GameEntry[];
  rivals?: GameRivals;
  /** 0 dry to 1 wet. */
  wetness: number;
}) => {
  const start = starts.find(({ driver }) => driver === options.driver);
  if (!start) throw new Error("The driver to play as has no place on the road.");
  const player = createVehicle(start.body);
  const racers = new Map<number, Racer>();
  const join = (driver: number, car: GameCar) => {
    const from = starts.find((entry) => entry.driver === driver);
    const place = track.project(car.x, car.z, from?.place);
    racers.set(driver, {
      driver,
      car,
      before: { x: 0, z: 0, yaw: 0, steer: 0, rolledM: 0 },
      view: { car: { ...car }, place: { ...place } },
      place,
      classificationM: 0,
      progressM: ((from?.lap ?? 1) - 1) * track.lengthM + place.alongM,
    });
  };
  join(options.driver, player);
  for (const [driver, car] of rivals?.cars ?? []) join(driver, car);
  const me = racers.get(options.driver) as Racer;
  const all = [...racers.values()];

  // Laps are timed, not measured: near the line, take the lap that fits the race order.
  const ranked = [...starts]
    .sort((a, b) => a.position - b.position)
    .flatMap(({ driver }) => racers.get(driver) ?? []);
  const nearLine = ({ place }: Racer) =>
    Math.min(place.alongM, track.lengthM - place.alongM) < SEAM_M;
  const settled = new Set(ranked.filter((racer) => !nearLine(racer)));
  ranked.forEach((racer, rank) => {
    if (settled.has(racer)) return;
    /** Metres by which the other cars would be on the wrong side. */
    const wrong = (progressM: number) =>
      ranked.reduce((sum, other, otherRank) => {
        if (!settled.has(other)) return sum;
        const lead = progressM - other.progressM;
        return sum + Math.max(0, otherRank < rank ? lead : -lead);
      }, 0);
    const other = racer.place.alongM < SEAM_M ? track.lengthM : -track.lengthM;
    if (wrong(racer.progressM + other) < wrong(racer.progressM)) racer.progressM += other;
    settled.add(racer);
  });

  const sameDeck = (a: Racer, b: Racer) =>
    Math.abs(track.heightAt(a.place) - track.heightAt(b.place)) < DECK_M;
  const isFree = (racer: Racer, others: Iterable<Racer>, rolling = false) => {
    for (const other of others) {
      if (other === racer || !sameDeck(racer, other)) continue;
      if (overlapOf(racer.car, other.car).depth > -FREE_M) return false;
      if (!rolling) continue;
      // Give a closing car room to match speed. Even cars clear at the sides can
      // converge as both steer back onto the same line just after the countdown.
      const delta = other.place.alongM - racer.place.alongM;
      const gap = delta - Math.round(delta / track.lengthM) * track.lengthM;
      const a = Math.hypot(racer.car.vx, racer.car.vz),
        b = Math.hypot(other.car.vx, other.car.vz);
      const closing = Math.max(0, Math.sign(gap) * (a - b));
      // For a parked player, slow the approach instead of moving the whole
      // queue back by the full braking distance.
      const parked =
        other === me &&
        b < 0.5 &&
        a > 2 &&
        gap > 0 &&
        Math.abs(other.place.offsetM) < track.halfWidthM;
      const room = parked
        ? 15
        : 2 * HALF_LENGTH +
          FREE_M +
          Math.min(7, Math.max(a, b) * 0.12) +
          closing * (0.4 + closing / 28);
      if (
        Math.abs(gap) < room &&
        (parked ||
          Math.abs(racer.place.offsetM - other.place.offsetM) < 3.5 ||
          Math.abs(track.racingLine.curvatureAt(racer.place.alongM + a * 0.6)) > 0.002)
      )
        return false;
    }
    return true;
  };
  /** Moves a car along the lap, with its speed and its angle to the line. */
  const shift = (racer: Racer, meters: number) => {
    const { car, place, progressM } = racer;
    const { left, right } = track.wallsAt(track.pointAt(place.alongM + meters, 0).place);
    const room = HALF_WIDTH + FREE_M;
    const to = track.pointAt(
      place.alongM + meters,
      clamp(place.offsetM, right + room, left - room),
    );
    // Do not keep steering across the road once the new stretch straightens out.
    const heading = shortAngle(car.yaw - place.yaw);
    const next = track.racingLine.headingAt(to.place.alongM);
    const turn =
      to.place.yaw - place.yaw + (Math.abs(next) < Math.abs(heading) ? next - heading : 0);
    const { vx, vz } = car;
    car.x = to.x;
    car.z = to.z;
    car.yaw += turn;
    car.vx = vx * Math.cos(turn) + vz * Math.sin(turn);
    car.vz = vz * Math.cos(turn) - vx * Math.sin(turn);
    racer.place = to.place;
    racer.progressM = progressM + meters;
  };
  // Recorded cars can overlap. The player's stays; the others make room away from it.
  const order = [...all].sort((a, b) => b.progressM - a.progressM);
  const mine = order.indexOf(me);
  const standing = [me];
  for (const [cars, way] of [
    [order.slice(0, mine).reverse(), 1],
    [order.slice(mine + 1), -1],
  ] as const)
    for (const racer of cars) {
      for (let moved = 0; moved < track.lengthM && !isFree(racer, standing, true); moved += FREE_M)
        shift(racer, way * FREE_M);
      racer.car.limitStartSpeed?.(racer.place.alongM);
      if (Math.hypot(player.vx, player.vz) < 0.5 && Math.abs(me.place.offsetM) < track.halfWidthM) {
        const gap = (me.place.alongM - racer.place.alongM + track.lengthM) % track.lengthM;
        const speed = Math.hypot(racer.car.vx, racer.car.vz);
        const safe = Math.sqrt(2 * (wetness ? 9 : 14) * Math.max(0, gap - 9));
        if (speed > safe) {
          racer.car.vx *= safe / speed;
          racer.car.vz *= safe / speed;
        }
      }
      standing.push(racer);
    }

  // Timing, location and the finishing order can disagree, particularly on a
  // restart or cooldown lap. Seed the recorded order using the actual gaps.
  // Subsequent gains, losses and lap times come from distance travelled.
  const distances = ranked.map((r) => r.progressM).sort((a, b) => b - a);
  // If the field's lap clock is all we have, the order of distances around
  // the timing line is unreliable. Keep the measured gaps between neighbours.
  const estimated = new Set(starts.filter((s) => s.estimatedLap).map((s) => s.driver));
  let correction = 0;
  ranked.forEach((r, i) => {
    const front = ranked[i - 1];
    if (front && (estimated.has(front.driver) || estimated.has(r.driver))) {
      const gap = Math.abs(front.place.alongM - r.place.alongM);
      correction += distances[i - 1] - distances[i] - Math.min(gap, track.lengthM - gap);
    }
    r.classificationM = distances[i] + correction - r.progressM;
  });
  const score = (r: Racer) => r.progressM + r.classificationM;

  let held = NO_INPUT;
  /** What was pressed since the last step, even if it was let go again. */
  let pressed = NO_INPUT;
  let waiting = 0;
  let countdown = COUNTDOWN_SECONDS;
  let lapSeconds = 0;
  let hasCrossedLine = false;
  let farthest = Math.floor(me.progressM / track.lengthM);
  let lastLapMs: number | null = null;
  let bestLapMs: number | null = null;

  const scratch = { ...me.place };
  const ground: VehicleGround = { front: 1, rear: 1, resist: 0, slope: 0 };
  const surfaces: TrackSurface[] = ["road", "road", "road", "road"];
  const pointOn = ({ x, z, yaw }: CarBody, [along, across]: readonly [number, number]) => {
    const sin = Math.sin(yaw);
    const cos = Math.cos(yaw);
    return [x + sin * along + cos * across, z + cos * along - sin * across] as const;
  };
  let offTrack = false;
  const readWheels = () => {
    offTrack = true;
    WHEELS.forEach((wheel, index) => {
      const [x, z] = pointOn(player, wheel);
      const place = track.project(x, z, me.place, scratch);
      surfaces[index] = track.surfaceAt(place);
      if (surfaces[index] === "road") offTrack = false;
    });
    const slope = track.slopeAt(me.place) * Math.cos(player.yaw - me.place.yaw);
    readGround(surfaces, slope, wetness, ground);
  };

  /** Back onto the road at the nearest safe place without gaining ground. */
  const placeBack = () => {
    const { offsetAt, headingAt } = track.racingLine;
    const from = me.place.alongM;
    const fromM = me.progressM;
    const rolled = player.rolledM;
    if (
      Math.hypot(player.vx, player.vz) < 0.12 &&
      Math.abs(me.place.offsetM - offsetAt(from)) < 0.1 &&
      Math.abs(shortAngle(player.yaw - me.place.yaw - headingAt(from))) < 0.02
    )
      return;
    // Prefer the line. In a pack the next clear spot on it may be hundreds of metres
    // behind, so try the sides of the road before giving up that much ground.
    const searchM = Math.min(60, track.lengthM);
    for (let index = 0; index < track.lengthM + searchM; index++) {
      const away = index < searchM ? index : index - searchM;
      const road = track.pointAt(from - away, 0).place;
      const walls = track.wallsAt(road);
      const line = offsetAt(road.alongM);
      const left = Math.min(track.halfWidthM, walls.left) - 1.8;
      const right = Math.max(-track.halfWidthM, walls.right) + 1.8;
      const offsets =
        index < searchM ? [line] : line > 0 ? [right, left, line] : [left, right, line];
      for (const offset of offsets) {
        const { x, z, place } = track.pointAt(road.alongM, offset);
        const yaw = place.yaw + (offset === line ? headingAt(place.alongM) : 0);
        Object.assign(player, createVehicle({ x, z, yaw, vx: 0, vz: 0, yawRate: 0 }));
        me.place = place;
        me.progressM = fromM - away;
        if (!isFree(me, all) || track.wallTouch(player, HALF_LENGTH, HALF_WIDTH, place)) continue;
        const approaching = all.some((other) => {
          if (other === me) return false;
          const gap = (place.alongM - other.place.alongM + track.lengthM) % track.lengthM;
          const speed = Math.hypot(other.car.vx, other.car.vz);
          if (gap > 7 + (wetness ? 0.95 : 0.75) * speed) return false;
          const path = line + other.place.offsetM - offsetAt(other.place.alongM);
          return Math.abs(offset - line) < 3.5 || Math.abs(offset - path) < 3.5;
        });
        if (!approaching) {
          player.rolledM = rolled;
          return;
        }
      }
    }
    player.rolledM = rolled;
  };

  let elapsed = 0;
  let resetCount = 0;
  const contacts = new Map<number, { x: number; y: number; z: number; impact: number }>();
  const lastTouch = new Map<number, number>();
  const contact = (key: number, x: number, z: number, place: TrackPlace, impact: number) => {
    // A resting pair is resolved every step. Only a fresh approach makes a sound.
    const previous = lastTouch.get(key) ?? -Infinity;
    lastTouch.set(key, elapsed);
    if (impact < 0.5 || elapsed - previous < 0.08) return;
    contacts.set(key, { x, y: track.heightAt(place), z, impact });
  };

  /** Keeps a car on its side of the walls. */
  const hitWalls = ({ driver, car, place }: Racer) => {
    // Two walls can meet at a car.
    for (let hit = 0; hit < 4; hit++) {
      const touch = track.wallTouch(car, HALF_LENGTH, HALF_WIDTH, place);
      if (!touch) return;
      const { x, z, nx, nz, depth } = touch;
      const impact = collide(car, [x - car.x, z - car.z], nx, nz, WALL);
      contact(-driver, x, z, place, impact);
      car.x += nx * depth;
      car.z += nz * depth;
    }
  };

  /** Two cars as solid boxes: push them apart along the axis on which they overlap least. */
  const hitCar = (first: Racer, second: Racer) => {
    const a = first.car,
      b = second.car;
    const { depth, nx, nz } = overlapOf(a, b);
    if (depth <= 0) return;
    // They touch in the middle of the corners that lie inside the other car.
    let px = 0;
    let pz = 0;
    let inside = 0;
    for (const [body, other] of [
      [a, b],
      [b, a],
    ])
      for (const corner of CORNERS) {
        const [x, z] = pointOn(body, corner);
        const ox = x - other.x;
        const oz = z - other.z;
        const sin = Math.sin(other.yaw);
        const cos = Math.cos(other.yaw);
        if (
          Math.abs(ox * sin + oz * cos) > HALF_LENGTH ||
          Math.abs(ox * cos - oz * sin) > HALF_WIDTH
        )
          continue;
        px += x;
        pz += z;
        inside++;
      }
    if (inside) {
      px /= inside;
      pz /= inside;
    } else {
      px = (a.x + b.x) / 2;
      pz = (a.z + b.z) / 2;
    }
    const closing = -((a.vx - b.vx) * nx + (a.vz - b.vz) * nz);
    const impact = collide(a, [px - a.x, pz - a.z], nx, nz, CONTACT, b, [px - b.x, pz - b.z]);
    contact(first.driver * 1000 + second.driver, px, pz, first.place, impact);
    const part = Math.min(depth, Math.max(closing, PART_SPEED) * STEP) / 2;
    a.x += nx * part;
    a.z += nz * part;
    b.x -= nx * part;
    b.z -= nz * part;
  };

  const keepPlace = (racer: Racer) => {
    const from = racer.place.alongM;
    track.project(racer.car.x, racer.car.z, racer.place, racer.place);
    const moved = racer.place.alongM - from;
    racer.progressM += moved - Math.round(moved / track.lengthM) * track.lengthM;
  };

  const countLaps = () => {
    lapSeconds += STEP;
    const lap = Math.floor(me.progressM / track.lengthM);
    if (lap <= farthest) return;
    farthest = lap;
    // The lap on which the player joined was not driven whole.
    if (hasCrossedLine) {
      lastLapMs = Math.round(lapSeconds * 1000);
      bestLapMs = Math.min(bestLapMs ?? lastLapMs, lastLapMs);
    }
    hasCrossedLine = true;
    lapSeconds = 0;
  };

  const remember = () => {
    for (const { car, before } of all) {
      before.x = car.x;
      before.z = car.z;
      before.yaw = car.yaw;
      before.steer = car.steer;
      before.rolledM = car.rolledM;
    }
  };
  remember();
  const step = () => {
    elapsed += STEP;
    if (pressed.reset) {
      resetCount++;
      contacts.clear();
      placeBack();
    }
    remember();
    rivals?.step(STEP, player);
    readWheels();
    const input = {
      ...pressed,
      steer: held.steer || pressed.steer,
      throttle: held.throttle || pressed.throttle,
      brake: held.brake || pressed.brake,
    };
    pressed = NO_INPUT;
    stepVehicle(player, input, ground, held.assists ?? options.assists, STEP);
    for (let i = 0; i < all.length; i++)
      for (let j = i + 1; j < all.length; j++) {
        if (Math.abs(all[i].car.x - all[j].car.x) > 6 || Math.abs(all[i].car.z - all[j].car.z) > 6)
          continue;
        if (sameDeck(all[i], all[j])) hitCar(all[i], all[j]);
      }
    for (const racer of all) {
      keepPlace(racer);
      hitWalls(racer);
    }
    countLaps();
  };

  const views = new Map([...racers].map(([driver, { view }]) => [driver, view]));
  /** Between the last two steps, or motion would beat against the frame rate. */
  const interpolate = (share: number) => {
    for (const { car, before, view, place } of all) {
      Object.assign(view.car, car);
      view.car.x = before.x + (car.x - before.x) * share;
      view.car.z = before.z + (car.z - before.z) * share;
      view.car.yaw = before.yaw + shortAngle(car.yaw - before.yaw) * share;
      view.car.steer = before.steer + (car.steer - before.steer) * share;
      view.car.rolledM = before.rolledM + (car.rolledM - before.rolledM) * share;
      track.project(view.car.x, view.car.z, place, view.place);
    }
  };
  interpolate(1);

  return {
    /**
     * The input is held until the next one, and for at least one step; `shift` and `reset`
     * count once per press.
     */
    setInput: (next: GameInput) => {
      pressed = {
        steer: next.steer || pressed.steer,
        throttle: next.throttle || pressed.throttle,
        brake: next.brake || pressed.brake,
        shift: next.shift !== held.shift && next.shift ? next.shift : pressed.shift,
        reset: (next.reset && !held.reset) || pressed.reset,
      };
      held = next;
    },
    /** Moves on by real seconds; read the outcome from `views` and `stats`. */
    update: (seconds: number) => {
      let passed = clamp(seconds, 0, LONGEST_FRAME);
      if (countdown > 0) {
        const waited = Math.min(countdown, passed);
        countdown -= waited;
        passed -= waited;
      }
      waiting += passed;
      // The margin absorbs rounding, or a frame of whole steps could lose one of them.
      while (waiting >= STEP - 1e-9) {
        waiting -= STEP;
        step();
      }
      interpolate(clamp(waiting / STEP, 0, 1));
    },
    /** Every car by driver number. The objects are reused. */
    views: views as ReadonlyMap<number, GameView>,
    player: me.view,
    get gear() {
      return player.gear;
    },
    get rpm() {
      return player.rpm;
    },
    get elapsed() {
      return elapsed;
    },
    get resetCount() {
      return resetCount;
    },
    contacts,
    stats: (): GameStats => {
      const order = [...ranked].sort((a, b) => score(b) - score(a));
      const rank = order.indexOf(me);
      const gap = (front: Racer | undefined, rear: Racer | undefined) => {
        if (!front || !rear) return null;
        const speed = Math.hypot(rear.car.vx, rear.car.vz);
        return (score(front) - score(rear)) / Math.max(speed, 15);
      };
      return {
        phase: countdown > 0 ? "countdown" : "racing",
        countdownS: countdown,
        speedKph: Math.hypot(player.vx, player.vz) * 3.6,
        gear: player.gear,
        rpm: player.rpm,
        position: all.length > 1 ? rank + 1 : start.position,
        lap: Math.max(1, farthest + 1),
        lapMs: Math.round(lapSeconds * 1000),
        lastLapMs,
        bestLapMs,
        gapAheadS: gap(order[rank - 1], me),
        gapBehindS: gap(me, order[rank + 1]),
        offTrack,
        assists: held.assists ?? options.assists,
        cars: order.map(({ driver, view }) => {
          const { x, z, yaw } = view.car;
          return { driver, x, z, yaw };
        }),
      };
    },
  };
};

export type Game = ReturnType<typeof createGame>;
