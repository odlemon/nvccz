// @ts-nocheck
/**
 * Server-side rules for the KPI definition (Goals & KPIs wizard): field validation with plain-English messages, the
 * `performanceMetadata` sub-schema, the option lists (with labels) the UI selects use, and the six-step wizard checks.
 * Messages never print raw enum lists; every select error says "Choose ... from the list".
 */
import { prisma } from "../utils/database";

export type FieldError = { field: string; message: string };

const opt = (pairs: [string, string][]) => pairs.map(([value, label]) => ({ value, label }));
export const OPTIONS = {
  types: opt([["percentage", "Percentage"], ["currency", "Currency"], ["count", "Count"], ["ratio", "Ratio"], ["score", "Score"], ["duration", "Duration"]]),
  scopes: opt([["organisation", "Organisation"], ["department", "Department"], ["individual", "Individual"]]),
  aggregations: opt([["period_end", "Period end value"], ["sum", "Sum"], ["average", "Average"], ["min", "Minimum"], ["max", "Maximum"], ["latest", "Latest value"], ["weighted_average", "Weighted average"]]),
  nullHandling: opt([["flag_missing", "Flag as missing"], ["treat_zero", "Treat as zero"], ["carry_forward", "Carry the last value forward"]]),
  refreshOptions: opt([["manual", "Manual"], ["hourly", "Hourly"], ["daily", "Daily"], ["weekly", "Weekly"]]),
  frequencies: opt([["daily", "Daily"], ["weekly", "Weekly"], ["monthly", "Monthly"], ["quarterly", "Quarterly"], ["semiannual", "Semi-annual"], ["annually", "Annually"]]),
  updateMethods: opt([["manual", "Manual entry"], ["workflow", "Workflow"], ["integrated", "Integrated"], ["csv_upload", "CSV upload"], ["calculated", "Calculated from child KPIs"]]),
  units: opt([["percent", "Percent (%)"], ["currency", "Currency ($)"], ["number", "Number"], ["days", "Days"], ["hours", "Hours"], ["score", "Score (pts)"]]),
  directions: opt([["MAX", "MAX: higher is better (Actual / Target)"], ["MIN", "MIN: lower is better (Target / Actual)"]]),
  zeroTargetMethods: opt([["manual_review", "Manual review"], ["absolute_threshold", "Absolute threshold"], ["binary_met", "Binary: met / not met"]]),
  approvalLevels: [{ value: 2, label: "Level 2: creator or owner submits, a separate approver signs off" }]
};
const values = (list: { value: any }[]) => list.map((x) => x.value);
const KNOWN_META = new Set(["measurementPeriod", "zeroTargetMethod", "monthlyTargets", "kpiType", "scope", "tags", "linkedObjectiveId", "calculationMethod", "aggregation", "formula", "rounding", "nullHandling", "sourceModule", "sourceField", "refresh", "approvalRequired", "transformation", "stretchTarget", "benchmark", "greenThreshold", "dataStewardId", "approverId", "backupOwnerId", "contributorIds", "draft", "category",
  // keys written by earlier imports; accepted as they are
  "measure", "dataSource",
  // KPI Management configuration
  "direction", "warningValue", "criticalValue", "evidenceType", "deactivated", "duplicatedFrom"]);
const USER_META = ["dataStewardId", "approverId", "backupOwnerId"];
const WIZARD_STEPS = ["Definition", "Calculation", "Data source", "Unit & rating bands", "Ownership", "Review"];
export { WIZARD_STEPS };

const isNum = (v: any) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
const str = (v: any) => (v == null ? "" : String(v).trim());

/**
 * Check the `performanceMetadata` object. Returns the cleaned object and pushes every problem onto `errors`.
 * Keys already stored on the KPI stay accepted; a key this API does not know is refused ("Unknown KPI setting 'x'.").
 */
export function normalizeMetadata(input: any, cur: any, errors: FieldError[]): any {
  if (input == null) return null;
  if (typeof input !== "object" || Array.isArray(input)) { errors.push({ field: "performanceMetadata", message: "KPI definition settings must be an object." }); return null; }
  if (JSON.stringify(input).length > 24000) { errors.push({ field: "performanceMetadata", message: "KPI definition settings are too large." }); return null; }
  const curKeys = new Set(Object.keys(cur && typeof cur === "object" && !Array.isArray(cur) ? cur : {}));
  const out: any = {};
  for (const [key, raw] of Object.entries(input)) {
    if (!KNOWN_META.has(key) && !curKeys.has(key)) { errors.push({ field: key, message: `Unknown KPI setting '${key}'.` }); continue; }
    const v = typeof raw === "string" ? raw.trim() : raw;
    if (v === "" || v === null || v === undefined) continue; // blank clears the setting
    const bad = (m: string) => errors.push({ field: key, message: m });
    switch (key) {
      case "kpiType": OPTIONS.types.some((o) => o.value === v) ? (out[key] = v) : bad("Choose a KPI type from the list."); break;
      case "scope": OPTIONS.scopes.some((o) => o.value === v) ? (out[key] = v) : bad("Choose a scope from the list."); break;
      case "aggregation": OPTIONS.aggregations.some((o) => o.value === v) ? (out[key] = v) : bad("Choose an aggregation from the list."); break;
      case "nullHandling": OPTIONS.nullHandling.some((o) => o.value === v) ? (out[key] = v) : bad("Choose how missing values are handled from the list."); break;
      case "refresh": OPTIONS.refreshOptions.some((o) => o.value === v) ? (out[key] = v) : bad("Choose a refresh frequency from the list."); break;
      case "tags": {
        if (!Array.isArray(v)) { bad("Tags must be a list."); break; }
        const tags = [...new Set(v.map((t) => str(t)).filter(Boolean))];
        if (tags.length > 10) bad("Use at most 10 tags.");
        else if (tags.some((t) => t.length > 32)) bad("Each tag must be 32 characters or fewer.");
        else out[key] = tags;
        break;
      }
      case "rounding": isNum(v) && Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 6 ? (out[key] = Number(v)) : bad("Rounding must be a whole number of decimal places from 0 to 6."); break;
      case "stretchTarget": case "greenThreshold": isNum(v) ? (out[key] = Number(v)) : bad(key === "stretchTarget" ? "The stretch target must be a number." : "The green threshold must be a number."); break;
      case "benchmark": isNum(v) ? (out[key] = Number(v)) : str(v).length <= 64 ? (out[key] = str(v)) : bad("The benchmark must be 64 characters or fewer."); break;
      case "approvalRequired": typeof v === "boolean" ? (out[key] = v) : bad("Approval required must be yes or no."); break;
      case "formula": case "transformation": str(v).length <= 2000 ? (out[key] = str(v)) : bad(`${key === "formula" ? "The formula" : "The transformation"} must be 2000 characters or fewer.`); break;
      case "calculationMethod": str(v).length <= 191 ? (out[key] = str(v)) : bad("The calculation method must be 191 characters or fewer."); break;
      case "sourceModule": str(v).length <= 64 ? (out[key] = str(v)) : bad("The source module must be 64 characters or fewer."); break;
      case "sourceField": str(v).length <= 128 ? (out[key] = str(v)) : bad("The source field must be 128 characters or fewer."); break;
      case "category": str(v).length <= 64 ? (out[key] = str(v)) : bad("The category must be 64 characters or fewer."); break;
      case "linkedObjectiveId": case "dataStewardId": case "approverId": case "backupOwnerId": typeof v === "string" ? (out[key] = v) : bad("Choose a person or objective from the list."); break;
      case "contributorIds": Array.isArray(v) && v.every((x) => typeof x === "string") ? (out[key] = v) : bad("Contributors must be a list of people."); break;
      case "draft": {
        const step = Number(v?.step);
        if (v && typeof v === "object") out[key] = { step: Number.isInteger(step) && step >= 1 && step <= 6 ? step : 1, savedAt: new Date().toISOString(), version: Number(curDraftVersion(cur)) + 1 };
        break;
      }
      default: out[key] = v; // measurementPeriod, zeroTargetMethod, monthlyTargets, measure, dataSource: checked by the registry service
    }
  }
  if (out.rounding != null && out.kpiType === "count" && out.rounding > 0) errors.push({ field: "rounding", message: "A count is a whole number: use 0 decimal places." });
  return out;
}
const curDraftVersion = (cur: any) => (cur && typeof cur === "object" && cur.draft && Number.isFinite(Number(cur.draft.version)) ? Number(cur.draft.version) : 0);

/** All field-level problems of a create/update body, at once. `cur` is the stored KPI on update. */
export function collectInputErrors(input: any, opts: { creating: boolean; cur?: any }): FieldError[] {
  const e: FieldError[] = [];
  const { creating, cur } = opts;
  const body = input || {};
  const need = (k: string, label: string) => { if (creating || body[k] !== undefined) if (!str(body[k])) e.push({ field: k, message: `${label} is required.` }); };
  need("name", "KPI name");
  if (str(body.name).length > 191) e.push({ field: "name", message: "KPI name must be 191 characters or fewer." });
  if (creating || body.code !== undefined) {
    const code = str(body.code);
    if (!code) e.push({ field: "code", message: "Code is required." });
    else if (!(cur && cur.code === code.toUpperCase()) && !/^[A-Za-z0-9_-]+$/.test(code)) e.push({ field: "code", message: "Use upper-case letters, digits and underscores only, for example REVENUE_GROWTH." });
    else if (code.length > 80) e.push({ field: "code", message: "Code must be 80 characters or fewer." });
    else if (code.length < 2) e.push({ field: "code", message: "Code must be at least 2 characters." });
  }
  if (str(body.description).length > 4000) e.push({ field: "description", message: "Description must be 4000 characters or fewer." });
  if (creating && !str(body.pillarId)) e.push({ field: "pillarId", message: "Choose the BSC perspective." });
  if (body.frequency && !OPTIONS.frequencies.some((o) => o.value === str(body.frequency))) e.push({ field: "frequency", message: "Choose a frequency from the list." });
  if (body.updateMethod && !OPTIONS.updateMethods.some((o) => o.value === str(body.updateMethod))) e.push({ field: "updateMethod", message: "Choose an update method from the list." });
  if (body.targetType && !["MAX", "MIN"].includes(str(body.targetType).toUpperCase())) e.push({ field: "targetType", message: "Choose the direction: higher is better (MAX) or lower is better (MIN)." });
  if (body.unitKind && !OPTIONS.units.some((o) => o.value === str(body.unitKind))) e.push({ field: "unitKind", message: "Choose a unit from the list." });
  if (str(body.sourceSystem).length > 64) e.push({ field: "sourceSystem", message: "The source must be 64 characters or fewer." });
  if (str(body.evidenceRule).length > 255) e.push({ field: "evidenceRule", message: "The evidence rule must be 255 characters or fewer." });
  for (const [k, label] of [["targetValue", "The target"], ["amberThreshold", "The amber threshold"], ["redThreshold", "The red threshold"]] as const) {
    if (body[k] !== undefined && body[k] !== null && body[k] !== "" && !isNum(body[k])) e.push({ field: k, message: `${label} must be a number.` });
  }
  const a = body.amberThreshold, r = body.redThreshold;
  if (isNum(a) && isNum(r) && Number(r) > Number(a)) e.push({ field: "redThreshold", message: "The red threshold must not be higher than the amber threshold." });
  if (body.performanceMetadata !== undefined) normalizeMetadata(body.performanceMetadata, cur?.performanceMetadata, e);
  return e;
}

/** Async references: people and objective must exist. */
export async function collectReferenceErrors(input: any, cur?: any): Promise<FieldError[]> {
  const e: FieldError[] = [];
  const md = input?.performanceMetadata && typeof input.performanceMetadata === "object" ? input.performanceMetadata : {};
  const people: [string, string, any][] = [["ownerId", "The KPI owner", input?.ownerId], ...USER_META.map((k): [string, string, any] => [k, { dataStewardId: "The data steward", approverId: "The approver", backupOwnerId: "The backup owner" }[k], md[k]])];
  for (const [field, label, id] of people) {
    if (!id) continue;
    const u = await prisma.user.findUnique({ where: { id: String(id) }, select: { id: true, status: true } });
    if (!u) e.push({ field, message: `${label} chosen no longer exists.` });
    else if (String(u.status || "ACTIVE").toUpperCase() !== "ACTIVE") e.push({ field, message: `${label} chosen is not an active user.` });
  }
  if (md.linkedObjectiveId && !(await prisma.performanceGoal.findUnique({ where: { id: String(md.linkedObjectiveId) }, select: { id: true } }))) e.push({ field: "linkedObjectiveId", message: "The linked objective does not exist." });
  if (md.approverId && input?.ownerId && md.approverId === input.ownerId) e.push({ field: "approverId", message: "The approver must be someone other than the owner." });
  return e;
}

/** The six steps with their required fields, for the live Validation card and Continue gating. `kpi` is the flattened body. */
export function wizardSteps(kpi: any, extra: { codeTaken?: boolean } = {}) {
  const md = kpi?.performanceMetadata && typeof kpi.performanceMetadata === "object" ? kpi.performanceMetadata : {};
  const has = (v: any) => v !== undefined && v !== null && str(v) !== "";
  const checks: { key: string; label: string; step: number; passed: boolean; field: string; message: string }[] = [];
  const chk = (step: number, key: string, field: string, label: string, passed: boolean, message: string) => checks.push({ key, label, step, passed, field, message });
  chk(1, "name", "name", "KPI name", has(kpi?.name), "KPI name is required.");
  chk(1, "code", "code", "Code is valid and unique", has(kpi?.code) && /^[A-Za-z0-9_-]{2,80}$/.test(str(kpi?.code)) && !extra.codeTaken, extra.codeTaken ? "A KPI with this code already exists." : has(kpi?.code) ? "Use upper-case letters, digits and underscores only, for example REVENUE_GROWTH." : "Code is required.");
  chk(1, "description", "description", "Description", has(kpi?.description), "Description is required.");
  chk(1, "pillarId", "pillarId", "BSC perspective", has(kpi?.pillarId) || has(kpi?.scorecardPillar), "Choose the BSC perspective.");
  chk(1, "kpiType", "kpiType", "Type", has(md.kpiType), "Choose a KPI type.");
  chk(1, "frequency", "frequency", "Frequency", has(kpi?.frequency), "Choose a frequency.");
  chk(1, "targetType", "targetType", "Direction", has(kpi?.targetType) || kpi?.isReverseKpi !== undefined, "Choose the direction.");
  chk(1, "scope", "scope", "Scope", has(md.scope), "Choose a scope.");
  chk(2, "calculationMethod", "calculationMethod", "Calculation method", has(md.calculationMethod), "Calculation method is required.");
  chk(2, "aggregation", "aggregation", "Aggregation", has(md.aggregation), "Choose an aggregation.");
  chk(3, "sourceModule", "sourceModule", "Source module", has(md.sourceModule) || has(kpi?.sourceSystem), "Source module is required.");
  chk(3, "sourceField", "sourceField", "Source field", has(md.sourceField), "Source field is required.");
  chk(3, "updateMethod", "updateMethod", "Update method", has(kpi?.updateMethod), "Choose how the KPI is updated.");
  chk(4, "unitKind", "unitKind", "Unit", has(kpi?.unitKind) || has(kpi?.unit), "Choose a unit.");
  chk(4, "thresholds", "redThreshold", "Thresholds are consistent", !(isNum(kpi?.amberThreshold) && isNum(kpi?.redThreshold) && Number(kpi.redThreshold) > Number(kpi.amberThreshold)), "The red threshold must not be higher than the amber threshold.");
  chk(4, "zeroTarget", "targetValue", "Target can be scored", !(isNum(kpi?.targetValue) && Number(kpi.targetValue) === 0 && !has(md.zeroTargetMethod)), "A target of 0 needs a zero-target method.");
  chk(5, "ownerId", "ownerId", "KPI owner", has(kpi?.ownerId), "Choose the KPI owner.");
  chk(5, "approver", "approverId", "Approver is not the owner", !(has(md.approverId) && md.approverId === kpi?.ownerId), "The approver must be someone other than the owner.");
  const steps = WIZARD_STEPS.map((name, i) => {
    const step = i + 1;
    const failed = checks.filter((c) => c.step === step && !c.passed);
    const touched = checks.filter((c) => c.step === step).some((c) => c.passed);
    return { step, name, status: step === 6 ? (checks.every((c) => c.passed) ? "complete" : "incomplete") : failed.length === 0 ? "complete" : touched ? "error" : "incomplete", errors: step === 6 ? [] : failed.map((c) => ({ field: c.field, message: c.message })) };
  });
  const passed = checks.filter((c) => c.passed).length;
  return { steps, checks: checks.map(({ key, label, step, passed, field }) => ({ key, label, step, passed, field })), passed, total: checks.length, readyToSubmit: passed === checks.length };
}
export { values as optionValues };
