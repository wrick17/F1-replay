import { getAvailableSessionTypes } from "../hooks/useSessionSelector";
import { buildYearOptions } from "../services/telemetry.service";
import type { SessionPickerProps, SessionType } from "../types/replay.types";

export const SessionPicker = ({
  year,
  round,
  sessionType,
  meetings,
  sessions,
  yearOptions: availableYears,
  isLoading = false,
  onYearChange,
  onRoundChange,
  onSessionTypeChange,
}: SessionPickerProps) => {
  const yearOptions =
    availableYears && availableYears.length > 0
      ? availableYears
      : buildYearOptions(new Date().getFullYear());
  const rounds = meetings.map((meeting, index) => ({
    round: "round" in meeting && typeof meeting.round === "number" ? meeting.round : index + 1,
    label: meeting.meeting_name,
  }));
  const availableSessionTypes = getAvailableSessionTypes(sessions);

  return (
    <div className="replay-picker">
      <label htmlFor="replay-year">Season</label>
      <select
        id="replay-year"
        name="replay-year"
        className="site-select"
        value={year}
        onChange={(event) => onYearChange(Number(event.target.value))}
        disabled={yearOptions.length === 0}
      >
        {yearOptions.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
      <label htmlFor="replay-round">Race weekend</label>
      <select
        id="replay-round"
        name="replay-round"
        className="site-select"
        value={round}
        onChange={(event) => onRoundChange(Number(event.target.value))}
        disabled={isLoading && rounds.length === 0}
      >
        {rounds.map((option) => (
          <option key={option.round} value={option.round}>
            {option.label}
          </option>
        ))}
      </select>
      <label htmlFor="replay-session">Session</label>
      <select
        id="replay-session"
        name="replay-session"
        className="site-select"
        value={sessionType}
        onChange={(event) => onSessionTypeChange(event.target.value as SessionType)}
        disabled={isLoading && availableSessionTypes.length === 0}
      >
        {availableSessionTypes.map((type) => (
          <option key={type} value={type}>
            {type}
          </option>
        ))}
      </select>
    </div>
  );
};
