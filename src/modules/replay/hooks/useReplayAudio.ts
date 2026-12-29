import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AudioFrame,
  AudioPlace,
  ReplayAudioMixer,
  ReplaySoundLayer,
} from "../audio/audio.types";
import { getAudioContext, resumeRadioAudioContext } from "../services/radioAudio.service";

type AudioOptions = {
  requested: boolean;
  shown: boolean;
  enabled: boolean;
  volume: number;
  paused: boolean;
  ducked: boolean;
};

export function useReplayAudio({
  requested,
  shown,
  enabled,
  volume: level,
  paused,
  ducked,
}: AudioOptions) {
  const [available, setAvailable] = useState(
    () => typeof AudioWorkletNode !== "undefined" && window.isSecureContext,
  );
  const [unlocked, setUnlocked] = useState(false);
  const [running, setRunning] = useState(false);
  const [ready, setReady] = useState(false);
  const mixer = useRef<ReplayAudioMixer | null>(null);
  const muted = useRef<ReadonlySet<ReplaySoundLayer> | null>(null);
  const setMuted = useCallback((sounds: ReadonlySet<ReplaySoundLayer>) => {
    muted.current = sounds;
    mixer.current?.setMuted(sounds);
  }, []);
  const place = useRef<AudioPlace | null>(null);
  const [visible, setVisible] = useState(() => !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  const volume = enabled ? level : 0;
  const settings = useRef({ volume, paused, ducked });
  settings.current = { volume, paused, ducked };

  const callbacks = useMemo(
    () => ({
      onAudioPlace: (next: AudioPlace) => {
        place.current = next;
        mixer.current?.setPlace(next);
      },
      onAudioFrame: (frame: AudioFrame) => {
        mixer.current?.push(frame);
      },
    }),
    [],
  );

  const resume = useCallback(() => {
    if (!available) return;
    setUnlocked(true);
    void resumeRadioAudioContext();
  }, [available]);

  // Muting an existing mixer fades its gain without unloading the worklet.
  const needsMixer = shown && available && unlocked && (enabled || ready);
  useEffect(() => {
    if (!needsMixer) return;
    const context = getAudioContext();
    if (!context?.audioWorklet) {
      setAvailable(false);
      return;
    }
    const stateChanged = () => {
      setRunning(context.state === "running");
    };
    stateChanged();
    context.addEventListener("statechange", stateChanged);
    let cancelled = false;
    import("../audio/audioMixer.service")
      .then(({ createReplayAudioMixer }) => (cancelled ? null : createReplayAudioMixer(context)))
      .then((next) => {
        if (!next) return;
        if (cancelled) return next.dispose();
        mixer.current = next;
        if (muted.current) next.setMuted(muted.current);
        if (place.current) next.setPlace(place.current);
        next.setVolume(settings.current.volume);
        next.setPaused(settings.current.paused);
        next.setDucked(settings.current.ducked);
        setReady(true);
      })
      .catch(() => {
        if (!cancelled) setAvailable(false);
      });
    return () => {
      cancelled = true;
      context.removeEventListener("statechange", stateChanged);
      mixer.current?.dispose();
      mixer.current = null;
      setReady(false);
      setRunning(false);
    };
  }, [needsMixer]);

  useEffect(() => {
    if (!requested || !enabled || !available || running) return;
    const unlock = (event: Event) => {
      if (
        event.isTrusted &&
        !(event.target instanceof Element && event.target.closest(".replay-sound"))
      )
        resume();
    };
    window.addEventListener("pointerdown", unlock, true);
    window.addEventListener("keydown", unlock, true);
    return () => {
      window.removeEventListener("pointerdown", unlock, true);
      window.removeEventListener("keydown", unlock, true);
    };
  }, [requested, enabled, available, running, resume]);

  useEffect(() => mixer.current?.setVolume(volume), [volume]);
  useEffect(() => mixer.current?.setPaused(paused), [paused]);
  useEffect(() => mixer.current?.setDucked(ducked), [ducked]);

  return { setMuted, callbacks, available, resume, active: visible && enabled && running && ready };
}
