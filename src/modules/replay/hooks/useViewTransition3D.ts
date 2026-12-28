import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ReplayMapView3D } from "../utils/replayScene3d.util";

/** Seconds for the cross-fade and for the camera flight; the two overlap. */
const ENTER = { fade: 0.35, flight: 1 };
const LEAVE = { fade: 0.35, flight: 0.6 };
const REDUCED_FADE = 0.2;

const step = (value: number, by: number) => Math.max(0, Math.min(1, value + by));

/** Where the 2D map draws the world, relative to the 3D layer that covers it. */
const measureMap = (flat: HTMLElement, spatial: HTMLElement): ReplayMapView3D | null => {
  const { left, top } = spatial.getBoundingClientRect();
  const matrix = flat.querySelector("svg")?.getScreenCTM();
  if (!matrix?.a) return null;
  // The map draws a thousand units per world unit.
  return { scale: matrix.a * 1000, x: matrix.e - left, y: matrix.f - top };
};

/**
 * Moves between the 2D map and the 3D scene. The scene starts straight above, exactly over the
 * drawn map, fades in and flies to its own view; the way back is the reverse. Turning round half
 * way continues from the current picture.
 */
export const useViewTransition3D = (show3D: boolean) => {
  const shellRef = useRef<HTMLDivElement>(null);
  const flatRef = useRef<HTMLDivElement>(null);
  const spatialRef = useRef<HTMLDivElement>(null);
  const approachRef = useRef<((progress: number, map: ReplayMapView3D | null) => void) | null>(
    null,
  );
  const picture = useRef({ fade: 0, approach: 0 });
  const scroll = useRef({ shell: 0, page: 0 });
  const [target, setTarget] = useState(false);
  const [moving, setMoving] = useState(false);
  if (target !== show3D) {
    setTarget(show3D);
    setMoving(true);
  }

  /** Call right before the 3D layout applies: the map must stay where it is on a phone. */
  const holdMap = useCallback(() => {
    const flat = flatRef.current;
    if (!flat || picture.current.fade > 0) return;
    const { left, top, right, bottom } = flat.getBoundingClientRect();
    // Without effect until the 3D layout positions the map. Not CSS variables: those are inherited,
    // and would restyle every shape of the map.
    Object.assign(flat.style, {
      left: `${left}px`,
      top: `${top}px`,
      right: `${window.innerWidth - right}px`,
      bottom: `${window.innerHeight - bottom}px`,
    });
    scroll.current = { shell: shellRef.current?.scrollTop ?? 0, page: window.scrollY };
  }, []);

  const takeOver = useCallback(() => {
    picture.current.approach = 1;
  }, []);

  useLayoutEffect(() => {
    const flat = flatRef.current,
      spatial = spatialRef.current;
    if (!moving || !flat) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const now = picture.current;
    let map: ReplayMapView3D | null = null;
    let last = 0;
    let request = 0;
    // The browser restyles all that a panel holds when it turns inert, so one panel per frame.
    const panels = [
      ...(shellRef.current?.querySelectorAll<HTMLElement>(":scope > aside, :scope > footer") ?? []),
    ];
    const apply = () => {
      if (spatial) {
        spatial.style.visibility = now.fade > 0 || show3D ? "visible" : "hidden";
        spatial.style.opacity = String(now.fade * now.fade * (3 - 2 * now.fade));
      }
      approachRef.current?.(now.approach, map);
    };
    const tick = (time: number) => {
      if (!last) {
        // Measured here rather than in the commit, which is long enough already.
        map = spatial && !reduced ? measureMap(flat, spatial) : null;
        if (!map) now.approach = 1;
        else if (show3D && now.fade === 0) now.approach = 0;
        last = time;
      } else {
        const panel = panels.shift();
        if (panel) panel.inert = show3D;
      }
      // After a hold-up, carry on from the last picture instead of jumping ahead.
      const seconds = Math.max(0, Math.min(time - last, 50)) / 1000;
      last = time;
      if (show3D) {
        now.fade = step(now.fade, seconds / (map ? ENTER.fade : REDUCED_FADE));
        if (map && now.fade > 0.5) now.approach = step(now.approach, seconds / ENTER.flight);
      } else {
        if (map && approachRef.current) now.approach = step(now.approach, -seconds / LEAVE.flight);
        if (!map || !approachRef.current || now.approach < 0.25)
          now.fade = step(now.fade, -seconds / (map ? LEAVE.fade : REDUCED_FADE));
      }
      apply();
      const done = show3D ? now.fade === 1 && now.approach === 1 : now.fade === 0;
      if (!done) {
        request = requestAnimationFrame(tick);
        return;
      }
      // A quick return can end before every panel had its frame.
      for (const panel of panels) panel.inert = show3D;
      setMoving(false);
    };
    request = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(request);
  }, [show3D, moving]);

  // The page has its own height back once the 3D layout is gone.
  const wasSpatial = useRef(false);
  const spatialLayout = show3D || moving;
  useLayoutEffect(() => {
    if (wasSpatial.current && !spatialLayout) {
      if (shellRef.current) shellRef.current.scrollTop = scroll.current.shell;
      window.scrollTo(0, scroll.current.page);
    }
    wasSpatial.current = spatialLayout;
  }, [spatialLayout]);

  return { moving, shellRef, flatRef, spatialRef, approachRef, holdMap, takeOver };
};
