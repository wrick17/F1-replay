import { ClusteredLighting } from "three/addons/lighting/ClusteredLighting.js";
import ClusteredLightsNode from "three/addons/tsl/lighting/ClusteredLightsNode.js";
import { clamp, Fn, int, ivec2, log, positionView, screenUV, textureLoad, vec4 } from "three/tsl";
import {
  DataTexture,
  FloatType,
  type Light,
  type Node,
  type NodeFrame,
  type PerspectiveCamera,
  type PointLight,
  RGBAFormat,
  type UniformNode,
  Vector3,
} from "three/webgpu";

const COLUMNS = 24;
const ROWS = 14;
const SLICES = 24;
const LIGHTS_PER_CLUSTER = 64;
const TILE = 32;
const GPU_COLUMNS = 94;
const GPU_ROWS = 56;
const TEXELS_PER_CLUSTER = LIGHTS_PER_CLUSTER / 4;
const WIDTH = COLUMNS * TEXELS_PER_CLUSTER;
const HEIGHT = ROWS * SLICES;

type ClusterFields = {
  _cameraNear: UniformNode<"float", number>;
  _cameraFar: UniformNode<"float", number>;
};

/** The grid cell of a pixel, for a grid that stretches with the picture. */
const clusterIndex = (node: ClusterFields, columns: number, rows: number) =>
  Fn(() => {
    const depth = log(positionView.z.negate().div(node._cameraNear))
      .div(log(node._cameraFar.div(node._cameraNear)))
      .mul(SLICES);
    return int(clamp(screenUV.x.mul(columns), 0, columns - 1))
      .add(int(clamp(screenUV.y.mul(rows), 0, rows - 1)).mul(columns))
      .add(int(clamp(depth, 0, SLICES - 1)).mul(columns * rows));
  })().toVar() as unknown as Node<"int">;

/**
 * Three sizes the grid by pixels and writes that size into every material, so any change of
 * resolution compiles them all again and freezes the picture for seconds. This grid keeps its size.
 */
class FixedClusteredLightsNode extends ClusteredLightsNode {
  declare _bufferSize: object | null;
  declare _screenClusterIndex: Node<"int">;
  declare _cameraNear: UniformNode<"float", number>;
  declare _cameraFar: UniformNode<"float", number>;
  declare create: (width: number, height: number) => void;
  declare _lightIndexes: { bufferCount: number };

  updateProgram() {
    if (this._bufferSize) return;
    this.create(GPU_COLUMNS * TILE, GPU_ROWS * TILE);
    // Three keeps the whole grid here as its "count" and turns it into text for every program it
    // writes, which took half of the loading time. A storage buffer does not use the count.
    this._lightIndexes.bufferCount = 0;
    this._screenClusterIndex = clusterIndex(this, GPU_COLUMNS, GPU_ROWS);
  }
}

/** Lighting for WebGPU. */
export class FixedClusteredLighting extends ClusteredLighting {
  override createNode(lights: Light[] = []) {
    return new FixedClusteredLightsNode(this.maxLights, TILE, SLICES, LIGHTS_PER_CLUSTER).setLights(
      lights,
    );
  }
}

/**
 * Clustered lights sorted into the view grid on the processor. Three's version fills the grid in a
 * compute shader that writes to any slot, which WebGL2 cannot do: there no clustered light shows.
 */
class CpuClusteredLightsNode extends ClusteredLightsNode {
  // Fields of the base class that its type file leaves out.
  declare _bufferSize: object | null;
  declare _lightsTexture: DataTexture;
  declare _screenClusterIndex: Node<"int">;
  declare _lightSortOrder: number[];
  declare _cameraNear: UniformNode<"float", number>;
  declare _cameraFar: UniformNode<"float", number>;
  declare _cameraViewMatrix: { value: unknown };
  declare updateLightsTexture: (camera: PerspectiveCamera) => void;
  private grid?: DataTexture;
  private readonly counts = new Uint8Array(COLUMNS * ROWS * SLICES);
  private readonly point = new Vector3();

  updateProgram() {
    if (this._bufferSize) return;
    this._bufferSize = {};
    this._lightsTexture = new DataTexture(
      new Float32Array(this.maxLights * 8),
      this.maxLights,
      2,
      RGBAFormat,
      FloatType,
    );
    this.grid = new DataTexture(
      new Float32Array(WIDTH * HEIGHT * 4),
      WIDTH,
      HEIGHT,
      RGBAFormat,
      FloatType,
    );
    this._screenClusterIndex = clusterIndex(this, COLUMNS, ROWS);
  }

  getTile(slot: Node<"int">) {
    const cluster = this._screenClusterIndex;
    const texel = vec4(
      textureLoad(
        this.grid as DataTexture,
        ivec2(
          cluster.mod(COLUMNS).mul(TEXELS_PER_CLUSTER).add(int(slot).div(4)),
          cluster.div(COLUMNS),
        ),
      ),
    ).toVar();
    return int(
      (texel as unknown as { element: (i: Node) => Node<"float"> }).element(int(slot).mod(4)),
    );
  }

  updateBefore(frame: NodeFrame) {
    const camera = frame.camera as PerspectiveCamera;
    this.updateProgram();
    this.updateLightsTexture(camera);
    this._cameraNear.value = camera.near;
    this._cameraFar.value = camera.far;
    this._cameraViewMatrix.value = camera.matrixWorldInverse;
    this.fillGrid(camera);
    return undefined;
  }

  private fillGrid(camera: PerspectiveCamera) {
    const counts = this.counts,
      point = this.point,
      grid = this.grid as DataTexture,
      data = grid.image.data as unknown as Float32Array,
      focalX = camera.projectionMatrix.elements[0],
      focalY = camera.projectionMatrix.elements[5],
      ratio = camera.far / camera.near;
    data.fill(0);
    counts.fill(0);
    const slice = (depth: number) =>
      depth <= camera.near
        ? 0
        : Math.min(
            SLICES - 1,
            Math.floor((Math.log(depth / camera.near) / Math.log(ratio)) * SLICES),
          );
    this._lightSortOrder.forEach((index, order) => {
      const light = this.clusteredLights[index] as PointLight,
        radius = light.distance;
      if (light.intensity <= 0) return;
      point.setFromMatrixPosition(light.matrixWorld).applyMatrix4(camera.matrixWorldInverse);
      const depth = -point.z;
      if (depth + radius < camera.near || depth - radius > camera.far) return;
      for (let z = slice(depth - radius), last = slice(depth + radius); z <= last; z++) {
        const near = camera.near * ratio ** (z / SLICES),
          far = camera.near * ratio ** ((z + 1) / SLICES),
          gap = Math.max(near - depth, depth - far, 0),
          reach = Math.sqrt(Math.max(radius * radius - gap * gap, 0));
        // Screen range of the light's cross-section over the depth of this slice, in cells.
        const cells = (value: number, focal: number, size: number) => {
          const low = value - reach,
            high = value + reach;
          const start = (low * focal) / (low < 0 ? near : far),
            end = (high * focal) / (high > 0 ? near : far);
          return [
            Math.max(0, Math.floor((start * 0.5 + 0.5) * size)),
            Math.min(size - 1, Math.floor((end * 0.5 + 0.5) * size)),
          ];
        };
        const [left, right] = cells(point.x, focalX, COLUMNS),
          [top, bottom] = cells(-point.y, focalY, ROWS);
        for (let y = top; y <= bottom; y++)
          for (let x = left; x <= right; x++) {
            const cluster = x + (y + z * ROWS) * COLUMNS,
              slot = counts[cluster];
            if (slot >= LIGHTS_PER_CLUSTER) continue;
            counts[cluster]++;
            data[cluster * LIGHTS_PER_CLUSTER + slot] = order + 1;
          }
      }
    });
    grid.needsUpdate = true;
  }

  dispose() {
    this.grid?.dispose();
    this._lightsTexture?.dispose();
    super.dispose();
  }
}

/** Lighting for the WebGL2 fallback, with the same light limit as the WebGPU version. */
export class CpuClusteredLighting extends ClusteredLighting {
  override createNode(lights: Light[] = []) {
    return new CpuClusteredLightsNode(this.maxLights, 32, SLICES, LIGHTS_PER_CLUSTER).setLights(
      lights,
    );
  }
}
