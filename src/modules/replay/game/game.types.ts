import type { RacingLine3D } from "../utils/replayRacingLine3d.util";

/*
 * Frozen contract of the driving game. Units are metres, seconds and radians on the replay's
 * ground plane; only the scene converts to world units.
 *
 * Signs follow the replay: yaw is `atan2(x, z)`, and a positive yaw rate, curvature, wheel angle
 * or offset from the centre line is to the DRIVER'S LEFT. Only `GameInput.steer` is the other
 * way round, as on a gamepad stick.
 */

/** What the player holds down. The game keeps short presses until its next step. */
export type GameInput = {
  /** -1 full left to 1 full right. */
  steer: number;
  /** 0 to 1. */
  throttle: number;
  /** 0 to 1. Once the car stands still, a new press reverses. */
  brake: number;
  /** One gear up (1) or down (-1) per press; only without assists. */
  shift: -1 | 0 | 1;
  /** Puts the car back on the road, once per press. */
  reset: boolean;
  /** Switches the driving assists during the game; without it they stay as they started. */
  assists?: boolean;
};

export const NO_INPUT: GameInput = { steer: 0, throttle: 0, brake: 0, shift: 0, reset: false };

export type CarBody = {
  x: number;
  z: number;
  yaw: number;
  vx: number;
  vz: number;
  yawRate: number;
};

/** A body with what is needed to draw it. */
export type GameCar = CarBody & {
  /** Front wheel angle. */
  steer: number;
  /** 0 to 1. */
  throttle: number;
  /** 0 to 1. */
  brake: number;
  /** Distance rolled by the wheels. */
  rolledM: number;
  /** Smoothed acceleration in m/s², which leans the body. */
  forwardAccel: number;
  leftAccel: number;
};

/** A place on the road ribbon. Pass the last one back in, so that a car stays on its deck. */
export type TrackPlace = {
  segment: number;
  fraction: number;
  /** Distance along the lap, 0 to `lengthM`. */
  alongM: number;
  /** From the centre line, positive to the driver's left. */
  offsetM: number;
  /** Heading of the road. */
  yaw: number;
};

/** Surfaces from the centre outwards. */
export type TrackSurface = "road" | "kerb" | "tarmac" | "gravel" | "grass";

export interface GameTrack {
  lengthM: number;
  /** Half the width between the white lines. */
  halfWidthM: number;
  /** Offsets, headings and curvature by distance along the lap. */
  racingLine: RacingLine3D;
  /**
   * Finds a point on the road, walking on from `previous`. Without it the nearest road is
   * searched, which cannot tell the two decks of a crossing apart. Writes into `out` if given.
   */
  project(x: number, z: number, previous?: TrackPlace, out?: TrackPlace): TrackPlace;
  /** The point at a distance along the lap and beside the centre line. */
  pointAt(alongM: number, offsetM: number): { x: number; z: number; place: TrackPlace };
  surfaceAt(place: TrackPlace): TrackSurface;
  /** The inner faces of both walls, always closed: `right` is negative, `left` positive. */
  wallsAt(place: TrackPlace): { right: number; left: number };
  /** Heading of a wall's face, in race direction. */
  wallYawAt(place: TrackPlace, side: -1 | 1): number;
  /** Height of the ground at a place, with kerbs. */
  heightAt(place: TrackPlace): number;
  /** Rise per metre along the lap. */
  slopeAt(place: TrackPlace): number;
}

/** A car at the moment the game starts. */
export type GameStart = {
  driver: number;
  /** Race position, 1 for the leader. */
  position: number;
  /** Laps begun, 1 on the first. */
  lap: number;
  place: TrackPlace;
  body: CarBody;
};

export type GameOptions = { driver: number; assists: boolean };

/**
 * The other cars. The game calls `step` once per fixed step, before it resolves contacts.
 * Contacts and walls change the bodies in `cars` in place, so a rival must go on from its body
 * as it finds it, and never set a position of its own.
 */
export interface GameRivals {
  step(dt: number, player: CarBody): void;
  /** By driver number, without the player. */
  cars: ReadonlyMap<number, GameCar>;
}

export type GameStats = {
  phase: "countdown" | "racing";
  /** Seconds until the start, 0 while racing. */
  countdownS: number;
  speedKph: number;
  /** -1 in reverse, else 1 to 8. */
  gear: number;
  rpm: number;
  position: number;
  lap: number;
  /** Since the start line, or since joining on the first lap. */
  lapMs: number;
  /** Null until a whole lap has been driven. */
  lastLapMs: number | null;
  bestLapMs: number | null;
  /** Null without a car there. */
  gapAheadS: number | null;
  gapBehindS: number | null;
  /** All four wheels beyond the white line. */
  offTrack: boolean;
  assists: boolean;
  /** Every car on the road in race order, the player's too: its neighbours are the gaps' cars. */
  cars: { driver: number; x: number; z: number; yaw: number }[];
};
