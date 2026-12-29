import { useCallback, useRef, useState } from "react";
import { SKIP_INTERVAL_OPTIONS, SPEED_OPTIONS } from "../constants/replay.constants";

const STORAGE_KEY = "f1-replay-prefs";

type UserPreferences = {
  soundEnabled: boolean;
  volume: number;
  assists: boolean;
  /** The 3D camera rides on the followed car. */
  onboard: boolean;
  /** The same for the driven car. */
  driveOnboard: boolean;
  speed: number;
  skipIntervalMs: number;
  radioEnabled: boolean;
  timelineExpanded: boolean;
  view: "2d" | "3d";
};

const DEFAULTS: UserPreferences = {
  soundEnabled: true,
  volume: 0.6,
  assists: true,
  onboard: false,
  driveOnboard: true,
  speed: 1,
  skipIntervalMs: 10_000,
  radioEnabled: true,
  timelineExpanded: false,
  view: "2d",
};

const loadPrefs = (): UserPreferences => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULTS;
    const parsed = JSON.parse(raw) as Partial<UserPreferences>;
    const view = parsed.view === "3d" || parsed.view === "2d" ? parsed.view : DEFAULTS.view;
    const volume =
      typeof parsed.volume === "number" && parsed.volume > 0 && parsed.volume <= 1
        ? parsed.volume
        : DEFAULTS.volume;
    return {
      ...DEFAULTS,
      ...parsed,
      soundEnabled: parsed.soundEnabled !== false,
      volume,
      assists: parsed.assists !== false,
      onboard: parsed.onboard === true,
      driveOnboard: parsed.driveOnboard !== false,
      view,
    };
  } catch {
    return DEFAULTS;
  }
};

const persistPrefs = (prefs: UserPreferences) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // localStorage may be unavailable in some environments
  }
};

export const useUserPreferences = () => {
  const [prefs, setPrefs] = useState<UserPreferences>(loadPrefs);
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  const update = useCallback((patch: Partial<UserPreferences>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      prefsRef.current = next;
      persistPrefs(next);
      return next;
    });
  }, []);

  const setSpeed = useCallback((speed: number) => update({ speed }), [update]);

  const setView = useCallback((view: UserPreferences["view"]) => update({ view }), [update]);

  const cycleSpeed = useCallback(() => {
    const currentIndex = SPEED_OPTIONS.indexOf(prefsRef.current.speed);
    const nextIndex = (currentIndex + 1) % SPEED_OPTIONS.length;
    update({ speed: SPEED_OPTIONS[nextIndex] });
  }, [update]);

  const setSkipIntervalMs = useCallback(
    (skipIntervalMs: number) => update({ skipIntervalMs }),
    [update],
  );

  const cycleSkipInterval = useCallback(() => {
    const options = SKIP_INTERVAL_OPTIONS as readonly number[];
    const currentIndex = options.indexOf(prefsRef.current.skipIntervalMs);
    const nextIndex = (currentIndex + 1) % options.length;
    update({ skipIntervalMs: options[nextIndex] });
  }, [update]);

  const toggleRadio = useCallback(
    () => update({ radioEnabled: !prefsRef.current.radioEnabled }),
    [update],
  );

  const toggleTimelineExpanded = useCallback(
    () => update({ timelineExpanded: !prefsRef.current.timelineExpanded }),
    [update],
  );

  return {
    soundEnabled: prefs.soundEnabled,
    volume: prefs.volume,
    setSoundEnabled: (soundEnabled: boolean) => update({ soundEnabled }),
    setVolume: (volume: number) =>
      update(volume === 0 ? { soundEnabled: false } : { volume, soundEnabled: true }),
    assists: prefs.assists,
    onboard: prefs.onboard,
    toggleOnboard: () => update({ onboard: !prefsRef.current.onboard }),
    driveOnboard: prefs.driveOnboard,
    toggleDriveOnboard: () => update({ driveOnboard: !prefsRef.current.driveOnboard }),
    toggleAssists: () => update({ assists: !prefsRef.current.assists }),
    speed: prefs.speed,
    skipIntervalMs: prefs.skipIntervalMs,
    radioEnabled: prefs.radioEnabled,
    timelineExpanded: prefs.timelineExpanded,
    view: prefs.view,
    setSpeed,
    setView,
    cycleSpeed,
    setSkipIntervalMs,
    cycleSkipInterval,
    toggleRadio,
    toggleTimelineExpanded,
  };
};
