import type { PodiumEntry } from "../types/home.types";

const dayFormatter = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
});
const shortDayFormatter = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const timeFormatter = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const whenFormatter = new Intl.DateTimeFormat("en-GB", {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
const format = (formatter: Intl.DateTimeFormat, value: string) => {
  const time = Date.parse(value);
  return Number.isFinite(time) ? formatter.format(time) : "Date to be confirmed";
};

export const toDay = (value: string) => format(dayFormatter, value);
export const toShortDay = (value: string) => format(shortDayFormatter, value);
/** Day in the site's order, time as the visitor writes it. */
export const toDayAndTime = (value: string) =>
  Number.isFinite(Date.parse(value))
    ? `${toDay(value)}, ${format(timeFormatter, value)}`
    : toDay(value);
export const toWhen = (value: string) => format(whenFormatter, value);

export const toCountdown = (value: string, nowMs: number) => {
  const minutes = Math.max(0, Math.floor((Date.parse(value) - nowMs) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  return days ? `${days}d ${hours}h` : `${hours}h ${minutes % 60}m`;
};

/** "Andrea Kimi Antonelli" is Antonelli, "Nyck de Vries" is de Vries. */
export const toSurname = ({ name }: Pick<PodiumEntry, "name">) => {
  const words = name.split(" ");
  const particle = words.findIndex((word, index) => index > 0 && /^(de|van|von|di)$/i.test(word));
  return words.slice(particle > 0 ? particle : -1).join(" ");
};
