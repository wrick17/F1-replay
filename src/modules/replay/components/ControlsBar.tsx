import {
  Loader2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { ControlsBarProps } from "../types/replay.types";
import { formatTime } from "../utils/format.util";
import { TimelineSlider } from "./TimelineSlider";
import { Tooltip } from "./Tooltip";

export const ControlsBar = ({
  isPlaying,
  isBuffering,
  speed,
  currentTimeMs,
  startTimeMs,
  endTimeMs,
  canPlay,
  timelineEvents,
  hasTeamRadio,
  radioEnabled,
  drivers,
  isRadioPlaying,
  skipIntervalLabel,
  expanded,
  onTogglePlay,
  onSkipBack,
  onSkipForward,
  onCycleSpeed,
  onCycleSkipInterval,
  onToggleExpanded,
  onSeek,
  onRadioToggle,
  onPlayRadio,
  onStopRadio,
  onPauseRadio,
  onResumeRadio,
  onMarkerClick,
}: ControlsBarProps) => {
  const radioTooltip = radioEnabled ? "Disable team radio" : "Enable team radio";
  const expandTooltip = expanded ? "Collapse timeline" : "Expand timeline";
  return (
    <div className="replay-controls">
      <div className="replay-times">
        <span>{formatTime(currentTimeMs - startTimeMs)}</span>
        <div className="min-w-0 flex-1">
          <TimelineSlider
            currentTimeMs={currentTimeMs}
            startTimeMs={startTimeMs}
            endTimeMs={endTimeMs}
            events={timelineEvents}
            drivers={drivers}
            isPlaying={isPlaying}
            radioEnabled={radioEnabled}
            isRadioPlaying={isRadioPlaying}
            expanded={expanded}
            onSeek={onSeek}
            onPlayRadio={onPlayRadio}
            onStopRadio={onStopRadio}
            onPauseRadio={onPauseRadio}
            onResumeRadio={onResumeRadio}
            onMarkerClick={onMarkerClick}
          />
        </div>
        <span>{formatTime(endTimeMs - startTimeMs)}</span>
      </div>

      <div className="replay-row">
        <button
          type="button"
          className="replay-button is-main"
          onClick={onTogglePlay}
          disabled={!canPlay}
          aria-label={canPlay ? (isPlaying ? "Pause replay" : "Play replay") : "Replay loading"}
        >
          {canPlay ? (
            isPlaying ? (
              <Pause size={18} fill="currentColor" />
            ) : (
              <Play size={18} fill="currentColor" />
            )
          ) : (
            <Loader2 size={18} className="animate-spin" />
          )}
        </button>
        <Tooltip content="Skip back">
          <button
            type="button"
            className="replay-button"
            onClick={onSkipBack}
            aria-label="Skip back"
          >
            <SkipBack size={16} />
          </button>
        </Tooltip>
        <Tooltip content="Change skip interval">
          <button
            type="button"
            className="replay-button"
            onClick={onCycleSkipInterval}
            aria-label={`Skip interval ${skipIntervalLabel}`}
          >
            {skipIntervalLabel}
          </button>
        </Tooltip>
        <Tooltip content="Skip forward">
          <button
            type="button"
            className="replay-button"
            onClick={onSkipForward}
            aria-label="Skip forward"
          >
            <SkipForward size={16} />
          </button>
        </Tooltip>
        {isBuffering && <output className="site-muted">Buffering</output>}

        <div>
          <Tooltip content="Cycle playback speed">
            <button
              type="button"
              className="replay-button"
              onClick={onCycleSpeed}
              aria-label="Cycle playback speed"
            >
              {speed}x
            </button>
          </Tooltip>
          {hasTeamRadio && (
            <Tooltip content={radioTooltip}>
              <button
                type="button"
                className="replay-button"
                onClick={onRadioToggle}
                aria-label={radioTooltip}
              >
                {radioEnabled ? <Volume2 size={16} /> : <VolumeX size={16} />}
              </button>
            </Tooltip>
          )}
          <Tooltip content={expandTooltip}>
            <button
              type="button"
              className="replay-button"
              onClick={onToggleExpanded}
              aria-label={expandTooltip}
            >
              {expanded ? <ZoomOut size={16} /> : <ZoomIn size={16} />}
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  );
};
