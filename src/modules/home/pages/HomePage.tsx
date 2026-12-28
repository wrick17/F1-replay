import { useEffect, useRef, useState } from "react";
import { HOME_PATH } from "../../../app/routing";
import { HideResultsSwitch, SeasonSelect, SitePage, StatusMessage } from "../../shared";
import { preloadMap } from "../components/circuits";
import { toCountdown, toDay } from "../components/format";
import { RoundStrip } from "../components/RoundStrip";
import { SessionList } from "../components/SessionList";
import { StageMap } from "../components/StageMap";
import { Standings } from "../components/Standings";
import { useHideResults } from "../hooks/useHideResults";
import { useSeason } from "../hooks/useSeason";
import { useStandings } from "../hooks/useStandings";
import type { Season } from "../types/home.types";
import "../home.css";

const NEUTRAL_LINE = "#f3f1ea";
const LONG_NAME = 24;

const readSelection = () => {
  const params = new URLSearchParams(window.location.search);
  const year = Number(params.get("year"));
  const known = Number.isInteger(year) && year > 0;
  return {
    year: known ? year : null,
    round: known ? Number(params.get("round")) || null : null,
  };
};

const hrefFor = (year: number, round?: number) =>
  `${HOME_PATH}?year=${year}${round ? `&round=${round}` : ""}`;

const pickRound = (season: Season | null, wanted: number | null, loading: boolean) => {
  if (!season) return null;
  const find = (number: number | null | undefined) =>
    season.rounds.find((round) => round.round === number);
  return (
    find(wanted) ??
    find(season.latestReplayRound) ??
    // Until the archive answers, the last started weekend is the likely one.
    (loading
      ? season.rounds
          .filter((round) =>
            round.sessions.some((session) => Date.parse(session.startTime) <= Date.now()),
          )
          .pop()
      : undefined) ??
    find(season.next?.round) ??
    season.rounds[0] ??
    null
  );
};

const StageSkeleton = () => (
  <>
    <div className="home-info">
      <div>
        <div className="home-title site-title">
          <span className="site-skeleton h-[0.98em] w-3/4" />
        </div>
        <div className="home-where">
          <span className="site-skeleton h-6 w-1/2" />
        </div>
      </div>
      <div>
        <div className="site-skeleton home-hold" />
        <div className="h-[46px]" />
      </div>
    </div>
    <div className="home-strip">
      <div className="h-[92px]" />
    </div>
  </>
);

export const HomePage = () => {
  const [selection, setSelection] = useState(readSelection);
  const { season, loading, error, year: resolved, years } = useSeason(selection.year);
  const year = resolved ?? years[0];
  const wanted = selection.year === year ? selection.round : null;
  const standings = useStandings(resolved);
  const [hideResults, setHideResults] = useHideResults();
  const [nowMs, setNowMs] = useState(() => Date.now());
  const clearRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    const onPopState = () => setSelection(readSelection());
    window.addEventListener("popstate", onPopState);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("popstate", onPopState);
    };
  }, []);

  // Replaces the entry: Back leaves the page, and Back from a replay returns to this round.
  const select = (nextYear: number, round: number | null) => {
    window.history.replaceState(null, "", hrefFor(nextYear, round ?? undefined));
    setSelection({ year: nextYear, round });
  };

  const round = pickRound(season, wanted, loading);
  const next = season?.next;
  const nextRound = season?.rounds.find((entry) => entry.round === next?.round);
  const winner = round?.sessions.find((session) => session.type === "Race")?.podium?.[0];

  const index = round && season ? season.rounds.indexOf(round) : -1;
  const before = season?.rounds[index - 1]?.circuitKey ?? null;
  const after = season?.rounds[index + 1]?.circuitKey ?? null;
  useEffect(() => {
    if (index < 0) return;
    const timer = window.setTimeout(() => {
      preloadMap(before);
      preloadMap(after);
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [index, before, after]);

  return (
    <SitePage
      mapCredit
      headerStart={
        resolved !== null && (
          <SeasonSelect
            years={years}
            value={year}
            onChange={(nextYear) => select(nextYear, null)}
          />
        )
      }
      headerEnd={
        <>
          {!hideResults && (
            <a href="#standings" className="site-link home-standings-link">
              Standings
            </a>
          )}
          <HideResultsSwitch hidden={hideResults} onChange={setHideResults} />
        </>
      }
    >
      <section className="home-stage" aria-label={`Season ${year}`} aria-busy={loading}>
        {/* Before StageMap, which measures it as it mounts. */}
        <div ref={clearRef} className="home-clear" />
        <StageMap
          circuitKey={round?.circuitKey ?? null}
          colour={hideResults ? NEUTRAL_LINE : (winner?.colour ?? NEUTRAL_LINE)}
          clearRef={clearRef}
        />
        {next && nextRound && nextRound !== round && (
          <a
            href={hrefFor(year, nextRound.round)}
            className="home-next site-link"
            onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey) return;
              event.preventDefault();
              select(year, nextRound.round);
            }}
          >
            Next: {nextRound.name} {next.type.toLowerCase()} in {toCountdown(next.startTime, nowMs)}
          </a>
        )}
        {season && round ? (
          <>
            <div className="home-info">
              <div aria-live="polite">
                <h1
                  className={`home-title site-title${round.meetingName.length > LONG_NAME ? " is-long" : ""}`}
                >
                  {round.meetingName}
                </h1>
                <p className="home-where">
                  Round {round.round}, {round.circuitName}, {toDay(round.startTime)}
                </p>
              </div>
              <SessionList
                round={round}
                hideResults={hideResults}
                loading={loading}
                nowMs={nowMs}
              />
            </div>
            <RoundStrip
              rounds={season.rounds}
              selected={round.round}
              hrefFor={(number) => hrefFor(year, number)}
              onSelect={(number) => select(year, number)}
            />
          </>
        ) : loading ? (
          <StageSkeleton />
        ) : (
          <div className="home-info">
            <StatusMessage
              title={error ? "The season could not be loaded" : `No races for ${year} yet`}
              error={Boolean(error)}
            >
              {error && (
                <button type="button" className="site-button" onClick={() => location.reload()}>
                  Try again
                </button>
              )}
            </StatusMessage>
          </div>
        )}
      </section>
      {!hideResults && <Standings {...standings} />}
    </SitePage>
  );
};
