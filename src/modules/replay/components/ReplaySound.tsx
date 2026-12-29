import { Volume2, VolumeX } from "lucide-react";

type ReplaySoundProps = {
  active: boolean;
  volume: number;
  onToggle: () => void;
  onVolume: (value: number) => void;
};

export function ReplaySound({ active, volume, onToggle, onVolume }: ReplaySoundProps) {
  const label = active ? "Mute 3D sound" : "Enable 3D sound";
  return (
    <span className="replay-sound">
      <button
        type="button"
        className="replay-button"
        title={`${label} (N)`}
        aria-keyshortcuts="N"
        aria-label={label}
        onClick={onToggle}
      >
        {active ? <Volume2 size={16} /> : <VolumeX size={16} />}
      </button>
      <input
        type="range"
        min={0}
        max={100}
        value={Math.round(volume * 100)}
        title="3D sound volume (Page Up / Page Down)"
        aria-label="3D sound volume"
        aria-keyshortcuts="PageUp PageDown"
        aria-valuetext={`${Math.round(volume * 100)}%`}
        onChange={(event) => onVolume(event.currentTarget.valueAsNumber / 100)}
      />
    </span>
  );
}
