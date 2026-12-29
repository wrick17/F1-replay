import { type PerspectiveCamera, Spherical, Vector3 } from "three/webgpu";
import type { CircuitSurroundings, MapPolygon } from "../types/circuitSurroundings.types";
import { mapBounds, mapContainsPoint } from "./circuitMapGeometry.util";
import { landVenue3D } from "./mappedGround3d.util";
import { mappedStoreys3D } from "./mappedWorld3d.util";
import { distanceToTrack3D } from "./track3d.util";

/** Preserve the chosen side angle; constrain exploration while boundary haze hides distant map edges. */
export const constrainMapCamera3D = (
  camera: PerspectiveCamera,
  target: Vector3,
  coverage: MapPolygon | undefined,
  center: Vector3,
  span: number,
  minimumDistance: number,
  maximumDistance: number,
) => {
  const offset = camera.position.clone().sub(target);
  target.x = Math.max(center.x - span * 0.8, Math.min(center.x + span * 0.8, target.x));
  target.z = Math.max(center.z - span * 0.8, Math.min(center.z + span * 0.8, target.z));
  target.y = Math.max(center.y - span * 0.2, Math.min(center.y + span * 0.2, target.y));
  const boundary = coverage?.[0].map(([x, z]) => ({ x, z })) ?? [];
  const inside = (point: Vector3) =>
    !coverage ||
    (mapContainsPoint([point.x, point.z], coverage) &&
      distanceToTrack3D(point, boundary) > span * 0.15);
  if (!inside(target)) {
    const requested = target.clone();
    let low = 0,
      high = 1;
    for (let i = 0; i < 24; i++) {
      const fraction = (low + high) / 2;
      target.copy(center).lerp(requested, fraction);
      if (inside(target)) low = fraction;
      else high = fraction;
    }
    target.copy(center).lerp(requested, low);
  }
  const spherical = new Spherical().setFromVector3(offset);
  spherical.phi = Math.max(Math.PI * 0.025, Math.min((Math.PI * 78) / 180, spherical.phi));
  const place = (radius: number) =>
    camera.position
      .copy(target)
      .add(new Vector3().setFromSpherical(new Spherical(radius, spherical.phi, spherical.theta)));
  place(maximumDistance);
  if (!inside(camera.position)) {
    let low = minimumDistance,
      high = maximumDistance;
    for (let i = 0; i < 24; i++) {
      const radius = (low + high) / 2;
      place(radius);
      if (inside(camera.position)) low = radius;
      else high = radius;
    }
    maximumDistance = low;
  }
  place(Math.max(minimumDistance, Math.min(maximumDistance, spherical.radius)));
  camera.lookAt(target);
  camera.updateMatrixWorld();
  return maximumDistance;
};

/** Match the 2D map's X-right/Z-down orientation, then fit the actual projected course in the HUD gap. */
export const fitTrackOverviewCamera3D = (
  camera: PerspectiveCamera,
  target: Vector3,
  points: { x: number; y?: number; z: number }[],
  widthFraction: number,
  heightFraction: number,
) => {
  const vertices = points.map((p) => new Vector3(p.x, p.y ?? 0, p.z));
  const radius = Math.max(0.01, ...vertices.map((p) => p.distanceTo(target)));
  const offset = new Vector3(0, 1, 0.28).normalize();
  const place = (distance: number) => {
    camera.position.copy(target).addScaledVector(offset, distance);
    camera.lookAt(target);
    camera.updateMatrixWorld();
  };
  const fits = (distance: number) => {
    place(distance);
    const screenCenter = target.clone().project(camera);
    return vertices.every((p) => {
      const projected = p.clone().project(camera);
      return (
        Math.abs(projected.x - screenCenter.x) <= widthFraction * 0.92 &&
        Math.abs(projected.y - screenCenter.y) <= heightFraction * 0.92 &&
        projected.z < 1
      );
    });
  };
  let low = radius * 1.01,
    high = radius * 64;
  for (let i = 0; i < 24; i++) {
    const distance = (low + high) / 2;
    if (fits(distance)) high = distance;
    else low = distance;
  }
  place(high);
  return high;
};

/**
 * Move the camera from the user's own view towards the 2D map: straight above it, at the same
 * place, scale and orientation, so that the circuit covers its drawn line at `approach` 0.
 */
export const mapViewCamera3D = (
  camera: PerspectiveCamera,
  target: Vector3,
  map: { scale: number; x: number; y: number },
  size: { width: number; height: number },
  height: number,
  approach: number,
) => {
  const t = Math.max(0, Math.min(1, approach));
  const share = t * t * t * (t * (t * 6 - 15) + 10);
  const above = new Vector3(
    (size.width / 2 - map.x) / map.scale,
    height,
    (size.height / 2 - map.y) / map.scale,
  );
  const own = new Spherical().setFromVector3(camera.position.clone().sub(target));
  const top = size.height / map.scale / 2 / Math.tan((camera.fov * Math.PI) / 360);
  const radius = top ** (1 - share) * own.radius ** share;
  // Travel sideways only as fast as the view closes in, so the target never leaves the picture.
  const drift =
    Math.abs(top - own.radius) > top * 1e-3
      ? (radius - own.radius) / (top - own.radius)
      : 1 - share;
  target.lerp(above, drift);
  camera.position
    .setFromSpherical(
      new Spherical(
        radius,
        Math.max(1e-4, own.phi * share),
        Math.atan2(Math.sin(own.theta), Math.cos(own.theta)) * share,
      ),
    )
    .add(target);
  camera.lookAt(target);
  camera.updateMatrixWorld();
};

type SolidBox3D = {
  x: number;
  z: number;
  /** Rotation about Y; local X points along `halfX`. */
  angle: number;
  halfX: number;
  halfZ: number;
  top: number;
};

/** Height of the highest thing standing at a point: ground, road, mapped building or stand. */
export const createCameraClearance3D = ({
  terrainY,
  surroundings,
  road,
  boxes,
}: {
  terrainY: (x: number, z: number) => number;
  surroundings?: CircuitSurroundings | null;
  road: { x: number; y?: number; z: number }[];
  boxes: SolidBox3D[];
}) => {
  const cell = 0.05,
    roadReach = 0.013;
  const metre = surroundings?.metersToWorld ?? 1,
    venue = landVenue3D(surroundings?.circuitKey);
  const cells = new Map<string, { polygon: MapPolygon; top: number }[]>();
  const roads = new Map<string, { x: number; y?: number; z: number }[]>();
  const add = <T>(
    grid: Map<string, T[]>,
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    item: T,
  ) => {
    for (let x = Math.floor(minX / cell); x <= Math.floor(maxX / cell); x++)
      for (let z = Math.floor(minZ / cell); z <= Math.floor(maxZ / cell); z++) {
        const key = `${x}:${z}`,
          list = grid.get(key);
        if (list) list.push(item);
        else grid.set(key, [item]);
      }
  };
  for (const building of surroundings?.buildings ?? [])
    for (const polygon of building.polygons) {
      const bounds = mapBounds(polygon[0]);
      const area = polygon[0].reduce((sum, p, i, ring) => {
        const q = ring[(i + 1) % ring.length];
        return sum + (p[0] * q[1] - q[0] * p[1]) / 2;
      }, 0);
      // As the drawn building; one without a recorded height gets the tallest it could be drawn.
      const height = Math.max(
        building.heightM ??
          mappedStoreys3D(building, Math.abs(area) / metre ** 2, venue.storeys, 1) * 3.3 + 0.4,
        (building.minHeightM ?? 0) + 1,
      );
      add(cells, bounds.minX, bounds.minY, bounds.maxX, bounds.maxY, {
        polygon,
        top: Math.max(...polygon[0].map(([x, z]) => terrainY(x, z))) + height * metre,
      });
    }
  for (const point of road)
    add(
      roads,
      point.x - roadReach,
      point.z - roadReach,
      point.x + roadReach,
      point.z + roadReach,
      point,
    );
  return (x: number, z: number) => {
    let top = terrainY(x, z);
    const key = `${Math.floor(x / cell)}:${Math.floor(z / cell)}`;
    for (const building of cells.get(key) ?? [])
      if (building.top > top && mapContainsPoint([x, z], building.polygon)) top = building.top;
    for (const point of roads.get(key) ?? [])
      if ((point.y ?? 0) > top && Math.hypot(point.x - x, point.z - z) < roadReach)
        top = point.y ?? 0;
    for (const box of boxes) {
      if (box.top <= top) continue;
      const dx = x - box.x,
        dz = z - box.z,
        cos = Math.cos(box.angle),
        sin = Math.sin(box.angle);
      if (Math.abs(dx * cos - dz * sin) < box.halfX && Math.abs(dx * sin + dz * cos) < box.halfZ)
        top = box.top;
    }
    return top;
  };
};

/** How far the camera must rise to clear what is below it and see its target over the rest. */
export const cameraLift3D = (
  position: Vector3,
  target: Vector3,
  height: (x: number, z: number) => number,
  margin: number,
) => {
  const required = height(position.x, position.z) + margin - position.y;
  let eased = required;
  const reach = Math.min(margin * 5, position.distanceTo(target) * 0.4);
  for (let index = 0; index < 8; index++) {
    const angle = (index * Math.PI) / 4;
    eased = Math.max(
      eased,
      height(position.x + Math.cos(angle) * reach, position.z + Math.sin(angle) * reach) +
        margin -
        position.y,
    );
  }
  for (const share of [0.3, 0.5, 0.7, 0.88]) {
    const x = target.x + (position.x - target.x) * share,
      z = target.z + (position.z - target.z) * share;
    const line = target.y + (position.y - target.y) * share;
    eased = Math.max(eased, (height(x, z) + margin * 0.3 - line) / share);
  }
  return { required: Math.max(0, required), eased: Math.max(0, eased) };
};

/** Moves the camera by a share of the zoom and turn that are left, and takes it off them. */
export const glideCamera3D = (
  camera: PerspectiveCamera,
  controls: { target: Vector3; minDistance: number; maxDistance: number },
  glide: { zoom: number; turn: number },
  share: number,
) => {
  if (!glide.zoom && !glide.turn) return;
  const part = Math.max(Math.abs(glide.zoom), Math.abs(glide.turn)) < 0.001 ? 1 : share;
  const offset = camera.position.clone().sub(controls.target);
  const wanted = offset.length() * Math.exp(glide.zoom * part);
  const distance = Math.min(controls.maxDistance, Math.max(controls.minDistance, wanted));
  offset.applyAxisAngle(camera.up, glide.turn * part).setLength(distance);
  camera.position.copy(controls.target).add(offset);
  // Clicks past the limit must not have to be undone before the other button works.
  glide.zoom = distance === wanted ? glide.zoom * (1 - part) : 0;
  glide.turn *= 1 - part;
};
