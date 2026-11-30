// @ts-nocheck
/**
 * Routes for bulk employee import (PAY-EMP-009/010, PAY-SEC-012) and external bank file
 * validation / Ready for Bank (PAY-BNK-013). Accepts multipart `file` or JSON `{ csv | content }`.
 */
import type { Request, Response } from "express"
import multer from "multer"
import { PayrollEmployeeImportService, EmployeeImportError } from "../services/payroll/PayrollEmployeeImportService"
import { PayrollBankFileValidatorService } from "../services/payroll/PayrollBankFileValidatorService"

export const importUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } }).single("file")

function bodyText(req: Request, key: string): string {
  const file = (req as any).file
  if (file?.buffer) return file.buffer.toString("utf8")
  return String((req.body ?? {})[key] ?? "")
}

function fail(res: Response, error: any, fallback: string) {
  const status = Number(error?.status) || 500
  if (status >= 500) console.error(fallback, error)
  return res.status(status).json({ success: false, code: error?.code, message: status >= 500 ? fallback : error.message, details: error?.details })
}

export class PayrollImportValidationController {
  static template(req: Request, res: Response) {
    if (String(req.query.format || "").toLowerCase() === "json") {
      return res.json({ success: true, data: { columns: PayrollEmployeeImportService.fieldGuide() } })
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8")
    res.setHeader("Content-Disposition", 'attachment; filename="payroll-employee-import-template.csv"')
    return res.send(PayrollEmployeeImportService.templateCsv())
  }

  static async validate(req: Request, res: Response) {
    try {
      const fileName = (req as any).file?.originalname || req.body?.fileName || null
      const data = await PayrollEmployeeImportService.validate(bodyText(req, "csv"), fileName, (req as any).user)
      return res.status(201).json({ success: true, data })
    } catch (e) { return fail(res, e, "Employee import could not be validated") }
  }

  static async confirm(req: Request, res: Response) {
    try { return res.json({ success: true, data: await PayrollEmployeeImportService.confirm(req.params.id, (req as any).user) }) }
    catch (e) { return fail(res, e, "Employee import could not be confirmed") }
  }

  static async getBatch(req: Request, res: Response) {
    try {
      if (String(req.query.format || "").toLowerCase() === "csv") {
        res.setHeader("Content-Type", "text/csv; charset=utf-8")
        res.setHeader("Content-Disposition", `attachment; filename="employee-import-${req.params.id}-log.csv"`)
        return res.send(await PayrollEmployeeImportService.errorLogCsv(req.params.id))
      }
      return res.json({ success: true, data: await PayrollEmployeeImportService.getBatch(req.params.id) })
    } catch (e) { return fail(res, e, "Employee import batch could not be loaded") }
  }

  static async validateBankFile(req: Request, res: Response) {
    try {
      const data = await PayrollBankFileValidatorService.validate({
        templateId: req.body?.templateId,
        content: bodyText(req, "content"),
        fileName: (req as any).file?.originalname || req.body?.fileName,
        externalFileId: req.body?.externalFileId || undefined,
      }, (req as any).user, req)
      return res.status(201).json({ success: true, data })
    } catch (e) { return fail(res, e, "Bank file could not be validated") }
  }

  static async getExternalBankFile(req: Request, res: Response) {
    try { return res.json({ success: true, data: await PayrollBankFileValidatorService.get(req.params.id) }) }
    catch (e) { return fail(res, e, "Bank file could not be loaded") }
  }

  static async markReady(req: Request, res: Response) {
    try { return res.json({ success: true, data: await PayrollBankFileValidatorService.markReady(req.params.id, (req as any).user, req) }) }
    catch (e) { return fail(res, e, "Bank file could not be marked Ready for Bank") }
  }
}
