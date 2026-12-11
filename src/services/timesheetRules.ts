/**
 * Timesheet policy in one place (design-refs/performance-redesign-notes-F.md in the UI repo). Pure functions only.
 *
 * Organisation time zone: Africa/Harare (UTC+2, no daylight saving). It is a constant on purpose, so local, DEV and
 * production put the same moment on the same day and in the same week. Weeks run Monday to Sunday and are keyed by the
 * Sunday ("week ending").
 */
export const ORG_TIME_ZONE = "Africa/Harare";
export const EXPECTED_WEEKLY_HOURS = 40;
export const EXPECTED_DAILY_HOURS = 8;
export const EDITABLE_STATUSES = ["DRAFT", "RETURNED", "CLARIFICATION"];
export const isEditableStatus = (s: any) => !s || s === "NOT_STARTED" || EDITABLE_STATUSES.includes(String(s));
export const STATUS_LABEL: Record<string, string> = { NOT_STARTED: "Draft", DRAFT: "Draft", SUBMITTED: "Submitted", APPROVED: "Approved", RETURNED: "Rejected", CLARIFICATION: "Needs clarification" };

const ZONE_PARTS = new Intl.DateTimeFormat("en-CA", { timeZone: ORG_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
export const orgDay = (at: Date | string | number = new Date()) => ZONE_PARTS.format(new Date(at));
export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
export const weekEndingOf = (day: string) => addDays(day, (7 - new Date(`${day}T00:00:00Z`).getUTCDay()) % 7);
export const weekDays = (weekEnding: string) => [6, 5, 4, 3, 2, 1, 0].map((n) => addDays(weekEnding, -n));
export const round2 = (v: number) => Math.round(v * 100) / 100;
export const isQuarterHour = (h: number) => Math.abs(h * 4 - Math.round(h * 4)) < 1e-9;

/** The moment the organisation's next day starts after `at`. */
function nextOrgMidnight(at: number) {
  const day = addDays(orgDay(at), 1);
  const guess = Date.parse(`${day}T00:00:00Z`);
  // offset of the zone at that moment, read back from the zone itself
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: ORG_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(guess));
  const offset = Number(parts.find((p) => p.type === "hour")!.value) * 60 + Number(parts.find((p) => p.type === "minute")!.value);
  return guess - offset * 60000;
}

/** A timer run split at the organisation's midnights, so each day (and week) gets its own part. Minutes are rounded up, at least 1. */
export function splitTimer(startedAt: Date, stoppedAt: Date): Array<{ date: string; minutes: number; startedAt: Date }> {
  const end = Math.max(+stoppedAt, +startedAt + 1);
  const out: Array<{ date: string; minutes: number; startedAt: Date }> = [];
  let from = +startedAt;
  while (from < end) {
    const to = Math.min(end, nextOrgMidnight(from));
    const minutes = Math.ceil((to - from) / 60000);
    if (minutes > 0) out.push({ date: orgDay(from), minutes, startedAt: new Date(from) });
    from = to;
  }
  return out.length ? out : [{ date: orgDay(startedAt), minutes: 1, startedAt }];
}

/** Validation of an hour value typed by a person (grid cell or entry dialog). Returns the problem, or null. */
export function manualHoursProblem(hours: any, allowZero = false): string | null {
  const n = Number(hours);
  if (hours === "" || hours == null || !Number.isFinite(n)) return "Enter the hours as a number.";
  if (n < 0 || (!allowZero && n === 0)) return "Hours must be more than 0.";
  if (n > 24) return "Hours cannot be more than 24.";
  if (!isQuarterHour(n)) return "Hours are recorded in quarter hours (0.25, 0.5, 0.75).";
  return null;
}

export type Line = { date: string; hours: number; goalLinked: boolean; billable?: boolean; source: string; startedAt?: string | null; projectId?: string | null; taskId?: string | null };

export function totalsOf(lines: Line[], weekEnding: string, expected = EXPECTED_WEEKLY_HOURS) {
  const logged = round2(lines.reduce((a, l) => a + l.hours, 0));
  return {
    logged,
    goalLinked: round2(lines.filter((l) => l.goalLinked || l.billable).reduce((a, l) => a + l.hours, 0)),
    overtime: round2(Math.max(0, logged - expected)),
    expected,
    utilisationPct: Math.round((logged / expected) * 100),
    byDay: weekDays(weekEnding).map((d) => round2(lines.filter((l) => l.date === d).reduce((a, l) => a + l.hours, 0)))
  };
}

export function overlappingTimers(lines: Line[]) {
  const spans = lines.filter((l) => l.source === "Timer" && l.startedAt).map((l) => ({ from: +new Date(l.startedAt as string), to: +new Date(l.startedAt as string) + l.hours * 3600000 })).sort((a, b) => a.from - b.from);
  // a minute of tolerance: timer minutes are rounded up
  return spans.some((s, i) => i > 0 && s.from < spans[i - 1].to - 60000);
}

/** The submission checks. `blocking` ones stop the submission; the expected-hours one asks for a recorded reason. */
export function submissionChecks(lines: Line[], weekEnding: string, o: { timerRunning?: boolean; today?: string; expected?: number } = {}) {
  const t = totalsOf(lines, weekEnding, o.expected);
  const days = weekDays(weekEnding);
  const today = o.today || orgDay();
  const due = days.slice(0, 5).filter((d) => d <= today);
  const missing = due.filter((d) => !t.byDay[days.indexOf(d)]);
  const over = t.byDay.some((h) => h > 24);
  const overlap = overlappingTimers(lines);
  const future = lines.some((l) => l.date > today);
  return [
    { id: "days", label: "Daily totals captured", ok: lines.length > 0 && !missing.length && !over && !future, blocking: !lines.length || over || future, detail: !lines.length ? "No time is recorded for this week." : over ? "A day holds more than 24 hours." : future ? "Time is recorded for a future day." : missing.length ? `${missing.length} working day${missing.length === 1 ? " has" : "s have"} no time.` : "Every working day to date has time." },
    { id: "overlap", label: "No overlapping timer entries", ok: !overlap && !o.timerRunning, blocking: overlap || !!o.timerRunning, detail: o.timerRunning ? "Stop the running timer first." : overlap ? "Two timer entries cover the same time." : "Timer entries do not overlap." },
    { id: "goal", label: "Goal-linked work recorded", ok: lines.some((l) => l.goalLinked), blocking: false, detail: "At least one line is on work tied to a goal." },
    { id: "hours", label: "Expected weekly hours", ok: t.logged >= t.expected, blocking: false, detail: t.logged >= t.expected ? `${t.logged}h of ${t.expected}h.` : `${round2(t.expected - t.logged)}h short of ${t.expected}h; a reason is needed to submit.` }
  ];
}
