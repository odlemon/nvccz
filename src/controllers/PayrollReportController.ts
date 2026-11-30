// @ts-nocheck
import { Request, Response } from "express"
import { PayrollReportService, payrollReportDepartmentScope } from "../services/payroll/PayrollReportService"
import { PayrollAuditService } from "../services/payroll/PayrollAuditService"

export class PayrollReportController {
  static async list(req: Request, res: Response) {
    try {
      const scope = await payrollReportDepartmentScope((req as any).user)
      const data = await PayrollReportService.list({ ...(req.query as any), generatedById: scope ? (req as any).user?.id : undefined })
      ;(data as any).departmentScope = scope
      return res.json({ success: true, data })
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error?.message || "Unable to load Payroll reports." })
    }
  }

  static async generate(req: Request, res: Response) {
    try {
      const departmentScope = await payrollReportDepartmentScope((req as any).user)
      const data = await PayrollReportService.generate({ ...req.body, generatedById: req.user?.id, departmentScope })
      // Salary data leaving the system is Sensitive: record which report, for which period (UAT PAY-SEC-009).
      await PayrollAuditService.record({ action: "PAYROLL_REPORT_GENERATED", eventClass: "Sensitive", entityType: "payroll_report", entityId: String((data as any)?.id || req.body?.reportType || ""), entityLabel: (data as any)?.reportName || String(req.body?.reportType || ""), detail: `Generated ${(data as any)?.reportName || req.body?.reportType} for ${req.body?.periodStart || "?"} to ${req.body?.periodEnd || "?"}: ${(data as any)?.rowCount ?? 0} rows${departmentScope ? ` (scoped to ${departmentScope.join(", ") || "no department"})` : ""}.`, actor: (req as any).user, request: req }).catch(() => undefined)
      return res.status(201).json({ success: true, data, message: "Report generated from current Payroll records." })
    } catch (error: any) {
      return res.status(error?.status || 500).json({ success: false, message: error?.message || "Unable to generate Payroll report." })
    }
  }

  static async markReadyForFiling(req: Request, res: Response) {
    try {
      const data = await PayrollReportService.markReadyForFiling(req.params.id, (req as any).user)
      await PayrollAuditService.record({ action: "PAYROLL_REPORT_READY_FOR_FILING", eventClass: "Approval", entityType: "payroll_report", entityId: req.params.id, entityLabel: data.reportName, detail: `Marked ${data.reportName} ready for filing.`, actor: (req as any).user, request: req }).catch(() => undefined)
      return res.json({ success: true, data, message: "Report marked ready for filing." })
    } catch (error: any) {
      if (error?.code === "PAYROLL_REPORT_WITHHELD") {
        await PayrollAuditService.record({ action: "PAYROLL_REPORT_FILING_WITHHELD", eventClass: "Approval", entityType: "payroll_report", entityId: req.params.id, entityLabel: "Statutory schedule", detail: String(error.message).slice(0, 900), actor: (req as any).user, request: req }).catch(() => undefined)
      }
      return res.status(error?.status || 500).json({ success: false, code: error?.code, message: error?.message || "Unable to update the report.", exceptions: error?.exceptions })
    }
  }

  /**
   * GET /reports/:id/export?format=xlsx|pdf (UAT PAY-RPT-010): the saved snapshot as a real Excel workbook or
   * PDF file, built from the same columns and rows the register shows.
   */
  static async export(req: Request, res: Response) {
    try {
      const format = String(req.query.format || "xlsx").toLowerCase()
      if (!["xlsx", "pdf"].includes(format)) return res.status(400).json({ success: false, message: "Choose xlsx or pdf." })
      const { prisma } = await import("../utils/database")
      const report: any = await prisma.payrollReportRun.findUnique({ where: { id: req.params.id } })
      if (!report) return res.status(404).json({ success: false, message: "Payroll report not found." })
      const scope = await payrollReportDepartmentScope((req as any).user)
      if (scope && report.generatedById !== (req as any).user?.id) return res.status(403).json({ success: false, message: "This report is outside your Payroll report access." })
      const columns: string[] = Array.isArray(report.columns) ? report.columns : []
      const rows: any[] = Array.isArray(report.rows) ? report.rows : []
      const norm = (v: string) => String(v).replace(/[^a-z]/gi, "").toLowerCase()
      const cell = (row: any, col: string) => {
        const key = Object.keys(row || {}).find((k) => norm(k) === norm(col))
        const v = key ? row[key] : ""
        return v == null ? "" : v
      }
      const table = rows.map((r) => columns.map((c) => cell(r, c)))
      const day = (d: any) => new Date(d).toISOString().slice(0, 10)
      const base = `payroll-${report.reportType}-${day(report.periodStart)}`
      const title = `${report.reportName} (${day(report.periodStart)} to ${day(report.periodEnd)})`
      if (format === "xlsx") {
        const XLSX = require("xlsx")
        const ws = XLSX.utils.aoa_to_sheet([[title], [], columns, ...table])
        const wb = XLSX.utils.book_new()
        XLSX.utils.book_append_sheet(wb, ws, "Report")
        const buf: Buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" })
        res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        res.setHeader("Content-Disposition", `attachment; filename="${base}.xlsx"`)
        await PayrollAuditService.record({ action: "PAYROLL_REPORT_EXPORTED", eventClass: "Sensitive", entityType: "payroll_report", entityId: report.id, entityLabel: report.reportName, detail: `Exported ${report.reportName} as Excel: ${rows.length} rows.`, actor: (req as any).user, request: req }).catch(() => undefined)
        return res.end(buf)
      }
      const PDFDocument = require("pdfkit")
      const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 28, compress: false })
      const chunks: Buffer[] = []
      doc.on("data", (c: Buffer) => chunks.push(c))
      const done = new Promise<Buffer>((resolve) => doc.on("end", () => resolve(Buffer.concat(chunks))))
      doc.fontSize(13).text(title)
      doc.moveDown(0.3).fontSize(8).text(`Rows: ${rows.length}. Generated ${new Date(report.generatedAt).toISOString()}. Confidential Payroll information.`)
      doc.moveDown(0.6)
      const width = doc.page.width - 56
      const colW = width / Math.max(1, columns.length)
      const line = (vals: any[], bold = false) => {
        if (doc.y > doc.page.height - 50) doc.addPage()
        const y = doc.y
        doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(6.5)
        let h = 0
        vals.forEach((v, i) => { const t = String(v); doc.text(t, 28 + i * colW, y, { width: colW - 3 }); h = Math.max(h, doc.heightOfString(t, { width: colW - 3 })) })
        doc.x = 28; doc.y = y + h + 3
      }
      line(columns, true)
      for (const r of table) line(r)
      doc.end()
      const pdf = await done
      res.setHeader("Content-Type", "application/pdf")
      res.setHeader("Content-Disposition", `attachment; filename="${base}.pdf"`)
      await PayrollAuditService.record({ action: "PAYROLL_REPORT_EXPORTED", eventClass: "Sensitive", entityType: "payroll_report", entityId: report.id, entityLabel: report.reportName, detail: `Exported ${report.reportName} as PDF: ${rows.length} rows.`, actor: (req as any).user, request: req }).catch(() => undefined)
      return res.end(pdf)
    } catch (error: any) {
      return res.status(error?.status || 500).json({ success: false, message: error?.message || "Unable to export the Payroll report." })
    }
  }
}
