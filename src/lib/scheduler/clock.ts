/**
 * @module scheduler/clock
 * The scheduler's time base: IST (UTC+05:30) wall-clock parts for any epoch
 * (istParts), human-readable labels (istLabel), the pollution peak windows
 * this app is built around (PEAK_WINDOWS) and pure window membership
 * (inWindows). All pure — servers run in UTC, jobs are defined in IST.
 */

/* ------------------------------------------------------------ IST clock */

/** India Standard Time = UTC+05:30. */
export const IST_OFFSET_MIN = 330

export interface IstParts {
  /** 0-23 IST */
  hour: number
  /** 0-59 IST */
  minute: number
  /** 0 = Sunday … 6 = Saturday (IST) */
  weekday: number
  /** minutes since IST midnight (0-1439) */
  minuteOfDay: number
  /** calendar date in IST, "YYYY-MM-DD" */
  dateISO: string
}

/** Convert any epoch (ms) into India wall-clock parts. Pure. */
export function istParts(now: number = Date.now()): IstParts {
  const d = new Date(now + IST_OFFSET_MIN * 60_000)
  return {
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    weekday: d.getUTCDay(),
    minuteOfDay: d.getUTCHours() * 60 + d.getUTCMinutes(),
    dateISO: d.toISOString().slice(0, 10),
  }
}

/** "HH:MM" IST label for logs and health reports. */
export function istLabel(now: number = Date.now()): string {
  const t = istParts(now)
  return `${t.dateISO} ${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')} IST`
}

/* ------------------------------------------------------------ windows */

export interface Window {
  /** inclusive IST minute-of-day */
  start: number
  /** exclusive IST minute-of-day */
  end: number
}

/** The pollution peaks this app is built around: morning smog + evening rush. */
export const PEAK_WINDOWS: Window[] = [
  { start: 330, end: 630 }, // 05:30-10:30 IST
  { start: 960, end: 1290 }, // 16:00-21:30 IST
]

export const SUNDAY_DIGEST_MINUTE = 540 // 09:00 IST

/** Is `minuteOfDay` inside any window? Start inclusive, end exclusive. Pure. */
export function inWindows(minuteOfDay: number, windows: Window[]): boolean {
  return windows.some((w) => minuteOfDay >= w.start && minuteOfDay < w.end)
}
