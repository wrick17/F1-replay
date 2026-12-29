import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CircuitSurroundings } from "../types/circuitSurroundings.types";
import type { TrackViewProps } from "../types/replay.types";
import { mapBounds, mapPolygonPath, mapScreenBounds2D } from "../utils/circuitMapGeometry.util";
import { computeBounds, toPoint2D, VIEWBOX_PADDING } from "../utils/geometry.util";

const MAP_COLORS_2D = {
  grass: "#26352f",
  wood: "#1c2a28",
  water: "#143247",
  paved: "#252c35",
  parking: "#2d333a",
} satisfies Record<CircuitSurroundings["areas"][number]["kind"], string>;

const locationNote = (status: TrackViewProps["driverStates"][number]["locationStatus"]) =>
  status === "estimated"
    ? "Estimated from lap timing"
    : status === "stale"
      ? "Last known location"
      : "";

const TrackBase = memo(({ pathD, pitD }: { pathD: string; pitD: string }) => (
  <g fill="none" strokeLinecap="round" strokeLinejoin="round">
    <path d={pathD} stroke="#05080c" strokeWidth="15" />
    <path d={pathD} stroke="#b3b9bf" strokeWidth="5" />
    {pitD && (
      <path data-pit-lane="true" d={pitD} stroke="#6b757f" strokeWidth="3.5" strokeDasharray="9 5">
        <title>Pit lane</title>
      </path>
    )}
  </g>
));

const MapBackdrop = memo(
  ({
    surroundings,
    bounds,
  }: {
    surroundings: CircuitSurroundings;
    bounds: ReturnType<typeof mapBounds>;
  }) => {
    const visible = (points: [number, number][]) => {
      const feature = mapBounds(points);
      return (
        feature.maxX * 1000 >= bounds.minX - VIEWBOX_PADDING &&
        feature.minX * 1000 <= bounds.maxX + VIEWBOX_PADDING &&
        feature.maxY * 1000 >= bounds.minY - VIEWBOX_PADDING &&
        feature.minY * 1000 <= bounds.maxY + VIEWBOX_PADDING
      );
    };
    return (
      <g
        pointerEvents="none"
        data-map-buildings={surroundings.buildings.length}
        data-map-features={
          surroundings.buildings.length + surroundings.roads.length + surroundings.areas.length
        }
      >
        <path d={mapPolygonPath(surroundings.coverage)} fill="#0b1217" fillRule="evenodd" />
        {surroundings.areas.map((area) =>
          area.polygons
            .filter((polygon) => visible(polygon[0]))
            .map((polygon, index) => (
              <path
                key={`${area.id}-${index}`}
                d={mapPolygonPath(polygon)}
                fill={MAP_COLORS_2D[area.kind]}
                fillOpacity={area.kind === "water" ? 0.75 : 0.35}
                fillRule="evenodd"
              />
            )),
        )}
        <g fill="none" strokeLinecap="round" strokeLinejoin="round">
          {surroundings.roads
            .filter((road) => visible(road.points))
            .map((road) => (
              <path
                key={road.id}
                d={road.points
                  .map(
                    (point, i) =>
                      `${i ? "L" : "M"}${(point[0] * 1000).toFixed(2)},${(point[1] * 1000).toFixed(2)}`,
                  )
                  .join(" ")}
                stroke={road.kind === "footway" || road.kind === "path" ? "#2b3c3d" : "#3b4a53"}
                strokeWidth={Math.max(0.8, (road.widthM ?? 5) * surroundings.metersToWorld * 1000)}
                opacity={road.tunnel ? 0.35 : 0.85}
              />
            ))}
        </g>
        {surroundings.buildings.map((building) =>
          building.polygons
            .filter((polygon) => visible(polygon[0]))
            .map((polygon, index) => (
              <path
                key={`${building.id}-${index}`}
                d={mapPolygonPath(polygon)}
                fill="#222b33"
                stroke="#46545d"
                strokeWidth="0.65"
                fillRule="evenodd"
              >
                <title>{building.name ?? "Mapped building"}</title>
              </path>
            )),
        )}
      </g>
    );
  },
);

export const trackPathD = (scaledTrack: ReturnType<typeof toPoint2D>[]) => {
  let penDown = false;
  return scaledTrack
    .map((point) => {
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        penDown = false;
        return "";
      }
      const command = penDown ? "L" : "M";
      penDown = true;
      return `${command}${point.x.toFixed(2)},${point.y.toFixed(2)}`;
    })
    .join(" ");
};

export const TrackView = ({
  trackPath,
  pitLanePath = [],
  driverStates,
  driverNames,
  driverFullNames,
  driverTeams,
  selectedDrivers,
  className,
  surroundings,
  inert = false,
}: TrackViewProps & { inert?: boolean }) => {
  const [focusedDriver, setFocusedDriver] = useState<number | null>(null);
  const [hoveredDriver, setHoveredDriver] = useState<number | null>(null);
  const scaledTrack = useMemo(() => trackPath.map(toPoint2D), [trackPath]);
  const scaledPit = useMemo(() => pitLanePath.map(toPoint2D), [pitLanePath]);
  const bounds = useMemo(
    () => computeBounds([...scaledTrack, ...scaledPit]),
    [scaledTrack, scaledPit],
  );
  const svgRef = useRef<SVGSVGElement>(null);
  const [mapVisibleBounds, setMapVisibleBounds] = useState<ReturnType<
    typeof mapScreenBounds2D
  > | null>(null);
  /** Enlarges cars and names on a small map, so that they keep their size on the screen. */
  const [markerScale, setMarkerScale] = useState(1);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new viewBox needs its screen transform measured after layout.
  useLayoutEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const measure = () => {
      const matrix = svg.getScreenCTM();
      if (!matrix) return;
      setMarkerScale(Math.min(3, Math.max(1, 1 / (Math.hypot(matrix.a, matrix.b) || 1))));
      const next = mapScreenBounds2D(matrix, window.innerWidth, window.innerHeight);
      if (next)
        setMapVisibleBounds((previous) =>
          previous &&
          Object.keys(next).every(
            (key) =>
              Math.abs(next[key as keyof typeof next] - previous[key as keyof typeof next]) < 0.01,
          )
            ? previous
            : next,
        );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(svg);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, { passive: true });
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure);
    };
  }, [bounds]);
  const pitD = useMemo(
    () =>
      scaledPit
        .map((point, index) => `${index ? "L" : "M"}${point.x.toFixed(2)},${point.y.toFixed(2)}`)
        .join(" "),
    [scaledPit],
  );
  const pathD = useMemo(() => trackPathD(scaledTrack), [scaledTrack]);
  const activeDriver = focusedDriver ?? hoveredDriver ?? selectedDrivers[0];
  const entries = Object.entries(driverStates)
    .filter(
      ([, state]) =>
        state.position && Number.isFinite(state.position.x) && Number.isFinite(state.position.y),
    )
    .map(([key, state]) => {
      const driverNumber = Number(key);
      return {
        driverNumber,
        state,
        point: toPoint2D(state.position ?? { x: 0, y: 0, z: 0 }),
        name: driverNames[driverNumber] ?? `#${driverNumber}`,
        fullName:
          driverFullNames?.[driverNumber] ?? driverNames[driverNumber] ?? `Driver ${driverNumber}`,
        selected: selectedDrivers.includes(driverNumber),
      };
    })
    .sort(
      (a, b) =>
        Number(a.driverNumber === activeDriver) - Number(b.driverNumber === activeDriver) ||
        a.driverNumber - b.driverNumber,
    );
  const active = entries.find((entry) => entry.driverNumber === activeDriver);
  const labelText = active
    ? `P${active.state.racePosition ?? "–"} ${active.fullName} · ${driverTeams[active.driverNumber]?.name ?? ""}${locationNote(active.state.locationStatus) ? ` · ${locationNote(active.state.locationStatus)}` : ""}`
    : "";
  const labelWidth = Math.min(
    Math.max(labelText.length * 6.5 + 24, 110),
    Math.max(bounds.width, 200),
  );
  const labelScale = Math.min(markerScale, Math.max(1, bounds.width / labelWidth));
  const labelHalf = (labelWidth / 2) * labelScale;
  const labelX = active
    ? Math.max(
        bounds.minX - VIEWBOX_PADDING + labelHalf + 8,
        Math.min(bounds.maxX + VIEWBOX_PADDING - labelHalf - 8, active.point.x),
      )
    : 0;
  const labelY = active
    ? Math.max(bounds.minY - VIEWBOX_PADDING + 20 * labelScale, active.point.y - 43 * labelScale)
    : 0;

  /** Where each shown caption starts, from the middle of its dot. */
  const captions = new Map<number, 9 | -58>();
  const occupied = active
    ? [
        {
          x: labelX - labelHalf,
          y: labelY - 14 * labelScale,
          width: labelHalf * 2,
          height: 28 * labelScale,
        },
      ]
    : [];
  // ponytail: at most 20 cars; a caption goes right or left of its dot, or away when both sides are taken.
  for (const entry of [...entries].sort(
    (a, b) =>
      Number(b.driverNumber === activeDriver) - Number(a.driverNumber === activeDriver) ||
      Number(b.selected) - Number(a.selected) ||
      (a.state.racePosition ?? 99) - (b.state.racePosition ?? 99),
  )) {
    for (const side of [9, -58] as const) {
      const box = {
        x: entry.point.x + side * markerScale,
        y: entry.point.y - 10 * markerScale,
        width: 49 * markerScale,
        height: 20 * markerScale,
      };
      if (
        box.x < bounds.minX - VIEWBOX_PADDING ||
        box.x + box.width > bounds.maxX + VIEWBOX_PADDING ||
        occupied.some(
          (other) =>
            box.x < other.x + other.width + 3 &&
            box.x + box.width + 3 > other.x &&
            box.y < other.y + other.height + 3 &&
            box.y + box.height + 3 > other.y,
        ) ||
        entries.some(
          (other) =>
            other !== entry &&
            Math.abs(other.point.y - entry.point.y) < 15 * markerScale &&
            other.point.x > box.x - 7 * markerScale &&
            other.point.x < box.x + box.width + 7 * markerScale,
        )
      )
        continue;
      occupied.push(box);
      captions.set(entry.driverNumber, side);
      break;
    }
  }

  const viewBox = `${bounds.minX - VIEWBOX_PADDING} ${bounds.minY - VIEWBOX_PADDING} ${Math.max(bounds.width, 1) + VIEWBOX_PADDING * 2} ${Math.max(bounds.height, 1) + VIEWBOX_PADDING * 2}`;

  return (
    <div className={`relative ${className ?? ""}`}>
      {/* Thousands of shapes: kept out of the inert layer, which restyles all it contains, and on a
          layer of their own, so that moving cars do not repaint them. */}
      {surroundings && (
        <svg
          style={{ overflow: "visible" }}
          className="pointer-events-none absolute inset-0 h-full w-full will-change-transform"
          viewBox={viewBox}
          preserveAspectRatio="xMidYMid meet"
          aria-hidden="true"
        >
          <MapBackdrop surroundings={surroundings} bounds={mapVisibleBounds ?? bounds} />
        </svg>
      )}
      <div className="replay-flat relative h-full w-full" inert={inert} aria-hidden={inert}>
        {/* biome-ignore lint/a11y/useSemanticElements: SVG group preserves interactive driver markers in the accessibility tree */}
        <svg
          ref={svgRef}
          style={{ overflow: "visible" }}
          className="h-full w-full"
          viewBox={viewBox}
          preserveAspectRatio="xMidYMid meet"
          aria-label="F1 circuit and driver positions"
          role="group"
        >
          <title>F1 circuit and driver positions</title>
          <desc>Focus a driver marker to show the full driver name, position, and team.</desc>
          <TrackBase pathD={pathD} pitD={pitD} />
          {entries.map((entry) => (
            // biome-ignore lint/a11y/useSemanticElements: SVG has no native button; keyboard activation and focus are provided
            <g
              key={entry.driverNumber}
              transform={`translate(${entry.point.x}, ${entry.point.y}) scale(${markerScale})`}
              tabIndex={0}
              role="button"
              onClick={() => setFocusedDriver(entry.driverNumber)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  setFocusedDriver(entry.driverNumber);
                }
              }}
              aria-label={`Position ${entry.state.racePosition ?? "unknown"}, ${entry.fullName}, ${driverTeams[entry.driverNumber]?.name ?? ""}${locationNote(entry.state.locationStatus) ? `, ${locationNote(entry.state.locationStatus).toLowerCase()}` : ""}`}
              onFocus={() => setFocusedDriver(entry.driverNumber)}
              onBlur={() => setFocusedDriver(null)}
              onMouseEnter={() => setHoveredDriver(entry.driverNumber)}
              onMouseLeave={() => setHoveredDriver(null)}
              style={{ outline: "none" }}
            >
              <title>{`${entry.fullName}${locationNote(entry.state.locationStatus) ? ` · ${locationNote(entry.state.locationStatus)}` : ""}`}</title>
              <circle
                r={entry.selected || entry.driverNumber === focusedDriver ? 9 : 7}
                fill={entry.state.color}
                stroke={entry.driverNumber === activeDriver ? "#fff" : "#0c111a"}
                strokeWidth="2"
                strokeDasharray={entry.state.locationStatus === "stale" ? "3 2" : undefined}
              />
              {captions.has(entry.driverNumber) && (
                <g
                  data-track-caption={entry.driverNumber}
                  transform={`translate(${captions.get(entry.driverNumber)}, 0)`}
                >
                  <rect
                    y="-10"
                    width="49"
                    height="20"
                    fill="#0b0e12"
                    fillOpacity="0.92"
                    stroke={
                      entry.selected || entry.driverNumber === activeDriver
                        ? entry.state.color
                        : "none"
                    }
                  />
                  <text
                    x="24.5"
                    y="3.5"
                    fill="#f8fafc"
                    fontSize="10"
                    fontWeight="650"
                    textAnchor="middle"
                    fontFamily="'Saira', 'Segoe UI', sans-serif"
                    pointerEvents="none"
                  >
                    {entry.state.racePosition ?? "–"} {entry.name.slice(0, 3)}
                  </text>
                </g>
              )}
            </g>
          ))}
          {active && (
            <g pointerEvents="none" data-track-detail={active.driverNumber}>
              <line
                x1={active.point.x}
                y1={active.point.y - 9 * markerScale}
                x2={labelX}
                y2={labelY + 14 * labelScale}
                stroke={active.state.color}
                strokeWidth={1.5 * labelScale}
              />
              <g transform={`translate(${labelX}, ${labelY}) scale(${labelScale})`}>
                <rect
                  x={-labelWidth / 2}
                  y="-14"
                  width={labelWidth}
                  height="28"
                  fill="#0b0e12"
                  stroke={active.state.color}
                  strokeWidth="1.5"
                />
                <text
                  y="4"
                  fill="#fff"
                  fontSize="11"
                  fontWeight="600"
                  textAnchor="middle"
                  fontFamily="'Saira', 'Segoe UI', sans-serif"
                >
                  {labelText}
                </text>
              </g>
            </g>
          )}
        </svg>
      </div>
    </div>
  );
};
