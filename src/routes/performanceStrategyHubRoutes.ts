// @ts-nocheck
/** Company strategy hub: overview, reviews, decisions, assumptions. Mounted at /api/performance/strategy-hub. */
import express from "express";
import { authenticate } from "../middleware/authenticate";
import { methodGuard } from "../middleware/methodGuard";
import { PerformanceStrategyHubService, StrategyError } from "../services/PerformanceStrategyHubService";
import { PerformanceStrategyRealisationService, RealisationError } from "../services/PerformanceStrategyRealisationService";
import { isPerfAdmin } from "../services/PerformanceScope";

const router = express.Router();
const guard = methodGuard(["performance.config.view", "performance.config.manage"], ["performance.config.manage"]);
const isAdmin = (req: any) => isPerfAdmin(req.user);
const run = (fn) => async (req: any, res: any) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (e: any) {
    res.status((e instanceof StrategyError || e instanceof RealisationError) ? e.statusCode : 500).json({ success: false, message: e?.message || "Error" });
  }
};
router.use(authenticate, guard);
// PM-11-003 strategy realisation report: weighted goal tree for a quarter + PDF export.
router.get("/realisation/roots", run(() => PerformanceStrategyRealisationService.roots()));
router.get("/realisation", run((req) => PerformanceStrategyRealisationService.report(String(req.query.goalId || ""), req.query.period as string, req.query.year)));
router.get("/realisation/pdf", async (req: any, res: any) => {
  try {
    const out = await PerformanceStrategyRealisationService.pdf(String(req.query.goalId || ""), req.query.period as string, req.query.year);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${out.fileName}"`);
    res.setHeader("X-Report-File", out.file.replace(/[^ -~]/g, ""));
    res.sendFile(out.file);
  } catch (e: any) {
    res.status(e instanceof RealisationError ? e.statusCode : 500).json({ success: false, message: e?.message || "Error" });
  }
});
router.get("/overview", run((req) => PerformanceStrategyHubService.overview(req.query.strategyId as string, req.query.department as string)));
router.put("/strategies/:id/meta", run((req) => PerformanceStrategyHubService.setMeta(req.params.id, req.body || {}, req.user)));
router.post("/reviews", run((req) => PerformanceStrategyHubService.createReview(req.body || {}, req.user)));
router.post("/reviews/:id/status", run((req) => PerformanceStrategyHubService.reviewStatus(req.params.id, String(req.body?.status || ""), req.body?.note, req.user)));
router.post("/decisions", run((req) => PerformanceStrategyHubService.createDecision(req.body || {}, req.user)));
router.post("/decisions/:id/:outcome", run((req) => PerformanceStrategyHubService.decide(req.params.id, req.params.outcome, req.body?.note, req.user, isAdmin(req))));
router.post("/assumptions", run((req) => PerformanceStrategyHubService.saveAssumption(req.body || {}, req.user)));
router.delete("/assumptions/:id", run((req) => PerformanceStrategyHubService.removeAssumption(req.params.id, req.user)));
export default router;
