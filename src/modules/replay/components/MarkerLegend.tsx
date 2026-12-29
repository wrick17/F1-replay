import { TeamChip } from "../../shared";
import { EVENT_TYPES } from "./eventTypes";

const SHORTCUT_ITEMS = [
  { key: "Space", description: "Play or pause" },
  { key: "← →", description: "Skip back or forward" },
  { key: "↑ ↓", description: "Previous or next round" },
  { key: "Shift ↑ ↓", description: "Next or previous year" },
  { key: "Ctrl Shift ↑ ↓", description: "Next or previous session" },
  { key: "S", description: "Change speed" },
  { key: "M", description: "Team radio on or off" },
  { key: "I", description: "Change skip interval" },
  { key: "E", description: "Expand timeline" },
  { key: "T", description: "Telemetry on or off" },
] as const;

export const MarkerLegend = ({ hasEvents }: { hasEvents: boolean }) => (
  <>
    {hasEvents && (
      <details className="replay-help">
        <summary>Timeline colours</summary>
        <dl>
          {Object.values(EVENT_TYPES).map(({ label, color }) => (
            <div key={label} className="contents">
              <dt>
                <TeamChip colour={color} />
              </dt>
              <dd>{label}</dd>
            </div>
          ))}
        </dl>
      </details>
    )}
    <details className="replay-help is-keys">
      <summary>Keyboard shortcuts</summary>
      <dl>
        {SHORTCUT_ITEMS.map(({ key, description }) => (
          <div key={key} className="contents">
            <dt>{key}</dt>
            <dd>{description}</dd>
          </div>
        ))}
      </dl>
    </details>
  </>
);
