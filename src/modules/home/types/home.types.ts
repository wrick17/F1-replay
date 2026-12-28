export type ReplaySessionType = "Qualifying" | "Sprint" | "Race";

export type HomeRaceStatus = "completed" | "upcoming" | "live";

export type PodiumEntry = {
  code: string;
  name: string;
  team: string;
  colour: string;
  time: string;
};

export type SeasonSession = {
  type: ReplaySessionType;
  startTime: string;
  detailsHref: string | null;
  replayHref: string | null;
  podium: PodiumEntry[] | null;
};

export type SeasonRound = {
  year: number;
  round: number;
  name: string;
  meetingName: string;
  circuitName: string;
  locality: string;
  country: string;
  circuitKey: number | null;
  startTime: string;
  status: HomeRaceStatus;
  sessions: SeasonSession[];
};

export type Season = {
  year: number;
  rounds: SeasonRound[];
  latestReplayRound: number | null;
  next: { round: number; type: ReplaySessionType; startTime: string } | null;
};

export type StandingsEntry = {
  id: string;
  position: number;
  points: number;
  wins: number;
  name: string;
  shortName: string;
  team: string;
  colour: string;
  teamLogoUrl: string;
};

export type ConstructorStandingsEntry = {
  id: string;
  position: number;
  points: number;
  wins: number;
  name: string;
  colour: string;
  logoUrl: string;
};

export type ReplayEventDetails = {
  year: number;
  round: number;
  circuitKey: number | null;
  meetingKey: number;
  sessionKey: number;
  meetingName: string;
  officialMeetingName: string | null;
  circuitName: string;
  locality: string;
  country: string;
  startTime: string;
  sessionType: ReplaySessionType;
  detailsHref: string;
  replayHref: string;
  weekendSessions: ReplayEventSessionSummary[];
  sessionResults: ReplayEventSessionResult[];
  stints: ReplayEventStintSummary[];
  lapMetrics: ReplayEventLapMetric[];
};

export type ReplayEventSessionSummary = {
  id: string;
  sessionType: ReplaySessionType;
  sessionName: string;
  startTime: string;
  endTime: string;
  detailsHref: string;
  replayHref: string;
};

export type ReplayEventSessionResult = {
  sessionType: ReplaySessionType;
  title: string;
  rows: ReplayEventResultRow[];
};

export type ReplayEventResultRow = {
  position: number | null;
  driver: string;
  colour: string;
  driverImageUrl: string;
  team: string;
  teamLogoUrl: string;
  grid: number | null;
  points: number | null;
  laps: number | null;
  status: string | null;
  time: string | null;
  q1: string | null;
  q2: string | null;
  q3: string | null;
};

export type ReplayEventStintSummary = {
  driverNumber: number;
  driver: string;
  colour: string;
  driverImageUrl: string;
  acronym: string;
  team: string;
  teamLogoUrl: string;
  stintCount: number;
  totalLaps: number;
  stintLabels: string[];
};

export type ReplayEventLapMetric = {
  driverNumber: number;
  driver: string;
  colour: string;
  driverImageUrl: string;
  acronym: string;
  team: string;
  teamLogoUrl: string;
  averageLapSeconds: number | null;
  bestLapSeconds: number | null;
  averageSector1Seconds: number | null;
  averageSector2Seconds: number | null;
  averageSector3Seconds: number | null;
  averageSpeedKph: number | null;
  peakSpeedKph: number | null;
};
