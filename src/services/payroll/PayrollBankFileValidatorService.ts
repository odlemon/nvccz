// @ts-nocheck
/**
 * External bank file format validator (UAT PAY-BNK-013).
 *
 * Checks an externally prepared bank file against a bank file profile (PayrollBankFileService):
 * header on/off, delimiter, column count per row (missing columns or extra ones from a stray
 * delimiter), required fields (payment reference, account number, amount) and amount numeric > 0.
 * Every validation is stored; "Ready for Bank" is refused while the latest validation has errors.
 * Account numbers never appear in stored errors or audit text (masked).
 *
 * Tables: scripts/sql/payroll_import_and_bank_validation.sql (outside Prisma).
 */
import { createHash, randomBytes, randomUUID } from "crypto"
import Decimal from "decimal.js"
import { prisma } from "../../utils/database"
import { PayrollAuditService } from "./PayrollAuditService"
import { PayrollBankFileService, BankFileError } from "./PayrollBankFileService"
import { parseCsv } from "./PayrollEmployeeImportService"
import { maskAccount } from "../../utils/maskAccount"

const REQUIRED_FIELDS = ["Payment Reference", "Account Number", "Payment Amount (Net Pay)"]

function actorName(user: any) {
  return user ? `${user.firstName ?? ""} ${user.lastName ?? ""}`.trim() || user.email || null : null
}

export class PayrollBankFileValidatorService {
  /** Pure check against a profile; returns row-numbered errors (row = physical line in the file). */
  static check(profile: any, content: string) {
    const errors: { row: number; column?: string; message: string }[] = []
    const columns: string[] = profile.columnOrder
    const lines = parseCsv(String(content ?? ""), profile.delimiter)
    let total = new Decimal(0)
    let dataRows = 0
    // Duplicate payments (UAT PAY-BNK-012): a repeated payment reference, or the same
    // employee paid twice into the same account, would pay someone twice.
    const seenReference = new Map<string, number>()
    const seenPayee = new Map<string, number>()
    for (const f of REQUIRED_FIELDS) {
      if (!columns.includes(f)) errors.push({ row: 0, column: f, message: `Profile "${profile.name}" has no ${f} column, so files on it cannot be checked for it.` })
    }
    lines.forEach((cells, i) => {
      const row = i + 1
      if (cells.length === 1 && !String(cells[0]).trim()) return // blank line
      if (profile.hasHeader && i === 0) {
        const got = cells.map((c) => String(c).trim())
        if (got.length !== columns.length || got.some((c, k) => c.toLowerCase() !== columns[k].toLowerCase())) {
          errors.push({ row, message: `Header does not match the profile. Expected: ${columns.join(profile.delimiter)}` })
        }
        return
      }
      dataRows++
      if (cells.length !== columns.length) {
        errors.push({
          row,
          message: cells.length > columns.length
            ? `Row has ${cells.length} columns, profile expects ${columns.length} (extra column, likely a stray delimiter "${profile.delimiter === "\t" ? "TAB" : profile.delimiter}")`
            : `Row has ${cells.length} columns, profile expects ${columns.length} (missing column)`,
        })
        return // field positions are unreliable once the count is wrong
      }
      const val = (name: string) => { const k = columns.indexOf(name); return k < 0 ? null : String(cells[k] ?? "").trim() }
      for (const f of REQUIRED_FIELDS) {
        const v = val(f)
        if (v !== null && !v) errors.push({ row, column: f, message: `${f} is missing` })
      }
      const amount = val("Payment Amount (Net Pay)")
      if (amount) {
        if (!/^\d+(\.\d{1,2})?$/.test(amount) || !(Number(amount) > 0)) errors.push({ row, column: "Payment Amount (Net Pay)", message: `Amount "${amount}" must be a number greater than 0 with at most 2 decimals` })
        else total = total.plus(amount)
      }
      const acct = val("Account Number")
      if (acct && !/^[0-9A-Za-z-]+$/.test(acct)) errors.push({ row, column: "Account Number", message: `Account number ${maskAccount(acct)} contains invalid characters` })
      const ref = val("Payment Reference")
      if (ref) {
        const key = ref.toLowerCase()
        const first = seenReference.get(key)
        if (first) errors.push({ row, column: "Payment Reference", message: `Duplicate payment: reference ${ref} is already used on row ${first}` })
        else seenReference.set(key, row)
      }
      if (acct) {
        const name = String(val("Employee Name") ?? val("Employee Number") ?? "").toLowerCase()
        const key = `${name}|${acct.toLowerCase()}`
        const first = seenPayee.get(key)
        if (first) errors.push({ row, column: "Account Number", message: `Duplicate payment: the same employee and account ${maskAccount(acct)} already appear on row ${first}` })
        else seenPayee.set(key, row)
      }
    })
    if (!dataRows) errors.push({ row: 0, message: "The file has no payment rows." })
    return { errors, rowCount: dataRows, totalAmount: total.toFixed(2) }
  }

  /** Validate (and store) a file; creates the external file record on first upload. */
  static async validate(input: { templateId: string; content: string; fileName?: string; externalFileId?: string }, user: any, request?: any) {
    const profile = await PayrollBankFileService.getProfile(String(input.templateId || ""))
    if (!profile) throw new BankFileError(404, "PROFILE_NOT_FOUND", "Choose an existing bank file profile.")
    if (!String(input.content ?? "").trim()) throw new BankFileError(400, "EMPTY_FILE", "Upload the bank file to validate.")
    let fileId = input.externalFileId || null
    let reference: string
    if (fileId) {
      const [f] = await prisma.$queryRawUnsafe(`SELECT * FROM payroll_external_bank_files WHERE id = ? OR reference = ?`, fileId, fileId)
      if (!f) throw new BankFileError(404, "FILE_NOT_FOUND", "External bank file not found.")
      if (f.status === "READY_FOR_BANK") throw new BankFileError(409, "ALREADY_READY", "This file is already marked Ready for Bank.")
      fileId = f.id
      reference = f.reference
    } else {
      fileId = randomUUID()
      reference = `EXTBF-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomBytes(3).toString("hex").toUpperCase()}`
      await prisma.$executeRawUnsafe(
        `INSERT INTO payroll_external_bank_files (id, reference, template_id, file_name, status, created_by_name) VALUES (?,?,?,?,?,?)`,
        fileId, reference, profile.id, input.fileName || null, "VALIDATION_FAILED", actorName(user),
      )
    }
    const result = PayrollBankFileValidatorService.check(profile, input.content)
    const validationId = randomUUID()
    const status = result.errors.length ? "VALIDATION_FAILED" : "VALIDATED"
    await prisma.$executeRawUnsafe(
      `INSERT INTO payroll_bank_file_validations (id, external_file_id, template_id, file_name, checksum_sha256, row_count, error_count, total_amount, errors_json, content, validated_by_name) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      validationId, fileId, profile.id, input.fileName || null, createHash("sha256").update(String(input.content)).digest("hex"),
      result.rowCount, result.errors.length, result.totalAmount, JSON.stringify(result.errors), String(input.content), actorName(user),
    )
    await prisma.$executeRawUnsafe(
      `UPDATE payroll_external_bank_files SET status = ?, latest_validation_id = ?, template_id = ?, file_name = COALESCE(?, file_name) WHERE id = ?`,
      status, validationId, profile.id, input.fileName || null, fileId,
    )
    await PayrollAuditService.record({
      action: result.errors.length ? "BANK_FILE_VALIDATION_FAILED" : "BANK_FILE_VALIDATED", eventClass: "Change",
      entityType: "external_bank_file", entityId: fileId, entityLabel: reference,
      detail: `${input.fileName || "Bank file"} against profile ${profile.name}: ${result.rowCount} rows, ${result.errors.length} errors${result.errors.length ? ` (rows ${[...new Set(result.errors.map((e) => e.row))].join(", ")})` : ""}.`,
      actor: user, request,
    })
    return { externalFileId: fileId, reference, validationId, status, profile: { id: profile.id, name: profile.name }, ...result }
  }

  static async get(id: string) {
    const [f] = await prisma.$queryRawUnsafe(`SELECT * FROM payroll_external_bank_files WHERE id = ? OR reference = ?`, id, id)
    if (!f) throw new BankFileError(404, "FILE_NOT_FOUND", "External bank file not found.")
    const validations = await prisma.$queryRawUnsafe(
      `SELECT id, file_name, row_count, error_count, total_amount, errors_json, validated_by_name, validated_at FROM payroll_bank_file_validations WHERE external_file_id = ? ORDER BY validated_at DESC`, f.id)
    return {
      id: f.id, reference: f.reference, templateId: f.template_id, fileName: f.file_name, status: f.status,
      latestValidationId: f.latest_validation_id, readyBy: f.ready_by_name, readyAt: f.ready_at,
      validations: validations.map((v) => ({ id: v.id, fileName: v.file_name, rowCount: Number(v.row_count), errorCount: Number(v.error_count), totalAmount: String(v.total_amount), errors: JSON.parse(v.errors_json), validatedBy: v.validated_by_name, validatedAt: v.validated_at })),
    }
  }

  static async markReady(id: string, user: any, request?: any) {
    const f = await PayrollBankFileValidatorService.get(id)
    const latest = f.validations.find((v) => v.id === f.latestValidationId)
    if (f.status === "READY_FOR_BANK") throw new BankFileError(409, "ALREADY_READY", "This file is already marked Ready for Bank.")
    if (!latest || latest.errorCount > 0) {
      await PayrollAuditService.record({
        action: "BANK_FILE_READY_REFUSED", eventClass: "Security", entityType: "external_bank_file", entityId: f.id, entityLabel: f.reference,
        detail: `Ready for Bank refused: latest validation ${latest ? `has ${latest.errorCount} errors` : "missing"}.`, actor: user, request,
      })
      throw new BankFileError(409, "VALIDATION_ERRORS", latest
        ? `The latest validation has ${latest.errorCount} error(s) (rows ${[...new Set(latest.errors.map((e) => e.row))].join(", ")}). Upload a corrected file and validate it first.`
        : "Validate the file before marking it Ready for Bank.", { errors: latest?.errors ?? [] })
    }
    await prisma.$executeRawUnsafe(
      `UPDATE payroll_external_bank_files SET status = 'READY_FOR_BANK', ready_by_name = ?, ready_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND status = 'VALIDATED'`,
      actorName(user), f.id,
    )
    await PayrollAuditService.record({
      action: "BANK_FILE_READY_FOR_BANK", eventClass: "Release", entityType: "external_bank_file", entityId: f.id, entityLabel: f.reference,
      detail: `Marked Ready for Bank after clean validation ${latest.id} (${latest.rowCount} rows, total ${latest.totalAmount}).`, actor: user, request,
    })
    return PayrollBankFileValidatorService.get(f.id)
  }
}
