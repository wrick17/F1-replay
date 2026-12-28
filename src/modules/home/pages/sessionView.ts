import { findResult } from "../services/eventDetails.service";
import type { ReplayEventResultRow, ReplayEventStintSummary } from "../types/home.types";

export type TyreStint = { compound: string; from: number; to: number };

/** Reads "SOFT: L1-L12". In 2023 a stint can start on the lap the last one ended; that lap counts once. */
export const parseStints = (labels: string[]): TyreStint[] => {
  const stints: TyreStint[] = [];
  for (const label of labels) {
    const match = label.match(/^(.*): L(\d+)-L(\d+)$/);
    if (!match) continue;
    const from = Math.max(Number(match[2]), (stints.at(-1)?.to ?? 0) + 1);
    const to = Number(match[3]);
    if (to >= from) stints.push({ compound: (match[1] ?? "").toUpperCase(), from, to });
  }
  return stints;
};

const isSurname = (word: string) => word.length > 1 && word === word.toUpperCase();

/** The archive writes "Max VERSTAPPEN" and "ZHOU Guanyu". */
export const toDisplayName = (archiveName: string) =>
  archiveName
    .split(" ")
    .map((word) => (isSurname(word) ? word.charAt(0) + word.slice(1).toLowerCase() : word))
    .join(" ");

/** Finishing order; drivers without a result follow, longest run first. */
export const sortStints = (stints: ReplayEventStintSummary[], rows: ReplayEventResultRow[]) => {
  const place = (stint: ReplayEventStintSummary) =>
    findResult(stint.driver, rows)?.position ?? Number.MAX_SAFE_INTEGER;
  return [...stints].sort((a, b) => place(a) - place(b) || b.totalLaps - a.totalLaps);
};

const FINISHED = /^(finished|lapped|\+\d+ laps?)$/i;

/** What stopped a driver, such as "Retired"; null for everyone who finished. */
export const getException = (row: ReplayEventResultRow) =>
  row.status && !FINISHED.test(row.status) ? row.status : null;

/** Time or gap. A lapped car's own time is not its gap to the winner, so laps are shown instead. */
export const getGap = (row: ReplayEventResultRow, winnerLaps: number | null) => {
  const lapsDown = (winnerLaps ?? 0) - (row.laps ?? winnerLaps ?? 0);
  if (lapsDown > 0) return `+${lapsDown} ${lapsDown === 1 ? "lap" : "laps"}`;
  return row.time || "";
};

export const formatLap = (seconds: number | null) => {
  if (seconds === null || !Number.isFinite(seconds)) return "";
  const milliseconds = Math.round(seconds * 1000);
  const minutes = Math.floor(milliseconds / 60_000);
  return `${minutes}:${((milliseconds % 60_000) / 1000).toFixed(3).padStart(6, "0")}`;
};
