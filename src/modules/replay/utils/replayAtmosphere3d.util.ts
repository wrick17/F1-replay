import {
  cameraPosition,
  distance,
  dot,
  exp,
  Fn,
  float,
  floor,
  fog as fogNode,
  fract,
  hash,
  If,
  instanceIndex,
  max,
  mix,
  normalize,
  normalView,
  normalWorld,
  pmremTexture,
  positionLocal,
  positionViewDirection,
  positionWorld,
  pow,
  rangeFogFactor,
  screenCoordinate,
  select,
  shadow as shadowMapNode,
  smoothstep,
  texture,
  uniform,
  uv,
  varying,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import {
  BackSide,
  Color,
  DataTexture,
  DataUtils,
  DirectionalLight,
  DoubleSide,
  HalfFloatType,
  HemisphereLight,
  LinearFilter,
  MathUtils,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  type Node,
  type NodeBuilder,
  NodeMaterial,
  NodeUpdateType,
  Object3D,
  type PerspectiveCamera,
  PlaneGeometry,
  PMREMGenerator,
  PointLight,
  QuadMesh,
  RenderTarget,
  RGBAFormat,
  Scene,
  ShadowBaseNode,
  SphereGeometry,
  SpotLight,
  SpotLightNode,
  TempNode,
  Vector3,
  VolumeNodeMaterial,
  type WebGPURenderer,
} from "three/webgpu";
import type { ReplayEnvironment } from "./replayEnvironment.util";
import type { ReplayWorldContext3D } from "./replayWorldContext3d.util";
import { pathChunks3D } from "./track3d.util";

export type ReplayAtmosphereState3D = {
  daylight: number;
  sunset: number;
  night: number;
  wetness: number;
  rainLevel: number;
  floodlightLevel: number;
  sunDirection: Vector3;
  timeSeconds: number;
  camera: PerspectiveCamera;
  focus: Vector3;
};

/** Cars live on their own layer so the static circuit shadow map never bakes one in. */
export const REPLAY_CAR_LAYER_3D = 1;
const STATIC_SHADOW_LAYER = 2;
/** Light and sky move in two-minute steps of race time, so shadows never crawl. */
const SUN_STEP_HOURS = 1 / 30;
/** Irradiance the floodlights put on the median stretch of track. */
const FLOODLIGHT_IRRADIANCE = 3.4;
/** Drops in the 16 m, 32 m and 64 m boxes around the camera: near streaks to distant drizzle. */
const RAIN_DROPS = [4000, 7000, 11_000];
const RAIN_BOX_METERS = 64;
const RAIN_FALL_SPEED = 9;
const UP = new Vector3(0, 1, 0);
/** Melbourne and Interlagos, where the midday sun stands in the north. */
const SOUTHERN_CIRCUITS = new Set([10, 14]);
/** Cells along each side of the baked map of floodlight spill, city glow and boundary haze. */
const AREA_MAP_SIZE = 192;

export const replayDaylight3D = (localHour: number) =>
  MathUtils.smoothstep(Math.sin(((localHour - 6) / 24) * Math.PI * 2), -0.12, 0.22);

/** Race-local clock to sun position and the light that survives the air it crosses. */
export const replaySun3D = (localHour: number) => {
  const angle = ((localHour - 6) / 24) * Math.PI * 2;
  // The tilt keeps the midday sun near 60 degrees, so every hour casts readable shadows.
  const direction = new Vector3(Math.cos(angle), Math.sin(angle) * 0.87, 0.5).normalize();
  const altitude = Math.asin(direction.y);
  const zenith = 90 - Math.max(0, MathUtils.radToDeg(altitude));
  const airMass = 1 / (Math.cos(MathUtils.degToRad(zenith)) + 0.15 * (93.885 - zenith) ** -1.253);
  const transmittance = [0.075, 0.125, 0.215].map((depth) => Math.exp(-depth * airMass));
  const strength = transmittance[0];
  return {
    direction,
    altitude,
    color: new Color(1, transmittance[1] / strength, transmittance[2] / strength),
    strength: strength * MathUtils.smoothstep(altitude, -0.02, 0.07),
  };
};

/** A sharp map around the view, blended into a static map of the whole circuit. */
class ReplaySunShadowNode extends ShadowBaseNode {
  constructor(
    light: DirectionalLight,
    private readonly near: Node<"float">,
    private readonly far: Node<"float">,
    private readonly center: Node<"vec3">,
    private readonly radius: Node<"float">,
  ) {
    super(light);
    // The two maps update themselves.
    this.updateBeforeType = NodeUpdateType.NONE;
  }

  setup(builder: NodeBuilder) {
    return Fn(() => {
      this.setupShadowPosition(builder);
      const outside = smoothstep(
        this.radius.mul(0.78),
        this.radius.mul(0.97),
        distance(positionWorld, this.center),
      ).toVar();
      const lit = float(1).toVar();
      If(outside.lessThan(1), () => {
        lit.assign(this.near);
      });
      If(outside.greaterThan(0), () => {
        lit.assign(mix(lit, this.far, outside));
      });
      return lit;
    })();
  }
}

class Floodlight extends SpotLight {}

/** Two lamps reach a small part of the picture; three would shade them on every pixel of it. */
class FloodlightNode extends SpotLightNode {
  setup(builder: NodeBuilder) {
    const offset = (this.getLightVector(builder) as Node<"vec3">).toVar();
    const reach = this.cutoffDistanceNode as Node<"float">;
    // Three computes these where they are first used, and later lights need them outside the branch.
    if (!(builder.material instanceof VolumeNodeMaterial))
      for (const shared of [normalView, normalWorld, positionViewDirection])
        shared.negate().toVar().toStack();
    Fn(() => {
      If(dot(offset, offset).lessThan(reach.mul(reach)), () => {
        super.setup(builder);
      });
    }, "void")();
    return undefined;
  }
}

/** Roughness of each square in the sky reflection map, from mirror to matte. */
const REFLECTION_ROUGHNESS = [0, 0.1, 0.2, 0.3, 0.4, 0.55, 0.75, 1];
const REFLECTION_SIZE = 128;

/**
 * Sky reflections for every material. Reading three's cube atlas takes a lot of arithmetic, twice
 * or more per pixel, so the same blurred sky is copied once into plain squares.
 */
class SkyReflectionNode extends TempNode<"vec3"> {
  constructor(private readonly map: Node) {
    super("vec3");
  }

  setup(builder: NodeBuilder) {
    const { getUV, getTextureLevel } = builder.context as unknown as {
      getUV: (node: Node, builder: NodeBuilder) => Node<"vec3">;
      getTextureLevel: (node: Node) => Node<"float">;
    };
    const asked = getUV(this, builder);
    const direction = asked.toVar();
    const roughness = getTextureLevel(this);
    const folded = direction.div(direction.x.abs().add(direction.y.abs()).add(direction.z.abs()));
    const side = vec2(
      select(folded.x.greaterThanEqual(0), 1, -1),
      select(folded.z.greaterThanEqual(0), 1, -1),
    );
    const spot = select(
      folded.y.greaterThanEqual(0),
      folded.xz,
      vec2(folded.z.abs().oneMinus(), folded.x.abs().oneMinus()).mul(side),
    );
    const levels = REFLECTION_ROUGHNESS.length;
    // Half a texel of margin keeps filtering inside each square.
    const inside = spot
      .mul(0.5 - 0.5 / REFLECTION_SIZE)
      .add(0.5)
      .toVar();
    const at = (level: Node<"float">) =>
      (this.map as unknown as { sample: (at: Node) => { level: (l: number) => Node<"vec4"> } })
        .sample(vec2(inside.x.add(level).div(levels), inside.y))
        .level(0).rgb;
    // Diffuse light asks along the surface normal and always wants the matte square.
    if ((asked as Node) === normalWorld) return at(float(levels - 1));
    let level: Node<"float"> = float(0);
    for (let i = 1; i < levels; i++) {
      const from = REFLECTION_ROUGHNESS[i - 1];
      level = level.add(
        roughness
          .sub(from)
          .div(REFLECTION_ROUGHNESS[i] - from)
          .clamp(),
      );
    }
    const position = level.toVar(),
      lower = floor(position).min(levels - 2);
    return mix(at(lower), at(lower.add(1)), position.sub(lower));
  }
}

const createSkyReflections = () => {
  const levels = REFLECTION_ROUGHNESS.length;
  const target = new RenderTarget(REFLECTION_SIZE * levels, REFLECTION_SIZE, {
    type: HalfFloatType,
    depthBuffer: false,
  });
  let quad: QuadMesh | undefined;
  return {
    node: new SkyReflectionNode(texture(target.texture)) as unknown as Node<"vec3">,
    update(renderer: WebGPURenderer, sky: RenderTarget) {
      if (!quad) {
        const cell = screenCoordinate.div(REFLECTION_SIZE);
        const level = floor(cell.x);
        // The centres of the outermost texels lie exactly on the fold.
        const spot = vec2(cell.x.sub(level), cell.y)
          .sub(0.5)
          .div(0.5 - 0.5 / REFLECTION_SIZE)
          .clamp(-1, 1)
          .toVar();
        const height = spot.x.abs().add(spot.y.abs()).oneMinus().toVar();
        const side = vec2(
          select(spot.x.greaterThanEqual(0), 1, -1),
          select(spot.y.greaterThanEqual(0), 1, -1),
        );
        const flat = select(
          height.greaterThanEqual(0),
          spot,
          vec2(spot.y.abs().oneMinus(), spot.x.abs().oneMinus()).mul(side),
        );
        let roughness: Node<"float"> = float(0);
        REFLECTION_ROUGHNESS.forEach((value, index) => {
          roughness = select(level.equal(index), value, roughness);
        });
        const material = new NodeMaterial();
        material.fragmentNode = vec4(
          pmremTexture(sky.texture, normalize(vec3(flat.x, height, flat.y)), roughness),
          1,
        );
        quad = new QuadMesh(material);
      }
      const previous = renderer.getRenderTarget();
      renderer.setRenderTarget(target);
      quad.render(renderer);
      renderer.setRenderTarget(previous);
    },
    dispose() {
      target.dispose();
      (quad?.material as NodeMaterial | undefined)?.dispose();
    },
  };
};

const createShadowRig = (scene: Scene, sun: DirectionalLight, size: number) => {
  const anchor = new Object3D() as Object3D & { target: Object3D };
  anchor.target = new Object3D();
  scene.add(anchor, anchor.target);
  const shadow = sun.shadow.clone();
  shadow.mapSize.set(size, size);
  shadow.autoUpdate = false;
  // Every map renders once before a material samples it. Three otherwise recreates the texture at
  // its first render and leaves objects that are out of view bound to the destroyed one.
  shadow.needsUpdate = true;
  shadow.radius = 1.6;
  // The shadow matrix node reads the shadow through its light.
  Object.assign(anchor, { shadow });
  const view = new Matrix4(),
    inverse = new Matrix4(),
    point = new Vector3(),
    up = new Vector3(0, 1, 0),
    origin = new Vector3();
  let extent = 0;
  return {
    shadow,
    node: shadowMapNode(anchor as unknown as DirectionalLight, shadow) as unknown as Node<"float">,
    /** Places the volume on whole texels of a grid fixed in the world. */
    place(center: Vector3, direction: Vector3, radius: number, depth: number) {
      view.lookAt(direction, origin, up);
      inverse.copy(view).invert();
      const texel = (radius * 2) / size;
      point.copy(center).applyMatrix4(inverse);
      point.x = Math.floor(point.x / texel) * texel;
      point.y = Math.floor(point.y / texel) * texel;
      point.z = Math.round(point.z / (radius * 0.25)) * radius * 0.25;
      point.applyMatrix4(view);
      anchor.target.position.copy(point);
      anchor.position.copy(point).addScaledVector(direction, depth);
      const next = radius + depth * 1e3;
      if (extent !== next) {
        extent = next;
        const { camera } = shadow;
        camera.left = camera.bottom = -radius;
        camera.right = camera.top = radius;
        camera.near = depth * 0.01;
        camera.far = depth * 2 + radius;
        camera.updateProjectionMatrix();
        shadow.normalBias = texel * 1.1;
        shadow.bias = (-texel * 0.6) / (camera.far - camera.near);
      }
    },
  };
};

/**
 * Slow changes over the area, looked up by every material: red holds floodlight spill, which thins
 * out with distance from the track, green how densely the area is built up, blue the haze that
 * hides the edge of the mapped area.
 */
const createAreaMap = ({
  span,
  trackSamples,
  pitSamples,
  surroundings,
  metersToWorld,
}: ReplayWorldContext3D) => {
  const size = AREA_MAP_SIZE;
  const course = [...trackSamples.filter((_, index) => index % 2 === 0), ...pitSamples];
  const corners = [
    ...course.map(({ x, z }) => [x, z]),
    ...(surroundings?.coverage[0] ?? []).map(([x, z]) => [x, z]),
  ];
  const xs = corners.map(([x]) => x),
    zs = corners.map(([, z]) => z);
  const margin = 500 * metersToWorld;
  const minX = Math.min(...xs) - margin,
    minZ = Math.min(...zs) - margin,
    width = Math.max(...xs) + margin - minX,
    depth = Math.max(...zs) + margin - minZ;
  const cellX = width / size,
    cellZ = depth / size;

  let floors = new Float32Array(size * size);
  for (const building of surroundings?.buildings ?? []) {
    const storeys = building.levels ?? (building.heightM ?? 6) / 3;
    for (const [ring] of building.polygons) {
      let area = 0,
        x = 0,
        z = 0;
      ring.forEach((a, index) => {
        const b = ring[(index + 1) % ring.length];
        area += (a[0] * b[1] - b[0] * a[1]) / 2;
        x += a[0] / ring.length;
        z += a[1] / ring.length;
      });
      const column = Math.floor((x - minX) / cellX),
        row = Math.floor((z - minZ) / cellZ);
      if (column >= 0 && column < size && row >= 0 && row < size)
        floors[row * size + column] += (Math.abs(area) * storeys) / (cellX * cellZ);
    }
  }
  // Repeated box blurs come close to a wide, soft Gaussian.
  for (const [step, cell] of [
    [1, cellX],
    [size, cellZ],
    [1, cellX],
    [size, cellZ],
    [1, cellX],
    [size, cellZ],
  ]) {
    const reach = Math.max(1, Math.round((110 * metersToWorld) / cell));
    const blurred = new Float32Array(size * size);
    for (let line = 0; line < size; line++) {
      const start = line * (step === 1 ? size : 1);
      let sum = 0;
      for (let i = -reach; i < size; i++) {
        if (i + reach < size) sum += floors[start + (i + reach) * step];
        if (i - reach - 1 >= 0) sum -= floors[start + (i - reach - 1) * step];
        if (i >= 0) blurred[start + i * step] = sum / (reach * 2 + 1);
      }
    }
    floors = blurred;
  }

  const ring = surroundings?.coverage[0] ?? [];
  const area = ring.reduce((total, p, i) => {
    const q = ring[(i + 1) % ring.length];
    return total + p[0] * q[1] - q[0] * p[1];
  }, 0);
  const edges = ring.flatMap((a, i) => {
    const b = ring[(i + 1) % ring.length];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]) * Math.sign(area);
    return Math.abs(length) < 1e-8
      ? []
      : [{ a, dx: (b[0] - a[0]) / length, dz: (b[1] - a[1]) / length }];
  });

  const courseX = Float64Array.from(course, ({ x }) => x),
    courseZ = Float64Array.from(course, ({ z }) => z),
    chunks = pathChunks3D(course);
  let closest = 0;
  const data = new Uint16Array(size * size * 4);
  for (let row = 0; row < size; row++)
    for (let column = 0; column < size; column++) {
      const x = minX + (column + 0.5) * cellX,
        z = minZ + (row + 0.5) * cellZ;
      let nearest = Infinity;
      const search = (from: number, to: number) => {
        for (let i = from; i <= to; i++) {
          const dx = courseX[i] - x,
            dz = courseZ[i] - z,
            squared = dx * dx + dz * dz;
          if (squared < nearest) {
            nearest = squared;
            closest = i;
          }
        }
      };
      // The neighbouring pixel's closest point is a good first guess.
      search(closest, closest);
      for (const { from, to, minX, maxX, minZ, maxZ } of chunks) {
        const dx = Math.max(minX - x, x - maxX, 0),
          dz = Math.max(minZ - z, z - maxZ, 0);
        if (dx * dx + dz * dz <= nearest * (1 + 1e-9)) search(from, to);
      }
      const beyond = Math.max(0, Math.sqrt(nearest) / metersToWorld - 25);
      let inward = Infinity;
      for (const { a, dx, dz } of edges)
        inward = Math.min(inward, (z - a[1]) * dx - (x - a[0]) * dz);
      const index = row * size + column;
      data[index * 4] = DataUtils.toHalfFloat(Math.exp(-beyond / 95));
      data[index * 4 + 1] = DataUtils.toHalfFloat(1 - Math.exp(-Math.max(0, floors[index])));
      data[index * 4 + 2] = DataUtils.toHalfFloat(
        1 - MathUtils.smoothstep(inward, span * 0.03, span * 0.45),
      );
    }
  const map = new DataTexture(data, size, size, RGBAFormat, HalfFloatType);
  map.minFilter = map.magFilter = LinearFilter;
  map.needsUpdate = true;
  return { map, at: positionWorld.xz.sub(vec2(minX, minZ)).div(vec2(width, depth)) };
};

export function* createReplayAtmosphere3D(context: ReplayWorldContext3D) {
  const { scene, span, center, poleFrames, trackLights, metersToWorld } = context;
  const meters = (value: number) => value * metersToWorld;

  // Three clamps the falloff divisor at 0.01 world units, which flattens an inverse square at this
  // scale. Linear falloff stays above the clamp; the intensity is matched at the road.
  const lampReach = trackLights.map((lamp) => {
    lamp.decay = 1;
    return context.trackSamples.reduce(
      (reach, point) => Math.min(reach, lamp.position.distanceTo(point)),
      lamp.distance,
    );
  });
  const lampPower = (index: number) =>
    ((trackLights[index].userData.nightIntensity as number) / Math.max(lampReach[index], 1e-6)) *
    // No two masts are aimed alike; a little spread keeps the lit band from looking painted on.
    (0.78 + ((index * 0.618) % 1) * 0.44);
  // Mast height and spacing differ between circuits, so measure the result on the road.
  const floodlightGain = (() => {
    const levels = context.trackSamples
      .filter((_, index) => index % 16 === 0)
      .map((point) =>
        trackLights.reduce((total, lamp, index) => {
          const distance = lamp.position.distanceTo(point),
            height = lamp.position.y - point.y;
          if (height <= 0 || distance >= lamp.distance) return total;
          const window = (1 - (distance / lamp.distance) ** 4) ** 2;
          return (
            total + (lampPower(index) * window * height) / (distance * Math.max(distance, 0.01))
          );
        }, 0),
      )
      .filter((level) => level > 0)
      .sort((a, b) => a - b);
    const median = levels[Math.floor(levels.length / 2)];
    return median ? FLOODLIGHT_IRRADIANCE / median : 1;
  })();

  const shadowLights = Array.from({ length: 2 }, () => {
    const reach = trackLights[0]?.distance ?? 0.065;
    const light = new Floodlight(
      trackLights[0]?.color ?? 0xffe4a3,
      0,
      reach,
      Math.PI / 3.2,
      0.55,
      1,
    );
    light.castShadow = true;
    light.shadow.mapSize.set(1024, 1024);
    light.shadow.camera.near = meters(1.5);
    light.shadow.camera.far = reach;
    light.shadow.bias = -0.0004;
    light.shadow.normalBias = meters(0.12);
    light.shadow.radius = 1.4;
    light.shadow.autoUpdate = false;
    light.shadow.needsUpdate = true;
    scene.add(light, light.target);
    return light;
  });

  const sun = new DirectionalLight(0xffffff, 0);
  sun.castShadow = true;
  sun.target.position.copy(center);
  scene.add(sun, sun.target);
  const nearShadow = createShadowRig(scene, sun, 2048);
  const farShadow = createShadowRig(scene, sun, 3072);
  nearShadow.shadow.camera.layers.enable(REPLAY_CAR_LAYER_3D);
  farShadow.shadow.camera.layers.enable(STATIC_SHADOW_LAYER);
  const nearCenter = uniform(new Vector3()),
    nearRadius = uniform(0);
  const sunShadowNode = new ReplaySunShadowNode(
    sun,
    nearShadow.node,
    farShadow.node,
    nearCenter,
    nearRadius,
  );
  (sun.shadow as unknown as { shadowNode: Node }).shadowNode = sunShadowNode;

  // One light without a source fills in what the lamps and the sky map leave out.
  yield;
  const area = createAreaMap(context);
  yield;
  const fill = {
    sky: uniform(new Vector3()),
    spill: uniform(new Vector3()),
    city: uniform(new Vector3()),
  };
  const trackLevel =
    context.trackSamples.reduce((sum, point) => sum + point.y, 0) / context.trackSamples.length;
  const areaAmount = texture(area.map, area.at);
  const aloft = exp(max(positionWorld.y.sub(trackLevel + meters(20)), 0).div(-meters(45)));
  const ambient = new HemisphereLight(0xffffff, 0x000000);
  Object.assign(ambient, {
    colorNode: fill.sky.add(
      fill.spill
        .mul(areaAmount.r.mul(aloft))
        .add(fill.city.mul(areaAmount.g).mul(mix(0.4, 1, aloft))),
    ),
  });
  scene.add(ambient);

  const circuitRadius =
    context.trackSamples.reduce(
      (radius, point) => Math.max(radius, Math.hypot(point.x - center.x, point.z - center.z)),
      span * 0.5,
    ) * 1.12;

  const sky = {
    zenith: uniform(new Color()),
    horizon: uniform(new Color()),
    band: uniform(new Color()),
    glow: uniform(new Color()),
    ground: uniform(new Color()),
    cloudLit: uniform(new Color()),
    cloudDark: uniform(new Color()),
    sunDirection: uniform(new Vector3(0, 1, 0)),
    cloudCover: uniform(0),
    cloudShift: uniform(new Vector3()),
    disc: uniform(0),
    sunny: uniform(0),
  };
  /** Clear air: blue overhead, bright at the horizon, warm towards a low sun. */
  const airColor = (direction: Node<"vec3">) => {
    const up = max(direction.y, 0);
    const towardsSun = max(dot(direction, sky.sunDirection), 0);
    const base = mix(sky.zenith, sky.horizon, pow(up.oneMinus(), 5));
    const band = sky.band
      .mul(exp(up.mul(-9)))
      .mul(dot(direction, sky.sunDirection).mul(0.5).add(0.5).pow(2));
    return base
      .add(band)
      .add(sky.glow.mul(pow(towardsSun, 6).mul(0.16).add(pow(towardsSun, 60).mul(0.35))));
  };
  const valueNoise = Fn(([point]: [Node<"vec2">]) => {
    const cell = floor(point),
      fraction = fract(point),
      blend = fraction.mul(fraction).mul(float(3).sub(fraction.mul(2)));
    const at = (x: number, y: number) =>
      hash(cell.x.add(x + 4096).add(cell.y.add(y + 4096).mul(8192)));
    return mix(mix(at(0, 0), at(1, 0), blend.x), mix(at(0, 1), at(1, 1), blend.x), blend.y);
  });
  const cloudNoise = (point: Node<"vec2">) =>
    valueNoise(point)
      .mul(0.5)
      .add(valueNoise(point.mul(2.03).add(7.1)).mul(0.26))
      .add(valueNoise(point.mul(4.11).add(3.7)).mul(0.15))
      .add(valueNoise(point.mul(8.3).add(1.9)).mul(0.09));
  const skyMaterial = (capture: boolean) => {
    const material = new MeshBasicNodeMaterial({ side: BackSide, depthWrite: false, fog: false });
    material.colorNode = Fn(() => {
      const direction = normalize(positionLocal).toVar();
      const color = airColor(direction).toVar();
      const towardsSun = dot(direction, sky.sunDirection);
      // The sun light already draws its own highlight on every surface.
      if (!capture) {
        color.addAssign(sky.glow.mul(pow(max(towardsSun, 0), 900)).mul(2.2));
        color.addAssign(sky.glow.mul(smoothstep(0.99994, 0.99997, towardsSun)).mul(sky.disc));
      }
      If(direction.y.greaterThan(0), () => {
        const plane = direction.xz.div(direction.y.add(0.14)).mul(1.5).add(sky.cloudShift.xz);
        const threshold = sky.cloudCover.mul(0.62).oneMinus().mul(0.74);
        const amount = smoothstep(threshold, threshold.add(0.24), cloudNoise(plane)).toVar();
        // A second sample towards the sun gives each cloud a bright and a shaded side.
        const depth = smoothstep(
          threshold,
          threshold.add(0.42),
          cloudNoise(plane.add(sky.sunDirection.xz.mul(0.16))),
        );
        const cloud = mix(sky.cloudLit, sky.cloudDark, depth.mul(0.85));
        color.assign(mix(color, cloud, amount.mul(smoothstep(0.01, 0.16, direction.y)).mul(0.9)));
      });
      if (capture) color.assign(mix(color, sky.ground, smoothstep(0.02, -0.04, direction.y)));
      return vec4(color, 1);
    })();
    return material;
  };
  const skyGeometry = new SphereGeometry(1, 32, 20);
  const dome = new Mesh(skyGeometry, skyMaterial(false));
  dome.frustumCulled = false;
  dome.renderOrder = -100;
  scene.add(dome);
  const captureScene = new Scene();
  const captureDome = new Mesh(skyGeometry, skyMaterial(true));
  captureDome.scale.setScalar(10);
  captureScene.add(captureDome);
  let pmrem: PMREMGenerator | undefined;
  let environmentTarget: RenderTarget | undefined;
  const reflections = createSkyReflections();
  scene.environmentNode = reflections.node;

  // Haze thins with height, so the overview stays clear while the ground view gains depth.
  const hazeDensity = uniform(0),
    hazeScale = uniform(meters(450)),
    fogNear = uniform(span * 5),
    fogFar = uniform(span * 14);
  const haze = Fn(() => {
    // Ground level with the camera or above it lies in the full haze.
    const drop = max(cameraPosition.y.sub(positionWorld.y).div(hazeScale), 1e-3);
    const path = distance(cameraPosition, positionWorld)
      .mul(exp(drop.negate()).oneMinus())
      .div(drop);
    return exp(path.mul(hazeDensity).negate()).oneMinus();
  })();
  const viewRay = normalize(positionWorld.sub(cameraPosition));
  // Without a sun the horizon has one colour all round.
  const fogColor = Fn(() => {
    const color = (sky.horizon as unknown as Node<"vec3">).toVar();
    If(sky.sunny.greaterThan(0), () => {
      color.assign(airColor(normalize(vec3(viewRay.x, 0, viewRay.z))));
    });
    return color;
  })();
  scene.fogNode = fogNode(fogColor, max(max(areaAmount.b, haze), rangeFogFactor(fogNear, fogFar)));

  // Rain: thin quads in a box around the camera, wrapped so drops keep their place in the world.
  const rainUniforms = {
    box: uniform(1),
    shift: uniform(new Vector3()),
    fall: uniform(new Vector3(0, -1, 0)),
    length: uniform(0),
    width: uniform(0),
    pixel: uniform(0),
    color: uniform(new Color()),
    opacity: uniform(0),
  };
  const rainMaterial = new MeshBasicNodeMaterial({
    side: DoubleSide,
    transparent: true,
    depthWrite: false,
    fog: false,
  });
  const drop = vec3(
    hash(instanceIndex),
    hash(instanceIndex.add(31_337)),
    hash(instanceIndex.add(77_731)),
  );
  const layer = select(
    instanceIndex.lessThan(RAIN_DROPS[0]),
    4,
    select(instanceIndex.lessThan(RAIN_DROPS[0] + RAIN_DROPS[1]), 2, 1),
  );
  const variety = hash(instanceIndex.add(50_111));
  const dropOffset = fract(drop.add(rainUniforms.shift.mul(layer))).sub(0.5);
  const dropCenter = dropOffset.mul(rainUniforms.box.div(layer));
  const dropSide = normalize(rainUniforms.fall.cross(dropCenter));
  // A streak thinner than a pixel is drawn one pixel wide and fainter instead.
  const dropWidth = max(rainUniforms.width, dropCenter.length().mul(rainUniforms.pixel));
  rainMaterial.positionNode = cameraPosition
    .add(dropCenter)
    .add(rainUniforms.fall.mul(uv().y.sub(0.5)).mul(rainUniforms.length).mul(variety.add(0.5)))
    .add(dropSide.mul(uv().x.sub(0.5)).mul(dropWidth));
  rainMaterial.colorNode = rainUniforms.color;
  const dropDistance = dropOffset.length();
  const dropOpacity = varying(
    rainUniforms.opacity
      .mul(rainUniforms.width.div(dropWidth))
      .mul(variety.mul(0.7).add(0.3))
      .mul(smoothstep(0.16, 0.3, dropDistance))
      .mul(smoothstep(0.4, 0.5, dropDistance).oneMinus()),
  );
  rainMaterial.opacityNode = dropOpacity
    .mul(uv().x.sub(0.5).abs().mul(2).oneMinus())
    .mul(uv().y.mul(uv().y.oneMinus()).mul(4));
  const rain = new Mesh(new PlaneGeometry(1, 1), rainMaterial);
  (rain as unknown as { count: number }).count = RAIN_DROPS.reduce((a, b) => a + b);
  rain.frustumCulled = false;
  rain.renderOrder = 10;
  scene.add(rain);

  // Dark lamps still cost every pixel a shadow lookup, so unused ones leave the scene.
  const lamps: PointLight[] = [];
  scene.traverse((object) => {
    if (object instanceof PointLight) lamps.push(object);
  });
  sun.visible = false;
  for (const spot of shadowLights) spot.visible = false;

  const light = {
    daylight: 1,
    sunset: 0,
    floodlight: 0,
    sun: replaySun3D(12),
  };
  const color = (r: number, g: number, b: number) => new Color(r, g, b);
  let environmentKey = "",
    movementKey = "",
    quietFrames = 0;

  const updateLight = (environment: ReplayEnvironment, renderer: WebGPURenderer) => {
    const hour = Math.round(environment.localHour / SUN_STEP_HOURS) * SUN_STEP_HOURS;
    const humid = Math.round(environment.humidity / 10) * 10;
    const key = `${hour.toFixed(3)}:${environment.rainfall}:${environment.cloudCover}:${humid}`;
    if (key === environmentKey) return;
    environmentKey = key;
    const rainLevel = environment.rainfall;
    const overcast = MathUtils.smoothstep(environment.cloudCover, 0.45, 0.95);
    const daylight = replayDaylight3D(hour);
    const current = replaySun3D(hour);
    if (SOUTHERN_CIRCUITS.has(context.surroundings?.circuitKey ?? 0)) current.direction.z *= -1;
    current.direction.applyAxisAngle(UP, context.northAngle);
    light.sun = current;
    light.daylight = daylight;
    const low = 1 - MathUtils.smoothstep(Math.abs(current.altitude), 0.05, 0.42);
    light.sunset = low * daylight;
    light.floodlight = (1 - daylight) * floodlightGain;

    const clearDay = Math.sqrt(MathUtils.smoothstep(current.altitude, -0.1, 0.5));
    const zenith = color(0.03, 0.042, 0.078)
      .lerp(color(0.03, 0.05, 0.11), Math.min(1, daylight * 1.6))
      .lerp(color(0.13, 0.225, 0.41), clearDay * daylight);
    // Race venues light the air around them: a faint warm band is left at night.
    const horizon = color(0.15, 0.125, 0.11)
      .lerp(color(0.2, 0.19, 0.21), Math.min(1, daylight * 1.4))
      .lerp(color(0.55, 0.62, 0.7), clearDay * daylight);
    const grey = color(0.085, 0.084, 0.09).lerp(color(0.5, 0.53, 0.56), daylight * clearDay);
    zenith.lerp(grey, overcast * 0.94);
    horizon.lerp(grey.clone().multiplyScalar(1.12), overcast * 0.94);
    sky.zenith.value.copy(zenith);
    sky.horizon.value.copy(horizon);
    sky.band.value.copy(color(0.95, 0.36, 0.1)).multiplyScalar(light.sunset * (1 - overcast) * 0.8);
    const direct = current.strength * (1 - overcast * 0.93) * (1 - rainLevel);
    sky.glow.value.copy(current.color).multiplyScalar(direct * 1.5);
    sky.sunny.value = Math.max(light.sunset, direct);
    sky.disc.value = 40 * (1 - overcast);
    const skyLevel = zenith.clone().lerp(horizon, 0.45);
    sky.cloudLit.value
      .copy(current.color)
      .multiplyScalar(direct * 0.75)
      .add(skyLevel.clone().multiplyScalar(0.85));
    sky.cloudDark.value.copy(skyLevel).multiplyScalar(overcast ? 0.78 : 0.95);
    sky.cloudCover.value = environment.cloudCover;
    sky.sunDirection.value.copy(current.direction);
    const sunIrradiance = 4.4 * direct;
    sky.ground.value
      .copy(current.color)
      .multiplyScalar((sunIrradiance * Math.max(0, current.direction.y)) / Math.PI)
      .add(skyLevel)
      .multiply(color(0.13, 0.14, 0.09));

    // Blue skylight alone turns every shadow navy; light bounced off the ground warms it again.
    const overhead = zenith.clone().lerp(horizon, 0.3);
    const cool = overhead.b * 0.74;
    fill.sky.value
      .set(Math.max(0, cool - overhead.r), Math.max(0, cool - overhead.g), 0)
      .multiplyScalar(Math.PI * daylight);
    fill.spill.value.set(1, 0.9, 0.76).multiplyScalar((1 - daylight) * 0.6);
    fill.city.value.set(1, 0.66, 0.38).multiplyScalar((1 - daylight) * 0.28);

    sun.color.copy(current.color);
    sun.intensity = sunIrradiance;
    // Shadowed lights are part of every shader: switch them on at most once.
    sun.visible ||= sunIrradiance > 0.01;
    for (const spot of shadowLights) spot.visible ||= light.floodlight > 0;
    for (const lamp of lamps) lamp.visible = light.floodlight > 0;
    // Grazing light would stretch the shadow volume without end.
    const direction = current.direction.clone();
    direction.y = Math.max(direction.y, 0.07);
    direction.normalize();
    sun.position.copy(center).addScaledVector(direction, span * 4);
    farShadow.place(center, direction, circuitRadius, span * 1.5);
    if (sun.intensity > 0.01) farShadow.shadow.needsUpdate = true;

    // Visibility from about 45 km in dry air down to 3.5 km in rain.
    const visibility = MathUtils.lerp(45_000, 14_000, (humid / 100) ** 2) * (rainLevel ? 0.22 : 1);
    hazeDensity.value = 3 / meters(visibility);
    hazeScale.value = meters(rainLevel ? 110 : 450);
    renderer.toneMappingExposure =
      MathUtils.lerp(1.12, 1.06, daylight) * (1 + light.sunset * 0.55 + overcast * daylight * 0.4);
    rain.visible = rainLevel > 0;
    rainUniforms.color.value
      .copy(skyLevel)
      .multiplyScalar(1.6)
      .add(color(0.34, 0.33, 0.3).multiplyScalar(1 - daylight));

    if (!pmrem) {
      pmrem = new PMREMGenerator(renderer);
      (
        renderer.library as unknown as { addLight: (node: unknown, light: unknown) => void }
      ).addLight(FloodlightNode, Floodlight);
    }
    environmentTarget = pmrem.fromScene(captureScene, 0, 0.1, 100, {
      size: 128,
      renderTarget: environmentTarget ?? null,
    });
    reflections.update(renderer, environmentTarget);
    movementKey = "";
  };

  const forward = new Vector3();
  const updateShadows = (
    environment: ReplayEnvironment,
    camera: PerspectiveCamera,
    focus: Vector3,
  ) => {
    const reach = camera.position.distanceTo(focus);
    // Geometric steps keep one texel grid through small zooms.
    const radius = Math.max(meters(90), 1.3 ** Math.ceil(Math.log(reach * 2.6) / Math.log(1.3)));
    const key = `${environment.timeMs}:${focus.x.toFixed(5)}:${focus.z.toFixed(5)}:${radius.toFixed(5)}`;
    quietFrames = key === movementKey ? quietFrames + 1 : 0;
    movementKey = key;
    // Cars ease for a moment after a seek; then a still scene needs no more shadow passes.
    const moving = quietFrames < 45;
    const useNear = radius < span * 0.75;
    nearRadius.value = useNear ? radius : 0;
    if (useNear) {
      forward.subVectors(focus, camera.position).setY(0);
      if (forward.lengthSq() > 0) forward.setLength(radius * 0.3);
      nearCenter.value.copy(focus).add(forward);
      const direction = forward.subVectors(sun.position, center).normalize();
      nearShadow.place(nearCenter.value, direction, radius, Math.max(radius * 2, meters(700)));
      if (moving && sun.intensity > 0.01) nearShadow.shadow.needsUpdate = true;
    }

    trackLights.forEach((lamp, index) => {
      lamp.intensity = light.floodlight * lampPower(index);
    });
    const nearest = poleFrames
      .map((frame, index) => ({
        frame,
        lamp: trackLights[index],
        distance: Math.hypot(frame.point.x - focus.x, frame.point.z - focus.z),
      }))
      .filter(({ lamp }) => lamp)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, shadowLights.length + 1);
    const limit = nearest[shadowLights.length]?.distance ?? Infinity;
    shadowLights.forEach((spot, index) => {
      const entry = nearest[index];
      if (!entry) {
        spot.intensity = 0;
        return;
      }
      // The shadowed copy fades to the plain lamp before another mast takes its place.
      const share = Number.isFinite(limit)
        ? MathUtils.clamp((limit - entry.distance) / Math.max(limit * 0.35, 1e-6), 0, 1)
        : 1;
      const full = entry.lamp.intensity;
      entry.lamp.intensity = full * (1 - share);
      spot.position.copy(entry.lamp.position);
      spot.target.position.copy(entry.frame.point);
      spot.intensity = full * share;
      if (moving && useNear && spot.intensity > 0) spot.shadow.needsUpdate = true;
    });
  };

  const update = (
    environment: ReplayEnvironment,
    camera: PerspectiveCamera,
    renderer: WebGPURenderer,
    focus: Vector3 = camera.position,
  ): ReplayAtmosphereState3D => {
    updateLight(environment, renderer);
    updateShadows(environment, camera, focus);
    dome.position.copy(camera.position);
    dome.scale.setScalar(camera.far * 0.9);
    // The outer fog begins beyond the entire circuit even when overview zooms out.
    const cameraDistance = camera.position.distanceTo(center);
    const rainLevel = environment.rainfall;
    fogNear.value = cameraDistance + span * (rainLevel ? 1 : 2);
    fogFar.value = cameraDistance + span * (rainLevel ? 6 : 12);

    const time = (environment.timeMs / 1000) % 1_000_000;
    // Weather data gives the direction the wind comes from, clockwise from true north.
    const windAngle = MathUtils.degToRad(environment.windDirection) - context.northAngle;
    const windX = -Math.sin(windAngle),
      windZ = Math.cos(windAngle);
    const wind = Math.min(environment.windSpeed, 30);
    sky.cloudShift.value.set(-windX * time * wind * 0.00006, 0, -windZ * time * wind * 0.00006);
    if (rain.visible) {
      // Drops keep their screen size when the camera and its near plane pull back.
      const scale = Math.max(1, camera.near / meters(0.7));
      const box = meters(RAIN_BOX_METERS) * scale;
      const velocity = forward.set(windX * wind * 0.7, -RAIN_FALL_SPEED, windZ * wind * 0.7);
      const fall = velocity.clone();
      // A camera moving with a car sees the rain come towards it. Part of the speed reads best.
      const travel = camera.userData.velocity as Vector3 | undefined;
      if (travel) fall.addScaledVector(travel, -0.3);
      const stretch = Math.min(2.2, fall.length() / RAIN_FALL_SPEED);
      rainUniforms.fall.value.copy(fall).normalize();
      rainUniforms.box.value = box;
      rainUniforms.length.value = meters(0.2) * scale * stretch;
      rainUniforms.width.value = meters(0.01) * scale;
      const height = Math.max(1, renderer.domElement.height);
      rainUniforms.pixel.value = (2.4 * Math.tan(MathUtils.degToRad(camera.fov / 2))) / height;
      // From high above, single drops give way to haze.
      rainUniforms.opacity.value = (rainLevel * 0.6) / (1 + (scale - 1) * 0.12);
      const wrap = (speed: number, position: number) => {
        const shift = (speed * time) / RAIN_BOX_METERS - position / box;
        return shift - Math.floor(shift);
      };
      rainUniforms.shift.value.set(
        wrap(velocity.x, camera.position.x),
        wrap(velocity.y, camera.position.y),
        wrap(velocity.z, camera.position.z),
      );
    }
    return {
      daylight: light.daylight,
      sunset: light.sunset,
      night: 1 - light.daylight,
      wetness: environment.rainfall,
      rainLevel,
      floodlightLevel: light.floodlight,
      sunDirection: sky.sunDirection.value,
      timeSeconds: time,
      camera,
      focus,
    };
  };
  return {
    update,
    volumetricLights: shadowLights,
    dispose() {
      for (const spot of shadowLights) spot.dispose();
      sunShadowNode.dispose();
      for (const rig of [nearShadow, farShadow]) {
        (rig.node as unknown as { dispose(): void }).dispose();
        rig.shadow.dispose();
      }
      sun.dispose();
      ambient.dispose();
      area.map.dispose();
      scene.environmentNode = null;
      reflections.dispose();
      environmentTarget?.dispose();
      pmrem?.dispose();
      captureDome.material.dispose();
      skyGeometry.dispose();
    },
  };
}
