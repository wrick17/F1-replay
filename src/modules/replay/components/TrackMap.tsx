import { useMemo } from "react";
import type { TrackViewProps } from "../types/replay.types";
import { computeBounds, toPoint2D } from "../utils/geometry.util";
import { trackPathD } from "./TrackView";

/** A car in map units. Only a car with a yaw gets an arrow. */
export type TrackMapCar = { driver: number; x: number; y: number; yaw?: number };

/** The small circuit map over the 3D scene, while viewing and while driving. */
export function TrackMap({
  className,
  label,
  trackPath,
  driverStates,
  cars,
  chosen,
  jump = false,
}: Pick<TrackViewProps, "trackPath" | "driverStates"> & {
  className: string;
  label: string;
  cars: TrackMapCar[];
  /** The followed or driven car, drawn larger and on top. */
  chosen: number | null;
  /** The chosen car was put elsewhere, so it must not glide there. */
  jump?: boolean;
}) {
  const map = useMemo(() => {
    const points = trackPath.map(toPoint2D);
    const [start, next] = points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
    if (!next) return null;
    const { minX, minY, width, height } = computeBounds(points);
    const unit = Math.max(width / 200, height / 140);
    const angle = (Math.atan2(next.y - start.y, next.x - start.x) * 180) / Math.PI;
    return {
      unit,
      path: trackPathD(points),
      viewBox: [minX - 16 * unit, minY - 16 * unit, width + 32 * unit, height + 32 * unit].join(
        " ",
      ),
      line: `translate(${start.x} ${start.y}) rotate(${angle}) scale(${unit})`,
    };
  }, [trackPath]);
  if (!map) return null;
  const marker = ({ driver, x, y, yaw }: TrackMapCar) => {
    const main = driver === chosen;
    // Yaw zero faces down the map. A matrix interpolates across the +/- pi seam.
    const sin = Math.sin(yaw ?? 0);
    const cos = Math.cos(yaw ?? 0);
    return (
      <g
        key={driver}
        className="track-map-dot"
        style={{
          transform:
            main && yaw !== undefined
              ? `matrix(${cos},${-sin},${sin},${cos},${x},${y})`
              : `translate(${x}px,${y}px)`,
          transition: main && jump ? "none" : undefined,
        }}
      >
        <g transform={`scale(${map.unit})`} stroke="#0b0e12" strokeWidth="1.5">
          {main && yaw !== undefined && (
            <path d="M-9 -6 L0 15 L9 -6 Z" fill="white" strokeLinejoin="round" />
          )}
          <circle
            r={main ? (yaw === undefined ? 6 : 5) : 4}
            fill={driverStates[driver]?.color ?? "#7d868f"}
            stroke={main ? "white" : "#0b0e12"}
          />
        </g>
      </g>
    );
  };
  const main = cars.find((car) => car.driver === chosen);
  return (
    <svg className={className} viewBox={map.viewBox} role="img" aria-label={label}>
      <title>Track and car positions</title>
      <path
        d={map.path}
        stroke="#b3b9bf"
        strokeWidth={map.unit * 3}
        fill="none"
        strokeLinejoin="round"
      />
      <g transform={map.line} strokeWidth="4">
        <path d="M0 -8V8" stroke="#0b0e12" />
        <path d="M0 -8V8" stroke="white" strokeDasharray="4 4" />
      </g>
      {cars.map((car) => (car === main ? null : marker(car)))}
      {main && marker(main)}
    </svg>
  );
}
