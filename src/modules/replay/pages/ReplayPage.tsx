import { Box, Loader2, Map as MapIcon, Maximize2, Minimize2, PanelsTopLeft } from "lucide-react";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { HOME_PATH } from "../../../app/routing";
import { ControlsBar } from "../components/ControlsBar";
import { EventsPanel } from "../components/EventsPanel";
import { ReplayGameHUD } from "../components/ReplayGameHUD";
import { ReplaySound } from "../components/ReplaySound";
import { SessionPicker } from "../components/SessionPicker";
import { TelemetryPanel } from "../components/TelemetryPanel";
import { TrackMap } from "../components/TrackMap";
import { TrackView } from "../components/TrackView";
import type { ReplaySavedScene3D } from "../components/TrackView3D";
import { WeatherBadge } from "../components/WeatherBadge";
import { SKIP_INTERVAL_LABELS, TRACK_TIME_GAP_MS } from "../constants/replay.constants";
import { useCarTelemetryData } from "../hooks/useCarTelemetryData";
import { useCircuitSurroundings } from "../hooks/useCircuitSurroundings";
import { activateShortcut, useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { FLAT_ONLY, useMediaQuery } from "../hooks/useMediaQuery";
import { useReplayAudio } from "../hooks/useReplayAudio";
import { useReplayController } from "../hooks/useReplayController";
import { useReplayData } from "../hooks/useReplayData";
import {
  getAdjacentReplayRound,
  getAvailableSessionTypes,
  useSessionAutoCorrect,
  useSessionState,
} from "../hooks/useSessionSelector";
import { useTeamRadio } from "../hooks/useTeamRadio";
import { useTrackComputation } from "../hooks/useTrackComputation";
import { useUserPreferences } from "../hooks/useUserPreferences";
import { useViewTransition3D } from "../hooks/useViewTransition3D";
import { getNextPositionMs } from "../services/driverState.service";
import { buildTimelineEvents, getActiveOvertakes } from "../services/events.service";
import { computeTelemetryRows } from "../services/telemetry.service";
import { getWeatherAtTime } from "../services/weather.service";
import { formatTime } from "../utils/format.util";
import { toPoint2D } from "../utils/geometry.util";
import { getReplayEnvironment } from "../utils/replayEnvironment.util";
import { toTrackPoints3D } from "../utils/track3d.util";
import "../components/replay.css";

export const isReplayHeaderLoading = (
  isBlockingReplayLoad: boolean,
  isCarTelemetryLoading: boolean,
) => isBlockingReplayLoad || isCarTelemetryLoading;

/** Loads the 3D code and files into the browser's cache, before they are needed. */
const warm3D = () => {
  void import("../components/TrackView3D").catch(() => {});
  void import("../utils/replaySceneHost3d.util")
    .then(({ warmReplayScene3D }) => warmReplayScene3D())
    .catch(() => {});
};

const savesData = () =>
  Boolean((navigator as { connection?: { saveData?: boolean } }).connection?.saveData);

const SoundTest = lazy(() => import("../components/SoundTest"));

export const ReplayPage = ({ dev = false }: { dev?: boolean }) => {
  const session = useSessionState();
  const prefs = useUserPreferences();

  const {
    data,
    loading,
    error,
    meetings,
    sessions,
    availableYears,
    loadedStartMs,
    loadedEndMs,
    sessionEndMs: finalSessionEndMs,
    dataRevision,
    manifest,
    requestWindow,
  } = useReplayData({
    year: session.year,
    round: session.round,
    sessionType: session.sessionType,
  });

  const { hasSupportedSession } = useSessionAutoCorrect({
    meetings,
    sessions,
    availableYears,
    year: session.year,
    hasExplicitYear: session.hasExplicitYear,
    round: session.round,
    sessionType: session.sessionType,
    setYear: session.setYear,
    setRound: session.setRound,
    setSessionType: session.setSessionType,
    manualRoundRef: session.manualRoundRef,
  });

  const sessionStartMs = data?.sessionStartMs ?? 0;
  const sessionEndMs = finalSessionEndMs || data?.sessionEndMs || 0;
  const effectiveEndMs = Math.max(sessionEndMs, sessionStartMs);
  const canPlay = Boolean(data) && effectiveEndMs > sessionStartMs && loadedEndMs > loadedStartMs;

  const replay = useReplayController({
    startTimeMs: sessionStartMs,
    endTimeMs: effectiveEndMs,
    loadedStartMs,
    loadedEndMs,
  });

  const carTelemetry = useCarTelemetryData({
    enabled: Boolean(data && manifest?.car),
    manifest,
    currentTimeMs: replay.currentTimeMs,
  });

  useEffect(() => {
    void requestWindow(replay.currentTimeMs);
  }, [replay.currentTimeMs, requestWindow]);

  // Sync persisted speed to replay controller
  // biome-ignore lint/correctness/useExhaustiveDependencies: only re-run when speed preference changes
  useEffect(() => {
    replay.setSpeed(prefs.speed);
  }, [prefs.speed]);

  const {
    trackPath,
    pitLanePath,
    corners,
    trackRotation,
    driverStates,
    driverNames,
    driverFullNames,
    driverTeams,
  } = useTrackComputation({
    data,
    dataRevision,
    currentTimeMs: replay.currentTimeMs,
    carTelemetry: carTelemetry.payload,
  });
  const estimatedPositionCount = Object.values(driverStates).filter(
    (state) => state.locationStatus === "estimated",
  ).length;

  const states = Object.values(driverStates);
  const hasNoPositions =
    data !== null &&
    canPlay &&
    !replay.isBuffering &&
    states.length > 0 &&
    states.every(
      ({ locationStatus }) => locationStatus === "stale" || locationStatus === "unavailable",
    );
  const nextPositionMs = hasNoPositions ? getNextPositionMs(data, replay.currentTimeMs) : null;
  const showsPositionGap =
    hasNoPositions &&
    (nextPositionMs === null || nextPositionMs - replay.currentTimeMs > TRACK_TIME_GAP_MS);

  const surroundings = useCircuitSurroundings(data?.meeting.circuit_key, trackPath);

  const telemetryRows = useMemo(
    () => computeTelemetryRows(data, replay.currentTimeMs),
    [data, replay.currentTimeMs],
  );

  const timelineEvents = useMemo(() => {
    if (!data) return [];
    return buildTimelineEvents(data, data.drivers);
  }, [data]);

  const currentWeather = useMemo(() => {
    if (!data) return null;
    return getWeatherAtTime(data.weather, replay.currentTimeMs);
  }, [data, replay.currentTimeMs]);
  const environment = getReplayEnvironment(
    replay.currentTimeMs,
    data?.session.gmt_offset ?? data?.meeting.gmt_offset,
    currentWeather,
  );

  const activeOvertakes = useMemo(() => {
    if (!data) return [];
    return getActiveOvertakes(data.overtakes, replay.currentTimeMs);
  }, [data, replay.currentTimeMs]);

  const { currentRadio, isAudioPlaying, playRadio, stopRadio, pauseRadio, resumeRadio } =
    useTeamRadio();
  useEffect(() => {
    if (!prefs.radioEnabled) stopRadio();
  }, [prefs.radioEnabled, stopRadio]);
  const [seekId, setSeekId] = useState(0);
  const replaySeekTo = replay.seekTo;
  const handleSeek = useCallback(
    (timestampMs: number) => {
      void requestWindow(timestampMs);
      setSeekId((id) => id + 1);
      replaySeekTo(timestampMs);
    },
    [replaySeekTo, requestWindow],
  );

  const handleSkipBack = useCallback(
    () => handleSeek(replay.currentTimeMs - prefs.skipIntervalMs),
    [handleSeek, replay.currentTimeMs, prefs.skipIntervalMs],
  );

  const handleSkipForward = useCallback(
    () => handleSeek(replay.currentTimeMs + prefs.skipIntervalMs),
    [handleSeek, replay.currentTimeMs, prefs.skipIntervalMs],
  );

  const handleEventSelect = useCallback(
    (timestampMs: number) => {
      handleSeek(timestampMs);
    },
    [handleSeek],
  );

  /** The list a phone shows below the map. */
  const [list, setList] = useState<"drivers" | "events">("drivers");
  const [followDriver, setFollowDriver] = useState<number | null>(null);
  const [touring, setTouring] = useState(false);
  // The camera does one of the two.
  const handleFollowDriver = useCallback((driverNumber: number | null) => {
    setFollowDriver(driverNumber);
    setTouring(false);
  }, []);
  const handleTour = useCallback((tour: boolean) => {
    if (tour) setFollowDriver(null);
    setTouring(tour);
  }, []);
  const [driving, setDriving] = useState<number | null>(null);
  /** The replay stands still during a game; this tells whether it then plays on. */
  const playAfterDriveRef = useRef(false);
  const handleDrive = (drive: boolean) => {
    if (drive === (driving !== null) || (drive && followDriver === null)) return;
    if (drive) {
      setTouring(false);
      playAfterDriveRef.current = replay.wantsToPlay();
    }
    if (playAfterDriveRef.current && drive === replay.wantsToPlay()) replay.togglePlay();
    setDriving(drive ? followDriver : null);
  };
  const [isFullscreen, setIsFullscreen] = useState(false);
  useEffect(() => {
    const update = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: changing races resets the camera's driver selection
  useEffect(() => {
    handleFollowDriver(null);
  }, [data?.session.session_key]);
  // Another race was chosen: the game ends, and the replay does not play on in between.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of race ends the game
  useEffect(() => {
    setDriving(null);
  }, [session.year, session.round, session.sessionType, data?.session.session_key]);
  const flatOnly = useMediaQuery(FLAT_ONLY);
  const [chose3D, setWants3D] = useState(prefs.view === "3d");
  const wants3D = chose3D && !flatOnly;
  // Set when the user is about to press the 3D button: the scene then loads out of sight.
  const [intends3D, setIntends3D] = useState(false);
  const wants3DRef = useRef(wants3D);
  wants3DRef.current = wants3D;
  const [sceneReady, setSceneReady] = useState(false);
  const [sceneError, setSceneError] = useState<string | null>(null);
  const [panelsVisible, setPanelsVisible] = useState(true);
  const [Scene, setScene] = useState<typeof import("../components/TrackView3D").default | null>(
    null,
  );
  const show3D = wants3D && sceneReady;
  const audio = useReplayAudio({
    requested: wants3D,
    shown: show3D,
    enabled: prefs.soundEnabled,
    volume: prefs.volume,
    paused: !replay.isPlaying && driving === null,
    ducked: isAudioPlaying,
  });
  const sound =
    show3D && audio.available ? (
      <ReplaySound
        active={audio.active}
        volume={prefs.soundEnabled ? prefs.volume : 0}
        onToggle={() => {
          if (!audio.active) audio.resume();
          prefs.setSoundEnabled(!audio.active);
        }}
        onVolume={(volume) => {
          if (volume > 0) audio.resume();
          prefs.setVolume(volume);
        }}
      />
    ) : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the game ends with the 3D view, as when the window gets too small for it
  useEffect(() => {
    if (!show3D) handleDrive(false);
  }, [show3D]);

  const savedView3DRef = useRef<ReplaySavedScene3D | null>(null);
  const {
    moving: viewMoving,
    shellRef,
    flatRef,
    spatialRef,
    approachRef,
    takeOver,
  } = useViewTransition3D(show3D);
  const viewToggleRef = useRef<HTMLButtonElement>(null);
  const loadingBarRef = useRef<HTMLProgressElement>(null);
  const [loadedPercent, setLoadedPercent] = useState(0);
  const handleSceneProgress = useCallback((progress: number) => {
    viewToggleRef.current?.style.setProperty("--replay-3d-progress", String(progress));
    if (loadingBarRef.current) loadingBarRef.current.value = progress * 100;
    // Announced in quarters, so a screen reader is not flooded.
    setLoadedPercent(Math.floor(progress * 4) * 25);
  }, []);
  const handleSceneError = useCallback((message: string) => {
    // A failure before the button was pressed is only told if it happens again after it.
    if (wants3DRef.current) setSceneError(message);
    setIntends3D(false);
    setWants3D(false);
    setSceneReady(false);
    setScene(null);
  }, []);

  useEffect(() => {
    if (!(wants3D || intends3D) || Scene) return;
    let cancelled = false;
    import("../components/TrackView3D")
      .then((module) => {
        if (!cancelled) setScene(() => module.default);
      })
      .catch(() => {
        if (!cancelled) handleSceneError("The 3D view could not load. Please try again.");
      });
    return () => {
      cancelled = true;
    };
  }, [wants3D, intends3D, Scene, handleSceneError]);

  const toggle3D = () => {
    setSceneError(null);
    setTouring(false);
    if (!wants3D) {
      if (prefs.soundEnabled) audio.resume();
      setPanelsVisible(true);
      if (!sceneReady && !Scene) handleSceneProgress(0);
    }
    setIntends3D(false);
    prefs.setView(wants3D ? "2d" : "3d");
    setWants3D(!wants3D);
  };

  // The 3D scene holds hundreds of megabytes of graphics memory; let it go once 2D is settled.
  useEffect(() => {
    if (wants3D || !Scene) return;
    // A scene that is still loading is stopped at once, unless the user is about to ask for it.
    if (!sceneReady && !intends3D) {
      setScene(null);
      return;
    }
    const timer = setTimeout(() => {
      setIntends3D(false);
      setScene(null);
    }, 30_000);
    return () => clearTimeout(timer);
  }, [wants3D, intends3D, Scene, sceneReady]);

  const availableSessionTypes = useMemo(() => getAvailableSessionTypes(sessions), [sessions]);
  const selectedYear = session.year ?? availableYears[0] ?? new Date().getFullYear();

  const nextRound = useCallback(() => {
    if (!meetings.length) {
      return;
    }
    session.manualRoundRef.current = true;
    session.setRound((prev) => getAdjacentReplayRound(meetings, prev, 1));
  }, [meetings, session]);

  const prevRound = useCallback(() => {
    if (!meetings.length) {
      return;
    }
    session.manualRoundRef.current = true;
    session.setRound((prev) => getAdjacentReplayRound(meetings, prev, -1));
  }, [meetings, session]);

  const nextYear = useCallback(() => {
    if (!availableYears.length) {
      return;
    }
    const sorted = [...availableYears].sort((a, b) => b - a);
    const index = sorted.indexOf(selectedYear);
    const nextIndex = Math.max(0, index - 1);
    session.setYear(sorted[nextIndex] ?? sorted[0]);
  }, [availableYears, selectedYear, session]);

  const prevYear = useCallback(() => {
    if (!availableYears.length) {
      return;
    }
    const sorted = [...availableYears].sort((a, b) => b - a);
    const index = sorted.indexOf(selectedYear);
    const nextIndex = Math.min(sorted.length - 1, index + 1);
    session.setYear(sorted[nextIndex] ?? sorted[sorted.length - 1]);
  }, [availableYears, selectedYear, session]);

  const nextSession = useCallback(() => {
    if (!availableSessionTypes.length) {
      return;
    }
    const currentIndex = availableSessionTypes.indexOf(session.sessionType);
    const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % availableSessionTypes.length : 0;
    session.setSessionType(availableSessionTypes[nextIndex] ?? availableSessionTypes[0]);
  }, [availableSessionTypes, session]);

  const prevSession = useCallback(() => {
    if (!availableSessionTypes.length) {
      return;
    }
    const currentIndex = availableSessionTypes.indexOf(session.sessionType);
    const prevIndex =
      currentIndex >= 0
        ? (currentIndex - 1 + availableSessionTypes.length) % availableSessionTypes.length
        : availableSessionTypes.length - 1;
    session.setSessionType(
      availableSessionTypes[prevIndex] ?? availableSessionTypes[availableSessionTypes.length - 1],
    );
  }, [availableSessionTypes, session]);

  // Keyboard shortcuts
  useKeyboardShortcuts(
    {
      activate: activateShortcut,
      nextRound,
      prevRound,
      nextYear,
      prevYear,
      nextSession,
      prevSession,
    },
    driving !== null,
  );

  const skipIntervalLabel =
    SKIP_INTERVAL_LABELS[prefs.skipIntervalMs] ?? `${prefs.skipIntervalMs / 1000}s`;

  const drivers = useMemo(() => data?.drivers ?? [], [data]);
  const selectedDrivers = useMemo(() => [], []);
  const isBlockingLoad = loading && !data;
  const hasTrack = useMemo(() => toTrackPoints3D(trackPath).length >= 3, [trackPath]);
  const loading3D = wants3D && !sceneReady && hasTrack;
  const warmedRef = useRef(false);
  useEffect(() => {
    if (!hasTrack || flatOnly || wants3D || Scene || warmedRef.current || savesData()) return;
    let idle = 0;
    const warm = () => {
      warmedRef.current = true;
      warm3D();
    };
    const timer = setTimeout(() => {
      if (window.requestIdleCallback) idle = window.requestIdleCallback(warm);
      else warm();
    }, 3000);
    return () => {
      clearTimeout(timer);
      if (idle) window.cancelIdleCallback(idle);
    };
  }, [hasTrack, flatOnly, wants3D, Scene]);
  const intend3D = () => {
    if (!hasTrack || wants3D || Scene || savesData()) return;
    handleSceneProgress(0);
    setIntends3D(true);
  };
  const restTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(restTimerRef.current), []);
  const waitingForTrack = wants3D && !loading && Boolean(data) && !hasTrack;
  const isHeaderLoading = isReplayHeaderLoading(isBlockingLoad, carTelemetry.loading);

  const telemetryPanelFor = (in3D: boolean) => (
    <TelemetryPanel
      autoEnable={in3D}
      title={in3D ? (followDriver === null ? "Leader" : "Following") : "Drivers"}
      driverStates={driverStates}
      rows={
        in3D
          ? telemetryRows.filter(
              (row) => row.driverNumber === (followDriver ?? telemetryRows[0]?.driverNumber),
            )
          : telemetryRows
      }
      activeOvertakes={activeOvertakes}
      isLoading={isBlockingLoad}
      speed={prefs.speed}
      currentTimeMs={replay.currentTimeMs}
      archiveManifest={manifest}
      telemetry={carTelemetry}
    />
  );
  const eventsPanel = (
    <EventsPanel
      events={timelineEvents}
      startTimeMs={sessionStartMs}
      currentTimeMs={replay.currentTimeMs}
      isPlaying={replay.isPlaying}
      radioEnabled={prefs.radioEnabled}
      isRadioPlaying={isAudioPlaying}
      currentRadio={currentRadio}
      onPlayRadio={playRadio}
      onStopRadio={stopRadio}
      onSelectEvent={handleEventSelect}
    />
  );
  const sessionPicker = (
    <SessionPicker
      year={selectedYear}
      round={session.round}
      sessionType={session.sessionType}
      meetings={meetings}
      sessions={sessions}
      yearOptions={availableYears}
      isLoading={isBlockingLoad}
      onYearChange={(nextYear) => {
        session.setYear(nextYear);
        session.setRound(1);
        session.manualRoundRef.current = false;
      }}
      onRoundChange={(nextRound) => {
        session.manualRoundRef.current = true;
        session.setRound(nextRound);
      }}
      onSessionTypeChange={session.setSessionType}
    />
  );
  const fullscreen = show3D && document.fullscreenEnabled && (
    <button
      type="button"
      className="replay-button"
      aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
      aria-keyshortcuts="F"
      title={isFullscreen ? "Exit fullscreen (F)" : "Enter fullscreen (F)"}
      onClick={() => {
        const action = document.fullscreenElement
          ? document.exitFullscreen()
          : document.documentElement.requestFullscreen();
        void action.catch(() => setSceneError("Fullscreen is unavailable in this browser."));
      }}
    >
      {isFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
    </button>
  );
  const playbackControls = (
    <ControlsBar
      sound={driving === null ? sound : null}
      isPlaying={replay.isPlaying}
      isBuffering={replay.isBuffering}
      speed={prefs.speed}
      currentTimeMs={replay.currentTimeMs}
      startTimeMs={sessionStartMs}
      endTimeMs={effectiveEndMs}
      canPlay={canPlay}
      timelineEvents={timelineEvents}
      hasTeamRadio={Boolean(data?.teamRadios?.length)}
      radioEnabled={prefs.radioEnabled}
      drivers={drivers}
      isRadioPlaying={isAudioPlaying}
      skipIntervalLabel={skipIntervalLabel}
      expanded={prefs.timelineExpanded}
      onTogglePlay={replay.togglePlay}
      onSkipBack={handleSkipBack}
      onSkipForward={handleSkipForward}
      onCycleSpeed={prefs.cycleSpeed}
      onCycleSkipInterval={prefs.cycleSkipInterval}
      onToggleExpanded={prefs.toggleTimelineExpanded}
      onSeek={handleSeek}
      onRadioToggle={prefs.toggleRadio}
      onPlayRadio={playRadio}
      onStopRadio={stopRadio}
      onPauseRadio={pauseRadio}
      onResumeRadio={resumeRadio}
      onMarkerClick={handleSeek}
    />
  );

  // Laid out out of sight while the last of the scene loads, so that the switch itself stays light.
  const preparingHud = loading3D && loadedPercent >= 75;
  const hud =
    show3D || preparingHud ? (
      <>
        <ReplayGameHUD
          rows={telemetryRows}
          driverStates={driverStates}
          events={timelineEvents}
          currentTimeMs={replay.currentTimeMs}
          startTimeMs={sessionStartMs}
          onSeek={handleSeek}
          telemetryPanel={telemetryPanelFor(true)}
          eventsPanel={eventsPanel}
          followDriver={followDriver}
          onFollowDriver={handleFollowDriver}
        />
        <TrackMap
          className="replay-minimap"
          label="Circuit map with the position of every car"
          trackPath={trackPath}
          driverStates={driverStates}
          cars={Object.entries(driverStates).flatMap(([driver, { position }]) => {
            const point = position && toPoint2D(position);
            return point && Number.isFinite(point.x) && Number.isFinite(point.y)
              ? [{ driver: Number(driver), ...point }]
              : [];
          })}
          chosen={followDriver}
        />
      </>
    ) : null;
  // The side that is leaving fades out as it last looked, without doing any more work.
  const lastFlatRef = useRef<Record<"telemetry" | "events", ReactNode> | null>(null);
  const lastHudRef = useRef<ReactNode>(null);
  const lastMapRef = useRef<ReactNode>(null);
  if (!show3D)
    lastFlatRef.current = {
      telemetry: telemetryPanelFor(false),
      events: eventsPanel,
    };
  if (hud) lastHudRef.current = hud;
  const flatShown = !show3D || viewMoving ? lastFlatRef.current : null;
  const hudShown = lastHudRef.current;
  // Behind the 3D scene the map is out of sight and stands still.
  if (!show3D || viewMoving || !lastMapRef.current)
    lastMapRef.current = (
      <TrackView
        surroundings={surroundings}
        trackPath={trackPath}
        pitLanePath={pitLanePath}
        driverStates={driverStates}
        driverNames={driverNames}
        driverFullNames={driverFullNames}
        driverTeams={driverTeams}
        selectedDrivers={selectedDrivers}
        className="h-full w-full"
        inert={show3D}
      />
    );
  const flatMap = lastMapRef.current;

  const localMinutes = Math.floor(environment.localHour * 60);
  const localTime = environment.timeKnown
    ? `${String(Math.floor(localMinutes / 60)).padStart(2, "0")}:${String(localMinutes % 60).padStart(2, "0")}`
    : null;

  return (
    <div
      ref={shellRef}
      className={`site replay-shell ${show3D || viewMoving ? "replay-is-3d" : ""} ${viewMoving ? "replay-view-moving" : ""}`}
      data-view={show3D ? "3d" : "2d"}
      data-list={list}
      data-driving={driving !== null || undefined}
    >
      <header className="replay-header">
        <a href={HOME_PATH} className="replay-logo">
          <img src="/logo.png" alt="F1 Replay" width={116} height={30} />
        </a>
        {sessionPicker}
        <WeatherBadge weather={currentWeather} localTime={localTime} />
        {!flatOnly && (
          <div className="replay-actions">
            {show3D && (
              <button
                type="button"
                className="replay-button"
                aria-label={panelsVisible ? "Hide replay panels" : "Show replay panels"}
                aria-keyshortcuts="P"
                title={panelsVisible ? "Hide panels (P)" : "Show panels (P)"}
                aria-pressed={panelsVisible}
                onClick={() => setPanelsVisible((previous) => !previous)}
              >
                <PanelsTopLeft size={16} />
              </button>
            )}
            {driving === null && fullscreen}
            <button
              aria-keyshortcuts="V"
              title={wants3D ? "Switch to 2D view (V)" : "Switch to 3D view (V)"}
              ref={viewToggleRef}
              type="button"
              className="replay-button"
              onPointerEnter={() => {
                warm3D();
                clearTimeout(restTimerRef.current);
                restTimerRef.current = setTimeout(intend3D, 100);
              }}
              onPointerLeave={() => clearTimeout(restTimerRef.current)}
              onPointerDown={intend3D}
              onFocus={(event) => {
                warm3D();
                if (event.currentTarget.matches(":focus-visible")) intend3D();
              }}
              aria-label={wants3D ? "Switch to 2D view" : "Switch to 3D view"}
              onClick={toggle3D}
            >
              {loading3D ? (
                <svg className="replay-3d-progress" viewBox="0 0 16 16" aria-hidden="true">
                  <circle cx="8" cy="8" r="6.5" />
                  <circle cx="8" cy="8" r="6.5" pathLength="1" />
                </svg>
              ) : wants3D ? (
                <MapIcon size={16} />
              ) : (
                <Box size={16} />
              )}
              {wants3D ? "2D view" : "3D view"}
            </button>
            <output className="sr-only" aria-live="polite">
              {loading3D ? `Loading the 3D view, ${loadedPercent}%` : show3D ? "3D view ready" : ""}
            </output>
          </div>
        )}
      </header>

      {dev && (
        <Suspense fallback={null}>
          <SoundTest
            shown={show3D}
            active={audio.active}
            available={audio.available}
            onMute={audio.setMuted}
          />
        </Suspense>
      )}
      <div className="replay-notices">
        {isHeaderLoading ? (
          <output>
            <Loader2 size={16} className="animate-spin" /> Loading{" "}
            {isBlockingLoad ? "replay" : "telemetry"}
          </output>
        ) : (
          error && <div role="alert">{error}</div>
        )}
        {loading3D && (
          <div className="replay-3d-loading">
            Loading the 3D view
            <progress ref={loadingBarRef} aria-hidden="true" max={100} value={loadedPercent} />
          </div>
        )}
        {show3D && followDriver !== null && !driverStates[followDriver]?.position && (
          <output>
            The camera follows {driverNames[followDriver] ?? `#${followDriver}`} once the car has a
            recorded position
          </output>
        )}
        {estimatedPositionCount > 0 && (
          <output title="Raw location data is unavailable here; positions follow recorded lap timing.">
            {estimatedPositionCount} positions estimated from lap timing
          </output>
        )}
        {showsPositionGap && (
          <output>
            {nextPositionMs === null
              ? "No car positions were recorded for this part of the session"
              : `No car positions were recorded until ${formatTime(nextPositionMs - sessionStartMs)}`}
          </output>
        )}
        {sceneError && !flatOnly && (
          <output>
            {sceneError}
            {!wants3D && (
              <button type="button" className="replay-button" onClick={toggle3D}>
                Try 3D again
              </button>
            )}
          </output>
        )}
        {waitingForTrack && (
          <output>The 3D view is waiting for the circuit geometry of this session.</output>
        )}
        {!hasSupportedSession && sessions.length > 0 && (
          <output>This race weekend has no replay yet. Choose another one.</output>
        )}
      </div>

      <div className="replay-stage">
        <div ref={flatRef} className="replay-map">
          {flatMap}
        </div>
        {Scene && (
          <div ref={spatialRef} className="replay-spatial" inert={!show3D} aria-hidden={!show3D}>
            <Scene
              audio={audio.callbacks}
              soundActive={audio.active && show3D}
              seekId={seekId}
              fullscreen={fullscreen}
              sound={sound}
              surroundings={surroundings}
              circuitKey={data?.meeting.circuit_key}
              corners={corners}
              trackRotation={trackRotation}
              trackPath={trackPath}
              pitLanePath={pitLanePath}
              driverStates={driverStates}
              driverNames={driverNames}
              driverFullNames={driverFullNames}
              driverTeams={driverTeams}
              selectedDrivers={selectedDrivers}
              className="h-full w-full"
              active={wants3D || viewMoving}
              environment={environment}
              telemetry={carTelemetry.payload}
              data={data}
              glassSelector={
                driving !== null
                  ? ".drive-panel"
                  : show3D
                    ? `.replay-header, .replay-dock${panelsVisible ? ", .replay-tower, .replay-inspector, .replay-minimap" : ""}`
                    : null
              }
              followDriver={followDriver}
              onFollowDriver={handleFollowDriver}
              tour={touring}
              onTour={handleTour}
              driving={driving}
              assists={prefs.assists}
              onAssists={prefs.toggleAssists}
              onboard={driving === null ? prefs.onboard : prefs.driveOnboard}
              onOnboard={driving === null ? prefs.toggleOnboard : prefs.toggleDriveOnboard}
              onDrive={handleDrive}
              savedViewRef={savedView3DRef}
              approachRef={approachRef}
              onReady={setSceneReady}
              onProgress={handleSceneProgress}
              onTakeover={takeOver}
              onError={handleSceneError}
            />
          </div>
        )}
      </div>

      {(show3D || viewMoving || preparingHud) && (
        <div
          className={`replay-hud ${(show3D && panelsVisible) || viewMoving ? "" : "invisible"}`}
          inert={!show3D || !panelsVisible || driving !== null}
        >
          {hudShown}
        </div>
      )}

      <nav className="replay-tabs site-tabs" aria-label="Race data">
        {(["drivers", "events"] as const).map((name) => (
          <button
            key={name}
            type="button"
            aria-current={list === name || undefined}
            onClick={() => setList(name)}
          >
            {name === "drivers" ? "Drivers" : "Events"}
          </button>
        ))}
      </nav>
      <aside className="replay-panel is-drivers" data-testid="telemetry-panel">
        {flatShown?.telemetry}
      </aside>
      <aside className="replay-panel is-events">{flatShown?.events}</aside>

      <footer className="replay-dock" inert={driving !== null}>
        {playbackControls}
      </footer>
      {surroundings && (
        <div className="replay-credit">
          <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">
            © OpenStreetMap contributors, ODbL
          </a>
          {surroundings.terrain && (
            <>
              {", "}
              <a href="/circuits/TERRAIN-LICENSE.txt" target="_blank" rel="noreferrer">
                Copernicus DEM
              </a>
            </>
          )}
        </div>
      )}
    </div>
  );
};
