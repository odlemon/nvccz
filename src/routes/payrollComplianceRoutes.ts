// @ts-nocheck
import { Router } from "express";
import { requireCronCaller } from "../middleware/cronCaller";
import multer from "multer";
import { authenticate } from "../middleware/authenticate";
import { requireAnyPermission } from "../middleware/permissionAuth";
import { payrollAuditRequest } from "../middleware/payrollAudit";
import { PAYROLL_PERMISSIONS as P } from "../config/payrollPermissions";
import {
  PayrollComplianceController,
  PayrollExtendedController,
} from "../controllers/PayrollExtendedController";

const router = Router();
router.use(payrollAuditRequest);
const certUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});
const canViewTraining = requireAnyPermission([P.trainingView, P.trainingManage]);
const canManageTraining = requireAnyPermission([P.trainingManage]);

// Compliance data is part of Payroll and must follow the same module-scoped
// role policy as the rest of the Payroll API. Keep permission middleware ahead
// of multer so unauthorized uploads are rejected before their bodies are read.
router.post("/courses", authenticate, canManageTraining, PayrollComplianceController.createCourse);
router.get("/courses", authenticate, canViewTraining, PayrollComplianceController.listCourses);
router.put("/courses/:id", authenticate, canManageTraining, PayrollComplianceController.updateCourse);
router.delete("/courses/:id", authenticate, canManageTraining, PayrollComplianceController.deleteCourse);

router.post("/assignments", authenticate, canManageTraining, PayrollComplianceController.createAssignment);
router.get("/assignments", authenticate, canViewTraining, PayrollComplianceController.listAssignments);
router.get("/assignments/audience-options", authenticate, canViewTraining, PayrollComplianceController.listAssignmentAudienceOptions);
router.delete("/assignments/:id", authenticate, canManageTraining, PayrollComplianceController.deleteAssignment);

router.post(
  "/certifications",
  authenticate,
  canManageTraining,
  certUpload.single("document"),
  PayrollComplianceController.createCertification
);
router.get("/certifications", authenticate, canViewTraining, PayrollComplianceController.listCertifications);
router.get("/certifications/:id", authenticate, canViewTraining, PayrollComplianceController.getCertification);
router.put(
  "/certifications/:id",
  authenticate,
  canManageTraining,
  certUpload.single("document"),
  PayrollComplianceController.renewCertification
);
router.post("/certifications/:id/revoke", authenticate, canManageTraining, PayrollComplianceController.revokeCertification);

router.get("/dashboard/expiring", authenticate, canViewTraining, PayrollComplianceController.expiringDashboard);
// scheduler only: shared secret, or the server itself (it was open to anyone when no secret was configured)
router.post("/cron/expiry-check", requireCronCaller(["COMPLIANCE_CRON_SECRET", "CRON_SECRET"], "X-Compliance-Cron-Secret"), PayrollComplianceController.runExpiryCron);

export default router;
