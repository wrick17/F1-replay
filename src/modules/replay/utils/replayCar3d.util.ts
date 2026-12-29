import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import {
  abs,
  atan,
  attribute,
  cameraProjectionMatrix,
  cameraViewMatrix,
  cameraWorldMatrix,
  clamp,
  cos,
  Discard,
  Fn,
  float,
  fract,
  fwidth,
  interleavedGradientNoise,
  length,
  luminance,
  materialColor,
  materialEmissive,
  max,
  mix,
  modelViewMatrix,
  modelWorldMatrix,
  normalLocal,
  positionGeometry,
  screenCoordinate,
  select,
  sin,
  smoothstep,
  step,
  texture,
  uniform,
  uv,
  varying,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import {
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  DataTexture,
  DoubleSide,
  Group,
  LinearFilter,
  LinearMipmapLinearFilter,
  MathUtils,
  Mesh,
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  type Node,
  type NodeFrame,
  type Object3D,
  PlaneGeometry,
  RepeatWrapping,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
  type Vector3,
  Vector4,
} from "three/webgpu";
import { createReplayCanvas3D } from "./replayCanvas3d.util";

export const REPLAY_CAR_MODEL_URL = "/models/f1-car.glb";
/** Model length in local units; the asset itself is authored in metres. */
export const REPLAY_CAR_LENGTH = 0.118;
export const REPLAY_CAR_LENGTH_METERS = 5.6;
/** Camera distances in metres up to which the near and middle levels are drawn. */
export const REPLAY_CAR_LOD_METERS = [45, 200] as const;
/** Share of the limit a car must cross on either side before its level changes. */
const LOD_MARGIN = 0.05;

const WHEEL_RADIUS = 0.36;
/** Body roll and pitch turn around this height, in metres. */
const ROLL_CENTER = 0.25;
/** Axle positions in metres: x, z, tyre width relative to the front tyre. */
const WHEELS = [
  [0.82, 1.44, 1],
  [-0.82, 1.44, 1],
  [0.755, -2.045, 1.25],
  [-0.755, -2.045, 1.25],
] as const;

const COMPOUNDS: Record<string, string> = {
  SOFT: "#e10b17",
  MEDIUM: "#f5c400",
  HARD: "#e9ebec",
  INTERMEDIATE: "#23a83a",
  WET: "#1266d6",
};
const UNKNOWN_COMPOUND = "#55585c";

const RAIN_LIGHT_HZ = 4;
/** The rain light dims instead of going out, so it still reads when paused between flashes. */
const RAIN_LIGHT_DIM = 0.3;

/**
 * Livery pattern 0 to 3, the same for every car of a team color.
 * 119 keeps teams with similar colors, such as the four blue ones, on different patterns.
 */
export const replayCarLivery = (color: string) => (new Color(color).getHex() % 119) % 4;

export type ReplayCarPose = {
  /** Metres travelled; drives wheel spin and spray. */
  distance: number;
  /** Front-wheel angle in radians, positive to the left. */
  steer: number;
  braking: number;
  compound?: string;
  wetness: number;
  /** Metres between camera and car; picks the level of detail. */
  cameraDistance: number;
  /** Metres per second. */
  speed: number;
  throttle: number;
  /** Radians, positive lifts the left side. */
  roll: number;
  /** Radians, positive dips the nose. */
  pitch: number;
  /** Metres. */
  heave: number;
  /** Replay time in seconds; flashes the rain light and churns the spray. Both hold still without it. */
  time?: number;
};

export type ReplayCarModel3D = {
  length: number;
  createCar(driverNumber: number, color: string, label: string): Group;
  updateCar(car: Group, pose: ReplayCarPose): void;
  /** Turns a place on the sprung body, in metres from the middle of its floor, into a world one. */
  toWorld(car: Group, place: Vector3): Vector3;
  dispose(): void;
};

type CarRig = {
  chassis: Group;
  bodies: Mesh[];
  wheels: Mesh[];
  shadow: Mesh;
  spray: Mesh;
  /** spin, steer, blur, brake glow */
  motion: Vector4;
  /** compound red, green, blue, rain light */
  tyre: Vector4;
  /** driver number, livery pattern */
  state: Vector4;
  /** replay time, distance, speed, spray strength */
  air: Vector4;
  lod: number;
  compound: string | undefined;
};

const shareResource = <T extends { userData: Record<string, unknown> }>(resource: T) => {
  resource.userData.sharedReplayCarResource = true;
  return resource;
};

// Materials are shared between cars, so each car's values are read from its own meshes.
const carValue = (key: "motion" | "tyre" | "state" | "air") =>
  uniform(new Vector4()).onObjectUpdate(
    ({ object }: NodeFrame) => (object as Object3D).userData[key] as Vector4,
  );

const edge = (distance: Node<"float">) =>
  clamp(distance.div(max(fwidth(distance), 0.0005)).add(0.5), 0, 1);

const spinX = (value: Node<"vec3">, angle: Node<"float">) =>
  vec3(
    value.x,
    value.y.mul(cos(angle)).sub(value.z.mul(sin(angle))),
    value.y.mul(sin(angle)).add(value.z.mul(cos(angle))),
  );
const spinY = (value: Node<"vec3">, angle: Node<"float">) =>
  vec3(
    value.x.mul(cos(angle)).add(value.z.mul(sin(angle))),
    value.y,
    value.z.mul(cos(angle)).sub(value.x.mul(sin(angle))),
  );

/** All race numbers 0 to 99 in one sheet, so every car can share one material graph. */
const createNumberSheet = () => {
  const context = createReplayCanvas3D(1280, 640);
  context.fillStyle = "#000000";
  context.fillRect(0, 0, 1280, 640);
  context.fillStyle = "#ffffff";
  context.font = "italic 900 62px 'Arial Black', Arial, sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  for (let number = 0; number < 100; number++) {
    context.fillText(
      String(number),
      (number % 10) * 128 + 62,
      Math.floor(number / 10) * 64 + 34,
      104,
    );
  }
  const sheet = new CanvasTexture(context.canvas);
  sheet.minFilter = LinearMipmapLinearFilter;
  sheet.anisotropy = 8;
  return sheet;
};

// The asset stores sqrt(base colour) + ambient occlusion in `_shade` and
// paint zone, roughness, metalness and part code / 8 in `_part`.
const shade = attribute<"vec4">("_shade", "vec4");
const part = attribute<"vec4">("_part", "vec4");
const baseColor = shade.xyz.mul(shade.xyz);
const partCode = part.w.mul(8);
const isPart = (code: number) => step(abs(partCode.sub(code)), 0.4);
const occlusion = mix(0.5, 1, shade.w);

const createPaintNodes = (sheet: CanvasTexture) => {
  const motion = carValue("motion");
  const tyre = carValue("tyre");
  const state = carValue("state");
  const point = varying(positionGeometry);
  const side = abs(point.x);

  const brightness = luminance(materialColor);
  const primary = max(mix(vec3(brightness), materialColor, 1.22), vec3(0))
    .mul(0.76)
    .add(0.004);
  const dark = primary.mul(0.03).add(0.007);
  const contrast = select(brightness.greaterThan(0.33), vec3(0.012), vec3(0.8));

  const numberAt = (u: Node<"float">, v: Node<"float">, inside: Node<"float">) => {
    const cell = vec2(state.x.mod(10), float(9).sub(state.x.div(10).floor()));
    const local = clamp(vec2(u, v), 0.01, 0.99);
    const mask = step(abs(u.sub(0.5)), 0.49).mul(step(abs(v.sub(0.5)), 0.49));
    return texture(sheet, cell.add(local).div(10)).r.mul(mask).mul(inside);
  };

  const body = Fn(() => {
    const isPattern = (pattern: number) => step(abs(state.y.sub(pattern)), 0.4);
    const rise = point.y.sub(0.4);
    // 0: dark engine cover, 1: side stripe, 2: dark nose, 3: contrasting sidepods.
    const tail = isPattern(0)
      .mul(1)
      .add(isPattern(1).mul(1.8))
      .add(isPattern(2).mul(1.8))
      .add(isPattern(3).mul(1.55));
    const sweep = point.z.add(rise.mul(0.8)).add(tail).negate();
    const noseSweep = point.z.sub(rise.mul(0.9)).sub(1.02);
    const sill = float(0.2).sub(point.y);
    const darkArea = max(max(edge(sweep), edge(sill)), edge(noseSweep).mul(isPattern(2)));
    const line = (distance: Node<"float">) => edge(float(0.022).sub(abs(distance.add(0.05))));
    const pinstripe = max(line(sweep).mul(isPattern(0)), line(noseSweep).mul(isPattern(2))).mul(
      edge(sill.negate()),
    );
    const stripeHeight = point.y.sub(0.47).add(point.z.mul(0.035));
    const stripe = max(
      edge(float(0.04).sub(abs(stripeHeight))),
      edge(float(0.008).sub(abs(stripeHeight.add(0.068)))),
    )
      .mul(isPattern(1))
      .mul(step(0.12, side));
    const sidepod = edge(side.sub(0.3))
      .mul(edge(float(0.6).sub(point.y).add(point.z.mul(0.06))))
      .mul(edge(float(0.8).sub(point.z)))
      .mul(isPattern(3));
    const color = mix(primary, contrast, max(stripe, sidepod)).toVar();
    color.assign(mix(color, dark, darkArea));
    color.assign(mix(color, contrast, pinstripe));
    color.assign(mix(color, contrast, edge(point.z.sub(2.56)).mul(isPattern(2).oneMinus())));
    const nose = numberAt(
      point.x.div(0.28).add(0.5),
      float(1.95).sub(point.z).div(0.24).add(0.5),
      step(0.4, normalLocal.y),
    );
    const cover = numberAt(
      float(-1.03).sub(point.z).mul(point.x.sign()).div(0.4).add(0.5),
      point.y.sub(0.79).div(0.2).add(0.5),
      step(side, 0.17),
    );
    color.assign(mix(color, mix(contrast, vec3(0.8), darkArea), max(nose, cover)));
    const halo = edge(point.y.sub(0.708))
      .mul(step(side, 0.33))
      .mul(step(point.z, 0.85))
      .mul(edge(point.z.add(0.1)));
    color.assign(mix(color, vec3(0.009), halo));
    // Air intakes and the cockpit well are bare carbon inside.
    return color.mul(mix(0.15, 1, smoothstep(0.12, 0.45, shade.w)));
  })();

  const frontWing = (() => {
    const trailing = float(2.3).sub(side.mul(0.43));
    const chord = point.z.sub(trailing).div(float(0.6).sub(side.mul(0.18)));
    return mix(dark, primary, max(edge(float(0.2).sub(chord)), edge(side.sub(0.885))));
  })();
  const rearWing = mix(dark, primary, max(edge(point.y.sub(0.9)), edge(side.sub(0.655))));

  const isBody = step(0.8, part.x);
  const isFrontWing = step(0.5, part.x).sub(isBody);
  const isRearWing = step(0.2, part.x).sub(isBody).sub(isFrontWing);
  const painted = step(0.2, part.x);
  const helmetBand = edge(float(0.03).sub(abs(point.y.sub(0.765)))).mul(isPart(3));

  const color = mix(baseColor, primary, helmetBand)
    .mul(painted.oneMinus())
    .add(body.mul(isBody))
    .add(frontWing.mul(isFrontWing))
    .add(rearWing.mul(isRearWing));

  const steered = Fn(() => {
    const pivot = vec3(positionGeometry.x.sign().mul(WHEELS[0][0]), 0, WHEELS[0][1]);
    const angle = motion.y.mul(isPart(2));
    normalLocal.assign(spinY(normalLocal, angle));
    return spinY(positionGeometry.sub(pivot), angle).add(pivot);
  })();

  const gloss = step(part.y, 0.5).mul(step(part.z, 0.5));
  return {
    colorNode: color.mul(occlusion),
    emissiveNode: materialEmissive
      .mul(isBody)
      .add(vec3(2.6, 0.02, 0.02).mul(isPart(1)).mul(tyre.w)),
    roughnessNode: part.y,
    metalnessNode: mix(part.z, float(0.18), painted),
    clearcoatNode: mix(gloss.mul(0.35), float(1), painted),
    clearcoatRoughnessNode: float(0.06),
    aoNode: shade.w,
    positionNode: steered,
  };
};

const createWheelMaterial = () => {
  const motion = carValue("motion");
  const tyre = carValue("tyre");
  const axle = attribute<"vec3">("axle", "vec3");
  const wheel = positionGeometry.sub(vec3(axle.x, WHEEL_RADIUS, axle.y));
  const local = varying(vec3(wheel.x.mul(axle.x.sign()).div(axle.z), wheel.yz));
  const radius = length(local.yz);
  const angle = atan(local.z, local.y);
  const blur = motion.z;
  const glow = motion.w;

  const isTyre = isPart(4);
  const isDisc = isPart(6);
  const sidewall = step(0.12, abs(local.x)).mul(isTyre);
  const band = edge(float(0.0095).sub(abs(radius.sub(0.2775))));
  // Two arcs per side; at speed they smear into one even, dimmer ring.
  const arcs = mix(edge(abs(sin(angle)).sub(0.42)), float(0.7), blur);
  const marking = band.mul(arcs).mul(sidewall);
  const tread = smoothstep(0.35, 0.36, radius).mul(isTyre);
  const discColor = mix(vec3(0.02), vec3(0.09), smoothstep(0.05, 0.22, radius))
    .add(vec3(0.16).mul(edge(radius.sub(0.225))))
    .add(vec3(0.3).mul(edge(float(0.032).sub(radius))));

  const material = new MeshStandardNodeMaterial({ side: DoubleSide });
  material.colorNode = Fn(() => {
    Discard(
      isDisc
        .greaterThan(0.5)
        .and(max(blur, part.x).lessThanEqual(interleavedGradientNoise(screenCoordinate.xy))),
    );
    const color = mix(baseColor.add(tread.mul(0.034)), discColor, isDisc);
    return mix(color, tyre.xyz, marking).mul(occlusion);
  })();
  material.emissiveNode = vec3(0.5, 0.055, 0.004)
    .mul(glow)
    .mul(isPart(7).add(isDisc.mul(smoothstep(0.18, 0.08, radius)).mul(0.35)));
  material.roughnessNode = mix(part.y, float(0.62), sidewall);
  material.metalnessNode = part.z;
  material.aoNode = shade.w;
  material.positionNode = Fn(() => {
    const steer = motion.y.mul(step(0, axle.y));
    normalLocal.assign(spinY(spinX(normalLocal, motion.x), steer));
    return spinY(spinX(wheel, motion.x), steer).add(vec3(axle.x, WHEEL_RADIUS, axle.y));
  })();
  return shareResource(material);
};

const createShadowMaterial = () => {
  const point = uv().sub(0.5).mul(vec2(3, 6.8));
  const box = (x: number, y: number, halfX: number, halfY: number, soft: number) => {
    const outside = max(
      vec2(abs(abs(point.x).sub(x)).sub(halfX), abs(point.y.sub(y)).sub(halfY)),
      vec2(0),
    );
    return smoothstep(soft, 0, length(outside));
  };
  const material = new MeshBasicNodeMaterial({
    color: 0x000000,
    transparent: true,
    depthWrite: false,
    fog: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -8,
  });
  const floor = box(0, -0.4, 0.45, 1.7, 0.55).mul(0.72);
  const wheels = max(box(0.82, 1.44, 0.13, 0.1, 0.3), box(0.755, -2.045, 0.17, 0.1, 0.3)).mul(0.8);
  const wings = max(box(0, 2.3, 0.7, 0.15, 0.4), box(0, -2.4, 0.5, 0.2, 0.4)).mul(0.4);
  material.opacityNode = max(max(floor, wheels), wings);
  return shareResource(material);
};

const SPRAY_PUFFS = 96;
/** Metres after which the spray cycle repeats. */
const SPRAY_PERIOD = 40;
/** Seconds after which the noise drift repeats. */
const SPRAY_CHURN = 64;

/** Small tiling noise: four octaves of smoothed lattice values. */
const createSprayNoise = () => {
  const size = 128;
  const data = new Uint8Array(size * size * 4);
  const lattice = (x: number, y: number, octave: number) => {
    const value = Math.sin(x * 127.1 + y * 311.7 + octave * 74.7) * 43758.5453;
    return value - Math.floor(value);
  };
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let value = 0;
      for (let octave = 0; octave < 4; octave++) {
        const cells = 4 << octave;
        const u = (x / size) * cells;
        const v = (y / size) * cells;
        const [left, top] = [Math.floor(u), Math.floor(v)];
        const across = MathUtils.smoothstep(u - left, 0, 1);
        const down = MathUtils.smoothstep(v - top, 0, 1);
        const at = (i: number, j: number) => lattice((left + i) % cells, (top + j) % cells, octave);
        value +=
          MathUtils.lerp(
            MathUtils.lerp(at(0, 0), at(1, 0), across),
            MathUtils.lerp(at(0, 1), at(1, 1), across),
            down,
          ) *
          0.533 *
          0.5 ** octave;
      }
      data.fill(value * 255, (y * size + x) * 4, (y * size + x) * 4 + 4);
    }
  }
  const noise = new DataTexture(data, size, size);
  noise.wrapS = noise.wrapT = RepeatWrapping;
  noise.magFilter = LinearFilter;
  noise.minFilter = LinearMipmapLinearFilter;
  noise.generateMipmaps = true;
  noise.needsUpdate = true;
  return noise;
};

const createSprayGeometry = () => {
  const corners: number[] = [];
  const seeds: number[] = [];
  const index: number[] = [];
  for (let puff = 0; puff < SPRAY_PUFFS; puff++) {
    // Low-discrepancy sequences spread the puffs evenly without random numbers.
    // Every other puff lives for 10 m only, which packs the root of the plume.
    const seed = [
      (puff * 0.618034) % 1,
      (puff * 0.754878) % 1,
      [-1, 1, 0][puff % 3],
      puff % 2 ? SPRAY_PERIOD : SPRAY_PERIOD / 4,
    ];
    for (const [x, y] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ]) {
      corners.push(x, y, 0);
      seeds.push(...seed);
    }
    const first = puff * 4;
    index.push(first, first + 1, first + 2, first, first + 2, first + 3);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(new Float32Array(corners), 3));
  geometry.setAttribute("seed", new BufferAttribute(new Float32Array(seeds), 4));
  geometry.setIndex(index);
  return shareResource(geometry);
};

/** A plume from each rear tyre and a fainter one from the diffuser. */
const createSprayMaterial = (noise: DataTexture) => {
  const air = carValue("air");
  // phase, scatter, plume (-1 and 1 tyres, 0 diffuser), life in metres
  const seed = attribute<"vec4">("seed", "vec4");
  const period = seed.w;
  // Puffs stay where the tyres threw them, so distance alone moves them behind the car.
  const behind = fract(seed.x.add(air.y.div(period))).mul(period);
  const rush = smoothstep(8, 75, air.z);
  const age = behind.div(clamp(air.z.mul(0.46), 8, SPRAY_PERIOD));
  const isTyre = abs(seed.z);
  const scatter = seed.y.sub(0.5);

  const width = mix(0.2, 0.95, clamp(age, 0, 1).sqrt());
  const lift = behind.div(-7).exp().oneMinus().mul(rush).mul(seed.y.mul(1.3).add(0.1));
  const center = vec3(
    seed.z.mul(mix(0.755, 0.6, clamp(age, 0, 1))).add(scatter.mul(age.mul(1.5).add(0.25))),
    width
      .mul(0.6)
      .add(0.05)
      .add(lift.mul(mix(0.6, 1, isTyre))),
    behind.negate().sub(mix(3.1, 2.3, isTyre)),
  );

  const worldScale = length(modelWorldMatrix.mul(vec4(1, 0, 0, 0)).xyz);
  const viewCenter = modelViewMatrix.mul(vec4(center, 1));
  // Stretch each puff along the direction of travel as it appears on screen.
  const travel = modelViewMatrix.mul(vec4(0, 0, 1, 0)).xy.div(worldScale);
  const sideways = length(travel);
  const along = travel.add(vec2(0.0001, 0)).normalize();
  const reach = width.mul(sideways.mul(1.7).add(1));
  const offset = along
    .mul(positionGeometry.x.mul(reach))
    .add(vec2(along.y.negate(), along.x).mul(positionGeometry.y.mul(width)));
  const height = varying(center.y.add(cameraWorldMatrix.mul(vec4(offset, 0, 0)).y));
  const corner = varying(positionGeometry.xy);
  const grain = varying(
    vec2(positionGeometry.x.mul(reach).div(5), positionGeometry.y.mul(width).div(1.5))
      .add(vec2(seed.x.mul(7.3), seed.y.mul(5.1)))
      .add(vec2(air.x.mul(0.25), 0)),
  );
  const fade = varying(
    smoothstep(0, 0.8, behind)
      .mul(smoothstep(1, 0.15, age))
      .mul(smoothstep(period, period.mul(0.6), behind))
      .mul(mix(0.45, 1, isTyre))
      // A puff right in front of the camera would only fill the screen.
      .mul(smoothstep(2, 7, viewCenter.z.negate().div(worldScale)))
      .mul(air.w),
  );

  const material = new MeshStandardNodeMaterial({
    color: 0x8e959c,
    roughness: 1,
    transparent: true,
    depthWrite: false,
  });
  material.positionNode = center;
  // Lit from the sky above, whichever way the puff faces.
  material.normalNode = cameraViewMatrix.mul(vec4(0, 1, 0, 0)).xyz;
  material.vertexNode = cameraProjectionMatrix.mul(
    viewCenter.add(vec4(offset.mul(worldScale), 0, 0)),
  );
  const core = clamp(corner.dot(corner).oneMinus(), 0, 1);
  const torn = smoothstep(0.44, 0.7, texture(noise, grain).r.add(core.mul(0.1)));
  material.opacityNode = core
    .mul(torn)
    .mul(smoothstep(0, 0.4, height))
    .mul(mix(0.35, 1, height.div(-0.9).exp()))
    .mul(fade)
    .mul(0.6);
  return shareResource(material);
};

/** Places four copies of the wheel, keeping each axle so the shader can turn it on its own pivot. */
export const createReplayWheelSet = (wheel: BufferGeometry) => {
  const copies = WHEELS.map(([x, z, width]) => {
    const copy = wheel.clone();
    if (x < 0) copy.rotateY(Math.PI);
    copy.scale(width, 1, 1).translate(x, WHEEL_RADIUS, z);
    const axle = new Float32Array(copy.getAttribute("position").count * 3);
    for (let index = 0; index < axle.length; index += 3) axle.set([x, z, width], index);
    copy.setAttribute("axle", new BufferAttribute(axle, 3));
    return copy;
  });
  const set = mergeGeometries(copies);
  for (const copy of copies) copy.dispose();
  if (!set) throw new Error("The car wheels could not be merged");
  return shareResource(set);
};

const createCaption = (driverNumber: number, color: string, label: string) => {
  const context = createReplayCanvas3D(192, 64);
  context.fillStyle = "rgba(7, 11, 17, 0.88)";
  context.fillRect(2, 2, 188, 60);
  context.fillStyle = color;
  context.fillRect(2, 56, 188, 6);
  context.fillStyle = "#ffffff";
  context.font = "700 32px ui-sans-serif, system-ui, sans-serif";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(label.slice(0, 3).toUpperCase(), 96, 30);
  const map = new CanvasTexture(context.canvas);
  map.colorSpace = SRGBColorSpace;
  const caption = new Sprite(
    new SpriteMaterial({ map, transparent: true, depthTest: false, depthWrite: false }),
  );
  caption.position.y = 0.2;
  caption.scale.set(0.5, 0.167, 1);
  caption.renderOrder = 20;
  caption.userData.driverNumber = driverNumber;
  return caption;
};

export async function loadReplayCarModel3D(onReceiving?: () => void): Promise<ReplayCarModel3D> {
  const { scene } = await new GLTFLoader().loadAsync(REPLAY_CAR_MODEL_URL, onReceiving);
  const part3d = (name: string) => {
    const mesh = scene.getObjectByName(name);
    if (!(mesh instanceof Mesh)) throw new Error(`The car model has no ${name} part`);
    (mesh.material as MeshStandardNodeMaterial).dispose();
    return shareResource(mesh.geometry as BufferGeometry);
  };
  const bodyGeometries = [part3d("body-near"), part3d("body-mid"), part3d("car-far")];
  const wheelSources = [part3d("wheel-near"), part3d("wheel-mid")];
  const wheelGeometries = wheelSources.map(createReplayWheelSet);
  for (const source of wheelSources) source.dispose();
  const shadowGeometry = shareResource(new PlaneGeometry(3, 6.8).rotateX(-Math.PI / 2));
  // The plane's V axis points to -Z after the rotation; flip it so +V is the nose.
  const shadowUv = shadowGeometry.getAttribute("uv");
  for (let index = 0; index < shadowUv.count; index++) {
    shadowUv.setY(index, 1 - shadowUv.getY(index));
  }
  const sprayGeometry = createSprayGeometry();
  const numberSheet = createNumberSheet();
  const paintNodes = createPaintNodes(numberSheet);
  const wheelMaterial = createWheelMaterial();
  const shadowMaterial = createShadowMaterial();
  const sprayNoise = createSprayNoise();
  const sprayMaterial = createSprayMaterial(sprayNoise);

  const updateCar = (car: Group, pose: ReplayCarPose) => {
    const rig = car.userData.rig as CarRig;
    const lod = REPLAY_CAR_LOD_METERS.filter(
      (limit, index) =>
        pose.cameraDistance > limit * (rig.lod > index ? 1 - LOD_MARGIN : 1 + LOD_MARGIN),
    ).length;
    rig.lod = lod;
    rig.bodies.forEach((mesh, index) => {
      mesh.visible = index === lod;
    });
    rig.wheels.forEach((mesh, index) => {
      mesh.visible = index === lod;
    });
    rig.shadow.visible = lod < REPLAY_CAR_LOD_METERS.length;

    const speed = Math.abs(pose.speed);
    const blur = Math.min(Math.max((speed - 5) / 14, 0), 1);
    rig.motion.set(
      (pose.distance / WHEEL_RADIUS) % (Math.PI * 2),
      pose.steer,
      blur,
      Math.min(Math.max(pose.braking, 0), 1) * Math.min(speed / 25, 1),
    );
    if (rig.compound !== pose.compound) {
      rig.compound = pose.compound;
      const color = new Color(COMPOUNDS[pose.compound?.toUpperCase() ?? ""] ?? UNKNOWN_COMPOUND);
      rig.tyre.set(color.r, color.g, color.b, 0);
    }
    const wetness = Math.min(Math.max(pose.wetness, 0), 1);
    const flash =
      pose.time === undefined || (pose.time * RAIN_LIGHT_HZ) % 1 < 0.5 ? 1 : RAIN_LIGHT_DIM;
    rig.tyre.w = Math.min(wetness / 0.12, 1) * flash;
    const spray = wetness * Math.min(speed / 45, 1);
    // Whole cycles keep the shader values small enough to stay precise.
    rig.air.set((pose.time ?? 0) % SPRAY_CHURN, pose.distance % SPRAY_PERIOD, speed, spray);
    rig.spray.visible = spray > 0.01 && rig.shadow.visible;

    rig.chassis.rotation.set(pose.pitch, 0, pose.roll);
    rig.chassis.position.set(
      Math.sin(pose.roll) * ROLL_CENTER,
      pose.heave + ROLL_CENTER * (1 - Math.cos(pose.pitch) * Math.cos(pose.roll)),
      -Math.sin(pose.pitch) * ROLL_CENTER,
    );
  };

  return {
    length: REPLAY_CAR_LENGTH,
    createCar(driverNumber, color, label) {
      const car = new Group();
      const bodyMaterial = new MeshPhysicalNodeMaterial({ color, side: DoubleSide });
      Object.assign(bodyMaterial, paintNodes);
      const rig: CarRig = {
        chassis: new Group(),
        bodies: [],
        wheels: [],
        shadow: new Mesh(shadowGeometry, shadowMaterial),
        spray: new Mesh(sprayGeometry, sprayMaterial),
        motion: new Vector4(),
        tyre: new Vector4(),
        state: new Vector4(driverNumber % 100, replayCarLivery(color), 0, 0),
        air: new Vector4(),
        lod: 1,
        compound: undefined,
      };
      const setUp = (mesh: Mesh, solid: boolean) => {
        mesh.castShadow = solid;
        mesh.receiveShadow = solid;
        const { motion, tyre, state, air } = rig;
        Object.assign(mesh.userData, { driverNumber, motion, tyre, state, air });
        return mesh;
      };
      rig.bodies = bodyGeometries.map((geometry) => setUp(new Mesh(geometry, bodyMaterial), true));
      rig.wheels = wheelGeometries.map((geometry) =>
        setUp(new Mesh(geometry, wheelMaterial), true),
      );
      setUp(rig.shadow, false).position.y = 0.012;
      setUp(rig.spray, false).frustumCulled = false;
      rig.spray.raycast = () => {};
      const defaultTyre = new Color(UNKNOWN_COMPOUND);
      rig.tyre.set(defaultTyre.r, defaultTyre.g, defaultTyre.b, 0);

      const model = new Group();
      model.scale.setScalar(REPLAY_CAR_LENGTH / REPLAY_CAR_LENGTH_METERS);
      rig.chassis.add(...rig.bodies);
      model.add(rig.chassis, ...rig.wheels, rig.shadow, rig.spray);
      car.add(model);
      Object.assign(car.userData, { driverNumber, bodyMaterial, rig });
      const caption = createCaption(driverNumber, color, label);
      car.userData.caption = caption;
      car.add(caption);
      updateCar(car, {
        distance: 0,
        steer: 0,
        braking: 0,
        wetness: 0,
        cameraDistance: REPLAY_CAR_LOD_METERS[1],
        speed: 0,
        throttle: 0,
        roll: 0,
        pitch: 0,
        heave: 0,
      });
      return car;
    },
    updateCar,
    toWorld(car, place) {
      const { chassis } = car.userData.rig as CarRig;
      chassis.updateWorldMatrix(true, false);
      return place.applyMatrix4(chassis.matrixWorld);
    },
    dispose() {
      for (const geometry of [
        ...bodyGeometries,
        ...wheelGeometries,
        shadowGeometry,
        sprayGeometry,
      ]) {
        geometry.dispose();
      }
      for (const material of [wheelMaterial, shadowMaterial, sprayMaterial]) material.dispose();
      numberSheet.dispose();
      sprayNoise.dispose();
    },
  };
}
