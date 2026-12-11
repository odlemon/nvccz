/**
 * Pure rules of the KPI Management configuration dialog (no database access), shared by the registry service and its tests.
 *
 * Warning / critical thresholds are typed in the KPI's own unit. The columns amber_threshold / red_threshold keep their existing
 * meaning (attainment %), so the typed values are converted into them and also kept in performanceMetadata.
 *   higher is better  attainment = actual / target     critical < warning < target
 *   lower is better   attainment = target / actual     target < warning < critical
 *   target band       warning / critical are distances from the target; 0 < warning < critical
 */
export type KpiDirection = "higher" | "lower" | "band";
export type KpiFieldError = { field: string; message: string };

const num = (v: any): number | null => (v === null || v === undefined || String(v).trim() === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const r4 = (n: number) => Math.round(n * 10000) / 10000;

export const directionOf = (k: any): KpiDirection => (k?.performanceMetadata?.direction === "band" ? "band" : k?.isReverseKpi ? "lower" : "higher");

/** Attainment % thresholds (the stored columns) for thresholds typed in the KPI unit; null where they cannot be derived. */
export function attainmentThresholds(direction: KpiDirection, target: number | null, warning: number | null, critical: number | null) {
  const one = (v: number | null) => {
    if (v == null || target == null || !(target > 0)) return null;
    if (direction === "higher") return r4((v / target) * 100);
    if (direction === "lower") return v > 0 ? r4((target / v) * 100) : null;
    return r4(Math.max(0, 100 - (v / target) * 100));
  };
  return { amber: one(warning), red: one(critical) };
}

export function thresholdErrors(direction: KpiDirection, target: number | null, warning: number | null, critical: number | null): KpiFieldError[] {
  const e: KpiFieldError[] = [];
  if (warning == null || critical == null) return e;
  if (direction === "band") {
    if (!(warning > 0)) e.push({ field: "warningValue", message: "For a target band the warning threshold is the allowed distance from the target and must be above 0." });
    if (!(critical > warning)) e.push({ field: "criticalValue", message: "For a target band the critical distance must be larger than the warning distance." });
    return e;
  }
  if (target == null) return e;
  if (direction === "higher") {
    if (!(warning < target)) e.push({ field: "warningValue", message: "Higher is better: the warning threshold must be below the target." });
    if (!(critical < warning)) e.push({ field: "criticalValue", message: "Higher is better: the critical threshold must be below the warning threshold." });
  } else {
    if (!(warning > target)) e.push({ field: "warningValue", message: "Lower is better: the warning threshold must be above the target." });
    if (!(critical > warning)) e.push({ field: "criticalValue", message: "Lower is better: the critical threshold must be above the warning threshold." });
  }
  return e;
}

/**
 * The thresholds in the KPI unit. The typed values are used while they still agree with the stored columns; if another screen
 * changed the columns since, they are converted back from the columns. Null when nothing is recorded.
 */
export function thresholdValues(k: any): { warning: number | null; critical: number | null } {
  const md = k?.performanceMetadata || {};
  const dir = directionOf(k);
  const target = num(k?.targetValue);
  const derived = attainmentThresholds(dir, target, num(md.warningValue), num(md.criticalValue));
  const back = (typed: any, d: number | null, column: any) => {
    const col = num(column);
    const t = num(typed);
    if (t != null && (col == null || (d != null && Math.abs(d - col) < 0.001))) return t;
    if (col == null || target == null || !(target > 0)) return null;
    if (dir === "higher") return r4((target * col) / 100);
    if (dir === "lower") return col > 0 ? r4((target * 100) / col) : null;
    return r4((target * (100 - col)) / 100);
  };
  return { warning: back(md.warningValue, derived.amber, k?.amberThreshold), critical: back(md.criticalValue, derived.red, k?.redThreshold) };
}

/** Switched off for new use: deactivated or retired. `isActive` is not a signal: goal sync clears it on any approved KPI that no goal uses yet. */
export const isSwitchedOff = (k: any) => !!k?.performanceMetadata?.deactivated || k?.approvalStatus === "retired";

/** CODE-COPY, then CODE-COPY-2, -3 ...; never longer than the 80-character column. */
export function nextCopyCode(code: string, taken: Set<string>): string {
  const base = String(code || "KPI").toUpperCase();
  for (let i = 1; i < 1000; i++) {
    const suffix = i === 1 ? "-COPY" : `-COPY-${i}`;
    const candidate = base.slice(0, 80 - suffix.length) + suffix;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error("No free copy code is left for this KPI.");
}

/** The required fields of the configuration dialog, all problems at once. */
export function configErrors(input: any): KpiFieldError[] {
  const md = input?.performanceMetadata || {};
  const e: KpiFieldError[] = [];
  const has = (v: any) => v !== undefined && v !== null && String(v).trim() !== "";
  const need = (ok: boolean, field: string, message: string) => { if (!ok) e.push({ field, message }); };
  need(has(input.code), "code", "Code is required.");
  need(has(input.name), "name", "KPI name is required.");
  need(has(input.pillarId), "pillarId", "Choose the balanced scorecard perspective.");
  need(has(md.linkedObjectiveId), "linkedObjectiveId", "Choose the company goal this KPI supports.");
  need(has(input.description), "description", "Definition is required.");
  need(num(input.targetValue) != null, "targetValue", "Target is required and must be a number.");
  need(num(input.warningValue) != null, "warningValue", "Warning threshold is required and must be a number.");
  need(num(input.criticalValue) != null, "criticalValue", "Critical threshold is required and must be a number.");
  need(md.calculationMethod !== "Custom formula" || has(md.formula), "formula", "A custom formula needs its formula specification.");
  need(md.rounding === undefined || md.rounding === "" || [0, 1, 2, 3].includes(Number(md.rounding)), "rounding", "Decimal places must be 0 to 3.");
  const dir: KpiDirection = ["higher", "lower", "band"].includes(input.direction) ? input.direction : "higher";
  e.push(...thresholdErrors(dir, num(input.targetValue), num(input.warningValue), num(input.criticalValue)));
  return e;
}

/** Turns the dialog body into the registry's own shape (direction, derived thresholds, metadata). Mutates and returns `input`. */
export function normaliseConfig(input: any, cur?: any) {
  const dir: KpiDirection = ["higher", "lower", "band"].includes(input.direction) ? input.direction : "higher";
  const target = num(input.targetValue);
  const warning = num(input.warningValue);
  const critical = num(input.criticalValue);
  const { amber, red } = attainmentThresholds(dir, target, warning, critical);
  input.targetType = dir === "lower" ? "MIN" : "MAX";
  input.amberThreshold = amber;
  input.redThreshold = red;
  const md: any = { ...(cur?.performanceMetadata || {}), ...(input.performanceMetadata || {}) };
  delete md.draft;
  md.direction = dir;
  md.warningValue = warning;
  md.criticalValue = critical;
  if (input.active !== undefined) md.deactivated = !input.active;
  if (target === 0 && !md.zeroTargetMethod) md.zeroTargetMethod = "absolute_threshold";
  input.performanceMetadata = md;
  return input;
}
