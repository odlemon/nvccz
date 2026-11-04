// @ts-nocheck
import { Request, Response } from "express";
import { getEffectiveRolePermissions, userHasEffectivePermission } from "../config/cfoModulePermissions";
import { ForecastEntityService } from "../services/ForecastEntityService";
import { ConsolidationWorkflowService } from "../services/ConsolidationWorkflowService";

const forbidden = (res: Response, message: string) => res.status(403).json({ success: false, message });
const fail = (res: Response, error: any) => res.status(error?.statusCode || 400).json({ success: false, message: error?.message || "Consolidation request failed." });
function canManageReports(req: Request) {
  return userHasEffectivePermission((req as any).user, "manage_financial_reports");
}

export class ConsolidationWorkflowController {
  static async matches(req: Request, res: Response) {
    try {
      const asOfDate = new Date(`${String(req.query.asOfDate || "").slice(0, 10)}T23:59:59.999Z`);
      if (Number.isNaN(asOfDate.getTime())) return res.status(400).json({ success: false, message: "Choose a valid balance sheet date." });
      const data = await ConsolidationWorkflowService.listIntercompanyMatches(new Date("1970-01-01T00:00:00.000Z"), asOfDate);
      return res.json({ success: true, data });
    } catch (error) { return fail(res, error); }
  }

  static async updateMatch(req: Request, res: Response) {
    try {
      if (!canManageReports(req)) return forbidden(res, "You need Financial Reports management access to update intercompany matching.");
      const data = await ConsolidationWorkflowService.updateIntercompanyMatch(req.params.id, req.body || {}, (req as any).user);
      return res.json({ success: true, data });
    } catch (error) { return fail(res, error); }
  }

  static async importTrialBalance(req: Request, res: Response) {
    try {
      if (!canManageReports(req)) return forbidden(res, "You need Financial Reports management access to import an entity trial balance.");
      const data = await ConsolidationWorkflowService.importTrialBalance(req.body || {}, (req as any).user);
      return res.status(201).json({ success: true, data, message: "Trial balance journal created and sent to the General Ledger approval queue." });
    } catch (error) { return fail(res, error); }
  }

  static async createPortfolioEntity(req: Request, res: Response) {
    try {
      if (!canManageReports(req)) return forbidden(res, "You need Financial Reports management access to add a portfolio company to consolidation.");
      const user = (req as any).user;
      const data = await ForecastEntityService.create({
        name: req.body?.name,
        type: "EXTERNAL_STARTUP",
        base_currency: req.body?.base_currency,
        registration_number: req.body?.registration_number,
        portfolio_company_id: req.body?.portfolio_company_id,
      }, user.id);
      return res.status(201).json({ success: true, data, message: "Portfolio company configured as a consolidation entity." });
    } catch (error) { return fail(res, error); }
  }

  static async eliminations(req: Request, res: Response) {
    try {
      const data = await ConsolidationWorkflowService.listEliminations();
      return res.json({ success: true, data });
    } catch (error) { return fail(res, error); }
  }

  static async submitElimination(req: Request, res: Response) {
    try {
      if (!canManageReports(req)) return forbidden(res, "You need Financial Reports management access to prepare an elimination journal.");
      const data = await ConsolidationWorkflowService.submitElimination(req.body || {}, (req as any).user);
      return res.status(201).json({ success: true, data, message: "Elimination journal submitted for independent review." });
    } catch (error) { return fail(res, error); }
  }

  static async reviewElimination(req: Request, res: Response) {
    try {
      const action = String(req.body?.action || "").toUpperCase();
      const user = (req as any).user;
      if (action === "APPROVE") {
        if (!userHasEffectivePermission(user, "manage_ledger")) return forbidden(res, "Only a ledger approver can post an elimination journal.");
      } else if (!userHasEffectivePermission(user, "manage_financial_reports")) {
        return forbidden(res, "You need Financial Reports management access to review an elimination.");
      }
      const data = await ConsolidationWorkflowService.transitionElimination(req.params.id, action, req.body?.comment, user, getEffectiveRolePermissions(user));
      const message = action === "APPROVE" ? "Elimination approved and posted." : action === "REVIEW" ? "Review completed; elimination sent for approval." : action === "RESUBMIT" ? "Elimination resubmitted for independent review." : "Elimination returned to the preparer.";
      return res.json({ success: true, data, message });
    } catch (error) { return fail(res, error); }
  }
}
