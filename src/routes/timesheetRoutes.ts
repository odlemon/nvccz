// @ts-nocheck
import express from "express";
import { authenticate } from "../middleware/authenticate";
import { requireAnyPermission } from "../middleware/permissionAuth";
import { timesheetController } from "../controllers/TimesheetController";

const router = express.Router();

router.use(authenticate);

// "view" covers self-service (own timesheet + own entries); "manage" additionally covers
// approving/returning other users' timesheets and the Projects catalog (see projectRoutes.ts).
const SELF_SERVICE = ["accounting.timesheets.view", "accounting.timesheets.manage", "manage_accounting"];
// approving someone's timesheet is line management (accounting.timesheets.manage), not accounting preparation
const MANAGE_ONLY = ["accounting.timesheets.manage"];

router.get("/mine", requireAnyPermission(SELF_SERVICE), timesheetController.mine);
router.get("/policy", requireAnyPermission(SELF_SERVICE), timesheetController.policy);
router.get("/week/:weekEnding", requireAnyPermission(SELF_SERVICE), timesheetController.week);
router.post("/:weekEnding/draft", requireAnyPermission(SELF_SERVICE), timesheetController.saveEmptyDraft);
router.get("/pending-approval", requireAnyPermission(MANAGE_ONLY), timesheetController.pendingApproval);
router.get("/team", requireAnyPermission(MANAGE_ONLY), timesheetController.team);
router.get("/:id/audit", requireAnyPermission(SELF_SERVICE), timesheetController.audit);
router.post("/:weekEnding/entries", requireAnyPermission(SELF_SERVICE), timesheetController.upsertEntry);
router.delete("/entries/:entryId", requireAnyPermission(SELF_SERVICE), timesheetController.deleteEntry);
router.put("/entries/:entryId", requireAnyPermission(SELF_SERVICE), timesheetController.updateEntry);
router.post("/:id/submit", requireAnyPermission(SELF_SERVICE), timesheetController.submit);
router.post("/:id/approve", requireAnyPermission(MANAGE_ONLY), timesheetController.approve);
router.post("/:id/return", requireAnyPermission(MANAGE_ONLY), timesheetController.returnTimesheet);
router.post("/:id/message", requireAnyPermission(SELF_SERVICE), timesheetController.messageApprover);

export default router;
