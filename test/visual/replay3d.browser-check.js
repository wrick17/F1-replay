// Run in the DevTools console on a freshly loaded replay, or invoke through
// chrome-devtools-mcp evaluate_script. Uses the page's current archived session.
async function checkReplay3D() {
  const check = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const waitFor = async (condition, message, timeout = 30000) => {
    const deadline = Date.now() + timeout;
    while (!condition()) {
      check(Date.now() < deadline, message);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const button = (name) => document.querySelector(`button[aria-label="${name}"]`);
  const mode = () => document.querySelector(".replay-shell")?.dataset.view;
  const settled = () => !document.querySelector(".replay-shell.replay-view-moving");
  const timeline = () => document.querySelector('input[aria-label="Replay timeline"]');
  const click = (name) => {
    const element = button(name);
    check(element && !element.disabled, `Missing enabled control: ${name}`);
    element.click();
  };
  const sceneFrames = () => Number(document.querySelector(".replay-spatial canvas")?.dataset.renderFrames ?? 0);

  check(mode() === "2d", "Fresh replays must default to 2D");
  check(!document.querySelector(".replay-spatial canvas"), "2D must not create a WebGL canvas");
  await waitFor(() => button("Play replay"), "Replay data did not load");
  const time = timeline().value;
  const speed = button("Cycle playback speed").textContent;
  click("Switch to 3D view");
  await waitFor(() => mode() === "3d", "3D did not become ready");
  await waitFor(settled, "3D transition did not finish");
  check(document.querySelectorAll(".replay-spatial canvas").length === 1, "Expected one 3D canvas");
  await waitFor(() => sceneFrames() > 0, "3D did not render its first frame");
  const firstCanvas = document.querySelector(".replay-spatial canvas");
  check(Number(firstCanvas.dataset.drawCalls) > 0, "First 3D frame contained no draw calls");
  check(Number(firstCanvas.dataset.triangles) > 0, "First 3D frame contained no geometry");
  check(firstCanvas.width % 32 === 0, "3D drawing buffer width was not cluster aligned");
  check(firstCanvas.height % 32 === 0, "3D drawing buffer height was not cluster aligned");
  // WebGPU validation errors arrive asynchronously after a submitted frame.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  check(mode() === "3d" && document.querySelector(".replay-spatial canvas"), "3D failed after GPU validation");
  check(button("Switch to 2D view").textContent.trim() === "2D view", "Mode button must name the view it opens");
  check(document.querySelector(".replay-inspector"), "3D entry must show the data inspector");
  check(timeline().value === time, "Switching to 3D changed the paused replay time");
  check(document.querySelector(".replay-flat[inert]"), "Hidden 2D markers must not receive focus");
  click("Hide replay panels");
  await waitFor(() => document.querySelector(".replay-hud").inert, "Panels did not hide");
  click("Show replay panels");
  click("Switch to 2D view");
  await waitFor(() => mode() === "2d", "Could not return to 2D");
  await waitFor(settled, "2D transition did not finish");
  check(timeline().value === time, "Returning to 2D changed the paused replay time");
  check(document.querySelector(".replay-spatial").inert, "Hidden 3D controls must not receive focus");

  click("Play replay");
  await waitFor(() => Number(timeline().value) > Number(time), "Replay clock did not advance");
  click("Switch to 3D view");
  await waitFor(() => mode() === "3d", "Second 3D activation failed");
  await waitFor(() => sceneFrames() > 0, "3D rendering did not resume after switching back");
  check(button("Pause replay"), "Switching to 3D stopped playback");
  const playingFrames = sceneFrames();
  await new Promise((resolve) => setTimeout(resolve, 2000));
  check(mode() === "3d" && sceneFrames() > playingFrames, "3D failed during sustained playback");
  click("Switch to 2D view");
  await waitFor(() => mode() === "2d", "Second return to 2D failed");
  check(button("Pause replay"), "Returning to 2D stopped playback");
  click("Pause replay");
  check(button("Cycle playback speed").textContent === speed, "View changes reset speed");
  // The page keeps the scene for 30 s after leaving 3D; background tabs run timers late.
  await waitFor(() => document.querySelectorAll(".replay-spatial canvas").length === 0, "View changes leaked canvases", 45000);
  check(document.documentElement.scrollWidth <= window.innerWidth + 1, "Page overflows horizontally");
  return { passed: true, viewport: [window.innerWidth, window.innerHeight], checks: "default 2D, mode button label, deferred canvas, real render frames, paused time, continuous playback, speed, panel visibility, hidden focus, repeated toggle, overflow" };
}
