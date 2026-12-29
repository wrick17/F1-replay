import {
  CanvasTexture,
  Group,
  MathUtils,
  type PerspectiveCamera,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
  Vector3,
} from "three/webgpu";
import type { TrackCorner } from "../types/replay.types";
import { createReplayCanvas3D } from "./replayCanvas3d.util";

/** A slow lap at helicopter height, in metres and metres per second. */
const TOUR = { speed: 48, height: 14, ahead: 55, aim: 1 };
/** Room above what covers the road, as a tunnel does, and the way over which to rise for it. */
const OVER = { room: 5, meters: 60, step: 2 };
/** Seconds to fly from the user's view to the track. */
const JOIN_SECONDS = 2.5;
/** Length of road that each camera point is averaged over, so the picture never jerks. */
const SMOOTH_METERS = 44;
const SMOOTH_SAMPLES = 11;
/** A sign appears this far ahead of the camera; it leaves the picture before the camera is there. */
const SIGN = { from: 330, full: 240, until: 25, aside: 13 };
const SIGN_PIXELS = { width: 208, height: 104 };

const drawSign = ({ turn, name }: TrackCorner) => {
  const context = createReplayCanvas3D(512, 256);
  context.fillStyle = "rgba(243, 241, 234, 0.9)";
  context.fillRect(253, 150, 6, 106);
  context.textAlign = "center";
  context.textBaseline = "middle";
  const font = (size: number) =>
    `600 ${size}px Saira, ui-sans-serif, system-ui, "Segoe UI", sans-serif`;
  const title = name ?? `Turn ${turn}`;
  let size = 60;
  context.font = font(size);
  while (context.measureText(title).width > 470) context.font = font(--size);
  const width = Math.max(context.measureText(title).width + 48, 190);
  context.fillStyle = "rgba(11, 14, 18, 0.88)";
  context.fillRect(256 - width / 2, 0, width, 150);
  context.fillStyle = "#f3f1ea";
  context.fillText(title, 256, name ? 96 : 76);
  if (name) {
    context.fillStyle = "#ffe3a3";
    context.font = font(34);
    context.fillText(`Turn ${turn}`, 256, 36);
  }
  const map = new CanvasTexture(context.canvas);
  map.colorSpace = SRGBColorSpace;
  return map;
};

/** Flies along the lap in race direction, with a sign at each corner. */
export const createReplayTour3D = ({
  route,
  corners,
  topY,
  metersToWorld,
}: {
  /** The closed road centre in race direction; its last point repeats the first. */
  route: readonly Vector3[];
  corners: readonly TrackCorner[];
  /** Height of the highest thing standing at a point. */
  topY: (x: number, z: number) => number;
  metersToWorld: number;
}) => {
  const distances = [0];
  for (let index = 1; index < route.length; index++)
    distances.push(distances[index - 1] + route[index].distanceTo(route[index - 1]));
  const length = distances[distances.length - 1];
  const meters = (value: number) => value * metersToWorld;

  const pointAt = (distance: number, into: Vector3) => {
    const at = MathUtils.euclideanModulo(distance, length);
    let low = 1;
    let high = distances.length - 1;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (distances[middle] < at) low = middle + 1;
      else high = middle;
    }
    const from = distances[low - 1];
    return into.lerpVectors(
      route[low - 1],
      route[low],
      (at - from) / Math.max(distances[low] - from, 1e-12),
    );
  };
  const sample = new Vector3();
  const smoothPointAt = (distance: number, into: Vector3) => {
    into.set(0, 0, 0);
    for (let index = 0; index < SMOOTH_SAMPLES; index++)
      into.add(
        pointAt(distance + meters((index / (SMOOTH_SAMPLES - 1) - 0.5) * SMOOTH_METERS), sample),
      );
    return into.divideScalar(SMOOTH_SAMPLES);
  };

  // The flight height above the smoothed road at even steps. The highest need within reach,
  // averaged twice over half that reach, is never below the need itself and rises gently.
  const steps = Math.max(1, Math.ceil(length / meters(OVER.step)));
  const reach = Math.round(OVER.meters / OVER.step);
  const around = (values: number[], at: number, spread: number) =>
    Array.from(
      { length: spread * 2 + 1 },
      (_, index) => values[MathUtils.euclideanModulo(at + index - spread, steps)],
    );
  const average = (values: number[]) =>
    values.map((_, index) => {
      const near = around(values, index, Math.floor(reach / 2));
      return near.reduce((sum, value) => sum + value, 0) / near.length;
    });
  const needs = Array.from({ length: steps }, (_, index) => {
    const { x, y, z } = smoothPointAt((index / steps) * length, new Vector3());
    return Math.max(meters(TOUR.height), topY(x, z) + meters(OVER.room) - y);
  });
  const heights = average(
    average(needs.map((_, index) => Math.max(...around(needs, index, reach)))),
  );
  const heightAt = (distance: number) => {
    const at = (distance / length) * steps;
    const index = Math.floor(at);
    return MathUtils.lerp(heights[index % steps], heights[(index + 1) % steps], at - index);
  };

  const group = new Group();
  const signs = corners.map((corner) => {
    let nearest = 0;
    let gap = Number.POSITIVE_INFINITY;
    route.forEach((point, index) => {
      const next = Math.hypot(point.x - corner.x, point.z - corner.y);
      if (next < gap) [nearest, gap] = [index, next];
    });
    const distance = distances[nearest];
    // Stand on the outside of the bend, clear of the road.
    const place = pointAt(distance, new Vector3());
    const outside = place
      .clone()
      .multiplyScalar(2)
      .sub(pointAt(distance - meters(25), new Vector3()))
      .sub(pointAt(distance + meters(25), new Vector3()))
      .setY(0)
      .normalize();
    place.addScaledVector(outside, meters(SIGN.aside));
    const sprite = new Sprite(
      new SpriteMaterial({
        map: drawSign(corner),
        transparent: true,
        depthTest: false,
        depthWrite: false,
      }),
    );
    sprite.center.set(0.5, 0);
    sprite.position.copy(place);
    sprite.visible = false;
    group.add(sprite);
    return { sprite, distance };
  });

  let travelled = 0;
  let joining = 0;
  const from = { position: new Vector3(), target: new Vector3() };
  const position = new Vector3();
  const aim = new Vector3();

  return {
    group,
    start: (camera: Vector3, target: Vector3) => {
      travelled = 0;
      joining = JOIN_SECONDS;
      from.position.copy(camera);
      from.target.copy(target);
    },
    stop: () => {
      for (const { sprite } of signs) sprite.visible = false;
    },
    /** Moves on by `seconds` and places the camera and what it looks at. */
    move: (seconds: number, camera: Vector3, target: Vector3) => {
      joining = Math.max(0, joining - seconds);
      const share = MathUtils.smootherstep(1 - joining / JOIN_SECONDS, 0, 1);
      travelled = (travelled + meters(TOUR.speed) * seconds * share) % length;
      smoothPointAt(travelled, position).y += heightAt(travelled);
      smoothPointAt(travelled + meters(TOUR.ahead), aim).y += meters(TOUR.aim);
      camera.lerpVectors(from.position, position, share);
      // Look at the track first, then come down to it.
      target.lerpVectors(from.target, aim, 1 - (1 - share) ** 2);
    },
    /** Signs keep one size on the screen. */
    placeSigns: (camera: PerspectiveCamera, screenHeight: number) => {
      const perPixel = (2 * Math.tan(MathUtils.degToRad(camera.fov / 2))) / screenHeight;
      for (const { sprite, distance } of signs) {
        const ahead = MathUtils.euclideanModulo(distance - travelled, length) / metersToWorld;
        sprite.visible = joining < 1 && ahead < SIGN.from && ahead > SIGN.until;
        if (!sprite.visible) continue;
        const size = perPixel * camera.position.distanceTo(sprite.position);
        sprite.scale.set(size * SIGN_PIXELS.width, size * SIGN_PIXELS.height, 1);
        sprite.renderOrder = 30 - ahead / SIGN.from;
        sprite.material.opacity = 1 - MathUtils.smoothstep(ahead, SIGN.full, SIGN.from);
      }
    },
  };
};
