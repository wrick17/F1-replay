import type { CarBody, GameCar, GameRivals, GameStart, GameTrack, TrackPlace } from "./game.types";
import { createPace, type RivalSource } from "./rivalPace.util";
import { carLimits, createVehicle } from "./vehicle.util";

export type { RivalSource } from "./rivalPace.util";

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const angle = (v: number) => Math.atan2(Math.sin(v), Math.cos(v));
const carLength = 5.6;
const clearance = 3.2;

type Traffic = {
  car: CarBody;
  place: TrackPlace;
  speed: number;
  sideways: number;
  seconds: number;
  passing?: Traffic;
  side: number;
};

type Rival = Traffic & {
  car: GameCar;
  pace: (alongM: number) => number;
  target: number;
  offset: number;
  bias: number;
  lateralAccel: number;
  lane?: number;
  yielding?: boolean;
  emergency?: boolean;
  recovery?: { turn: number; gear: number };
};

/** Look in road coordinates so that a car on the other deck is never an obstacle. */
function planTraffic(
  me: Rival,
  field: Traffic[],
  player: Traffic,
  track: GameTrack,
  wetness: number,
  steady: boolean,
  launching: boolean,
) {
  const { alongM, offsetM } = me.place;
  const speed = Math.max(0, me.speed);
  const gap = (other: Traffic) => {
    const d = other.place.alongM - alongM;
    return d - Math.round(d / track.lengthM) * track.lengthM;
  };
  const horizon = clamp(speed * 0.34, 6, 26);
  const line = track.racingLine.offsetAt(alongM + horizon);
  const parked = Math.abs(player.speed) < 0.5 && !launching;
  const room = track.halfWidthM - (parked ? 1.15 : 1.35);
  const bounds = (at: number) => {
    const walls = track.wallsAt(track.pointAt(at, 0).place);
    return { left: Math.min(room, walls.left - 1.6), right: Math.max(-room, walls.right + 1.6) };
  };
  me.lane = undefined;
  let target = 100;
  let offset = line;
  let front: Traffic | undefined;
  let nearest = Infinity;
  for (const other of field) {
    if (other === me || Math.abs(other.place.offsetM) > track.halfWidthM + 2) continue;
    const d = gap(other);
    if (d > 0 && d < nearest) {
      nearest = d;
      front = other;
    }
  }
  // A stopped player is a fixed obstruction. Everyone in the queue can plan for it, even
  // before the car immediately ahead has passed. Stick with the lane once committed.
  const playerGap = gap(player);
  const reversing = player.speed < -0.5;
  // Anticipate where the reversing car will meet us after braking, including the
  // sweep of the line through a corner. Commit before the lanes overlap.
  const meeting = clamp(playerGap / Math.max(1, Math.min(speed, 9) - player.speed), 0, 4);
  const lineDelta = player.place.offsetM - track.racingLine.offsetAt(player.place.alongM);
  const reverseOffset =
    reversing && Math.abs(lineDelta) < 1
      ? track.racingLine.offsetAt(player.place.alongM + player.speed * meeting) + lineDelta
      : player.place.offsetM + clamp(player.sideways * meeting, -3.5, 3.5);
  // Even at walking speed the player can sweep across a lane during a pass.
  // Reserve the fixed-obstacle manoeuvre for a stop or a reversing car.
  const slowPlayer =
    !launching && player.speed < 0.5 && Math.abs(player.place.offsetM) < track.halfWidthM + 2;
  if (
    me.passing &&
    (gap(me.passing) < -12 ||
      gap(me.passing) > Math.max(55, speed * 3.2) ||
      (slowPlayer &&
        playerGap > 0 &&
        playerGap < 300 &&
        me.passing !== player &&
        gap(me.passing) > 9))
  )
    me.passing = undefined;
  const yaw = player.car.yaw - player.place.yaw;
  const playerWidth = Math.abs(Math.cos(yaw)) + (carLength / 2) * Math.abs(Math.sin(yaw));
  // A curved approach needs room for the ends of the passing car as it turns.
  const bend = parked ? Math.abs(track.racingLine.curvatureAt(player.place.alongM)) : 0;
  const passWidth = playerWidth + (parked ? 1.1 + bend * 14 : 1.45);
  // Check the entire approach and return to single file. With a small speed advantage
  // a pass can take most of a straight, and a sweep to the next apex can close the lane.
  const clearLane = (side: number, seconds: number, car: Traffic = player) => {
    const speed = Math.max(0, car.speed);
    for (let t = 0; t <= seconds; t += 0.25) {
      const at = car.place.alongM + speed * t;
      const predicted = track.racingLine.offsetAt(at) + (car === player ? lineDelta : 0);
      const { left, right } = bounds(at);
      if (
        (side > 0 ? left - predicted : predicted - right) < clearance ||
        Math.abs(track.racingLine.curvatureAt(at)) > 0.004
      )
        return false;
    }
    return true;
  };
  if (me.passing !== player) me.yielding = false;
  // An abrupt stop or reset may leave less than a second for avoidance.
  // Do not wait for the normal lane-change ramp in that case.
  me.emergency = slowPlayer && playerGap > 0 && playerGap < 0.95 * speed && speed > 25;
  const avoiding = slowPlayer && playerGap > 0 && playerGap < Math.max(45, speed * 2.8);
  if (avoiding) front = player;
  if (front && (!me.passing || (front === player && slowPlayer)) && front.passing !== me) {
    const d = gap(front);
    const closing = speed - front.speed;
    const stopped = front === player && avoiding;
    // A car following at a steady gap has zero closing speed even if it can go faster.
    const gain = me.pace(front.place.alongM) - front.speed;
    const faster =
      front === player
        ? steady && gain > 5 && front.speed >= 0.5
        : !front.passing &&
          me.seconds > 0 &&
          me.seconds < front.seconds * 0.985 &&
          closing > 1 &&
          // Finish merging after an abort. Only pull out for a car we can catch.
          Math.abs(me.bias) < 0.25 &&
          d < 12 + 5 * Math.max(closing, gain);
    const straight =
      faster &&
      !(slowPlayer && playerGap > 0 && playerGap < 350) &&
      (front !== player || Math.abs(player.sideways) < 2) &&
      d < Math.max(19, speed * 0.35 + 12 + Math.min(16, Math.max(0, closing) * 0.5)) &&
      [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5].every(
        (t) =>
          Math.abs(track.racingLine.curvatureAt(alongM + speed * t)) < 0.0018 &&
          (front !== player ||
            Math.abs(track.racingLine.offsetAt(alongM + speed * t) - line) <
              track.halfWidthM * 0.7),
      );
    if (stopped || straight) {
      const across =
        stopped && reversing
          ? reverseOffset
          : front.place.offsetM +
            clamp(front.sideways * clamp(d / Math.max(closing, 1), 0, 1.2), -2.8, 2.8);
      const { left, right } = bounds(front.place.alongM);
      const first =
        stopped && parked && Math.abs(offsetM - across) > 1
          ? Math.sign(offsetM - across)
          : left - across > across - right
            ? 1
            : -1;
      for (const side of [first, -first]) {
        if ((side > 0 ? left - across : across - right) < (stopped ? passWidth : clearance))
          continue;
        if (front !== player && !clearLane(side, 3.5, me)) continue;
        if (front === player && !stopped) {
          const time = Math.max(2.5, (d + 12) / gain + Math.max(0, gain - closing) / 12);
          if (!clearLane(side, time)) continue;
        }
        if (
          !stopped &&
          field.some(
            (o) =>
              o !== me && o !== front && gap(o) > (front === player ? -7 : -12) && gap(o) < d + 15,
          )
        )
          continue;
        if (
          me.passing !== front ||
          (d > (reversing ? 20 : Math.max(28, 1.6 * speed)) &&
            (me.side > 0 ? left - across : across - right) < passWidth)
        ) {
          me.passing = front;
          me.side = side;
        }
        break;
      }
    }
  }
  for (const other of field) {
    if (other === me) continue;
    const d = gap(other);
    if (d < -13 || d > 380) continue;
    const across = other.place.offsetM;
    const apart = offsetM - across;
    if (Math.abs(across) > track.halfWidthM + 2) continue;
    const beside = Math.abs(d) < (launching ? carLength : carLength + 2) && Math.abs(apart) > 1.5;
    const pass = me.passing === other;
    const yieldTo = other.passing === me;
    const side = pass ? me.side : yieldTo ? -other.side : Math.sign(apart);
    const againstPlayer = other === player;
    const slow = againstPlayer && slowPlayer;
    // Queue to pass one at a time when a stopped car has narrowed the road.
    const queued = !againstPlayer && slowPlayer && playerGap > 0 && playerGap < 260;
    // A pass begun before the obstruction came into view may still be alongside.
    // Let the overtaking car go first before both need the same escape lane.
    if (queued && yieldTo) target = Math.min(target, Math.max(0, other.speed - 5));
    if (pass || (beside && !queued && !slow) || yieldTo) {
      const predicted = across + clamp(other.sideways * (slow ? 0.75 : 0.4), -2.6, 2.6);
      const width =
        clearance + Math.min(1.8, 2.8 * Math.abs(Math.sin(other.car.yaw - other.place.yaw)));
      if (againstPlayer) {
        const path = !slow && Math.abs(lineDelta) < 1.5 ? line + lineDelta : predicted;
        const edge = (reversing ? reverseOffset : path) + side * (width + (reversing ? 2.1 : 0.8));
        const limit = bounds(alongM + horizon);
        // Use an absolute lane alongside. Filtering a displacement from a moving racing line
        // could still steer into the next car as the line sweeps through an apex.
        offset = clamp(
          side > 0 ? Math.max(line, edge) : Math.min(line, edge),
          limit.right,
          limit.left,
        );
        if (d < Math.max(25, speed * 0.95)) me.lane = offset;
        const untilClear = (d + carLength + 2) / Math.max(1, speed - other.speed);
        if (
          !slow &&
          pass &&
          d > -carLength &&
          (side * (offset - path) < playerWidth + 1.5 ||
            (d > 0 && !clearLane(side, clamp(untilClear + 0.4, 0.75, 2))))
        )
          me.yielding = true;
        if (me.yielding && pass && !slow) {
          // Brake out of the pass without steering back through the player's car.
          target = Math.min(target, Math.max(0, other.speed - 10));
          if (d > 12) me.passing = undefined;
          continue;
        }
        if (slow && d > -8) {
          const free = Math.max(0, d - (reversing ? 38 : 21));
          target = Math.min(
            target,
            Math.sqrt((reversing ? 9 : 13) ** 2 + 2 * (wetness ? 8 : 12) * free),
          );
        } else if (!slow && d > 0 && d < 10 && !pass)
          target = Math.min(target, Math.max(6, other.speed * 0.79));
      } else {
        // Away from the racing line a corner can be much tighter. Lift before turning in,
        // and fall back into single file if the pass has not drawn level.
        if (Math.abs(track.racingLine.curvatureAt(alongM + speed * 0.85)) > 0.006) {
          if (pass && d > 9) me.passing = undefined;
          target = Math.min(target, 0.83 * me.pace(alongM));
        }
        // The overtaker takes the parallel line. Only share the displacement
        // if the road narrows once they are already alongside.
        if (pass) {
          const { left, right } = bounds(alongM + horizon);
          const lane = clamp(line + side * clearance, right, left);
          if (d > 9 && (lane - line) * side < clearance - 0.3) me.passing = undefined;
          if (me.passing) offset = lane;
        } else if (yieldTo) {
          // Once alongside, lift enough to avoid trading the lead back and forth.
          if (d > -12 && apart * side > 2.2)
            target = Math.min(target, Math.max(0, other.speed - 5));
          if (Math.abs(d) < 9) {
            const { left, right } = bounds(alongM + horizon);
            offset =
              side > 0 ? Math.max(line, right + clearance) : Math.min(line, left - clearance);
          }
        } else {
          // A pair can also start alongside without either having made a pass.
          const space =
            side > 0 ? Math.max(1.9, across + clearance) : Math.min(-1.9, across - clearance);
          offset = side > 0 ? Math.max(line, space) : Math.min(line, space);
          me.lane = clamp(offset, -room, room);
        }
      }
      if (d < carLength + 1 || apart * side > width - 0.45 || (slow && d < 15)) continue;
    }
    if (d <= 0) continue;
    const lead = Math.max(0, other.speed);
    const distance =
      d < 40 ? Math.min(d, Math.hypot(me.car.x - other.car.x, me.car.z - other.car.z)) : d;
    const free = Math.max(0, distance - carLength - (againstPlayer || queued ? 5 : 2));
    const braking = (wetness ? 10 : 14) + 0.0011 * speed * speed;
    const safe = Math.sqrt(lead * lead + 2 * braking * free);
    const follow = lead + (free - (pass ? 0 : (queued ? 0.55 : 0.25) * speed)) * 1.25;
    target = Math.min(target, safe, Math.max(0, follow));
  }
  me.offset = clamp(offset, -room, room) - line;
  me.target = target;
}

/** After a spin, use forward and reverse arcs at walking speed until the car faces
 * down the road. A stopped car cannot rotate itself back onto the racing line. */
function recover(me: Rival, track: GameTrack, dt: number) {
  const { car, place } = me;
  const error = angle(place.yaw - car.yaw);
  me.recovery ??= { turn: Math.sign(error), gear: 1 };
  const state = me.recovery;
  const walls = track.wallsAt(place);
  const reach = Math.min(walls.left, track.halfWidthM) - place.offsetM;
  const opposite = place.offsetM - Math.max(walls.right, -track.halfWidthM);
  const speed = car.vx * Math.sin(car.yaw) + car.vz * Math.cos(car.yaw);
  const lateral = -Math.sin(error);
  const margin = 2.8 * Math.abs(lateral) + Math.abs(Math.cos(error)) + 1;
  if (lateral * state.gear > 0 ? reach < margin : opposite < margin) state.gear *= -1;
  if (Math.abs(error) < 0.55 && speed >= -0.1) {
    me.recovery = undefined;
    return false;
  }
  const goal = Math.abs(error) < 0.55 ? 0 : state.gear * 3;
  const accel = clamp((goal - speed) * 5, -6, 6);
  const v = speed + dt * accel;
  car.steer += clamp(state.turn * state.gear * carLimits.lock - car.steer, -1.4 * dt, 1.4 * dt);
  car.yawRate = (v * Math.tan(car.steer)) / carLimits.wheelbase;
  car.yaw += car.yawRate * dt;
  car.vx = v * Math.sin(car.yaw);
  car.vz = v * Math.cos(car.yaw);
  car.x += car.vx * dt;
  car.z += car.vz * dt;
  car.rolledM += v * dt;
  car.throttle = Math.abs(accel) / 12;
  car.brake = accel * speed < 0 ? 0.25 : 0;
  car.forwardAccel = accel;
  car.leftAccel = v * car.yawRate;
  return true;
}

/** A single tyre force split between turning and accelerating. Steer towards a point ahead on
 * the line from the current velocity, so a contact changes the next turn as well as the speed. */
function drive(me: Rival, track: GameTrack, wetness: number, dt: number) {
  const { car, place } = me;
  const { alongM } = place;
  const speed = Math.hypot(car.vx, car.vz);
  if (
    (me.recovery || (speed < 0.2 && Math.abs(angle(place.yaw - car.yaw)) > 0.9)) &&
    recover(me, track, dt)
  )
    return;
  const surface = track.surfaceAt(place);
  const grip = carLimits.grip(speed, wetness, surface);
  const drag = carLimits.drag(speed, surface) + 9.81 * track.slopeAt(place);
  const ahead = alongM + clamp(speed * 0.34, 6, 26);
  // Ease into a passing lane instead of moving the steering target across
  // the road in one tick. Keep the immediate target for low-speed avoidance.
  const bias = me.lane === undefined ? me.offset : me.lane - track.racingLine.offsetAt(ahead);
  const rate = speed < 25 ? 8 : 4;
  if ((me.emergency || speed < 25) && me.lane !== undefined) me.bias = bias;
  else me.bias += clamp((bias - me.bias) * 7, -rate, rate) * dt;
  const lane = clamp(
    track.racingLine.offsetAt(ahead) + me.bias,
    1.15 - track.halfWidthM,
    track.halfWidthM - 1.15,
  );
  const point = track.pointAt(ahead, lane);
  const dx = point.x - car.x,
    dz = point.z - car.z;
  const heading = Math.atan2(dx, dz);
  const direction = speed > 0.2 ? Math.atan2(car.vx, car.vz) : car.yaw;
  const error = angle(heading - direction);
  const slip = angle(direction - car.yaw);
  const lost = Math.abs(slip) > 0.65 || (speed > 2 && Math.abs(error) > 1.1);
  const desired = lost
    ? 0
    : Math.min(
        me.target,
        me.pace(alongM + speed * 0.1),
        Math.abs(place.offsetM) > track.halfWidthM ? 13 : 100,
      );
  const drive = carLimits.drive(speed, grip);
  const force = clamp((desired - speed) * 10 + drag, -carLimits.brake, drive);
  const curvature = (2 * Math.sin(error)) / Math.max(1, Math.hypot(dx, dz));
  const cornering = grip * (desired < speed - 4 && me.lane === undefined ? 0.76 : 0.99);
  // Limit tyre force buildup as well as the visible steering angle. Traction
  // still wins if a car suddenly leaves the asphalt.
  const change = (me.emergency ? 800 : 240) * dt;
  const request = clamp(curvature * speed * speed, -cornering, cornering);
  const side = lost
    ? request
    : clamp(me.lateralAccel + clamp(request - me.lateralAccel, -change, change), -grip, grip);
  me.lateralAccel = side;
  const spare = Math.sqrt(grip * grip - side * side);
  const thrust = clamp(force, -spare, spare);
  const forward = Math.max(-speed / dt, thrust - drag);
  const fx = Math.sin(direction),
    fz = Math.cos(direction);
  car.vx += (forward * fx + side * fz) * dt;
  car.vz += (forward * fz - side * fx) * dt;
  car.x += car.vx * dt;
  car.z += car.vz * dt;
  // Body yaw follows the tyres with finite inertia, even if an impact turns the car backwards.
  const turn = side / Math.max(speed, 1);
  const yawGoal = clamp(turn + slip * 8, -2.1, 2.1);
  car.yawRate += clamp((yawGoal - car.yawRate) * 22, -14, 14) * dt;
  const maxRate = (Math.hypot(car.vx, car.vz) * Math.tan(carLimits.lock)) / carLimits.wheelbase;
  car.yawRate = clamp(car.yawRate, -maxRate, maxRate);
  car.yaw += car.yawRate * dt;
  const steer = clamp(Math.atan(carLimits.wheelbase * curvature), -carLimits.lock, carLimits.lock);
  car.steer += clamp((steer - car.steer) * 18, -1.4, 1.4) * dt;
  car.rolledM += speed * Math.cos(slip) * dt;
  const settle = 1 - Math.exp(-dt / 0.07);
  car.throttle += (Math.max(0, thrust / drive) - car.throttle) * settle;
  car.brake += (Math.max(0, -thrust / carLimits.brake) - car.brake) * settle;
  car.forwardAccel += (forward - car.forwardAccel) * settle;
  car.leftAccel += (side - car.leftAccel) * settle;
}

/** Try the first second of clear road on a copy. A car starting away from
 * the racing line may run out of room before its tyres build up cornering force. */
function aimAtStart(rival: Rival, track: GameTrack, wetness: number) {
  const { car } = rival;
  const speed = Math.hypot(car.vx, car.vz);
  if (speed < 1) return;

  const aim = (body: CarBody, yaw: number) => {
    body.yaw = yaw;
    body.vx = speed * Math.sin(yaw);
    body.vz = speed * Math.cos(yaw);
  };
  const threatenedSide = (yaw: number) => {
    const trial = { ...rival, car: { ...car }, place: { ...rival.place } };
    const { car: body, place } = trial;
    aim(body, yaw);
    for (let i = 0; i < 240; i++) {
      drive(trial, track, wetness, 1 / 240);
      track.project(body.x, body.z, place, place);
      const walls = track.wallsAt(place);
      if (place.offsetM > Math.min(track.halfWidthM, walls.left - 1.6)) return 1;
      if (place.offsetM < Math.max(-track.halfWidthM, walls.right + 1.6)) return -1;
    }
    return 0;
  };

  const side = threatenedSide(car.yaw);
  if (!side) return;
  // Find the smallest turn that clears the edge without crossing the other one.
  let low = 0,
    high = carLimits.lock,
    safe = car.yaw;
  for (let i = 0; i < 9; i++) {
    const turn = (low + high) / 2;
    const yaw = car.yaw - side * turn;
    const risk = threatenedSide(yaw);
    if (risk === side) low = turn;
    else {
      high = turn;
      if (!risk) safe = yaw;
    }
  }
  if (safe !== car.yaw) aim(car, safe);
}

export function createRivals(
  track: GameTrack,
  starts: GameStart[],
  driver: number,
  source: RivalSource,
  metersToWorld: number,
): GameRivals {
  const pace = createPace(track, starts, source, metersToWorld);
  const cars = new Map<number, GameCar>();
  const traffic = (start: GameStart): Traffic => ({
    car: start.body,
    place: { ...start.place },
    speed: 0,
    sideways: 0,
    seconds: 0,
    side: 0,
  });
  const rivals: Rival[] = [];
  const player = traffic(starts.find((s) => s.driver === driver) as GameStart);
  for (const start of starts) {
    const trace = pace.get(start.driver);
    if (start.driver === driver || !trace) continue;
    // The speed sample can lag the position in a braking zone. Check both
    // the recorded station and the final one after making space on the grid.
    const car = {
      ...createVehicle(start.body),
      limitStartSpeed(alongM: number) {
        const speed = Math.hypot(car.vx, car.vz);
        const safe = trace.at(alongM);
        if (speed > safe) {
          car.vx *= safe / speed;
          car.vz *= safe / speed;
        }
      },
    };
    car.limitStartSpeed(start.place.alongM);
    cars.set(start.driver, car);
    const edge = track.halfWidthM - 1.15;
    const rival = {
      ...traffic(start),
      car,
      pace: trace.at,
      seconds: trace.seconds,
      target: 100,
      // A full road width of bias would keep aiming beyond the edge
      // as the racing line crosses the track on corner exit.
      bias: clamp(start.place.offsetM - track.racingLine.offsetAt(start.place.alongM), -edge, edge),
      lateralAccel: 0,
      offset: 0,
    };
    aimAtStart(rival, track, source.wetness);
    rivals.push(rival);
  }
  const field = [...rivals, player];
  let tick = 0,
    steadySeconds = 0;
  let launch =
    Math.hypot(player.car.vx, player.car.vz) < 1 &&
    rivals.some((r) => Math.hypot(r.car.vx, r.car.vz) < 1)
      ? 3
      : 0;
  let lastX = player.car.x,
    lastZ = player.car.z;
  return {
    cars,
    step(dt, body) {
      player.car = body;
      if (Math.hypot(body.x - lastX, body.z - lastZ) > 1) {
        // Reset can put the player behind an entire pack. Pick up the new segment before
        // walking on from it, retaining the old deck when the nearest road faces another way.
        const at = track.project(body.x, body.z);
        if (Math.cos(at.yaw - body.yaw) > 0.75) player.place = at;
        tick = 0;
      }
      lastX = body.x;
      lastZ = body.z;
      for (const item of field) {
        const { car, place } = item;
        track.project(car.x, car.z, place, place);
        const fx = Math.sin(place.yaw),
          fz = Math.cos(place.yaw);
        item.speed = car.vx * fx + car.vz * fz;
        item.sideways = car.vx * fz - car.vz * fx;
      }
      launch = Math.max(0, launch - dt);
      const lineSpeed = player.speed * Math.tan(track.racingLine.headingAt(player.place.alongM));
      const steady =
        Math.min(Math.abs(player.sideways), Math.abs(player.sideways - lineSpeed)) < 1.5;
      steadySeconds = steady ? steadySeconds + dt : 0;
      if (tick++ % 6 === 0)
        for (const item of rivals)
          planTraffic(item, field, player, track, source.wetness, steadySeconds > 0.8, launch > 0);
      for (const item of rivals) drive(item, track, source.wetness, dt);
    },
  };
}
