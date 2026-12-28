import { type ReactNode, useMemo } from "react";
import { getEventRouteParams, HOME_PATH, type ReplaySessionType } from "../../../app/routing";
import { HideResultsSwitch, PlayIcon, SitePage, StatusMessage, TeamChip } from "../../shared";
import { toDayAndTime, toSurname } from "../components/format";
import circuitOutlines from "../data/circuitOutlines.json";
import { useHideResults } from "../hooks/useHideResults";
import { useReplayEventDetails } from "../hooks/useReplayEventDetails";
import { findResult } from "../services/eventDetails.service";
import type {
  ReplayEventDetails,
  ReplayEventLapMetric,
  ReplayEventResultRow,
  ReplayEventStintSummary,
} from "../types/home.types";
import {
  formatLap,
  getException,
  getGap,
  parseStints,
  sortStints,
  toDisplayName,
} from "./sessionView";

const outlines: Record<string, { d: string; viewBox: number[] }> = circuitOutlines;

const WATCH_LABELS: Record<ReplaySessionType, string> = {
  Race: "Watch race",
  Sprint: "Watch sprint",
  Qualifying: "Watch qualifying",
};

const COMPOUNDS: Record<string, { name: string; colour: string; text: string }> = {
  SOFT: { name: "Soft", colour: "#e10b17", text: "#fff" },
  MEDIUM: { name: "Medium", colour: "#f5c400", text: "#17130a" },
  HARD: { name: "Hard", colour: "#e9ebec", text: "#17130a" },
  INTERMEDIATE: { name: "Intermediate", colour: "#23a83a", text: "#17130a" },
  WET: { name: "Wet", colour: "#1266d6", text: "#fff" },
};
const getCompound = (compound: string) =>
  COMPOUNDS[compound] ?? { name: "Unknown tyre", colour: "#5b6570", text: "#fff" };

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="mt-12">
    <h2 className="site-heading">{title}</h2>
    {children}
  </section>
);

/** Same height as the table it stands for, so nothing below moves. `row` sets the height of a row. */
const TableSkeleton = ({ rows, row }: { rows: number; row: string }) => (
  <div className="pt-8">
    <output className="sr-only">Loading</output>
    {Array.from({ length: rows }, (_, index) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: placeholder rows never change
      <div key={index} className={`flex items-center ${row}`}>
        <span className="site-skeleton h-6 w-full" />
      </div>
    ))}
  </div>
);
const RESULT_ROW = "h-10 max-sm:h-13";

/** Eleven teams race since 2026, ten before. */
const getDriverCount = (year = 0) => (year >= 2026 ? 22 : 20);

const Driver = ({ name, colour }: { name: string; colour: string }) => {
  const surname = toSurname({ name });
  return (
    <span className="flex items-center gap-2.5 whitespace-nowrap">
      <TeamChip colour={colour} />
      <span>
        {/* A phone has room for the surname only. */}
        <span className="max-sm:hidden">{name.slice(0, -surname.length)}</span>
        {surname}
      </span>
    </span>
  );
};

const DriverCell = ({ row }: { row: ReplayEventResultRow }) => (
  <td className="max-sm:h-13!">
    <span className="flex items-center gap-3">
      <span className="size-8 flex-none overflow-hidden rounded-full bg-(--panel) max-sm:hidden">
        <img
          src={row.driverImageUrl}
          alt=""
          width={32}
          height={32}
          loading="lazy"
          onError={(event) => {
            event.currentTarget.style.visibility = "hidden";
          }}
        />
      </span>
      <span>
        <Driver name={row.driver} colour={row.colour} />
        <span className="site-muted block text-sm sm:hidden">{row.team}</span>
      </span>
    </span>
  </td>
);

const Exception = ({ children }: { children: ReactNode }) => (
  <span className="inline-block bg-(--panel) px-2 py-0.5 text-sm">{children}</span>
);

const RaceTable = ({ rows }: { rows: ReplayEventResultRow[] }) => {
  const winnerLaps = rows[0]?.laps ?? null;
  return (
    <table className="site-table">
      <thead>
        <tr>
          <th>
            <span className="sr-only">Position</span>
          </th>
          <th>Driver</th>
          <th className="max-sm:hidden">Team</th>
          <th className="num">Start</th>
          <th className="num max-md:hidden">Gained</th>
          <th className="num max-sm:hidden">Laps</th>
          <th className="num">Time</th>
          <th className="num">Points</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const exception = getException(row);
          const started = exception !== "Did not start";
          const gained = !exception && row.grid && row.position ? row.grid - row.position : 0;
          return (
            <tr key={row.driver}>
              <td className="w-9 font-semibold">{row.position}</td>
              <DriverCell row={row} />
              <td className="site-muted max-sm:hidden">{row.team}</td>
              <td className="num">
                {started && row.grid === 0 ? (
                  <>
                    Pit<span className="max-sm:hidden"> lane</span>
                  </>
                ) : (
                  started && row.grid
                )}
              </td>
              <td className="num site-muted max-md:hidden">
                {gained > 0 ? `+${gained}` : gained < 0 ? `−${-gained}` : ""}
              </td>
              <td className="num max-sm:hidden">{row.laps}</td>
              <td className="num">
                {exception ? <Exception>{exception}</Exception> : getGap(row, winnerLaps)}
                {exception && started && (
                  <span className="site-muted block text-sm sm:hidden">
                    {row.laps} {row.laps === 1 ? "lap" : "laps"}
                  </span>
                )}
              </td>
              <td className={row.points ? "num font-semibold" : "num site-muted"}>{row.points}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
};

const QUALIFYING_PARTS = ["q1", "q2", "q3"] as const;

const QualifyingTable = ({ rows }: { rows: ReplayEventResultRow[] }) => (
  <table className="site-table">
    <thead>
      <tr>
        <th>
          <span className="sr-only">Position</span>
        </th>
        <th>Driver</th>
        <th className="max-sm:hidden">Team</th>
        <th className="num">Q1</th>
        <th className="num">Q2</th>
        <th className="num">Q3</th>
      </tr>
    </thead>
    <tbody>
      {rows.map((row) => {
        const lastPart = row.q3 ? "q3" : row.q2 ? "q2" : row.q1 ? "q1" : null;
        return (
          <tr key={row.driver}>
            <td className="w-9 font-semibold">{row.position}</td>
            <DriverCell row={row} />
            <td className="site-muted max-sm:hidden">{row.team}</td>
            {QUALIFYING_PARTS.map((part) => (
              <td
                key={part}
                className={`num max-sm:pl-2! max-sm:text-sm ${part === lastPart ? "font-semibold" : "site-muted"}`}
              >
                {row[part] || (part === "q1" && !lastPart ? "No time" : "")}
              </td>
            ))}
          </tr>
        );
      })}
    </tbody>
  </table>
);

const TyreChart = ({
  stints,
  rows,
}: {
  stints: ReplayEventStintSummary[];
  rows: ReplayEventResultRow[];
}) => {
  const drivers = sortStints(stints, rows)
    .map((stint) => ({
      ...stint,
      name: findResult(stint.driver, rows)?.driver ?? toDisplayName(stint.driver),
      parts: parseStints(stint.stintLabels),
    }))
    .filter((driver) => driver.parts.length > 0);
  const parts = drivers.flatMap((driver) => driver.parts);
  const lastLap = Math.max(1, ...parts.map((part) => part.to));
  const step = lastLap > 30 ? 10 : 5;
  const ticks = Array.from(
    { length: Math.floor(lastLap / step) },
    (_, index) => (index + 1) * step,
  );
  const used = [...new Set(parts.map((part) => part.compound))].map(getCompound);
  const percent = (laps: number) => `${(laps / lastLap) * 100}%`;
  return (
    <>
      <ul className="mb-3 flex flex-wrap gap-x-5 max-sm:gap-x-2.5 max-sm:text-sm">
        {used.map(({ name, colour }) => (
          <li key={name} className="flex h-6 items-center gap-2">
            <TeamChip colour={colour} />
            {name}
          </li>
        ))}
      </ul>
      <table className="site-table">
        <thead>
          <tr>
            <th>Driver</th>
            <th className="w-full pr-0!">
              <span className="sr-only">Stints</span>
              <span className="relative block h-5" aria-hidden="true">
                <span className="absolute left-0">Lap</span>
                {ticks.map((lap) => (
                  <span
                    key={lap}
                    className={`absolute -translate-x-full ${lap % (step * 2) ? "max-sm:hidden" : ""}`}
                    style={{ left: percent(lap) }}
                  >
                    {lap}
                  </span>
                ))}
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          {drivers.map((driver) => (
            <tr key={driver.driverNumber}>
              <td className="h-9!">
                <Driver name={driver.name} colour={driver.colour} />
              </td>
              <td className="h-9! pr-0!">
                <span className="sr-only">
                  {driver.parts
                    .map(
                      ({ compound, from, to }) =>
                        `${getCompound(compound).name}, laps ${from} to ${to}`,
                    )
                    .join("; ")}
                </span>
                <span className="relative block h-6" aria-hidden="true">
                  {driver.parts.map(({ compound, from, to }) => {
                    const { name, colour, text } = getCompound(compound);
                    const laps = to - from + 1;
                    const share = laps / lastLap;
                    return (
                      <span
                        key={from}
                        title={`${name}, laps ${from} to ${to}`}
                        className="absolute inset-y-0 overflow-hidden border-r-2 border-(--night) pl-1.5 text-sm leading-6 font-semibold"
                        style={{
                          left: percent(from - 1),
                          width: percent(laps),
                          background: colour,
                          color: text,
                        }}
                      >
                        {share > 0.07 ? laps : ""}
                      </span>
                    );
                  })}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
};

const LapTable = ({
  metrics,
  rows,
  averages,
}: {
  metrics: ReplayEventLapMetric[];
  rows: ReplayEventResultRow[];
  averages: boolean;
}) => {
  const fastestFirst = metrics
    .filter((metric) => metric.bestLapSeconds !== null)
    .sort((a, b) => (a.bestLapSeconds ?? 0) - (b.bestLapSeconds ?? 0));
  const speed = (value: number | null) => (value === null ? "" : Math.round(value));
  return (
    <div className={averages ? "site-scroll" : "site-scroll max-w-xl"}>
      <table className="site-table">
        <thead>
          <tr>
            <th className="sticky left-0 bg-(--night)">Driver</th>
            <th className="num">Best lap</th>
            {averages && (
              <>
                <th className="num">Average lap</th>
                <th className="num">Avg. sector 1</th>
                <th className="num">Avg. sector 2</th>
                <th className="num">Avg. sector 3</th>
                <th className="num">Average speed, km/h</th>
              </>
            )}
            <th className="num">Top speed, km/h</th>
          </tr>
        </thead>
        <tbody>
          {fastestFirst.map((metric) => (
            <tr key={metric.driverNumber}>
              <td className="sticky left-0 bg-(--night)">
                <Driver
                  name={findResult(metric.driver, rows)?.driver ?? toDisplayName(metric.driver)}
                  colour={metric.colour}
                />
              </td>
              <td className="num font-semibold">{formatLap(metric.bestLapSeconds)}</td>
              {averages && (
                <>
                  <td className="num">{formatLap(metric.averageLapSeconds)}</td>
                  <td className="num site-muted">{metric.averageSector1Seconds?.toFixed(3)}</td>
                  <td className="num site-muted">{metric.averageSector2Seconds?.toFixed(3)}</td>
                  <td className="num site-muted">{metric.averageSector3Seconds?.toFixed(3)}</td>
                  <td className="num">{speed(metric.averageSpeedKph)}</td>
                </>
              )}
              <td className="num">{speed(metric.peakSpeedKph)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

const CircuitOutline = ({ circuitKey }: { circuitKey: number | null }) => {
  const outline = outlines[String(circuitKey)];
  if (!outline) return null;
  return (
    <svg
      viewBox={outline.viewBox.join(" ")}
      className="h-44 w-80 flex-none overflow-visible max-md:hidden"
      aria-hidden="true"
    >
      <path
        d={outline.d}
        fill="none"
        stroke="var(--mute)"
        strokeWidth={4}
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
};

const ReloadButton = () => (
  <button type="button" className="site-button" onClick={() => window.location.reload()}>
    Try again
  </button>
);

const SessionResults = ({
  data,
  resultsLoading,
  resultsError,
  telemetryLoading,
}: {
  data: ReplayEventDetails;
  resultsLoading: boolean;
  resultsError: string | null;
  telemetryLoading: boolean;
}) => {
  const rows =
    data.sessionResults.find((result) => result.sessionType === data.sessionType)?.rows ?? [];
  const driverCount = rows.length || data.lapMetrics.length || getDriverCount(data.year);
  const loading = resultsLoading || telemetryLoading;
  return (
    <>
      <Section title="Results">
        {resultsLoading ? (
          <TableSkeleton rows={driverCount} row={RESULT_ROW} />
        ) : rows.length ? (
          data.sessionType === "Qualifying" ? (
            <QualifyingTable rows={rows} />
          ) : (
            <RaceTable rows={rows} />
          )
        ) : resultsError ? (
          <StatusMessage title="The results could not be loaded" error>
            <ReloadButton />
          </StatusMessage>
        ) : (
          <p className="site-muted">The results are not published yet.</p>
        )}
      </Section>
      {/* Both follow the result order and names, so they wait for the results. */}
      {!loading && !data.stints.length && !data.lapMetrics.length && (
        <Section title="Tyres and lap times">
          <StatusMessage title="No tyre or lap data could be loaded">
            <ReloadButton />
          </StatusMessage>
        </Section>
      )}
      {(loading || data.stints.length > 0) && (
        <Section title="Tyres">
          {loading ? (
            <div className="pt-9">
              <TableSkeleton rows={driverCount} row="h-9" />
            </div>
          ) : (
            <TyreChart stints={data.stints} rows={rows} />
          )}
        </Section>
      )}
      {(loading || data.lapMetrics.length > 0) && (
        <Section title="Lap times">
          {loading ? (
            <TableSkeleton rows={driverCount} row="h-10" />
          ) : (
            <LapTable
              metrics={data.lapMetrics}
              rows={rows}
              // Slow laps in and out of the pits make qualifying averages meaningless.
              averages={data.sessionType !== "Qualifying"}
            />
          )}
        </Section>
      )}
    </>
  );
};

export const EventDetailsPage = () => {
  const route = useMemo(() => getEventRouteParams(window.location.pathname), []);
  const { data, loading, error, ...progress } = useReplayEventDetails(route);
  const [hideResults, setHideResults] = useHideResults();
  const homeHref = route ? `${HOME_PATH}?year=${route.year}` : HOME_PATH;
  const allRaces = (
    <a href={data ? `${homeHref}&round=${data.round}` : homeHref} className="site-link">
      All races
    </a>
  );

  if (!data && !loading) {
    const missing = !error || /not found|invalid/i.test(error);
    return (
      <SitePage title={missing ? "No replay" : "Session"} headerStart={!missing && allRaces}>
        <div className="site-page">
          {missing ? (
            <StatusMessage title="There is no replay of this session">
              <a href={homeHref} className="site-button">
                Choose another race
              </a>
            </StatusMessage>
          ) : (
            <StatusMessage title="This session could not be loaded" error>
              <ReloadButton />
            </StatusMessage>
          )}
        </div>
      </SitePage>
    );
  }

  return (
    <SitePage
      title={data ? `${data.meetingName} ${data.year}, ${data.sessionType}` : "Session"}
      headerStart={allRaces}
    >
      <div className="site-page">
        <div className="flex min-h-44 items-center justify-between gap-10">
          {data ? (
            <div>
              <h1 className="site-title">{data.meetingName}</h1>
              <p className="mt-3">
                {data.circuitName}
                {data.locality && !data.circuitName.includes(data.locality) && `, ${data.locality}`}
              </p>
              <p className="site-muted">
                Round {data.round}, {toDayAndTime(data.startTime)}
              </p>
              <a href={data.replayHref} className="site-button site-button-main mt-5">
                <PlayIcon />
                {WATCH_LABELS[data.sessionType]}
              </a>
            </div>
          ) : (
            <div className="w-full">
              <span className="site-skeleton h-[clamp(35px,4.7vw,61px)] w-4/5 max-w-xl" />
              <span className="site-skeleton mt-4 h-[42.6px] w-64" />
              <span className="site-skeleton mt-5 h-[60px] w-44" />
            </div>
          )}
          <CircuitOutline circuitKey={data?.circuitKey ?? null} />
        </div>

        <div className="mt-8 flex min-h-11 items-center justify-between gap-x-4">
          {data ? (
            <nav className="site-tabs" aria-label="Sessions">
              {data.weekendSessions.map((session) => (
                <a
                  key={session.id}
                  href={session.detailsHref}
                  aria-current={session.sessionType === data.sessionType ? "page" : undefined}
                >
                  {session.sessionType}
                </a>
              ))}
            </nav>
          ) : (
            <span />
          )}
          <HideResultsSwitch hidden={hideResults} onChange={setHideResults} />
        </div>

        {hideResults ? (
          <p className="site-muted mt-8">Results, tyres and lap times are hidden.</p>
        ) : data ? (
          <SessionResults data={data} {...progress} />
        ) : (
          <Section title="Results">
            <TableSkeleton rows={getDriverCount(route?.year)} row={RESULT_ROW} />
          </Section>
        )}
      </div>
    </SitePage>
  );
};
