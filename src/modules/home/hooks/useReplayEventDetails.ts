import { useEffect, useState } from "react";
import type { ReplayRouteParams } from "../../../app/routing";
import {
  type EventProgress,
  loadArchiveEventDetails,
  loadEventDetailsSupplement,
} from "../services/eventDetails.service";
import type { ReplayEventDetails } from "../types/home.types";

type State = Omit<EventProgress, "data"> & {
  data: ReplayEventDetails | null;
  loading: boolean;
  error: string | null;
};
const initial: State = {
  data: null,
  loading: true,
  error: null,
  resultsLoading: true,
  resultsError: null,
  telemetryLoading: true,
};

export function useReplayEventDetails(route: ReplayRouteParams | null): State {
  const [state, set] = useState(initial);
  const year = route?.year;
  const round = route?.round;
  const sessionType = route?.sessionType;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const fail = (error: string) => {
      if (!signal.aborted)
        set({ ...initial, loading: false, telemetryLoading: false, resultsLoading: false, error });
    };
    if (!year || !round || !sessionType) {
      fail("Invalid event URL.");
      return;
    }
    set(initial);
    const load = async () => {
      const archive = await loadArchiveEventDetails({ year, round, sessionType }, signal);
      if (signal.aborted) return;
      if (!archive) {
        fail("Replay details not found.");
        return;
      }
      set({ ...initial, data: archive.data, loading: false });
      await loadEventDetailsSupplement(
        archive,
        (progress) => set({ ...progress, loading: false, error: null }),
        signal,
      );
    };
    void load().catch((error) =>
      fail(error instanceof Error ? error.message : "Failed to load event details"),
    );
    return () => controller.abort();
  }, [year, round, sessionType]);
  return state;
}
