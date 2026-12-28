import {
  attribute,
  cameraPosition,
  cameraViewMatrix,
  cross,
  float,
  fract,
  mix,
  screenCoordinate,
  select,
  sin,
  smoothstep,
  texture,
  transformDirection,
  uniform,
  uv,
  varying,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import {
  type BufferGeometry,
  DataTexture,
  DoubleSide,
  DynamicDrawUsage,
  Float32BufferAttribute,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  MeshPhysicalNodeMaterial,
  NoColorSpace,
  type Node,
  Sphere,
  SRGBColorSpace,
  Texture,
  Vector3,
} from "three/webgpu";
import {
  landRandom3D,
  MAP_SURFACE_3D,
  mappedRoadClass3D,
  mappedRoadWidth3D,
} from "./mappedGround3d.util";
import type { ReplayAtmosphereState3D } from "./replayAtmosphere3d.util";
import type { ReplayImages3D } from "./replayMaterials3d.util";
import { landMap3D } from "./replayTerrain3d.util";
import type { ReplayWorldContext3D } from "./replayWorldContext3d.util";

type FloatNode = Node<"float">;
type Vec2Node = Node<"vec2">;
type Vec3Node = Node<"vec3">;

/**
 * Tree atlas, 8 by 8 cells. Columns 0-3 hold each species seen from 4, 34, 62 and 88 degrees above
 * the horizon; the right half holds one leafy branch per species for the close-up crowns.
 * Lengths are shares of the tree height.
 */
type Species = {
  frame: number;
  crown?: number[];
  radius?: number[];
  leaf?: number;
  cards?: number[];
};
const OAK = 0,
  FIR = 3,
  PALM = 4,
  SHRUB = 5,
  GROVE = 6,
  FIR_GROVE = 7;
/** Real heights in metres, shortest and tallest. */
const HEIGHTS = [
  [10, 17],
  [8, 14],
  [10, 18],
  [11, 21],
  [7, 13],
  [1.6, 3.6],
  [13, 17],
  [16, 21],
] as const;
const SPECIES: Species[] = [
  {
    // oak
    frame: 1.324,
    crown: [0.005, 0.554, -0.019],
    radius: [0.632, 0.446, 0.496],
    leaf: 0.15,
    // biome-ignore format: measured crown positions, x y z per card in thousandths of the height
    cards: [2,402,40,-540,725,-18,497,634,-271,155,933,88,466,399,410,-182,671,-333,-133,680,365,-48,285,-337,421,328,-130,-402,439,-30,472,681,-5,174,608,-240,-337,738,34,203,667,254,-241,148,70,282,342,270,59,850,-277,-95,568,-141,99,761,157,177,205,-267,341,712,-247,-420,786,134,-232,535,-280,162,907,244,383,471,53,34,595,228,510,328,-181,-275,778,-125,-178,506,19,-40,237,-220,417,483,153,-421,573,31,104,699,-418,-16,883,105,420,624,-374,-5,480,-334,207,658,-85,510,621,-118,258,840,161,-59,299,187,-340,713,-217,-154,777,-181,382,433,-141,76,878,-58,31,760,389,280,582,81,245,285,-175,-261,596,-132,209,516,-59,383,513,348,54,655,-271,-181,259,60,16,537,55,555,624,-29,-82,678,178,-6,777,309,-249,429,-54,222,426,168,368,354,329,-44,411,-95,76,554,382,-329,541,22,375,567,-70,-96,827,-305],
  },
  {
    // maple
    frame: 1.073,
    crown: [0.007, 0.563, -0.035],
    radius: [0.475, 0.437, 0.481],
    leaf: 0.13,
    // biome-ignore format: measured crown positions, x y z per card in thousandths of the height
    cards: [-37,568,178,232,704,-398,183,197,-154,-413,381,-107,355,626,-43,-90,502,-203,93,928,-240,-324,612,35,-117,331,27,214,815,259,164,503,39,-34,742,-339,264,302,-284,-37,750,89,34,522,332,191,634,-312,369,499,107,248,826,-290,-253,509,-214,-84,674,286,-308,483,21,206,576,127,116,237,-144,145,735,-154,38,578,15,-217,462,238,84,617,-361,-10,416,302,420,653,-183,78,664,296,33,668,-233,-206,567,-301,-146,445,-115,-27,449,107,-95,640,108,357,529,-28,258,840,-394,8,454,-253,78,511,215,286,256,-189,-195,556,-16,21,331,28,-207,363,159,64,830,-327,-3,657,-89,28,634,176,159,739,-322,83,559,-102,298,634,168,137,562,-333,270,541,71,29,415,-60,245,713,-241,202,310,-187,-312,467,-119,156,674,275],
  },
  {
    // ash
    frame: 1.04,
    crown: [-0.0, 0.661, 0.003],
    radius: [0.322, 0.339, 0.474],
    leaf: 0.13,
    // biome-ignore format: measured crown positions, x y z per card in thousandths of the height
    cards: [-58,884,-132,32,376,-345,-53,598,392,248,754,-338,184,621,114,-190,543,-154,-102,900,274,132,886,267,-15,760,-351,127,603,-206,-150,718,80,145,889,-48,160,560,-427,76,709,191,-12,811,386,144,836,-277,-194,702,-132,-83,907,-254,87,671,-49,-38,931,26,7,453,-275,245,591,-324,140,553,166,2,747,-273,34,451,-386,-84,663,309,-100,782,136,143,737,115,-34,927,209,259,670,-262,127,784,-364,-146,823,-200,-126,948,-134,-143,648,-75,165,898,154,79,911,-112,53,740,324,196,613,-113,177,516,-276,36,804,-176,-100,889,73,-292,585,-127,-130,819,-34,104,648,38,-200,756,135,189,718,-301,-83,718,420,-34,848,-232,134,658,-133,43,917,11,-78,895,350,12,845,325,-109,773,-154,76,561,-386,130,884,199,-196,693,-45],
  },
  {
    // fir
    frame: 1.04,
    crown: [0.003, 0.541, -0.023],
    radius: [0.229, 0.459, 0.226],
    leaf: 0.12,
    // biome-ignore format: measured crown positions, x y z per card in thousandths of the height
    cards: [-7,157,89,-20,941,-45,97,569,-140,-78,532,116,-118,656,-92,119,445,123,111,198,-128,47,760,104,-170,325,-41,46,746,-134,4,428,-178,163,205,33,-61,502,-41,-106,735,50,-89,297,150,84,330,-59,129,590,53,-11,251,-133,146,756,-12,-34,703,-54,-106,500,-127,-28,654,-139,-46,833,-68,0,521,130,65,211,-54,62,910,-81,-80,323,-4,-139,581,12,-30,853,24,106,684,-109,51,456,93,-93,128,125,-46,634,74,26,917,24,7,116,152,23,526,-128,-19,432,-73,135,517,-69,-70,596,-59,163,319,-12,69,402,47,-93,656,35,66,468,-150,111,722,18,167,218,-47,-24,766,-106,117,225,28,76,284,-113,98,539,127,-74,758,-45,24,581,56,-148,419,-29,18,847,-113,112,595,-71,33,674,93,-32,291,77,94,155,13,106,835,13,-95,335,-65,-41,506,-178,0,764,54,189,576,-1,-76,578,-135,7,269,-63],
  },
  {
    // palm
    frame: 1.04,
    crown: [0, 0.825, 0],
    radius: [0.296, 0.234, 0.3],
  },
  {
    // shrub
    frame: 1.784,
    crown: [0.095, 0.497, 0.071],
    radius: [0.648, 0.496, 0.786],
    leaf: 0.3,
    // biome-ignore format: measured crown positions, x y z per card in thousandths of the height
    cards: [117,677,250,256,394,-574,-327,450,-318,555,378,67,13,205,46,-383,375,178,295,410,663,137,577,-269,-137,446,567,347,282,234,360,287,-174,466,610,373,-177,606,-73,48,387,-519,-335,408,-42,-98,374,345,356,521,11,-23,551,48,66,548,581,371,530,-456,-219,573,279,76,813,-152,284,472,453,-122,599,-338,189,246,-502,124,276,-187],
  },
  {
    // grove6
    frame: 2.321,
  },
  {
    // grove7
    frame: 1.678,
  },
];

/** Trees nearer than this many metres get modelled crowns. */
const NEAR_RANGE_M = 150;
const NEAR_LIMIT = 620;

const placeholder = (normal: boolean) => {
  // Soft round crowns stand in until the atlas arrives, or for good if it never does.
  const size = 256,
    pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const cell = x < size / 2 ? 32 : 64,
        dx = ((x % cell) + 0.5) / cell - 0.5,
        dy = ((y % cell) + 0.5) / cell - 0.5,
        radius = Math.hypot(dx, dy) / 0.42;
      pixels.set(
        normal
          ? [128 + dx * 230, 128 - dy * 230, 215, 255]
          : [66, 84, 42, Math.max(0, Math.min(1, (1 - radius) * 6)) * 255],
        (y * size + x) * 4,
      );
    }
  const map = new DataTexture(pixels, size, size);
  map.colorSpace = normal ? NoColorSpace : SRGBColorSpace;
  map.magFilter = LinearFilter;
  map.minFilter = LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  map.needsUpdate = true;
  return map;
};

/** Trunk, limbs and leaf cards of one tree, one unit tall. */
const nearTree3D = (row: number) => {
  const species = SPECIES[row],
    random = landRandom3D(row + 11),
    position: number[] = [],
    normal: number[] = [],
    coordinates: number[] = [],
    /** x: leaf 1 or wood 0, y: light reaching this depth of the crown. */
    leaf: number[] = [];
  const crown = new Vector3(...(species.crown ?? [0, 0.6, 0])),
    radius = new Vector3(...(species.radius ?? [0.3, 0.3, 0.3]));
  const tube = (from: Vector3, to: Vector3, start: number, end: number, sides: number) => {
    const axis = to.clone().sub(from).normalize(),
      side = new Vector3(axis.y, -axis.x, 0.01).normalize(),
      other = new Vector3().crossVectors(axis, side);
    const point = (turn: number, top: boolean) => {
      const angle = (turn / sides) * Math.PI * 2,
        out = side.clone().multiplyScalar(Math.cos(angle)).addScaledVector(other, Math.sin(angle)),
        at = (top ? to : from).clone().addScaledVector(out, top ? end : start);
      position.push(at.x, at.y, at.z);
      normal.push(out.x, out.y, out.z);
      coordinates.push(0, 0);
      leaf.push(0, top ? 0.8 : 1);
    };
    for (let i = 0; i < sides; i++) {
      point(i, false);
      point(i + 1, false);
      point(i + 1, true);
      point(i, false);
      point(i + 1, true);
      point(i, true);
    }
  };
  const card = (
    center: Vector3,
    across: Vector3,
    up: Vector3,
    rect: readonly [number, number, number, number],
    facing?: Vector3,
  ) => {
    for (const [s, t] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, -1],
      [1, 1],
      [-1, 1],
    ]) {
      const at = center.clone().addScaledVector(across, s).addScaledVector(up, t);
      const out = facing ?? at.clone().sub(crown).divide(radius);
      const depth = Math.min(1, at.clone().sub(crown).divide(radius).length());
      const light = facing ? 1 : (0.45 + 0.55 * depth) * (0.8 + 0.2 * Math.min(1, out.y + 0.5));
      const shade = out.clone().normalize();
      position.push(at.x, at.y, at.z);
      normal.push(shade.x, shade.y, shade.z);
      coordinates.push(rect[0] + ((s + 1) / 2) * rect[2], rect[1] + ((1 - t) / 2) * rect[3]);
      leaf.push(1, light);
    }
  };
  const fork = new Vector3(crown.x * 0.5, crown.y - radius.y * 0.45, crown.z * 0.5);
  if (row === PALM) {
    tube(new Vector3(), new Vector3(0, 0.83, 0), 0.024, 0.017, 7);
    for (let i = 0; i < 30; i++) {
      const azimuth = i * 2.39996;
      let pitch = 1.2 - 1.9 * (i / 30);
      const flat = new Vector3(Math.cos(azimuth), 0, Math.sin(azimuth)),
        across = new Vector3(-flat.z, 0, flat.x).multiplyScalar(0.056);
      let base = new Vector3(0, 0.825, 0);
      for (let part = 0; part < 4; part++) {
        const step = flat
          .clone()
          .multiplyScalar(Math.cos(pitch) * 0.08)
          .setY(Math.sin(pitch) * 0.08);
        card(
          base.clone().addScaledVector(step, 0.5),
          across,
          step.clone().multiplyScalar(0.5),
          [0.59375, 0.5 + (0.25 * (3 - part)) / 4, 0.0625, 0.0625],
          flat.clone().multiplyScalar(-Math.sin(pitch)).setY(Math.cos(pitch)),
        );
        base = base.add(step);
        pitch -= 0.36;
      }
    }
  } else {
    const thick = row === SHRUB ? 0.012 : row === FIR ? 0.014 : 0.026,
      top = row === FIR ? new Vector3(0, 0.95, 0) : fork;
    tube(new Vector3(0, -0.02, 0), top, thick, row === FIR ? 0.003 : thick * 0.7, 6);
    const cards = species.cards ?? [],
      size = (species.leaf ?? 0.13) * (row === FIR ? 1.05 : 1.12);
    for (let i = 0; i < cards.length; i += 3) {
      const center = new Vector3(cards[i], cards[i + 1], cards[i + 2]).multiplyScalar(0.001);
      if (row !== FIR && i % 24 === 0) tube(fork, center, thick * 0.4, thick * 0.12, 3);
      const out = center.clone().sub(crown).divide(radius).normalize();
      for (let turn = 0; turn < 2; turn++) {
        // One card faces outward, the other crosses it, so no view sees only edges.
        const facing = turn
          ? new Vector3(random() - 0.5, random() * 0.5, random() - 0.5).normalize()
          : out
              .clone()
              .add(new Vector3(random() - 0.5, random() * 0.6, random() - 0.5))
              .normalize();
        const across = new Vector3(facing.z, 0, -facing.x);
        if (across.lengthSq() < 1e-4) across.set(1, 0, 0);
        across.normalize();
        const up = new Vector3().crossVectors(facing, across),
          scale = size * (0.85 + random() * 0.35),
          flip = random() < 0.5 ? -1 : 1;
        card(center, across.multiplyScalar(scale * flip), up.multiplyScalar(scale), [
          0.5 + (row % 2) * 0.25,
          Math.floor(row / 2) * 0.25,
          0.25,
          0.25,
        ]);
      }
    }
  }
  const geometry = new InstancedBufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(position, 3));
  geometry.setAttribute("normal", new Float32BufferAttribute(normal, 3));
  geometry.setAttribute("uv", new Float32BufferAttribute(coordinates, 2));
  geometry.setAttribute("leaf", new Float32BufferAttribute(leaf, 2));
  return geometry;
};

type Tree = {
  x: number;
  y: number;
  z: number;
  height: number;
  row: number;
  seed: number;
  width: number;
  /** Warm to cool leaf tint, 0..1. */
  tone: number;
};

export function* createReplayVegetation3D(context: ReplayWorldContext3D) {
  const { scene, center, span, surroundings, metersToWorld, terrainY, stands } = context;
  const land = landMap3D(context),
    { venue } = land,
    metre = metersToWorld,
    random = landRandom3D((surroundings?.circuitKey ?? 3) * 6151);

  // Seats look across the track, so the strip in front of each stand stays open.
  const views = stands.map((stand) => ({
    x: stand.x,
    z: stand.z,
    cos: Math.cos(stand.angle),
    sin: Math.sin(stand.angle),
    half: (stand.lengthM / 2 + 8) * metre,
  }));
  const blocksView = (x: number, z: number) =>
    views.some((stand) => {
      const dx = x - stand.x,
        dz = z - stand.z,
        along = dx * stand.sin + dz * stand.cos,
        away = dx * stand.cos - dz * stand.sin;
      return Math.abs(along) < stand.half && away > -70 * metre && away < 4 * metre;
    });

  const trees: Tree[] = [];
  const pickSpecies = (x: number, z: number) => {
    // Neighbours tend to share a species, as planted and self-seeded stands do.
    const patch =
      Math.sin(x / (90 * metre) + Math.sin(z / (130 * metre)) * 2) *
      Math.cos(z / (75 * metre) + Math.sin(x / (160 * metre)));
    let pick = (random() * 0.62 + (patch * 0.5 + 0.5) * 0.38) * 0.9999;
    for (let row = 0; row < venue.trees.length; row++) {
      pick -= venue.trees[row];
      if (pick < 0) return row;
    }
    return OAK;
  };
  const add = (x: number, z: number, row: number, scale = 1) => {
    const [low, high] = HEIGHTS[row],
      slim = row < FIR && random() < (venue.slim ?? 0),
      height = (low + (high - low) * random()) * scale * metre,
      width = slim ? 0.5 : 0.85 + random() * 0.35;
    // The whole crown stays off the road, its barriers and the pits, not only the trunk.
    const [across, , deep] = SPECIES[row].radius ?? [0.5, 0, 0.5];
    if (
      land.near(x, z) &&
      context.circuitOccupies(x, z, Math.max(across, deep) * height * width + 2.5 * metre)
    )
      return false;
    trees.push({
      x,
      z,
      y: terrainY(x, z),
      row: slim ? FIR : row,
      height,
      seed: random(),
      width,
      tone: random(),
    });
    return true;
  };
  const free = (x: number, z: number, radius: number) =>
    !context.circuitOccupies(x, z, radius * 0.7) && !blocksView(x, z);
  let mappedTreeCount = 0;
  // Close to the circuit every tree stands alone.
  const fine = 8.5 * metre,
    reach = Math.min(land.size / 2, span * 1.4);
  let column = 0;
  for (let gx = -reach; gx < reach; gx += fine) {
    if (++column % 60 === 0) yield;
    for (let gz = -reach; gz < reach; gz += fine) {
      const x = center.x + gx + (random() - 0.5) * fine * 0.9,
        z = center.z + gz + (random() - 0.5) * fine * 0.9,
        chance = random();
      if (!land.near(x, z)) continue;
      const kind = land.at(x, z);
      if (kind === "blocked") continue;
      if (kind === "wood") {
        if (chance > 0.86 || !free(x, z, 4 * metre)) continue;
        // Woodland edges fill in with undergrowth.
        const row = chance < 0.07 ? SHRUB : pickSpecies(x, z);
        if (add(x, z, row)) mappedTreeCount++;
      } else {
        // Loose clusters read as planting; even spacing reads as noise.
        const cluster = Math.max(
          0,
          Math.sin(x / (47 * metre) + 1.3) * Math.sin(z / (39 * metre)) +
            Math.sin(x / (17 * metre) - z / (23 * metre)) * 0.6 -
            0.35,
        );
        const share = venue.scatter * 0.0072 * cluster * 3.2;
        if (chance > share * 1.6 || !free(x, z, 5 * metre)) continue;
        add(x, z, chance > share ? SHRUB : pickSpecies(x, z), 0.85);
      }
    }
  }
  // Street trees stand in rows behind the kerb.
  if (surroundings && venue.scatter > 1.5)
    for (const road of surroundings.roads) {
      if (road.tunnel || road.bridge || mappedRoadClass3D(road.kind) < MAP_SURFACE_3D.service)
        continue;
      if (
        random() >
        venue.scatter / (road.kind === "service" ? 60 : road.kind === "raceway" ? 1e6 : 15)
      )
        continue;
      const row = pickSpecies(road.points[0][0], road.points[0][1]),
        offset = (mappedRoadWidth3D(road) / 2 + 3.4) * metre;
      let next = 6 * metre;
      for (let i = 1; i < road.points.length; i++) {
        const [x0, z0] = road.points[i - 1],
          [x1, z1] = road.points[i],
          length = Math.hypot(x1 - x0, z1 - z0);
        for (; next < length; next += 13 * metre) {
          const side = random() < 0.5 ? 1 : -1,
            t = next / length,
            x = x0 + (x1 - x0) * t + (side * (z1 - z0) * offset) / length,
            z = z0 + (z1 - z0) * t - (side * (x1 - x0) * offset) / length;
          if (random() < 0.7 && land.at(x, z) === "open" && free(x, z, 4 * metre))
            add(x, z, row, 0.72);
        }
        next -= length;
      }
    }
  // Hedgerows follow the parcel edges, with a taller tree now and then.
  for (const [x0, z0, x1, z1] of land.hedges) {
    const length = Math.hypot(x1 - x0, z1 - z0),
      steps = Math.floor(length / (6.5 * metre));
    if (random() < 0.18) continue;
    for (let i = 0; i < steps; i++) {
      const x = x0 + ((x1 - x0) * i) / steps + (random() - 0.5) * 2 * metre,
        z = z0 + ((z1 - z0) * i) / steps + (random() - 0.5) * 2 * metre,
        chance = random();
      if (chance > 0.84 || land.at(x, z) !== "open" || land.near(x, z)) continue;
      if (chance < 0.1) add(x, z, pickSpecies(x, z), 0.9);
      else {
        if (add(x, z, SHRUB, 0.95)) trees[trees.length - 1].width = 1.25;
      }
    }
  }
  // Farther out one card carries a whole group of trees.
  yield;
  const coarse = 19 * metre;
  const halfway = land.minX + land.size / 2;
  for (let x0 = land.minX; x0 < land.minX + land.size; x0 += coarse) {
    if (x0 < halfway && x0 + coarse >= halfway) yield;
    for (let z0 = land.minZ; z0 < land.minZ + land.size; z0 += coarse) {
      const x = x0 + random() * coarse * 0.8,
        z = z0 + random() * coarse * 0.8,
        chance = random();
      if (land.near(x, z)) continue;
      const kind = land.at(x, z);
      if (kind === "wood") {
        const offset = 8 * metre;
        const dense =
          land.at(x + offset, z) === "wood" &&
          land.at(x - offset, z) === "wood" &&
          land.at(x, z + offset) === "wood" &&
          land.at(x, z - offset) === "wood";
        const row = pickSpecies(x, z);
        if (row === PALM || row === SHRUB) add(x, z, row);
        else if (dense) add(x, z, row === FIR ? FIR_GROVE : GROVE, 0.85);
        else add(x, z, row);
      } else if (kind === "open" && chance < venue.scatter * 0.017) add(x, z, pickSpecies(x, z));
    }
  }

  yield;
  const placeholders = [placeholder(false), placeholder(true)];
  const colorMap = texture(placeholders[0]),
    normalMap = texture(placeholders[1]);
  const time = uniform(0),
    viewer = uniform(new Vector3(0, 1e6, 0)),
    nearRange = uniform(NEAR_RANGE_M * metre);
  // Base position and height; then species row, seed, width and tone.
  const base = attribute("treeBase", "vec4") as unknown as Node<"vec4">,
    info = attribute("treeInfo", "vec4") as unknown as Node<"vec4">;
  const foot = base.xyz as unknown as Vec3Node,
    height = base.w as unknown as FloatNode;
  const viewDistance = foot.sub(viewer).length();
  /** 1 where the modelled tree shows, 0 where the card does. */
  const nearness = varying(
    smoothstep(nearRange.mul(0.86), nearRange, viewDistance).oneMinus(),
  ) as unknown as FloatNode;
  const grain = fract(
    fract(screenCoordinate.x.mul(0.06711056).add(screenCoordinate.y.mul(0.00583715))).mul(
      52.9829189,
    ),
  );
  const sway = (rise: FloatNode) =>
    sin(time.mul(1.25).add(info.y.mul(43)))
      .add(sin(time.mul(2.9).add(info.y.mul(91))).mul(0.35))
      .mul(rise.mul(rise))
      .mul(height)
      .mul(0.0075);
  const leafTint = mix(vec3(1.32, 1.12, 0.82), vec3(0.88, 1.06, 0.98), info.w).mul(
    mix(1.25, 1.95, fract(info.y.mul(17.3))),
  ) as unknown as Vec3Node;
  const tintVarying = varying(leafTint) as unknown as Vec3Node;
  const worldNormal = (value: Vec3Node) => transformDirection(value.normalize(), cameraViewMatrix);
  const treeMaterial = () => {
    const material = new MeshPhysicalNodeMaterial({
      roughness: 0.9,
      // Leaves scatter light; a full grazing highlight turns crowns pale.
      specularIntensity: 0.12,
      side: DoubleSide,
      alphaTest: 0.42,
      alphaToCoverage: true,
    });
    material.name = "replay-tree";
    return material;
  };

  const cards = treeMaterial();
  {
    // positionLocal already holds the moved vertex by the time varyings read it.
    const quad = (attribute("position", "vec3") as unknown as Vec3Node).xy;
    const frame = attribute("treeFrame", "float") as unknown as FloatNode;
    const middle = foot.add(vec3(0, height.mul(0.5), 0));
    const toCamera = cameraPosition.sub(middle).normalize() as unknown as Vec3Node;
    const right = cross(vec3(0, 1, 0), toCamera).normalize() as unknown as Vec3Node,
      up = cross(toCamera, right) as unknown as Vec3Node;
    const size = height.mul(frame);
    const hidden = select(
      viewDistance.lessThan(nearRange.mul(0.86)).and(info.x.lessThan(5.5)),
      0,
      1,
    );
    cards.positionNode = middle
      .add(
        right.mul(
          quad.x
            .mul(size)
            .mul(info.z)
            .add(sway(quad.y.add(0.5))),
        ),
      )
      .add(up.mul(quad.y.mul(size)))
      .mul(hidden) as unknown as Vec3Node;
    const vRight = varying(right) as unknown as Vec3Node,
      vUp = varying(up) as unknown as Vec3Node,
      vOut = varying(toCamera) as unknown as Vec3Node;
    const angle = vOut.y
      .clamp(-1, 1)
      .asin()
      .mul(180 / Math.PI);
    const step = angle.sub(4).div(28).clamp(0, 2.999);
    const column = step.floor(),
      blend = smoothstep(0.25, 0.75, step.fract());
    const mirrored = varying(
      select(info.y.greaterThan(0.5), float(1), float(-1)),
    ) as unknown as FloatNode;
    const row = varying(info.x).round();
    const cell = vec2(quad.x.mul(mirrored).add(0.5), quad.y.oneMinus().sub(0.5)).clamp(
      0.012,
      0.988,
    );
    const cellUv = varying(cell) as unknown as Vec2Node;
    const at = (offset: number) =>
      vec2(cellUv.x.add(column).add(offset), cellUv.y.add(row)).div(8) as unknown as Vec2Node;
    // Explicit derivatives keep the cell jumps from picking tiny mipmaps.
    const dx = cellUv.dFdx().div(8),
      dy = cellUv.dFdy().div(8);
    const color = mix(
      colorMap.sample(at(0)).grad(dx, dy),
      colorMap.sample(at(1)).grad(dx, dy),
      blend,
    );
    const bump = mix(
      normalMap.sample(at(0)).grad(dx, dy),
      normalMap.sample(at(1)).grad(dx, dy),
      blend,
    )
      .xyz.mul(2)
      .sub(1);
    // Small mipmaps average leaves with gaps; lift their coverage so far trees stay full.
    const shrink = dx.length().max(dy.length()).mul(2048).max(1).log2();
    const alpha = color.a.mul(shrink.mul(0.16).add(1));
    const alone = info.x.lessThan(5.5);
    // Alpha travels in the colour because the shadow pass reads only that.
    cards.colorNode = vec4(
      color.rgb.mul(tintVarying),
      select(varying(select(alone, nearness, float(0))).greaterThan(grain), float(0), alpha),
    );
    cards.normalNode = worldNormal(
      vRight
        .mul(bump.x.mul(mirrored))
        .add(vUp.mul(bump.y))
        .add(vOut.mul(bump.z))
        // Light filters down through a crown, so undersides never face the ground fully.
        .add(vec3(0, 0.5, 0)) as unknown as Vec3Node,
    );
  }

  const near = treeMaterial();
  {
    const leaf = attribute("leaf", "vec2") as unknown as Vec2Node;
    const source = attribute("position", "vec3") as unknown as Vec3Node;
    const turn = info.y.mul(Math.PI * 2),
      c = turn.cos(),
      s = turn.sin();
    const spin = (value: Vec3Node) =>
      vec3(value.x.mul(c).add(value.z.mul(s)), value.y, value.z.mul(c).sub(value.x.mul(s)));
    const local = spin(source);
    const flutter = sin(time.mul(5.1).add(source.x.mul(31)).add(info.y.mul(60)))
      .mul(leaf.x)
      .mul(0.0025);
    const rise = source.y as unknown as FloatNode;
    near.positionNode = foot
      .add(vec3(local.x.mul(info.z), local.y.add(flutter), local.z.mul(info.z)).mul(height))
      .add(vec3(sway(rise), 0, sway(rise).mul(0.6))) as unknown as Vec3Node;
    const smooth = varying(
      spin(attribute("normal", "vec3") as unknown as Vec3Node),
    ) as unknown as Vec3Node;
    const coordinates = uv();
    const color = colorMap.sample(coordinates);
    const isLeaf = leaf.x.greaterThan(0.5);
    const bump = normalMap.sample(coordinates).xyz.mul(2).sub(1);
    near.colorNode = vec4(
      select(
        isLeaf,
        color.rgb.mul(tintVarying).mul(leaf.y).mul(1.1),
        vec3(0.105, 0.083, 0.062).mul(leaf.y),
      ) as unknown as Vec3Node,
      select(nearness.lessThanEqual(grain), float(0), select(isLeaf, color.a, float(1))),
    );
    near.normalNode = worldNormal(
      smooth
        .add(vec3(0, 0.4, 0))
        .add(select(isLeaf, vec3(bump.x, bump.y, 0).mul(0.45), vec3(0))) as unknown as Vec3Node,
    );
  }

  const writeInstances = (geometry: InstancedBufferGeometry, items: Tree[], dynamic = 0) => {
    const count = dynamic || items.length,
      bases = new Float32Array(count * 4),
      infos = new Float32Array(count * 4);
    items.forEach((tree, index) => {
      bases.set([tree.x, tree.y, tree.z, tree.height], index * 4);
      infos.set([tree.row, tree.seed, tree.width, tree.tone], index * 4);
    });
    geometry.setAttribute("treeBase", new InstancedBufferAttribute(bases, 4));
    geometry.setAttribute("treeInfo", new InstancedBufferAttribute(infos, 4));
    geometry.instanceCount = items.length;
    return { bases, infos };
  };

  yield;
  const tileSize = land.size / 5;
  const tiles = new Map<string, Tree[]>();
  for (const tree of trees) {
    const key = `${Math.floor((tree.x - land.minX) / tileSize)}:${Math.floor((tree.z - land.minZ) / tileSize)}`,
      tile = tiles.get(key) ?? [];
    tile.push(tree);
    tiles.set(key, tile);
  }
  const quadPositions = new Float32BufferAttribute(
    [-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0],
    3,
  );
  const quadNormals = new Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3);
  const around = (items: Tree[]) => {
    const sphere = new Sphere().setFromPoints(
      items.map((tree) => new Vector3(tree.x, tree.y + tree.height / 2, tree.z)),
    );
    sphere.radius += 30 * metre;
    return sphere;
  };
  for (const items of tiles.values()) {
    const geometry = new InstancedBufferGeometry();
    geometry.setAttribute("position", quadPositions);
    geometry.setAttribute("normal", quadNormals);
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    writeInstances(geometry, items);
    geometry.setAttribute(
      "treeFrame",
      new InstancedBufferAttribute(
        new Float32Array(items.map((tree) => SPECIES[tree.row].frame)),
        1,
      ),
    );
    geometry.boundingSphere = around(items);
    const mesh = new Mesh(geometry as BufferGeometry, cards);
    // Cards face the sun in the shadow map, so receiving would shade half of each crown; the
    // atlas already holds the crown's own shade.
    mesh.castShadow = items.some((tree) => tree.row < GROVE);
    scene.add(mesh);
  }

  yield;
  const cellSize = 60 * metre,
    cells = new Map<string, Tree[]>();
  for (const tree of trees) {
    if (tree.row >= GROVE) continue;
    const key = `${Math.floor(tree.x / cellSize)}:${Math.floor(tree.z / cellSize)}`,
      cell = cells.get(key) ?? [];
    cell.push(tree);
    cells.set(key, cell);
  }
  const models = [0, 1, 2, 3, 4, 5].map((row) => {
    if (!trees.some((tree) => tree.row === row)) return null;
    const geometry = nearTree3D(row),
      { bases, infos } = writeInstances(geometry, [], NEAR_LIMIT);
    for (const name of ["treeBase", "treeInfo"])
      (geometry.getAttribute(name) as InstancedBufferAttribute).setUsage(DynamicDrawUsage);
    const mesh = new Mesh(geometry as BufferGeometry, near);
    mesh.frustumCulled = false;
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.visible = false;
    scene.add(mesh);
    return { geometry, bases, infos, mesh };
  });
  const lastView = new Vector3(Infinity, 0, 0);
  const refreshNear = (view: Vector3) => {
    if (view.distanceTo(lastView) < 6 * metre) return;
    lastView.copy(view);
    const range = NEAR_RANGE_M * metre,
      found: { tree: Tree; distance: number }[] = [];
    if (view.y - terrainY(view.x, view.z) < range)
      for (let x = Math.floor((view.x - range) / cellSize); x <= (view.x + range) / cellSize; x++)
        for (let z = Math.floor((view.z - range) / cellSize); z <= (view.z + range) / cellSize; z++)
          for (const tree of cells.get(`${x}:${z}`) ?? []) {
            const distance = Math.hypot(tree.x - view.x, tree.y - view.y, tree.z - view.z);
            // The margin covers movement until the next refresh.
            if (distance < range + 6 * metre) found.push({ tree, distance });
          }
    found.sort((a, b) => a.distance - b.distance);
    nearRange.value =
      found.length > NEAR_LIMIT ? Math.max(metre, found[NEAR_LIMIT].distance - 6 * metre) : range;
    const counts = models.map(() => 0);
    for (const { tree } of found.slice(0, NEAR_LIMIT)) {
      const model = models[tree.row];
      if (!model) continue;
      const offset = counts[tree.row]++ * 4;
      model.bases.set([tree.x, tree.y, tree.z, tree.height], offset);
      model.infos.set([tree.row, tree.seed, tree.width, tree.tone], offset);
    }
    models.forEach((model, row) => {
      if (!model) return;
      model.mesh.visible = counts[row] > 0;
      model.geometry.instanceCount = counts[row];
      for (const name of ["treeBase", "treeInfo"])
        model.geometry.getAttribute(name).needsUpdate = true;
    });
  };

  let disposed = false,
    loading: Promise<void> | undefined;
  const loaded: Texture[] = [];
  const loadAtlas = (
    images: ReplayImages3D,
    onTexture?: () => void,
    prepare?: (map: Texture) => Promise<void>,
  ) =>
    Promise.all(
      [
        { file: "land-trees-color.webp", node: colorMap, srgb: true },
        { file: "land-trees-normal.webp", node: normalMap, srgb: false },
      ].map(async ({ file, node, srgb }) => {
        const image = await images.get(file);
        if (disposed || !image) return;
        const map = new Texture(image);
        map.flipY = false;
        map.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
        map.minFilter = LinearMipmapLinearFilter;
        map.anisotropy = 4;
        map.needsUpdate = true;
        loaded.push(map);
        await prepare?.(map);
        if (disposed) return;
        node.value = map;
        onTexture?.();
      }),
    ).then(() => undefined);

  return {
    mappedTreeCount,
    treeCount: trees.length,
    update(state: ReplayAtmosphereState3D) {
      if (!context.reducedMotion) time.value = state.timeSeconds % 3600;
      viewer.value.copy(state.camera.position);
      refreshNear(state.camera.position);
    },
    /** Repeated calls share one load, and it never rejects. */
    load: (...options: Parameters<typeof loadAtlas>) => {
      loading ??= loadAtlas(...options);
      return loading;
    },
    // TrackView3D disposes scene geometry and materials.
    dispose() {
      disposed = true;
      for (const map of placeholders) map.dispose();
      for (const map of loaded) map.dispose();
    },
  };
}
