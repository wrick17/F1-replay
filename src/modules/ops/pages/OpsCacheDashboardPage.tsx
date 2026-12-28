import { ChevronRight } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { buildEventDetailsHref } from "../../../app/routing";
import type { ArchiveCatalog } from "../../archive/types";
import { toDayAndTime, toShortDay } from "../../home/components/format";
import { SitePage, StatusMessage } from "../../shared";
import {
  ARCHIVE_CATALOG_URL,
  ARCHIVE_WORKFLOW_URL,
  type ArchiveSeason,
  groupBySeason,
  loadArchiveCatalog,
  summarizeArchive,
} from "../services/opsDashboard.service";

const Season = ({ season, open }: { season: ArchiveSeason; open: boolean }) => (
  <details open={open} className="group">
    <summary className="flex min-h-14 cursor-pointer list-none items-center gap-3 [&::-webkit-details-marker]:hidden">
      <ChevronRight size={20} aria-hidden="true" className="flex-none group-open:rotate-90" />
      <h2 className="site-heading mb-0!">{season.year}</h2>
      <span className="site-muted">{season.sessions.length} sessions</span>
    </summary>
    {season.missing.length > 0 && (
      <ul className="mb-4">
        {season.missing.map(({ round, meetingName, type }) => (
          <li key={`${round}-${type}`} className="py-1">
            {meetingName}, {type}{" "}
            <span className="ml-2 bg-(--panel) px-2 py-0.5 text-sm">No replay</span>
          </li>
        ))}
      </ul>
    )}
    <ul className="mb-6 gap-x-12 lg:columns-2">
      {season.sessions.map((session) => (
        <li key={session.sessionKey} className="break-inside-avoid">
          <a
            href={buildEventDetailsHref(session.year, session.round, session.type)}
            className="flex min-h-11 items-center gap-3 px-2 -outline-offset-2! hover:bg-(--hover)"
          >
            <span className="site-muted w-6 flex-none">{session.round}</span>
            <span className="min-w-0 flex-1">
              {session.meeting.meeting_name}{" "}
              <span className="site-muted whitespace-nowrap">{session.type}</span>
            </span>
            {session.status.car !== "ready" && (
              <span className="flex-none bg-(--panel) px-2 py-0.5 text-sm">No car telemetry</span>
            )}
            <span className="site-muted flex-none max-sm:hidden">
              {toShortDay(session.session.date_start)}
            </span>
            <ChevronRight size={16} aria-hidden="true" className="site-muted flex-none" />
          </a>
        </li>
      ))}
    </ul>
  </details>
);

export const OpsCacheDashboardPage = () => {
  const [catalog, setCatalog] = useState<ArchiveCatalog | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void loadArchiveCatalog(controller.signal)
      .then(setCatalog)
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, []);

  const seasons = useMemo(() => (catalog ? groupBySeason(catalog) : []), [catalog]);
  const inventory = catalog ? summarizeArchive(catalog) : null;
  const withoutCar = inventory ? inventory.sessions - inventory.carReady : 0;

  return (
    <SitePage title="Archive status">
      <div className="site-page">
        <div className="mb-8 flex flex-wrap items-end justify-between gap-x-10 gap-y-6">
          <div>
            <h1 className="site-title">Archive status</h1>
            <div className="mt-3 min-h-12">
              {catalog && inventory && (
                <>
                  <p>Catalog updated {toDayAndTime(catalog.updatedAt)}</p>
                  <p className="site-muted">
                    {inventory.sessions} sessions from {inventory.meetings} race weekends,{" "}
                    {withoutCar ? `${withoutCar} without car telemetry` : "all with car telemetry"}
                  </p>
                </>
              )}
              {!catalog && !failed && <span className="site-skeleton h-11 w-72" />}
            </div>
          </div>
          <div className="flex flex-wrap gap-3">
            <a href={ARCHIVE_CATALOG_URL} target="_blank" rel="noreferrer" className="site-button">
              Open catalog
            </a>
            <a href={ARCHIVE_WORKFLOW_URL} target="_blank" rel="noreferrer" className="site-button">
              Publish on GitHub
            </a>
          </div>
        </div>
        {failed ? (
          <StatusMessage title="The catalog could not be loaded" error>
            <button type="button" className="site-button" onClick={() => window.location.reload()}>
              Try again
            </button>
          </StatusMessage>
        ) : catalog ? (
          seasons.length ? (
            seasons.map((season, index) => (
              <Season key={season.year} season={season} open={index === 0} />
            ))
          ) : (
            <StatusMessage title="No sessions are published yet" />
          )
        ) : (
          <div>
            <output className="sr-only">Loading the catalog</output>
            {Array.from({ length: 12 }, (_, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: placeholder rows never change
              <span key={index} className="site-skeleton mb-4 h-7" />
            ))}
          </div>
        )}
      </div>
    </SitePage>
  );
};
