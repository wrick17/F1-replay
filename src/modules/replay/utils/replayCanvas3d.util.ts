/** A square or wide drawing sheet that also works in a web worker. */
export const createReplayCanvas3D = (
  width: number,
  height = width,
  settings?: CanvasRenderingContext2DSettings,
) => {
  // Both kinds offer the same drawing calls; the shared type keeps callers simple.
  const canvas = (
    typeof OffscreenCanvas === "undefined"
      ? Object.assign(document.createElement("canvas"), { width, height })
      : new OffscreenCanvas(width, height)
  ) as HTMLCanvasElement;
  const context = canvas.getContext("2d", settings);
  if (!context) throw new Error("Canvas textures are unavailable.");
  return context;
};
