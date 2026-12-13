export { cn } from "cn"

const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" })

/** `Dec 2`. */
export function formatShortDate(ms: number): string {
  return shortDate.format(ms)
}

/** `Dec 2, 2026, 14:05`: for a `title` beside a short or relative date. */
export function formatFullDate(ms: number): string {
  return fullDate.format(ms)
}

/** `5 minutes ago`, `yesterday`, `3 months ago`. */
export function formatRelative(ms: number, now = Date.now()): string {
  const seconds = Math.round((ms - now) / 1000)
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["week", 604_800],
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
  ]
  for (const [unit, size] of steps) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit)
  }
  return "just now"
}

/** The first letter of a name, for an avatar or workspace mark. */
export function initialOf(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase()
}

/** A list row's compact age: `now`, `5m`, `3h`, `4d`, then `Dec 2`. */
export function formatAge(ms: number, now = Date.now()): string {
  const minutes = Math.floor((now - ms) / 60_000)
  if (minutes < 1) return "now"
  if (minutes < 60) return `${minutes}m`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`
  if (minutes < 7 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}d`
  return shortDate.format(ms)
}
