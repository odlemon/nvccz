/** Departments & Business Units: the written definition behind every number (design-refs/performance-redesign-notes-C.md). */
export const CAPACITY_WEEKS = 4;
export const WEEK_HOURS = 40;
/** A final scorecard rating that rounds below "Met all agreed targets" (4 on the 6-point scale) puts a unit at risk. */
export const AT_RISK_RATING = 3.5;
/** Only more than a full week counts: a fully worked team is not at risk. */
export const AT_RISK_CAPACITY = 100;

const round1 = (v: number) => Math.round(v * 10) / 10;
const FINAL = new Set(["FINAL", "LOCKED"]);
export const isFinalScorecard = (status: any) => FINAL.has(String(status || "").toUpperCase());
export const isHiddenTestName = (name: any) => /^(AGENT-TEST|UAT\b|PERF UAT|TRAIN\b)|\bUAT-\d|\bPM-\d{2}-\d{3}/i.test(String(name || ""));
export const mean = (list: number[]) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
export const scorePct = (rating: number | null, scaleMax: number) => (rating == null || !scaleMax ? null : round1(Math.min(100, (rating / scaleMax) * 100)));

/** Cards of one unit (department cards and its people's). The department scorecard wins; otherwise the mean of each person's. */
export function unitRatings(cards: Array<{ scorecardType: string; status: string; finalScore: any; periodEnd: any; subjectUserId?: string | null }>) {
  const final = cards.filter((c) => isFinalScorecard(c.status) && c.finalScore != null).sort((a, b) => +new Date(b.periodEnd) - +new Date(a.periodEnd));
  const dept = final.filter((c) => c.scorecardType === "DEPARTMENT");
  if (dept.length) {
    const periods = [...new Set(dept.map((c) => +new Date(c.periodEnd)))];
    const at = (p?: number) => (p == null ? null : mean(dept.filter((c) => +new Date(c.periodEnd) === p).map((c) => Number(c.finalScore))));
    return { rating: at(periods[0]), previous: at(periods[1]), basis: "Latest final department scorecard" };
  }
  const per = new Map<string, number[]>();
  for (const c of final.filter((x) => x.scorecardType === "EMPLOYEE" && x.subjectUserId)) per.set(String(c.subjectUserId), [...(per.get(String(c.subjectUserId)) || []), Number(c.finalScore)]);
  const lists = [...per.values()];
  return { rating: mean(lists.map((l) => l[0])), previous: mean(lists.filter((l) => l.length > 1).map((l) => l[1])), basis: lists.length ? `Mean of ${lists.length} final employee scorecard(s)` : null };
}

/** Approved timesheet hours of the last 4 weeks against 40h for each person-week that has an approved timesheet. */
export function capacityOf(sheets: Array<{ userId: string; hours: number }>) {
  const per = new Map<string, { hours: number; weeks: number }>();
  for (const s of sheets) {
    const p = per.get(s.userId) || { hours: 0, weeks: 0 };
    per.set(s.userId, { hours: p.hours + s.hours, weeks: p.weeks + 1 });
  }
  const people = [...per.entries()].map(([userId, p]) => ({ userId, hours: round1(p.hours), weeks: p.weeks, pct: round1((p.hours / (p.weeks * WEEK_HOURS)) * 100) }));
  const weeks = people.reduce((a, p) => a + p.weeks, 0);
  return {
    pct: weeks ? round1((people.reduce((a, p) => a + p.hours, 0) / (weeks * WEEK_HOURS)) * 100) : null,
    people,
    overloaded: people.filter((p) => p.pct > 100).length
  };
}

export function unitStatus(m: { rating: number | null; capacityPct: number | null; overdueActions: number }) {
  const reasons: string[] = [];
  if (m.rating != null && m.rating < AT_RISK_RATING) reasons.push(`Scorecard rating ${round1(m.rating)} is below ${AT_RISK_RATING}`);
  if (m.capacityPct != null && m.capacityPct > AT_RISK_CAPACITY) reasons.push(`Capacity ${m.capacityPct}% is above ${AT_RISK_CAPACITY}%`);
  if (m.overdueActions) reasons.push(`${m.overdueActions} high or critical corrective action(s) overdue`);
  if (reasons.length) return { status: "At Risk", reasons };
  if (m.rating == null && m.capacityPct == null) return { status: "Not assessed", reasons: ["No final scorecard and no approved hours yet"] };
  return { status: "On Track", reasons: ["No at-risk condition applies"] };
}

/** True when making `parentId` the parent of `id` would close a loop. */
export function parentLoops(id: string, parentId: string, parents: Map<string, string | null>) {
  const seen = new Set<string>([id]);
  let cursor: string | null | undefined = parentId;
  while (cursor) {
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = parents.get(cursor);
  }
  return false;
}
