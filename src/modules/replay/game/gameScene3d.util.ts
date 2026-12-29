import {
  BoxGeometry,
  Color,
  InstancedMesh,
  MathUtils,
  MeshStandardNodeMaterial,
  Object3D,
  type PerspectiveCamera,
  type Vector3,
} from "three/webgpu";
import type { DriverRenderState } from "../types/replay.types";
import { type ReplayCarPose3D, settleOnWheels3D } from "../utils/replayCarMotion3d.util";
import type { ReplayTrackPlan3D } from "../utils/replayTrackPlan3d.util";
import type { GameInput, GameOptions, GameStart, GameStats, TrackPlace } from "./game.types";
import { createGame, type Game, type GameEntry, type GameView } from "./game.util";
import { createGameTrack, type WallPiece } from "./gameTrack.util";
import { trackWetness } from "./rivalPace.util";
import { createRivals, type RivalSource } from "./rivals.util";

/** The driving view, in metres and seconds: low and close, and a little late in turning. */
const CHASE = {
  behind: 7.8,
  height: 2.9,
  ahead: 4,
  aim: 0.9,
  fov: 50,
  fastFov: 60,
  turn: 0.16,
  rise: 0.05,
};
/** The camera stays this far inside the walls, and this far above the ground below it. */
const CAMERA_ROOM = { wall: 0.9, ground: 1.8 };
const JOIN_SECONDS = 1.6;
const STATS_SECONDS = 0.1;
/** Room between a joining car and a wall. */
const START_ROOM = 1.8;
/** A place found at another height than the car's belongs to the other deck of a crossing. */
const DECK_M = 2.5;
const DEGREE = Math.PI / 180;
/** A car near the line for this long has just begun its lap, or is just about to. */
const AT_LINE_MS = 15_000;
/** The plastic blocks that close the pit lane and other gaps during a game. */
const BLOCK = { length: 1.5, height: 1, depth: 0.45, sunk: 0.15 };

const shortAngle = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle));

/** Follows a value a little late. Exact for steady motion, so uneven frames do not shake it. */
const createLag = (seconds: number) => {
  let from: number | null = null;
  let value = 0;
  return (next: number, dt: number) => {
    if (from === null) value = next;
    else if (dt > 0) {
      const late = ((next - from) / dt) * seconds;
      value = next - late + (value - from + late) * Math.exp(-dt / seconds);
    }
    from = next;
    return value;
  };
};

type Joining = RivalSource & {
  driverStates: Record<number, DriverRenderState>;
};

/** Whether a driver can be taken over: only a car that is on the circuit. */
export type GamePlace = "track" | "pit" | "none";
export const gamePlaceOf = (
  pose: ReplayCarPose3D | undefined,
  driver: number,
  data: RivalSource["data"],
  timeMs: number,
): GamePlace => {
  if (!pose) return "none";
  // A wreck can keep broadcasting coordinates. A stopped car is still eligible on the
  // grid, during a stoppage or when it has another timed lap to come.
  if (pose.speed < 1 && data) {
    const telemetry = data.telemetryByDriver[driver];
    const last = telemetry?.laps.at(-1);
    if (!last?.lap_duration) {
      // A retirement can be stamped at the restart or even at the end of the
      // session. Use the field's lap clock, including during a red flag.
      const lap = last?.lap_number ?? 1;
      const field = Object.values(data.telemetryByDriver);
      const previous = telemetry?.laps.at(-2);
      if (
        !(previous?.lap_duration && previous.timestampMs + previous.lap_duration * 1000 > timeMs) &&
        field.some(({ laps }) => (laps.at(-1)?.lap_number ?? 0) > lap) &&
        field.some(({ laps }) => laps.some((l) => l.lap_number >= lap && l.timestampMs <= timeMs))
      ) {
        // Keep a stopped car that we see drive away again (a spin, grid
        // start or pit stop). Archive coordinates are in decimetres.
        const locations = telemetry?.locations;
        const first = locations?.find((p) => p.timestampMs >= timeMs && (p.x || p.y));
        if (
          !first ||
          !locations.some(
            (p) =>
              p.timestampMs > first.timestampMs &&
              p.timestampMs < timeMs + 90000 &&
              (p.x || p.y) &&
              Math.hypot(p.x - first.x, p.y - first.y) > 300,
          )
        )
          return "none";
      }
    }
  }
  return pose.pit ? "pit" : "track";
};

/** Red and white blocks with their faces on the walls that only the game has. */
const createClosures = (pieces: readonly WallPiece[], metersToWorld: number) => {
  const blocks = pieces.flatMap(({ a, b, nx, nz }) => {
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    const count = Math.max(1, Math.round(length / BLOCK.length));
    return Array.from({ length: count }, (_, i) => {
      const t = (i + 0.5) / count;
      return {
        x: a.x + (b.x - a.x) * t - (nx * BLOCK.depth) / 2,
        y: a.y + (b.y - a.y) * t + BLOCK.height / 2 - BLOCK.sunk,
        z: a.z + (b.z - a.z) * t - (nz * BLOCK.depth) / 2,
        yaw: Math.atan2(b.x - a.x, b.z - a.z),
        length: length / count,
      };
    });
  });
  const mesh = new InstancedMesh(
    new BoxGeometry(BLOCK.depth, BLOCK.height, 1),
    new MeshStandardNodeMaterial({ roughness: 0.55 }),
    blocks.length,
  );
  const at = new Object3D();
  const colors = [new Color(0xc4161c), new Color(0xe8e6e0)];
  blocks.forEach(({ x, y, z, yaw, length }, i) => {
    at.position.set(x, y, z).multiplyScalar(metersToWorld);
    at.rotation.y = yaw;
    at.scale.set(1, 1, length).multiplyScalar(metersToWorld);
    at.updateMatrix();
    mesh.setMatrixAt(i, at.matrix);
    mesh.setColorAt(i, colors[i % 2]);
  });
  mesh.receiveShadow = true;
  mesh.visible = false;
  return mesh;
};

/** Connects the driving game to the 3D scene: joining from the replay, poses and the camera. */
export const createGameScene3D = ({
  plan,
  metersToWorld,
  terrainY,
  reducedMotion,
}: {
  plan: ReplayTrackPlan3D;
  metersToWorld: number;
  terrainY: (x: number, z: number) => number;
  reducedMotion: boolean;
}) => {
  const track = createGameTrack(plan, metersToWorld, terrainY);
  const closures = createClosures(track.closures, metersToWorld);

  const placeOf = ({ position, distance }: ReplayCarPose3D) => {
    const x = position.x / metersToWorld;
    const z = position.z / metersToWorld;
    // Wheel distance identifies the right stretch even where two roads run side by side.
    const nearest = track.project(x, z, track.pointAt(distance, 0).place);
    const fits = (place: TrackPlace) =>
      Math.abs(track.heightAt(place) - position.y / metersToWorld) < DECK_M;
    if (fits(nearest)) return nearest;
    for (const level of [1, -1]) {
      const { segment } = plan.nearMain(position.x, position.z, 20 * metersToWorld, level);
      if (segment < 0) continue;
      const place = track.project(x, z, { ...nearest, segment });
      if (fits(place)) return place;
    }
    return nearest;
  };

  const startOf = (driver: number, pose: ReplayCarPose3D, from: Joining): GameStart => {
    const near = placeOf(pose);
    const { alongM } = near;
    const walls = track.wallsAt(near);
    const onRoad = Math.abs(near.offsetM) < track.halfWidthM + 1;
    const edge = track.halfWidthM - 1.15;
    const offsetM = onRoad
      ? MathUtils.clamp(
          near.offsetM,
          Math.max(-edge, walls.right + START_ROOM),
          Math.min(edge, walls.left - START_ROOM),
        )
      : track.racingLine.offsetAt(alongM);
    const { x, z, place } = track.pointAt(alongM, offsetM);
    const speed = onRoad ? pose.speed : 0;
    const yaw = place.yaw + track.racingLine.headingAt(alongM);
    const laps = from.data?.telemetryByDriver[driver]?.laps ?? [];
    const next = laps.findIndex((lap) => lap.timestampMs > from.timeMs);
    const current = laps.at(next < 0 ? -1 : next - 1);
    let lap = next === 0 ? 0 : (current?.lap_number ?? 1);
    const crossedLastTimedLap =
      next < 0 &&
      !!current?.lap_duration &&
      from.timeMs >= current.timestampMs + current.lap_duration * 1000;
    // The clock and the place can differ on which side of the line the car is.
    const share = alongM / track.lengthM;
    // Some feeds include an untimed cooldown lap, even without a flag message.
    // It already counts the crossing. Only advance a final timed lap ourselves.
    if (crossedLastTimedLap) lap++;
    else if (next > 0 && current && share > 0.8 && from.timeMs - current.timestampMs < AT_LINE_MS)
      lap--;
    else if (next >= 0 && share < 0.2 && laps[next].timestampMs - from.timeMs < AT_LINE_MS) lap++;
    return {
      driver,
      position: from.driverStates[driver]?.racePosition ?? 99,
      lap,
      place,
      body: { x, z, yaw, vx: Math.sin(yaw) * speed, vz: Math.cos(yaw) * speed, yawRate: 0 },
    };
  };

  const startsOf = (poses: ReadonlyMap<number, ReplayCarPose3D>, from: Joining) => {
    const starts: GameEntry[] = [...poses].flatMap(([driver, pose]) =>
      // Cars in the pits stay out of the race.
      gamePlaceOf(pose, driver, from.data, from.timeMs) === "track"
        ? startOf(driver, pose, from)
        : [],
    );
    const { data, timeMs } = from;
    if (data?.session.session_type !== "Race") return starts;
    const firstLap = Math.min(
      ...Object.values(data.telemetryByDriver).flatMap(({ laps }) =>
        laps[0]?.lap_number === 1 ? [laps[0].timestampMs] : [],
      ),
    );
    const lights = Number.isFinite(firstLap)
      ? firstLap
      : data.raceControl.find((event) => event.message === "SESSION STARTED")?.timestampMs;
    if (lights === undefined) return starts;
    if (timeMs < lights) {
      const grid = new Map(starts.map(({ driver, position }) => [driver, position]));
      // A formation-lap fix may be missing or in the pits. Require a grid
      // position and a timed lap, using later laps only if lap one is absent
      // for the entire field.
      for (const { driver_number: driver } of data.drivers) {
        const first = data.telemetryByDriver[driver]?.laps[0];
        const position = from.driverStates[driver]?.racePosition;
        if (
          position &&
          first?.lap_duration &&
          (first.lap_number === 1 || !Number.isFinite(firstLap))
        )
          grid.set(driver, position);
      }
      return [...grid]
        .sort((a, b) => a[1] - b[1])
        .map(([driver, position], i) => {
          const { x, z, place } = track.pointAt(-8 * (i + 1), i % 2 ? -1.6 : 1.6);
          return {
            driver,
            position,
            place,
            lap: 0,
            body: { x, z, yaw: place.yaw, vx: 0, vz: 0, yawRate: 0 },
          };
        });
    }
    // Some archives start timing halfway through a race. Don't classify a
    // driver with missing early laps dozens of laps behind their neighbour.
    const missing = starts.filter(({ driver }) => {
      const first = data.telemetryByDriver[driver]?.laps[0];
      return !first || (first.lap_number > 1 && first.timestampMs > timeMs);
    });
    if (missing.length) {
      const fieldLap = data.raceControl.reduce(
        (lap, event) => (event.timestampMs <= timeMs ? Math.max(lap, event.lap_number ?? 0) : lap),
        Math.max(1, ...starts.map((start) => start.lap)),
      );
      for (const start of missing) {
        start.lap = fieldLap;
        start.estimatedLap = true;
      }
    }
    return starts;
  };

  let run:
    | {
        game: Game;
        driver: number;
        wetness: number;
        seconds: number;
        sinceStats: number;
        poses: Map<number, ReplayCarPose3D>;
        turn: ReturnType<typeof createLag>;
        rise: ReturnType<typeof createLag>;
        heading: number;
        from: { position: Vector3; target: Vector3 };
      }
    | undefined;

  const wheel = { ...track.project(0, 0) };
  const drawPose = (pose: ReplayCarPose3D, { car, place }: GameView, seconds: number) => {
    const sin = Math.sin(car.yaw);
    const cos = Math.cos(car.yaw);
    pose.position.x = car.x * metersToWorld;
    pose.position.z = car.z * metersToWorld;
    pose.yaw = car.yaw;
    pose.speed = car.vx * sin + car.vz * cos;
    pose.distance = car.rolledM;
    pose.steer = car.steer;
    pose.throttle = car.throttle;
    pose.braking = car.brake;
    pose.time = reducedMotion ? undefined : seconds;
    const shake = reducedMotion
      ? 0
      : MathUtils.clamp(Math.abs(pose.speed) / 65, 0, 1) *
        (Math.sin(seconds * 86) + 0.4 * Math.sin(seconds * 121)) *
        (track.surfaceAt(place) === "road" ? 0.0009 : 0.004);
    pose.roll = MathUtils.clamp(car.leftAccel / 49, -1, 1) * DEGREE + shake * 0.28;
    pose.pitch = MathUtils.clamp(-car.forwardAccel / 45, -0.45, 1) * DEGREE + shake * 0.16;
    pose.heave = -0.014 * Math.min(1, (pose.speed / 92) ** 2) + shake;
    settleOnWheels3D(pose, metersToWorld, (along, across) => {
      const x = car.x + (sin * along + cos * across) / metersToWorld;
      const z = car.z + (cos * along - sin * across) / metersToWorld;
      return track.heightAt(track.project(x, z, place, wheel)) * metersToWorld;
    });
  };

  return {
    fov: CHASE.fov,
    get game() {
      return run?.game;
    },
    surfaceAt: track.surfaceAt,
    /** What only the game shows. */
    closures,
    /** Joins from the poses of the replay; false when the driver is not on the circuit. */
    start: (
      options: GameOptions,
      from: Joining,
      poses: ReadonlyMap<number, ReplayCarPose3D>,
      camera: Vector3,
      target: Vector3,
    ) => {
      const mine = poses.get(options.driver);
      if (!mine || gamePlaceOf(mine, options.driver, from.data, from.timeMs) !== "track")
        return false;
      from = { ...from, wetness: trackWetness(from) };
      const starts = startsOf(poses, from);
      run = {
        game: createGame({
          track,
          options,
          starts,
          wetness: from.wetness,
          rivals: createRivals(track, starts, options.driver, from, metersToWorld),
        }),
        driver: options.driver,
        wetness: from.wetness,
        seconds: 0,
        sinceStats: STATS_SECONDS,
        poses: new Map(),
        turn: createLag(CHASE.turn),
        rise: createLag(CHASE.rise),
        heading: 0,
        from: { position: camera.clone(), target: target.clone() },
      };
      for (const driver of run.game.views.keys()) {
        const pose = poses.get(driver) ?? mine;
        run.poses.set(driver, {
          ...pose,
          position: { ...pose.position },
          wetness: from.wetness,
          pit: undefined,
          settling: false,
          scale: 1,
        });
      }
      closures.visible = true;
      return true;
    },
    stop: () => {
      run = undefined;
      closures.visible = false;
    },
    setInput: (input: GameInput) => run?.game.setInput(input),
    /** Moves the game on and returns every car as it is to be drawn. */
    move: (seconds: number, camera: Vector3): ReadonlyMap<number, ReplayCarPose3D> => {
      if (!run) return new Map();
      run.seconds += seconds;
      run.sinceStats += seconds;
      run.game.update(seconds);
      for (const [driver, view] of run.game.views) {
        const pose = run.poses.get(driver);
        if (!pose) continue;
        drawPose(pose, view, run.seconds);
        pose.cameraDistance = camera.distanceTo(pose.position as Vector3) / metersToWorld;
      }
      return run.poses;
    },
    /** Places the camera behind the player, inside the walls and above the ground. */
    look: (seconds: number, camera: PerspectiveCamera, target: Vector3) => {
      if (!run) return;
      const { car, place } = run.game.player;
      run.heading += shortAngle(car.yaw - run.heading);
      const yaw = run.turn(run.heading, seconds);
      const ground = run.rise(track.heightAt(place), seconds);
      const sin = Math.sin(yaw);
      const cos = Math.cos(yaw);
      let x = car.x - sin * CHASE.behind;
      let z = car.z - cos * CHASE.behind;
      let below = track.project(x, z, place);
      const { left, right } = track.wallsAt(below);
      const inside = MathUtils.clamp(
        below.offsetM,
        right + CAMERA_ROOM.wall,
        left - CAMERA_ROOM.wall,
      );
      if (inside !== below.offsetM) ({ x, z, place: below } = track.pointAt(below.alongM, inside));
      const y = Math.max(ground + CHASE.height, track.heightAt(below) + CAMERA_ROOM.ground);
      camera.position.set(x, y, z).multiplyScalar(metersToWorld);
      target
        .set(car.x + sin * CHASE.ahead, ground + CHASE.aim, car.z + cos * CHASE.ahead)
        .multiplyScalar(metersToWorld);
      // The view widens with speed.
      const pace = reducedMotion ? 0 : MathUtils.clamp(Math.hypot(car.vx, car.vz) / 92, 0, 1);
      camera.fov = MathUtils.lerp(CHASE.fov, CHASE.fastFov, pace * pace);
      if (!reducedMotion && run.seconds < JOIN_SECONDS) {
        const share = MathUtils.smootherstep(run.seconds, 0, JOIN_SECONDS);
        camera.position.lerpVectors(run.from.position, camera.position, share);
        // Look at the car first, then come down to it.
        target.lerpVectors(run.from.target, target, 1 - (1 - share) ** 2);
      }
      camera.lookAt(target);
    },
    /** About ten times a second, else null. */
    takeStats: (): GameStats | null => {
      if (!run || run.sinceStats < STATS_SECONDS) return null;
      run.sinceStats %= STATS_SECONDS;
      return run.game.stats();
    },
  };
};
