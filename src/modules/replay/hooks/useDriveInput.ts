import { type RefObject, useEffect, useRef } from "react";
import { type GameInput, NO_INPUT } from "../game/game.types";
import type { ReplaySceneHost3D } from "../utils/replaySceneHost3d.util";

import { ownsKeyboard } from "./useKeyboardShortcuts";

const KEYS = new Set([
  "KeyW",
  "KeyS",
  "KeyA",
  "KeyD",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "KeyR",
  "KeyQ",
  "KeyE",
]);

function readPad() {
  try {
    return navigator
      .getGamepads?.()
      .find((pad) => pad?.mapping === "standard" && pad.connected !== false);
  } catch {
    // The embedding page can disallow gamepad access.
    return null;
  }
}

export function useDriveInput(
  scene: RefObject<ReplaySceneHost3D | null>,
  driver: number | null,
  assists: boolean,
  onDrive: (drive: boolean) => void,
) {
  const current = useRef({ assists, onDrive });
  current.current = { assists, onDrive };
  const reset = useRef(false);

  useEffect(() => {
    if (driver === null) return;
    const host = scene.current;
    if (!host) return;
    host.drive({ driver, assists: current.current.assists });
    const held = new Set<string>();
    let previous = NO_INPUT;
    let active = true;
    let leaving = false;
    const send = () => {
      const pad = active ? readPad() : null;
      const pressed = (i: number) => !!pad?.buttons[i]?.pressed;
      if (pressed(9) && !leaving) current.current.onDrive(false);
      leaving = pressed(9);
      const axis = pad?.axes[0] ?? 0;
      const stick = Math.sign(axis) * Math.max(0, (Math.abs(axis) - 0.12) / 0.88);
      const left = held.has("KeyA") || held.has("ArrowLeft");
      const right = held.has("KeyD") || held.has("ArrowRight");
      const up = held.has("KeyE") || pressed(5);
      const down = held.has("KeyQ") || pressed(4);
      const input: GameInput = {
        assists: current.current.assists,
        steer: left || right ? Number(right) - Number(left) : stick,
        throttle: held.has("KeyW") || held.has("ArrowUp") ? 1 : (pad?.buttons[7]?.value ?? 0),
        brake: held.has("KeyS") || held.has("ArrowDown") ? 1 : (pad?.buttons[6]?.value ?? 0),
        shift: current.current.assists || up === down ? 0 : up ? 1 : -1,
        reset: held.has("KeyR") || pressed(0),
      };
      if (input.reset && !previous.reset) reset.current = true;
      if (
        input.steer === previous.steer &&
        input.throttle === previous.throttle &&
        input.brake === previous.brake &&
        input.shift === previous.shift &&
        input.reset === previous.reset &&
        input.assists === previous.assists
      )
        return;
      host.gameInput(input);
      previous = input;
    };
    const key = (event: KeyboardEvent) => {
      // macOS can omit keyup for keys released while Command is held.
      if (event.key === "Meta" || event.code === "MetaLeft" || event.code === "MetaRight") {
        held.clear();
      } else if (event.type === "keydown") {
        if (event.repeat || ownsKeyboard(event.target)) return;
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (!KEYS.has(event.code)) return;
        event.preventDefault();
        held.add(event.code);
      } else if (!held.delete(event.code)) return;
      send();
    };
    const blur = () => {
      held.clear();
      active = false;
      send();
    };
    const focus = () => {
      active = true;
    };
    let frame: number;
    const poll = () => {
      send();
      frame = requestAnimationFrame(poll);
    };
    poll();
    window.addEventListener("keydown", key, true);
    window.addEventListener("keyup", key, true);
    window.addEventListener("blur", blur);
    window.addEventListener("focus", focus);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("keyup", key, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
      host.drive(null);
      reset.current = false;
    };
  }, [driver, scene]);
  return reset;
}
