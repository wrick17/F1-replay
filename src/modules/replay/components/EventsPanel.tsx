import { Pause, Play } from "lucide-react";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef } from "react";
import { TeamChip } from "../../shared";
import type { OpenF1TeamRadio, TimedSample } from "../types/openf1.types";
import type { EventsPanelProps } from "../types/replay.types";
import { formatTime } from "../utils/format.util";
import { EVENT_TYPES } from "./eventTypes";
import { MarkerLegend } from "./MarkerLegend";

const ACTIVE_EVENT_WINDOW_MS = 2000;
const AUTO_SCROLL_TARGET_RATIO = 0.2;

const getCurrentEventIndex = (timestamps: number[], currentTimeMs: number): number => {
  if (timestamps.length === 0) {
    return -1;
  }
  let low = 0;
  let high = timestamps.length - 1;
  let answer = -1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (timestamps[mid] <= currentTimeMs) {
      answer = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return answer;
};

const isRadioSample = (value: unknown): value is TimedSample<OpenF1TeamRadio> => {
  if (!value || typeof value !== "object") {
    return false;
  }
  const maybeRadio = value as Partial<TimedSample<OpenF1TeamRadio>>;
  return (
    typeof maybeRadio.timestampMs === "number" &&
    typeof maybeRadio.driver_number === "number" &&
    typeof maybeRadio.recording_url === "string"
  );
};

const isSameRadio = (
  currentRadio: TimedSample<OpenF1TeamRadio> | null,
  radio: TimedSample<OpenF1TeamRadio>,
) => {
  if (!currentRadio) {
    return false;
  }
  return (
    currentRadio.timestampMs === radio.timestampMs &&
    currentRadio.driver_number === radio.driver_number &&
    currentRadio.recording_url === radio.recording_url
  );
};

const getClosestEventIndex = (timestamps: number[], currentTimeMs: number): number => {
  if (timestamps.length === 0) {
    return -1;
  }
  const crossedIndex = getCurrentEventIndex(timestamps, currentTimeMs);
  if (crossedIndex < 0) {
    return 0;
  }
  const nextIndex = crossedIndex + 1;
  if (nextIndex >= timestamps.length) {
    return crossedIndex;
  }
  const prevDiff = Math.abs(currentTimeMs - timestamps[crossedIndex]);
  const nextDiff = Math.abs(timestamps[nextIndex] - currentTimeMs);
  return nextDiff < prevDiff ? nextIndex : crossedIndex;
};

const EventsPanelBase = ({
  events,
  startTimeMs,
  currentTimeMs,
  isPlaying,
  radioEnabled,
  isRadioPlaying,
  currentRadio,
  onPlayRadio,
  onStopRadio,
  onSelectEvent,
}: EventsPanelProps) => {
  const activeEventRef = useRef<HTMLElement | null>(null);
  const setActiveEventRef = useCallback((element: HTMLElement | null) => {
    activeEventRef.current = element;
  }, []);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const timestamps = useMemo(() => events.map((event) => event.timestampMs), [events]);

  const crossedIndex = useMemo(() => {
    return getCurrentEventIndex(timestamps, currentTimeMs);
  }, [timestamps, currentTimeMs]);

  const closestEventIndex = useMemo(() => {
    return getClosestEventIndex(timestamps, currentTimeMs);
  }, [timestamps, currentTimeMs]);

  const activeIndex = useMemo(() => {
    if (closestEventIndex < 0) {
      return -1;
    }
    const distance = Math.abs(currentTimeMs - timestamps[closestEventIndex]);
    return distance <= ACTIVE_EVENT_WINDOW_MS ? closestEventIndex : -1;
  }, [closestEventIndex, currentTimeMs, timestamps]);

  const markerLineIndex = useMemo(() => {
    if (activeIndex >= 0) {
      return -1;
    }
    if (events.length === 0) {
      return -1;
    }
    return Math.min(events.length, Math.max(0, crossedIndex + 1));
  }, [activeIndex, crossedIndex, events.length]);

  const scrollToNow = useCallback(() => {
    const marker = activeEventRef.current;
    const container = scrollContainerRef.current;
    if (!marker || !container?.clientHeight) return;
    const markerTop =
      marker.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop;
    container.scrollTop = markerTop - container.clientHeight * AUTO_SCROLL_TARGET_RATIO;
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The indexes move the marker.
  useEffect(() => {
    if (isPlaying) scrollToNow();
  }, [isPlaying, activeIndex, markerLineIndex, scrollToNow]);

  // The list cannot scroll while its tab is hidden, so find the place again when it opens.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    let wasHidden = true;
    const observer = new ResizeObserver(() => {
      const hidden = container.clientHeight === 0;
      if (wasHidden && !hidden) scrollToNow();
      wasHidden = hidden;
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [scrollToNow]);

  // Rebuild the event list only when its active marker or controls change, not every replay frame.
  return useMemo(
    () => (
      <div className="replay-list" data-testid="events-panel">
        <div className="replay-list-head">
          <h2>Events</h2>
        </div>
        <div ref={scrollContainerRef} className="replay-scroll">
          {events.length === 0 && (
            <p className="site-muted">Events appear here when the replay has loaded.</p>
          )}
          {events.map((event, index) => {
            const isActive = index === activeIndex;
            const radio = event.type === "radio" && isRadioSample(event.data) ? event.data : null;
            const isPlayingThis = Boolean(
              radio && isSameRadio(currentRadio, radio) && isRadioPlaying,
            );
            return (
              <Fragment key={`${event.timestampMs}-${event.type}-${index}`}>
                {markerLineIndex === index && (
                  <div ref={setActiveEventRef} className="replay-now" aria-hidden="true" />
                )}
                <div className={isActive ? "replay-event is-active" : "replay-event"}>
                  <button
                    ref={isActive ? setActiveEventRef : null}
                    type="button"
                    onClick={() => onSelectEvent(event.timestampMs)}
                    aria-current={isActive ? "time" : undefined}
                  >
                    <time>{formatTime(event.timestampMs - startTimeMs)}</time>
                    <span>
                      <small>
                        <TeamChip colour={event.color} />
                        {EVENT_TYPES[event.type].label}
                      </small>
                      {event.detail || event.label}
                    </span>
                  </button>
                  {radio && (
                    <button
                      type="button"
                      className="replay-button"
                      onClick={() => (isPlayingThis ? onStopRadio() : onPlayRadio(radio))}
                      disabled={!radioEnabled}
                      aria-label={isPlayingThis ? "Stop team radio" : "Play team radio"}
                    >
                      {isPlayingThis ? <Pause size={14} /> : <Play size={14} />}
                    </button>
                  )}
                </div>
              </Fragment>
            );
          })}
          {events.length > 0 && markerLineIndex === events.length && (
            <div ref={setActiveEventRef} className="replay-now" aria-hidden="true" />
          )}
        </div>
        <MarkerLegend hasEvents={events.length > 0} />
      </div>
    ),
    [
      events,
      startTimeMs,
      activeIndex,
      markerLineIndex,
      radioEnabled,
      isRadioPlaying,
      currentRadio,
      onPlayRadio,
      onStopRadio,
      onSelectEvent,
      setActiveEventRef,
    ],
  );
};

export const EventsPanel = memo(EventsPanelBase);
