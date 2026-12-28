import {
  attribute,
  BRDF_GGX,
  BRDF_Lambert,
  cameraViewMatrix,
  diffuseColor,
  Fn,
  faceDirection,
  float,
  fwidth,
  hash,
  materialColor,
  metalness,
  mix,
  normalView,
  normalWorldGeometry,
  positionView,
  positionWorld,
  roughness,
  select,
  smoothstep,
  specularColor,
  texture,
  transformDirection,
  uniform,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import {
  BufferAttribute,
  type BufferGeometry,
  Color,
  DataTexture,
  DoubleSide,
  ImageBitmapLoader,
  type LightingModelDirectInput,
  LinearFilter,
  LinearMipmapLinearFilter,
  type Material,
  type MaterialParameters,
  MeshStandardNodeMaterial,
  NoColorSpace,
  type Node,
  type NodeBuilder,
  PhysicalLightingModel,
  RepeatWrapping,
  RGBAFormat,
  SRGBColorSpace,
  Texture,
  UnsignedByteType,
} from "three/webgpu";

export const replayWorldUvs3D = (positions: ArrayLike<number>, scale = 80) => {
  const uvs = new Float32Array((positions.length / 3) * 2);
  for (let source = 0, target = 0; source < positions.length; source += 3, target += 2) {
    uvs[target] = positions[source] * scale;
    uvs[target + 1] = positions[source + 2] * scale;
  }
  return uvs;
};

/** Tileable crossing waves break up broad water reflections without a downloaded normal map. */
export const createReplayWaterTexture3D = () => {
  const size = 128;
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const u = (x / size) * Math.PI * 2;
      const v = (y / size) * Math.PI * 2;
      const waves =
        Math.sin(u * 3 + v * 2) * 0.48 +
        Math.sin(u * -2 + v * 5 + 1.1) * 0.31 +
        Math.sin(u * 7 - v + 0.7) * 0.21;
      const height = Math.round(128 + waves * 42);
      const index = (y * size + x) * 4;
      pixels.set([height, height, height, 255], index);
    }
  const texture = new DataTexture(pixels, size, size, RGBAFormat, UnsignedByteType);
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
};

/** Small repeatable height tile gives asphalt close-up grain without an asset fetch. */
export const createReplayAsphaltTexture3D = () => {
  const size = 128;
  const pixels = new Uint8Array(size * size * 4);
  let seed = 0x5f3759df;
  for (let index = 0; index < pixels.length; index += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    const grain = 104 + ((seed >>> 24) * 48) / 255;
    pixels.set([grain, grain, grain, 255], index);
  }
  const texture = new DataTexture(pixels, size, size, RGBAFormat, UnsignedByteType);
  texture.wrapS = texture.wrapT = RepeatWrapping;
  texture.repeat.set(1, 1);
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
};

type FloatNode = Node<"float">;
type Vec2Node = Node<"vec2">;
type Vec3Node = Node<"vec3">;
type Rgb = readonly [number, number, number];

/** World units per metre; bundles carry the fitted value, other replays use the typical one. */
export const replayMetersToWorld3D = (surroundings?: { metersToWorld: number } | null) =>
  surroundings?.metersToWorld ?? 0.0006;

/**
 * Optional vertex attributes. A material falls back to world-space projection without them.
 * - trackSpace vec3: metres right of the centre line, metres along the lap, rubber (0 clean, 1 normal, 2 braking zone)
 * - surfaceUv vec2: metres along a wall, metres above its base (armco, fence, tyre wall, concrete, roof)
 * - groundInfo vec2: mowing stripes 0..1, dryness (0 lush, 1 parched, 2 bare sand)
 * - building vec4: seed 0..1, base height in world units, building height in metres, facade kind
 * - wall vec2: metres along this wall, wall length in metres (fits whole windows between corners)
 * The standard `color` attribute and instance colours multiply every material, so white is neutral.
 */
export const REPLAY_MATERIAL_ATTRIBUTES_3D = {
  trackSpace: "trackSpace",
  surfaceUv: "surfaceUv",
  groundInfo: "groundInfo",
  building: "building",
  wall: "wall",
} as const;

export const REPLAY_FACADE_KINDS_3D = { masonry: 0, office: 1, cladding: 2 } as const;

/** Linear `color` multipliers for the ground material. */
export const REPLAY_GROUND_TINTS_3D = {
  lawn: [1, 1, 1],
  park: [0.88, 0.95, 0.9],
  field: [1.25, 1.08, 0.95],
  crop: [1.75, 1.28, 1.35],
  wood: [0.48, 0.55, 0.55],
  /** With dryness 2: desert sand and brown soil. */
  sand: [1, 1, 1],
  earth: [0.5, 0.42, 0.4],
} as const satisfies Record<string, Rgb>;

export type ReplayMaterialState3D = {
  daylight: number;
  night: number;
  wetness: number;
  /** Replay time, never wall-clock time. */
  timeSeconds: number;
};

/**
 * Mean linear albedo and roughness of each file; also the flat look before and without it.
 * `grain` is the size in metres of its stones or tufts.
 */
const SURFACES = {
  asphalt: { color: [0.082, 0.081, 0.079], roughness: 0.86, grain: 0.012 },
  grass: { color: [0.092, 0.122, 0.038], roughness: 0.92, grain: 0.04 },
  gravel: { color: [0.37, 0.305, 0.205], roughness: 0.93, grain: 0.025 },
  concrete: { color: [0.37, 0.36, 0.335], roughness: 0.84, grain: 0.02 },
} as const satisfies Record<string, { color: Rgb; roughness: number; grain: number }>;

const flatTexture = (color: Rgb, colorSpace: typeof NoColorSpace | typeof SRGBColorSpace) => {
  const value = new Color().setRGB(...color);
  if (colorSpace === SRGBColorSpace) value.convertLinearToSRGB();
  const map = new DataTexture(
    new Uint8Array([...value.toArray().map((channel) => Math.round(channel * 255)), 255]),
    1,
    1,
  );
  map.colorSpace = colorSpace;
  map.wrapS = map.wrapT = RepeatWrapping;
  // The shader is compiled for this placeholder: nearest filters would drop filtering for good.
  map.magFilter = LinearFilter;
  map.minFilter = LinearMipmapLinearFilter;
  map.needsUpdate = true;
  return map;
};

/** Reads a vertex attribute, or the fallback on geometry that does not carry it. */
const optional = <T extends "vec2" | "vec3" | "vec4">(
  name: string,
  type: T,
  fallback: Node<T>,
): Node<T> =>
  Fn((builder: NodeBuilder) =>
    builder.geometry?.hasAttribute(name) ? attribute(name, type) : fallback,
  )() as unknown as Node<T>;

const asFloat = (value: FloatNode | number) => (typeof value === "number" ? float(value) : value);

/** Box-filtered stripe of `width` centred in each unit cell; settles to its mean when tiny. */
const cellBand = (
  cell: FloatNode,
  width: FloatNode | number,
  center: FloatNode | number = 0.5,
  [fadeStart, fadeEnd] = [0.35, 0.9],
) => {
  const footprint = fwidth(cell).max(1e-5);
  const edge = asFloat(width)
    .mul(0.5)
    .sub(cell.fract().sub(center).abs())
    .div(footprint)
    .add(0.5)
    .clamp();
  return mix(edge, asFloat(width), smoothstep(fadeStart, fadeEnd, footprint));
};

/**
 * Standard shading without the multi-scatter term for direct lights. That term costs two texture
 * lookups per light and adds almost nothing at these reflectances; image-based light keeps it.
 */
class ReplayLightingModel3D extends PhysicalLightingModel {
  private diffuse: Vec3Node = vec3(0);
  private specular: Vec3Node = vec3(0);

  override start(builder: NodeBuilder) {
    const albedo = diffuseColor.rgb as unknown as Vec3Node;
    const reflectance = specularColor as unknown as Vec3Node;
    this.diffuse = albedo.mul(metalness.oneMinus()).toVar();
    this.specular = mix(reflectance, albedo, metalness).toVar();
    super.start(builder);
  }

  override direct({ lightDirection, lightColor, reflectedLight }: LightingModelDirectInput) {
    const irradiance = normalView
      .dot(lightDirection as Vec3Node)
      .clamp()
      .mul(lightColor as Vec3Node);
    const lobe = BRDF_GGX({ lightDirection, f0: this.specular, f90: float(1), roughness });
    (reflectedLight.directDiffuse as Vec3Node).addAssign(
      irradiance.mul(BRDF_Lambert({ diffuseColor: this.diffuse }) as unknown as Vec3Node),
    );
    (reflectedLight.directSpecular as Vec3Node).addAssign(
      irradiance.mul(lobe as unknown as Vec3Node),
    );
  }
}

class ReplayStandardMaterial3D extends MeshStandardNodeMaterial {
  override setupLightingModel() {
    return new ReplayLightingModel3D();
  }
}

const REPLAY_IMAGE_FILES = [
  ...["asphalt", "grass", "gravel", "concrete"].flatMap((name) => [
    `${name}-color.webp`,
    `${name}-detail.jpg`,
  ]),
  "noise.png",
  "water-normal.jpg",
  "land-trees-color.webp",
  "land-trees-normal.webp",
];

/** Every image of the 3D world, fetched and decoded off the main thread from the moment of the call. */
export const fetchReplayImages3D = () => {
  const loader = new ImageBitmapLoader().setOptions({
    imageOrientation: "none",
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
  });
  const images = new Map(
    REPLAY_IMAGE_FILES.map((file) => [
      file,
      loader.loadAsync(`/textures/${file}`).catch((error) => {
        console.warn(`3D texture ${file} unavailable; using its flat colour`, error);
        return null;
      }),
    ]),
  );
  return {
    get: (file: string) => images.get(file) ?? Promise.resolve(null),
    dispose: () => {
      for (const image of images.values()) void image.then((bitmap) => bitmap?.close());
    },
  };
};
export type ReplayImages3D = ReturnType<typeof fetchReplayImages3D>;

export const createReplayMaterials3D = ({
  metersToWorld = 0.0006,
  maxAnisotropy = 8,
}: {
  metersToWorld?: number;
  maxAnisotropy?: number;
} = {}) => {
  const uniforms = {
    wetness: uniform(0),
    daylight: uniform(1),
    night: uniform(0),
    /** Multiplies lit windows, whose radiance spans about 0.5 to 4. */
    windowGlow: uniform(1),
    waveOffset: uniform(0),
  };
  const { wetness, night } = uniforms;
  const materials = new Set<Material>();
  const placeholders: Texture[] = [];
  const loaded: Texture[] = [];
  const slots: { file: string; node: ReturnType<typeof texture>; srgb: boolean }[] = [];

  const slot = (file: string, color: Rgb, srgb = false) => {
    const map = flatTexture(color, srgb ? SRGBColorSpace : NoColorSpace);
    const node = texture(map);
    placeholders.push(map);
    slots.push({ file, node, srgb });
    return node;
  };
  const surfaceSet = (name: keyof typeof SURFACES) => ({
    ...SURFACES[name],
    map: slot(`${name}-color.webp`, SURFACES[name].color, true),
    detail: slot(`${name}-detail.jpg`, [0.5, 0.5, SURFACES[name].roughness]),
  });
  const sets = {
    asphalt: surfaceSet("asphalt"),
    grass: surfaceSet("grass"),
    gravel: surfaceSet("gravel"),
    concrete: surfaceSet("concrete"),
  };
  // R broad, G fine, B a second broad field: replaces noise loops in the shaders.
  const noiseMap = slot("noise.png", [0.5, 0.5, 0.5]);
  const waveMap = slot("water-normal.jpg", [0.5, 0.5, 1]);
  const noise = (uv: Vec2Node) => noiseMap.sample(uv).rgb as unknown as Vec3Node;

  const meters = positionWorld.div(metersToWorld);
  const ground = meters.xz;
  /** Metres per pixel; warped patterns fade by this because their own derivative can cancel. */
  const groundFootprint = fwidth(ground).length();
  const distance = positionView.length().div(metersToWorld);
  const faceNormal = normalWorldGeometry.mul(faceDirection);
  const isTop = faceNormal.y.abs().greaterThan(0.5);
  const alongX = faceNormal.x.abs().greaterThan(faceNormal.z.abs());
  const planar = select(isTop, ground, vec2(select(alongX, meters.z, meters.x), meters.y));
  const surfaceUv = optional("surfaceUv", "vec2", planar);
  const track = optional("trackSpace", "vec3", vec3(ground, 0));

  const viewNormal = (world: Vec3Node) => transformDirection(world.normalize(), cameraViewMatrix);
  const groundNormal = (slope: Vec2Node) =>
    viewNormal(faceNormal.add(vec3(slope.x, 0, slope.y.negate())));
  const wallNormal = (slope: Vec2Node) =>
    viewNormal(
      faceNormal.add(
        select(
          isTop,
          vec3(slope.x, 0, slope.y.negate()),
          vec3(faceNormal.z, 0, faceNormal.x.negate())
            .mul(slope.x)
            .add(vec3(0, slope.y, 0)),
        ),
      ),
    );

  const turn = (uv: Vec2Node, angle: number) =>
    vec2(
      uv.x.mul(Math.cos(angle)).sub(uv.y.mul(Math.sin(angle))),
      uv.x.mul(Math.sin(angle)).add(uv.y.mul(Math.cos(angle))),
    );

  /**
   * Mipmaps average the photo's grain; it gives way to its mean before the tile repeat shows.
   * Soft noise carries the metre-sized variation, because an enlarged photo shows giant stones.
   */
  const sampleSurface = (
    set: (typeof sets)[keyof typeof sets],
    uv: Vec2Node,
    tile: number,
    bump = 1,
  ) => {
    const mean = vec3(...set.color);
    const photo = set.map.sample(uv.div(tile)).rgb as unknown as Vec3Node;
    const detail = set.detail.sample(uv.div(tile)).rgb as unknown as Vec3Node;
    const footprint = fwidth(uv).length();
    const grain = smoothstep(set.grain * 2, set.grain * 10, footprint).oneMinus();
    const soft = noise(turn(uv, 0.64).div(tile * 4.7));
    const softFade = smoothstep(tile * 0.05, tile * 0.3, footprint).oneMinus();
    const variation = soft.x.add(soft.y).sub(1).mul(softFade).mul(0.09).add(1);
    return {
      color: mix(mean, photo, grain).mul(variation),
      slope: detail.xy.mul(2).sub(1).mul(grain.mul(bump)),
      roughness: mix(float(set.roughness), detail.z, grain),
    };
  };

  /** Water film: darker, smoother, and flat inside puddles. */
  const wet = (
    color: Vec3Node,
    roughness: FloatNode,
    slope: Vec2Node,
    puddle: FloatNode,
    absorb = 0.45,
  ) => ({
    color: color.mul(mix(float(1), float(1 - absorb), wetness)).mul(puddle.mul(0.25).oneMinus()),
    roughness: mix(mix(roughness, roughness.mul(0.42), wetness), float(0.07), puddle),
    slope: slope.mul(mix(float(1), float(0.55), wetness)).mul(puddle.mul(0.94).oneMinus()),
  });
  const noPuddle = float(0);
  const puddles = (field: FloatNode, amount: FloatNode | number = 1) =>
    smoothstep(0, 0.16, field.sub(mix(float(1), float(0.6), wetness)))
      .mul(wetness)
      .mul(amount);

  const make = (
    name: string,
    nodes: {
      color: Vec3Node;
      roughness: FloatNode;
      normal?: Vec3Node;
      metalness?: FloatNode | number;
      emissive?: Vec3Node;
      opacity?: FloatNode;
    },
    parameters: MaterialParameters = {},
  ) => {
    const material = new ReplayStandardMaterial3D({ vertexColors: true, ...parameters });
    material.name = `replay-${name}`;
    material.colorNode = nodes.color.mul(materialColor as unknown as Vec3Node);
    material.roughnessNode = nodes.roughness;
    material.metalnessNode = asFloat(nodes.metalness ?? 0);
    if (nodes.normal) material.normalNode = nodes.normal;
    if (nodes.emissive) material.emissiveNode = nodes.emissive;
    if (nodes.opacity) material.opacityNode = nodes.opacity;
    materials.add(material);
    return material;
  };

  const asphaltMaterial = (name: string, { onTrack = false, brightness = 1, puddle = 1 } = {}) => {
    const surface = sampleSurface(sets.asphalt, ground, 3.2, 0.7);
    const macro = noise(turn(ground, 0.37).div(73));
    const patchy = smoothstep(200, 1100, distance).mul(0.8).oneMinus();
    let color = surface.color.mul(brightness).mul(macro.x.sub(0.5).mul(0.32).mul(patchy).add(1));
    let roughness = surface.roughness;
    let water = puddles(macro.z, puddle);
    if (onTrack) {
      const lateral = track.x,
        lap = track.y,
        load = track.z;
      const wander = lap.div(83).sin().mul(0.55).add(lap.div(211).sin().mul(0.6));
      const streaks = noise(vec2(lateral.div(5.3), lap.div(190)));
      const line = smoothstep(0.9, 4.6, lateral.sub(wander).abs()).oneMinus();
      const rubber = line
        .mul(load.clamp(0, 2))
        .mul(mix(0.62, 1.2, streaks.x))
        .clamp(0, 1.3);
      const marks = smoothstep(0.57, 0.72, streaks.y)
        .mul(load.clamp(0, 2))
        .mul(line.mul(0.75).add(0.12));
      // Paver lanes: slightly different batches, with a sealed joint between them.
      const lane = lateral.div(4.4).add(0.5);
      const batch = hash(lane.floor().add(64).add(lap.div(173).floor().mul(131)));
      const joint = cellBand(lane, 0.012, 0).add(cellBand(lap.div(173), 0.0005, 0));
      color = color
        .mul(mix(0.94, 1.06, batch))
        .mul(rubber.mul(0.42).add(marks.mul(0.3)).min(0.62).oneMinus())
        .mul(joint.mul(0.4).min(0.4).oneMinus());
      roughness = roughness.sub(rubber.mul(0.14));
      water = water.mul(line.mul(0.55).oneMinus());
    }
    const result = wet(color, roughness, surface.slope, water, 0.52);
    return make(name, { ...result, normal: groundNormal(result.slope) });
  };

  const paintedMaterial = (name: string, albedo: Vec3Node, wear: number, bump = 0.5) => {
    const surface = sampleSurface(sets.asphalt, ground, 3.2, bump);
    const grime = noise(ground.div(23));
    const worn = smoothstep(0.62 - wear * 0.2, 0.95, grime.y.mul(0.7).add(grime.x.mul(0.3))).mul(
      wear,
    );
    const relief = surface.color.y.div(SURFACES.asphalt.color[1]).clamp(0.5, 1.5);
    const color = mix(
      albedo.mul(mix(float(1), relief, 0.22)).mul(mix(0.86, 1.04, grime.x)),
      surface.color,
      worn,
    );
    const result = wet(
      color,
      surface.roughness.mul(0.78),
      surface.slope,
      puddles(grime.z, 0.6),
      0.25,
    );
    return make(name, { ...result, normal: groundNormal(result.slope) });
  };

  const kerbColor = Fn((builder: NodeBuilder) => {
    if (builder.geometry?.hasAttribute("color")) return vec3(0.72, 0.71, 0.68);
    return mix(vec3(0.7, 0.69, 0.66), vec3(0.48, 0.022, 0.018), cellBand(track.y.div(4), 0.5));
  })() as unknown as Vec3Node;

  const gravelMaterial = () => {
    const surface = sampleSurface(sets.gravel, ground, 2.4, 1.2);
    const macro = noise(ground.div(47));
    // Raked furrows left by the tractor.
    const rake = ground.x.mul(0.8).add(ground.y.mul(0.6)).add(macro.x.mul(1.5));
    const rakeFade = smoothstep(0.2, 0.5, groundFootprint).oneMinus().mul(0.08);
    const furrow = rake
      .mul(Math.PI * 2)
      .sin()
      .mul(rakeFade);
    const color = surface.color.mul(mix(0.8, 1.18, macro.x)).mul(furrow.mul(0.6).add(1));
    const result = wet(
      color,
      surface.roughness,
      surface.slope.add(vec2(0.8, -0.6).mul(furrow)),
      noPuddle,
      0.42,
    );
    return make("gravel", { ...result, normal: groundNormal(result.slope) });
  };

  const groundMaterial = () => {
    const info = optional("groundInfo", "vec2", vec2(0, 0));
    const surface = sampleSurface(sets.grass, ground, 2.6, 1);
    const broad = noise(turn(ground, 0.31).div(1370));
    const patch = noise(turn(ground, 0.83).div(310));
    const vary = broad.x.sub(0.5).mul(0.55).add(patch.z.sub(0.5).mul(0.35));
    const dry = info.y.add(vary).clamp();
    // Past 1 the grass thins out into sand, which keeps tufts where the noise is low.
    const sand = smoothstep(0.95, 1.5, info.y.add(vary.mul(0.5)));
    const grain = sets.gravel.map.sample(ground.div(1.3)).y.div(SURFACES.gravel.color[1]);
    const grainFade = smoothstep(0.05, 0.25, groundFootprint).oneMinus().mul(0.35);
    const ripple = ground.x.mul(0.94).add(ground.y.mul(0.34)).add(patch.x.mul(30)).div(1.7);
    const rippleFade = smoothstep(0.3, 0.8, groundFootprint).oneMinus().mul(sand);
    const ripples = ripple
      .mul(Math.PI * 2)
      .sin()
      .mul(rippleFade)
      .mul(0.05);
    const sandColor = vec3(0.43, 0.32, 0.2)
      .mul(mix(float(1), grain.clamp(0.4, 1.6), grainFade))
      .mul(mix(0.82, 1.14, broad.z));
    const stripe = ground.x.mul(0.86).add(ground.y.mul(0.51)).div(11);
    const mow = cellBand(stripe, 0.5).sub(0.5).mul(info.x).mul(0.16);
    const lawn = surface.color
      .mul(mix(vec3(0.95, 1, 0.84), vec3(1.75, 1.13, 1.2), dry))
      .mul(mow.add(1));
    const color = mix(lawn, sandColor, sand)
      .mul(mix(0.84, 1.14, patch.x))
      .mul(mix(0.92, 1.08, patch.y));
    const slope = surface.slope.mul(sand.mul(0.8).oneMinus()).add(vec2(0.94, -0.34).mul(ripples));
    const result = wet(color, surface.roughness, slope, noPuddle, 0.28);
    return make("ground", {
      color: result.color,
      roughness: result.roughness.max(0.55),
      normal: groundNormal(result.slope),
    });
  };

  const concreteMaterial = () => {
    const surface = sampleSurface(sets.concrete, surfaceUv, 3.5, 0.6);
    const stain = noise(surfaceUv.div(vec2(17, 9)));
    const color = surface.color.mul(mix(0.72, 1.14, stain.x));
    const result = wet(
      color,
      surface.roughness,
      surface.slope,
      puddles(stain.z, select(isTop, 0.8, 0)),
      0.35,
    );
    return make("concrete", { ...result, normal: wallNormal(result.slope) });
  };

  const armcoMaterial = () => {
    // W-beam rails 0.31 m tall: two crests per rail and a dark gap between rails.
    const rail = surfaceUv.y.div(0.31);
    const railFade = smoothstep(0.2, 0.7, fwidth(rail)).oneMinus();
    const profile = rail
      .mul(Math.PI * 4)
      .sin()
      .mul(railFade)
      .mul(0.75);
    const gap = cellBand(rail, 0.09, 0);
    const bolt = cellBand(surfaceUv.x.div(2), 0.03, 0.5).mul(cellBand(rail, 0.16));
    const stain = noise(vec2(surfaceUv.x.div(23), surfaceUv.y.div(5)));
    const grime = stain.x.mul(stain.y).mul(0.35).add(gap.mul(0.75)).add(bolt.mul(0.4)).clamp();
    return make("armco", {
      color: mix(vec3(0.56, 0.57, 0.57), vec3(0.12, 0.11, 0.1), grime),
      roughness: mix(float(0.48), float(0.8), grime).sub(wetness.mul(0.15)),
      metalness: mix(float(0.45), float(0.05), grime),
      normal: wallNormal(vec2(0, profile)),
    });
  };

  const fenceMaterial = () => {
    // 5 cm mesh plus tension cables every metre and posts every 4 m, filtered to steady coverage.
    const u = surfaceUv.x.div(0.075),
      v = surfaceUv.y.div(0.075);
    // Wires thinner than half a pixel beat against the grid, so they turn even before that.
    const wire = (cell: FloatNode) => cellBand(cell, 0.085, 0.5, [0.07, 0.17]);
    const mesh = wire(u.add(v))
      .add(wire(u.sub(v)))
      .min(1);
    const cable = cellBand(surfaceUv.y.add(0.5), 0.028);
    const post = cellBand(surfaceUv.x.div(4), 0.026, 0);
    const solid = cable.max(post);
    return make(
      "fence",
      {
        color: mix(vec3(0.3, 0.31, 0.31), vec3(0.42, 0.43, 0.43), post),
        roughness: float(0.5),
        metalness: 0.55,
        opacity: solid.max(mesh),
      },
      { transparent: true, depthWrite: false, side: DoubleSide, forceSinglePass: true },
    );
  };

  const tyreWallMaterial = () => {
    const column = surfaceUv.x.div(0.66),
      row = surfaceUv.y.div(0.22);
    const relief = smoothstep(0.3, 0.8, fwidth(row)).oneMinus();
    // Stacked treads: slope and shade grow towards each edge like a cylinder.
    const across = column.fract().sub(0.5).mul(2),
      up = row.fract().sub(0.5).mul(2);
    const round = (side: FloatNode) => side.div(side.mul(side).mul(0.9).oneMinus().sqrt());
    const bulge = vec2(round(across), round(up).mul(0.5)).mul(relief);
    const groove = mix(float(0.45), across.pow4().mul(0.95).max(up.pow4().mul(0.85)), relief);
    const painted = cellBand(column.div(8), 0.5);
    const scuff = noise(surfaceUv.div(vec2(4, 2)));
    const paint = mix(vec3(0.6, 0.59, 0.56), vec3(0.4, 0.02, 0.018), painted).mul(
      mix(0.55, 1.05, scuff.y),
    );
    const band = smoothstep(0.6, 0.62, surfaceUv.y).mul(
      smoothstep(0.86, 0.88, surfaceUv.y).oneMinus(),
    );
    return make("tyre-wall", {
      color: mix(vec3(0.028, 0.028, 0.029), paint, band).mul(groove.oneMinus()),
      roughness: mix(float(0.88), float(0.45), wetness),
      normal: wallNormal(bulge),
    });
  };

  const facadeMaterial = () => {
    const building = optional("building", "vec4", vec4(0.37, 0, 12, 0));
    const tangentUv = vec2(meters.x.mul(faceNormal.z).sub(meters.z.mul(faceNormal.x)), 0);
    const wall = optional("wall", "vec2", tangentUv);
    const seed = building.x.mul(4096).round();
    const pick = (salt: number) => hash(seed.add(salt * 8192));
    const height = positionWorld.y.sub(building.y).div(metersToWorld);
    const office = building.w.sub(1).abs().lessThan(0.5);
    const cladding = building.w.greaterThan(1.5);

    const bay = select(office, 1.6, select(cladding, 5.5, 3.1));
    const bays = select(wall.y.greaterThan(0), wall.y.div(bay).round().max(1), 0);
    const column = select(
      wall.y.greaterThan(0),
      wall.x.div(wall.y.max(0.01)).mul(bays),
      wall.x.div(bay),
    );
    const storey = height.div(3.3);
    const width = select(office, 0.9, select(cladding, 0.72, mix(0.34, 0.52, pick(8))));
    const tall = select(office, 0.66, select(cladding, 0.24, mix(0.42, 0.58, pick(9))));
    const middle = select(cladding, 0.72, 0.56);
    // Whole storeys only, and sheds keep one high strip of glazing.
    const top = building.z.div(3.3).add(0.1).floor();
    const floorIndex = storey.floor();
    const hasFloor = select(
      cladding,
      floorIndex.equal(top.sub(1).max(0)).and(pick(5).greaterThan(0.45)),
      floorIndex.greaterThanEqual(0).and(floorIndex.lessThan(top)),
    );
    const roomy = wall.y.lessThanEqual(0).or(wall.y.greaterThan(1.8));
    const opening = select(hasFloor.and(roomy), float(1), float(0));
    // The box filter is only exact for bands wider than a pixel, so windows average out early.
    const pane = (grow: number) =>
      cellBand(column, width.add(grow), 0.5, [0.15, 0.45])
        .mul(cellBand(storey, tall.add(grow), middle, [0.1, 0.32]))
        .mul(opening);
    const window = pane(0);
    const reveal = pane(0.05).sub(window).clamp();

    const columnFade = smoothstep(0.15, 0.4, fwidth(column));
    const floorFade = smoothstep(0.1, 0.32, fwidth(storey));
    const roomFade = columnFade.max(floorFade);
    const bayIndex = column.floor().add(8192);
    const level = floorIndex.add(8).mul(1024).add(seed.mul(17));
    const cell = bayIndex.add(level);
    const perRoom = (salt: number) => hash(cell.add(salt));
    const perFloor = (salt: number) => hash(level.add(salt));
    const settle = (value: FloatNode, average: FloatNode | number) =>
      mix(value, asFloat(average), roomFade);

    // About 25 to 45 % of rooms are lit, and more in the towers that serve as hotels.
    const hotel = building.z.greaterThan(45).and(pick(10).lessThan(0.35));
    const share = select(hotel, 0.55, select(cladding, 0.12, mix(0.21, 0.46, pick(7))));
    const uneven = select(office.and(hotel.not()), 0.7, 0.25);
    const floorShare = share.mul(perFloor(31337).mul(2).sub(1).mul(uneven).add(1));
    // Neighbouring windows share a room; a shift per floor keeps rooms from stacking in columns.
    const roomIndex = bayIndex
      .add(perFloor(4243).mul(8).floor())
      .div(select(office, 3, 2))
      .floor();
    const perLamp = (salt: number) => hash(roomIndex.add(level).add(salt));
    const occupied = perLamp(555555).lessThan(floorShare);
    const litShare = (value: FloatNode) => value.mul(0.8).add(0.08);
    // Windows merge into their room, rooms into the floor and floors into the building, each
    // once it covers too few pixels. Every step keeps the mean.
    const lampColumnFade = smoothstep(0.55, 1.3, fwidth(column));
    const lampFloorFade = smoothstep(0.2, 0.5, fwidth(storey));
    const lampFade = lampColumnFade.max(lampFloorFade);
    const roomShare = select(occupied, float(0.88), float(0.08));
    const lit = mix(
      mix(
        mix(
          select(perRoom(0).lessThan(roomShare), float(1), float(0)),
          roomShare,
          smoothstep(0.2, 0.45, fwidth(column)),
        ),
        litShare(floorShare),
        lampColumnFade,
      ),
      litShare(share),
      lampFloorFade,
    );
    // Offices share a lamp colour per floor, neutral to cool; homes and hotels are mostly warm.
    const own = perLamp(191919);
    const warmth = select(
      office.and(hotel.not()),
      mix(mix(own, perFloor(7177), 0.65), 0.5, lampFade)
        .mul(0.55)
        .add(0.25),
      mix(own.mul(own), 0.33, lampFade).mul(0.85),
    )
      .add(pick(11).sub(0.5).mul(0.25))
      .clamp();
    const lamp = mix(
      mix(vec3(1, 0.46, 0.17), vec3(1, 0.76, 0.5), warmth.mul(2).clamp()),
      vec3(0.78, 0.9, 1),
      warmth.mul(2).sub(1).clamp(),
    );
    // Most rooms are dim and a few pass 1 in linear light, where bloom picks them up.
    const tone = perLamp(77777);
    const glow = mix(tone.pow4().mul(1.5).add(0.06), 0.36, lampFade).mul(
      settle(perRoom(77777), 0.5).mul(0.6).add(0.7),
    );
    // Half the windows have a blind, drawn down by a different amount.
    const within = storey.fract().sub(middle).div(tall).add(0.5);
    const drawn = smoothstep(0.45, 1, perRoom(424242));
    const blind = settle(
      within
        .sub(drawn.oneMinus())
        .div(fwidth(storey).div(tall).max(1e-4))
        .add(0.5)
        .clamp()
        .mul(smoothstep(0, 0.02, drawn)),
      0.275,
    );

    const choose = (value: FloatNode, tones: Rgb[]) =>
      tones
        .slice(1)
        .reduce<Vec3Node>(
          (rest, color, index) =>
            select(value.lessThan((index + 1) / tones.length), rest, vec3(...color)),
          vec3(...tones[0]),
        );
    const palette = pick(1);
    const masonry = choose(palette, [
      [0.25, 0.1, 0.06],
      [0.55, 0.41, 0.27],
      [0.65, 0.63, 0.58],
      [0.46, 0.34, 0.21],
      [0.19, 0.12, 0.085],
      [0.36, 0.35, 0.325],
      [0.6, 0.52, 0.39],
      [0.46, 0.25, 0.15],
    ]);
    const panel = choose(palette, [
      [0.62, 0.61, 0.58],
      [0.42, 0.395, 0.36],
      [0.52, 0.44, 0.32],
      [0.13, 0.13, 0.13],
      [0.5, 0.5, 0.48],
      [0.27, 0.085, 0.06],
      [0.16, 0.2, 0.14],
    ]);
    const spandrel = choose(palette, [
      [0.36, 0.35, 0.325],
      [0.46, 0.37, 0.26],
      [0.6, 0.59, 0.56],
      [0.1, 0.1, 0.1],
    ]);
    // Small low houses often have clay tiles; the rest get felt, gravel or pale membrane.
    const clay = building.w
      .lessThan(0.5)
      .and(building.z.lessThan(13))
      .and(pick(6).greaterThan(0.5));
    const roofTone = select(
      clay,
      mix(vec3(0.24, 0.11, 0.07), vec3(0.4, 0.2, 0.125), pick(2)),
      mix(vec3(0.075, 0.075, 0.078), vec3(0.4, 0.385, 0.355), pick(2)),
    );
    const grimeUv = select(
      isTop,
      turn(ground, 0.53).div(38),
      vec2(wall.x.div(31), height.div(21)),
    ).add(vec2(pick(12), pick(13)).mul(7));
    // The small tile leaves before its repeat shows on a large roof; the wide one stays.
    const grimeFade = smoothstep(0.004, 0.015, fwidth(grimeUv).length());
    const grime = mix(noise(grimeUv).x, 0.5, grimeFade)
      .mul(0.5)
      .add(noise(turn(grimeUv, 0.83).div(4.7)).x.mul(0.5));
    const rib = wall.x.div(0.3);
    const ribs = select(
      cladding.and(isTop.not()),
      rib
        .mul(Math.PI * 2)
        .sin()
        .mul(smoothstep(0.12, 0.35, fwidth(rib)).oneMinus()),
      0,
    );
    const wallTone = select(office, spandrel, select(cladding, panel, masonry));
    const base = smoothstep(0, 1.4, height).mul(0.22).add(0.78);
    const surface = select(isTop, roofTone, wallTone.mul(base))
      .mul(mix(pick(3).mul(0.2).add(0.72), float(1.12), grime))
      .mul(reveal.mul(0.55).oneMinus());

    const glass = select(isTop, float(0), window);
    // Mostly mirror: `metalness` turns this colour into about 10 % sky reflection over a dark room.
    // Only tall towers wear blue solar glass.
    const mirror = select(
      office,
      select(building.z.greaterThan(24), vec3(0.17, 0.225, 0.255), vec3(0.15, 0.15, 0.14)),
      vec3(0.13, 0.135, 0.135),
    ).mul(settle(perRoom(616161), 0.5).mul(0.7).add(0.65));
    const glazing = mix(mirror, vec3(0.3, 0.285, 0.25), blind.mul(select(office, 0.45, 0.8)));
    // Panes never hang perfectly true, so each one catches a slightly different piece of sky.
    const tilt = vec2(perRoom(818181), perRoom(929292))
      .sub(0.5)
      .mul(0.07)
      .mul(glass)
      .mul(roomFade.oneMinus());
    return make("facade", {
      color: mix(surface.mul(wetness.mul(0.22).oneMinus()), glazing.mul(mix(1, 0.3, night)), glass),
      roughness: mix(mix(float(0.86), float(0.5), wetness), float(0.09), glass),
      metalness: glass.mul(mix(0.82, 0.35, blind)),
      normal: wallNormal(vec2(ribs.mul(0.45).mul(glass.oneMinus()), 0).add(tilt)),
      emissive: lamp
        .mul(glass)
        .mul(lit)
        .mul(glow)
        .mul(mix(storey.fract().mul(0.9).add(0.45), 0.95, floorFade))
        .mul(blind.mul(0.6).oneMinus())
        .mul(night)
        .mul(uniforms.windowGlow),
    });
  };

  const roofMaterial = () => {
    const rib = surfaceUv.x.div(0.33);
    const relief = rib
      .mul(Math.PI * 2)
      .sin()
      .mul(smoothstep(0.12, 0.35, fwidth(rib)).oneMinus());
    const stain = noise(surfaceUv.div(vec2(19, 31)));
    return make("roof", {
      color: vec3(0.46, 0.47, 0.47)
        .mul(mix(0.78, 1.12, stain.x))
        .mul(cellBand(surfaceUv.y.div(6), 0.008, 0).mul(0.5).oneMinus()),
      roughness: mix(float(0.52), float(0.2), wetness),
      metalness: 0.35,
      normal: wallNormal(vec2(relief.mul(0.4), 0)),
    });
  };

  const waterMaterial = () => {
    const shift = uniforms.waveOffset;
    // Whole-tile drift per 600 s cycle keeps the wrap seamless.
    const layer = (angle: number, tile: number, driftX: number, driftY: number) => {
      const wave = waveMap
        .sample(
          turn(ground, angle)
            .div(tile)
            .add(vec2(shift.mul(driftX), shift.mul(driftY))),
        )
        .xy.mul(2)
        .sub(1) as unknown as Vec2Node;
      return turn(wave, -angle);
    };
    const gust = noise(turn(ground, 0.47).div(530));
    const facing = positionView.normalize().dot(viewNormal(faceNormal)).abs();
    const steep = smoothstep(0.02, 0.35, facing);
    const chop = smoothstep(50, 260, distance)
      .oneMinus()
      .mul(mix(0.03, 0.1, gust.y));
    const swell = smoothstep(180, 1100, distance)
      .oneMinus()
      .mul(mix(0.03, 0.075, gust.x));
    const slope = layer(0.5, 17.3, 23, 9)
      .mul(chop)
      .add(layer(2.17, 71.9, -7, 11).mul(swell))
      .mul(steep.mul(0.8).add(0.2));
    // Waves lost to distance come back as roughness, so far water keeps a soft sheen.
    const calm = smoothstep(80, 700, distance).mul(0.16);
    const deep = mix(vec3(0.012, 0.03, 0.036), vec3(0.018, 0.034, 0.034), gust.z);
    return make("water", {
      color: mix(
        deep,
        vec3(0.014, 0.06, 0.056),
        steep.mul(smoothstep(30, 420, distance).oneMinus()),
      ),
      roughness: gust.y.mul(0.05).add(0.07).add(calm).add(wetness.mul(0.08)),
      normal: groundNormal(slope as unknown as Vec2Node),
    });
  };

  const library = {
    /** Racing surface; reads trackSpace. */
    asphalt: asphaltMaterial("asphalt", { onTrack: true }),
    pitAsphalt: asphaltMaterial("pit-asphalt", { brightness: 1.25 }),
    /** Public roads, car parks and service roads. */
    road: asphaltMaterial("road", { brightness: 1.5, puddle: 0.6 }),
    paint: paintedMaterial("paint", vec3(0.7, 0.695, 0.67), 0.5),
    kerb: paintedMaterial("kerb", kerbColor, 0.32, 0.8),
    /** White base: set `color` on a clone, or vertex colours, for the circuit's paint. */
    runoff: paintedMaterial("runoff", vec3(0.62, 0.62, 0.6), 0.6),
    gravel: gravelMaterial(),
    ground: groundMaterial(),
    concrete: concreteMaterial(),
    armco: armcoMaterial(),
    fence: fenceMaterial(),
    tyreWall: tyreWallMaterial(),
    facade: facadeMaterial(),
    roof: roofMaterial(),
    water: waterMaterial(),
  };
  library.runoff.color.setRGB(0.14, 0.36, 0.24);

  let disposed = false;
  let loading: Promise<void> | undefined;
  const loadSlots = (
    images: ReplayImages3D,
    onTexture?: () => void,
    prepare?: (map: Texture) => Promise<void>,
  ) =>
    Promise.all(
      slots.map(async ({ file, node, srgb }) => {
        const image = await images.get(file);
        if (disposed || !image) return;
        const map = new Texture(image);
        map.flipY = false;
        map.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
        map.wrapS = map.wrapT = RepeatWrapping;
        map.minFilter = LinearMipmapLinearFilter;
        map.anisotropy = Math.min(maxAnisotropy, 8);
        map.needsUpdate = true;
        loaded.push(map);
        await prepare?.(map);
        if (disposed) return;
        node.value = map;
        onTexture?.();
      }),
    ).then(() => undefined);

  return {
    ...library,
    uniforms,
    /** Copy with other render flags or colour; shares nodes, textures and uniforms. */
    clone: (
      name: keyof typeof library,
      parameters: MaterialParameters & { color?: Color | number } = {},
    ) => {
      const material = library[name].clone();
      material.setValues(parameters);
      materials.add(material);
      return material;
    },
    update: (state: ReplayMaterialState3D) => {
      uniforms.wetness.value = state.wetness;
      uniforms.daylight.value = state.daylight;
      uniforms.night.value = state.night;
      uniforms.waveOffset.value = (((state.timeSeconds % 600) + 600) % 600) / 600;
    },
    /** Request a render in `onTexture`; missing files stay flat. */
    load: (...options: Parameters<typeof loadSlots>) => {
      loading ??= loadSlots(...options);
      return loading;
    },
    dispose: () => {
      disposed = true;
      for (const material of materials) material.dispose();
      for (const map of placeholders) map.dispose();
      for (const map of loaded) map.dispose();
    },
  };
};

export type ReplayMaterials3D = ReturnType<typeof createReplayMaterials3D>;

/** Adds `building` and `wall` to one non-indexed extruded building before merging. */
export const setReplayFacadeAttributes3D = (
  geometry: BufferGeometry,
  {
    seed,
    base,
    heightM,
    areaM2,
    metersToWorld,
  }: { seed: number; base: number; heightM: number; areaM2: number; metersToWorld: number },
) => {
  const position = geometry.getAttribute("position");
  const normal = geometry.getAttribute("normal");
  const kind =
    areaM2 > 900 && heightM < 14
      ? seed < 0.85
        ? REPLAY_FACADE_KINDS_3D.cladding
        : REPLAY_FACADE_KINDS_3D.office
      : heightM > 70 || (heightM > 24 && seed > 0.5) || (areaM2 > 350 && seed > 0.8)
        ? REPLAY_FACADE_KINDS_3D.office
        : REPLAY_FACADE_KINDS_3D.masonry;
  const building = new Float32Array(position.count * 4);
  const wall = new Float32Array(position.count * 2);
  for (let index = 0; index < building.length; index += 4) {
    building[index] = seed;
    building[index + 1] = base;
    building[index + 2] = heightM;
    building[index + 3] = kind;
  }
  // ExtrudeGeometry writes each wall as six consecutive vertices.
  for (let start = 0; start + 5 < position.count; ) {
    if (Math.abs(normal.getY(start)) > 0.5) {
      start += 3;
      continue;
    }
    const nx = normal.getX(start),
      nz = normal.getZ(start);
    const along = (index: number) =>
      (position.getX(index) * nz - position.getZ(index) * nx) / metersToWorld;
    const end = start + 6;
    let first = Infinity,
      last = -Infinity;
    for (let index = start; index < end; index++) {
      first = Math.min(first, along(index));
      last = Math.max(last, along(index));
    }
    for (; start < end; start++) {
      wall[start * 2] = along(start) - first;
      wall[start * 2 + 1] = last - first;
    }
  }
  geometry.setAttribute("building", new BufferAttribute(building, 4));
  geometry.setAttribute("wall", new BufferAttribute(wall, 2));
  return geometry;
};
