import { useSyncExternalStore } from "react";

const key = "f1:hide-results";
let hidden = false;
try {
  hidden = localStorage.getItem(key) === "true";
} catch {}
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const setHidden = (hide: boolean) => {
  hidden = hide;
  try {
    localStorage.setItem(key, String(hide));
  } catch {}
  for (const listener of listeners) listener();
};
export function useHideResults(): [boolean, (hide: boolean) => void] {
  return [useSyncExternalStore(subscribe, () => hidden), setHidden];
}
