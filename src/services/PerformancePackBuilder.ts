// @ts-nocheck
/**
 * Fills report sections from live records. `departments` is the data scope: null = the whole organisation,
 * otherwise only records of those department names are read into the document.
 */
import { prisma } from "../utils/database";
import { uatNow } from "../utils/uatHarness";
import { REPORT_TYPES } from "./PerformanceReportGenerators";

export const PACK_SECTIONS = ["Executive summary", "Strategy progress", "KPI performance", "Review completion", "Corrective actions", "RBAC exceptions", "Evidence integrity", "Risks & recommendations"];
export const PACK_PERIODS = { current_quarter: "Current quarter", previous_quarter: "Previous quarter", ytd: "Year to date", all: "All records" };
export const STUDIO_TYPES = ["Text", "Chart", "Table", "Insight", "Page break", "Evidence"];
export const STUDIO_DATA = { Chart: { departments: "Score by department", perspectives: "KPI attainment by perspective", reviews: "Reviews by stage" }, Table: { kpis: "KPI performance", goals: "Strategy progress", actions: "Corrective actions", risks: "Risks" } };

const day = (d) => d.toISOString().slice(0, 10);
/** Calendar quarters and years, resolved when the report runs, so a schedule always reports the period it runs in. */
export function resolvePeriod(key: string, now = uatNow()) {
  const y = now.getUTCFullYear(), q = Math.floor(now.getUTCMonth() / 3);
  if (key === "current_quarter") return { label: `Q${q + 1} FY${y}`, from: day(new Date(Date.UTC(y, q * 3, 1))), to: day(new Date(Date.UTC(y, q * 3 + 3, 0))) };
  if (key === "previous_quarter") { const py = q ? y : y - 1, pq = q ? q - 1 : 3; return { label: `Q${pq + 1} FY${py}`, from: day(new Date(Date.UTC(py, pq * 3, 1))), to: day(new Date(Date.UTC(py, pq * 3 + 3, 0))) }; }
  if (key === "ytd") return { label: `FY${y} year to date`, from: `${y}-01-01`, to: day(now) };
  return { label: "All records", from: undefined, to: undefined };
}

export const human = (v) => { const s = String(v ?? ""); return /^[A-Z][A-Z_]{2,}$|^[a-z]+(_[a-z]+)*$/.test(s) ? s.replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase()) : v; };
const ENUM_COLUMNS = /^(status|stage|level|severity|type|appetite|source|data status)$/i;
export const tidy = (columns, rows) => ({ columns, rows: rows.map((r) => r.map((c, i) => (ENUM_COLUMNS.test(columns[i]) ? human(c) : c))) });
const pct = (v) => (v == null || !Number.isFinite(v) ? "—" : `${Math.round(v * 10) / 10}%`);
const mean = (l) => (l.length ? l.reduce((a, b) => a + b, 0) / l.length : null);
const counts = (rows, i) => { const m = new Map(); rows.forEach((r) => { const k = String(r[i] || "Not set"); m.set(k, (m.get(k) || 0) + 1); }); return [...m.entries()].sort((a, b) => b[1] - a[1]); };
const lc = (s) => String(s || "").trim().toLowerCase();

/** The figures every report and preview panel quotes. Each is computed from records inside the scope, or null. */
export async function packData(departments: string[] | null, period: { from?: string; to?: string }) {
  const inScope = (n) => !departments || departments.some((d) => lc(d) === lc(n));
  const params = { from: period.from, to: period.to };
  const { PerformanceOrgService } = await import("./PerformanceOrgService");
  const { PerformanceKpiRegistryService } = await import("./PerformanceKpiRegistryService");
  const [units, registry, reviews, goals, actions, risks, contracts, alerts] = await Promise.all([
    PerformanceOrgService.listDepartments({}),
    PerformanceKpiRegistryService.list(),
    REPORT_TYPES.review_completion.run(params),
    /* goals still running in the period, not only those ending inside it */
    REPORT_TYPES.goals_progress.run({ from: period.from }),
    REPORT_TYPES.corrective_actions.run({}),
    REPORT_TYPES.risk_register.run({}),
    REPORT_TYPES.contracts_status.run({}),
    prisma.performanceAlert.findMany({ where: { status: { notIn: ["resolved", "RESOLVED", "closed", "CLOSED"] } }, select: { departmentId: true } }),
  ]);
  const unit = units.filter((u) => inScope(u.name) && !u.isTest);
  const unitIds = new Set(unit.map((u) => u.id));
  const kpis = registry.kpis.filter((k) => k.isActive && (!departments || inScope(k.catalogDepartmentName || k.departmentName)));
  const col = (out, name) => out.rows.filter((r) => inScope(r[out.columns.indexOf(name)]));
  const reviewRows = col(reviews, "Department"), goalRows = col(goals, "Department"), actionRows = col(actions, "Department");
  /* risks and contracts carry the department on the record, not necessarily in the printed columns */
  const riskRows = departments ? (await Promise.all(departments.map((d) => REPORT_TYPES.risk_register.run({ department: d })))).flatMap((r) => r.rows) : risks.rows;
  const contractRows = col(contracts, "Department");
  const scores = unit.map((u) => u.scorePct).filter((v) => v != null);
  const attain = kpis.map((k) => k.averageProgress).filter((v) => v != null);
  const live = reviewRows.filter((r) => !/cancel/i.test(r[5]));
  const done = live.filter((r) => /final|complet/i.test(r[5]));
  const evidence = contractRows.map((r) => parseFloat(r[8])).filter((v) => Number.isFinite(v));
  const open = actionRows.filter((r) => !/closed|resolved/i.test(r[6]));
  const today = day(uatNow());
  const overdue = open.filter((r) => r[8] && r[8] < today);
  const openAlerts = alerts.filter((a) => !departments || unitIds.has(a.departmentId)).length;
  return {
    units: unit, kpis, reviewRows, goalRows, actionRows, riskRows, contractRows, openActions: open, overdueActions: overdue,
    figures: {
      score: mean(scores), attainment: mean(attain), reviewCompletion: live.length ? (done.length / live.length) * 100 : null,
      evidence: mean(evidence), exceptions: open.length + openAlerts, reviewsDone: done.length, reviewsTotal: live.length,
    },
  };
}

async function accessExceptions(departments) {
  const users = await prisma.user.findMany({ where: { status: "ACTIVE", ...(departments ? { userDepartment: { in: departments } } : {}) }, include: { role: true } });
  const { perfScopeOf, isPerfAdmin, perfCan } = await import("./PerformanceScope");
  const rows = [];
  for (const u of users) {
    if (/^(investee|applicant|limited partner)$/i.test(u.role?.name || "")) continue;
    const privileged = isPerfAdmin(u) || perfScopeOf(u) === "organization";
    if (!privileged && !(perfCan(u, "goals") || perfCan(u, "dashboard"))) continue;
    const issues = [];
    if (!u.departmentId && !u.userDepartment) issues.push("No department");
    if (!u.reportingManagerId && !privileged) issues.push("No line manager");
    if (issues.length) rows.push([[u.firstName, u.lastName].filter(Boolean).join(" ") || u.email, u.role?.name || "No role", privileged ? "Organisation" : "Limited", issues.join("; ")]);
  }
  return rows;
}

const chartDepartments = (d) => ({ title: "Performance score by department", xLabel: "Department", yLabel: "Score (%)", items: d.units.filter((u) => u.scorePct != null).map((u) => [u.name, u.scorePct]) });
const chartPerspectives = (d) => { const m = new Map(); d.kpis.forEach((k) => { if (k.averageProgress == null) return; const p = k.scorecardPillar || "Not set"; (m.get(p) || m.set(p, []).get(p)).push(k.averageProgress); }); return { title: "Average KPI attainment by perspective", xLabel: "Perspective", yLabel: "Attainment (%)", items: [...m.entries()].map(([k, v]) => [k, Math.round(mean(v) * 10) / 10]) }; };
const chartReviews = (d) => ({ title: "Reviews by stage", xLabel: "Stage", yLabel: "Reviews", items: counts(d.reviewRows.map((r) => [human(r[5])]), 0) });

const tables = {
  kpis: (d) => ({ columns: ["Code", "KPI", "Perspective", "Owner", "Target", "Average attainment"], rows: d.kpis.map((k) => [k.code || "", k.name, k.scorecardPillar || "", k.ownerName || "Unassigned", k.targetValue ?? "", k.averageProgress == null ? "" : pct(k.averageProgress)]) }),
  goals: (d) => tidy(["Goal", "Level", "Department", "Owner", "Progress", "Due", "Status"], d.goalRows.map((r) => [r[0], r[1], r[2], r[3], r[7], r[8], r[9]])),
  actions: (d) => tidy(["Reference", "Action", "Owner", "Department", "Severity", "Status", "Target"], d.actionRows.map((r) => [r[0], r[1], r[3], r[4], r[5], r[6], r[8]])),
  risks: (d) => tidy(["Reference", "Risk", "Owner", "Inherent", "Residual", "Appetite", "Status"], d.riskRows.map((r) => [r[0], r[1], r[3], r[4], r[5], r[6], r[7]])),
};

function summaryText(d) {
  const f = d.figures;
  const parts = [
    f.score == null ? "No final scorecard is available for the scope, so no overall score is stated." : `The overall performance score is ${pct(f.score)}, the mean of final scorecards across ${d.units.filter((u) => u.scorePct != null).length} business unit(s).`,
    f.attainment == null ? "No KPI has measured progress yet." : `Average KPI attainment is ${pct(f.attainment)}.`,
    f.reviewCompletion == null ? "There are no reviews in the period." : `${f.reviewsDone} of ${f.reviewsTotal} reviews are finalised (${pct(f.reviewCompletion)}).`,
    `${d.openActions.length} corrective action(s) are open, ${d.overdueActions.length} of them overdue.`,
  ];
  return parts.join(" ");
}

function recommendations(d) {
  const out = [];
  const above = d.riskRows.filter((r) => /above/i.test(r[6])).length;
  const low = d.kpis.filter((k) => k.averageProgress != null && k.averageProgress < 70).length;
  const noOwner = d.kpis.filter((k) => !k.ownerName).length;
  if (d.overdueActions.length) out.push(`Agree recovery dates for ${d.overdueActions.length} overdue corrective action(s).`);
  if (above) out.push(`Review the treatment of ${above} risk(s) above appetite.`);
  if (low) out.push(`Investigate ${low} KPI(s) below 70% attainment.`);
  if (noOwner) out.push(`Assign an owner to ${noOwner} KPI(s).`);
  if (d.figures.reviewCompletion != null && d.figures.reviewCompletion < 100) out.push(`Complete ${d.figures.reviewsTotal - d.figures.reviewsDone} outstanding review(s).`);
  return out.length ? out.join("\n") : "No exception in the selected scope calls for a recommendation.";
}

export async function packSections(names: string[], d, departments): Promise<any[]> {
  const f = d.figures;
  const out = [];
  for (const name of PACK_SECTIONS.filter((s) => names.includes(s))) {
    if (name === "Executive summary") out.push({ title: name, text: summaryText(d), kpis: [["Overall score", pct(f.score)], ["KPI attainment", pct(f.attainment)], ["Review completion", pct(f.reviewCompletion)], ["Open exceptions", String(f.exceptions)]], chart: chartDepartments(d) });
    if (name === "Strategy progress") out.push({ title: name, chart: { title: "Goals by status", xLabel: "Status", yLabel: "Goals", items: counts(d.goalRows.map((r) => [human(r[9])]), 0) }, table: tables.goals(d), pageBreak: true });
    if (name === "KPI performance") out.push({ title: name, chart: chartPerspectives(d), table: tables.kpis(d), pageBreak: true });
    if (name === "Review completion") out.push({ title: name, kpis: [["Reviews", String(f.reviewsTotal)], ["Finalised", String(f.reviewsDone)], ["Completion", pct(f.reviewCompletion)]], chart: chartReviews(d), table: tidy(["Employee", "Department", "Reviewer", "Stage", "Due"], d.reviewRows.map((r) => [r[2], r[3], r[4], r[5], r[7]])) });
    if (name === "Corrective actions") out.push({ title: name, kpis: [["Actions", String(d.actionRows.length)], ["Open", String(d.openActions.length)], ["Overdue", String(d.overdueActions.length)]], table: tables.actions(d) });
    if (name === "RBAC exceptions") out.push({ title: name, text: "Active accounts with Performance access that have no department, or no line manager.", table: { columns: ["Person", "Role", "Data scope", "Exception"], rows: await accessExceptions(departments) } });
    if (name === "Evidence integrity") out.push({ title: name, text: "Evidence coverage recorded on performance contracts.", kpis: [["Average coverage", pct(f.evidence)], ["Contracts", String(d.contractRows.length)]], table: tidy(["Contract", "Employee", "Department", "Status", "Evidence"], d.contractRows.map((r) => [r[0], r[2], r[3], r[5], r[8]])) });
    if (name === "Risks & recommendations") out.push({ title: name, text: recommendations(d), table: tables.risks(d) });
  }
  return out;
}

/** Report Studio components, filled from the same figures. */
export function studioSections(blocks: any[], d): any[] {
  const out = [];
  let breakNext = false;
  for (const b of blocks || []) {
    if (b.type === "Page break") { breakNext = true; continue; }
    const s: any = { title: b.title || b.type, pageBreak: breakNext };
    breakNext = false;
    if (b.type === "Text" || b.type === "Insight") s.text = b.text || "";
    else if (b.text) s.text = b.text;
    if (b.type === "Chart") s.chart = b.data === "perspectives" ? chartPerspectives(d) : b.data === "reviews" ? chartReviews(d) : chartDepartments(d);
    if (b.type === "Table") s.table = (tables[b.data] || tables.kpis)(d);
    if (b.type === "Evidence") s.table = tidy(["Contract", "Employee", "Department", "Status", "Evidence"], d.contractRows.map((r) => [r[0], r[2], r[3], r[5], r[8]]));
    out.push(s);
  }
  if (breakNext) out.push({ title: "", pageBreak: true });
  return out;
}
