import { useEffect, useRef } from "react";

type KeyboardShortcutActions = {
  activate: (key: string) => void;
  nextRound: () => void;
  prevRound: () => void;
  nextYear: () => void;
  prevYear: () => void;
  nextSession: () => void;
  prevSession: () => void;
};

/** Only a place to type in keeps its keys. Buttons, menus and sliders never take a shortcut. */
export const ownsKeyboard = (target: EventTarget | null) =>
  !!(target as Element | null)?.closest?.(
    "input:not([type=range], [type=checkbox]), textarea, [contenteditable]",
  );

// Invoke the actual control, including during the cross-fade between two sets of panels.
export function activateShortcut(key: string) {
  const controls = document.querySelectorAll<HTMLElement>(
    `.replay-shell [aria-keyshortcuts~="${key}"]`,
  );
  for (const control of controls) {
    if (
      control.closest("[inert]") ||
      !control.getClientRects().length ||
      getComputedStyle(control).visibility !== "visible"
    )
      continue;
    if (control.getAttribute("aria-disabled") === "true") control.focus();
    else control.click();
    return;
  }
}

const replayKeys = new Set([
  "Space",
  "ArrowLeft",
  "ArrowRight",
  "S",
  "M",
  "I",
  "E",
  "T",
  "V",
  "P",
  "F",
  "D",
  "O",
  "C",
  "R",
  "[",
  "]",
  "=",
  "-",
  "N",
]);
const driveKeys = new Set(["Escape", "L", "G", "C", "N", "F", "H"]);
const repeatable = new Set(["ArrowLeft", "ArrowRight", "[", "]", "=", "-"]);

export const handleReplayShortcut = (
  e: KeyboardEvent,
  a: KeyboardShortcutActions,
  driving = false,
) => {
  if (e.target && ownsKeyboard(e.target)) return;
  const vertical = !driving && (e.key === "ArrowUp" || e.key === "ArrowDown");
  const sessionCombo = vertical && e.shiftKey && (e.ctrlKey || e.metaKey) && !e.altKey;
  if ((e.ctrlKey || e.metaKey || e.altKey) && !sessionCombo) return;
  const key =
    e.key === " "
      ? "Space"
      : e.key === "+"
        ? "="
        : e.key.length === 1
          ? e.key.toUpperCase()
          : e.key;
  if (!vertical && !(driving ? driveKeys : replayKeys).has(key)) {
    // Else it would press the button that was clicked last.
    if (key === "Space") e.preventDefault();
    return;
  }
  e.preventDefault();
  e.stopPropagation();
  if (vertical) {
    const up = key === "ArrowUp";
    if (sessionCombo) return up ? a.nextSession() : a.prevSession();
    if (e.shiftKey) return up ? a.nextYear() : a.prevYear();
    return up ? a.prevRound() : a.nextRound();
  }
  if (!e.repeat || repeatable.has(key)) a.activate(key);
};

export const useKeyboardShortcuts = (actions: KeyboardShortcutActions, driving: boolean) => {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  useEffect(() => {
    // A held driving key can keep repeating after the replay takes over.
    const pressedHere = new Set<string>();
    const handler = (e: KeyboardEvent) => {
      if (e.repeat && !pressedHere.has(e.code)) return;
      if (!e.repeat && !ownsKeyboard(e.target)) pressedHere.add(e.code);
      handleReplayShortcut(e, actionsRef.current, driving);
    };
    const release = (e: KeyboardEvent) => {
      pressedHere.delete(e.code);
      // Some browsers press a focused button as the space bar comes up.
      if (e.key === " " && !ownsKeyboard(e.target)) e.preventDefault();
    };
    // A control that was used with the mouse gives the keyboard back.
    const letGo = (e: Event) => {
      const control = document.activeElement;
      if (e.type === "click" && (!(e as MouseEvent).detail || control?.matches("select"))) return;
      if (control?.matches("button, a, summary, select, input") && !ownsKeyboard(control))
        (control as HTMLElement).blur();
    };
    document.addEventListener("keydown", handler, true);
    document.addEventListener("keyup", release, true);
    document.addEventListener("click", letGo);
    document.addEventListener("change", letGo);
    return () => {
      document.removeEventListener("keydown", handler, true);
      document.removeEventListener("keyup", release, true);
      document.removeEventListener("click", letGo);
      document.removeEventListener("change", letGo);
    };
  }, [driving]);
};
