import { useEffect, useState } from "react";
import { loadStandings, type StandingsState } from "../services/homeData.service";

const initial: StandingsState = { drivers: [], constructors: [], loading: true, error: null };
export function useStandings(year: number | null): StandingsState {
  const [state, set] = useState({ year, ...initial });
  useEffect(() => {
    if (year === null) return;
    const controller = new AbortController();
    set({ year, ...initial });
    void loadStandings(
      year,
      (value) => {
        if (!controller.signal.aborted) set({ year, ...value });
      },
      controller.signal,
    );
    return () => controller.abort();
  }, [year]);
  return state.year === year ? state : initial;
}
