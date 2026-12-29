import { motion } from "framer-motion";
import { memo, useEffect, useMemo, useState } from "react";
import type { ArchiveManifest } from "../../archive/types";
import { TeamChip } from "../../shared";
import type { CarTelemetryState } from "../hooks/useCarTelemetryData";
import {
  clamp,
  computeSessionStats,
  findNearestSample,
  formatGear,
  formatInt,
  isDrsOn,
  normalizeBrakePercent,
} from "../services/carTelemetry.service";
import type { CarTelemetryPayload, CarTelemetrySample } from "../types/carTelemetry.types";
import type { OpenF1Overtake } from "../types/openf1.types";
import type { DriverRenderState, TelemetryRow } from "../types/replay.types";
import { getCompoundBadge, getCompoundLabel } from "../utils/format.util";

type TelemetryPanelProps = {
  title: string;
  rows: TelemetryRow[];
  driverStates: Record<number, DriverRenderState>;
  activeOvertakes?: OpenF1Overtake[];
  isLoading?: boolean;
  currentTimeMs?: number;
  archiveManifest?: ArchiveManifest | null;
  autoEnable?: boolean;
  /** Asked when the shortcut is used: while 2D and 3D cross-fade, both have a panel. */
  isShown?: () => boolean;
  telemetry: CarTelemetryState;
};

type OvertakeRole = "overtaking" | "overtaken" | null;
type SessionStats = ReturnType<typeof computeSessionStats>;

const SKELETON_ROWS = Array.from({ length: 12 }, (_, index) => `skeleton-${index + 1}`);

export const hasCarTelemetryPayload = (
  payload: CarTelemetryPayload | null,
): payload is CarTelemetryPayload =>
  Boolean(payload && Object.values(payload.byDriver).some((samples) => samples.length > 0));

export const shouldShowTelemetryLoadingNotice = ({
  hasTelemetryData,
  telemetryEnabled,
  telemetryLoading,
  telemetryError,
}: {
  hasTelemetryData: boolean;
  telemetryEnabled: boolean;
  telemetryLoading: boolean;
  telemetryError: string | null;
}) => telemetryLoading && !telemetryError && (!hasTelemetryData || telemetryEnabled);

const Reading = ({
  label,
  value,
  percent,
  bar = "",
}: {
  label: string;
  value: string;
  percent?: number;
  bar?: string;
}) => (
  <div>
    <dt>{label}</dt>
    <dd>{value}</dd>
    {percent !== undefined && (
      <dd aria-hidden="true">
        <i className={bar} style={{ transform: `scaleX(${clamp(percent, 0, 100) / 100})` }} />
      </dd>
    )}
  </div>
);

const CarReadings = ({
  sample,
  stats,
}: {
  sample: CarTelemetrySample | null;
  stats: SessionStats | null;
}) => {
  const { speed = null, gear = null, rpm = null, throttle = null, brake = null } = sample ?? {};
  const drs = sample?.drs ?? null;
  const brakePercent = brake === null ? 0 : normalizeBrakePercent(brake);
  return (
    <dl className="replay-car">
      <Reading
        label="Speed"
        value={speed === null ? "–" : `${formatInt(speed)} km/h`}
        percent={((speed ?? 0) / Math.max(1, stats?.speedMaxSession ?? 300)) * 100}
      />
      <Reading
        label="RPM"
        value={rpm === null ? "–" : formatInt(rpm)}
        percent={((rpm ?? 0) / Math.max(1, stats?.rpmMaxSession ?? 12000)) * 100}
      />
      <Reading
        label="Throttle"
        value={throttle === null ? "–" : `${formatInt(clamp(throttle, 0, 100))}%`}
        percent={throttle ?? 0}
        bar="is-throttle"
      />
      <Reading
        label="Brake"
        value={brake === null ? "–" : brakePercent > 0 ? "On" : "Off"}
        percent={brakePercent}
        bar="is-brake"
      />
      <Reading label="Gear" value={gear === null ? "–" : formatGear(gear)} />
      <Reading label="DRS" value={drs === null ? "–" : isDrsOn(drs) ? "Open" : "Closed"} />
    </dl>
  );
};

const DriverRow = memo(
  ({
    row,
    colour,
    overtakeRole,
    readings,
    sample,
    stats,
  }: {
    row: TelemetryRow;
    colour: string;
    overtakeRole: OvertakeRole;
    readings: boolean;
    sample: CarTelemetrySample | null;
    stats: SessionStats | null;
  }) => (
    // Rows are measured only when a position changes; measuring on every update is slow on phones.
    <motion.div
      layout="position"
      layoutDependency={row.position}
      initial={false}
      transition={{ type: "spring", stiffness: 400, damping: 30, mass: 0.8 }}
      className="replay-driver"
    >
      <div className="replay-driver-main">
        <b>{row.position ?? "–"}</b>
        <span className="replay-face">
          {row.headshotUrl ? (
            <img src={row.headshotUrl} alt="" loading="lazy" decoding="async" />
          ) : (
            row.driverAcronym || row.driverNumber
          )}
        </span>
        <span className="min-w-0">
          <span className="replay-name">
            <TeamChip colour={colour} />
            <span>{row.driverName}</span>
          </span>
          <span className={overtakeRole ? `replay-team is-${overtakeRole}` : "replay-team"}>
            {overtakeRole === "overtaking"
              ? "Overtaking"
              : overtakeRole === "overtaken"
                ? "Being overtaken"
                : row.teamName}
          </span>
        </span>
        <span
          className="replay-tyre"
          data-compound={getCompoundBadge(row.compound)}
          title={`${getCompoundLabel(row.compound)} tyres`}
        >
          {getCompoundBadge(row.compound)}
        </span>
        <span title="Lap">{row.lap ?? "–"}</span>
      </div>
      {readings && <CarReadings sample={sample} stats={stats} />}
    </motion.div>
  ),
  (prev, next) =>
    prev.colour === next.colour &&
    prev.overtakeRole === next.overtakeRole &&
    prev.readings === next.readings &&
    prev.sample === next.sample &&
    prev.stats === next.stats &&
    // Rows are built anew for every frame, mostly with the same content.
    Object.entries(prev.row).every(([key, value]) => next.row[key as keyof TelemetryRow] === value),
);

const storedTelemetry = () => {
  try {
    return localStorage.getItem("f1.telemetry.enabled") === "true";
  } catch {
    return false;
  }
};

export const TelemetryPanel = ({
  title,
  rows,
  driverStates,
  activeOvertakes = [],
  isLoading = false,
  currentTimeMs = 0,
  archiveManifest = null,
  autoEnable = false,
  isShown,
  telemetry,
}: TelemetryPanelProps) => {
  const overtakeRoleMap = useMemo(() => {
    const map = new Map<number, OvertakeRole>();
    for (const ot of activeOvertakes) {
      map.set(ot.overtaking_driver_number, "overtaking");
      map.set(ot.overtaken_driver_number, "overtaken");
    }
    return map;
  }, [activeOvertakes]);

  const [telemetryEnabled, setTelemetryEnabled] = useState(() => autoEnable || storedTelemetry());
  const toggleTelemetry = () => {
    const next = !telemetryEnabled;
    setTelemetryEnabled(next);
    try {
      localStorage.setItem("f1.telemetry.enabled", String(next));
    } catch {
      // Without storage the choice lasts until the page is closed.
    }
  };
  useEffect(() => {
    const handleKeyboardToggle = () => {
      if (isShown?.() !== false) toggleTelemetry();
    };
    window.addEventListener("f1:toggle-telemetry", handleKeyboardToggle);
    return () => window.removeEventListener("f1:toggle-telemetry", handleKeyboardToggle);
  });

  const { payload } = telemetry;
  const hasTelemetryData = useMemo(() => hasCarTelemetryPayload(payload), [payload]);
  const readings = telemetryEnabled && hasTelemetryData;
  const stats = useMemo(() => (payload ? computeSessionStats(payload) : null), [payload]);

  return (
    <div className="replay-list">
      <div className="replay-list-head">
        <h2>{title}</h2>
        {Boolean(archiveManifest?.car?.chunks.length) && (
          <button
            type="button"
            role="switch"
            aria-checked={telemetryEnabled}
            onClick={toggleTelemetry}
            className="site-switch"
          >
            Telemetry
          </button>
        )}
      </div>
      {telemetryEnabled && telemetry.error && (
        <p role="alert">Telemetry could not load: {telemetry.error}</p>
      )}
      {shouldShowTelemetryLoadingNotice({
        hasTelemetryData,
        telemetryEnabled,
        telemetryLoading: telemetry.loading,
        telemetryError: telemetry.error,
      }) && <output className="site-muted">Loading telemetry</output>}
      <div className="replay-scroll">
        {rows.map((row) => (
          <DriverRow
            key={row.driverNumber}
            row={row}
            colour={driverStates[row.driverNumber]?.color ?? "#7d868f"}
            overtakeRole={overtakeRoleMap.get(row.driverNumber) ?? null}
            readings={readings}
            sample={
              readings
                ? findNearestSample(payload?.byDriver[row.driverNumber] ?? [], currentTimeMs)
                : null
            }
            stats={readings ? stats : null}
          />
        ))}
        {rows.length === 0 &&
          (isLoading ? (
            SKELETON_ROWS.map((key) => <span key={key} className="site-skeleton my-2 h-9" />)
          ) : (
            <p className="site-muted">No driver data for this session.</p>
          ))}
      </div>
    </div>
  );
};
