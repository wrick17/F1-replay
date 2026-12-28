import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { PlayIcon } from "../../shared";
import type { SeasonRound } from "../types/home.types";
import { getCircuit, preloadMap } from "./circuits";

const Outline = ({ circuitKey }: { circuitKey: number | null }) => {
  const circuit = getCircuit(circuitKey);
  if (!circuit) return <svg aria-hidden="true" />;
  const [x, y, width, height] = circuit.viewBox;
  const pad = Math.max(width, height) * 0.04;
  return (
    <svg
      viewBox={`${x - pad} ${y - pad} ${width + 2 * pad} ${height + 2 * pad}`}
      preserveAspectRatio="xMinYMid meet"
      aria-hidden="true"
    >
      <path d={circuit.d} />
    </svg>
  );
};

export const RoundStrip = ({
  rounds,
  selected,
  hrefFor,
  onSelect,
}: {
  rounds: SeasonRound[];
  selected: number;
  hrefFor: (round: number) => string;
  onSelect: (round: number) => void;
}) => {
  const listRef = useRef<HTMLOListElement>(null);
  const [edges, setEdges] = useState({ start: true, end: true });

  const updateEdges = () => {
    const list = listRef.current;
    if (!list) return;
    setEdges({
      start: list.scrollLeft < 2,
      end: list.scrollLeft + list.clientWidth > list.scrollWidth - 2,
    });
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new season scrolls to its own round
  useEffect(() => {
    const list = listRef.current;
    const item = list?.querySelector<HTMLElement>(".is-current");
    if (!list || !item) return;
    const itemEnd = item.offsetLeft + item.offsetWidth;
    // Only move the strip when the round is not fully visible, so a click never shifts its target.
    if (item.offsetLeft < list.scrollLeft || itemEnd > list.scrollLeft + list.clientWidth) {
      list.scrollLeft = item.offsetLeft - (list.clientWidth - item.offsetWidth) / 2;
    }
    updateEdges();
  }, [selected, rounds.length]);

  useEffect(() => {
    window.addEventListener("resize", updateEdges);
    return () => window.removeEventListener("resize", updateEdges);
  });

  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const index = rounds.findIndex((round) => round.round === selected) + step;
    if (!rounds[index]) return;
    onSelect(rounds[index].round);
    listRef.current?.querySelectorAll<HTMLElement>(".home-pick")[index]?.focus({
      preventScroll: true,
    });
  };

  const scrollPage = (direction: number) => {
    const list = listRef.current;
    list?.scrollBy({
      left: direction * list.clientWidth * 0.8,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  };
  // The arrows only help a mouse; keyboard and touch move through the list itself.
  const arrow = (direction: number, disabled: boolean) => (
    <button
      type="button"
      tabIndex={-1}
      aria-hidden="true"
      className="home-scroll"
      disabled={disabled}
      onClick={() => scrollPage(direction)}
    >
      <svg width="10" height="18" viewBox="0 0 10 18" fill="none" aria-hidden="true">
        <path d={direction > 0 ? "M1 1l8 8-8 8" : "M9 1L1 9l8 8"} stroke="currentColor" />
      </svg>
    </button>
  );

  return (
    <nav className="home-strip" aria-label="Rounds">
      {arrow(-1, edges.start)}
      <ol ref={listRef} onScroll={updateEdges} onKeyDown={onKeyDown}>
        {rounds.map((round) => {
          const current = round.round === selected;
          const race = round.sessions.find((session) => session.type === "Race");
          const replayable = round.sessions.some((session) => session.replayHref);
          return (
            <li
              key={round.round}
              className={`home-round${current ? " is-current" : ""}${replayable ? "" : " is-ahead"}`}
            >
              <a
                href={hrefFor(round.round)}
                className="home-pick"
                tabIndex={current ? 0 : -1}
                aria-current={current || undefined}
                aria-label={`Round ${round.round}, ${round.meetingName}`}
                onPointerEnter={() => preloadMap(round.circuitKey)}
                onFocus={() => preloadMap(round.circuitKey)}
                onClick={(event) => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey) return;
                  event.preventDefault();
                  onSelect(round.round);
                }}
              >
                <Outline circuitKey={round.circuitKey} />
                <span>{round.name}</span>
              </a>
              {race?.replayHref && (
                <a
                  href={race.replayHref}
                  className="home-play"
                  tabIndex={current ? 0 : -1}
                  aria-label={`Watch ${round.meetingName} race`}
                  title="Watch race"
                >
                  <PlayIcon />
                </a>
              )}
            </li>
          );
        })}
      </ol>
      {arrow(1, edges.end)}
    </nav>
  );
};
