import {
  attribute,
  cameraPosition,
  cameraViewMatrix,
  cos,
  cross,
  dFdx,
  dFdy,
  float,
  fract,
  fwidth,
  max,
  min,
  mix,
  normalize,
  positionGeometry,
  positionView,
  select,
  sin,
  smoothstep,
  texture,
  uniform,
  varying,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import {
  DataTexture,
  DoubleSide,
  DynamicDrawUsage,
  Float32BufferAttribute,
  InstancedBufferGeometry,
  InstancedInterleavedBuffer,
  InterleavedBufferAttribute,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  MeshStandardNodeMaterial,
  type Node,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
  Vector3,
} from "three/webgpu";
import { mapBounds, mapContainsPoint } from "./circuitMapGeometry.util";
import type { ReplayAtmosphereState3D } from "./replayAtmosphere3d.util";
import type { ReplayCarPose3D } from "./replayCarMotion3d.util";
import type { ReplayPitBay3D } from "./replayPitLane3d.util";
import {
  barrierOffset,
  type ReplayStand3D,
  type ReplayWorldContext3D,
  roadHeight,
} from "./replayWorldContext3d.util";
import { offsetTrackFrame3D, PIT_LANE_3D, pitGarageSlotM } from "./track3d.util";

type FloatNode = Node<"float">;
type Vec3Node = Node<"vec3">;

/** One person or carpet section: place (4), look (4), tint (4). A single buffer keeps WebGPU under 8. */
const STRIDE = 12;
const SEAT_PITCH = 0.55;
const SECTION_SEATS = 32;
const MOTION_PERIOD = 120;
const LIMITS = { near: 40, mid: 540, far: 7000, carpet: 1200, props: 180 };
const NEAR_METRES = 14;
const MID_METRES = 60;
const FAR_METRES = 260;
/** Loose groups have no carpet; past this a person is thinner than a pixel. */
const LOOSE_METRES = 750;
/** A crew member kneels as the fraction rises to 0.9. */
const POSE = { stand: 0, seat: 1, ground: 2, crew: 3 } as const;
/** The fraction after the prop number is the point in a walking stride. */
const PROP = {
  none: 0,
  flag: 1,
  umbrella: 2,
  phone: 3,
  gun: 4,
  tyre: 5,
  jack: 6,
  extinguisher: 7,
} as const;
/** Added to the prop number: working staff, and people a roof keeps dry. */
const STAFF = 8;
const SHELTERED = 16;

const createRandom = (start: number) => {
  let state = start | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
};
const hash2 = (x: number, y: number) => {
  let value = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  value = Math.imul(value ^ (value >>> 13), 1274126177);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967296;
};
/** Smooth noise groups empty seats and fans, so stands never read as even confetti. */
const patches = (x: number, y: number) => {
  const cellX = Math.floor(x),
    cellY = Math.floor(y),
    ease = (value: number) => value * value * (3 - 2 * value),
    blendX = ease(x - cellX),
    blendY = ease(y - cellY);
  const top = hash2(cellX, cellY) * (1 - blendX) + hash2(cellX + 1, cellY) * blendX;
  const bottom = hash2(cellX, cellY + 1) * (1 - blendX) + hash2(cellX + 1, cellY + 1) * blendX;
  return top * (1 - blendY) + bottom * blendY;
};

const TOPS = [
  0x17191d, 0x17191d, 0x22252b, 0x1b2436, 0x1b2436, 0x24324a, 0x34373c, 0x4a4d52, 0x6d7075,
  0x8f9295, 0xc9c8c4, 0xdcdad5, 0xb8ab94, 0x4b5140, 0x3c4a58, 0x57262c, 0x5d7f9c, 0x7b6a55,
];
const BOTTOMS = [0x1a1c21, 0x222a38, 0x2b3a52, 0x3d4e67, 0x3a3a3b, 0x6f6453, 0x9a8d75, 0x14161a];
const SKINS = [0xe3b597, 0xd9a383, 0xc68d68, 0xa87150, 0x7d5038, 0x573726];
const HAIR = [0x14110f, 0x1f1814, 0x33241a, 0x4d3623, 0x7b5c39, 0x8d8780];
const MARSHAL = 0xd9541a;

// [y, half width, half depth, depth offset] rings in metres for a 1.75 m person facing +Z.
/** y, half width, half depth, z offset, and for limbs the x offset and bone. */
type Ring = [number, number, number, number, number?, number?];
const REGION = { top: 0, bottom: 1, skin: 2, hair: 3, shoe: 4, phone: 5, brim: 6 } as const;

/**
 * One body of rounded tubes; bones and clothing are chosen per vertex in the shader. Bones are
 * 0 body, 1 to 2 shoulder to forearm, 3 to 4 hip to shin: a fraction shares a joint's bend.
 */
const createPersonGeometry = (detailed: boolean) => {
  const position: number[] = [],
    normal: number[] = [],
    part: number[] = [],
    index: number[] = [];
  const tube = (
    rings: Ring[],
    sides: number,
    region: number,
    mirror = 0,
    shade: (y: number) => number = () => 1,
  ) => {
    const first = position.length / 3;
    // Few-sided tubes lose width between their corners.
    const grow = sides < 7 ? Math.sqrt(1 / Math.cos(Math.PI / sides)) : 1;
    rings.forEach(([y, halfX, halfZ, z, x = 0, bone = 0], ring) => {
      const before = rings[Math.max(0, ring - 1)],
        after = rings[Math.min(rings.length - 1, ring + 1)];
      const slope = -(after[1] - before[1]) / (after[0] - before[0] || 1e-6);
      for (let side = 0; side < sides; side++) {
        const angle = ((side + 0.5) / sides) * Math.PI * 2;
        const across = Math.sin(angle),
          forward = Math.cos(angle);
        position.push(x * mirror + across * halfX * grow, y, z + forward * halfZ * grow);
        const nx = across / Math.max(halfX, 0.01),
          nz = forward / Math.max(halfZ, 0.01),
          flat = Math.hypot(nx, nz),
          length = Math.hypot(1, slope);
        normal.push(nx / flat / length, slope / length, nz / flat / length);
        part.push(bone, region, mirror, shade(y));
      }
    });
    for (let ring = 0; ring < rings.length - 1; ring++)
      for (let side = 0; side < sides; side++) {
        const a = first + ring * sides + side,
          b = first + ring * sides + ((side + 1) % sides);
        // A ring without width is a point, so half of its triangles would be empty.
        if (rings[ring][1]) index.push(a, b, a + sides);
        if (rings[ring + 1][1]) index.push(b, b + sides, a + sides);
      }
  };
  const level = <T>(near: T, mid: T) => (detailed ? near : mid);
  tube(
    level<Ring[]>(
      [
        [0.84, 0.135, 0.1, -0.01],
        [0.94, 0.168, 0.118, -0.006],
        [1.07, 0.158, 0.112, 0],
        [1.24, 0.178, 0.124, 0.004],
        [1.35, 0.19, 0.114, -0.004],
        [1.42, 0.155, 0.09, -0.012],
        [1.475, 0.066, 0.062, -0.006],
      ],
      [
        [0.86, 0.152, 0.11, -0.008],
        [1.26, 0.184, 0.122, 0.002],
        [1.4, 0.164, 0.096, -0.01],
        [1.48, 0.062, 0.06, -0.006],
      ],
    ),
    level(9, 6),
    REGION.top,
    0,
    torsoShade,
  );
  tube(
    level<Ring[]>(
      [
        [1.45, 0.054, 0.055, -0.004],
        [1.52, 0.052, 0.064, 0.02],
        [1.55, 0.062, 0.078, 0.02],
        [1.6, 0.073, 0.088, 0.014],
        [1.66, 0.076, 0.094, 0.008],
        [1.725, 0.06, 0.076, 0.004],
      ],
      [
        [1.45, 0.052, 0.054, -0.004],
        [1.525, 0.052, 0.068, 0.022],
        [1.6, 0.074, 0.09, 0.013],
        [1.68, 0.074, 0.092, 0.006],
      ],
    ),
    level(9, 6),
    REGION.skin,
    0,
    (y) => (y < 1.5 ? 0.55 : y < 1.53 ? 0.75 : 1),
  );
  // Hair and caps are one shell; it sits back on the skull so the face stays visible.
  tube(
    level<Ring[]>(
      [
        [1.55, 0.062, 0.058, -0.038],
        [1.61, 0.081, 0.074, -0.035],
        [1.675, 0.085, 0.096, -0.008],
        [1.725, 0.074, 0.088, -0.003],
        [1.757, 0.045, 0.055, -0.004],
        [1.772, 0, 0, -0.004],
      ],
      [
        [1.59, 0.08, 0.074, -0.034],
        [1.685, 0.083, 0.099, -0.002],
        [1.738, 0.06, 0.074, -0.003],
        [1.768, 0, 0, -0.004],
      ],
    ),
    level(9, 6),
    REGION.hair,
  );
  for (const side of [-1, 1]) {
    // The arm starts inside the shoulder, so no gap opens when it swings.
    tube(
      level<Ring[]>(
        [
          [0.75, 0, 0, 0.012, 0.222, 2],
          [0.79, 0.026, 0.042, 0.008, 0.222, 2],
          [0.865, 0.025, 0.031, 0, 0.22, 2],
          [1, 0.037, 0.04, 0, 0.216, 2],
          [1.09, 0.042, 0.045, 0, 0.211, 1.8],
          [1.17, 0.044, 0.047, 0, 0.207, 1.2],
          [1.32, 0.052, 0.057, 0, 0.196, 1],
          [1.4, 0.043, 0.052, -0.004, 0.18, 1],
          [1.435, 0, 0, -0.006, 0.155, 1],
        ],
        [
          [0.77, 0.022, 0.034, 0.005, 0.222, 2],
          [1.13, 0.043, 0.046, 0, 0.21, 1.5],
          [1.35, 0.052, 0.058, 0, 0.192, 1],
          [1.435, 0, 0, -0.006, 0.155, 1],
        ],
      ),
      level(6, 4),
      REGION.top,
      side,
      () => 0.94,
    );
    tube(
      level<Ring[]>(
        [
          [0.07, 0.04, 0.047, -0.01, 0.09, 4],
          [0.3, 0.054, 0.062, -0.012, 0.09, 4],
          [0.43, 0.054, 0.06, 0, 0.09, 3.85],
          [0.53, 0.062, 0.068, 0, 0.09, 3.15],
          [0.72, 0.075, 0.083, 0, 0.09, 3],
          [0.92, 0.086, 0.1, -0.005, 0.086, 3],
        ],
        [
          [0.06, 0.044, 0.05, -0.01, 0.09, 4],
          [0.48, 0.06, 0.066, 0, 0.09, 3.5],
          [0.92, 0.086, 0.098, -0.005, 0.086, 3],
        ],
      ),
      level(6, 4),
      REGION.bottom,
      side,
      legShade,
    );
    tube(
      level<Ring[]>(
        [
          [0, 0.044, 0.125, 0.045, 0.092, 4],
          [0.045, 0.046, 0.122, 0.042, 0.092, 4],
          [0.075, 0.039, 0.075, 0.012, 0.092, 4],
          [0.115, 0.038, 0.048, -0.008, 0.092, 4],
        ],
        [
          [0, 0.044, 0.12, 0.04, 0.092, 4],
          [0.095, 0.034, 0.05, -0.004, 0.092, 4],
        ],
      ),
      level(6, 4),
      REGION.shoe,
      side,
      (y) => 0.6 + y * 3,
    );
  }
  const push = (x: number, y: number, z: number, n: number[], p: number[]) => {
    position.push(x, y, z);
    normal.push(...n);
    part.push(...p);
    return position.length / 3 - 1;
  };
  if (detailed) {
    const nose = [0, REGION.skin, 0, 1];
    const bridge = push(0, 1.645, 0.1, [0, 0.2, 0.98], nose),
      left = push(-0.015, 1.592, 0.099, [-0.8, 0, 0.6], nose),
      right = push(0.015, 1.592, 0.099, [0.8, 0, 0.6], nose),
      tip = push(0, 1.6, 0.121, [0, 0, 1], nose);
    index.push(bridge, left, tip, bridge, tip, right, left, right, tip);
  }
  const brim = [0, REGION.brim, 0, 0.8];
  const peak = [
    [-0.07, 1.682, 0.066],
    [0.07, 1.682, 0.066],
    [-0.048, 1.664, 0.17],
    [0.048, 1.664, 0.17],
  ].map(([x, y, z]) => push(x, y, z, [x * 4, 0.95, 0.2], brim));
  index.push(peak[0], peak[2], peak[1], peak[1], peak[2], peak[3]);
  const screen = [2, REGION.phone, -1, 1];
  const phone = [
    [-0.04, 0.74],
    [0.04, 0.74],
    [-0.04, 0.9],
    [0.04, 0.9],
  ].map(([x, y]) => push(-0.222 + x, y, 0.045, [0, 0, 1], screen));
  index.push(phone[0], phone[1], phone[2], phone[1], phone[3], phone[2]);
  return { position, normal, part, index };
};
/** Bodies shade each other towards the seats; every level of detail darkens the same way. */
const torsoShade = (y: number) => 0.55 + Math.min(0.45, Math.max(0, (y - 0.88) * 1.1));
const legShade = (y: number) => (y > 0.48 ? 0.95 - (y - 0.48) * 0.6 : 0.42 + y * 1.1);

/** Part 0 is a flag on its pole, part 1 an umbrella; both start at the holder's hand. */
const CANOPY_SIDES = 12;
const createPropGeometry = () => {
  const position: number[] = [],
    normal: number[] = [],
    part: number[] = [],
    index: number[] = [];
  const push = (kind: number, solid: number, x: number, y: number, z: number, n: number[]) => {
    position.push(x, y, z);
    normal.push(...n);
    part.push(kind, solid);
    return position.length / 3 - 1;
  };
  for (const [kind, low, high, radius] of [
    [0, -0.25, 1.35, 0.011],
    [1, -0.12, 0.78, 0.009],
  ]) {
    const first = position.length / 3;
    for (const y of [low, high])
      for (let side = 0; side < 3; side++) {
        const angle = (side / 3) * Math.PI * 2;
        const n = [Math.sin(angle), 0, Math.cos(angle)];
        push(kind, 1, n[0] * radius, y, n[2] * radius, n);
      }
    for (let side = 0; side < 3; side++) {
      const next = (side + 1) % 3;
      index.push(first + side, first + next, first + 3 + side);
      index.push(first + next, first + 3 + next, first + 3 + side);
    }
  }
  const columns = 6;
  const cloth = position.length / 3;
  for (let column = 0; column <= columns; column++)
    for (const y of [0.72, 1.32]) push(0, 0, (column / columns) * 0.9, y, 0, [0, 0, 1]);
  for (let column = 0; column < columns; column++) {
    const a = cloth + column * 2;
    index.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }
  const canopy = position.length / 3;
  push(1, 0, 0, 0.8, 0, [0, 1, 0]);
  for (const [radius, y] of [
    [0.28, 0.74],
    [0.5, 0.58],
  ])
    for (let side = 0; side < CANOPY_SIDES; side++) {
      const angle = (side / CANOPY_SIDES) * Math.PI * 2;
      const n = new Vector3(Math.sin(angle) * radius, 0.42, Math.cos(angle) * radius).normalize();
      push(1, 0, Math.sin(angle) * radius, y, Math.cos(angle) * radius, n.toArray());
    }
  for (let side = 0; side < CANOPY_SIDES; side++) {
    const a = canopy + 1 + side,
      b = canopy + 1 + ((side + 1) % CANOPY_SIDES);
    index.push(canopy, a, b, a, a + CANOPY_SIDES, b, b, a + CANOPY_SIDES, b + CANOPY_SIDES);
  }
  return { position, normal, part, index };
};

/** A mesh whose instance buffer is refilled only when the coarse level of detail changes. */
const createLayer = (
  shape: { position: number[]; normal?: number[]; part?: number[]; index: number[] },
  partSize: number,
  capacity: number,
  material: MeshStandardNodeMaterial,
) => {
  const geometry = new InstancedBufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(shape.position, 3));
  if (shape.normal) geometry.setAttribute("normal", new Float32BufferAttribute(shape.normal, 3));
  if (shape.part) geometry.setAttribute("part", new Float32BufferAttribute(shape.part, partSize));
  geometry.setIndex(shape.index);
  const data = new Float32Array(Math.max(1, capacity) * STRIDE);
  const buffer = new InstancedInterleavedBuffer(data, STRIDE, 1);
  buffer.setUsage(DynamicDrawUsage);
  geometry.setAttribute("place", new InterleavedBufferAttribute(buffer, 4, 0));
  geometry.setAttribute("look", new InterleavedBufferAttribute(buffer, 4, 4));
  geometry.setAttribute("tint", new InterleavedBufferAttribute(buffer, 4, 8));
  geometry.instanceCount = 0;
  const mesh = new Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.visible = false;
  mesh.receiveShadow = true;
  let count = 0;
  return {
    mesh,
    capacity,
    begin() {
      count = 0;
    },
    free: () => capacity - count,
    /** Returns the first slot used, or -1 when the layer is full. */
    add(source: Float32Array, start: number, length = 1) {
      const taken = Math.min(length, capacity - count);
      if (taken <= 0) return -1;
      data.set(source.subarray(start * STRIDE, (start + taken) * STRIDE), count * STRIDE);
      count += taken;
      return count - taken;
    },
    /** Rewrites one instance in place. */
    patch(source: Float32Array, start: number, slot: number) {
      data.set(source.subarray(start * STRIDE, (start + 1) * STRIDE), slot * STRIDE);
      // Ranges pile up while nothing is drawn; one full range replaces them.
      if (buffer.updateRanges.length > 256) {
        buffer.clearUpdateRanges();
        buffer.addUpdateRange(0, count * STRIDE);
      } else buffer.addUpdateRange(slot * STRIDE, STRIDE);
      buffer.needsUpdate = true;
    },
    end() {
      geometry.instanceCount = count;
      mesh.visible = count > 0;
      if (!count) return;
      buffer.clearUpdateRanges();
      buffer.addUpdateRange(0, count * STRIDE);
      buffer.needsUpdate = true;
    },
  };
};

const createCrowdMaterials = (metersToWorld: number, seats: DataTexture) => {
  const uniforms = {
    time: uniform(0),
    motion: uniform(1),
    wetness: uniform(0),
    night: uniform(0),
  };
  const place = attribute<"vec4">("place", "vec4");
  const look = attribute<"vec4">("look", "vec4");
  const tint = attribute<"vec4">("tint", "vec4");
  const unpack = (packed: FloatNode) =>
    vec3(packed.div(65536).floor(), packed.div(256).floor().mod(256), packed.mod(256))
      .div(255)
      .pow(vec3(2.2));
  const seedOf = (scale: number) => fract(look.y.mul(scale));
  /** Whole cycles per period keep motion exact when the replay clock wraps. */
  const wave = (seed: FloatNode, slow: number, fast: number) =>
    sin(
      uniforms.time
        .mul(mix(float(slow), float(fast), seed).mul(MOTION_PERIOD).floor())
        .div(MOTION_PERIOD)
        .add(seed.mul(7.3))
        .mul(Math.PI * 2),
    );
  const staff = look.w.mod(SHELTERED).greaterThan(STAFF - 0.5);
  const prop = look.w.mod(STAFF).floor();
  const crew = look.x.greaterThan(POSE.crew - 0.5);
  const kneel = look.x.sub(POSE.crew).div(0.9).clamp(0, 1);
  const onGround = look.x.greaterThan(1.5).and(crew.not());
  const seated = look.x.greaterThan(0.5).and(crew.not());
  const capped = fract(look.x).greaterThan(0.1).and(crew.not());
  const isProp = (kind: number) => prop.sub(kind).abs().lessThan(0.5);
  const sheltered = look.w.greaterThan(SHELTERED - 0.5);
  const raining = uniforms.wetness.greaterThan(0.02).and(sheltered.not());
  const poncho = raining.and(staff.not()).and(seedOf(31.7).lessThan(0.32));
  const hipHeight = select(
    onGround,
    float(0.13),
    select(seated, float(0.5), select(crew, kneel.mul(-0.44).add(0.92), float(0.92))),
  );
  const drop = float(0.92).sub(hipHeight);
  // Cheers travel along a stand as slow waves rather than flickering person by person.
  const cheer = smoothstep(
    0.82,
    1,
    sin(
      uniforms.time
        .mul((Math.PI * 2 * 9) / MOTION_PERIOD)
        .add(place.x.add(place.z.mul(0.7)).div(metersToWorld).mul(0.045)),
    ),
  )
    .mul(uniforms.motion)
    .mul(select(staff, 0, 1));
  /** Rotation about the shoulder axis; positive swings a hanging limb forward. */
  const swing = (value: Vec3Node, angle: FloatNode, y: FloatNode | number, z = 0) => {
    const c = cos(angle),
      s = sin(angle),
      dy = value.y.sub(y),
      dz = value.z.sub(z);
    return vec3(value.x, dy.mul(c).add(dz.mul(s)).add(y), dz.mul(c).sub(dy.mul(s)).add(z));
  };
  const toWorld = (local: Vec3Node) => {
    const c = cos(place.w),
      s = sin(place.w);
    return vec3(local.x.mul(c).add(local.z.mul(s)), local.y, local.z.mul(c).sub(local.x.mul(s)));
  };
  const toView = (normal: Vec3Node) =>
    normalize(varying(cameraViewMatrix.mul(vec4(normal, 0)).xyz));
  const rainDark = mix(
    float(1),
    float(0.72),
    uniforms.wetness.min(1).mul(select(sheltered, float(0), float(1))),
  );

  const rainwear = mix(vec3(0.5, 0.57, 0.6), unpack(tint.x), step2(seedOf(53.3), 0.6));

  const person = new MeshStandardNodeMaterial({ roughness: 0.88, metalness: 0 });
  {
    const part = attribute<"vec4">("part", "vec4");
    const isRegion = (region: number) => part.y.sub(region).abs().lessThan(0.5);
    const isLeg = part.x.greaterThan(2.5);
    const isArm = part.x.greaterThan(0.5).and(isLeg.not());
    const style = seedOf(17.3);
    const holding = isProp(PROP.flag)
      .or(isProp(PROP.umbrella).and(raining))
      .and(part.z.lessThan(0));
    const phoning = isProp(PROP.phone).and(part.z.lessThan(0));
    const excited = cheer.mul(smoothstep(0.55, 0.62, style));
    const clap = wave(seedOf(5.1), 1.4, 2.2).mul(uniforms.motion);
    const restLift = select(
      style.lessThan(0.4),
      select(seated, float(0.36), float(0.06)),
      select(style.lessThan(0.62), float(0.22), select(seated, float(0.5), float(0.12))),
    );
    const restBend = select(
      style.lessThan(0.4),
      select(seated, float(0.72), float(0.2)),
      select(style.lessThan(0.62), float(1.5), select(seated, float(0.6), float(0.35))),
    );
    // The two arms never match exactly.
    const uneven = seedOf(29.3).sub(0.5).mul(0.3).mul(part.z);
    // Crews swing their limbs as they run and reach forward with a tool.
    const stride = sin(fract(look.w).mul(Math.PI * 4)).mul(select(crew, float(1), float(0)));
    const step = stride.mul(part.z);
    const tool = crew.and(prop.greaterThan(PROP.phone + 0.5));
    const crewLift = select(
      tool,
      select(isProp(PROP.jack), float(0.45), select(isProp(PROP.extinguisher), float(0.05), 0.72)),
      step.mul(-0.6).add(kneel.mul(0.7)).add(0.08),
    );
    const crewBend = select(
      tool,
      select(isProp(PROP.tyre), float(0.6), float(0.22)),
      stride.abs().mul(0.9).add(0.3),
    );
    const lift = select(
      crew,
      crewLift,
      select(
        holding,
        float(0.5),
        select(
          phoning,
          float(1.05),
          mix(restLift.add(uneven), float(2.45).add(clap.mul(0.2)), excited),
        ),
      ),
    );
    const bend = select(
      crew,
      crewBend,
      select(
        holding,
        float(1.7),
        select(
          phoning,
          float(1.35),
          mix(restBend.sub(uneven), float(0.45).add(clap.mul(0.25)), excited),
        ),
      ),
    );
    const leading = part.z.greaterThan(0);
    const crewThigh = mix(step.mul(0.6), select(leading, float(1.45), float(0.05)), kneel);
    const crewShin = mix(
      step.mul(0.6).sub(stride.abs().mul(select(step.lessThan(0), float(0.8), float(0.2)))),
      select(leading, float(0), float(-1.5)),
      kneel,
    );
    const thigh = select(
      crew,
      crewThigh,
      select(
        onGround,
        float(2.25),
        select(seated, float(1.5), seedOf(3.7).sub(0.5).mul(0.12).mul(part.z)),
      ),
    );
    const shin = select(
      crew,
      crewShin,
      select(onGround, float(0.58), select(seated, seedOf(9.1).mul(0.24).sub(0.3), float(0))),
    );
    const lean = select(
      crew,
      kneel
        .mul(0.22)
        .add(stride.abs().mul(0.14))
        .add(select(isProp(PROP.jack), 0.2, 0.03)),
      select(seated, float(0.1), float(0.02)).add(seedOf(13.9).sub(0.4).mul(0.16)),
    ).add(wave(seedOf(7.7), 0.12, 0.3).mul(0.025).mul(uniforms.motion));
    const pose = (source: Vec3Node, asNormal: boolean) => {
      const pivot = (value: number) => (asNormal ? 0 : value);
      const inward = select(
        isArm.and(bend.greaterThan(1)),
        positionGeometry.y.sub(1.13).mul(-0.62).max(0),
        float(0),
      );
      const forearm = swing(source, bend.mul(part.x.sub(1).clamp(0, 1)), pivot(1.13));
      const arm = swing(
        asNormal ? forearm : forearm.sub(vec3(part.z.mul(inward), 0, 0)),
        lift,
        pivot(1.4),
      );
      const lower = swing(source, shin.sub(thigh).mul(part.x.sub(3).clamp(0, 1)), pivot(0.48));
      const leg = swing(lower, thigh, pivot(0.92));
      return select(isLeg, leg, swing(select(isArm, arm, source), lean.negate(), pivot(0.92)));
    };
    const longHair = capped.not().and(staff.not()).and(seedOf(71.3).lessThan(0.38));
    const isHair = isRegion(REGION.hair);
    const isHead = isHair.or(isRegion(REGION.skin)).or(isRegion(REGION.brim));
    // Ponchos hang as a bell from the shoulders and hide the arms and lap.
    const bell = select(
      poncho.and(isRegion(REGION.top)).and(isArm.not()),
      smoothstep(1.46, 0.9, positionGeometry.y).mul(0.75).add(1.12),
      float(1),
    );
    const build = seedOf(23.1).mul(0.27).add(0.9);
    const belly = smoothstep(0.22, 0, positionGeometry.y.sub(1.08).abs())
      .mul(build.sub(0.98).max(0))
      .mul(select(isRegion(REGION.top).and(isArm.not()), float(1.6), float(0)));
    const girth = select(
      isHead.or(isRegion(REGION.shoe)),
      float(1),
      build.mul(select(longHair, float(0.92), float(1))),
    );
    // Hair is cut short, full or long; a cap keeps its own shape.
    const onFace = isRegion(REGION.skin).and(positionGeometry.y.greaterThan(1.54));
    const volume = select(
      crew,
      select(isHair, float(1.3), select(onFace, float(1.2), float(1))),
      select(isHair.and(capped.not()).and(staff.not()), seedOf(37.9).mul(0.13).add(0.97), float(1)),
    );
    const hairDrop = select(
      longHair.and(isHair).and(positionGeometry.y.lessThan(1.62)),
      seedOf(67.1).mul(0.09).add(0.06),
      float(0),
    );
    const raised = select(
      isHair,
      positionGeometry.y
        .sub(1.68)
        .max(0)
        .mul(volume.sub(1).mul(select(crew, 0.3, 2.5))),
      0,
    );
    const shaped = vec3(
      positionGeometry.x.mul(bell).mul(volume).mul(girth),
      positionGeometry.y.sub(hairDrop).add(raised),
      positionGeometry.z.mul(bell.add(belly)).mul(volume).mul(girth),
    );
    const shown = select(
      isRegion(REGION.phone)
        .and(isProp(PROP.phone).not())
        .or(isRegion(REGION.brim).and(capped.not())),
      float(0),
      float(1),
    );
    person.positionNode = place.xyz.add(
      toWorld(pose(shaped, false).sub(vec3(0, drop, 0)))
        .mul(look.z)
        .mul(shown)
        .mul(metersToWorld),
    );
    const skin = unpack(tint.z);
    const bareArms = seedOf(41.3).greaterThan(0.45).and(staff.not()).and(raining.not());
    const bareShins = seedOf(43.9).greaterThan(0.72).and(staff.not()).and(raining.not());
    const clothing = select(
      isRegion(REGION.top),
      unpack(tint.x),
      select(
        isRegion(REGION.bottom),
        unpack(tint.y),
        select(
          isRegion(REGION.skin),
          select(crew.and(onFace), unpack(tint.w), skin),
          select(
            isHair.or(isRegion(REGION.brim)),
            unpack(tint.w),
            select(
              isRegion(REGION.shoe),
              mix(vec3(0.03), vec3(0.42), step2(seedOf(59.9), 0.62)),
              vec3(0.01),
            ),
          ),
        ),
      ),
    );
    const cover = isRegion(REGION.top)
      .or(isHair)
      .or(isLeg.and(part.x.lessThan(3.6)));
    const dressed = varying(
      vec4(
        select(poncho.and(cover), rainwear, clothing).mul(part.w).mul(rainDark),
        select(crew, float(2), select(capped.or(staff), float(1), float(0))),
      ),
    );
    // Skin shows below this height, so hems stay sharp on a mesh with few vertices.
    const hem = select(
      isArm,
      select(bareArms, seedOf(47.7).mul(0.1).add(1.14), float(0.865)),
      select(isLeg.and(isRegion(REGION.bottom)).and(bareShins), float(0.5), float(-1)),
    );
    const flesh = varying(vec4(skin.mul(part.w).mul(rainDark), hem));
    // Faces and clothes are drawn on the body in its rest pose, metres from the floor.
    const spot = varying(vec4(positionGeometry, part.y));
    const habit = varying(
      vec4(
        seedOf(83.1),
        // Marshals wear a badge and crews a contrasting yoke instead of a random print.
        select(staff, select(crew, float(0.65), float(0.4)), seedOf(89.9)),
        select(crew, float(0.2), seedOf(97.3)),
        select(poncho.or(isArm), float(0), float(1)),
      ),
    );
    const onRegion = (region: number) =>
      select(spot.w.sub(region).abs().lessThan(0.5), float(1), float(0));
    const box = (x: FloatNode, y: number, halfX: number, halfY: number) =>
      smoothstep(halfX, halfX * 0.8, x.abs()).mul(
        smoothstep(halfY, halfY * 0.8, spot.y.sub(y).abs()),
      );
    /** A soft oval on the front of the body. */
    const dab = (x: FloatNode, y: number, halfX: number, halfY: number, soft = 0.5) =>
      smoothstep(1, 1 - soft, vec2(x.div(halfX), spot.y.sub(y).div(halfY)).length());
    const onSkin = onRegion(REGION.skin);
    const isFace = step2(spot.z, 0.04).mul(onSkin).mul(step2(spot.y, 1.5));
    const cloth = onRegion(REGION.top).add(onRegion(REGION.bottom));
    const fromMiddle = spot.x.abs();

    // Folds gather at the waist, elbows and knees and pull diagonally over the chest.
    const seedA = habit.x.mul(20),
      seedB = habit.y.mul(20);
    const ridge = (value: FloatNode) => sin(value).mul(0.5).add(0.5).pow(2);
    const gather = smoothstep(0.17, 0.02, spot.y.sub(0.97).abs())
      .add(smoothstep(0.13, 0.02, spot.y.sub(1.13).abs()).mul(0.7))
      .add(smoothstep(0.16, 0.02, spot.y.sub(0.48).abs()))
      .add(0.25);
    const across = ridge(
      spot.y
        .mul(34)
        .add(sin(spot.x.mul(15).add(seedA)).mul(1.5))
        .add(spot.z.mul(12))
        .add(seedB),
    );
    const slanted = ridge(
      spot.x
        .mul(24)
        .add(spot.y.mul(habit.z.sub(0.5).mul(34)))
        .add(sin(spot.y.mul(14).add(seedB)).mul(1.4))
        .add(seedA),
    );
    const visible = smoothstep(0.02, 0.005, fwidth(spot.y).max(fwidth(spot.x)));
    const isSkin = max(onSkin, step2(flesh.w.sub(spot.y), 0).mul(cloth));
    const fold = across
      .mul(gather)
      .mul(0.65)
      .add(slanted.mul(0.35))
      .mul(cloth)
      .mul(isSkin.oneMinus())
      .mul(visible);
    const strands = sin(
      spot.x
        .mul(170)
        .add(sin(spot.y.mul(26).add(seedA)).mul(3))
        .add(spot.z.mul(90)),
    )
      .mul(onRegion(REGION.hair))
      .mul(dressed.w.oneMinus().max(0))
      .mul(visible);
    const relief = fold.mul(0.02).add(strands.mul(0.0007));
    // Bump from screen derivatives, in metres.
    const smooth = toView(toWorld(pose(attribute<"vec3">("normal", "vec3"), true)));
    const surface = positionView.div(metersToWorld);
    const acrossX = dFdx(surface),
      acrossY = dFdy(surface);
    const r1 = cross(acrossY, smooth),
      r2 = cross(smooth, acrossX);
    const area = acrossX.dot(r1);
    const gradient = r1
      .mul(dFdx(relief))
      .add(r2.mul(dFdy(relief)))
      .mul(area.sign());
    person.normalNode = normalize(area.abs().max(1e-12).mul(smooth).sub(gradient));

    // Clothes: jackets with a zip, open jackets, stripes, chest logos and shoulder yokes.
    const chest = onRegion(REGION.top).mul(habit.w);
    const front = chest.mul(step2(spot.z, 0));
    const kind = habit.y;
    const between = (low: number, high: number) =>
      step2(kind, low).mul(step2(kind, high).oneMinus());
    const base = dressed.xyz;
    const accent = mix(vec3(0.62), vec3(0.03), step2(base.dot(vec3(0.34)), 0.16));
    const jacket = between(0.72, 1.01);
    const opened = jacket.mul(step2(kind, 0.86));
    const inner = smoothstep(0.004, -0.004, fromMiddle.sub(spot.y.sub(0.98).mul(0.17))).mul(
      step2(spot.y, 0.98),
    );
    const zip = box(spot.x, 1.18, 0.007, 0.29).mul(jacket).mul(opened.oneMinus()).mul(0.55);
    const stripes = between(0.5, 0.6).mul(
      smoothstep(0.35, 0.55, fract(spot.y.mul(11)).sub(0.5).abs().mul(2)),
    );
    const logo = between(0.12, 0.3)
      .mul(front)
      .mul(
        mix(
          box(spot.x, 1.27, 0.09, 0.02),
          dab(spot.x, 1.25, 0.07, 0.058, 0.15).mul(box(spot.x, 1.25, 0.08, 0.011).oneMinus()),
          step2(habit.z, 0.5),
        ),
      );
    const badge = between(0.3, 0.5)
      .mul(front)
      .mul(box(spot.x.sub(0.075), 1.3, 0.022, 0.014));
    const yoke = between(0.6, 0.72).mul(smoothstep(1.3, 1.31, spot.y));
    const collar = smoothstep(1.438, 1.446, spot.y).mul(onRegion(REGION.top)).mul(habit.w);
    const printed = max(stripes.mul(chest), max(logo, max(badge, yoke.mul(chest)))).mul(0.75);
    const sleeve = mix(
      mix(base, accent.mul(base.add(0.35).min(1)), printed),
      accent.mul(0.7),
      opened.mul(inner).mul(front),
    );
    const worn = sleeve
      .mul(zip.mul(front).oneMinus())
      .mul(mix(float(1), float(0.72), collar))
      // The armpit and the edge of the body fall into shade.
      .mul(smoothstep(0.2, 0.13, fromMiddle).mul(0.22).add(0.78).max(chest.oneMinus()))
      .mul(fold.mul(0.3).add(0.88));

    // Faces: soft sockets, brows, a mouth, stubble or a beard, and two dark lenses for some.
    const eye = fromMiddle.sub(0.031);
    const glasses = step2(habit.x, 0.66).mul(
      step2(uniforms.wetness.max(uniforms.night), 0.3).oneMinus(),
    );
    const lens = dab(fromMiddle.sub(0.034), 1.638, 0.029, 0.019, 0.3).max(
      box(spot.x, 1.645, 0.05, 0.0035).mul(0.7),
    );
    const socket = dab(eye, 1.637, 0.024, 0.017, 0.95).mul(0.48);
    const iris = dab(eye, 1.635, 0.011, 0.0065).mul(0.9);
    const brow = dab(eye, 1.657, 0.021, 0.006).mul(0.5);
    const mouth = dab(spot.x, 1.561, 0.024, 0.0065).mul(0.42);
    const jaw = smoothstep(1.585, 1.55, spot.y.sub(fromMiddle.mul(0.5)));
    const beard = jaw
      .mul(step2(habit.z, 0.7))
      .mul(step2(fract(habit.z.mul(7)), 0.35))
      .mul(0.62);
    const shadowed = socket.max(iris).max(brow).mul(glasses.oneMinus()).max(mouth).max(beard);
    const hairline = smoothstep(1.7, 1.706, spot.y.sub(sin(spot.x.mul(60).add(seedA)).mul(0.004)));
    const scalp = onSkin
      .mul(step2(spot.y, 1.55))
      .mul(smoothstep(0.02, 0.012, spot.z).max(hairline));
    const under = dressed.w
      .min(1)
      .mul(isFace)
      .mul(smoothstep(1.62, 1.68, spot.y))
      .mul(0.45);
    const bare = flesh.xyz;
    const face = mix(bare, bare.mul(vec3(0.32, 0.24, 0.22)), shadowed.mul(isFace))
      .mul(mix(vec3(1), vec3(1.1, 0.9, 0.86), dab(fromMiddle.sub(0.045), 1.597, 0.03, 0.022, 0.9)))
      .mul(under.oneMinus());
    const helmeted = step2(dressed.w, 1.5);
    const uncovered = mix(
      mix(face, vec3(0.022, 0.02, 0.022), lens.mul(glasses).mul(isFace).mul(0.93)),
      vec3(0.028, 0.02, 0.015),
      scalp,
    );
    // A full helmet: painted shell with a dark visor.
    const visor = smoothstep(0.037, 0.033, spot.y.sub(1.642).abs()).mul(step2(spot.z, 0.02));
    const seen = mix(
      uncovered,
      mix(mix(bare, base, step2(spot.y, 1.53)), vec3(0.012, 0.014, 0.018), visor),
      helmeted,
    );
    // Cap panels and hair strands break up the smooth shell.
    const crown = base.mul(
      mix(
        strands.mul(0.16).add(0.95),
        smoothstep(0.004, 0.001, fromMiddle).mul(-0.3).add(1),
        dressed.w.min(1),
      ),
    );
    const isHairSpot = onRegion(REGION.hair);
    person.colorNode = mix(
      mix(mix(base, worn, cloth), crown, isHairSpot),
      mix(bare, seen, onSkin),
      isSkin,
    );
    person.roughnessNode = mix(float(0.88), float(0.55), isSkin.max(isHairSpot.mul(0.6))).sub(
      lens
        .mul(glasses)
        .mul(isFace)
        .mul(0.35)
        .max(helmeted.mul(isHairSpot.max(isFace)).mul(0.3)),
    );
    person.emissiveNode = vec3(1.6, 1.75, 2).mul(uniforms.night).mul(onRegion(REGION.phone));
  }

  const distant = new MeshStandardNodeMaterial({ roughness: 0.85, metalness: 0, alphaTest: 0.5 });
  {
    const toCamera = normalize(cameraPosition.sub(place.xyz));
    const right = normalize(cross(vec3(0, 1, 0), toCamera));
    const up = cross(toCamera, right);
    const steep = toCamera.y.clamp(0, 1);
    const foreshortened = steep.mul(steep).oneMinus().sqrt().add(steep.mul(0.24));
    const hasProp = isProp(PROP.flag).or(isProp(PROP.umbrella).and(raining));
    const width = select(hasProp, float(2), float(0.72));
    const height = select(hasProp, float(2.9), float(2.05)).sub(drop);
    const shape = vec2(positionGeometry.x.mul(width), positionGeometry.y.mul(height));
    distant.positionNode = place.xyz.add(
      right
        .mul(shape.x)
        .add(up.mul(shape.y.mul(foreshortened)))
        // Clear the seat and the person behind, who share this depth when seen from above.
        .add(toCamera.mul(0.3))
        .mul(look.z)
        .mul(metersToWorld),
    );
    const hasCap = select(capped, float(1), float(0));
    const bareArms = seedOf(41.3).greaterThan(0.45).and(staff.not()).and(raining.not());
    // WebGPU allows 16 varyings including the lighting's own, so scalars travel packed.
    const packed = varying(
      vec4(shape, drop, select(seedOf(17.3).greaterThan(0.62), cheer, float(0))),
    );
    const traits = varying(
      vec4(
        wave(seedOf(7.7), 0.12, 0.3).mul(0.012).mul(uniforms.motion),
        toCamera.dot(toWorld(vec3(0, 0, 1))),
        wave(seedOf(3.3), 0.7, 1.1).mul(uniforms.motion),
        select(isProp(PROP.umbrella).and(raining.not()), float(0), prop),
      ),
    );
    const top = varying(
      vec4(select(poncho, rainwear, unpack(tint.x)), select(bareArms, float(1), float(0))),
    );
    const bottom = varying(vec4(unpack(tint.y), seedOf(23.1).mul(0.27).add(0.9)));
    const skin = varying(vec4(unpack(tint.z), seedOf(17.3)));
    const cap = varying(vec4(select(poncho, rainwear, unpack(tint.w)), hasCap));
    const banner = varying(
      vec4(
        select(isProp(PROP.flag).or(seedOf(61.7).greaterThan(0.7)), unpack(tint.x), vec3(0.018)),
        select(poncho.or(staff), float(0), seedOf(89.9)),
      ),
    );
    const p = packed.xy,
      lower = packed.z,
      arms = packed.w;
    const headX = traits.x,
      facing = traits.y,
      flutter = traits.z;
    const carries = (kind: number) =>
      select(traits.w.sub(kind).abs().lessThan(0.5), float(1), float(0));
    const tall = vec2(p.x, p.y.add(lower));
    // Bodies are broader seen from the front than from the side.
    const body = vec2(
      p.x.div(mix(float(0.74), float(1), facing.abs())).div(bottom.w.mul(0.95)),
      tall.y,
    );
    const across = body.x.abs();
    const pixel = max(fwidth(p.x), 0.0001);
    const cover = (distance: FloatNode) => smoothstep(pixel.mul(0.5), pixel.mul(-0.5), distance);
    const oval = (x: FloatNode | number, y: FloatNode | number, rx: number, ry: number) =>
      vec2(tall.x.sub(x).div(rx), tall.y.sub(y).div(ry)).length().sub(1).mul(Math.min(rx, ry));
    /** Distance to a line with round ends, and how far along it the nearest point is. */
    const limb = (x1: FloatNode, y1: FloatNode, x2: FloatNode, y2: FloatNode) => {
      const along = vec2(x2.sub(x1), y2.sub(y1)),
        from = vec2(across.sub(x1), body.y.sub(y1));
      const t = from.dot(along).div(along.dot(along)).clamp(0, 1);
      return { t, distance: from.sub(along.mul(t)).length() };
    };
    const sitting = step2(lower, 0.1);
    // Shoulders slope into the neck and taper to the waist.
    const halfWidth = mix(float(0.155), float(0.19), smoothstep(0.98, 1.28, body.y)).mul(
      mix(float(1), float(0.3), smoothstep(1.36, 1.49, body.y)),
    );
    const torso = max(across.sub(halfWidth), max(body.y.sub(1.5), float(0.86).sub(body.y)));
    const neck = max(tall.x.abs().sub(0.05), tall.y.sub(1.54).abs().sub(0.07));
    const legs = max(across.sub(0.085).abs().sub(0.07), max(body.y.sub(0.95), lower.sub(body.y)));
    const knees = vec2(across.sub(0.095), body.y.sub(0.93))
      .length()
      .sub(0.082)
      .add(sitting.oneMinus());
    const crossed = smoothstep(0.38, 0.4, skin.w).mul(smoothstep(0.64, 0.62, skin.w));
    const elbowY = mix(float(1.12), float(1.56), arms);
    const upperArm = limb(float(0.188), float(1.37), float(0.222), elbowY);
    const forearm = limb(
      float(0.222),
      elbowY,
      mix(mix(float(0.2), float(0.05), crossed), float(0.24), arms),
      mix(mix(mix(float(0.86), float(0.98), sitting), float(1.14), crossed), float(1.84), arms),
    );
    const arm = min(upperArm.distance.sub(0.052), forearm.distance.sub(0.038));
    const head = oval(headX, 1.612, 0.077, 0.112);
    const crown = oval(headX, 1.678, 0.086, 0.092);
    const skull = min(head, crown);
    const flagShown = carries(PROP.flag);
    const umbrellaShown = carries(PROP.umbrella);
    const flag = max(
      tall.x.sub(0.62).abs().sub(0.4),
      tall.y
        .sub(2.32)
        .sub(tall.x.mul(6).add(flutter.mul(3)).sin().mul(0.05))
        .abs()
        .sub(0.29),
    );
    const umbrella = max(oval(0.12, 1.92, 0.52, 0.26), float(1.88).sub(tall.y));
    const phone = oval(-0.12, 1.5, 0.05, 0.05).sub(pixel.mul(0.35));
    const phoneShown = carries(PROP.phone).mul(uniforms.night);
    const accessory = max(cover(flag).mul(flagShown), cover(umbrella).mul(umbrellaShown));
    // Never thinner than a pixel, so distant heads do not blink on and off.
    const slack = pixel.mul(0.25);
    const figure = cover(torso.min(legs).min(knees).min(neck).min(skull).min(arm).sub(slack));
    distant.opacityNode = max(figure, accessory);
    const onArm = cover(arm).mul(step2(skull, 0));
    const onKnee = cover(knees);
    const hand = max(top.w, smoothstep(0.86, 0.9, forearm.t)).mul(
      step2(upperArm.distance.sub(0.014), forearm.distance),
    );
    const shade = (from: FloatNode) => from.sub(0.88).mul(1.1).clamp(0, 0.45).add(0.55);
    // Arms and knees cast a soft dark edge on what lies behind them.
    const behind = smoothstep(0, 0.045, arm).mul(0.45).add(0.55);
    // The boldest prints of the near bodies: stripes, a yoke, an open jacket.
    const kind = banner.w;
    const accent = mix(vec3(0.62), vec3(0.03), step2(top.xyz.dot(vec3(0.34)), 0.16));
    const between = (low: number, high: number) =>
      step2(kind, low).mul(step2(kind, high).oneMinus());
    const print = between(0.5, 0.6)
      .mul(smoothstep(0.35, 0.55, fract(body.y.mul(11)).sub(0.5).abs().mul(2)))
      .max(between(0.6, 0.72).mul(step2(body.y, 1.3)))
      .mul(0.75)
      .max(
        between(0.86, 1.01)
          .mul(step2(facing, 0.3))
          .mul(step2(body.y.sub(0.98).mul(0.17).sub(across), 0))
          .mul(0.9),
      );
    const shirt = mix(top.xyz, accent.mul(top.xyz.add(0.35).min(1)), print);
    const trunk = mix(
      bottom.xyz.mul(body.y.mul(0.5).add(0.25)),
      shirt.mul(shade(body.y)),
      step2(body.y, 0.93),
    )
      .mul(behind)
      .mul(
        smoothstep(0.03, 0, across)
          .mul(smoothstep(0.92, 0.84, body.y))
          .mul(0.6)
          .oneMinus(),
      );
    const limbs = mix(
      mix(trunk, bottom.xyz.mul(0.72), onKnee),
      mix(top.xyz, skin.xyz, hand).mul(0.9),
      onArm,
    );
    // From behind the head is all hair; from the front it ends above the brow.
    const hairEdge = mix(float(1.53), float(1.69), smoothstep(-0.25, 0.4, facing));
    const temple = tall.x.sub(headX).abs().sub(0.062).max(0).mul(3);
    const onHair = max(step2(tall.y, hairEdge.sub(temple)), step2(head, 0));
    const eyes = smoothstep(0.022, 0.006, tall.y.sub(1.637).abs())
      .mul(smoothstep(0.066, 0.05, tall.x.sub(headX).abs()))
      .mul(smoothstep(0.35, 0.7, facing))
      .mul(0.4);
    const peakShade = cap.w.mul(smoothstep(1.62, 1.68, tall.y)).mul(0.4);
    const faceColor = skin.xyz.mul(eyes.max(peakShade).oneMinus());
    const headColor = mix(faceColor, cap.xyz, onHair);
    const throat = step2(body.y, 1.47).mul(step2(skull, 0)).mul(onArm.oneMinus());
    const figureColor = mix(mix(limbs, skin.xyz.mul(0.6), throat), headColor, cover(skull));
    distant.colorNode = mix(figureColor.mul(0.94), banner.xyz, accessory).mul(varying(rainDark));
    distant.emissiveNode = vec3(1.6, 1.75, 2).mul(cover(phone)).mul(phoneShown);
    // Light the card like the upright rounded body it stands for, not like a tilted plane.
    const upright = cameraViewMatrix.mul(vec4(0, 1, 0, 0)).xyz;
    const outward = normalize(cross(vec3(1, 0, 0), upright));
    const onHead = cover(skull);
    const turn = mix(
      mix(body.x.div(0.24), across.sub(0.205).div(0.05).mul(body.x.sign()), onArm.mul(0.6)),
      tall.x.sub(headX).div(0.088),
      onHead,
    ).clamp(-0.94, 0.94);
    const tilt = mix(
      smoothstep(1.3, 1.46, body.y).mul(1.1).add(onKnee.mul(0.9)),
      tall.y.sub(1.62).div(0.1).clamp(-0.5, 1.3),
      onHead,
    );
    distant.normalNode = normalize(
      vec3(1, 0, 0)
        .mul(turn)
        .add(outward.mul(turn.mul(turn).oneMinus().sqrt()))
        .add(upright.mul(tilt)),
    );
  }

  const carpet = new MeshStandardNodeMaterial({ roughness: 0.95, metalness: 0, side: DoubleSide });
  {
    // look: length, depth, rise, rows; tint: texture origin and size.
    const depth = positionGeometry.x,
      along = positionGeometry.z;
    carpet.positionNode = place.xyz.add(
      toWorld(vec3(depth.mul(look.y), depth.mul(look.z).add(0.95), along.sub(0.5).mul(look.x))).mul(
        metersToWorld,
      ),
    );
    const slope = look.z.div(look.y.max(0.1));
    carpet.normalNode = toView(normalize(toWorld(vec3(slope.mul(-1).sub(0.35), 1, 0))));
    const coordinate = varying(tint.xy.add(vec2(along, depth).mul(tint.zw)));
    const cell = varying(vec2(along.mul(look.x).div(SEAT_PITCH), depth.mul(look.w)));
    const average = texture(seats, coordinate).rgb;
    const local = fract(cell).sub(0.5);
    const detail = smoothstep(0.7, 0.2, max(fwidth(cell.x), fwidth(cell.y)));
    const gaps = smoothstep(0.52, 0.3, local.mul(vec2(1, 0.9)).length())
      .mul(0.75)
      .add(0.42);
    const heads = smoothstep(0.2, 0.12, local.sub(vec2(0, 0.08)).length());
    carpet.colorNode = average
      .mul(mix(float(0.74), mix(gaps, float(0.5), heads.mul(0.5)), detail))
      .mul(rainDark);
    // A sparse sparkle of phones; averages out before it can shimmer.
    carpet.emissiveNode = vec3(0.9, 1, 1.15)
      .mul(heads)
      .mul(detail)
      .mul(uniforms.night)
      .mul(select(hashCell(cell).greaterThan(0.965), float(1), float(0)));
  }

  const props = new MeshStandardNodeMaterial({ roughness: 0.8, metalness: 0, side: DoubleSide });
  {
    const part = attribute<"vec2">("part", "vec2");
    const flag = isProp(PROP.flag);
    const shown = select(
      part.x.lessThan(0.5),
      select(flag, float(1), float(0)),
      select(flag.or(prop.lessThan(1.5)), float(0), float(1)),
    );
    const cloth = part.x.lessThan(0.5).and(part.y.lessThan(0.5));
    const phase = positionGeometry.x
      .mul(7)
      .sub(
        uniforms.time
          .mul(seedOf(3.3).mul(0.5).add(1.1).mul(MOTION_PERIOD).floor())
          .div(MOTION_PERIOD)
          .mul(Math.PI * 2),
      )
      .add(look.y.mul(20));
    const reach = positionGeometry.x.mul(select(cloth, float(1), float(0)));
    const rippled = positionGeometry.add(
      vec3(0, reach.mul(-0.12), sin(phase).mul(reach).mul(0.13)),
    );
    const tilt = wave(seedOf(11.9), 0.25, 0.5).mul(uniforms.motion);
    const roll = select(
      flag,
      tilt.mul(0.3).sub(0.1),
      tilt.mul(0.04).add(seedOf(5.9).sub(0.5).mul(0.2)),
    );
    const pitch = select(flag, tilt.mul(0.12).add(0.1), float(0.1));
    const rotate = (value: Vec3Node) => {
      const c = cos(roll),
        s = sin(roll);
      return swing(
        vec3(value.x.mul(c).sub(value.y.mul(s)), value.x.mul(s).add(value.y.mul(c)), value.z),
        pitch.negate(),
        0,
      );
    };
    const hand = vec3(-0.12, float(1.32).sub(drop), 0.37);
    // Pit tools reuse the umbrella: its canopy becomes a wheel, a gun body or a bottle.
    const tool = prop.greaterThan(PROP.phone + 0.5);
    const tyre = isProp(PROP.tyre),
      jack = isProp(PROP.jack),
      bottle = isProp(PROP.extinguisher);
    const n = attribute<"vec3">("normal", "vec3");
    const isPole = part.y.greaterThan(0.5);
    const spoke = vec2(positionGeometry.x, positionGeometry.z);
    const rim = smoothstep(0.02, 0.2, spoke.length());
    const around = spoke.div(spoke.length().max(0.001)).mul(rim);
    const rear = select(positionGeometry.y.lessThan(0.66), float(1), float(0));
    const far = select(positionGeometry.y.greaterThan(0), float(1), float(0));
    const pole = select(
      jack,
      mix(vec3(0, 0.98, 0.36), vec3(0, 0.1, 1.12), far).add(
        vec3(n.x, n.z.mul(0.64), n.z.mul(0.77)).mul(0.035),
      ),
      mix(vec3(0, 1.02, 0.4), vec3(0, 0.8, 0.76), far).add(vec3(n.x, n.z, 0).mul(0.045)),
    );
    const drum = select(
      tyre,
      vec3(
        around.x.mul(0.36),
        around.y.mul(0.36).add(1).sub(kneel.mul(0.17)),
        rear.mul(-0.3).add(0.72),
      ),
      select(
        bottle,
        vec3(around.x.mul(0.08).sub(0.24), rear.mul(-0.42).add(0.84), around.y.mul(0.08).add(0.06)),
        vec3(around.x.mul(0.075), around.y.mul(0.075).add(1.02), rear.mul(-0.2).add(0.5)),
      ),
    );
    const toolShown = select(
      isPole,
      select(tyre.or(bottle), float(0), float(1)),
      select(jack, float(0), float(1)),
    );
    const toolSpot = select(isPole, pole, drum)
      .sub(vec3(0, drop, 0))
      .mul(toolShown);
    const toolNormal = select(
      isPole,
      vec3(n.x, n.z, 0.1),
      select(
        bottle,
        vec3(around.x, rim.oneMinus().add(0.2), around.y),
        vec3(around, rear.oneMinus().mul(0.8)),
      ),
    );
    props.positionNode = place.xyz.add(
      toWorld(select(tool, toolSpot, rotate(rippled).add(hand)))
        .mul(look.z)
        .mul(shown)
        .mul(metersToWorld),
    );
    const bent = select(cloth, normalize(vec3(cos(phase).mul(-0.8), 0.15, 1)), n);
    props.normalNode = toView(toWorld(select(tool, normalize(toolNormal), rotate(bent))));
    const top = unpack(tint.x);
    const canopy = select(seedOf(61.7).greaterThan(0.7), top, vec3(0.018));
    const toolColor = select(bottle, vec3(0.42, 0.012, 0.01), select(isPole, vec3(0.05), top));
    const paint = varying(
      vec4(
        select(tool, toolColor, select(isPole, vec3(0.32), select(flag, top, canopy))).mul(
          rainDark,
        ),
        select(tyre, rim, float(-1)),
      ),
    );
    // A slick on a dark rim with the coloured band on its side wall.
    const band = smoothstep(0.03, 0.02, paint.w.sub(0.84).abs());
    const wheel = mix(
      mix(vec3(0.012), vec3(0.09), step2(paint.w, 0.62).oneMinus()),
      vec3(0.75, 0.5, 0.01),
      band,
    ).add(step2(paint.w, 0.14).oneMinus().mul(0.25));
    props.colorNode = select(paint.w.greaterThan(-0.5), wheel, paint.xyz);
  }
  return { uniforms, person, distant, carpet, props };
};
const step2 = (value: FloatNode, edge: FloatNode | number) =>
  select(value.greaterThan(edge), float(1), float(0));
const hashCell = (cell: Node<"vec2">) =>
  fract(sin(cell.floor().dot(vec2(12.9898, 78.233))).mul(43758.5453));

type Chunk = {
  start: number;
  count: number;
  x: number;
  y: number;
  z: number;
  radius: number;
  carpet: number;
};

/** One car in the pits, as car motion reports it. */
type PitCar = NonNullable<ReplayCarPose3D["pit"]>;
/** Metres ahead of the car's centre and beside it, positive towards the garages. */
type Spot = { along: number; beside: number };
type CrewRole = {
  work: Spot;
  before: Spot;
  after: Spot;
  /** Radians from the car's heading, positive towards the garages. */
  facing: number;
  kneel: number;
  tool: number;
  duty?: "remove" | "fit";
};
/** Most needed first: a narrow bay has room for fewer people. */
const CREW_ROLES: CrewRole[] = [];
const addCrewRole = (
  side: number,
  along: number,
  reach: number,
  kneel: number,
  tool: number,
  duty?: "remove" | "fit",
) => {
  // Before a stop the lane side stays clear of the car's curve into the box.
  const waiting = { along, beside: side > 0 ? 2.15 : -2.6 };
  CREW_ROLES.push({
    work: { along, beside: side * reach },
    before: waiting,
    after: waiting,
    facing: (-side * Math.PI) / 2,
    kneel,
    tool,
    duty,
  });
};
for (const side of [1, -1])
  for (const axle of [1.44, -2.05]) {
    addCrewRole(side, axle, 1.62, 1, PROP.gun);
    addCrewRole(side, axle + (axle > 0 ? -0.72 : 0.72), 1.5, 0.55, PROP.none, "remove");
    addCrewRole(side, axle + (axle > 0 ? 0.72 : -0.72), 1.5, 0.55, PROP.none, "fit");
  }
CREW_ROLES.push(
  {
    work: { along: 3.8, beside: 0 },
    before: { along: 4.5, beside: 0 },
    after: { along: 3.6, beside: 2.3 },
    facing: Math.PI,
    kneel: 0,
    tool: PROP.jack,
  },
  {
    work: { along: -3.75, beside: 0 },
    before: { along: -3.8, beside: 2.3 },
    after: { along: -3.8, beside: 2.3 },
    facing: 0,
    kneel: 0,
    tool: PROP.jack,
  },
);
for (const side of [1, -1]) addCrewRole(side, 2.85, 1.3, 0.75, PROP.gun);
for (const side of [1, -1]) addCrewRole(side, -0.3, 1.35, 0.25, PROP.none);
/** Crew members who stay at the garage door. */
const CREW_SPARE = 2;
const ease = (value: number) => {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
};
const between = (from: number, to: number, t: number) => from + (to - from) * t;
const turnTo = (from: number, to: number, t: number) =>
  from + Math.atan2(Math.sin(to - from), Math.cos(to - from)) * t;

export function* createReplayCrowd3D(context: ReplayWorldContext3D) {
  const {
    scene,
    metersToWorld,
    surroundings,
    teamColors,
    trackSamples,
    pitBays,
    overlapsMappedBuilding,
    overlapsMappedRoad,
  } = context;
  // The terrain module swaps the sampler in after the context is made.
  const terrainY = (x: number, z: number) => context.terrainY(x, z);
  const random = createRandom(0x51ce);
  const metre = metersToWorld;
  const teams = teamColors.length
    ? teamColors.map((c) => Number.parseInt(c.slice(1), 16))
    : [0xb92d36];
  const pick = (values: number[]) => values[Math.floor(random() * values.length)];
  const GROUPS = 170;
  const capacity =
    context.stands.reduce((sum, s) => sum + s.rows * Math.ceil(s.lengthM / SEAT_PITCH), 0) +
    12 * GROUPS * 15 +
    context.marshalPosts.length * 2 +
    pitBays.length * (CREW_ROLES.length + CREW_SPARE + 4);
  const people = new Float32Array(capacity * STRIDE);
  let size = 0;
  const chunks: Chunk[] = [];
  const carpets: number[] = [];

  const addPerson = (
    x: number,
    y: number,
    z: number,
    yaw: number,
    pose: number,
    kind: number,
    top: number,
    bottom: number,
    hair: number,
  ) => {
    const skin = SKINS[Math.floor(random() ** 1.5 * SKINS.length)];
    const person = [
      x,
      y,
      z,
      yaw,
      pose,
      random(),
      0.93 + random() * 0.11,
      kind,
      top,
      bottom,
      skin,
      hair,
    ];
    for (let i = 0; i < STRIDE; i++) people[size * STRIDE + i] = person[i];
    size++;
  };
  /** Team shirts fade, come in dark and white editions, or are only a cap over plain clothes. */
  const fade = (color: number, amount: number) =>
    [16, 8, 0].reduce(
      (sum, shift) => sum + (Math.round(((color >> shift) & 255) * amount) << shift),
      0,
    );
  const merchandise = (team: number) => {
    const roll = random();
    if (roll < 0.22) return 0x1b1e24;
    if (roll < 0.36) return 0xd6d5d0;
    return fade(team, 0.6 + random() * 0.32);
  };
  /** Most people wear dark or neutral clothes; `fan` is the chance of the local team colour. */
  const addSpectator = (
    x: number,
    y: number,
    z: number,
    yaw: number,
    pose: number,
    fan: number,
    team: number,
    propsAllowed: boolean,
    umbrellaAllowed: boolean,
  ) => {
    const isFan = random() < fan;
    const roll = random();
    const kind =
      propsAllowed && isFan && roll < 0.04
        ? PROP.flag
        : umbrellaAllowed && roll < 0.5
          ? PROP.umbrella
          : roll > 0.93
            ? PROP.phone
            : PROP.none;
    const top = !isFan ? pick(TOPS) : kind === PROP.flag ? team : merchandise(team);
    const capped = random() < (isFan ? 0.6 : 0.28);
    const hair = capped ? (isFan ? team : pick(TOPS)) : pick(HAIR);
    // The fraction marks a cap, which gets a brim.
    addPerson(x, y, z, yaw, pose + (capped ? 0.25 : 0), kind, top, pick(BOTTOMS), hair);
    return top;
  };
  const closeChunk = (start: number, carpet = -1) => {
    const count = size - start;
    if (count <= 0) return;
    const low = new Vector3(Infinity, Infinity, Infinity),
      high = low.clone().negate(),
      point = new Vector3();
    for (let i = start; i < start + count; i++) {
      point.fromArray(people, i * STRIDE);
      low.min(point);
      high.max(point);
    }
    const middle = low.clone().add(high).multiplyScalar(0.5);
    chunks.push({
      start,
      count,
      x: middle.x,
      y: middle.y,
      z: middle.z,
      radius: low.distanceTo(high) / 2,
      carpet,
    });
  };

  // One texel per seat; mipmaps average neighbours, so a stand cannot shimmer from the air.
  const sections: Array<{
    stand: ReplayStand3D;
    row: number;
    rows: number;
    seatsAcross: number;
    along: number;
  }> = [];
  for (const stand of context.stands) {
    const across = Math.max(1, Math.floor((stand.lengthM - 0.8) / SEAT_PITCH));
    const count = Math.ceil(across / SECTION_SEATS);
    const seatsAcross = Math.floor(across / count);
    for (let i = 0; i < count; i++)
      for (let row = 0; row < stand.rows; row += SECTION_SEATS)
        sections.push({
          stand,
          row,
          rows: Math.min(SECTION_SEATS, stand.rows - row),
          seatsAcross,
          along: (i - (count - 1) / 2) * seatsAcross * SEAT_PITCH,
        });
  }
  const columns = 32;
  const seatWidth = columns * SECTION_SEATS;
  const seatHeight = Math.max(1, Math.ceil(sections.length / columns)) * SECTION_SEATS;
  const seatPixels = new Uint8Array(seatWidth * seatHeight * 4);
  sections.forEach(({ stand, row: firstRow, rows, seatsAcross, along }, index) => {
    const start = size;
    const cosine = Math.cos(stand.angle),
      sine = Math.sin(stand.angle);
    const standSeed = Math.round(stand.x * 7919 + stand.z * 104729) | 0;
    // Pieces of one long stand are equally full, so no step shows where they meet.
    const fullness = 0.8 + hash2(stand.group ?? standSeed, 3) * 0.15;
    const favourite = teams[Math.floor(hash2(standSeed + index, 11) * teams.length)];
    const loyalty = hash2(standSeed + index, 17) ** 2;
    const texels = new Uint8Array(SECTION_SEATS * rows * 4);
    for (let row = 0; row < rows; row++) {
      const level = firstRow + row;
      for (let seat = 0; seat < seatsAcross; seat++) {
        const offset = along + (seat + 0.5 - seatsAcross / 2) * SEAT_PITCH;
        const texel = (row * SECTION_SEATS + seat) * 4;
        const empty = patches(offset * 0.45 + standSeed, level * 0.7) * 0.6 + random() * 0.4;
        if (empty > 0.4 + fullness * 0.38) {
          texels.set([62, 66, 72, 255], texel);
          continue;
        }
        const jitter = (random() - 0.5) * 0.1;
        const standing = patches(offset * 0.3 - standSeed, level * 0.5 + 40) > 0.76;
        const localX = (level + (standing ? 0.3 : 0.8) + (random() - 0.5) * 0.06) * stand.rowDepthM;
        const x = stand.x + (cosine * localX + sine * (offset + jitter)) * metre;
        const z = stand.z + (cosine * (offset + jitter) - sine * localX) * metre;
        const cluster = patches(offset * 0.16 + standSeed * 3, level * 0.22 + index);
        const top = addSpectator(
          x,
          stand.y + (level + 1) * stand.rowRiseM * metre,
          z,
          stand.angle - Math.PI / 2 + (random() - 0.5) * 0.5,
          standing ? POSE.stand : POSE.seat,
          cluster > 0.6 ? 0.18 + loyalty * 0.5 : 0.07,
          cluster > 0.6 ? favourite : teams[Math.floor(random() * teams.length)],
          !stand.covered || level < stand.rows * 0.5,
          !stand.covered && (seat + level * 2) % 4 === 0,
        );
        const last = (size - 1) * STRIDE;
        // The roof starts an eighth of the way up the stand.
        if (stand.covered && level + 1 > stand.rows * 0.14) people[last + 7] += SHELTERED;
        for (let channel = 0; channel < 3; channel++) {
          const shift = 16 - channel * 8;
          texels[texel + channel] =
            ((top >> shift) & 255) * 0.72 +
            ((people[last + 10] >> shift) & 255) * 0.16 +
            ((people[last + 11] >> shift) & 255) * 0.12;
        }
        texels[texel + 3] = 255;
      }
    }
    for (let row = 0; row < rows; row++)
      for (let seat = seatsAcross; seat < SECTION_SEATS; seat++) {
        const from = (row * SECTION_SEATS + (seat % seatsAcross)) * 4;
        texels.copyWithin((row * SECTION_SEATS + seat) * 4, from, from + 4);
      }
    const originX = (index % columns) * SECTION_SEATS,
      originY = Math.floor(index / columns) * SECTION_SEATS;
    for (let y = 0; y < SECTION_SEATS; y++) {
      // Repeat short sections so the smallest mipmaps never mix in empty texels.
      const source = (y % rows) * SECTION_SEATS * 4;
      seatPixels.set(
        texels.subarray(source, source + SECTION_SEATS * 4),
        ((originY + y) * seatWidth + originX) * 4,
      );
    }
    const depth = firstRow * stand.rowDepthM;
    carpets.push(
      stand.x + (cosine * depth + sine * along) * metre,
      stand.y + (firstRow + 0.5) * stand.rowRiseM * metre,
      stand.z + (cosine * along - sine * depth) * metre,
      stand.angle,
      seatsAcross * SEAT_PITCH,
      rows * stand.rowDepthM,
      rows * stand.rowRiseM,
      rows,
      originX / seatWidth,
      originY / seatHeight,
      seatsAcross / seatWidth,
      rows / seatHeight,
    );
    closeChunk(start, index);
  });
  const seats = new DataTexture(seatPixels, seatWidth, seatHeight, RGBAFormat, UnsignedByteType);
  seats.colorSpace = SRGBColorSpace;
  seats.magFilter = LinearFilter;
  seats.minFilter = LinearMipmapLinearFilter;
  seats.generateMipmaps = true;
  seats.anisotropy = 4;
  seats.needsUpdate = true;

  const blockedAreas = (surroundings?.areas ?? [])
    .filter((area) => area.kind !== "grass")
    .flatMap((area) =>
      area.polygons.map((polygon) => ({ polygon, bounds: mapBounds(polygon[0]) })),
    );
  const onBlockedArea = (x: number, z: number) =>
    blockedAreas.some(
      ({ polygon, bounds }) =>
        x > bounds.minX &&
        x < bounds.maxX &&
        z > bounds.minY &&
        z < bounds.maxY &&
        mapContainsPoint([x, z], polygon),
    );
  /** Cheap rejections first; TRACK's test covers road, runoff, stands, huts, garages and masts. */
  const isFree = (x: number, z: number, radius: number) =>
    !context.circuitOccupies(x, z, radius) &&
    !overlapsMappedBuilding(x, z, radius) &&
    !overlapsMappedRoad(x, z, radius) &&
    !onBlockedArea(x, z);

  // General admission gathers on the outside of the sharpest corners.
  const samples = trackSamples.length - 1;
  const at = (index: number) => trackSamples[((index % samples) + samples) % samples];
  const turns = Array.from({ length: samples }, (_, index) => {
    const before = at(index - 7),
      point = at(index),
      after = at(index + 7);
    const inX = point.x - before.x,
      inZ = point.z - before.z,
      outX = after.x - point.x,
      outZ = after.z - point.z;
    return { index, bend: Math.atan2(inX * outZ - inZ * outX, inX * outX + inZ * outZ) };
  });
  const corners: typeof turns = [];
  for (const turn of [...turns].sort((a, b) => Math.abs(b.bend) - Math.abs(a.bend))) {
    if (corners.length >= 12 || Math.abs(turn.bend) < 0.35) break;
    if (
      corners.every((c) => {
        const gap = Math.abs(c.index - turn.index);
        return Math.min(gap, samples - gap) > 26;
      })
    )
      corners.push(turn);
  }
  const side = (index: number, direction: number, offset: number) => {
    const a = at(index - 1),
      b = at(index + 1),
      length = Math.hypot(b.x - a.x, b.z - a.z) || 1,
      point = at(index);
    return {
      x: point.x + ((b.z - a.z) / length) * direction * offset,
      z: point.z - ((b.x - a.x) / length) * direction * offset,
    };
  };
  const taken = new Set<string>();
  const cellOf = (value: number) => Math.round(value / metre / 0.75);
  // Vegetation is built first; its instances give the trunks (x, y, z, height) to stand clear of.
  yield;
  for (const { geometry } of scene.children as Mesh[]) {
    const bases = geometry?.getAttribute?.("treeBase");
    const count = (geometry as InstancedBufferGeometry)?.instanceCount ?? 0;
    for (let i = 0; bases && i < Math.min(count, bases.count); i++) {
      const x = bases.getX(i),
        z = bases.getZ(i);
      if (!corners.some((c) => Math.hypot(at(c.index).x - x, at(c.index).z - z) < 160 * metre))
        continue;
      for (let dx = -2; dx <= 2; dx++)
        for (let dz = -2; dz <= 2; dz++) taken.add(`${cellOf(x) + dx}:${cellOf(z) + dz}`);
    }
  }
  yield;
  for (const corner of corners) {
    const outside = corner.bend > 0 ? 1 : -1;
    const start = size;
    /** Metres from the centre line to the first ground behind the barrier, per track sample. */
    const fences = new Map<number, number>();
    const fenceAt = (index: number) => {
      let metres = fences.get(index);
      if (metres === undefined) {
        metres = barrierOffset / metre;
        for (; metres < 60; metres++) {
          const { x, z } = side(index, outside, metres * metre);
          if (!context.circuitOccupies(x, z, 0.4 * metre)) break;
        }
        fences.set(index, metres);
      }
      return metres;
    };
    for (let group = 0; group < GROUPS; group++) {
      const index = corner.index + Math.round((random() + random() - 1) * 16);
      // Squaring crowds the fence line and leaves the back of the bank loose.
      const offset = (fenceAt(index) + 1.5 + random() ** 3 * 22) * metre;
      const middle = side(index, outside, offset);
      const members = 3 + Math.floor(random() ** 1.6 * 12);
      const spread = 0.55 + Math.sqrt(members) * 0.42;
      if (!isFree(middle.x, middle.z, spread * metre)) continue;
      const watched = at(index + Math.round((random() - 0.5) * 8));
      const team = pick(teams);
      const loyalty = random() < 0.3 ? 0.6 : 0.08;
      const sitting = random() < 0.35;
      for (let member = 0; member < members; member++) {
        const angle = random() * Math.PI * 2,
          distance = Math.sqrt(random()) * spread;
        const x = middle.x + Math.sin(angle) * distance * metre,
          z = middle.z + Math.cos(angle) * distance * metre;
        const cellX = cellOf(x),
          cellZ = cellOf(z);
        if (taken.has(`${cellX}:${cellZ}`)) continue;
        for (let dx = -1; dx <= 1; dx++)
          for (let dz = -1; dz <= 1; dz++)
            if (Math.abs(dx) + Math.abs(dz) < 2) taken.add(`${cellX + dx}:${cellZ + dz}`);
        addSpectator(
          x,
          terrainY(x, z),
          z,
          Math.atan2(watched.x - x, watched.z - z) + (random() - 0.5) * 0.9,
          sitting && random() < 0.8 ? POSE.ground : POSE.stand,
          loyalty,
          team,
          true,
          member % 3 === 0,
        );
      }
    }
    closeChunk(start);
  }

  // Two marshals stand beside each hut and watch the oncoming cars.
  yield;
  for (const post of context.marshalPosts) {
    const start = size;
    for (const beside of [-1, 1]) {
      const along = beside * (1.85 + random() * 0.3) * metre;
      const x = post.x + Math.sin(post.angle) * along,
        z = post.z + Math.cos(post.angle) * along;
      if (context.circuitOccupies(x, z, 0.25 * metre)) continue;
      addPerson(
        x,
        terrainY(x, z),
        z,
        post.angle - Math.PI / 2 + (random() - 0.5) * 1.2,
        POSE.stand,
        STAFF,
        MARSHAL,
        MARSHAL,
        random() < 0.5 ? 0xd8d8d2 : MARSHAL,
      );
    }
    closeChunk(start);
  }

  type Visit = { since: number; until: number; along: number };
  type CrewMember = {
    role?: CrewRole;
    home: Spot;
    homeYaw: number;
    delay: number;
    base: number[];
  };
  type PitCrew = {
    bay: (typeof pitBays)[number];
    start: number;
    members: CrewMember[];
    key: string;
    point: (spot: Spot) => { x: number; y: number; z: number };
    heading: number;
    side: number;
  };
  /** Only a normal stop in the team's own box is served: not parking, not queueing behind it. */
  const isServed = (stop: PitCar, bay: PitCrew["bay"]): Visit | null => {
    if (stop.bay !== bay || stop.state === "garage") return null;
    const { stoppedMs, remainingMs } = stop;
    const { sinceArrivalMs: since, untilDepartureMs: until } =
      stop.stop ??
      (stoppedMs > 0 && remainingMs > 0
        ? { sinceArrivalMs: stoppedMs, untilDepartureMs: remainingMs }
        : { sinceArrivalMs: 0, untilDepartureMs: 0 });
    const along = stop.stop ? stop.stop.alongM - stop.bay.alongM : 0;
    if (since + until <= 0 || since + until >= 60_000 || Math.abs(along) > 5) return null;
    return since > -6000 && until > -6000 ? { since, until, along } : null;
  };
  const laneShift = context.pitPlan?.fastLaneOffsetM ?? 0;
  const { boxOffsetM, garageDoorM } = PIT_LANE_3D;
  /** Homes beside the two parking slots, most visible first; narrow bays have fewer. */
  const crewHomes = ({ from, to, along: middle, backM }: (typeof context.garageRow)[number]) => {
    const homes: Array<{ along: number; across: number }> = [];
    const slot = pitGarageSlotM(to - from);
    // Half a car, half a person, half a metre between them, and the scatter of the homes.
    const clear = 1 + 0.25 + 0.5 + 0.15;
    const add = (along: number, across: number) => homes.push({ along: middle + along, across });
    const outside = (wallM: number, across: number, most: number) => {
      for (let i = 0; i < most; i++) {
        // Where the lane bends, a car backs in up to 0.6 m wide of its slot.
        const along = slot + clear + 0.65 + i * 0.85;
        if (middle - along >= from + wallM) add(-along, across);
        if (middle + along <= to - wallM) add(along, across);
      }
    };
    const inside = (across: number) => {
      for (const along of [0, 0.95, -0.95, 1.9, -1.9])
        if (Math.abs(along) <= slot - clear - 0.1) add(along, across);
    };
    // A turning car swings its tail to 3 m past the middle of the box.
    const door = garageDoorM - 0.15;
    outside(0.55, door, 5);
    if (!backM) inside(door);
    else {
      // Tyre racks line the side walls of the wider garages.
      const wall = to - from > 12 ? 1.25 : 0.65;
      for (const across of [12.6, 13.8, 15]) outside(wall, across, 2);
      for (const across of [13.7, 14.7, 15.7]) inside(across);
    }
    return homes.slice(0, CREW_ROLES.length + CREW_SPARE);
  };
  const crews = pitBays.map((bay, index): PitCrew => {
    const start = size;
    const planned = "color" in bay ? (bay as ReplayPitBay3D) : null;
    const color = planned
      ? Number.parseInt(planned.color.slice(1), 16)
      : teams[index % teams.length];
    const planar = Math.hypot(bay.tangent.x, bay.tangent.z) || 1;
    const garage = context.garageRow[index];
    // Garages and pit wall stands are straight between their side walls, even where the lane bends.
    const [near, far] = [garage.from, garage.to].map(context.laneAt);
    const point = ({ along, beside }: Spot) => {
      const p = offsetTrackFrame3D(bay, bay.side * (laneShift + boxOffsetM + beside) * metre);
      const distance = garage.along + along;
      const across = boxOffsetM + beside;
      const level =
        across > garageDoorM || across < 0
          ? between(
              near.point.y ?? 0,
              far.point.y ?? 0,
              (distance - garage.from) / (garage.to - garage.from),
            )
          : (context.laneAt(distance).point.y ?? 0);
      return {
        x: p.x + (bay.tangent.x / planar) * along * metre,
        y: level + roadHeight,
        z: p.z + (bay.tangent.z / planar) * along * metre,
      };
    };
    const heading = Math.atan2(bay.tangent.x, bay.tangent.z);
    const inGarage = (along: number, across: number): Spot => {
      const t = (along - garage.from) / (garage.to - garage.from);
      const depth = bay.side * across * metre;
      const x =
        between(near.point.x, far.point.x, t) + between(near.tangent.z, far.tangent.z, t) * depth;
      const z =
        between(near.point.z, far.point.z, t) - between(near.tangent.x, far.tangent.x, t) * depth;
      const dx = (x - bay.point.x) / metre / planar,
        dz = (z - bay.point.z) / metre / planar;
      return {
        along: dx * bay.tangent.x + dz * bay.tangent.z,
        beside: (dx * bay.tangent.z - dz * bay.tangent.x) * bay.side - laneShift - boxOffsetM,
      };
    };
    // Everyone takes the home nearest their place along the car, so few paths cross.
    const chosen = crewHomes(garage).sort((a, b) => a.along - b.along);
    const ordered: Array<CrewRole | undefined> = CREW_ROLES.slice(0, chosen.length).sort(
      (a, b) => a.work.along - b.work.along,
    );
    const suit = fade(color, 0.6),
      helmet = fade(color, 0.9);
    const members = chosen.map((spot, i): CrewMember => {
      const home = inGarage(
        spot.along + (random() - 0.5) * 0.3,
        spot.across + (random() - 0.5) * (spot.across < garageDoorM ? 0.1 : 0.6),
      );
      const role = ordered[i];
      const p = point(home);
      // Local +X, away from the garages, is where the crews look while they wait.
      const homeYaw = heading - (bay.side * Math.PI) / 2 + (random() - 0.5) * 1.1;
      addPerson(
        p.x,
        p.y,
        p.z,
        homeYaw,
        POSE.crew,
        STAFF + (role ? PROP.none : PROP.extinguisher),
        suit,
        suit,
        helmet,
      );
      const at = (size - 1) * STRIDE;
      people[at + 10] = 0x15171a;
      return {
        role,
        home,
        homeYaw,
        delay: random(),
        base: Array.from(people.subarray(at, at + STRIDE)),
      };
    });
    // Engineers sit on the pit wall stand and face the track.
    if (planned) {
      const reach = Math.min(2.9, (garage.to - garage.from) * 0.3);
      for (let seat = 0; seat < 4; seat++) {
        if (random() < 0.25) continue;
        const p = point(inGarage(garage.along + (seat - 1.5) * reach * 0.44, -2.24));
        addPerson(
          p.x,
          p.y + 0.35 * metre,
          p.z,
          heading - (bay.side * Math.PI) / 2,
          POSE.seat + 0.25,
          STAFF,
          suit,
          0x17191d,
          random() < 0.6 ? helmet : 0x17191d,
        );
      }
    }
    closeChunk(start);
    return { bay, start, members, key: "", point, heading, side: bay.side };
  });
  /** Places a crew from the times of its stops alone, so any seek gives the same picture. */
  const poseCrew = (crew: PitCrew, visits: Visit[]) => {
    crew.members.forEach(({ role, home, homeYaw, delay, base }, i) => {
      const at = (crew.start + i) * STRIDE;
      people.set(base, at);
      if (!role || !visits.length) return;
      // How far out each stop calls them; the next car takes over before they are home.
      const calls = visits.map((visit) => ({
        visit,
        out: Math.min(
          ease((visit.since + 5900 - delay * 600) / 3300),
          1 - ease((-visit.until - 1300 - delay * 700) / 3900),
        ),
        work: Math.min(ease((visit.since - 60) / 340), ease((visit.until - 120) / 480)),
      }));
      const lead = calls.reduce((best, call) =>
        call.work + call.out > best.work + best.out ? call : best,
      );
      const { out, work, visit } = lead;
      if (out <= 0) return;
      const total = visit.since + visit.until;
      const removed = Math.min(620, total * 0.28),
        fitted = Math.min(1150, total * 0.5);
      const waiting = visit.since < total / 2 ? role.before : role.after;
      let reach = 0;
      if (role.duty === "remove") reach = 0.4 * ease((visit.since - removed) / 260);
      if (role.duty === "fit") reach = 0.4 * (1 - ease((visit.since - fitted + 260) / 260));
      const outward = Math.sign(role.work.beside);
      const target = {
        along: visit.along + between(waiting.along, role.work.along, work),
        beside: between(waiting.beside, role.work.beside + outward * reach, work),
      };
      // Straight out first: past the pillar in the middle and any car parked beside them.
      const doorBeside = garageDoorM + 0.2 - boxOffsetM;
      const door = {
        along: (home.along < 0 ? -1 : 1) * Math.max(0.75, Math.abs(home.along)),
        beside: doorBeside,
      };
      const route = home.beside > doorBeside ? [home, door, target] : [home, target];
      const lengths = route
        .slice(1)
        .map((p, k) => Math.hypot(p.along - route[k].along, p.beside - route[k].beside));
      const length = lengths.reduce((sum, value) => sum + value, 0);
      let travelled = out * length,
        leg = 0;
      while (leg < lengths.length - 1 && travelled > lengths[leg]) travelled -= lengths[leg++];
      const t = Math.min(1, travelled / Math.max(1e-6, lengths[leg]));
      const a = route[leg],
        b = route[leg + 1];
      const p = crew.point({
        along: between(a.along, b.along, t),
        beside: between(a.beside, b.beside, t),
      });
      const leaving = visit.until < 0;
      const course =
        crew.heading +
        crew.side * Math.atan2(b.beside - a.beside, b.along - a.along) +
        (leaving ? Math.PI : 0);
      const workYaw = crew.heading + crew.side * role.facing;
      const yaw = turnTo(
        turnTo(homeYaw, course, ease(out / 0.08)),
        workYaw,
        ease((out - 0.92) / 0.08),
      );
      let tool = role.tool;
      if (role.duty === "fit" && visit.since < fitted + 120) tool = PROP.tyre;
      if (role.duty === "remove" && visit.since > removed) tool = PROP.tyre;
      // Whole strides per walk, so nobody freezes with a leg in the air.
      const strides = Math.max(1, Math.round(length / 1.7)) * out + work;
      const kneel = role.kneel * (0.3 * ease((out - 0.95) / 0.05) + 0.7 * work);
      people[at] = p.x;
      people[at + 1] = p.y;
      people[at + 2] = p.z;
      people[at + 3] = yaw;
      people[at + 4] = POSE.crew + kneel * 0.9;
      people[at + 7] = STAFF + tool + (strides % 1) * 0.49;
    });
  };

  const crowd = people;
  const carpetData = new Float32Array(carpets);
  const total = size;
  const materials = createCrowdMaterials(metersToWorld, seats);
  const layers = {
    near: createLayer(
      createPersonGeometry(true),
      4,
      Math.min(total, LIMITS.near),
      materials.person,
    ),
    mid: createLayer(createPersonGeometry(false), 4, Math.min(total, LIMITS.mid), materials.person),
    far: createLayer(
      { position: [-1, 0, 0, 1, 0, 0, 0, 2, 0], index: [0, 1, 2] },
      0,
      Math.min(total, LIMITS.far),
      materials.distant,
    ),
    carpet: createLayer(
      { position: [0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 1], index: [0, 1, 2, 1, 3, 2] },
      0,
      Math.min(sections.length, LIMITS.carpet),
      materials.carpet,
    ),
    props: createLayer(createPropGeometry(), 2, Math.min(total, LIMITS.props), materials.props),
  };
  const all = Object.values(layers);
  if (total) scene.add(...all.map((layer) => layer.mesh));

  materials.uniforms.motion.value = context.reducedMotion ? 0 : 1;
  const eye = new Vector3(Infinity, 0, 0),
    gaze = new Vector3(),
    direction = new Vector3(),
    toChunk = new Vector3();
  let nearest = 0,
    wasWet = false;
  /** Where each working crew member is drawn, so a pit stop rewrites only those instances. */
  const crewSlots = new Map<number, { layer: typeof layers.near; slot: number; prop: number }>();
  const working = new Set<PitCrew>();
  let crewsChanged = false;
  const activeCrew = (person: number) => {
    for (const crew of working)
      if (person >= crew.start && person < crew.start + crew.members.length) return true;
    return false;
  };
  const refill = (wet: boolean) => {
    const visible = chunks
      .map((chunk) => {
        toChunk.set(chunk.x, chunk.y, chunk.z).sub(eye);
        const centre = toChunk.length();
        const spread = Math.asin(Math.min(1, chunk.radius / Math.max(centre, chunk.radius)));
        const angle = Math.acos(
          Math.max(-1, Math.min(1, toChunk.dot(gaze) / Math.max(centre, 1e-9))),
        );
        return {
          chunk,
          distance: Math.max(0, centre - chunk.radius) / metre,
          shown: angle < 0.95 + spread,
        };
      })
      .filter((entry) => entry.shown)
      .sort((a, b) => a.distance - b.distance);
    nearest = visible[0]?.distance ?? 1000;
    for (const layer of all) layer.begin();
    crewSlots.clear();
    // Only sections beside the camera are sorted person by person.
    const close: Array<{ person: number; distance: number }> = [];
    for (const { chunk, distance } of visible) {
      if (distance < MID_METRES) {
        for (let person = chunk.start; person < chunk.start + chunk.count; person++) {
          const at = person * STRIDE;
          toChunk.fromArray(crowd, at).sub(eye);
          const distance = toChunk.length() / metre;
          // The view cone plus the turn allowed before the next refill.
          const working = activeCrew(person);
          if (!working && distance > 4 && toChunk.dot(gaze) < distance * metre * 0.68) continue;
          // Each person changes level at their own distance, so no edge runs through a stand.
          close.push({
            person,
            distance: distance * (working ? 0.45 : 0.72 + crowd[at + 5] * 0.56),
          });
        }
      } else if (
        distance < (chunk.carpet < 0 ? LOOSE_METRES : FAR_METRES) &&
        layers.far.free() >= chunk.count + close.length
      ) {
        const slot = layers.far.add(crowd, chunk.start, chunk.count);
        if (activeCrew(chunk.start))
          for (let i = 0; i < chunk.count; i++)
            crewSlots.set(chunk.start + i, { layer: layers.far, slot: slot + i, prop: -1 });
      } else if (chunk.carpet >= 0) layers.carpet.add(carpetData, chunk.carpet);
    }
    close.sort((a, b) => a.distance - b.distance);
    for (const { person, distance } of close) {
      const kind = Math.floor(crowd[person * STRIDE + 7] % STAFF);
      const working = activeCrew(person);
      const carries =
        working || kind === PROP.flag || kind >= PROP.gun || (wet && kind === PROP.umbrella);
      const solid = !carries || layers.props.free() > 0;
      const layer =
        solid && distance < NEAR_METRES && layers.near.free()
          ? layers.near
          : solid && distance < MID_METRES && layers.mid.free()
            ? layers.mid
            : layers.far;
      const slot = layer.add(crowd, person);
      const prop = carries && layer !== layers.far ? layers.props.add(crowd, person) : -1;
      if (working && slot >= 0) crewSlots.set(person, { layer, slot, prop });
    }
    for (const layer of all) layer.end();
  };
  return {
    peopleCount: total,
    update({ camera, night, wetness, timeSeconds }: ReplayAtmosphereState3D) {
      if (!total) return;
      materials.uniforms.time.value = timeSeconds % MOTION_PERIOD;
      materials.uniforms.night.value = night;
      materials.uniforms.wetness.value = wetness;
      const wet = wetness > 0.02;
      camera.getWorldDirection(direction);
      const step = Math.max(2, nearest * 0.08) * metre;
      if (
        !crewsChanged &&
        wet === wasWet &&
        eye.distanceTo(camera.position) < step &&
        direction.dot(gaze) > 0.99
      )
        return;
      wasWet = wet;
      crewsChanged = false;
      eye.copy(camera.position);
      gaze.copy(direction);
      refill(wet);
    },
    /** Call each frame with every car in the pits; does nothing while they stay the same. */
    updatePitCrews(stops: readonly PitCar[]) {
      for (const crew of crews) {
        const visits = stops.flatMap((stop) => {
          const visit = isServed(stop, crew.bay);
          return visit ? [visit] : [];
        });
        if (!visits.length && !working.has(crew)) continue;
        const key = visits.map((v) => `${v.since}:${v.until}:${v.along}`).join();
        if (key === crew.key) continue;
        crew.key = key;
        if (visits.length > 0 !== working.has(crew)) {
          crewsChanged = true;
          if (visits.length) working.add(crew);
          else working.delete(crew);
        }
        poseCrew(crew, visits);
        for (let i = 0; i < crew.members.length; i++) {
          const at = crewSlots.get(crew.start + i);
          if (!at) continue;
          at.layer.patch(crowd, crew.start + i, at.slot);
          if (at.prop >= 0) layers.props.patch(crowd, crew.start + i, at.prop);
        }
      }
    },
    dispose() {
      seats.dispose();
    },
  };
}
