import { TeamChip } from "../../shared";
import type { TimelineEvent } from "../types/replay.types";
import { formatTime } from "../utils/format.util";
import { EVENT_TYPES } from "./eventTypes";

type EventMarkerPopupProps = {
  event: TimelineEvent;
  startTimeMs: number;
};

export const EventMarkerPopup = ({ event, startTimeMs }: EventMarkerPopupProps) => (
  <>
    <div>
      <TeamChip colour={event.color} />
      <strong>{EVENT_TYPES[event.type].label}</strong>
      <time>{formatTime(event.timestampMs - startTimeMs)}</time>
    </div>
    {event.detail}
  </>
);
