// @ts-nocheck
import express from "express";
import { authenticate } from "../middleware/authenticate";
import { requireAnyPermission } from "../middleware/permissionAuth";
import { timesheetController } from "../controllers/TimesheetController";
import { TimesheetWorkspaceService } from "../services/TimesheetWorkspaceService";

const router = express.Router();

router.use(authenticate);

// "view" covers self-service (own timesheet + own entries); "manage" additionally covers
// approving/returning other users' timesheets and the Projects catalog (see projectRoutes.ts).
// G2-15: the Performance Timesheets page is shown to every Performance user, so any Performance view key also opens the self-service routes
const PERFORMANCE_SELF = ["performance.goals.view", "performance.scorecards.view", "performance.reviews.view", "performance.dashboard.view", "performance.kpi.view"];
const SELF_SERVICE = ["accounting.timesheets.view", "accounting.timesheets.manage", "manage_accounting", ...PERFORMANCE_SELF];
// approving someone's timesheet is line management (accounting.timesheets.manage), not accounting preparation
const MANAGE_ONLY = ["accounting.timesheets.manage"];
// A line manager decides their own reports' weeks without the accounting key; the service still checks each timesheet.
const byPermission = requireAnyPermission(MANAGE_ONLY);
const APPROVER = (req, res, next) => {
  TimesheetWorkspaceService.approvesSomeone(req.user.id).catch(() => false).then((yes) => (yes ? next() : byPermission(req, res, next)));
};

// The Performance page: one read model per week, grid cells, copy, task-page time, queue (TimesheetWorkspaceService).
router.get("/view/:weekEnding", requireAnyPermission(SELF_SERVICE), timesheetController.view);
router.get("/options", requireAnyPermission(SELF_SERVICE), timesheetController.options);
router.get("/queue", requireAnyPermission(SELF_SERVICE), timesheetController.queue);
router.post("/:weekEnding/cells", requireAnyPermission(SELF_SERVICE), timesheetController.saveCells);
router.post("/:weekEnding/copy-previous", requireAnyPermission(SELF_SERVICE), timesheetController.copyPrevious);
router.put("/task-time/:entryId", requireAnyPermission(SELF_SERVICE), timesheetController.updateTaskTime);
router.delete("/task-time/:entryId", requireAnyPermission(SELF_SERVICE), timesheetController.deleteTaskTime);
router.post("/:id/clarify", APPROVER, timesheetController.clarify);
router.post("/:id/reopen", requireAnyPermission(SELF_SERVICE), timesheetController.reopen);

router.get("/mine", requireAnyPermission(SELF_SERVICE), timesheetController.mine);
router.get("/policy", requireAnyPermission(SELF_SERVICE), timesheetController.policy);
router.get("/week/:weekEnding", requireAnyPermission(SELF_SERVICE), timesheetController.week);
router.post("/:weekEnding/draft", requireAnyPermission(SELF_SERVICE), timesheetController.saveEmptyDraft);
router.get("/pending-approval", APPROVER, timesheetController.pendingApproval);
router.get("/team", APPROVER, timesheetController.team);
router.get("/:id/audit", requireAnyPermission(SELF_SERVICE), timesheetController.audit);
router.post("/:weekEnding/entries", requireAnyPermission(SELF_SERVICE), timesheetController.upsertEntry);
router.delete("/entries/:entryId", requireAnyPermission(SELF_SERVICE), timesheetController.deleteEntry);
router.put("/entries/:entryId", requireAnyPermission(SELF_SERVICE), timesheetController.updateEntry);
router.post("/:id/submit", requireAnyPermission(SELF_SERVICE), timesheetController.submit);
router.post("/:id/approve", APPROVER, timesheetController.approve);
router.post("/:id/return", APPROVER, timesheetController.returnTimesheet);
router.post("/:id/message", requireAnyPermission(SELF_SERVICE), timesheetController.messageApprover);

export default router;
