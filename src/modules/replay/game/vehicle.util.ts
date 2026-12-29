import type { CarBody, GameCar, GameInput, TrackSurface } from "./game.types";

const G = 9.81;
const MASS = 878;
const YAW_INERTIA = 1150;
const WHEELBASE = 3.6;
/** From the centre of mass to each axle. */
const FRONT = 1.94;
const REAR = WHEELBASE - FRONT;
const MASS_HEIGHT = 0.3;
/** Newtons per (m/s)². */
const DRAG = 0.9;
const DOWNFORCE = 2.45;
const DOWNFORCE_FRONT = 0.44;

/** Grip of the tyres at the car's own weight; it fades as they are pressed harder. */
const GRIP = 1.88;
const GRIP_FADE = 0.07;
/** The wider rear tyres hold on longer, so the car runs wide before it spins. */
const REAR_GRIP = 1.07;
/** Sideways force against slip angle: `sin(SHAPE * atan(STIFFNESS * slip))`, highest at `PEAK`. */
const STIFFNESS = 17;
const SHAPE = 1.4;
const PEAK = Math.tan(Math.PI / 2 / SHAPE) / STIFFNESS;
/** Below this speed slip is measured against it, so a slow tyre damps movement without ringing. */
const SLOW = 4;

const POWER = 735_000;
const ENGINE_BRAKE = 1800;
const TOP_RPM = 12_000;
/** Speed in each gear at `TOP_RPM`, in m/s. */
const GEARS = [27, 38, 48, 58, 68, 78, 88, 98];
const SHIFT_SECONDS = 0.035;
/** With drag, about 5 g at 300 km/h; below 250 km/h the tyres give less than this. */
const BRAKES = 34_800;
const BRAKES_FRONT = 0.57;
const REVERSE = { force: 5000, speed: 7 };

/** Share of its cornering force that a spinning or locked wheel keeps. */
const LEAST_SIDE = 0.4;
/** Seconds from no throttle to all of it; a key has nothing in between. */
const THROTTLE_SECONDS = 0.2;
/** Share of the grip that traction control lets the engine use. */
const TRACTION = 0.84;

const LOCK = 0.33;
/** The car is held below this speed unless it is driven, so it cannot creep, even on a hill. */
const REST = 0.12;

/** Share of the tyres' grip, and rolling resistance as a share of the weight on them. */
const SURFACES: Record<TrackSurface, { grip: number; resist: number }> = {
  road: { grip: 1, resist: 0.012 },
  kerb: { grip: 0.93, resist: 0.016 },
  tarmac: { grip: 0.96, resist: 0.014 },
  grass: { grip: 0.48, resist: 0.1 },
  gravel: { grip: 0.52, resist: 0.3 },
};
const WET_GRIP = 0.68;

/** What the car stands on during a step. */
export type VehicleGround = {
  /** Share of dry road grip per axle. */
  front: number;
  rear: number;
  resist: number;
  /** Rise per metre in the direction the car points. */
  slope: number;
};

export type Vehicle = GameCar & {
  /** -1 in reverse, else 1 to 8. */
  gear: number;
  rpm: number;
  /** Position of the steering wheel, 1 is full left. */
  wheel: number;
  /** Seconds left of a gear change. */
  shifting: number;
  /** The brake was let go at a standstill, so pressing it again reverses. */
  released: boolean;
};

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
const unit = (value: number) => clamp(value, 0, 1);
const gripScale = (wetness: number) => 1 - (1 - WET_GRIP) * unit(wetness);

const gearFor = (speed: number) => {
  const gear = GEARS.findIndex((top) => speed < top * 0.95);
  return gear < 0 ? GEARS.length : gear + 1;
};

const rpmIn = (speed: number, gear: number) => Math.max(4000, (speed / GEARS[gear - 1]) * TOP_RPM);

export const createVehicle = (body: CarBody): Vehicle => {
  const speed = Math.hypot(body.vx, body.vz);
  const gear = gearFor(speed);
  return {
    ...body,
    steer: 0,
    throttle: 0,
    brake: 0,
    rolledM: 0,
    forwardAccel: 0,
    leftAccel: 0,
    gear,
    rpm: rpmIn(speed, gear),
    wheel: 0,
    shifting: 0,
    released: false,
  };
};

/** Averages the surfaces under the wheels: front pair first, then the rear pair. */
export const readGround = (
  wheels: readonly TrackSurface[],
  slope: number,
  wetness: number,
  out: VehicleGround,
) => {
  const wet = gripScale(wetness);
  const [a, b, c, d] = wheels.map((surface) => SURFACES[surface]);
  out.front = ((a.grip + b.grip) / 2) * wet;
  out.rear = ((c.grip + d.grip) / 2) * wet;
  out.resist = (a.resist + b.resist + c.resist + d.resist) / 4;
  out.slope = slope;
  return out;
};

const axleGrip = (load: number, weight: number, share: number) =>
  GRIP * share * Math.max(0.6, 1 - GRIP_FADE * (load / weight - 1)) * load;

/**
 * Splits an axle's grip between driving or braking and cornering.
 * `side` is the cornering force asked for as a share of the grip, `along` a force in newtons.
 */
const shareGrip = (grip: number, side: number, along: number, assists: boolean) => {
  if (assists) {
    // Traction control and ABS: never spin or lock a wheel, and leave room to steer.
    const room = (along > 0 ? TRACTION : 0.96) * grip * Math.sqrt(1 - 0.9 * side * side);
    const used = clamp(along, -room, room);
    return { along: used, side: side * Math.sqrt(grip * grip - used * used) };
  }
  const asked = Math.abs(along) / Math.max(grip, 1);
  // A locked or spinning wheel slides: less force, and hardly any of it sideways.
  const most = asked > 1 ? Math.max(0.72, 1 - 0.5 * (asked - 1)) : asked;
  const cornering = side * Math.max(LEAST_SIDE, Math.sqrt(Math.max(0, 1 - asked * asked)));
  // What a sliding wheel keeps sideways is not there to brake with.
  const used = Math.min(most, Math.sqrt(1 - cornering * cornering));
  return { along: Math.sign(along) * used * grip, side: cornering * grip };
};

const tyreSide = (sideways: number, forwards: number) =>
  -Math.sin(SHAPE * Math.atan((STIFFNESS * sideways) / Math.max(Math.abs(forwards), SLOW)));

const powerAt = (rpm: number) =>
  rpm > TOP_RPM * 1.02 ? 0 : clamp(0.45 + (0.55 * (rpm - 4000)) / 6200, 0.45, 1);

/** Automatic or manual gears; returns the share of the engine that reaches the wheels. */
const shiftGears = (
  car: Vehicle,
  speed: number,
  shift: GameInput["shift"],
  assists: boolean,
  dt: number,
) => {
  car.shifting = Math.max(0, car.shifting - dt);
  if (car.gear < 1) car.gear = 1;
  let next = car.gear;
  if (!assists) next += shift;
  else if (!car.shifting && rpmIn(speed, car.gear) > TOP_RPM * 0.985) next++;
  else if (!car.shifting && car.gear > 1 && rpmIn(speed, car.gear - 1) < TOP_RPM * 0.87) next--;
  next = clamp(next, 1, GEARS.length);
  // The gearbox refuses a gear that would over-rev the engine.
  if (next !== car.gear && (next > car.gear || rpmIn(speed, next) < TOP_RPM * 1.02)) {
    car.gear = next;
    car.shifting = SHIFT_SECONDS;
  }
  car.rpm = rpmIn(speed, car.gear);
  return car.shifting > 0 ? 0.4 : 1;
};

/** Moves the car by one fixed step. Everything that happens to it is a force or a torque. */
export const stepVehicle = (
  car: Vehicle,
  input: GameInput,
  ground: VehicleGround,
  assists: boolean,
  dt: number,
) => {
  const fx = Math.sin(car.yaw);
  const fz = Math.cos(car.yaw);
  // The left-hand normal is (fz, -fx).
  const forwards = car.vx * fx + car.vz * fz;
  const sideways = car.vx * fz - car.vz * fx;
  const speed = Math.hypot(forwards, sideways);
  const throttle = unit(input.throttle);
  const brake = unit(input.brake);

  // At a standstill a new press of the brake reverses; the throttle then stops the car again.
  if (speed > 2) car.released = false;
  else if (brake < 0.1) car.released = true;
  if (car.gear === -1) {
    if (throttle > 0.1 && forwards > -0.5) car.gear = 1;
  } else if (car.released && brake > 0.1 && throttle < 0.1 && forwards < 0.5) car.gear = -1;
  const reversing = car.gear === -1;
  const pedal = reversing ? brake : throttle;
  car.throttle = Math.min(pedal, car.throttle + dt / THROTTLE_SECONDS);
  car.brake = reversing ? throttle : brake;

  // The grip left over the weight, from the air and from leaning on one axle.
  const air = DOWNFORCE * Math.max(0, forwards) ** 2;
  const weight = MASS * G;
  const lean = (MASS * car.forwardAccel * MASS_HEIGHT) / WHEELBASE;
  const weightFront = (weight * REAR) / WHEELBASE;
  const weightRear = weight - weightFront;
  const loadFront = Math.max(0, weightFront + air * DOWNFORCE_FRONT - lean);
  const loadRear = Math.max(0, weightRear + air * (1 - DOWNFORCE_FRONT) + lean);
  const gripFront = axleGrip(loadFront, weightFront, ground.front);
  const gripRear = axleGrip(loadRear, weightRear, ground.rear * REAR_GRIP);
  const cornering = (gripFront + gripRear) / MASS;

  // Full lock asks for what the tyres can give at this speed, and small inputs for much less.
  const goal = clamp(-input.steer, -1, 1);
  const easing = goal * car.wheel < 0 || Math.abs(goal) < Math.abs(car.wheel) ? 2 : 1;
  const pace = ((5 * easing) / (1 + speed / 28)) * dt;
  car.wheel += clamp(goal - car.wheel, -pace, pace);
  const reach = Math.min(LOCK, (WHEELBASE * cornering) / Math.max(speed * speed, 1) + PEAK);
  let steer = Math.sign(car.wheel) * Math.abs(car.wheel) ** 1.5 * reach;
  const frontSideways = sideways + FRONT * car.yawRate;
  const rearSideways = sideways - REAR * car.yawRate;
  if (assists && forwards > 3) {
    // Steering beyond the best slip angle would only lose grip.
    const path = Math.atan2(frontSideways, forwards);
    steer = clamp(steer, Math.min(path, 0) - PEAK, Math.max(path, 0) + PEAK);
    steer = clamp(steer, -LOCK, LOCK);
  }
  car.steer = steer;

  const drivetrain = reversing
    ? 0
    : shiftGears(car, Math.max(0, forwards), input.shift, assists, dt);
  let drive = 0;
  if (reversing) {
    car.rpm = 5000;
    drive = -REVERSE.force * car.throttle * unit(4 * (1 + forwards / REVERSE.speed));
  } else {
    drive = (car.throttle * drivetrain * POWER * powerAt(car.rpm)) / Math.max(forwards, 9);
    drive -= ENGINE_BRAKE * (1 - car.throttle) * unit(forwards / 12);
  }

  const cos = Math.cos(steer);
  const sin = Math.sin(steer);
  const frontAlong = forwards * cos + frontSideways * sin;
  const frontAcross = frontSideways * cos - forwards * sin;
  // Brakes only ever stop the wheel, so they never push the car the other way.
  const stopping = Math.min(1, (MASS * Math.abs(forwards)) / dt / BRAKES);
  const bite = car.brake * stopping;
  // ABS also shares the brakes out by the grip of each axle.
  const frontShare = assists ? gripFront / (gripFront + gripRear || 1) : BRAKES_FRONT;
  const brakeFront = bite * BRAKES * frontShare;
  const brakeRear = bite * BRAKES * (1 - frontShare);
  const front = shareGrip(
    gripFront,
    tyreSide(frontAcross, frontAlong),
    -Math.sign(frontAlong) * brakeFront,
    assists,
  );
  const rear = shareGrip(
    gripRear,
    tyreSide(rearSideways, forwards),
    drive - Math.sign(forwards) * brakeRear,
    assists,
  );

  // Air and ground hold the car back along its path.
  const hold = (DRAG * speed * speed + ground.resist * (weight + air) * unit(speed)) / (speed || 1);
  const alongForce =
    front.along * cos - front.side * sin + rear.along - hold * forwards - weight * ground.slope;
  const sideForce = front.along * sin + front.side * cos + rear.side - hold * sideways;
  let torque = FRONT * (front.along * sin + front.side * cos) - REAR * rear.side;
  if (assists && forwards > 3) {
    // Stability control turns the car no faster than its wheels and grip can follow.
    const most = (0.95 * cornering) / Math.max(forwards, 1);
    const wanted = clamp(
      (forwards * steer) / (WHEELBASE * (1 + (forwards / 75) ** 2)),
      -most,
      most,
    );
    const limit = 0.22 * gripRear * REAR * unit((forwards - 3) / 8);
    torque += clamp((wanted - car.yawRate) * YAW_INERTIA * 9, -limit, limit);
  }

  const settle = 1 - Math.exp(-dt / 0.07);
  car.forwardAccel += (alongForce / MASS + G * ground.slope - car.forwardAccel) * settle;
  car.leftAccel += (sideForce / MASS - car.leftAccel) * settle;
  car.vx += ((alongForce * fx + sideForce * fz) / MASS) * dt;
  car.vz += ((alongForce * fz - sideForce * fx) / MASS) * dt;
  car.yawRate = clamp(car.yawRate + (torque / YAW_INERTIA) * dt, -8, 8);
  if (car.throttle < 0.02 && Math.hypot(car.vx, car.vz) < REST && Math.abs(car.yawRate) < 0.2) {
    car.vx = car.vz = car.yawRate = car.forwardAccel = car.leftAccel = 0;
  }
  car.x += car.vx * dt;
  car.z += car.vz * dt;
  car.yaw += car.yawRate * dt;
  car.rolledM += (car.vx * fx + car.vz * fz) * dt;
};

/** Single contact patch for the rivals, with the same tyres, aero and engine as the player. */
export const carLimits = {
  grip: (speed: number, wetness: number, surface: TrackSurface = "road") =>
    axleGrip(
      MASS * G + DOWNFORCE * speed * speed,
      MASS * G,
      (gripScale(wetness) * SURFACES[surface].grip * (1 + REAR_GRIP)) / 2,
    ) / MASS,
  drag: (speed: number, surface: TrackSurface = "road") =>
    (DRAG * speed * speed +
      SURFACES[surface].resist * (MASS * G + DOWNFORCE * speed * speed) * unit(speed)) /
    MASS,
  drive: (speed: number, grip: number) =>
    Math.min(TRACTION * grip * 0.62, POWER / (MASS * Math.max(speed, 9))),
  brake: BRAKES / MASS,
  wheelbase: WHEELBASE,
  lock: LOCK,
};
