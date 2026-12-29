import { clamp } from "../services/carTelemetry.service";
import type { AudioCar } from "./audio.types";

/** Speed in each gear at `TOP_RPM`, m/s: the gearbox of the driving game. */
const GEARS = [27, 38, 48, 58, 68, 78, 88, 98];
export const TOP_RPM = 12_000;
export const IDLE_RPM = 4_200;
const UPSHIFT_RPM = 11_500;
const DOWNSHIFT_RPM = 9_900;
const POWER_PER_KG = 840;

const unit = (value: number) => clamp(value, 0, 1);
const follow = (from: number, to: number, dt: number, seconds: number) =>
  to + (from - to) * Math.exp(-dt / seconds);

/** Slide of the tyres from the car's velocity along itself and to its side, for `AudioCar.slip`. */
export const tyreSlip = (forwards: number, sideways: number) =>
  Math.hypot(forwards, sideways) < 3
    ? 0
    : unit((Math.abs(Math.atan2(sideways, Math.abs(forwards))) - 0.07) / 0.2);

/** What the engine of one car does, worked out from as much as is known. */
export type CarSound = {
  gear: number;
  rpm: number;
  /** 0 to 1. */
  load: number;
  brake: number;
  /** Gear changes so far, and the direction of the last one. */
  shifts: number;
  shiftedUp: boolean;
  speed: number;
  accel: number;
  /** Measured rpm over the expected one, slowly learned. */
  ratio: number;
  sinceShift: number;
  /** Seconds that the telemetry has shown another gear. */
  otherGearS: number;
};

export const rpmAt = (speed: number, gear: number) =>
  (Math.abs(speed) / GEARS[clamp(gear, 1, GEARS.length) - 1]) * TOP_RPM;

/** The gear a driver would be in, holding on to `gear` while it still suits the speed. */
export const gearAt = (speed: number, gear: number) => {
  let next = clamp(gear, 1, GEARS.length);
  while (next < GEARS.length && rpmAt(speed, next) > UPSHIFT_RPM) next++;
  while (next > 1 && rpmAt(speed, next - 1) < DOWNSHIFT_RPM) next--;
  return next;
};

/** Pedals from the push or pull a car needs beyond its drag: positive throttle, negative brake. */
export const pedalsAt = (speed: number, accel: number) => {
  const needed = accel + 0.12 + 0.001 * speed * speed;
  if (needed < 0) return -unit((-needed - 2) / 30);
  return unit(needed / Math.min(14, POWER_PER_KG / Math.max(speed, 9)));
};

export const createCarSound = (car: AudioCar): CarSound => {
  const gear = car.gear !== null && car.gear > 0 ? car.gear : gearAt(car.speed, 1);
  return {
    gear,
    rpm: Math.max(IDLE_RPM, rpmAt(car.speed, gear)),
    load: car.throttle ?? pedalsAt(car.speed, 0),
    brake: car.brake ?? 0,
    shifts: 0,
    shiftedUp: true,
    speed: car.speed,
    accel: 0,
    ratio: 1,
    sinceShift: 9,
    otherGearS: 0,
  };
};

/**
 * Moves one car on by `dt` seconds of race time. Telemetry comes a few times a second, so the
 * rpm follows the smooth speed through the gear, and the samples only correct both.
 */
export const updateCarSound = (sound: CarSound, car: AudioCar, dt: number) => {
  if (dt > 0)
    sound.accel = follow(sound.accel, clamp((car.speed - sound.speed) / dt, -60, 25), dt, 0.15);
  sound.speed = car.speed;
  const told = car.gear !== null && car.gear <= GEARS.length ? car.gear : null;
  let gear = gearAt(car.speed, sound.gear);
  if (told !== null && (car.gearExact || told < 1)) gear = told;
  else if (told !== null && told !== gear && gearAt(car.speed, told) === told) {
    // Several gears suit most speeds. Take the driver's own once it is no late sample.
    sound.otherGearS += dt;
    if (sound.otherGearS > 0.6) gear = told;
  } else sound.otherGearS = 0;
  sound.sinceShift += dt;
  if (gear !== sound.gear) {
    if (gear > 0 && sound.gear > 0) {
      sound.shifts++;
      sound.shiftedUp = gear > sound.gear;
      sound.sinceShift = 0;
    }
    sound.gear = gear;
  }

  let load = car.throttle;
  let brake = car.brake;
  if (load === null || brake === null) {
    const pedals = pedalsAt(car.speed, sound.accel);
    load ??= Math.max(0, pedals);
    brake ??= Math.max(0, -pedals);
  }
  // Interpolated samples smear a lift over half a second; the car itself shows when it brakes.
  if (sound.accel < -9) load = 0;
  sound.load = follow(sound.load, unit(load), dt, 0.035);
  sound.brake = unit(brake);

  // The clutch slips up to walking pace, and a launch holds the revs up.
  const slipping = IDLE_RPM + sound.load * 5_500 * unit(1.4 - Math.abs(car.speed) / 18);
  const expected = gear > 0 ? rpmAt(car.speed, gear) : 0;
  // A sample taken before a gear change belongs to the other gear.
  if (car.rpm !== null && told === gear && expected > IDLE_RPM && sound.sinceShift > 0.7) {
    const measured = clamp(car.rpm / expected, 0.8, 1.2);
    sound.ratio = follow(sound.ratio, measured, dt, 0.8);
  }
  sound.rpm = clamp(Math.max(slipping, expected * sound.ratio), IDLE_RPM, 13_500);
};
