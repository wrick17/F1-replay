import { expect, it, mock } from "bun:test";
import { handleReplayShortcut } from "modules/replay/hooks/useKeyboardShortcuts";

function shortcuts(driving = false) {
  const actions = {
    activate: mock((_key: string) => {}),
    nextRound: mock(() => {}),
    prevRound: mock(() => {}),
    nextYear: mock(() => {}),
    prevYear: mock(() => {}),
    nextSession: mock(() => {}),
    prevSession: mock(() => {}),
  };
  const press = (key: string, extra = {}) => {
    const e = { key, preventDefault: mock(() => {}), stopPropagation: mock(() => {}), ...extra };
    handleReplayShortcut(e as unknown as KeyboardEvent, actions, driving);
    return e;
  };
  return { actions, press };
}

it("keeps navigation, typing and browser combinations free", () => {
  const { actions, press } = shortcuts();
  for (const key of ["Tab", "Enter", "Home", "End"]) {
    const e = press(key);
    expect(e.preventDefault).not.toHaveBeenCalled();
    expect(e.stopPropagation).not.toHaveBeenCalled();
  }
  for (const modifier of ["ctrlKey", "metaKey", "altKey"]) {
    expect(press("s", { [modifier]: true }).preventDefault).not.toHaveBeenCalled();
  }
  const typing = { closest: (query: string) => query.includes("textarea") };
  expect(press("d", { target: typing }).preventDefault).not.toHaveBeenCalled();
  expect(actions.activate).not.toHaveBeenCalled();
  expect(actions.prevRound).not.toHaveBeenCalled();
  press("ArrowUp", { shiftKey: true, metaKey: true });
  expect(actions.nextSession).toHaveBeenCalledTimes(1);
  press("ArrowDown", { shiftKey: true, ctrlKey: true });
  expect(actions.prevSession).toHaveBeenCalledTimes(1);
  press("ArrowUp", { shiftKey: true });
  expect(actions.nextYear).toHaveBeenCalledTimes(1);
  press("ArrowDown");
  expect(actions.nextRound).toHaveBeenCalledTimes(1);
});

it("routes replay and camera keys to their buttons, repeating only movement", () => {
  const { actions, press } = shortcuts();
  expect(press(" ").preventDefault).toHaveBeenCalled();
  for (const key of [" ", "d", "v", "o", "p", "f", "n", "s", "m", "i", "e", "t", "r"])
    press(key, { repeat: true });
  expect(actions.activate).toHaveBeenCalledTimes(1);
  expect(actions.activate).toHaveBeenCalledWith("Space");
  for (const key of ["d", "v", "o", "p", "f", "n", "s", "m", "i", "e", "t", "r"]) {
    press(key);
    expect(actions.activate).toHaveBeenLastCalledWith(key.toUpperCase());
  }
  for (const key of ["ArrowLeft", "ArrowRight", "[", "]", "=", "+", "-"]) {
    press(key, { repeat: true });
    expect(actions.activate).toHaveBeenLastCalledWith(key === "+" ? "=" : key);
  }
});

it("never presses the button that was clicked last with the space bar", () => {
  const replay = shortcuts();
  expect(replay.press(" ").preventDefault).toHaveBeenCalled();
  expect(replay.actions.activate).toHaveBeenCalledWith("Space");
  const drive = shortcuts(true);
  expect(drive.press(" ").preventDefault).toHaveBeenCalled();
  expect(drive.actions.activate).not.toHaveBeenCalled();
});

it("driving leaves steering, gears, reset and brake to the car", () => {
  const { actions, press } = shortcuts(true);
  for (const key of ["w", "a", "s", "d", "ArrowLeft", "ArrowUp", "q", "e", "r", "v", "p"]) {
    expect(press(key).preventDefault).not.toHaveBeenCalled();
  }
  for (const key of ["l", "Escape", "g", "c", "h", "n", "f"]) {
    press(key);
    press(key, { repeat: true });
  }
  expect(actions.activate.mock.calls.flat()).toEqual(["L", "Escape", "G", "C", "H", "N", "F"]);
});
