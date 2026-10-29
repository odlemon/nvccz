// @ts-nocheck
import { Request, Response } from "express"
import { PayrollReportService } from "../services/payroll/PayrollReportService"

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
      return res.status(201).json({ success: true, data, message: "Report generated from current Payroll records." })
    } catch (error: any) {
      return res.status(error?.status || 500).json({ success: false, message: error?.message || "Unable to generate Payroll report." })
    }
  }
}
