// @ts-nocheck
/**
 * Payroll bank file: profiles with validation rules, run readiness, preview, generation and the
 * secured file register.
 *
 * No payment is ever made from here. The output is a text file a person uploads to the bank's own
 * channel. Account numbers appear only inside the generated file; every API response that is not the
 * file itself, every audit row and every error message carries the masked form (*******3219).
 *
 * Tables are managed outside Prisma (scripts/sql/payroll_bank_files.sql), like payroll_audit_events.
 */
import { createHash, randomBytes } from "crypto"
import Decimal from "decimal.js"
import { prisma } from "../../utils/database"
import { PayrollAuditService } from "./PayrollAuditService"
import { maskAccount } from "../../utils/maskAccount"

export const BANK_FILE_FIELDS = [
  "Employee Name",
  "Bank Name",
  "Branch Code",
  "Account Number",
  "Payment Amount (Net Pay)",
  "Payment Reference",
] as const

// Only a finalised run carries calculated net pay. An APPROVED run that has not been processed
// would pay stale or zero amounts (PAY-E2E-006), so it is not eligible.
export const ELIGIBLE_RUN_STATUSES = ["COMPLETED"]

const DELIMITERS = [",", ";", "|", "\t"]

export class BankFileError extends Error {
  status: number
  code: string
  details?: any
  constructor(status: number, code: string, message: string, details?: any) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

export { maskAccount }

function money2(value: any): string {
  // Decimal half-up, not Number#toFixed: a ZiG leg of 6343.945 printed 6343.94 because the
  // binary double is just below .945 (UAT PAY-FX-005).
  try {
    return new Decimal(String(value ?? 0)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
  } catch {
    return "0.00"
  }
}

function cents(value: any): number {
  // Same half-up rule as money2, so a file's total always equals the sum of its rows.
  return Number(money2(value).replace(".", ""))
}

function statusLabel(status: string): string {
  switch (String(status || "").toUpperCase()) {
    case "DRAFT": return "a draft"
    case "PENDING_APPROVAL": return "pending approval"
    case "APPROVED": return "approved"
    case "PROCESSING": return "still processing"
    case "COMPLETED": return "completed"
    case "FAILED": return "failed"
    case "CANCELLED": return "cancelled"
    default: return String(status || "unknown").toLowerCase()
  }
}

export type ProfileRules = {
  strictValidation: boolean
  branchCodeRule: "REQUIRED" | "OPTIONAL"
  branchCodeDigitsOnly: boolean
  branchCodeLength: number | null
  /** Currency this file pays (UAT PAY-FX-007). Each employee is paid only their net in
   *  this currency; their other currency leg goes on that currency's own profile. */
  paymentCurrency: "USD" | "ZIG"
}

const DEFAULT_RULES: ProfileRules = {
  strictValidation: true,
  branchCodeRule: "REQUIRED",
  branchCodeDigitsOnly: false,
  branchCodeLength: null,
  paymentCurrency: "USD",
}

function parseColumns(raw: any): string[] {
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw
    return Array.isArray(parsed) ? parsed.map((c) => String(c)) : []
  } catch {
    return []
  }
}

function shapeProfile(t: any, r?: any) {
  const rules: ProfileRules = r
    ? {
        strictValidation: Boolean(Number(r.strict_validation)),
        branchCodeRule: String(r.branch_code_rule).toUpperCase() === "OPTIONAL" ? "OPTIONAL" : "REQUIRED",
        branchCodeDigitsOnly: Boolean(Number(r.branch_code_digits_only)),
        branchCodeLength: r.branch_code_length == null ? null : Number(r.branch_code_length),
        paymentCurrency: String(r.payment_currency || "USD").toUpperCase() === "ZIG" ? "ZIG" : "USD",
      }
    : { ...DEFAULT_RULES }
  return {
    id: t.id,
    name: t.name,
    bankName: t.bankName,
    delimiter: t.delimiter,
    delimiterLabel: t.delimiter === "|" ? "Pipe" : t.delimiter === ";" ? "Semicolon" : t.delimiter === "\t" ? "Tab" : "Comma",
    hasHeader: Boolean(t.hasHeader),
    columnOrder: parseColumns(t.columnOrder),
    isActive: Boolean(t.isActive),
    updatedAt: t.updatedAt,
    rules,
  }
}

async function rulesFor(ids: string[]): Promise<Map<string, any>> {
  const map = new Map<string, any>()
  if (!ids.length) return map
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT * FROM payroll_bank_file_profile_rules WHERE template_id IN (${ids.map(() => "?").join(",")})`,
      ...ids,
    )
    for (const r of rows) map.set(r.template_id, r)
  } catch (err) {
    console.error("[payroll-bank-file] profile rules unavailable (run db migration)", err?.message || err)
  }
  return map
}

function csvField(value: any, delimiter: string): string {
  const s = String(value ?? "")
  if (s.includes(delimiter) || s.includes('"') || s.includes("\n") || s.includes("\r")) return `"${s.replace(/"/g, '""')}"`
  return s
}

export class PayrollBankFileService {
  static maskAccount = maskAccount

  // ------------------------------------------------------------------ profiles
  static async listProfiles() {
    const templates = await prisma.bankFileTemplate.findMany({ orderBy: [{ isActive: "desc" }, { name: "asc" }] })
    const rules = await rulesFor(templates.map((t) => t.id))
    return templates.map((t) => shapeProfile(t, rules.get(t.id)))
  }

  static async getProfile(id: string) {
    const t = await prisma.bankFileTemplate.findUnique({ where: { id } })
    if (!t) return null
    const rules = await rulesFor([id])
    return shapeProfile(t, rules.get(id))
  }

  /** Validates a profile body; throws BankFileError listing every problem at once. */
  static validateProfileInput(body: any) {
    const problems: string[] = []
    const name = String(body?.name ?? "").trim()
    const bankName = String(body?.bankName ?? "").trim()
    if (!name) problems.push("Profile name is required.")
    if (!bankName) problems.push("Bank name is required.")
    let delimiter = String(body?.delimiter ?? ",")
    if (delimiter === "TAB") delimiter = "\t"
    if (!DELIMITERS.includes(delimiter)) problems.push("Separator must be comma, semicolon, pipe or tab.")
    const columns: string[] = (Array.isArray(body?.columnOrder) ? body.columnOrder : [])
      .map((c: any) => String(c).trim())
      .filter(Boolean)
    if (!columns.length) problems.push("Choose at least one column for the file.")
    const unknown = columns.filter((c) => !(BANK_FILE_FIELDS as readonly string[]).includes(c))
    if (unknown.length) problems.push(`Unknown column(s): ${unknown.join(", ")}.`)
    if (new Set(columns).size !== columns.length) problems.push("A column can appear only once.")
    if (columns.length && !columns.includes("Account Number")) problems.push("Account Number must be one of the columns, otherwise the bank cannot credit anyone.")
    if (columns.length && !columns.includes("Payment Amount (Net Pay)")) problems.push("Payment Amount (Net Pay) must be one of the columns.")
    const r = body?.rules ?? {}
    const rawLen = r.branchCodeLength
    let branchCodeLength: number | null = null
    if (rawLen !== undefined && rawLen !== null && String(rawLen).trim() !== "") {
      const n = Number(rawLen)
      if (!Number.isInteger(n) || n < 1 || n > 20) problems.push("Branch code length must be a whole number between 1 and 20.")
      else branchCodeLength = n
    }
    if (problems.length) throw new BankFileError(400, "BANK_FILE_PROFILE_INVALID", problems.join(" "), { problems })
    const rules: ProfileRules = {
      strictValidation: r.strictValidation !== false,
      branchCodeRule: String(r.branchCodeRule || "REQUIRED").toUpperCase() === "OPTIONAL" ? "OPTIONAL" : "REQUIRED",
      branchCodeDigitsOnly: r.branchCodeDigitsOnly === true,
      branchCodeLength,
      paymentCurrency: String(r.paymentCurrency || "USD").toUpperCase() === "ZIG" ? "ZIG" : "USD",
    }
    return { name, bankName, delimiter, hasHeader: body?.hasHeader !== false, columns, rules, isActive: body?.isActive !== false }
  }

  static async saveProfile(body: any, user: any, id?: string, request?: any) {
    const v = this.validateProfileInput(body)
    const duplicate = await prisma.bankFileTemplate.findFirst({ where: { name: v.name, ...(id ? { NOT: { id } } : {}) } })
    if (duplicate) throw new BankFileError(409, "BANK_FILE_PROFILE_DUPLICATE", `A bank file profile named "${v.name}" already exists.`)
    const data = {
      name: v.name,
      bankName: v.bankName,
      delimiter: v.delimiter,
      hasHeader: v.hasHeader,
      columnOrder: JSON.stringify(v.columns),
      isActive: v.isActive,
    }
    let saved
    if (id) {
      const existing = await prisma.bankFileTemplate.findUnique({ where: { id } })
      if (!existing) throw new BankFileError(404, "BANK_FILE_PROFILE_NOT_FOUND", "Bank file profile not found.")
      saved = await prisma.bankFileTemplate.update({ where: { id }, data })
    } else {
      saved = await prisma.bankFileTemplate.create({ data: { ...data, createdById: user.id } })
    }
    await prisma.$executeRawUnsafe(
      `INSERT INTO payroll_bank_file_profile_rules (template_id, strict_validation, branch_code_rule, branch_code_digits_only, branch_code_length, payment_currency)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE strict_validation = VALUES(strict_validation), branch_code_rule = VALUES(branch_code_rule),
         branch_code_digits_only = VALUES(branch_code_digits_only), branch_code_length = VALUES(branch_code_length),
         payment_currency = VALUES(payment_currency), updated_at = CURRENT_TIMESTAMP(3)`,
      saved.id,
      v.rules.strictValidation ? 1 : 0,
      v.rules.branchCodeRule,
      v.rules.branchCodeDigitsOnly ? 1 : 0,
      v.rules.branchCodeLength,
      v.rules.paymentCurrency,
    )
    await PayrollAuditService.record({
      action: id ? "Bank file profile updated" : "Bank file profile created",
      eventClass: "Change",
      entityType: "payroll_bank_file_profile",
      entityId: saved.id,
      entityLabel: saved.name,
      detail: `Separator ${v.delimiter === "\t" ? "tab" : v.delimiter}; header ${v.hasHeader ? "on" : "off"}; columns ${v.columns.join(" | ")}; ${v.rules.strictValidation ? "strict" : "lenient"} validation; branch code ${v.rules.branchCodeRule.toLowerCase()}`,
      actor: user,
      request,
    })
    return this.getProfile(saved.id)
  }

  static async deleteProfile(id: string, user: any, request?: any) {
    const t = await prisma.bankFileTemplate.findUnique({ where: { id } })
    if (!t) throw new BankFileError(404, "BANK_FILE_PROFILE_NOT_FOUND", "Bank file profile not found.")
    const used = await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM payroll_bank_files WHERE template_id = ?`, id)
    if (Number(used?.[0]?.n ?? 0) > 0) {
      throw new BankFileError(409, "BANK_FILE_PROFILE_IN_USE", `"${t.name}" has generated files on record and cannot be deleted. Deactivate it instead.`)
    }
    await prisma.bankFileTemplate.delete({ where: { id } })
    await prisma.$executeRawUnsafe(`DELETE FROM payroll_bank_file_profile_rules WHERE template_id = ?`, id)
    await PayrollAuditService.record({ action: "Bank file profile deleted", eventClass: "Change", entityType: "payroll_bank_file_profile", entityId: id, entityLabel: t.name, actor: user, request })
  }

  // ---------------------------------------------------------------------- runs
  static async listRuns() {
    const runs = await prisma.payrollRun.findMany({
      orderBy: { createdAt: "desc" },
      take: 60,
      include: { currency: { select: { code: true } }, employeePayrolls: { select: { netPay: true } } },
    })
    const files = await prisma.$queryRawUnsafe(
      `SELECT payroll_run_id, COUNT(*) AS n, MAX(generated_at) AS last_at FROM payroll_bank_files GROUP BY payroll_run_id`,
    )
    const byRun = new Map(files.map((f) => [f.payroll_run_id, f]))
    return runs.map((r) => {
      const eligible = ELIGIBLE_RUN_STATUSES.includes(String(r.status))
      const f = byRun.get(r.id)
      return {
        id: r.id,
        name: r.name,
        payPeriod: r.payPeriod,
        status: r.status,
        approvalStatus: r.approvalStatus,
        approved: eligible,
        currency: r.currency?.code ?? "USD",
        staffCount: r.employeePayrolls.length,
        totalNetPay: r.employeePayrolls.reduce((s, e) => s + cents(e.netPay), 0) / 100,
        approvedAt: r.approvedAt,
        filesGenerated: f ? Number(f.n) : 0,
        lastGeneratedAt: f?.last_at ?? null,
        notReadyReason: eligible ? null : `This run is ${statusLabel(r.status)}. A bank file can only be generated from an approved and finalised payroll run.`,
      }
    })
  }

  // ------------------------------------------------------------------- evaluate
  static async evaluate(runId: string, profileId: string) {
    const run = await prisma.payrollRun.findUnique({
      where: { id: runId },
      include: {
        currency: { select: { code: true } },
        employeePayrolls: { include: { employee: { include: { user: true } }, legs: true } },
      },
    })
    if (!run) throw new BankFileError(404, "BANK_FILE_RUN_NOT_FOUND", "Payroll run not found.")
    const profile = await this.getProfile(profileId)
    if (!profile) throw new BankFileError(404, "BANK_FILE_PROFILE_NOT_FOUND", "Bank file profile not found.")

    const blockers: string[] = []
    if (!ELIGIBLE_RUN_STATUSES.includes(String(run.status))) {
      blockers.push(`Payroll run ${run.payPeriod || run.name} is ${statusLabel(run.status)}. A bank file can only be generated from an approved and finalised payroll run.`)
    }
    if (!profile.isActive) blockers.push(`Profile "${profile.name}" is inactive.`)
    if (!run.employeePayrolls.length) blockers.push(`Payroll run ${run.payPeriod || run.name} has no employee payroll lines.`)

    const cols = profile.columnOrder
    const rules = profile.rules
    const rows: any[] = []
    const issues: any[] = []
    const excluded: any[] = []
    const severity = rules.strictValidation ? "error" : "warning"

    const payCcy = profile.rules.paymentCurrency
    for (const ep of run.employeePayrolls) {
      // Pay only the net in this profile's currency. Per-currency legs are authoritative;
      // an employee without legs is a single-currency USD employee.
      const legs = (ep as any).legs || []
      const leg = legs.find((l: any) => String(l.currencyCode || "").toUpperCase() === payCcy)
      const legNet = legs.length ? (leg ? leg.netPay : 0) : payCcy === "USD" ? ep.netPay : 0
      if (!(Number(legNet) > 0)) {
        // Zero or negative pay is excluded, never paid, and never dropped silently (UAT PAY-BNK-007).
        const totalNet = legs.length ? legs.reduce((sum: number, l: any) => sum + Number(l.netPay || 0), 0) : Number(ep.netPay || 0)
        if (!(totalNet > 0)) {
          const e0 = ep.employee
          excluded.push({ employeeNumber: e0.employeeNumber, employeeName: `${e0.user?.firstName ?? ""} ${e0.user?.lastName ?? ""}`.trim(), netPay: money2(totalNet), reason: totalNet < 0 ? "Net pay is negative: not paid." : "Net pay is zero: not paid." })
        }
        continue
      }
      const e = ep.employee
      const name = `${e.user?.firstName ?? ""} ${e.user?.lastName ?? ""}`.trim()
      const row = {
        employeeNumber: e.employeeNumber,
        employeeName: name,
        bankName: String(e.bankName ?? "").trim(),
        branchCode: String(e.branchCode ?? "").trim(),
        accountNumber: String(e.accountNumber ?? "").trim(),
        amount: money2(legNet),
        reference: String(e.employeeNumber ?? "").trim(),
      }
      const who = `${row.employeeNumber || "Employee"} ${name}`.trim()
      const add = (field: string, code: string, message: string) => issues.push({ employeeNumber: row.employeeNumber, employeeName: name, field, code, severity, message: `${who}: ${message}` })
      if (cols.includes("Employee Name") && !row.employeeName) add("Employee Name", "MISSING", "Employee Name is missing.")
      if (cols.includes("Bank Name") && !row.bankName) add("Bank Name", "MISSING", "Bank Name is missing.")
      if (cols.includes("Branch Code")) {
        if (!row.branchCode) {
          if (rules.branchCodeRule === "REQUIRED") add("Branch Code", "MISSING", "Branch Code is missing.")
        } else {
          if (rules.branchCodeDigitsOnly && !/^\d+$/.test(row.branchCode)) add("Branch Code", "FORMAT", "Branch Code must contain digits only.")
          if (rules.branchCodeLength && row.branchCode.length !== rules.branchCodeLength) add("Branch Code", "LENGTH", `Branch Code must be exactly ${rules.branchCodeLength} characters.`)
        }
      }
      if (cols.includes("Account Number")) {
        if (!row.accountNumber) add("Account Number", "MISSING", "Account Number is missing.")
        else if (/[\s,;|"]/.test(row.accountNumber)) add("Account Number", "FORMAT", `Account Number ${maskAccount(row.accountNumber)} contains spaces or separator characters.`)
      }
      if (cols.includes("Payment Amount (Net Pay)") && !(Number(row.amount) > 0)) add("Payment Amount (Net Pay)", "AMOUNT", "Net pay is zero or negative.")
      if (cols.includes("Payment Reference") && !row.reference) add("Payment Reference", "MISSING", "Payment Reference is missing.")
      rows.push(row)
    }

    if (run.employeePayrolls.length && !rows.length) {
      blockers.push(`No employee in ${run.payPeriod || run.name} has a ${payCcy} net payment. Choose the bank profile for the currency being paid.`)
    }

    // Two recipients paid into the same account, or the same employee twice, is never a
    // formatting nit: it pays money to the wrong place. Always blocking (PAY-BNK-012).
    const seenAccount = new Map<string, string>()
    const seenEmployee = new Set<string>()
    for (const r of rows) {
      const who = `${r.employeeNumber || "Employee"} ${r.employeeName}`.trim()
      if (r.employeeNumber) {
        if (seenEmployee.has(r.employeeNumber)) issues.push({ employeeNumber: r.employeeNumber, employeeName: r.employeeName, field: "Employee", code: "DUPLICATE", severity: "error", message: `${who}: appears more than once in this payment file.` })
        seenEmployee.add(r.employeeNumber)
      }
      const acct = `${r.bankName.toUpperCase()}|${r.accountNumber}`
      if (r.accountNumber) {
        const first = seenAccount.get(acct)
        if (first) issues.push({ employeeNumber: r.employeeNumber, employeeName: r.employeeName, field: "Account Number", code: "DUPLICATE", severity: "error", message: `${who}: account ${maskAccount(r.accountNumber)} is also used by ${first}.` })
        else seenAccount.set(acct, who)
      }
    }

    const totalCents = rows.reduce((s, r) => s + cents(r.amount), 0)
    const errors = issues.filter((i) => i.severity === "error")
    return {
      run: { id: run.id, name: run.name, payPeriod: run.payPeriod, status: run.status, currency: payCcy },
      profile,
      rows,
      issues,
      excluded,
      blockers,
      staffCount: rows.length,
      totalNetPay: totalCents / 100,
      canGenerate: blockers.length === 0 && errors.length === 0,
    }
  }

  private static fieldValue(field: string, r: any, masked: boolean): string {
    switch (field) {
      case "Employee Name": return r.employeeName
      case "Bank Name": return r.bankName
      case "Branch Code": return r.branchCode
      case "Account Number": return masked ? maskAccount(r.accountNumber) : r.accountNumber
      case "Payment Amount (Net Pay)": return r.amount
      case "Payment Reference": return r.reference
      default: return ""
    }
  }

  private static render(ev: any, masked: boolean): string {
    const { profile, rows } = ev
    const d = profile.delimiter
    const lines: string[] = []
    if (profile.hasHeader) lines.push(profile.columnOrder.map((c) => csvField(c, d)).join(d))
    for (const r of rows) lines.push(profile.columnOrder.map((c) => csvField(this.fieldValue(c, r, masked), d)).join(d))
    return lines.join("\n") + "\n"
  }

  /** What the file will look like, with account numbers masked, plus validation and totals. */
  static async preview(runId: string, profileId: string) {
    const ev = await this.evaluate(runId, profileId)
    const text = ev.rows.length ? this.render(ev, true) : ""
    return {
      run: ev.run,
      profile: ev.profile,
      staffCount: ev.staffCount,
      totalNetPay: ev.totalNetPay,
      canGenerate: ev.canGenerate,
      blockers: ev.blockers,
      issues: ev.issues,
      excluded: ev.excluded,
      lines: text ? text.replace(/\n$/, "").split("\n") : [],
      rows: ev.rows.map((r) => ({
        employeeNumber: r.employeeNumber,
        employeeName: r.employeeName,
        bankName: r.bankName,
        branchCode: r.branchCode,
        accountNumberMasked: maskAccount(r.accountNumber),
        amount: r.amount,
        reference: r.reference,
      })),
    }
  }

  // ------------------------------------------------------------------- generate
  static async generate(runId: string, profileId: string, user: any, request?: any) {
    const ev = await this.evaluate(runId, profileId)
    const label = ev.run.payPeriod || ev.run.name
    // One payment file per run and payment currency (PAY-BNK-009, PAY-FX-007). A second file
    // paying the same currency for the same run risks paying staff twice, so it needs a stated
    // reason, written to the audit trail with both references. A ZiG file beside a USD file pays
    // different money and is not a duplicate.
    const regenerateReason = String(request?.body?.regenerateReason ?? "").trim()
    const prior: any[] = await prisma.$queryRawUnsafe(
      `SELECT f.reference FROM payroll_bank_files f
         LEFT JOIN payroll_bank_file_profile_rules r ON r.template_id = f.template_id
        WHERE f.payroll_run_id = ? AND COALESCE(r.payment_currency, 'USD') = ?
        ORDER BY f.generated_at DESC LIMIT 1`,
      runId,
      ev.profile.rules.paymentCurrency,
    )
    if (prior.length && !regenerateReason) {
      throw new BankFileError(
        409,
        "BANK_FILE_ALREADY_GENERATED",
        `A ${ev.profile.rules.paymentCurrency === "ZIG" ? "ZiG" : "USD"} bank file (${prior[0].reference}) already exists for ${label}. Give a reason to generate a replacement.`,
        { existingReference: prior[0].reference },
      )
    }
    if (ev.blockers.length) {
      await PayrollAuditService.record({
        action: "Bank file generation blocked",
        eventClass: "Security",
        entityType: "payroll_bank_file",
        entityId: runId,
        entityLabel: label,
        detail: `${ev.blockers.join(" ")} Profile ${ev.profile.name}.`,
        actor: user,
        request,
      })
      throw new BankFileError(409, "BANK_FILE_RUN_NOT_READY", ev.blockers.join(" "), { blockers: ev.blockers })
    }
    const errors = ev.issues.filter((i) => i.severity === "error")
    if (errors.length) {
      await PayrollAuditService.record({
        action: "Bank file generation blocked",
        eventClass: "Change",
        entityType: "payroll_bank_file",
        entityId: runId,
        entityLabel: label,
        detail: `${errors.length} validation error(s) under profile ${ev.profile.name}: ${errors.slice(0, 5).map((e) => e.message).join(" ")}`.slice(0, 1500),
        actor: user,
        request,
      })
      throw new BankFileError(
        422,
        "BANK_FILE_VALIDATION_FAILED",
        `File not created. ${errors.length} problem${errors.length === 1 ? "" : "s"} must be corrected first: ${errors.slice(0, 5).map((e) => e.message).join(" ")}`,
        { issues: ev.issues },
      )
    }
    const content = this.render(ev, false)
    const checksum = createHash("sha256").update(content).digest("hex")
    const id = randomBytes(12).toString("hex")
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "")
    const reference = `BF-${stamp}-${randomBytes(3).toString("hex").toUpperCase()}`
    const slug = String(label).replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 40) || "run"
    const ext = ev.profile.delimiter === "," || ev.profile.delimiter === ";" ? "csv" : "txt"
    const fileName = `payroll-bank-file-${slug}-${reference}.${ext}`
    const by = `${user?.firstName ?? ""} ${user?.lastName ?? ""}`.trim() || user?.email || null
    await prisma.$executeRawUnsafe(
      `INSERT INTO payroll_bank_files (id, reference, payroll_run_id, pay_period, template_id, template_name, file_name, row_count, total_amount, checksum_sha256, content, generated_by_id, generated_by_name, generated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
      id, reference, runId, label, ev.profile.id, ev.profile.name, fileName, ev.staffCount, ev.totalNetPay.toFixed(2), checksum, content, user?.id ?? null, by,
    )
    await PayrollAuditService.record({
      action: "Bank file generated",
      eventClass: "Release",
      entityType: "payroll_bank_file",
      entityId: id,
      entityLabel: reference,
      detail: `Period ${label}; profile ${ev.profile.name}; ${ev.staffCount} recipients; total ${ev.run.currency} ${ev.totalNetPay.toFixed(2)};${ev.excluded.length ? ` Excluded (not paid): ${ev.excluded.map((x: any) => `${x.employeeNumber} ${x.netPay}`).join(', ')};` : ''} SHA-256 ${checksum.slice(0, 16)}.${prior.length ? ` Replaces ${prior[0].reference}. Reason: ${regenerateReason}.` : ""} Account numbers are not logged.`,
      actor: user,
      request,
    })
    return { ...(await this.getFileMeta(id)), excluded: ev.excluded, downloadPath: `/payroll/bank-files/${id}/download` }
  }

  // ------------------------------------------------------------------- register
  private static shapeFile(f: any) {
    return {
      id: f.id,
      reference: f.reference,
      payrollRunId: f.payroll_run_id,
      payPeriod: f.pay_period,
      profileId: f.template_id,
      profileName: f.template_name,
      fileName: f.file_name,
      staffCount: Number(f.row_count),
      totalAmount: Number(f.total_amount),
      checksum: f.checksum_sha256,
      generatedBy: f.generated_by_name,
      generatedAt: f.generated_at,
      downloadCount: Number(f.download_count),
      lastDownloadedAt: f.last_downloaded_at,
      lastDownloadedBy: f.last_downloaded_by,
      downloadPath: `/payroll/bank-files/${f.id}/download`,
    }
  }

  static async getFileMeta(id: string) {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT id, reference, payroll_run_id, pay_period, template_id, template_name, file_name, row_count, total_amount, checksum_sha256, generated_by_name, generated_at, download_count, last_downloaded_at, last_downloaded_by FROM payroll_bank_files WHERE id = ?`,
      id,
    )
    return rows[0] ? this.shapeFile(rows[0]) : null
  }

  static async listFiles(runId?: string) {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT id, reference, payroll_run_id, pay_period, template_id, template_name, file_name, row_count, total_amount, checksum_sha256, generated_by_name, generated_at, download_count, last_downloaded_at, last_downloaded_by
         FROM payroll_bank_files ${runId ? "WHERE payroll_run_id = ?" : ""} ORDER BY generated_at DESC LIMIT 100`,
      ...(runId ? [runId] : []),
    )
    return rows.map((r) => this.shapeFile(r))
  }

  /** Returns the stored file and records the download. Authorisation is the route's job; this audits the success. */
  static async download(id: string, user: any, request?: any) {
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM payroll_bank_files WHERE id = ?`, id)
    const f = rows[0]
    if (!f) throw new BankFileError(404, "BANK_FILE_NOT_FOUND", "Bank file not found.")
    const by = `${user?.firstName ?? ""} ${user?.lastName ?? ""}`.trim() || user?.email || null
    await prisma.$executeRawUnsafe(
      `UPDATE payroll_bank_files SET download_count = download_count + 1, last_downloaded_at = UTC_TIMESTAMP(3), last_downloaded_by = ? WHERE id = ?`,
      by, id,
    )
    await PayrollAuditService.record({
      action: "Bank file downloaded",
      eventClass: "Sensitive",
      entityType: "payroll_bank_file",
      entityId: id,
      entityLabel: f.reference,
      detail: `Generated by ${f.generated_by_name || "unknown"} for period ${f.pay_period}; file ${f.reference} (${f.row_count} recipients, SHA-256 ${String(f.checksum_sha256).slice(0, 16)}). Account numbers are not logged.`,
      actor: user,
      request,
    })
    return { content: String(f.content), fileName: String(f.file_name), delimiter: String(f.file_name).endsWith(".csv") ? "text/csv" : "text/plain" }
  }

  /** Called when a download is refused (401 or 403) before reaching the handler. Never throws. */
  static async recordRefusal(id: string, user: any, status: number, ip?: string) {
    let ref: string | null = null
    try {
      const rows = await prisma.$queryRawUnsafe(`SELECT reference, pay_period FROM payroll_bank_files WHERE id = ?`, id)
      ref = rows[0] ? `${rows[0].reference} (${rows[0].pay_period})` : null
    } catch {
      /* table missing or id unknown: still record the refusal */
    }
    await PayrollAuditService.record({
      action: "Bank file download refused",
      eventClass: "Security",
      entityType: "payroll_bank_file",
      entityId: id,
      entityLabel: ref,
      detail: status === 401
        ? `Download refused (HTTP 401): no valid signed-in session was presented${ip ? ` from ${ip}` : ""}. The file was not served.`
        : `Download refused (HTTP ${status}): ${user ? "the signed-in user does not hold the payroll bank file download permission" : "access denied"}${ip ? ` (from ${ip})` : ""}. The file was not served.`,
      actor: user || null,
    })
  }
}
