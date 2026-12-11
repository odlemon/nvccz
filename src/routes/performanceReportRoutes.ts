// @ts-nocheck
/** Performance reports, schedules and the compliance centre. Mounted at /api/performance/reports. Reads: performance.analytics.view. Writes: performance.analytics.manage. */
import { isHiddenTestName } from "../services/performanceDepartmentRules";
import express from "express";
import { authenticate } from "../middleware/authenticate";
import { methodGuard } from "../middleware/methodGuard";
import { PerformanceReportService, ReportError } from "../services/PerformanceReportService";
import { PerformanceComplianceService, ComplianceError } from "../services/PerformanceComplianceService";
import { isPerfAdmin } from "../services/PerformanceScope";
import { prisma } from "../utils/database";
import { perfActor, scoped, orgOnly, sameDepartment } from "../services/PerformanceScope";
import { ReportWorkspace, scopeOf, readerOf, withDepartment } from "../services/PerformanceReportWorkspace";
import { PACK_PERIODS, PACK_SECTIONS, STUDIO_DATA, packData, packSections, resolvePeriod } from "../services/PerformancePackBuilder";
import { REPORT_FILE_FORMATS } from "../services/PerformanceReportDocument";

const router = express.Router();
const guard = methodGuard(["performance.analytics.view", "performance.analytics.manage"], ["performance.analytics.manage"]);
const isAdmin = (req: any) => isPerfAdmin(req.user);
const run = (fn) => async (req: any, res: any) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (e: any) {
    res.status(e instanceof ReportError || e instanceof ComplianceError ? e.statusCode : 500).json({ success: false, message: e?.message || "Error" });
  }
};
router.use(authenticate, guard);

/*
 * Row scope (PerformanceScope). Writing reports is analytics.manage (organisation-wide roles). Reading: the organisation
 * scope sees every report; a department scope sees the reports it owns or created and the reports about its department
 * (a definition whose department filter is theirs), their runs and schedules. Compliance controls are organisation
 * governance, not about a department, so they are organisation-wide only.
 */
const defVisible = (a: any, d: any) => {
  if (!d) return false;
  if (a.org || d.ownerId === a.id || d.createdById === a.id) return true;
  const dept = d.filters && typeof d.filters === "object" ? (d.filters as any).department : null;
  return a.scope === "department" && !!dept && sameDepartment(a, dept);
};
const visibleDefIds = async (a: any) => {
  const defs = await prisma.performanceReportDefinition.findMany({ select: { id: true, ownerId: true, createdById: true, filters: true } });
  return new Set(defs.filter((d) => defVisible(a, d)).map((d) => d.id));
};
/* A stored document is readable only when everything in it is inside the reader's data scope. */
const inMine = (a: any, scope: any) => Array.isArray(scope) && scope.length > 0 && scope.every((d: any) => sameDepartment(a, d));
const readableRuns = async (a: any, rows: any[]) => {
  if (a.org) return rows;
  const meta = await ReportWorkspace.metaFor(rows.map((r) => r.id));
  const defs = new Map((await prisma.performanceReportDefinition.findMany({ where: { id: { in: rows.map((r) => r.definitionId) } } })).map((d) => [d.id, d]));
  return rows.filter((r) => inMine(a, meta.has(r.id) ? meta.get(r.id).dataScope : defs.has(r.definitionId) ? scopeOf(defs.get(r.definitionId)) : null));
};
const runVisible = scoped(async (req, a) => {
  if (a.org) return null;
  const r = await prisma.performanceReportRun.findUnique({ where: { id: String(req.params.id) }, select: { id: true, definitionId: true } });
  if (!r) return null;
  return (await readableRuns(a, [r])).length ? null : "This report is outside what your role can see.";
});
/* the data a reader's preview is built from: the report's own scope for the organisation, otherwise their department only */
const readerScope = async (req: any, def: any) => {
  const a = await perfActor(req.user);
  const own = scopeOf(def);
  if (a.org) return own;
  if (a.scope !== "department" || !a.departmentName || (own && !inMine(a, own))) throw new ReportError("This report is outside what your role can see.", 403);
  return [a.departmentName];
};
const complianceOrg = orgOnly("Compliance controls are for organisation-wide roles.");
router.get("/catalog", run(() => PerformanceReportService.catalog()));
router.get("/", run(async (req) => {
  const all = await PerformanceReportService.list();
  const a = await perfActor(req.user);
  if (a.org) return all;
  const ids = await visibleDefIds(a);
  return all.filter((d: any) => ids.has(d.id));
}));
router.post("/", run((req) => PerformanceReportService.create(req.body || {}, req.user)));
router.post("/preview", run((req) => PerformanceReportService.preview(req.body || {}, req.user)));
router.get("/runs", run(async (req) => {
  const all = await PerformanceReportService.runs(req.query.definitionId as string);
  const a = await perfActor(req.user);
  if (a.org) return all;
  const ids = await visibleDefIds(a);
  return readableRuns(a, all.filter((r: any) => ids.has(r.definitionId)));
}));
router.get("/options", run(async (req) => {
  const a = await perfActor(req.user);
  /* names and roles of other people are only for those who can prepare or schedule reports */
  const prepares = a.org || a.scope === "department";
  const [departments, users] = await Promise.all([
    prisma.department.findMany({ where: { isActive: true }, select: { name: true }, orderBy: { name: "asc" } }),
    prisma.user.findMany({ where: { status: "ACTIVE" }, include: { role: true }, orderBy: { firstName: "asc" } }),
  ]);
  const person = (u) => ({ id: u.id, name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email, role: u.role?.name || "", department: u.perfDepartment, organisation: readerOf(u, null) });
  const readers = (await withDepartment(users)).filter((u) => readerOf(u, u.perfDepartment ? [u.perfDepartment] : null)).map(person);
  return { sections: PACK_SECTIONS, periods: Object.keys(PACK_PERIODS).map((value) => ({ value, label: resolvePeriod(value).label })), formats: REPORT_FILE_FORMATS, studioData: STUDIO_DATA, departments: departments.map((d) => d.name).filter((n) => !isHiddenTestName(n)), recipients: prepares ? readers : [], sponsors: prepares ? readers.filter((p) => p.organisation) : [] };
}));
router.get("/figures", run(async (req) => {
  const a = await perfActor(req.user);
  if (!a.org && (a.scope !== "department" || !a.departmentName)) throw new ReportError("Report figures are outside what your role can see.", 403);
  const def = req.query.definitionId ? await prisma.performanceReportDefinition.findUnique({ where: { id: String(req.query.definitionId) } }) : null;
  const scope = def ? await readerScope(req, def) : a.org ? null : [a.departmentName];
  const d = await packData(scope, resolvePeriod(((def?.filters as any) || {}).period || "all"));
  const [summary] = await packSections(["Executive summary"], d, scope);
  return { ...d.figures, summary: summary.text };
}));
router.get("/studio", run((req) => PerformanceReportService.studio(req.user)));
router.put("/studio", run((req) => PerformanceReportService.saveStudio(req.body || {}, req.user)));
router.get("/runs/:id", runVisible, run(async (req) => { const d = await ReportWorkspace.detail(req.params.id); if (!d) throw new ReportError("Run not found.", 404); return d; }));
router.get("/runs/:id/file", runVisible, run(async (req) => { const f = await ReportWorkspace.file(req.params.id, String(req.query.format || "PDF").toUpperCase(), req.user); if (!f) throw new ReportError("This run has no file in that format.", 404); return f; }));
router.post("/runs/:id/retry", run((req) => PerformanceReportService.retry(req.params.id, req.user)));
router.post("/schedules/:id/run", run((req) => PerformanceReportService.runNow(req.params.id, req.user)));
router.post("/schedules/:id/pause", run((req) => PerformanceReportService.pause(req.params.id, true, req.user)));
router.post("/schedules/:id/resume", run((req) => PerformanceReportService.pause(req.params.id, false, req.user)));
router.get("/:id/document", run(async (req) => {
  const def = await prisma.performanceReportDefinition.findUnique({ where: { id: req.params.id } });
  if (!def) throw new ReportError("Report not found.", 404);
  return PerformanceReportService.preview({ definitionId: def.id }, req.user, await readerScope(req, def));
}));
router.get("/runs/:id/content", runVisible, run((req) => PerformanceReportService.runContent(req.params.id, "html")));
router.post("/runs/:id/publish", run((req) => PerformanceReportService.publish(req.params.id, req.user, isAdmin(req))));
router.get("/schedules", run(async (req) => {
  const all = await PerformanceReportService.schedules();
  const a = await perfActor(req.user);
  if (a.org) return all;
  const ids = await visibleDefIds(a);
  return (Array.isArray(all) ? all : []).filter((x: any) => ids.has(x.definitionId));
}));
router.post("/schedules", run((req) => PerformanceReportService.saveSchedule(req.body || {}, req.user)));
router.delete("/schedules/:id", run((req) => PerformanceReportService.stopSchedule(req.params.id, req.user)));
router.post("/schedules/run-due", orgOnly(), run(() => PerformanceReportService.runDue()));
router.get("/compliance/controls", complianceOrg, run((req) => PerformanceComplianceService.list(req.user.id)));
router.post("/compliance/run-all", complianceOrg, run((req) => PerformanceComplianceService.runAll(req.user)));
router.post("/compliance/controls/:id/test", complianceOrg, run((req) => PerformanceComplianceService.runTest(req.params.id, req.user)));
router.post("/compliance/controls/:id/attest", complianceOrg, run((req) => PerformanceComplianceService.attest(req.params.id, req.body || {}, req.user)));
router.put("/compliance/controls/:id/owner", complianceOrg, run((req) => PerformanceComplianceService.setOwner(req.params.id, req.body?.ownerId || null, req.user)));
router.put("/:id", run((req) => PerformanceReportService.update(req.params.id, req.body || {}, req.user)));
router.post("/:id/status", run((req) => PerformanceReportService.setStatus(req.params.id, String(req.body?.status || ""), req.body?.note, req.user)));
router.post("/:id/generate", run((req) => PerformanceReportService.generate(req.params.id, req.user, "manual")));
export default router;
