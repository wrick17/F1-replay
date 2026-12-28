import outlines from "../data/circuitOutlines.json";

export type Box = [x: number, y: number, width: number, height: number];
export type CircuitOutline = { d: string; viewBox: Box; map: Box | null };

export const getCircuit = (key: number | null): CircuitOutline | null =>
  key === null ? null : ((outlines as unknown as Record<string, CircuitOutline>)[key] ?? null);

export const getMapUrl = (key: number) => `/circuits/maps/${key}.webp`;

const requested = new Set<number>();
/** Fetches a map ahead of its selection, once. */
export const preloadMap = (key: number | null) => {
  if (key === null || requested.has(key) || !getCircuit(key)?.map) return;
  requested.add(key);
  new Image().src = getMapUrl(key);
};
