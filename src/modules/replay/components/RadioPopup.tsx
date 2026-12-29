import { TeamChip } from "../../shared";
import type { OpenF1Driver, OpenF1TeamRadio, TimedSample } from "../types/openf1.types";
import { formatTime } from "../utils/format.util";
import { EVENT_TYPES } from "./eventTypes";

type RadioPopupProps = {
  radio: TimedSample<OpenF1TeamRadio>;
  drivers: OpenF1Driver[];
  startTimeMs: number;
};

export const RadioPopup = ({ radio, drivers, startTimeMs }: RadioPopupProps) => {
  const driver = drivers.find((d) => d.driver_number === radio.driver_number);
  return (
    <>
      <div>
        <TeamChip
          colour={driver?.team_colour ? `#${driver.team_colour}` : EVENT_TYPES.radio.color}
        />
        <strong>{EVENT_TYPES.radio.label}</strong>
        <time>{formatTime(radio.timestampMs - startTimeMs)}</time>
      </div>
      {driver?.broadcast_name ?? driver?.full_name ?? radio.driver_number}
    </>
  );
};
