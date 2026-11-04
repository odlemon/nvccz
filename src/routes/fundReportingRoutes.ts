// @ts-nocheck
import { Router } from "express";
import { authenticate } from "../middleware/authenticate";
import { requirePortfolioPermission } from "../middleware/permissionAuth";
import { FundReportingController } from "../controllers/FundReportingController";
import { FundReportingWebhookController } from "../controllers/FundReportingWebhookController";

const router = Router();
const gpRoles = ["admin", "fund_manager", "cfo"];
const portfolioReportingView = requirePortfolioPermission("reports_vault", "view", gpRoles);
const portfolioReportingWrite = requirePortfolioPermission("reports_vault", "edit", gpRoles);
const portfolioReportingDelete = requirePortfolioPermission("reports_vault", "delete", gpRoles);
router.use((req, res, next) => {
  if (req.path.startsWith("/download/") || req.path.startsWith("/webhooks/")) return next();
  return portfolioReportingView(req, res, next);
});

router.get("/download/:token", FundReportingController.downloadByToken);
router.post("/webhooks/email-delivery", FundReportingWebhookController.emailDelivery);

router.get("/templates", authenticate, FundReportingController.listTemplates);
router.post("/templates", authenticate, portfolioReportingWrite, FundReportingController.createTemplate);
router.put("/templates/:id", authenticate, portfolioReportingWrite, FundReportingController.updateTemplate);
router.delete("/templates/:id", authenticate, portfolioReportingDelete, FundReportingController.deleteTemplate);

router.get("/schedules", authenticate, FundReportingController.listSchedules);
router.post("/schedules", authenticate, portfolioReportingWrite, FundReportingController.createSchedule);
router.put("/schedules/:id", authenticate, portfolioReportingWrite, FundReportingController.updateSchedule);
router.delete("/schedules/:id", authenticate, portfolioReportingDelete, FundReportingController.deleteSchedule);

router.get(
  "/distribution-lists",
  authenticate,
  FundReportingController.listDistributionLists
);
router.post(
  "/distribution-lists",
  authenticate,
  portfolioReportingWrite,
  FundReportingController.createDistributionList
);
router.put(
  "/distribution-lists/:id",
  authenticate,
  portfolioReportingWrite,
  FundReportingController.updateDistributionList
);
router.delete(
  "/distribution-lists/:id",
  authenticate,
  portfolioReportingDelete,
  FundReportingController.deleteDistributionList
);

router.get("/runs", authenticate, FundReportingController.listRuns);
router.post("/runs", authenticate, portfolioReportingWrite, FundReportingController.createRun);
router.get("/runs/:runId", authenticate, FundReportingController.getRun);
router.get("/runs/:runId/logs", authenticate, FundReportingController.getRunLogs);
router.get(
  "/runs/:runId/recipients",
  authenticate,
  FundReportingController.getRunRecipients
);
router.get("/audit", authenticate, FundReportingController.getAuditTrail);

export default router;
