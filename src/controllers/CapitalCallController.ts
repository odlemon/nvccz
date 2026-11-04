//@ts-nocheck
import { Request, Response, NextFunction } from "express";
import { CapitalCallService } from "../services/CapitalCallService";

function parseDateOnly(raw: unknown, field: string): Date {
  if (raw == null || raw === "") throw new Error(`${field} is required`);
  const d = raw instanceof Date ? raw : new Date(String(raw));
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid ${field}`);
  return d;
}

export class CapitalCallController {
  static async initiate(req: Request, res: Response, next: NextFunction) {
    try {
      const { fundId } = req.params;
      const userId = req.user?.id;
      if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });

      const { callPercent, targetAmount, paymentDueDate, bankInstructions, transactionDate, purpose } = req.body || {};
      if (bankInstructions == null || String(bankInstructions).trim() === "") {
        return res.status(400).json({ success: false, message: "bankInstructions is required" });
      }

      const data = await CapitalCallService.initiate({
        fundId,
        callPercent,
        targetAmount,
        paymentDueDate: parseDateOnly(paymentDueDate, "paymentDueDate"),
        bankInstructions: String(bankInstructions),
        transactionDate: parseDateOnly(transactionDate, "transactionDate"),
        purpose: String(purpose || ""),
        createdById: userId,
      });

      return res.status(201).json({
        success: true,
        message: "Capital call draft created with LP allocation snapshots. It is not posted until an independent approver approves it.",
        data,
      });
    } catch (e: any) {
      return res.status(400).json({ success: false, message: e?.message || "Error" });
    }
  }

  static async preview(req: Request, res: Response) {
    try {
      const data = await CapitalCallService.previewAllocation({ fundId: req.params.fundId, callPercent: req.body?.callPercent, targetAmount: req.body?.targetAmount });
      return res.json({ success: true, data });
    } catch (e: any) { return res.status(400).json({ success: false, message: e?.message || "Error" }); }
  }

  static async updateDraft(req: Request, res: Response) {
    try {
      const userId = req.user?.id; if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });
      const body = req.body || {};
      const data = await CapitalCallService.updateDraft({ fundId: req.params.fundId, capitalCallId: req.params.capitalCallId, userId, callPercent: body.callPercent, paymentDueDate: parseDateOnly(body.paymentDueDate, "paymentDueDate"), transactionDate: parseDateOnly(body.transactionDate, "transactionDate"), bankInstructions: String(body.bankInstructions || ""), purpose: String(body.purpose || "") });
      return res.json({ success: true, message: "Rejected capital call updated as a draft; submit it again for approval.", data });
    } catch (e: any) { return res.status(400).json({ success: false, message: e?.message || "Error" }); }
  }

  static async submitForApproval(req: Request, res: Response) {
    try {
      const userId = req.user?.id; if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });
      const data = await CapitalCallService.submitForApproval(req.params.fundId, req.params.capitalCallId, userId);
      return res.json({ success: true, message: "Capital call submitted for independent approval.", data });
    } catch (e: any) { return res.status(400).json({ success: false, message: e?.message || "Error" }); }
  }

  static async approve(req: Request, res: Response) {
    try {
      const userId = req.user?.id; if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });
      const data = await CapitalCallService.approve(req.params.fundId, req.params.capitalCallId, userId);
      return res.json({ success: true, message: "Capital call approved and journal entry posted.", data });
    } catch (e: any) { return res.status(400).json({ success: false, message: e?.message || "Error" }); }
  }

  static async reject(req: Request, res: Response) {
    try {
      const userId = req.user?.id; if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });
      const data = await CapitalCallService.reject(req.params.fundId, req.params.capitalCallId, userId, String(req.body?.reason || ""));
      return res.json({ success: true, message: "Capital call rejected with a recorded reason.", data });
    } catch (e: any) { return res.status(400).json({ success: false, message: e?.message || "Error" }); }
  }

  static async addActivityNote(req: Request, res: Response) {
    try {
      const userId = req.user?.id; if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });
      const data = await CapitalCallService.addActivityNote(req.params.fundId, req.params.capitalCallId, userId, String(req.body?.note || ""));
      return res.json({ success: true, message: "Activity note saved.", data });
    } catch (e: any) { return res.status(400).json({ success: false, message: e?.message || "Error" }); }
  }

  static async list(req: Request, res: Response) {
    try {
      const { fundId } = req.params;
      const data = await CapitalCallService.listForFund(fundId);
      return res.json({ success: true, data });
    } catch (e: any) {
      return res.status(400).json({ success: false, message: e?.message || "Error" });
    }
  }

  static async getOne(req: Request, res: Response) {
    try {
      const { fundId, capitalCallId } = req.params;
      const data = await CapitalCallService.getById(fundId, capitalCallId);
      return res.json({ success: true, data });
    } catch (e: any) {
      return res.status(404).json({ success: false, message: e?.message || "Not found" });
    }
  }

  static async lpSummary(req: Request, res: Response) {
    try {
      const { fundId } = req.params;
      const data = await CapitalCallService.fundLpDashboardSummary(fundId);
      return res.json({ success: true, data });
    } catch (e: any) {
      return res.status(400).json({ success: false, message: e?.message || "Error" });
    }
  }

  /** JSON for apps / print; email includes a server-generated PDF with the same fields. */
  static async getNoticeData(req: Request, res: Response) {
    try {
      const { fundId, capitalCallId, allocationId } = req.params;
      const data = await CapitalCallService.getNoticeDataForFrontend(fundId, capitalCallId, allocationId);
      return res.json({ success: true, data });
    } catch (e: any) {
      return res.status(404).json({ success: false, message: e?.message || "Not found" });
    }
  }

  static async sendNotices(req: Request, res: Response) {
    try {
      const { fundId, capitalCallId } = req.params;
      const data = await CapitalCallService.sendNotices(fundId, capitalCallId, req.user?.id);
      return res.json({
        success: true,
        message:
          "Notices sent: HTML + PDF attachment per LP (subject: Capital Call Notice , {fund} , {date}).",
        data,
      });
    } catch (e: any) {
      return res.status(400).json({
        success: false,
        message: e?.message || "Error",
        details: e?.details || undefined,
      });
    }
  }

  static async recordPayment(req: Request, res: Response) {
    try {
      const { fundId, capitalCallId, allocationId } = req.params;
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      const b = req.body || {};
      const { amount } = b;
      if (amount == null) {
        return res.status(400).json({ success: false, message: "amount is required" });
      }
      const transactionDate =
        b.transactionDate != null && b.transactionDate !== ""
          ? parseDateOnly(b.transactionDate, "transactionDate")
          : undefined;
      const cashChartOfAccountId =
        b.cashChartOfAccountId != null && String(b.cashChartOfAccountId).trim() !== ""
          ? String(b.cashChartOfAccountId).trim()
          : undefined;
      const data = await CapitalCallService.recordAllocationPayment({
        fundId,
        capitalCallId,
        allocationId,
        amount,
        createdById: userId,
        transactionDate,
        cashChartOfAccountId,
      });
      return res.json({
        success: true,
        message:
          "Payment recorded and posted to the GL (Dr cash/bank, Cr 1210). Use GET .../allocations/:allocationId/payments for this allocation's ledger, GET .../lp-summary for fund dashboard.",
        data,
      });
    } catch (e: any) {
      return res.status(400).json({ success: false, message: e?.message || "Error" });
    }
  }

  static async listAllocationPayments(req: Request, res: Response) {
    try {
      const { fundId, capitalCallId, allocationId } = req.params;
      const data = await CapitalCallService.listAllocationPayments(fundId, capitalCallId, allocationId);
      return res.json({ success: true, data });
    } catch (e: any) {
      return res.status(404).json({ success: false, message: e?.message || "Not found" });
    }
  }
}
