import { useCallback, useEffect, useRef, useState } from "react";
import { getRadioAudioElement } from "../services/radioAudio.service";
import type { OpenF1TeamRadio, TimedSample } from "../types/openf1.types";

type UseTeamRadioResult = {
  currentRadio: TimedSample<OpenF1TeamRadio> | null;
  isAudioPlaying: boolean;
  playRadio: (radio: TimedSample<OpenF1TeamRadio>) => void;
  stopRadio: () => void;
  pauseRadio: () => void;
  resumeRadio: () => void;
  playbackError: boolean;
};

export const useTeamRadio = (): UseTeamRadioResult => {
  const [currentRadio, setCurrentRadio] = useState<TimedSample<OpenF1TeamRadio> | null>(null);
  const [isAudioPlaying, setIsAudioPlaying] = useState(false);
  const [playbackError, setPlaybackError] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const stopRadio = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current.onplaying = null;
      audioRef.current.onpause = null;
      audioRef.current.onended = null;
      audioRef.current.onerror = null;
    }
    audioRef.current = null;
    setCurrentRadio(null);
    setIsAudioPlaying(false);
    setPlaybackError(false);
  }, []);

  useEffect(() => stopRadio, [stopRadio]);

  const start = useCallback((audio: HTMLAudioElement) => {
    setPlaybackError(false);
    audio.play().catch((error) => {
      if (audioRef.current !== audio || error?.name === "AbortError") return;
      setPlaybackError(true);
      setIsAudioPlaying(false);
    });
  }, []);

  const playRadio = useCallback(
    (radio: TimedSample<OpenF1TeamRadio>) => {
      stopRadio();
      const audio = getRadioAudioElement(radio.recording_url);
      if (!audio) {
        return;
      }
      audio.currentTime = 0;
      audioRef.current = audio;
      setCurrentRadio(radio);
      audio.onplaying = () => setIsAudioPlaying(!audio.paused);
      audio.onpause = () => setIsAudioPlaying(false);
      audio.onended = stopRadio;
      audio.onerror = () => {
        setPlaybackError(true);
        setIsAudioPlaying(false);
      };

      start(audio);
    },
    [start, stopRadio],
  );

  const pauseRadio = useCallback(() => {
    if (audioRef.current && isAudioPlaying) {
      audioRef.current.pause();
      setIsAudioPlaying(false);
    }
  }, [isAudioPlaying]);

  const resumeRadio = useCallback(() => {
    if (audioRef.current && !isAudioPlaying && currentRadio) {
      start(audioRef.current);
    }
  }, [isAudioPlaying, currentRadio, start]);

  return {
    currentRadio,
    isAudioPlaying,
    playRadio,
    stopRadio,
    pauseRadio,
    resumeRadio,
    playbackError,
  };
};
