import { ArrowUp, CloudRain } from "lucide-react";
import { memo } from "react";
import type { OpenF1Weather } from "../types/openf1.types";

type WeatherBadgeProps = {
  weather: OpenF1Weather | null;
  /** Time of day at the circuit, when the recording tells it. */
  localTime: string | null;
};

const COMPASS_DIRECTIONS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;

const degreesToCompass = (deg: number): string => {
  const index = Math.round((((deg % 360) + 360) % 360) / 45) % 8;
  return COMPASS_DIRECTIONS[index];
};

const known = (value: number, digits = 0) => (Number.isFinite(value) ? value.toFixed(digits) : "–");

export const WeatherBadge = memo(({ weather, localTime }: WeatherBadgeProps) => (
  <div className="replay-weather">
    {localTime && (
      <span>
        <b>{localTime}</b> local
      </span>
    )}
    {weather && (
      <>
        {weather.rainfall > 0 && (
          <span>
            <CloudRain size={16} aria-hidden="true" /> <b>Rain</b>
          </span>
        )}
        <span>
          Air <b>{known(weather.air_temperature)}°</b>
        </span>
        <span>
          Track <b>{known(weather.track_temperature)}°</b>
        </span>
        <span className="is-extra">
          Wind <b>{known(weather.wind_speed * 3.6)} km/h</b>
          {Number.isFinite(weather.wind_direction) && (
            <>
              <ArrowUp
                size={14}
                aria-hidden="true"
                style={{ transform: `rotate(${(weather.wind_direction + 180) % 360}deg)` }}
              />
              {degreesToCompass(weather.wind_direction)}
            </>
          )}
        </span>
        <span className="is-extra">
          Humidity <b>{known(weather.humidity)}%</b>
        </span>
      </>
    )}
  </div>
));
