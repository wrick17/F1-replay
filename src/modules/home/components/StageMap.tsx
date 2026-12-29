import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { type Box, getCircuit, getMapUrl } from "./circuits";

type Layout = { width: number; height: number; clear: Box; foot: number };

/**
 * The circuit's 2D map behind the whole stage. The track itself is fitted into `clearRef`, the part
 * of the stage that no text covers.
 */
export const StageMap = ({
  circuitKey,
  colour,
  clearRef,
}: {
  circuitKey: number | null;
  colour: string;
  clearRef: RefObject<HTMLDivElement | null>;
}) => {
  const ref = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<Layout | null>(null);
  const [loadedKey, setLoadedKey] = useState<number | null>(null);

  useLayoutEffect(() => {
    const stage = ref.current;
    const clear = clearRef.current;
    if (!stage || !clear) return;
    const measure = () => {
      const outer = stage.getBoundingClientRect();
      const inner = clear.getBoundingClientRect();
      setLayout({
        width: outer.width,
        height: outer.height,
        clear: [inner.left - outer.left, inner.top - outer.top, inner.width, inner.height],
        foot: outer.bottom - inner.bottom,
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    observer.observe(clear);
    return () => observer.disconnect();
  }, [clearRef]);

  const circuit = getCircuit(circuitKey);
  if (!circuit || circuitKey === null || !layout) {
    return <div ref={ref} className="home-map" aria-hidden="true" />;
  }
  const [trackX, trackY, trackWidth, trackHeight] = circuit.viewBox;
  const [left, top, width, height] = layout.clear;
  const scale = Math.min(width / trackWidth, height / trackHeight);
  const viewBox = [
    trackX + trackWidth / 2 - (left + width / 2) / scale,
    trackY + trackHeight / 2 - (top + height / 2) / scale,
    layout.width / scale,
    layout.height / scale,
  ].join(" ");
  const line = Math.max(4, Math.min(7, height / 75)) / scale;
  return (
    <div
      ref={ref}
      className="home-map"
      aria-hidden="true"
      style={{ "--foot": `${layout.foot}px` } as React.CSSProperties}
    >
      {/* A layer of its own, so that drawing the track line does not redraw the map. */}
      {circuit.map && (
        <svg
          key={circuitKey}
          className={loadedKey === circuitKey ? "home-map-land is-loaded" : "home-map-land"}
          viewBox={viewBox}
          preserveAspectRatio="xMidYMid slice"
          aria-hidden="true"
        >
          <image
            href={getMapUrl(circuitKey)}
            x={circuit.map[0]}
            y={circuit.map[1]}
            width={circuit.map[2]}
            height={circuit.map[3]}
            onLoad={() => setLoadedKey(circuitKey)}
          />
        </svg>
      )}
      <svg viewBox={viewBox} preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        {!circuit.map && <path className="home-map-ground" d={circuit.d} strokeWidth={line * 16} />}
        <path className="home-map-bed" d={circuit.d} strokeWidth={line * 2.8} />
        <path
          key={`line-${circuitKey}`}
          className="home-map-line"
          d={circuit.d}
          pathLength={1}
          stroke={colour}
          strokeWidth={line}
        />
      </svg>
    </div>
  );
};
