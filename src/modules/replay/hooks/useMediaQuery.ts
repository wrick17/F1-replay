import { useCallback, useSyncExternalStore } from "react";

/** Phones and tablets, and windows too small for the 3D panels: these get the 2D map only. */
export const FLAT_ONLY =
  "(max-width: 767px), (max-height: 480px), (max-width: 1023px) and (orientation: portrait), (pointer: coarse)";

export const useMediaQuery = (query: string) =>
  useSyncExternalStore(
    useCallback(
      (onChange) => {
        const media = window.matchMedia(query);
        media.addEventListener("change", onChange);
        return () => media.removeEventListener("change", onChange);
      },
      [query],
    ),
    () => window.matchMedia(query).matches,
    () => false,
  );
