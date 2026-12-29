import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { gaussianBlur } from "three/addons/tsl/display/GaussianBlurNode.js";
import { ao } from "three/addons/tsl/display/GTAONode.js";
import {
  cross,
  dot,
  Fn,
  float,
  getViewPosition,
  If,
  interleavedGradientNoise,
  lights,
  max,
  mix,
  normalize,
  pass,
  perspectiveDepthToViewZ,
  reference,
  renderOutput,
  rtt,
  screenCoordinate,
  screenUV,
  select,
  smoothstep,
  step,
  uniform,
  uniformArray,
  vec2,
  vec3,
  vec4,
} from "three/tsl";
import {
  AgXToneMapping,
  BoxGeometry,
  Color,
  FloatType,
  MathUtils,
  Mesh,
  NearestFilter,
  type Node,
  type PerspectiveCamera,
  RedFormat,
  RenderPipeline,
  Scene,
  type SpotLight,
  SRGBColorSpace,
  Vector2,
  type Vector3,
  Vector4,
  VolumeNodeMaterial,
  type WebGPURenderer,
} from "three/webgpu";
import { replayDaylight3D } from "./replayAtmosphere3d.util";
import type { ReplayEnvironment } from "./replayEnvironment.util";

/** Glass panels the picture can be frosted behind: header, playback, timing and telemetry. */
const MAX_GLASS_PANELS = 5;
/** Nothing of a car reaches further than this from its own camera. */
const CAR_REACH_M = 3.7;
const RUSH_SAMPLES = 8;
/** Left, top, right and bottom as shares of the picture. */
export type ReplayGlassPanel3D = [number, number, number, number];

export const replayVolumetricState3D = (environment: ReplayEnvironment) => {
  const night = 1 - replayDaylight3D(environment.localHour);
  const humidity = Math.max(0, Math.min(1, environment.humidity / 100));
  const atmosphericDensity =
    6 + humidity * 4 + environment.cloudCover * 3 + environment.rainfall * 10;

  return {
    active: night > 0.08,
    density: night * atmosphericDensity,
  };
};

/** The image pipeline: scene, contact shading, floodlit air, bloom, tone curve and grade. */
export const createReplayVolumetricLighting3D = ({
  scene,
  camera,
  renderer,
  span,
  metersToWorld,
  spotLights,
}: {
  scene: Scene;
  camera: PerspectiveCamera;
  renderer: WebGPURenderer;
  span: number;
  metersToWorld: number;
  spotLights: readonly SpotLight[];
}) => {
  const isWebGPU = "isWebGPUBackend" in renderer.backend;
  const density = uniform(0);
  const material = new VolumeNodeMaterial();
  material.steps = isWebGPU ? 6 : 4;
  material.offsetNode = interleavedGradientNoise(screenCoordinate);
  material.scatteringNode = Fn(() => density);
  material.lightsNode = lights([...spotLights]);

  const geometry = new BoxGeometry(1, 1, 1);
  const volume = new Mesh(geometry, material);
  volume.frustumCulled = false;

  // A separate scene gives the volume pass a transparent background. The main
  // pass updates the shared spotlight shadow maps against the full world first.
  const volumeScene = new Scene();
  volumeScene.add(volume);

  const scenePass = pass(scene, camera, { samples: 4 });
  const sceneColor = scenePass.getTextureNode();
  const sceneDepth = scenePass.getTextureNode("depth");
  material.depthNode = sceneDepth.sample(screenUV);
  const volumePass = pass(volumeScene, camera, { depthBuffer: false });
  volumePass.name = "Replay volumetric lighting";
  volumePass.setResolutionScale(0.125);
  const blurredVolume = gaussianBlur(volumePass, uniform(0.6));

  // The scene depth is multisampled; the shading needs one plain sample per pixel.
  const plainDepth = rtt(vec4(sceneDepth.sample(screenUV).r, 0, 0, 1), null, null, {
    type: FloatType,
    format: RedFormat,
    minFilter: NearestFilter,
    magFilter: NearestFilter,
    depthBuffer: false,
  });
  plainDepth.setResolutionScale(0.5);
  const unproject = uniform(camera.projectionMatrixInverse);
  const surfaceNormal = Fn(([at]: [Node<"vec2">]) => {
    const texel = vec2(1).div(occlusion.resolution).toVar();
    const place = (x: number, y: number) => {
      const spot = at.add(texel.mul(vec2(x, y)));
      return getViewPosition(spot, plainDepth.sample(spot).r, unproject).toVar();
    };
    const center = place(0, 0),
      left = place(-1, 0),
      right = place(1, 0),
      above = place(0, -1),
      below = place(0, 1);
    // Take the flatter side, so normals do not bend over silhouettes.
    const across = select(
      left.z.sub(center.z).abs().lessThan(right.z.sub(center.z).abs()),
      center.sub(left),
      right.sub(center),
    );
    const down = select(
      above.z.sub(center.z).abs().lessThan(below.z.sub(center.z).abs()),
      center.sub(above),
      below.sub(center),
    );
    return normalize(cross(down, across));
  });
  const occlusion = ao(
    plainDepth,
    { sample: (at: Node<"vec2">) => ({ rgb: surfaceNormal(at) }) } as unknown as Node,
    camera,
  );
  occlusion.resolutionScale = 0.5;
  occlusion.samples.value = 9;
  const occlusionMap = occlusion.getTextureNode();
  const near = reference("near", "float", camera),
    far = reference("far", "float", camera);
  const viewDepth = (depth: Node<"float">) => perspectiveDepthToViewZ(depth, near, far).negate();
  /** Averages the 5x5 sample pattern, without crossing depth edges. */
  const contactShade = Fn(() => {
    const center = viewDepth(sceneDepth.sample(screenUV).r).toVar();
    const total = float(0).toVar(),
      weight = float(1e-4).toVar();
    const texel = vec2(5 / 3).div(occlusion.resolution);
    for (let x = -1; x <= 1; x++)
      for (let y = -1; y <= 1; y++) {
        const at = screenUV.add(texel.mul(vec2(x, y)));
        const share = viewDepth(plainDepth.sample(at).r)
          .sub(center)
          .abs()
          .div(center.mul(0.03))
          .oneMinus()
          .max(1e-3);
        total.addAssign(occlusionMap.sample(at).r.mul(share));
        weight.addAssign(share);
      }
    // Far off, the shading is mostly noise and would show through the haze at the horizon.
    const distant = smoothstep(60, 200, center.div(occlusion.radius));
    return mix(total.div(weight).min(1), 1, distant);
  });
  const contrast = uniform(0.42),
    balance = uniform(new Color()),
    glare = uniform(0);
  const glow = bloom(sceneColor, 0.16, 0.5, 1.6);
  glow.setResolutionScale(0.25);

  // Blurring here at an eighth of the size costs far less than the page's `backdrop-filter`.
  const frosted = gaussianBlur(sceneColor, null, 4, { resolutionScale: 0.125 });
  const glassPanels = Array.from({ length: MAX_GLASS_PANELS }, () => new Vector4());
  const glassBounds = uniformArray<"vec4">(glassPanels);
  const behindGlass = Fn(() => {
    const inside = float(0).toVar();
    for (let index = 0; index < MAX_GLASS_PANELS; index++) {
      const panel = glassBounds.element(index);
      const from = step(panel.xy, screenUV),
        to = step(screenUV, panel.zw);
      inside.assign(max(inside, from.x.mul(from.y).mul(to.x).mul(to.y)));
    }
    return inside;
  });

  /** Metres travelled while the shutter is open, in world units; zero switches the blur off. */
  const rush = uniform(0);
  /** Where on the picture the camera is heading. */
  const heading = uniform(new Vector2(0.5, 0.5));
  const carReach = CAR_REACH_M * metersToWorld;
  /** Smears what rushes past an onboard camera, more the nearer it is. Its own car stays sharp. */
  const rushing = Fn(() => {
    const color = sceneColor.rgb.toVar();
    If(rush.greaterThan(0), () => {
      const past = (depth: Node<"float">) => smoothstep(carReach, carReach * 1.4, depth);
      const depth = viewDepth(sceneDepth.sample(screenUV).r).toVar();
      const smear = screenUV
        .sub(heading)
        .mul(rush.div(max(depth, carReach)).min(0.25))
        .mul(past(depth))
        .toVar();
      const grain = interleavedGradientNoise(screenCoordinate);
      const total = color.toVar();
      const weight = float(1).toVar();
      for (let index = 0; index < RUSH_SAMPLES; index++) {
        const at = screenUV.add(smear.mul(grain.add(index).div(RUSH_SAMPLES).sub(0.5))).clamp();
        const share = past(viewDepth(sceneDepth.sample(at).r));
        total.addAssign(sceneColor.sample(at).rgb.mul(share));
        weight.addAssign(share);
      }
      color.assign(total.div(weight));
    });
    return color;
  });

  const shading = uniform(0.8);
  let active = false,
    occluded = isWebGPU;
  // One finished picture per combination of effects, so that switching never builds a program.
  const pipelines = new Map<string, RenderPipeline>();
  const compose = (active: boolean, shaded: boolean) => {
    const key = `${active}:${shaded}`;
    const made = pipelines.get(key);
    if (made) return made;
    const glass = behindGlass().toVar();
    const picture = mix(rushing(), frosted.rgb, glass).toVar();
    // Lamps mirrored in standing water far outshine the road; compress only what is above white.
    const peak = max(max(picture.r, picture.g), picture.b);
    const over = max(peak.sub(0.55), 0);
    const kept = peak.sub(over).add(over.div(over.mul(glare).add(1)));
    let color: Node<"vec3"> = picture.mul(kept.div(max(peak, 1e-4)));
    if (shaded) color = color.mul(mix(1, contactShade(), shading.mul(glass.oneMinus())));
    if (active) {
      color = color.add(blurredVolume.rgb);
      if (isWebGPU) color = color.add(glow.rgb.div(glare.add(1)));
    }
    const lens = screenUV.sub(0.5);
    color = color.mul(balance).mul(dot(lens, lens).mul(0.42).oneMinus());
    // AgX rolls highlights off like broadcast cameras do, but leaves the picture flat.
    const mapped = renderOutput(vec4(color, 1), AgXToneMapping, SRGBColorSpace).rgb;
    const curve = mapped.mul(mapped).mul(float(3).sub(mapped.mul(2)));
    const shaped = mix(mapped, curve, contrast);
    const grey = dot(shaped, vec3(0.2126, 0.7152, 0.0722));
    const graded = mix(vec3(grey), shaped, 1.2);
    const dither = interleavedGradientNoise(screenCoordinate).sub(0.5).div(255);
    const pipeline = new RenderPipeline(renderer, vec4(graded.add(dither).clamp(), 1));
    pipeline.outputColorTransform = false;
    pipelines.set(key, pipeline);
    return pipeline;
  };
  let pipeline = compose(false, false);

  return {
    setGlass: (panels: ReplayGlassPanel3D[]) => {
      glassPanels.forEach((panel, index) => {
        panel.fromArray(panels[index] ?? [0, 0, 0, 0]);
      });
    },
    /** World units travelled per exposure, and the picture's vanishing point as shares of it. */
    setRush: (travelled: number, x: number, y: number) => {
      rush.value = travelled;
      heading.value.set(x, y);
    },
    /** Contact shading is the first effect a slow device loses. */
    setOcclusion: (enabled: boolean) => {
      occluded = enabled && isWebGPU;
    },
    update: (environment: ReplayEnvironment, focus: Vector3) => {
      const state = replayVolumetricState3D(environment);
      active = state.active;
      // Race cameras balance to the floodlights and lift the shadows at night.
      const night = 1 - replayDaylight3D(environment.localHour);
      contrast.value = 0.42 - night * 0.14;
      glare.value = night * environment.rainfall * 4.5;
      balance.value.setRGB(1 - night * 0.06, 1, 1 + night * 0.16);
      // Masts differ in height and power between circuits; keep the visible glow equal.
      const power = Math.max(...spotLights.map((light) => light.intensity), 1e-9);
      density.value = (state.density * 0.0012) / Math.max(power, 0.0012);
      const reach = camera.position.distanceTo(focus);
      // From far above at night the contact shading is too faint to see, so save its cost.
      shading.value = 0.8 * (1 - night * MathUtils.smoothstep(reach, span * 0.45, span * 0.8));
      occlusion.radius.value = Math.max(1.1 * metersToWorld, Math.min(reach * 0.035, span * 0.03));
      occlusion.thickness.value = occlusion.radius.value;

      const contributing = spotLights.filter((light) => light.intensity > 0);
      let minX = focus.x,
        maxX = focus.x,
        minY = focus.y,
        maxY = focus.y,
        minZ = focus.z,
        maxZ = focus.z;
      for (const light of contributing) {
        minX = Math.min(minX, light.position.x, light.target.position.x);
        maxX = Math.max(maxX, light.position.x, light.target.position.x);
        minY = Math.min(minY, light.position.y, light.target.position.y);
        maxY = Math.max(maxY, light.position.y, light.target.position.y);
        minZ = Math.min(minZ, light.position.z, light.target.position.z);
        maxZ = Math.max(maxZ, light.position.z, light.target.position.z);
      }
      const horizontalPadding = Math.max(0.06, Math.min(0.09, span * 0.08));
      minX -= horizontalPadding;
      maxX += horizontalPadding;
      minZ -= horizontalPadding;
      maxZ += horizontalPadding;
      minY -= 0.012;
      maxY += 0.035;
      volume.position.set((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2);
      volume.scale.set(maxX - minX, Math.max(0.09, maxY - minY), maxZ - minZ);
      volume.visible = active;
      pipeline = compose(active, occluded && shading.value > 0);
    },
    render: () => pipeline.render(),
    /** Calls `draw` for every combination of effects that a session can reach. */
    warm: (draw: () => void) => {
      const current = pipeline;
      for (const lit of [false, true])
        for (const shaded of isWebGPU ? [false, true] : [false]) {
          pipeline = compose(lit, shaded);
          if (pipeline !== current) draw();
        }
      pipeline = current;
    },
    dispose: () => {
      for (const made of pipelines.values()) made.dispose();
      glow.dispose();
      frosted.dispose();
      occlusion.dispose();
      plainDepth.renderTarget?.dispose();
      blurredVolume.dispose();
      volumePass.dispose();
      scenePass.dispose();
      geometry.dispose();
      material.dispose();
    },
  };
};
