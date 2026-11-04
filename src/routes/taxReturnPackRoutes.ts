// @ts-nocheck
import { Router } from "express";
import { authenticate } from "../middleware/authenticate";
import { userHasEffectivePermission } from "../config/cfoModulePermissions";
import {
  requireTaxReturnPackApprove,
  requireTaxReturnPackCompile,
  requireTaxReturnPackView,
} from "../middleware/taxReturnPackAuth";
import { TaxReturnPackController } from "../controllers/TaxReturnPackController";

const router = Router();
router.use(authenticate);
// Tax return packs are an Accounting surface. A Portfolio role or another GP
// title alone does not grant access; every route remains behind an Accounting key.
const ACCOUNTING_TAX_KEYS = ["view_accounting", "manage_accounting", "view_financial_reports"];
router.use((req: any, res: any, next: any) => (ACCOUNTING_TAX_KEYS.some((k) => userHasEffectivePermission(req.user, k))
  ? next()
  : res.status(403).json({ success: false, code: "ACCOUNTING_FORBIDDEN", message: "Your role does not include tax compliance in Accounting." })));

router.get("/", TaxReturnPackController.list);
router.post("/", requireTaxReturnPackCompile, TaxReturnPackController.create);

router.get("/:packId", requireTaxReturnPackView, TaxReturnPackController.get);
router.get("/:packId/dashboard", requireTaxReturnPackView, TaxReturnPackController.dashboard);
router.post("/:packId/compile", requireTaxReturnPackView, requireTaxReturnPackCompile, TaxReturnPackController.compile);
router.get("/:packId/reconciliation", requireTaxReturnPackView, TaxReturnPackController.reconciliation);
router.patch(
  "/:packId/reconciliation/:lineId",
  requireTaxReturnPackView,
  requireTaxReturnPackCompile,
  TaxReturnPackController.patchReconciliationLine
);
router.get("/:packId/cgt", requireTaxReturnPackView, TaxReturnPackController.cgt);
router.post("/:packId/submit-review", requireTaxReturnPackView, requireTaxReturnPackCompile, TaxReturnPackController.submitReview);
router.post(
  "/:packId/sign-off",
  requireTaxReturnPackView,
  requireTaxReturnPackApprove,
  TaxReturnPackController.signOff
);
router.get("/:packId/pdf", requireTaxReturnPackView, TaxReturnPackController.pdf);
router.get("/:packId/audit", requireTaxReturnPackView, TaxReturnPackController.audit);

export default router;
