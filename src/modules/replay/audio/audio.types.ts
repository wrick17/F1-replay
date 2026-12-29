import type { TrackSurface } from "../game/game.types";

/*
 * Frozen contract between the 3D scene and the sound. Units are metres, seconds and radians in
 * the scene's own axes (world units / `metersToWorld`, y up). Yaw is `atan2(x, z)`, as in
 * `game/game.types.ts`. Frames are plain data, so a worker can post them.
 *
 * The comments name where the scene gets each value in the replay (R), the tour (T) and the
 * driving game (G). A tour shows the replay's cars, so only its camera differs.
 */

/** Where the listener is. */
export type AudioCamera = {
  /** RTG: `camera.position / metersToWorld`, after the lift. */
  x: number;
  y: number;
  z: number;
  /** The screen's right-hand direction. RTG: elements 0 and 2 of `camera.matrixWorld`. */
  rightX: number;
  rightZ: number;
  /**
   * Metres per second in the race's own time, never sped up by the playback rate; for Doppler.
   * R: `travel` (the followed car's velocity), zero for a free camera. G: `travel`.
   * T: change of position over real seconds.
   */
  vx: number;
  vy: number;
  vz: number;
  /** Above the ground below it. RTG: `camera.position.y - world.terrainY(x, z)`. */
  heightM: number;
};

export type AudioCar = {
  /** Driver number. */
  id: number;
  /** RTG: `pose.position / metersToWorld`. */
  x: number;
  y: number;
  z: number;
  /** RTG: `pose.yaw`. */
  yaw: number;
  /** Along the car, m/s in race time. RTG: `pose.speed`. */
  speed: number;
  /** R: `pose.gear ?? null`. G: `GameView.car.gear` of the player, null for rivals. -1 is reverse. */
  gear: number | null;
  /**
   * The gear is right to the frame. G: true. R: false, telemetry has two samples a second, so the
   * mixer times the gear changes itself and only learns from the samples.
   */
  gearExact: boolean;
  /**
   * R: rpm of the latest telemetry sample. G: `GameView.car.rpm` of the player, null for rivals.
   * It only corrects the value worked out from speed and gear, so a late one does no harm.
   */
  rpm: number | null;
  /**
   * 0 to 1. G: `pose.throttle`. R: `pose.throttle` when `pose.gear` is known, else null: without
   * telemetry the pose only guesses from acceleration, which reads as no throttle at top speed.
   */
  throttle: number | null;
  /** 0 to 1, by the same rule. RTG: `pose.braking`. */
  brake: number | null;
  /**
   * How far the tyres slide, 0 grips to 1 slides fully. G: `tyreSlip` of the car's
   * velocity. R: 0, it is not recorded.
   */
  slip: number;
  /** Below the car. G: `track.surfaceAt(place)`. R: "road". */
  surface: TrackSurface;
  /** Engine on. R: false in the garage (`pose.pit?.state`) and when the location is stale. G: true. */
  running: boolean;
};

export type AudioContact = {
  /** RTG as for cars; only the game has contacts. */
  x: number;
  y: number;
  z: number;
  /** Speed of the impact, m/s. G: change of the car's velocity within one drawn frame. */
  impact: number;
};

/** What the scene sends about 30 times a second while it draws, and at once after a cut. */
export type AudioFrame = {
  /** Race time. RT: `environment.timeMs / 1000`. G: seconds driven. */
  timeS: number;
  /**
   * The view or the time jumped since the last frame: a seek, or entering or leaving the game or
   * the tour. Jumps that are not flagged are found from the positions and `timeS`.
   */
  cut: boolean;
  camera: AudioCamera;
  /** Every car in the scene at true scale, however far; the mixer chooses. */
  cars: AudioCar[];
  /** Contacts since the last frame. */
  contacts: AudioContact[];
  /** RTG, from `frame.environment`: `rainfall` (0 to 1), `windSpeed` (m/s) and `localHour`. */
  rain: number;
  windSpeed: number;
  localHour: number;
};

/** Sent once, when the scene is ready. */
export type AudioPlace = {
  /** 0 in a city to 1 in the country. `STREET_CIRCUITS_3D` has the circuit ? 0.1 : 1. */
  nature: number;
};

export type ReplaySoundLayer = "engine" | "tyres" | "hum" | "contacts" | "wind" | "rain" | "birds";

/** Lives on the page. Every change fades, so all of it may be called at any time. */
export type ReplayAudioMixer = {
  setMuted: (sounds: ReadonlySet<ReplaySoundLayer>) => void;
  setPlace: (place: AudioPlace) => void;
  push: (frame: AudioFrame) => void;
  /** 0 to 1, as on a slider; the ear's scale is applied inside. */
  setVolume: (volume: number) => void;
  /** Lowers everything while the team radio talks. */
  setDucked: (ducked: boolean) => void;
  /** Engines stop while the race stands still; the place stays, quietly. */
  setPaused: (paused: boolean) => void;
  dispose: () => void;
};
