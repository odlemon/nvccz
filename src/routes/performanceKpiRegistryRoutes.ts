// @ts-nocheck
/** KPI registry (governed KPI definitions). Mounted at /api/performance/kpi-registry. */
import express from "express";
import { authenticate } from "../middleware/authenticate";
import { methodGuard } from "../middleware/methodGuard";
import { PerformanceKpiRegistryService, KpiError } from "../services/PerformanceKpiRegistryService";
import { PerformanceKpiManagementService as Mgmt } from "../services/PerformanceKpiManagementService";
import { PerformanceKpiCommentService } from "../services/PerformanceKpiCommentService";
import { loadKpiCtx } from "../services/PerformanceKpiScope";
import { PerformanceKpiConfigService as Config } from "../services/PerformanceKpiConfigService";
import { isPerfAdmin } from "../services/PerformanceScope";

const router = express.Router();
const guard = methodGuard(["performance.kpi.view", "performance.kpi.manage"], ["performance.kpi.manage"]);
const isAdmin = (req: any) => isPerfAdmin(req.user);
const run = (fn) => async (req: any, res: any) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (e: any) {
    const status = e instanceof KpiError ? e.statusCode : e?.statusCode || 500;
    res.status(status).json({ success: false, message: status === 500 ? "Something went wrong on the server. Try again, and tell support if it keeps happening." : e?.message || "Error", ...(e?.errors ? { errors: e.errors } : {}), ...(status === 500 && process.env.NODE_ENV !== "production" ? { debug: String(e?.message || e).slice(-700) } : {}), ...(e?.suggestedTarget !== undefined ? { suggestedTarget: e.suggestedTarget } : {}) });
    if (status === 500) console.error("[kpi-registry]", req.method, req.originalUrl, e?.stack || e);
  }
};
/** The KPI row after a write, in the GET /:id shape. */
const after = (req: any, id: string) => Mgmt.getOne(req.user, id);
/** Reads of one KPI's series/history must pass the same visibility rule as GET /:id. */
const seeKpi = async (req: any, id: string) => { await Mgmt.getOne(req.user, id); };

// Approve/reject also open to the approver named on the KPI when their role can view KPIs but not manage them (a CEO who signs off but
// does not edit the registry); the service re-checks "manage, or named approver of this KPI" and the separation-of-duties rule.
const readGuard = methodGuard(["performance.kpi.view", "performance.kpi.manage"], ["performance.kpi.view", "performance.kpi.manage"]);
router.use(authenticate, (req: any, res: any, next: any) => (req.method === "POST" && /^\/[^/]+\/(approve|reject)$/.test(req.path) ? readGuard(req, res, next) : guard(req, res, next)));
router.get("/", run((req) => PerformanceKpiRegistryService.list({ pillarId: req.query.pillarId ? String(req.query.pillarId) : undefined })));
router.get("/management", run((req) => Mgmt.management(req.user, req.query)));
router.get("/options", run((req) => Mgmt.options(req.user)));
router.get("/code-check", run((req) => Mgmt.codeCheck(req.user, req.query)));
router.post("/validate", run((req) => Mgmt.validate(req.user, req.body || {})));
router.get("/analytics", run((req) => Mgmt.analytics(req.user, req.query)));
router.get("/analytics/details", run((req) => Mgmt.details(req.user, req.query)));
router.get("/analytics/alerts", run((req) => Mgmt.alerts(req.user, req.query)));
router.get("/commentary", run((req) => PerformanceKpiCommentService.list(req.user, { period: req.query.period as string, kpiId: req.query.kpiId as string, department: req.query.department as string, limit: Number(req.query.limit), before: req.query.before as string })));
router.get("/commentary/kpis", run((req) => PerformanceKpiCommentService.pickable(req.user)));
router.post("/commentary", run((req) => PerformanceKpiCommentService.create(req.user, req.body || {})));
router.post("/", run(async (req) => { const row = await PerformanceKpiRegistryService.create(req.body || {}, req.user); return after(req, row.id); }));
// Configuration > KPI Management
router.get("/config", run((req) => Config.list(req.user)));
router.get("/config/options", run((req) => Config.options(req.user)));
router.get("/:id/config", run((req) => Config.get(req.user, req.params.id)));
router.post("/:id/duplicate", run((req) => Config.duplicate(req.user, req.params.id)));
router.post("/:id/deactivate", run((req) => Config.setActive(req.user, req.params.id, false)));
router.post("/:id/activate", run((req) => Config.setActive(req.user, req.params.id, true)));
router.get("/:id", run((req) => Mgmt.getOne(req.user, req.params.id)));
router.get("/:id/history", run((req) => Mgmt.history(req.user, req.params.id, Number(req.query.limit) || 30)));
router.put("/:id", run(async (req) => { await PerformanceKpiRegistryService.update(req.params.id, req.body || {}, req.user); return after(req, req.params.id); }));
router.get("/:id/series", run(async (req) => { await seeKpi(req, req.params.id); return PerformanceKpiRegistryService.series(req.params.id, { quarter: req.query.quarter as string }); }));
router.post("/:id/actuals", run((req) => PerformanceKpiRegistryService.recordActual(req.params.id, req.body || {}, req.user)));
router.post("/:id/actuals/close", run((req) => PerformanceKpiRegistryService.closePeriod(req.params.id, req.body || {}, req.user)));
const move = (to: string) => run(async (req) => { await seeKpi(req, req.params.id); await PerformanceKpiRegistryService.transition(req.params.id, to, req.body?.note, req.user, isAdmin(req)); return after(req, req.params.id); });
router.post("/:id/withdraw", run(async (req) => { await seeKpi(req, req.params.id); await PerformanceKpiRegistryService.withdraw(req.params.id, req.body?.note, req.user, isAdmin(req)); return after(req, req.params.id); }));
router.post("/:id/submit", move("pending_approval"));
router.post("/:id/approve", move("approved"));
router.post("/:id/reject", move("rejected"));
router.post("/:id/retire", move("retired"));
router.post("/:id/reinstate", move("approved"));

export default router;
