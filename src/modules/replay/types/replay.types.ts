import type { NormalizedPosition } from "../utils/telemetry.util";
import type { CircuitSurroundings } from "./circuitSurroundings.types";
import type {
  OpenF1Driver,
  OpenF1Meeting,
  OpenF1Session,
  OpenF1TeamRadio,
  TimedSample,
} from "./openf1.types";

export type SessionType = "Qualifying" | "Sprint" | "Race";

export type DriverRenderState = {
  position: NormalizedPosition | null;
  direction?: NormalizedPosition;
  color: string;
  locationStatus?: "live" | "estimated" | "stale" | "unavailable";
  racePosition?: number | null;
};

export type TelemetryRow = {
  driverNumber: number;
  driverName: string;
  driverAcronym: string;
  headshotUrl: string | null;
  teamName: string;
  teamLogoUrl: string | null;
  teamInitials: string;
  lapDurationSeconds: number | null;
  isPitOutLap: boolean | null;
  position: number | null;
  lap: number | null;
  compound: string | null;
};

export type TimelineEventType =
  | "radio"
  | "overtake"
  | "flag"
  | "safety-car"
  | "pit"
  | "race-control";

export type TimelineEvent = {
  timestampMs: number;
  type: TimelineEventType;
  color: string;
  label: string;
  detail: string;
  driverNumbers?: number[];
  data: unknown;
};

/** A numbered corner on the replay plane. */
export type TrackCorner = { turn: string; name?: string; x: number; y: number };

export type TrackViewProps = {
  surroundings?: CircuitSurroundings | null;
  trackPath: NormalizedPosition[];
  pitLanePath?: NormalizedPosition[];
  driverStates: Record<number, DriverRenderState>;
  driverNames: Record<number, string>;
  driverFullNames?: Record<number, string>;
  driverTeams: Record<number, TeamBranding>;
  selectedDrivers: number[];
  className?: string;
};

export type TeamBranding = {
  name: string;
  logoUrl: string | null;
  initials: string;
};

export type ControlsBarProps = {
  isPlaying: boolean;
  isBuffering: boolean;
  speed: number;
  currentTimeMs: number;
  startTimeMs: number;
  endTimeMs: number;
  canPlay: boolean;
  timelineEvents: TimelineEvent[];
  hasTeamRadio: boolean;
  radioEnabled: boolean;
  drivers: OpenF1Driver[];
  isRadioPlaying: boolean;
  skipIntervalLabel: string;
  expanded: boolean;
  onTogglePlay: () => void;
  onSkipBack: () => void;
  onSkipForward: () => void;
  onCycleSpeed: () => void;
  onCycleSkipInterval: () => void;
  onToggleExpanded: () => void;
  onSeek: (timestampMs: number) => void;
  onRadioToggle: () => void;
  onPlayRadio: (radio: TimedSample<OpenF1TeamRadio>) => void;
  onStopRadio: () => void;
  onPauseRadio: () => void;
  onResumeRadio: () => void;
  onMarkerClick?: (timestampMs: number) => void;
};

export type SessionPickerProps = {
  year: number;
  round: number;
  sessionType: SessionType;
  meetings: OpenF1Meeting[];
  sessions: OpenF1Session[];
  yearOptions?: number[];
  isLoading?: boolean;
  onYearChange: (year: number) => void;
  onRoundChange: (round: number) => void;
  onSessionTypeChange: (sessionType: SessionType) => void;
};

export type EventsPanelProps = {
  events: TimelineEvent[];
  startTimeMs: number;
  currentTimeMs: number;
  isPlaying: boolean;
  radioEnabled: boolean;
  isRadioPlaying: boolean;
  currentRadio: TimedSample<OpenF1TeamRadio> | null;
  onPlayRadio: (radio: TimedSample<OpenF1TeamRadio>) => void;
  onStopRadio: () => void;
  onSelectEvent: (timestampMs: number) => void;
};
