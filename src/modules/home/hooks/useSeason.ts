import { useEffect, useState } from "react";
import { initialSeason, loadSeason, type SeasonState } from "../services/homeData.service";

export { SEASON_YEARS } from "../services/homeData.service";
export function useSeason(year: number | null): SeasonState {
  const [state, set] = useState(() => ({ requested: year, ...initialSeason(year) }));
  // The first round selection makes the default year explicit in the URL.
  const requested = year === state.year ? state.requested : year;
  useEffect(() => {
    const controller = new AbortController();
    void loadSeason(
      requested,
      (value) => {
        if (!controller.signal.aborted) set({ requested, ...value });
      },
      controller.signal,
    );
    return () => controller.abort();
  }, [requested]);
  return state.requested === requested ? state : initialSeason(requested);
}
