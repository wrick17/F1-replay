import { loadCatalog } from "../../archive";
import type { ArchiveCatalog, ArchiveCatalogSession } from "../../archive/types";

const archiveBaseUrl =
  import.meta.env.RSBUILD_ARCHIVE_URL?.trim() || "https://f1-archive.wrick17worker.workers.dev/";

export const ARCHIVE_CATALOG_URL = `${archiveBaseUrl.replace(/\/?$/, "/")}catalog.json`;
export const ARCHIVE_WORKFLOW_URL =
  "https://github.com/wrick17/F1-replay/actions/workflows/archive.yml";

export const loadArchiveCatalog = (signal?: AbortSignal) =>
  // Ops health must not report a stale local fallback as current.
  loadCatalog(ARCHIVE_CATALOG_URL, { signal, retries: 0, networkOnly: true });

export const summarizeArchive = (catalog: ArchiveCatalog) => ({
  seasons: new Set(catalog.sessions.map((session) => session.year)).size,
  meetings: new Set(catalog.sessions.map((session) => session.meetingKey)).size,
  sessions: catalog.sessions.length,
  carReady: catalog.sessions.filter((session) => session.status.car === "ready").length,
});

export const byNewestSession = (a: ArchiveCatalogSession, b: ArchiveCatalogSession) =>
  b.year - a.year ||
  b.round - a.round ||
  Date.parse(b.session.date_start) - Date.parse(a.session.date_start);

export type ArchiveSeason = {
  year: number;
  sessions: ArchiveCatalogSession[];
  /** Sessions a finished weekend should have but the archive lacks. */
  missing: { round: number; meetingName: string; type: "Qualifying" | "Race" }[];
};

export const groupBySeason = (catalog: ArchiveCatalog, now = Date.now()): ArchiveSeason[] => {
  const seasons = new Map<number, ArchiveSeason>();
  for (const session of [...catalog.sessions].sort(byNewestSession)) {
    const season = seasons.get(session.year) ?? { year: session.year, sessions: [], missing: [] };
    season.sessions.push(session);
    seasons.set(session.year, season);
  }
  for (const season of seasons.values()) {
    const meetings = new Map(season.sessions.map((session) => [session.round, session.meeting]));
    for (const [round, meeting] of meetings) {
      if (Date.parse(meeting.date_end) > now) continue;
      for (const type of ["Qualifying", "Race"] as const) {
        if (!season.sessions.some((session) => session.round === round && session.type === type)) {
          season.missing.push({ round, meetingName: meeting.meeting_name, type });
        }
      }
    }
  }
  return [...seasons.values()];
};
