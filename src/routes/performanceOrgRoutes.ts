// @ts-nocheck
/**
 * Performance module: organisation views (departments directory with performance ownership).
 * Mounted at /api/performance/org. Reads need performance.config.view, writes performance.config.manage.
 */
import express from "express";
import { authenticate } from "../middleware/authenticate";
import { methodGuard } from "../middleware/methodGuard";
import { PerformanceOrgService } from "../services/PerformanceOrgService";
import { departmentDetail } from "../services/PerformanceDepartmentDetail";
import { responseHelper } from "../utils/responseHelper";
import { perfActor, personInScope, perfScopeOf } from "../services/PerformanceScope";

const router = express.Router();
const guard = methodGuard(["performance.config.view", "performance.config.manage"], ["performance.config.manage"]);
/* Departments reads: configuration readers, and department managers (department data scope), who only ever get their own unit. */
const unitRead = (req, res, next) => (perfScopeOf(req.user) === "department" ? next() : guard(req, res, next));
const fail = (res, error) => {
  const msg = error?.message || "Error";
  const status = /not found/i.test(msg) ? 404 : /already exists/i.test(msg) ? 409 : 400;
  return responseHelper.error(res, msg, undefined, status);
};

router.get("/departments", authenticate, unitRead, async (req, res) => {
  try {
    // G1-24: only the organisation scope sees every unit; a department head sees their own department
    const a = await perfActor(req.user);
    const list = await PerformanceOrgService.listDepartments({ includeInactive: req.query.includeInactive === "true" });
    const rows = a.org || a.isAdmin ? list : list.filter((d) => (a.departmentId && d.id === a.departmentId) || (a.departmentName && String(d.name).toLowerCase() === a.departmentName.toLowerCase()));
    return responseHelper.success(res, rows, "Departments retrieved");
  } catch (e) { return fail(res, e); }
});
router.get("/departments/:id", authenticate, unitRead, async (req, res) => {
  try {
    const a = await perfActor(req.user);
    const list = await PerformanceOrgService.listDepartments({ includeInactive: true });
    const unit = list.find((d) => d.id === req.params.id);
    if (!unit) return responseHelper.error(res, "Department not found.", undefined, 404);
    if (!a.org && !a.isAdmin && a.departmentId !== unit.id && String(unit.name).toLowerCase() !== String(a.departmentName || "").toLowerCase()) return responseHelper.error(res, "That department is outside your scope.", undefined, 403);
    return responseHelper.success(res, await departmentDetail(unit), "Department retrieved");
  } catch (e) { return fail(res, e); }
});
router.post("/departments", authenticate, guard, async (req, res) => {
  try {
    const a = await perfActor(req.user);
    if (!a.org && !a.isAdmin) return responseHelper.error(res, "Only the organisation scope can create a department.", undefined, 403);
    return responseHelper.success(res, await PerformanceOrgService.createDepartment(req.body, req.user), "Department created");
  } catch (e) { return fail(res, e); }
});
router.put("/departments/:id", authenticate, guard, async (req, res) => {
  try {
    const a = await perfActor(req.user);
    if (!a.org && !a.isAdmin && a.departmentId !== req.params.id) return responseHelper.error(res, "That department is outside your scope.", undefined, 403);
    return responseHelper.success(res, await PerformanceOrgService.updateDepartment(req.params.id, req.body, req.user), "Department updated");
  } catch (e) { return fail(res, e); }
});

router.get("/hierarchy", authenticate, unitRead, async (req, res) => {
  try {
    const a = await perfActor(req.user);
    let departmentId = req.query.departmentId ? String(req.query.departmentId) : undefined;
    if (!a.org && !a.isAdmin) {
      if (!a.departmentId) return responseHelper.success(res, { total: 0, roots: [] }, "Hierarchy retrieved");
      if (departmentId && departmentId !== a.departmentId) return responseHelper.error(res, "That department is outside your scope.", undefined, 403);
      departmentId = a.departmentId;
    }
    return responseHelper.success(res, await PerformanceOrgService.hierarchy({ departmentId }), "Hierarchy retrieved");
  } catch (e) { return fail(res, e); }
});
router.get("/people/:id", authenticate, unitRead, async (req, res) => {
  try {
    const a = await perfActor(req.user);
    if (!a.isAdmin && !(await personInScope(a, req.params.id))) return responseHelper.error(res, "That person is outside your scope.", undefined, 403);
    return responseHelper.success(res, await PerformanceOrgService.profile(req.params.id), "Profile retrieved");
  } catch (e) { return fail(res, e); }
});
router.put("/people/:id/reporting", authenticate, guard, async (req, res) => {
  try {
    // G1-26: nobody changes their own reporting line, and only people inside the caller's scope can be moved
    const a = await perfActor(req.user);
    if (!a.isAdmin) {
      if (req.params.id === a.id) return responseHelper.error(res, "You cannot change your own reporting line.", undefined, 403);
      if (!(await personInScope(a, req.params.id))) return responseHelper.error(res, "That person is outside your scope.", undefined, 403);
    }
    return responseHelper.success(res, await PerformanceOrgService.setReporting(req.params.id, req.body || {}, req.user), "Reporting line saved");
  } catch (e) { return fail(res, e); }
});
export default router;
