// @ts-nocheck
import { Request, Response } from "express"
import { PayrollReportService } from "../services/payroll/PayrollReportService"
import { PayrollAuditService } from "../services/payroll/PayrollAuditService"

export class PayrollReportController {
  static async list(req: Request, res: Response) {
    try {
      const data = await PayrollReportService.list(req.query)
      return res.json({ success: true, data })
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error?.message || "Unable to load Payroll reports." })
    }
  }

  static async generate(req: Request, res: Response) {
    try {
      const data = await PayrollReportService.generate({ ...req.body, generatedById: req.user?.id })
      // Salary data leaving the system is Sensitive: record which report, for which period (UAT PAY-SEC-009).
      await PayrollAuditService.record({ action: "PAYROLL_REPORT_GENERATED", eventClass: "Sensitive", entityType: "payroll_report", entityId: String((data as any)?.id || req.body?.reportType || ""), entityLabel: (data as any)?.reportName || String(req.body?.reportType || ""), detail: `Generated ${(data as any)?.reportName || req.body?.reportType} for ${req.body?.periodStart || "?"} to ${req.body?.periodEnd || "?"}: ${(data as any)?.rowCount ?? 0} rows.`, actor: (req as any).user, request: req }).catch(() => undefined)
      return res.status(201).json({ success: true, data, message: "Report generated from current Payroll records." })
    } catch (error: any) {
      return res.status(error?.status || 500).json({ success: false, message: error?.message || "Unable to generate Payroll report." })
    }
  }
}
