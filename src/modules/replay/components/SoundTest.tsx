import { useState } from "react";
import type { ReplaySoundLayer } from "../audio/audio.types";
import "./soundTest.css";

const layers: [ReplaySoundLayer, string][] = [
  ["engine", "Cars nearby"],
  ["tyres", "Tyres and kerbs"],
  ["hum", "Distant cars"],
  ["contacts", "Contacts"],
  ["wind", "Wind"],
  ["rain", "Rain"],
  ["birds", "Birds"],
];

type Props = {
  shown: boolean;
  available: boolean;
  active: boolean;
  onMute: (sounds: ReadonlySet<ReplaySoundLayer>) => void;
};

export default function SoundTest({ shown, available, active, onMute }: Props) {
  const [muted, setMuted] = useState(new Set<ReplaySoundLayer>());
  const [open, setOpen] = useState(true);
  const apply = (next: Set<ReplaySoundLayer>) => {
    setMuted(next);
    onMute(next);
  };
  if (!shown) return null;
  return (
    <section className="sound-test" aria-label="Sound test">
      <div>
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span aria-hidden="true">{open ? "▾" : "▸"}</span> Sound test
        </button>
        {open && (
          <button type="button" onClick={() => apply(new Set())}>
            All
          </button>
        )}
      </div>
      {open && (
        <>
          {!active && <p>{available ? "Turn on 3D sound." : "3D sound is unavailable."}</p>}
          {layers.map(([key, label]) => (
            <div key={key}>
              <label>
                <input
                  type="checkbox"
                  checked={!muted.has(key)}
                  onChange={(event) => {
                    const next = new Set(muted);
                    if (event.target.checked) next.delete(key);
                    else next.add(key);
                    apply(next);
                  }}
                />
                {label}
              </label>
              <button
                type="button"
                aria-label={`Only this sound: ${label}`}
                onClick={() => apply(new Set(layers.map(([id]) => id).filter((id) => id !== key)))}
              >
                Only this
              </button>
            </div>
          ))}
        </>
      )}
    </section>
  );
}
