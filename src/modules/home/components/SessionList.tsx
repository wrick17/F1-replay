import { PlayIcon, TeamChip } from "../../shared";
import type { SeasonRound, SeasonSession } from "../types/home.types";
import { toCountdown, toSurname, toWhen } from "./format";

const Winner = ({ session }: { session: SeasonSession }) => {
  const winner = session.podium?.[0];
  if (!winner) return null;
  return (
    <span className="home-won">
      <TeamChip colour={winner.colour} />
      {toSurname(winner)}
      {session.type === "Qualifying" && <small>{winner.time}</small>}
    </span>
  );
};

/** The race first, then the rest. The first one with a replay is the filled button. */
export const SessionList = ({
  round,
  hideResults,
  loading,
  nowMs,
}: {
  round: SeasonRound;
  hideResults: boolean;
  loading: boolean;
  nowMs: number;
}) => {
  // A past session keeps its button's place until the archive has answered.
  const hasButton = (session: SeasonSession) =>
    Boolean(session.replayHref) || (loading && Date.parse(session.startTime) <= nowMs);
  const watchable = round.sessions.filter(hasButton).reverse();
  const waiting = round.sessions.filter((session) => !hasButton(session));
  return (
    <div>
      {watchable.map((session, index) => (
        <div key={session.type} className="home-session">
          {session.replayHref ? (
            <a href={session.replayHref} className={index ? "home-watch" : "home-watch is-main"}>
              <PlayIcon />
              {index ? session.type : `Watch ${session.type.toLowerCase()}`}
              {!hideResults && <Winner session={session} />}
            </a>
          ) : (
            <span className={`site-skeleton ${index ? "my-2 h-[30px]" : "home-hold"}`} />
          )}
          {session.detailsHref && (
            <a
              href={session.detailsHref}
              className="home-details site-link"
              aria-label={`${session.type} details`}
            >
              Details
            </a>
          )}
        </div>
      ))}
      {waiting.map((session) => {
        const ahead = Date.parse(session.startTime) > nowMs;
        return (
          <p key={session.type} className="home-wait">
            <strong>
              {session.type}
              {ahead && ` in ${toCountdown(session.startTime, nowMs)}`}
            </strong>
            {ahead ? toWhen(session.startTime) : "No replay yet"}
          </p>
        );
      })}
      {!round.sessions.length && <p className="home-wait">No replay for this round</p>}
    </div>
  );
};
