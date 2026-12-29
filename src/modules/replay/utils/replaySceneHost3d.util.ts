import type { ReplaySceneReply3D, ReplaySceneRequest3D } from "../workers/replayScene3d.worker";
import type {
  ReplayScene3D,
  ReplaySceneCallbacks3D,
  ReplaySceneFrame3D,
  ReplaySceneInit3D,
  ReplaySceneSize3D,
} from "./replayScene3d.util";
import { createReplayFramePacker } from "./replaySceneWire3d.util";

type SceneCalls = Omit<ReplayScene3D, "update" | "dispose" | "input" | "resize">;

export type ReplaySceneHost3D = SceneCalls & {
  update: (changes: Partial<ReplaySceneFrame3D>) => void;
  dispose: () => void;
};

/** Entries of a long list per message, and how long to go on sending before the page has a turn. */
const PART_SIZE = 300;
const SEND_MS = 6;

// Unlike `scheduler.yield`, a timer lets the page draw a frame in between.
const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const createWorker = () =>
  new Worker(new URL("../workers/replayScene3d.worker.ts", import.meta.url), {
    name: "replay-3d",
  });
let workerBroken = false;
const canUseWorker = () =>
  !workerBroken &&
  typeof Worker !== "undefined" &&
  typeof OffscreenCanvas !== "undefined" &&
  "transferControlToOffscreen" in HTMLCanvasElement.prototype;

/** Loading ends with an error after this long without any progress while the page is visible. */
const STALL_MS = 30_000;
const SPARE_MS = 60_000;

let spare: Worker | null = null;
let spareTimer: ReturnType<typeof setTimeout> | undefined;
/** Fetches and starts the 3D code ahead of its use. Takes no graphics memory. */
export const warmReplayScene3D = () => {
  if (spare || !canUseWorker()) return;
  spare = createWorker();
  // Nobody hears this once the view opens, so remember it: the page then draws by itself.
  spare.onerror = () => {
    workerBroken = true;
    spare = null;
  };
  // Its files stay in the browser's cache, so a worker started later is still quick.
  spareTimer = setTimeout(() => {
    spare?.terminate();
    spare = null;
  }, SPARE_MS);
  spare.postMessage({ type: "warm" } satisfies ReplaySceneRequest3D);
};

/**
 * Runs the 3D circuit in a worker, which keeps the page free of long tasks, or on the page where
 * a worker cannot draw. Adds its canvas to `container` and keeps its size and input connected.
 */
export const openReplayScene3D = (
  container: HTMLElement,
  init: Omit<ReplaySceneInit3D, "size" | "onPage">,
  callbacks: ReplaySceneCallbacks3D,
): ReplaySceneHost3D => {
  const opened = performance.now();
  let canvas: HTMLCanvasElement;
  let worker: Worker | null = null;
  let scene: ReplayScene3D | null = null;
  let answered = false;
  let ready = false;
  let disposed = false;
  // Changes while loading are kept back; the newest ones follow when the scene is ready.
  let waiting: Partial<ReplaySceneFrame3D> = {};
  let startFrame = init.frame;
  const pack = createReplayFramePacker();

  const post = (message: ReplaySceneRequest3D, transfer: Transferable[] = []) =>
    worker?.postMessage(message, transfer);
  const call = <K extends Exclude<keyof ReplayScene3D, "update" | "dispose">>(
    method: K,
    ...args: Parameters<ReplayScene3D[K]>
  ) => {
    if (scene) (scene[method] as (...values: typeof args) => void)(...args);
    else if (answered) post({ type: "call", method, args });
  };
  const sizeOf = (): ReplaySceneSize3D => ({
    width: Math.max(container.clientWidth, 1),
    height: Math.max(container.clientHeight, 1),
    pixelRatio: window.devicePixelRatio,
  });
  let sentSize = "";
  const sendSize = () => {
    const size = sizeOf();
    const key = Object.values(size).join();
    if (!ready || key === sentSize) return;
    sentSize = key;
    call("resize", size);
  };
  const send = (changes: Partial<ReplaySceneFrame3D>) => {
    if (scene) return scene.update(changes);
    const { packed, transfer } = pack(changes);
    post({ type: "update", frame: packed }, transfer);
  };

  const addCanvas = () => {
    canvas?.remove();
    canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    canvas.style.cssText = "display:block;width:100%;height:100%;touch-action:none";
    const held = new Set<number>();
    const forward = (event: MouseEvent) => {
      const { left, top } = canvas.getBoundingClientRect();
      const { pointerId, pointerType } = event as Partial<PointerEvent>;
      const { deltaY, deltaMode } = event as Partial<WheelEvent>;
      call("input", {
        type: event.type,
        clientX: event.clientX - left,
        clientY: event.clientY - top,
        button: event.button,
        pointerId,
        pointerType,
        deltaY,
        deltaMode,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
      });
    };
    canvas.addEventListener("pointerdown", (event) => {
      held.add(event.pointerId);
      canvas.setPointerCapture(event.pointerId);
      forward(event);
    });
    canvas.addEventListener("pointermove", (event) => {
      if (held.has(event.pointerId)) forward(event);
    });
    for (const type of ["pointerup", "pointercancel"] as const)
      canvas.addEventListener(type, (event) => {
        if (held.delete(event.pointerId)) forward(event);
      });
    canvas.addEventListener("click", forward);
    canvas.addEventListener("contextmenu", (event) => event.preventDefault());
    canvas.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        forward(event);
      },
      { passive: false },
    );
    container.prepend(canvas);
  };

  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  const watchLoading = () => {
    clearTimeout(stallTimer);
    if (ready || disposed || document.hidden) return;
    stallTimer = setTimeout(
      () => callbacks.onError("The 3D view stopped loading. Please try again."),
      STALL_MS,
    );
  };
  const handlers: ReplaySceneCallbacks3D = {
    ...callbacks,
    onProgress: (progress) => {
      watchLoading();
      callbacks.onProgress(progress);
    },
    onReady: () => {
      ready = true;
      watchLoading();
      canvas.dataset.readyMs = (performance.now() - opened).toFixed(1);
      sendSize();
      send(waiting);
      waiting = {};
      callbacks.onReady();
    },
    onStats: (stats, view) => {
      Object.assign(canvas.dataset, stats);
      callbacks.onStats(stats, view);
    },
  };

  const startOnPage = async () => {
    worker?.terminate();
    worker = null;
    addCanvas();
    const { createReplayScene3D } = await import("./replayScene3d.util");
    if (disposed) return;
    scene = createReplayScene3D(
      canvas,
      { ...init, frame: { ...startFrame, ...waiting }, size: sizeOf(), onPage: true },
      handlers,
    );
    canvas.dataset.thread = "page";
  };
  const failToStart = (error: unknown) => {
    if (disposed) return;
    console.error("Could not start the 3D circuit view", error);
    callbacks.onError("This browser could not start the 3D circuit view.");
  };

  const startInWorker = async () => {
    clearTimeout(spareTimer);
    worker = spare ?? createWorker();
    spare = null;
    const own = worker;
    worker.onmessage = ({ data: message }: MessageEvent<ReplaySceneReply3D>) => {
      if (message.type === "disposed") return own.terminate();
      if (disposed) return;
      if (message.type === "unsupported") return void startOnPage().catch(failToStart);
      answered = true;
      (handlers[message.type] as (...args: unknown[]) => void)(...message.args);
    };
    worker.onerror = (event) => {
      if (disposed) return;
      console.error("The 3D circuit worker stopped", event.message);
      // A worker that never got going is replaced by the page; a later crash is reported.
      if (!answered) void startOnPage().catch(failToStart);
      else callbacks.onError("The 3D circuit stopped working.");
    };
    addCanvas();
    canvas.dataset.thread = "worker";
    const { frame: _frame, surroundings, ...rest } = init;
    let summary = surroundings;
    if (surroundings) {
      const { buildings, roads, areas } = surroundings;
      summary = { ...surroundings, buildings: [], roads: [], areas: [] };
      let until = 0;
      for (const [key, items] of Object.entries({ buildings, roads, areas }))
        for (let index = 0; index < items.length; index += PART_SIZE) {
          if (performance.now() > until) {
            await nextTask();
            until = performance.now() + SEND_MS;
          }
          if (disposed || worker !== own) return;
          watchLoading();
          post({ type: "part", key, items: items.slice(index, index + PART_SIZE) });
        }
    }
    await nextTask();
    if (disposed || worker !== own) return;
    startFrame = { ...startFrame, ...waiting };
    const { packed, transfer } = pack(startFrame);
    waiting = {};
    canvas.dataset.sentMs = (performance.now() - opened).toFixed(1);
    const offscreen = canvas.transferControlToOffscreen();
    post(
      {
        type: "init",
        canvas: offscreen,
        init: { ...rest, surroundings: summary, size: sizeOf(), onPage: false },
        frame: packed,
      },
      [offscreen, ...transfer],
    );
  };

  document.addEventListener("visibilitychange", watchLoading);
  watchLoading();
  void (canUseWorker() ? startInWorker() : startOnPage()).catch(failToStart);
  const observer = new ResizeObserver(sendSize);
  observer.observe(container);

  return {
    update: (changes) => {
      if (ready) send(changes);
      else Object.assign(waiting, changes);
    },
    setActive: (active) => call("setActive", active),
    approach: (progress, map) => call("approach", progress, map),
    glass: (panels) => call("glass", panels),
    drive: (options) => call("drive", options),
    gameInput: (input) => call("gameInput", input),
    orbit: (angle) => call("orbit", angle),
    zoom: (factor) => call("zoom", factor),
    reset: () => call("reset"),
    dispose: () => {
      disposed = true;
      clearTimeout(stallTimer);
      document.removeEventListener("visibilitychange", watchLoading);
      observer.disconnect();
      canvas?.remove();
      scene?.dispose();
      if (!worker) return;
      // A finished scene frees its graphics memory first; one still loading is just stopped.
      const own = worker;
      if (!ready) return own.terminate();
      post({ type: "dispose" });
      setTimeout(() => own.terminate(), 3000);
    },
  };
};
