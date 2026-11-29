// @ts-nocheck
/** Executive Overview (the Performance dashboard). Mounted at /api/performance/executive-overview. */
import express from "express";
import { authenticate } from "../middleware/authenticate";
import { methodGuard } from "../middleware/methodGuard";
import { PerformanceExecutiveOverviewService } from "../services/PerformanceExecutiveOverviewService";
import { perfActor } from "../services/PerformanceScope";

const router = express.Router();
const guard = methodGuard(["performance.dashboard.view", "performance.dashboard.manage"], ["performance.dashboard.manage"]);
router.use(authenticate, guard);
router.get("/", async (req: any, res: any) => {
  try {
    // Organisation-wide roles choose any business unit; department scopes are locked to their own unit, and a personal
    // (self) scope sees only its own record.
    const a = await perfActor(req.user);
    const data = await PerformanceExecutiveOverviewService.overview(req.query || {}, { org: a.org, department: a.departmentName, selfId: a.scope === "self" ? a.id : null });
    res.json({ success: true, data });
  } catch (e: any) {
    res.status(500).json({ success: false, message: e?.message || "Error" });
  }
});
export default router;
