import type { ReactNode } from "react";

export const SeasonSelect = ({
  years,
  value,
  onChange,
}: {
  years: readonly number[];
  value: number;
  onChange: (year: number) => void;
}) => (
  <label>
    <span className="sr-only">Season</span>
    <select
      className="site-select"
      value={value}
      onChange={(event) => onChange(Number(event.target.value))}
    >
      {years.map((year) => (
        <option key={year} value={year}>
          {year}
        </option>
      ))}
    </select>
  </label>
);

export const HideResultsSwitch = ({
  hidden,
  onChange,
}: {
  hidden: boolean;
  onChange: (hidden: boolean) => void;
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={hidden}
    className="site-switch"
    onClick={() => onChange(!hidden)}
  >
    Hide results
  </button>
);

export const PlayIcon = () => (
  <svg className="site-play" viewBox="0 0 12 14" aria-hidden="true">
    <path d="M1 1l10 6-10 6z" />
  </svg>
);

/** Square in the team colour. The team or driver name always stands next to it. */
export const TeamChip = ({ colour }: { colour: string }) => (
  <i className="site-chip" style={{ background: colour }} aria-hidden="true" />
);

/** Empty and error states: say what happened, then offer the way on as children. */
export const StatusMessage = ({
  title,
  error = false,
  children,
}: {
  title: string;
  error?: boolean;
  children?: ReactNode;
}) => (
  <div className="site-status" role={error ? "alert" : undefined}>
    <strong>{title}</strong>
    {children}
  </div>
);
