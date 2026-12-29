import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import {
  AgXToneMapping,
  CatmullRomCurve3,
  type Group,
  InstancedMesh,
  LineSegments,
  MathUtils,
  Mesh,
  type MeshStandardMaterial,
  type Object3D,
  PCFShadowMap,
  PerspectiveCamera,
  Quaternion,
  Raycaster,
  RenderTarget,
  Scene,
  Spherical,
  Sprite,
  SRGBColorSpace,
  type Texture,
  Vector2,
  Vector3,
  WebGPURenderer,
} from "three/webgpu";
import type { CarTelemetryPayload } from "../types/carTelemetry.types";
import type { ReplaySessionData } from "../types/openf1.types";
import type { TrackCorner, TrackViewProps } from "../types/replay.types";
import {
  cameraLift3D,
  constrainMapCamera3D,
  createCameraClearance3D,
  fitTrackOverviewCamera3D,
  glideCamera3D,
  mapViewCamera3D,
} from "./mapCamera3d.util";
import { REPLAY_CAR_LAYER_3D } from "./replayAtmosphere3d.util";
import { runReplayBuild3D } from "./replayBuild3d.util";
import { loadReplayCarModel3D, REPLAY_CAR_LENGTH_METERS } from "./replayCar3d.util";
import { createReplayCarMotion3D, type ReplayCarPose3D } from "./replayCarMotion3d.util";
import { elevateReplayPitLane3D, elevateReplayTrack3D } from "./replayElevation3d.util";
import type { ReplayEnvironment } from "./replayEnvironment.util";
import { CpuClusteredLighting, FixedClusteredLighting } from "./replayLightGrid3d.util";
import { replayMetersToWorld3D } from "./replayMaterials3d.util";
import { createReplayPitPlan3D } from "./replayPitLane3d.util";
import {
  createReplayQuality3D,
  REPLAY_QUALITY_STEPS_3D,
  replayPixelRatio3D,
} from "./replayQuality3d.util";
import { createReplayTour3D } from "./replayTour3d.util";
import {
  createReplayVolumetricLighting3D,
  type ReplayGlassPanel3D,
} from "./replayVolumetricLighting3d.util";
import {
  createReplayWorld3D,
  REPLAY_CLUSTERED_LIGHT_LIMIT_3D,
  type ReplayWorld3D,
} from "./replayWorld3d.util";
import { getTrackBounds3D, PIT_LANE_3D, type TrackPoint3D, toTrackPoints3D } from "./track3d.util";

/** Everything that changes while the replay runs. Only changed fields are sent. */
export type ReplaySceneFrame3D = Pick<
  TrackViewProps,
  "driverStates" | "driverNames" | "selectedDrivers"
> & {
  environment: ReplayEnvironment;
  telemetry: CarTelemetryPayload | null;
  data: ReplaySessionData | null;
  follow: number | null;
  /** The camera flies along the lap by itself. */
  tour: boolean;
};

export type ReplaySavedView3D = {
  position: [number, number, number];
  target: [number, number, number];
  follow: number | null;
  yaw: number;
  overview: boolean;
};

/** The 2D map on screen: page pixels per world unit, and where the world's origin is drawn. */
export type ReplayMapView3D = { scale: number; x: number; y: number };

export type ReplaySceneSize3D = { width: number; height: number; pixelRatio: number };

export type ReplaySceneInit3D = Pick<
  TrackViewProps,
  "trackPath" | "pitLanePath" | "surroundings" | "driverTeams"
> & {
  circuitKey?: number;
  corners: TrackCorner[];
  /** Degrees that recorded coordinates were turned counter-clockwise, so true north is known. */
  trackRotation: number;
  size: ReplaySceneSize3D;
  frame: ReplaySceneFrame3D;
  savedView: ReplaySavedView3D | null;
  reducedMotion: boolean;
  /** Set when the scene shares its thread with the page, which must stay responsive. */
  onPage: boolean;
};

/** Pointer, wheel and click events, as plain data that can cross to a worker. */
export type ReplaySceneInput3D = {
  type: string;
  clientX: number;
  clientY: number;
  pointerId?: number;
  pointerType?: string;
  button?: number;
  deltaY?: number;
  deltaMode?: number;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
};

export type ReplaySceneCallbacks3D = {
  onProgress: (progress: number) => void;
  onReady: () => void;
  onStats: (stats: Record<string, string>, view: ReplaySavedView3D) => void;
  onFollow: (driverNumber: number) => void;
  /** The user took the camera during a flight between the views. */
  onTakeover: () => void;
  /** The user took the camera during a tour. */
  onTourEnd: () => void;
  onError: (message: string) => void;
};

/** Car length in overview, where a real-size car would shrink to a speck. */
const OVERVIEW_CAR_LENGTH = 0.0059;
/** The chase view, in metres above and behind the followed car. */
const CHASE = { height: 12, behind: 25, target: 0.6 };
/** Cars park nose out, so a garage is watched from the lane, low enough to look inside. */
const GARAGE_VIEW = { height: 3.6, behind: -13, target: 0.6 };
const FOLLOW_SECONDS = 1.3;
/** Time constant of the zoom and orbit buttons; they arrive after about three of these. */
const GLIDE_SECONDS = 0.12;
const STATS_INTERVAL_MS = 100;
const PROGRAM_ERROR = "The 3D circuit could not prepare its graphics on this device.";
const UP = new Vector3(0, 1, 0);

const shortAngle = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle));

const makeCurve = (points: TrackPoint3D[], closed: boolean) =>
  new CatmullRomCurve3(
    points.map(({ x, y = 0, z }) => new Vector3(x, y, z)),
    closed,
    "centripetal",
  );

const disposeObject = (object: Object3D) => {
  object.traverse((child) => {
    if (child instanceof Sprite) {
      child.material.map?.dispose();
      child.material.dispose();
      return;
    }
    if (!(child instanceof Mesh) && !(child instanceof LineSegments)) return;
    if (child instanceof InstancedMesh) child.dispose();
    if (!child.geometry.userData.sharedReplayCarResource) child.geometry.dispose();
    const materials = Array.isArray(child.material) ? child.material : [child.material];
    for (const material of materials) {
      if ("map" in material) (material.map as Texture | null)?.dispose();
      if (!material.userData.sharedReplayCarResource) material.dispose();
    }
  });
};

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** Stands in for the canvas element, which a worker does not have. */
const createControlsElement = (size: ReplaySceneSize3D) => {
  const target = new EventTarget();
  const element = Object.assign(target, {
    style: {} as CSSStyleDeclaration,
    getRootNode: () => target,
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: size.width, height: size.height }),
  });
  Object.defineProperties(element, {
    ownerDocument: { value: target },
    clientWidth: { get: () => size.width },
    clientHeight: { get: () => size.height },
  });
  return element as unknown as HTMLElement;
};

/**
 * The 3D circuit without React or DOM, so that it runs in a worker as well as on the page.
 * It loads in the background and reports `onReady` after its first complete frame.
 */
export const createReplayScene3D = (
  canvas: HTMLCanvasElement | OffscreenCanvas,
  init: ReplaySceneInit3D,
  callbacks: ReplaySceneCallbacks3D,
) => {
  const { surroundings, reducedMotion } = init;
  const frame = { ...init.frame };
  const size = { ...init.size };
  const stats: Record<string, string> = {};
  const loading = new AbortController();
  const elevation = elevateReplayTrack3D(toTrackPoints3D(init.trackPath), init.circuitKey);
  const trackPoints = elevation.points;
  const pitPoints = toTrackPoints3D(init.pitLanePath ?? [], false);

  const renderer = new WebGPURenderer({
    canvas: canvas as HTMLCanvasElement,
    antialias: false,
    alpha: false,
    trackTimestamp: true,
  });
  // Disposing a renderer that never started would start it, and its loop, for good.
  const disposeRenderer = () => {
    if (renderer.initialized) renderer.dispose();
  };
  let rendererReady: Promise<unknown> | undefined;
  let carModelReady: ReturnType<typeof loadReplayCarModel3D> | undefined;
  const aborted = new Promise<never>((_, reject) => {
    loading.signal.addEventListener("abort", () => reject(loading.signal.reason));
  });
  aborted.catch(() => {});
  /** So that a request that never ends cannot hold up the clean-up. */
  const unlessAborted = <T>(work: Promise<T>) => Promise.race([work, aborted]);
  const scene = new Scene();
  const camera = new PerspectiveCamera(42, 1, 0.006, 64);
  camera.layers.enable(REPLAY_CAR_LAYER_3D);
  const element = createControlsElement(size);
  const controls = new OrbitControls(camera, element);
  controls.enableDamping = !reducedMotion;
  controls.dampingFactor = 0.07;
  controls.enablePan = true;
  controls.screenSpacePanning = false;
  controls.maxPolarAngle = (Math.PI * 78) / 180;
  controls.minPolarAngle = Math.PI * 0.025;

  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = AgXToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFShadowMap;

  const bounds = getTrackBounds3D(trackPoints);
  const center = new Vector3(bounds.centerX, 0, bounds.centerZ);
  const span = Math.max(bounds.width, bounds.depth, 0.5);
  const trackHeights = trackPoints.map((point) => point.y ?? 0);
  const overviewTarget = center
    .clone()
    .setY((Math.min(...trackHeights) + Math.max(...trackHeights)) / 2);
  const metersToWorld = replayMetersToWorld3D(surroundings);
  const realCarLength = REPLAY_CAR_LENGTH_METERS * metersToWorld;
  const realCarScale = realCarLength / OVERVIEW_CAR_LENGTH;
  const trackCurve = makeCurve(trackPoints, true);
  const trackRoute = Array.from({ length: 1001 }, (_, index) => ({
    point: trackCurve.getPointAt(index / 1000),
    tangent: trackCurve.getTangentAt(index / 1000),
  }));
  const elevatedPitPoints = trackPoints.some((point) => Math.abs(point.y ?? 0) > 1e-7)
    ? elevateReplayPitLane3D(pitPoints, trackRoute, metersToWorld)
    : pitPoints;
  const pitCurve = elevatedPitPoints.length >= 2 ? makeCurve(elevatedPitPoints, false) : null;
  const pitRoute = pitCurve
    ? Array.from({ length: 201 }, (_, index) => ({
        point: pitCurve.getPointAt(index / 200),
        tangent: pitCurve.getTangentAt(index / 200),
      }))
    : [];
  // Every session has its own track points, so the plan and the world change together.
  const pitPlan = createReplayPitPlan3D({ pitRoute, trackRoute, data: frame.data, metersToWorld });
  const motion = createReplayCarMotion3D({ trackRoute, pitRoute, metersToWorld, pitPlan });
  let drawingBufferWidth = 1;
  let drawingBufferHeight = 1;
  let world: ReplayWorld3D;
  let clearance: ReturnType<typeof createCameraClearance3D>;
  const measureClearance = () =>
    createCameraClearance3D({
      terrainY: world.terrainY,
      surroundings,
      road: trackRoute.map(({ point }) => point),
      boxes: [
        ...world.stands.map((stand) => {
          const depth = stand.rows * stand.rowDepthM * metersToWorld;
          return {
            x: stand.x + (Math.cos(stand.angle) * depth) / 2,
            z: stand.z - (Math.sin(stand.angle) * depth) / 2,
            angle: stand.angle,
            halfX: depth / 2 + 2 * metersToWorld,
            halfZ: (stand.lengthM * metersToWorld) / 2,
            top: stand.y + (stand.rows * stand.rowRiseM + (stand.covered ? 7 : 2)) * metersToWorld,
          };
        }),
        ...world.pitBays.map(({ point, tangent, side, spacing }) => {
          const { garageDoorM, garageBackM } = PIT_LANE_3D;
          const offset =
            ((garageDoorM + garageBackM) / 2 + (pitPlan?.fastLaneOffsetM ?? 0)) * metersToWorld;
          return {
            x: point.x + tangent.z * side * offset,
            z: point.z - tangent.x * side * offset,
            angle: Math.atan2(tangent.x, tangent.z),
            halfX: ((garageBackM - garageDoorM) / 2 + 1) * metersToWorld,
            halfZ: spacing / 2,
            top: (point.y ?? 0) + 9 * metersToWorld,
          };
        }),
      ],
    });

  let tour: ReturnType<typeof createReplayTour3D> | undefined;
  let touring = false;
  const endTour = () => {
    if (!frame.tour) return;
    frame.tour = false;
    callbacks.onTourEnd();
  };

  let carModel: Awaited<ReturnType<typeof loadReplayCarModel3D>> | undefined;
  let volumetric: ReturnType<typeof createReplayVolumetricLighting3D> | undefined;
  const cars = new Map<number, Group>();
  let overviewDistance = 1;
  const savedView = init.savedView?.follow === frame.follow ? init.savedView : null;
  let overview = savedView?.overview ?? true;
  /** What is left of the zoom (as a logarithm) and the turn asked for with the buttons. */
  const glide = { zoom: 0, turn: 0 };
  const stopGlide = () => Object.assign(glide, { zoom: 0, turn: 0 });
  let previousFollow: number | null = savedView?.follow ?? null;
  let previousReplayTime: number | null = null;
  // Seconds left of the flight to a newly followed car.
  let followTransition = 0;
  const flight = { target: new Vector3(), offset: new Spherical() };
  let followedPosition: Vector3 | null = null;
  const travel = new Vector3();
  camera.userData.velocity = travel;
  let followedYaw = 0;
  let inGarage = false;
  let cameraYaw = savedView?.yaw ?? 0;
  let dragging = false;
  let panning = false;
  let lift = 0;
  let liftSpeed = 0;
  let animationFrame = 0;
  let active = true;
  let disposed = false;
  let initialized = false;
  let ready = false;
  let settled = false;
  let failed = false;
  let renderFrames = 0;
  const quality = createReplayQuality3D();
  let frameInterval = 0;
  let cpuMs = 0;
  let gpuMs = 0;
  let readingGpu: Promise<void> | null = null;

  // Between the 2D map (0) and the user's own view (1).
  let approach = 1;
  let mapView: ReplayMapView3D | null = null;
  const ownView = { position: new Vector3(), target: new Vector3() };
  let blended = false;
  /** The user's own view is kept aside while the picture is on its way to or from the 2D map. */
  const restoreOwnView = () => {
    if (!blended) return;
    blended = false;
    camera.position.copy(ownView.position);
    controls.target.copy(ownView.target);
  };
  const blendWithMap = () => {
    if (approach >= 1 || !mapView) return;
    ownView.position.copy(camera.position);
    ownView.target.copy(controls.target);
    blended = true;
    mapViewCamera3D(camera, controls.target, mapView, size, overviewTarget.y, approach);
  };

  const saveView = (): ReplaySavedView3D => {
    const position = (blended ? ownView.position : camera.position).clone();
    position.y -= lift;
    return {
      position: position.toArray(),
      target: (blended ? ownView.target : controls.target).toArray(),
      follow: frame.follow,
      yaw: cameraYaw,
      overview,
    };
  };

  const fail = (message: string, error?: unknown) => {
    if (disposed || failed) return;
    failed = true;
    if (animationFrame > 0) cancelAnimationFrame(animationFrame);
    animationFrame = 0;
    if (error) console.error(message, error);
    callbacks.onError(message);
  };

  const resetOverview = () => {
    overview = true;
    stopGlide();
    lift = 0;
    liftSpeed = 0;
    controls.target.copy(overviewTarget);
    const width = Math.max(size.width, 1),
      height = Math.max(size.height, 1);
    // Keep the centered projection clear of the widest side HUD and its page inset.
    const panelInset = width >= 1024 ? 330 : 298;
    const usableWidth = width >= 900 ? Math.max(width - panelInset * 2, width * 0.35) : width * 0.9;
    const usableHeight =
      width >= 900 ? Math.max(height - 280, height * 0.45) : Math.max(height * 0.52, 180);
    // The fit tries distances far beyond the depth range of a close view.
    camera.near = span * 0.05;
    camera.far = span * 200;
    camera.updateProjectionMatrix();
    overviewDistance = fitTrackOverviewCamera3D(
      camera,
      overviewTarget,
      trackPoints,
      usableWidth / width,
      usableHeight / height,
    );
    controls.minDistance = 6 * metersToWorld;
    controls.maxDistance = overviewDistance * 2;
    followTransition = 0;
    controls.update();
  };

  const resize = () => {
    restoreOwnView();
    const pixelRatio = replayPixelRatio3D(size, quality.step);
    // ClusteredLighting requires tile-aligned buffers and a symmetric camera projection.
    drawingBufferWidth = Math.ceil((size.width * pixelRatio) / 32) * 32;
    drawingBufferHeight = Math.ceil((size.height * pixelRatio) / 32) * 32;
    renderer.setDrawingBufferSize(drawingBufferWidth, drawingBufferHeight, 1);
    camera.aspect = size.width / size.height;
    camera.updateProjectionMatrix();
    if (overview && frame.follow === null) resetOverview();
  };

  /** Depth precision follows the zoom; the far plane only has to reach past the mapped area. */
  const updateDepthRange = () => {
    const reach = camera.position.distanceTo(controls.target);
    // A steep hillside below the camera must not reach in front of the near plane.
    const above = camera.position.y - world.terrainY(camera.position.x, camera.position.z);
    camera.near = MathUtils.clamp(
      Math.min(reach * 0.08, above * 0.3),
      0.35 * metersToWorld,
      span * 0.1,
    );
    camera.far = reach + span * 12;
    camera.updateProjectionMatrix();
  };

  let steeringSettling = false;
  let previousRenderTime = performance.now();
  const updateFollow = (
    followed: Group | undefined,
    pose: ReplayCarPose3D | undefined,
    seconds: number,
    flightSeconds: number,
    playing: boolean,
    seeking: boolean,
  ) => {
    const parked = followed?.visible === true && pose?.pit?.state === "garage";
    if (frame.follow !== previousFollow || parked !== inGarage) {
      inGarage = parked;
      if (followed?.visible || frame.follow === null) previousFollow = frame.follow;
      followedPosition = null;
      if (followed?.visible) {
        flight.target.copy(controls.target);
        flight.offset.setFromVector3(camera.position.clone().sub(controls.target));
        cameraYaw = followed.rotation.y;
        followTransition = FOLLOW_SECONDS;
      } else if (overview && frame.follow === null) resetOverview();
    }
    if (!followed?.visible) {
      followedPosition = null;
      // A flight cut short, as by a seek into unloaded data, starts again when the car is back.
      if (followTransition > 0) previousFollow = null;
      followTransition = 0;
      return;
    }
    const view = inGarage ? GARAGE_VIEW : CHASE;
    const aim = followed.position.clone();
    aim.y += view.target * metersToWorld;
    const yaw = followed.rotation.y;
    // The camera swings round behind the car as a helicopter would, a little late.
    // Without an earlier position there is nothing to ease from, as after a rebuild.
    const placed = followedPosition !== null || followTransition > 0;
    const turn =
      placed && (reducedMotion || dragging || !playing)
        ? 0
        : shortAngle(yaw - cameraYaw) * (seeking || !placed ? 1 : 1 - Math.exp(-seconds / 0.55));
    if (dragging) cameraYaw += shortAngle(yaw - followedYaw);
    cameraYaw += turn;
    followedYaw = yaw;
    if (followTransition > 0) {
      followTransition = reducedMotion ? 0 : Math.max(0, followTransition - flightSeconds);
      const share = 1 - followTransition / FOLLOW_SECONDS;
      const eased = share * share * share * (share * (share * 6 - 15) + 10);
      const end = new Spherical().setFromVector3(
        new Vector3(0, view.height - view.target, -view.behind)
          .multiplyScalar(metersToWorld)
          .applyAxisAngle(UP, cameraYaw),
      );
      // Turn to the car first, and pull back on long hops, so it stays in view on the way.
      const hop = flight.target.distanceTo(aim) * 1.2;
      const pullBack =
        Math.max(0, hop - Math.max(flight.offset.radius, end.radius)) * Math.sin(Math.PI * eased);
      controls.target.lerpVectors(flight.target, aim, 1 - (1 - eased) ** 4);
      camera.position
        .setFromSpherical(
          new Spherical(
            Math.exp(MathUtils.lerp(Math.log(flight.offset.radius), Math.log(end.radius), eased)) +
              pullBack,
            MathUtils.lerp(flight.offset.phi, end.phi, eased),
            flight.offset.theta + shortAngle(end.theta - flight.offset.theta) * eased,
          ),
        )
        .add(controls.target);
    } else {
      // Move with the car exactly, whatever the speed; a pan offset eases back once released.
      const step = followedPosition ? aim.clone().sub(followedPosition) : new Vector3();
      const rest = aim
        .clone()
        .sub(controls.target)
        .sub(step)
        .multiplyScalar(panning ? 0 : reducedMotion || !placed ? 1 : 1 - Math.exp(-seconds / 0.2));
      const offset = camera.position.clone().sub(controls.target).applyAxisAngle(UP, turn);
      controls.target.add(step).add(rest);
      if (controls.target.distanceTo(aim) < metersToWorld * 0.005) controls.target.copy(aim);
      camera.position.copy(controls.target).add(offset);
    }
    followedPosition = aim;
    stats.followHeight = followed.position.y.toFixed(5);
    stats.followYaw = yaw.toFixed(6);
  };

  const updateCars = (seconds = 0, flightSeconds = seconds) => {
    steeringSettling = false;
    if (!carModel) return;
    const { driverStates, environment, telemetry, data, selectedDrivers, driverNames } = frame;
    const replayTime = environment.timeMs;
    const elapsed = previousReplayTime === null ? 0 : replayTime - previousReplayTime;
    const seeking = previousReplayTime !== null && (elapsed < 0 || elapsed > 1000);
    previousReplayTime = replayTime;
    const metersAway = camera.position.distanceTo(controls.target) / metersToWorld;
    const growth = MathUtils.smoothstep(Math.log(metersAway), Math.log(70), Math.log(1400));
    const overviewScale = MathUtils.lerp(1, 1 / realCarScale, growth);
    const poses = motion.update({
      driverStates,
      environment,
      telemetry,
      data,
      cameraPosition: camera.position,
      reducedMotion,
      wetness: environment.rainfall,
      overviewScale,
    });
    for (const [number, car] of cars) if (!poses.has(number)) car.visible = false;
    for (const [driverNumber, pose] of poses) {
      const state = driverStates[driverNumber];
      if (!state) continue;
      let car = cars.get(driverNumber);
      if (!car) {
        car = carModel.createCar(
          driverNumber,
          state.color,
          driverNames[driverNumber] ?? String(driverNumber),
        );
        car.traverse((child) => child.layers.set(REPLAY_CAR_LAYER_3D));
        cars.set(driverNumber, car);
        scene.add(car);
      }
      car.visible = true;
      car.scale.setScalar((pose.scale * realCarLength) / carModel.length);
      car.position.set(pose.position.x, pose.position.y, pose.position.z);
      car.rotation.set(pose.slopePitch, pose.yaw, pose.bankRoll, "YXZ");
      carModel.updateCar(car, pose);
      steeringSettling ||= pose.settling;
      const bodyMaterial = car.userData.bodyMaterial as MeshStandardMaterial;
      bodyMaterial.color.set(state.color);
      const selected = selectedDrivers.includes(driverNumber);
      bodyMaterial.emissive.set(selected ? state.color : 0x000000);
      bodyMaterial.emissiveIntensity = selected ? 0.2 : 0;
    }
    world.updatePitCrews([...poses.values()].flatMap((pose) => pose.pit ?? []));
    // Lets rain slant towards a camera that travels with a car.
    const pose = frame.follow === null ? undefined : poses.get(frame.follow);
    travel.set(0, 0, pose?.speed ?? 0).applyAxisAngle(UP, pose?.yaw ?? 0);
    updateFollow(
      frame.follow === null ? undefined : cars.get(frame.follow),
      pose,
      seconds,
      flightSeconds,
      elapsed !== 0,
      seeking,
    );
  };

  /** Raise the camera over whatever stands below it or in front of its target. */
  const applyLift = (seconds: number) => {
    const distance = camera.position.distanceTo(controls.target);
    const ahead =
      (camera.position.x - controls.target.x) * Math.sin(followedYaw) +
      (camera.position.z - controls.target.z) * Math.cos(followedYaw);
    // From the lane, a parked car is seen through its garage door, under the roof.
    const throughDoor = inGarage && ahead > distance * 0.6;
    const { required, eased } = cameraLift3D(
      camera.position,
      controls.target,
      // A tour already flies over what covers the road.
      throughDoor || touring ? world.terrainY : clearance,
      // From far away, stay well above hills that would otherwise fill the picture.
      throughDoor ? metersToWorld : Math.max(2.6 * metersToWorld, distance * 0.05),
    );
    // A critically damped spring starts and ends gently in both directions.
    const pace = eased > lift ? 5.5 : 2.5;
    const gap = lift - eased;
    const push = (liftSpeed + pace * gap) * seconds;
    const decay = Math.exp(-pace * seconds);
    liftSpeed = (liftSpeed - pace * push) * decay;
    lift = Math.max(required, eased + (gap + push) * decay);
    if (reducedMotion || Math.abs(lift - eased) < metersToWorld * 0.01) {
      lift = Math.max(required, eased);
      liftSpeed = 0;
    }
    if (lift <= 0) return;
    camera.position.y += lift;
    camera.lookAt(controls.target);
    camera.updateMatrixWorld();
  };

  const watchFrameTime = (interval: number) => {
    if (interval <= 250) frameInterval += (interval - frameInterval) * 0.08;
    if (!quality.sample(interval)) return;
    volumetric?.setOcclusion(REPLAY_QUALITY_STEPS_3D[quality.step].occlusion);
    stats.quality = String(quality.step);
    resize();
  };
  let timed = false;
  const readGpuTime = () => {
    if (readingGpu || !timed) return;
    readingGpu = Promise.all([
      renderer.resolveTimestampsAsync("render"),
      renderer.resolveTimestampsAsync("compute"),
    ])
      .then(([drawing, computing]) => {
        const total = (drawing ?? 0) + (computing ?? 0);
        if (total > 0) gpuMs += (total - gpuMs) * (gpuMs ? 0.1 : 1);
      })
      .catch(() => {})
      .finally(() => {
        readingGpu = null;
      });
  };

  const updateLabels = () => {
    // Group scale at which one metre is one world unit.
    const realScaleUnit = REPLAY_CAR_LENGTH_METERS / (carModel?.length ?? 1);
    const cameraUp = new Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
    const inverse = new Quaternion();
    const current = frame;
    const width = Math.max(size.width, 1);
    const height = Math.max(size.height, 1);
    const occupied: Array<{ x: number; y: number; width: number; height: number }> = [];
    const ordered = [...cars.entries()]
      .filter(([, car]) => car.visible)
      .sort(
        ([a], [b]) =>
          Number(b === frame.follow) - Number(a === frame.follow) ||
          Number(current.selectedDrivers.includes(b)) -
            Number(current.selectedDrivers.includes(a)) ||
          (current.driverStates[a]?.racePosition ?? 99) -
            (current.driverStates[b]?.racePosition ?? 99),
      );
    for (const [, car] of ordered) {
      const caption = car.userData.caption as Sprite | undefined;
      if (!caption) continue;
      caption.visible = false;
      const distance = camera.position.distanceTo(car.position);
      const worldPerPixel = (2 * Math.tan(MathUtils.degToRad(camera.fov / 2)) * distance) / height;
      // Sit just above the car as it appears on screen, clear of its nose from any angle.
      const meter = car.scale.x / realScaleUnit;
      inverse.copy(car.quaternion).invert();
      const up = cameraUp.clone().applyQuaternion(inverse);
      const clear =
        (Math.abs(up.z) * 2.9 + Math.abs(up.x) + Math.abs(up.y)) * meter + worldPerPixel * 11;
      caption.position.copy(up).multiplyScalar(clear / car.scale.x);
      caption.scale.set((worldPerPixel * 44) / car.scale.x, (worldPerPixel * 16) / car.scale.y, 1);
      const projected = car.position.clone().addScaledVector(cameraUp, clear);
      projected.project(camera);
      if (
        projected.z < -1 ||
        projected.z > 1 ||
        Math.abs(projected.x) > 1 ||
        Math.abs(projected.y) > 1
      )
        continue;
      const box = {
        x: ((projected.x + 1) / 2) * width - 23,
        y: ((1 - projected.y) / 2) * height - 8.5,
        width: 46,
        height: 17,
      };
      if (
        occupied.some(
          (other) =>
            box.x < other.x + other.width + 3 &&
            box.x + box.width + 3 > other.x &&
            box.y < other.y + other.height + 3 &&
            box.y + box.height + 3 > other.y,
        )
      )
        continue;
      occupied.push(box);
      caption.visible = true;
    }
  };

  // Graphics programs are always built in the background. Three leaves out an object whose program
  // is not ready, so the scene is shown only once nothing is left to build.
  // This relies on internals of three r185. On an upgrade, recheck in WebGPUPipelineUtils and the
  // WebGL backend that `createRenderPipeline(object, promises)` still adds one promise per program,
  // that a failed program resolves with `error` set in the backend's data for `object.pipeline`,
  // and that `Pipelines.isReady` still leaves out unfinished objects.
  const building = new Set<Promise<unknown>>();
  let requested = 0;
  let inBackground = false;
  const buildInBackground = () => {
    const backend = renderer.backend as unknown as {
      createRenderPipeline: (
        object: { pipeline: object },
        promises: Promise<unknown>[] | null,
      ) => void;
      get: (pipeline: object) => { error?: boolean };
    };
    renderer.debug.onShaderError = (gl, program) =>
      fail(PROGRAM_ERROR, gl.getProgramInfoLog(program) || "A program did not link");
    const create = backend.createRenderPipeline.bind(backend);
    backend.createRenderPipeline = (object, promises) => {
      if (!inBackground) return create(object, promises);
      const made: Promise<unknown>[] = [];
      create(object, made);
      const { pipeline } = object;
      for (const program of made) {
        requested++;
        building.add(program);
        void program.finally(() => {
          building.delete(program);
          // Three has logged the reason already.
          if (backend.get(pipeline).error) fail(PROGRAM_ERROR);
          if (ready && !building.size) start();
        });
      }
    };
  };
  const drawPicture = () => {
    inBackground = true;
    try {
      volumetric?.render();
    } finally {
      inBackground = false;
    }
  };

  // Lights are part of every program. When dusk switches one on, the last picture stays on screen
  // while the new programs are built behind it.
  const shadowLights: Object3D[] = [];
  const lightCount = () => shadowLights.filter((light) => light.visible).length;
  let builtLights = 0;
  let behind: RenderTarget | null = null;
  const refreshShadows = () => {
    // A shadow map drawn before its programs were ready is empty.
    scene.traverse((object) => {
      const { shadow } = object as { shadow?: { needsUpdate: boolean } };
      if (shadow) shadow.needsUpdate = true;
    });
  };
  const drawBehind = () => {
    behind ??= new RenderTarget(32, 32);
    const before = requested;
    renderer.setRenderTarget(behind);
    try {
      drawPicture();
    } finally {
      renderer.setRenderTarget(null);
    }
    if (building.size || requested > before) return;
    builtLights = lightCount();
    refreshShadows();
  };

  const updateScene = () => {
    world.update(frame.environment, camera, renderer, controls.target);
    volumetric?.update(frame.environment, controls.target);
    renderer.setViewport(0, 0, drawingBufferWidth, drawingBufferHeight);
  };

  let statsTimer: ReturnType<typeof setTimeout> | null = null;
  const reportStats = () => {
    statsTimer ??= setTimeout(() => {
      statsTimer = null;
      if (!disposed && initialized) callbacks.onStats({ ...stats }, saveView());
    }, STATS_INTERVAL_MS);
  };

  const render = (now = performance.now()) => {
    animationFrame = 0;
    if (disposed || failed || !initialized || !active) return;
    // OrbitControls emits change inside update; avoid queuing a second frame from that event.
    animationFrame = -1;
    let unfinished = false;
    try {
      unfinished = drawFrame(now);
    } catch (error) {
      fail("The 3D circuit could not render on this device.", error);
    } finally {
      animationFrame = 0;
    }
    if (unfinished) start();
  };

  /** Moves and draws everything once; true when the next frame will differ. */
  const drawFrame = (now: number) => {
    restoreOwnView();
    const cameraPosition = camera.position.clone();
    const interval = now - previousRenderTime;
    const seconds = Math.min(0.05, Math.max(0, interval / 1000));
    watchFrameTime(interval);
    previousRenderTime = now;
    const started = performance.now();
    // The lift is added after the controls run, so it never feeds back into them.
    camera.position.y -= lift;
    if (touring !== frame.tour) {
      touring = frame.tour;
      if (touring) {
        overview = false;
        tour?.start(camera.position, controls.target);
      } else tour?.stop();
    }
    // A flight keeps to the clock when frames are slow, or it would hang half way.
    const flightSeconds = MathUtils.clamp(interval / 1000, 0, 0.2);
    updateCars(seconds, flightSeconds);
    if (touring) tour?.move(interval > 250 ? 0 : flightSeconds, camera.position, controls.target);
    if (followTransition > 0 || touring) stopGlide();
    // The first frame after a rest has no useful interval of its own.
    const glideSeconds = interval > 250 ? 1 / 60 : seconds;
    glideCamera3D(
      camera,
      controls,
      glide,
      reducedMotion ? 1 : 1 - Math.exp(-glideSeconds / GLIDE_SECONDS),
    );
    const controlsChanged = controls.update();
    controls.maxDistance = constrainMapCamera3D(
      camera,
      controls.target,
      surroundings?.coverage,
      overviewTarget,
      span,
      controls.minDistance,
      overviewDistance * 2,
    );
    applyLift(seconds);
    const moved = cameraPosition.distanceToSquared(camera.position) > 1e-12;
    blendWithMap();
    updateDepthRange();
    camera.updateMatrixWorld();
    updateLabels();
    if (touring) tour?.placeSigns(camera, size.height);
    updateScene();
    const waiting = lightCount() !== builtLights;
    if (waiting) drawBehind();
    else drawPicture();
    cpuMs += (performance.now() - started - cpuMs) * (renderFrames ? 0.1 : 1);
    readGpuTime();
    stats.frameMs = `cpu ${cpuMs.toFixed(1)}${
      gpuMs ? ` gpu ${gpuMs.toFixed(1)}` : ""
    } interval ${frameInterval.toFixed(1)}`;
    stats.renderFrames = String(++renderFrames);
    stats.drawCalls = String(renderer.info.render.drawCalls);
    stats.triangles = String(renderer.info.render.triangles);
    stats.pitBoxes = String(world.pitBoxCount);
    stats.mappedBuildings = String(world.mappedBuildingCount);
    stats.mappedTrees = String(world.mappedTreeCount);
    stats.clusteredLights = String(world.clusteredLightCount);
    stats.mapFeatures = String(world.mapFeatureCount);
    stats.mapTerrain = String(world.hasMappedTerrain);
    const cameraOffset = camera.position.clone().sub(controls.target);
    const cameraDistance = cameraOffset.length();
    stats.cameraDistance = cameraDistance.toFixed(6);
    stats.cameraMaxDistance = controls.maxDistance.toFixed(6);
    stats.cameraPolar = Math.acos(MathUtils.clamp(cameraOffset.y / cameraDistance, -1, 1)).toFixed(
      6,
    );
    stats.cameraAzimuth = Math.atan2(cameraOffset.x, cameraOffset.z).toFixed(6);
    stats.cameraTargetX = controls.target.x.toFixed(6);
    stats.cameraTargetY = controls.target.y.toFixed(6);
    stats.cameraTargetZ = controls.target.z.toFixed(6);
    stats.cameraPanning = String(controls.enablePan);
    reportStats();
    const gliding = glide.zoom !== 0 || glide.turn !== 0;
    return (
      controlsChanged ||
      steeringSettling ||
      followTransition > 0 ||
      moved ||
      gliding ||
      waiting ||
      touring
    );
  };

  function start() {
    if (!disposed && !failed && initialized && active && !animationFrame)
      animationFrame = requestAnimationFrame(render);
  }

  let pointerDown: { x: number; y: number } | null = null;
  controls.addEventListener("start", () => {
    // Taking hold of the camera in flight ends the flight where it is.
    if (blended) {
      blended = false;
      approach = 1;
      lift = 0;
      callbacks.onTakeover();
    }
    endTour();
    dragging = true;
    overview = false;
    stopGlide();
    followTransition = 0;
  });
  controls.addEventListener("end", () => {
    dragging = false;
    panning = false;
    start();
  });
  controls.addEventListener("change", () => start());

  const pickCar = (x: number, y: number) => {
    if (!pointerDown || Math.hypot(x - pointerDown.x, y - pointerDown.y) > 5) return;
    pointerDown = null;
    const pointer = new Vector2((x / size.width) * 2 - 1, -(y / size.height) * 2 + 1);
    const raycaster = new Raycaster();
    raycaster.layers.enable(REPLAY_CAR_LAYER_3D);
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObjects([...cars.values()], true)[0];
    const driverNumber = hit?.object.userData.driverNumber;
    if (typeof driverNumber === "number") callbacks.onFollow(driverNumber);
  };

  const disposeResources = () => {
    volumetric?.dispose();
    behind?.dispose();
    world?.dispose();
    disposeObject(scene);
    // Either may still be on its way after a cancelled or failed build.
    void carModelReady?.then((model) => model.dispose()).catch(() => {});
    motion.reset();
    // A timer readback still in flight needs its buffers for a moment longer.
    void Promise.allSettled([rendererReady, readingGpu]).then(disposeRenderer);
    cars.clear();
  };

  renderer.onDeviceLost = () => fail("The 3D circuit lost its graphics device.");
  renderer.onError = (error) => fail("The 3D circuit reported a graphics error.", error);
  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    fail("The 3D circuit lost its graphics context.");
  });

  /** Draw every object, detail level and effect once, wherever it is, to have its program built. */
  const buildPrograms = async () => {
    const sample = cars.size ? null : carModel?.createCar(0, "#ffffff", "");
    if (sample) {
      sample.traverse((child) => child.layers.set(REPLAY_CAR_LAYER_3D));
      scene.add(sample);
    }
    const hidden: Object3D[] = [];
    const culled: Object3D[] = [];
    scene.traverse((object) => {
      if ((object as { isLight?: boolean }).isLight) return;
      if (!object.visible) hidden.push(object);
      if (object.frustumCulled) culled.push(object);
    });
    const show = (everything: boolean) => {
      for (const object of hidden) object.visible = everything;
      for (const object of culled) object.frustumCulled = !everything;
    };
    try {
      for (let round = 0; round < 8; round++) {
        loading.signal.throwIfAborted();
        const before = requested;
        show(true);
        try {
          drawPicture();
          volumetric?.warm(() => {
            drawPicture();
          });
        } finally {
          show(false);
        }
        const total = building.size;
        if (!total && requested === before) break;
        for (const program of [...building])
          void program.then(() =>
            reportProgress(0.6 + 0.35 * (1 - building.size / Math.max(total, 1))),
          );
        await unlessAborted(Promise.all(building));
        // Three updates each effect once per animation frame.
        await nextFrame();
      }
    } finally {
      if (sample) {
        scene.remove(sample);
        disposeObject(sample);
      }
    }
  };

  let progress = 0;
  /** Without a value it only tells that loading is still going on. */
  const reportProgress = (value = progress) => {
    progress = Math.max(progress, value);
    if (!disposed && !failed) callbacks.onProgress(progress);
  };

  const load = async () => {
    const started = performance.now();
    const since = (from: number) => (performance.now() - from).toFixed(1);
    rendererReady = renderer.init().then(() => {
      stats.rendererInitMs = since(started);
    });
    carModelReady = loadReplayCarModel3D(() => reportProgress()).then((model) => {
      stats.carModelMs = since(started);
      return model;
    });
    // Both are awaited below; a failure before that must not count as unhandled.
    rendererReady.catch(() => {});
    carModelReady.catch(() => {});

    const teams = new Map<string, string>();
    for (const [number, team] of Object.entries(init.driverTeams))
      teams.set(team.name, frame.driverStates[Number(number)]?.color ?? "#70808d");
    world = await runReplayBuild3D(
      createReplayWorld3D(
        scene,
        center,
        span,
        trackCurve,
        pitCurve,
        elevation.bridge,
        [...teams.values()],
        surroundings,
        pitPlan,
        MathUtils.degToRad(init.trackRotation),
        reducedMotion,
      ),
      {
        signal: loading.signal,
        onProgress: (progress) => reportProgress(progress * 0.5),
        budgetMs: init.onPage ? 8 : 40,
      },
    );
    motion.setTrackPlan(world.trackPlan);
    stats.worldBuildMs = since(started);
    if (init.onPage) await nextFrame();
    clearance = measureClearance();
    tour = createReplayTour3D({
      route: trackRoute.map(({ point }) => point),
      corners: init.corners,
      topY: clearance,
      metersToWorld,
    });
    scene.add(tour.group);
    carModel = await unlessAborted(carModelReady);
    await unlessAborted(rendererReady);
    loading.signal.throwIfAborted();

    const webgpu = "isWebGPUBackend" in renderer.backend;
    stats.renderer = webgpu ? "webgpu" : "webgl2";
    const lighting = webgpu
      ? new FixedClusteredLighting(REPLAY_CLUSTERED_LIGHT_LIMIT_3D)
      : new CpuClusteredLighting(REPLAY_CLUSTERED_LIGHT_LIMIT_3D);
    renderer.lighting = lighting;
    // Three keeps the lighting it was started with for scenes it has not met yet. Without this,
    // compiling first would write all 400 lamps into every program. The store that `getNode` fills
    // is shared by all lightings in three r185; recheck `Lighting.js` on an upgrade.
    (lighting as unknown as { getNode: (scene: Scene) => unknown }).getNode(scene);
    // WebGL2 timer queries fail with errors here; the frame interval still guides quality.
    if (!webgpu)
      (renderer.backend as unknown as { trackTimestamp: boolean }).trackTimestamp = false;
    timed = webgpu;
    buildInBackground();
    volumetric = createReplayVolumetricLighting3D({
      scene,
      camera,
      renderer,
      span,
      metersToWorld,
      spotLights: world.volumetricLights,
    });
    scene.traverse((object) => {
      if ((object as { isLight?: boolean }).isLight && object.castShadow) shadowLights.push(object);
    });
    resize();
    updateCars();
    controls.update();
    applyLift(0);
    updateDepthRange();
    camera.updateMatrixWorld();
    updateScene();
    const images = world.loadMaterials(start, async (map) => {
      loading.signal.throwIfAborted();
      renderer.initTexture(map);
      await nextFrame();
    });
    images.catch(() => {});
    stats.preparedMs = since(started);
    await buildPrograms();
    stats.programs = String(requested);
    stats.programsMs = since(started);
    loading.signal.throwIfAborted();
    builtLights = lightCount();
    // Images usually are here by now; on a slow connection flat colours stand in for them.
    await Promise.race([images, new Promise((resolve) => setTimeout(resolve, 300))]);
    loading.signal.throwIfAborted();
    refreshShadows();
    initialized = true;
    render();
    const { device } = renderer.backend as unknown as {
      device?: { queue: { onSubmittedWorkDone: () => Promise<void> } };
    };
    if (device) await unlessAborted(device.queue.onSubmittedWorkDone());
    await nextFrame();
    loading.signal.throwIfAborted();
    if (failed) return;
    stats.initialRenderMs = since(started);
    ready = true;
    reportProgress(1);
    callbacks.onStats({ ...stats }, saveView());
    callbacks.onReady();
    start();
  };

  resize();
  resetOverview();
  if (savedView && (!savedView.overview || savedView.follow !== null)) {
    overview = savedView.overview;
    camera.position.fromArray(savedView.position);
    controls.target.fromArray(savedView.target);
    controls.update();
  }

  void load()
    .catch((error) => {
      if (!loading.signal.aborted) fail("This browser could not build the 3D circuit view.", error);
    })
    .finally(() => {
      settled = true;
      if (disposed) disposeResources();
    });

  return {
    update: (changes: Partial<ReplaySceneFrame3D>) => {
      Object.assign(frame, changes);
      start();
    },
    resize: (next: ReplaySceneSize3D) => {
      Object.assign(size, next);
      if (!initialized) return;
      resize();
      // A new buffer is empty; fill it before it is shown.
      if (animationFrame > 0) cancelAnimationFrame(animationFrame);
      render();
    },
    setActive: (next: boolean) => {
      active = next;
      start();
    },
    /** Places the camera between the 2D map (0) and the user's own view (1). */
    approach: (progress: number, map: ReplayMapView3D | null) => {
      approach = progress;
      mapView = map ?? mapView;
      start();
    },
    input: (event: ReplaySceneInput3D) => {
      if (event.type === "click") return pickCar(event.clientX, event.clientY);
      if (event.type === "pointerdown") {
        pointerDown = { x: event.clientX, y: event.clientY };
        panning = event.button === 2;
      }
      const { type, ...details } = event;
      element.dispatchEvent(
        Object.assign(new Event(type), details, { pageX: event.clientX, pageY: event.clientY }),
      );
    },
    /** Frosts the picture behind the page's glass panels. */
    glass: (panels: ReplayGlassPanel3D[]) => {
      volumetric?.setGlass(panels);
      start();
    },
    orbit: (angle: number) => {
      endTour();
      overview = false;
      glide.turn += angle;
      start();
    },
    zoom: (factor: number) => {
      endTour();
      overview = false;
      glide.zoom += Math.log(factor);
      start();
    },
    reset: () => {
      endTour();
      restoreOwnView();
      resetOverview();
      start();
    },
    dispose: () => {
      disposed = true;
      loading.abort();
      if (animationFrame > 0) cancelAnimationFrame(animationFrame);
      if (statsTimer) clearTimeout(statsTimer);
      controls.dispose();
      if (settled) disposeResources();
    },
  };
};

export type ReplayScene3D = ReturnType<typeof createReplayScene3D>;
