// @ts-nocheck
/**
 * Payroll bulk employee import (UAT PAY-EMP-009, PAY-EMP-010, PAY-SEC-012).
 *
 * Flow: template -> validate (persists a VALIDATED batch with per-row ACCEPTED/REJECTED results, creates
 * nothing) -> confirm (creates only the accepted rows, all-or-nothing in one transaction; rejected rows are
 * never created) -> batch read-back (the error log).
 *
 * Validation mirrors PayrollEmployeeProvisionController.createWithUser (copied, not imported, so that
 * controller stays untouched). Every cell is treated as text; formula-like cells are rejected and any
 * export of import data is prefixed with a single quote. Nothing is ever evaluated.
 *
 * Tables: scripts/sql/payroll_import_and_bank_validation.sql (outside Prisma).
 */
import bcrypt from "bcryptjs"
import { randomBytes, randomUUID } from "crypto"
import { prisma } from "../../utils/database"
import { PayrollAuditService } from "./PayrollAuditService"
import { userHasEffectivePermission } from "../../config/cfoModulePermissions"

export class EmployeeImportError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

type Col = { key: string; header: string; required: boolean; guide: string }

export const IMPORT_COLUMNS: Col[] = [
  { key: "employeeNumber", header: "Employee Number", required: false, guide: "Optional. Left blank, the next EMP### number is assigned. Must be unique." },
  { key: "firstName", header: "First Name", required: true, guide: "Mandatory." },
  { key: "lastName", header: "Last Name", required: true, guide: "Mandatory." },
  { key: "email", header: "Email", required: true, guide: "Mandatory. Unique; becomes the user login." },
  { key: "department", header: "Department", required: true, guide: "Mandatory. Name of an active department." },
  { key: "role", header: "Role", required: true, guide: "Mandatory. Role name or code configured for the department." },
  { key: "startDate", header: "Start Date", required: true, guide: "Mandatory. YYYY-MM-DD, a real calendar date." },
  { key: "basicSalary", header: "Basic Salary", required: true, guide: "Mandatory. Number, 0 or more, no currency symbol." },
  { key: "currencyCode", header: "Currency Code", required: false, guide: "Optional. e.g. USD." },
  { key: "bankName", header: "Bank Name", required: false, guide: "Optional. Needs payroll tax/statutory permission." },
  { key: "branchCode", header: "Branch Code", required: false, guide: "Optional. Needs payroll tax/statutory permission." },
  { key: "accountNumber", header: "Account Number", required: false, guide: "Optional. Needs payroll tax/statutory permission." },
  { key: "idNumber", header: "National ID", required: false, guide: "Optional. Unique. Needs payroll tax/statutory permission." },
  { key: "zimraBpNumber", header: "ZIMRA BP Number", required: false, guide: "Optional. Needs payroll tax/statutory permission." },
  { key: "usdPct", header: "USD Split %", required: false, guide: "Optional. 0-100, default 100. USD + ZiG must total 100." },
  { key: "zigPct", header: "ZiG Split %", required: false, guide: "Optional. 0-100, default 0." },
]

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const FORMULA_START = /^[=+\-@\t\r]/
export const FORMULA_REASON = "Formula-like content is not allowed"

/** Prefix spreadsheet-formula-like text with a single quote for any export. */
export function csvSafe(value: any): string {
  const s = value == null ? "" : String(value)
  return FORMULA_START.test(s) ? `'${s}` : s
}

function csvCell(value: any): string {
  const s = csvSafe(value)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** RFC-4180 style parser. Pure text; no cell is interpreted. */
export function parseCsv(text: string, delimiter = ","): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ""
  let quoted = false
  const s = String(text ?? "").replace(/^﻿/, "")
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++ } else quoted = false
      } else cell += ch
      continue
    }
    if (ch === '"' && cell === "") { quoted = true; continue }
    if (ch === delimiter) { row.push(cell); cell = ""; continue }
    if (ch === "\n" || (ch === "\r" && s[i + 1] === "\n")) {
      if (ch === "\r") i++
      row.push(cell); rows.push(row); row = []; cell = ""
      continue
    }
    cell += ch
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row) }
  return rows
}

function isRealDate(text: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(new Date(text).getTime()) && new Date(text).toISOString().slice(0, 10) === text
}

function norm(v: any) { return String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ") }

function isPrivilegedRole(role: any): boolean {
  const name = String(role?.name ?? "").trim().toLowerCase().replace(/[_-]+/g, " ")
  if (["admin", "administrator", "super admin", "super administrator", "system administrator", "platform admin"].includes(name)) return true
  const p = role?.permissions
  const tokens = Array.isArray(p) ? p.map((x: any) => String(x).toLowerCase())
    : p && typeof p === "object" ? Object.entries(p).filter(([, on]) => on === true).map(([k]) => k.toLowerCase())
    : [String(p ?? "").toLowerCase()]
  return tokens.some((t) => {
    const n = t.replace(/[^a-z]/g, "")
    return n.includes("manageusers") || n.includes("usersmanage") || n.includes("manageroles") || n.includes("rolesmanage") || n.includes("rbacmanage")
  })
}

function roleBelongsToDepartment(role: any, department: any): boolean {
  const rd = norm(role?.department)
  if (!rd || ["general", "all", "all departments", "company wide"].includes(rd)) return true
  return rd === norm(department?.name)
}

function actorName(user: any) {
  return user ? `${user.firstName ?? ""} ${user.lastName ?? ""}`.trim() || user.email || null : null
}

async function nextEmployeeNumber(tx: any): Promise<string> {
  const employees = await tx.employee.findMany({ select: { employeeNumber: true } })
  const max = employees.reduce((v: number, e: any) => {
    const m = /^EMP(\d+)$/i.exec(String(e.employeeNumber ?? "").trim())
    return m ? Math.max(v, Number(m[1])) : v
  }, 0)
  return `EMP${String(max + 1).padStart(3, "0")}`
}

export class PayrollEmployeeImportService {
  static templateCsv(): string {
    const header = IMPORT_COLUMNS.map((c) => (c.required ? `${c.header} *` : c.header)).join(",")
    const guide = IMPORT_COLUMNS.map((c) => csvCell(`${c.required ? "MANDATORY" : "OPTIONAL"} - ${c.guide}`)).join(",")
    // The guidance row starts with "#" and is skipped on validate.
    return `${header}\n#${guide}\n`
  }

  static fieldGuide() {
    return IMPORT_COLUMNS.map(({ header, required, guide }) => ({ column: header, mandatory: required, guide }))
  }

  /** Parse, validate and persist a VALIDATED batch. Creates no employees. */
  static async validate(csvText: string, fileName: string | null, actor: any) {
    const text = String(csvText ?? "")
    if (!text.trim()) throw new EmployeeImportError(400, "Upload a CSV file with a header row and at least one employee row.")
    const table = parseCsv(text)
    const headerRow = (table.shift() || []).map((h) => norm(String(h).replace(/\*/g, "")))
    const index: Record<string, number> = {}
    for (const c of IMPORT_COLUMNS) {
      const at = headerRow.indexOf(norm(c.header))
      if (at >= 0) index[c.key] = at
    }
    const missingHeaders = IMPORT_COLUMNS.filter((c) => c.required && index[c.key] === undefined).map((c) => c.header)
    if (missingHeaders.length) throw new EmployeeImportError(400, `The file is missing mandatory columns: ${missingHeaders.join(", ")}. Download the template.`)

    const [departments, roles, currencies, existing, users] = await Promise.all([
      prisma.department.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
      prisma.role.findMany({ select: { id: true, name: true, code: true, department: true, permissions: true } }),
      prisma.currency.findMany({ select: { id: true, code: true } }),
      prisma.employee.findMany({ select: { employeeNumber: true, idNumber: true } }),
      prisma.user.findMany({ select: { email: true } }),
    ])
    const existingNumbers = new Set(existing.map((e) => norm(e.employeeNumber)))
    const existingIds = new Set(existing.map((e) => norm(e.idNumber)).filter(Boolean))
    const existingEmails = new Set(users.map((u) => norm(u.email)))
    const canBank = userHasEffectivePermission(actor, "payroll.tax.manage")

    const seen = { num: new Map<string, number>(), email: new Map<string, number>(), id: new Map<string, number>() }
    const results: any[] = []
    let rowNo = 1
    for (const cells of table) {
      rowNo++
      if (!cells.some((c) => String(c).trim())) continue // blank line
      if (String(cells[0] ?? "").startsWith("#")) continue // template guidance row
      const reasons: string[] = []
      const raw: Record<string, string> = {}
      for (const c of IMPORT_COLUMNS) raw[c.key] = index[c.key] === undefined ? "" : String(cells[index[c.key]] ?? "")
      // SEC-012: check the raw cell before trimming so a leading tab/CR is caught too.
      for (const c of IMPORT_COLUMNS) {
        if (raw[c.key] && FORMULA_START.test(raw[c.key])) reasons.push(`${c.header}: ${FORMULA_REASON}`)
      }
      if (cells.length > headerRow.length && cells.slice(headerRow.length).some((x) => String(x).trim())) reasons.push("Row has more values than the header has columns")
      const v: Record<string, string> = {}
      for (const k of Object.keys(raw)) v[k] = raw[k].trim()
      for (const c of IMPORT_COLUMNS) if (c.required && !v[c.key]) reasons.push(`${c.header} is required`)
      if (v.email && !EMAIL_RE.test(v.email)) reasons.push("A valid email address is required")
      if (v.startDate && !isRealDate(v.startDate)) reasons.push(`Start date "${v.startDate}" is not a real calendar date. Use YYYY-MM-DD.`)
      if (v.basicSalary && !(/^\d+(\.\d+)?$/.test(v.basicSalary) && Number.isFinite(Number(v.basicSalary)))) reasons.push("Basic salary must be a number of 0 or more")
      const usd = v.usdPct === "" ? 100 : Number(v.usdPct)
      const zig = v.zigPct === "" ? (v.usdPct === "" ? 0 : 100 - usd) : Number(v.zigPct)
      if (![usd, zig].every((n) => Number.isFinite(n) && n >= 0 && n <= 100) || Math.abs(usd + zig - 100) > 0.0001) reasons.push("USD and ZiG salary allocations must be between 0 and 100 percent and total exactly 100 percent")

      const department = v.department ? departments.find((d) => norm(d.name) === norm(v.department)) : null
      if (v.department && !department) reasons.push(`Department "${v.department}" is not an active department`)
      const role = v.role ? roles.find((r) => norm(r.name) === norm(v.role) || (r.code && norm(r.code) === norm(v.role))) : null
      if (v.role && !role) reasons.push(`Role "${v.role}" was not found`)
      else if (role && isPrivilegedRole(role)) reasons.push("A platform administrator role cannot be assigned through employee import")
      else if (role && department && !roleBelongsToDepartment(role, department)) reasons.push("Role is not configured for the selected department")
      const currency = v.currencyCode ? currencies.find((c) => norm(c.code) === norm(v.currencyCode)) : null
      if (v.currencyCode && !currency) reasons.push(`Currency "${v.currencyCode}" was not found`)
      if (!canBank && ["bankName", "branchCode", "accountNumber", "idNumber", "zimraBpNumber"].some((k) => v[k])) reasons.push("Your Payroll role cannot add bank or statutory employee details")

      // Duplicates: against existing records, then within the file.
      const dupChecks: [keyof typeof seen, string, Set<string>, string][] = [
        ["num", v.employeeNumber, existingNumbers, "Employee number"],
        ["email", v.email, existingEmails, "Email"],
        ["id", v.idNumber, existingIds, "National ID"],
      ]
      for (const [k, value, existingSet, label] of dupChecks) {
        const key = norm(value)
        if (!key) continue
        if (existingSet.has(key)) reasons.push(`Duplicate: ${label} ${value} already exists`)
        if (seen[k].has(key)) reasons.push(`Duplicate: ${label} ${value} repeats row ${seen[k].get(key)} of this file`)
        else seen[k].set(key, rowNo)
      }

      results.push({
        rowNumber: rowNo,
        status: reasons.length ? "REJECTED" : "ACCEPTED",
        reasons,
        data: { ...v, departmentId: department?.id ?? null, roleId: role?.id ?? null, roleName: role?.name ?? null, roleCode: role?.code ?? null, departmentName: department?.name ?? null, currencyId: currency?.id ?? null, usdShare: usd / 100, zigShare: zig / 100 },
      })
    }
    if (!results.length) throw new EmployeeImportError(400, "The file has no employee rows.")

    const id = randomUUID()
    const reference = `EMPIMP-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomBytes(3).toString("hex").toUpperCase()}`
    const accepted = results.filter((r) => r.status === "ACCEPTED").length
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `INSERT INTO payroll_employee_import_batches (id, reference, file_name, status, total_rows, accepted_rows, rejected_rows, created_by_id, created_by_name) VALUES (?,?,?,?,?,?,?,?,?)`,
        id, reference, fileName || null, "VALIDATED", results.length, accepted, results.length - accepted, actor?.id ?? null, actorName(actor),
      )
      for (const r of results) {
        await tx.$executeRawUnsafe(
          `INSERT INTO payroll_employee_import_rows (id, batch_id, row_no, status, reasons, data_json) VALUES (?,?,?,?,?,?)`,
          randomUUID(), id, r.rowNumber, r.status, JSON.stringify(r.reasons), JSON.stringify(r.data),
        )
      }
    })
    await PayrollAuditService.record({
      action: "EMPLOYEE_IMPORT_VALIDATED", eventClass: "Change", entityType: "employee_import", entityId: id, entityLabel: reference,
      detail: `Validated ${results.length} rows from ${fileName || "upload"}: ${accepted} accepted, ${results.length - accepted} rejected. Nothing created.`,
      actor,
    })
    return PayrollEmployeeImportService.getBatch(id)
  }

  static async getBatch(id: string) {
    const [b] = await prisma.$queryRawUnsafe(`SELECT * FROM payroll_employee_import_batches WHERE id = ? OR reference = ?`, id, id)
    if (!b) throw new EmployeeImportError(404, "Import batch not found")
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM payroll_employee_import_rows WHERE batch_id = ? ORDER BY row_no`, b.id)
    return {
      id: b.id, reference: b.reference, fileName: b.file_name, status: b.status,
      totalRows: Number(b.total_rows), acceptedRows: Number(b.accepted_rows), rejectedRows: Number(b.rejected_rows),
      createdCount: b.created_count == null ? null : Number(b.created_count),
      createdBy: b.created_by_name, createdAt: b.created_at, confirmedBy: b.confirmed_by_name, confirmedAt: b.confirmed_at,
      rows: rows.map((r) => {
        const d = JSON.parse(r.data_json || "{}")
        return {
          rowNumber: Number(r.row_no), status: r.status, reasons: JSON.parse(r.reasons || "[]"),
          employeeNumber: r.employee_number || d.employeeNumber || null, employeeId: r.employee_id,
          firstName: d.firstName, lastName: d.lastName, email: d.email,
        }
      }),
    }
  }

  /** Error log export; formula-like text is neutralised with a leading single quote. */
  static async errorLogCsv(id: string): Promise<string> {
    const b = await PayrollEmployeeImportService.getBatch(id)
    const lines = ["Row,Status,Employee Number,First Name,Last Name,Email,Reasons"]
    for (const r of b.rows) lines.push([r.rowNumber, r.status, r.employeeNumber, r.firstName, r.lastName, r.email, r.reasons.join("; ")].map(csvCell).join(","))
    return lines.join("\n") + "\n"
  }

  /** Create the accepted rows only, all-or-nothing. A batch is confirmed once. */
  static async confirm(id: string, actor: any) {
    const [b] = await prisma.$queryRawUnsafe(`SELECT * FROM payroll_employee_import_batches WHERE id = ? OR reference = ?`, id, id)
    if (!b) throw new EmployeeImportError(404, "Import batch not found")
    if (b.status !== "VALIDATED") throw new EmployeeImportError(409, `This import batch is already ${String(b.status).toLowerCase()} and cannot be confirmed again.`)
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM payroll_employee_import_rows WHERE batch_id = ? AND status = 'ACCEPTED' ORDER BY row_no`, b.id)

    const created: any[] = []
    // Everything slow happens before the transaction (NFR-003B): bcrypt hashing of the random
    // onboarding credentials and the duplicate lookups. A 200-row file used to hash and look up
    // row by row inside one transaction and hit Prisma's interactive-transaction timeout (P2028).
    const parsed = rows.map((r: any) => ({ r, d: JSON.parse(r.data_json), email: "" }))
    for (const p of parsed) p.email = String(p.d.email).trim().toLowerCase()
    const hashes: string[] = []
    for (let i = 0; i < parsed.length; i += 16) {
      // Random credential, never returned; onboarding uses the password-reset flow.
      hashes.push(...await Promise.all(parsed.slice(i, i + 16).map(() => bcrypt.hash(randomBytes(24).toString("base64url"), 10))))
    }
    // Re-check the duplicates that could have appeared since validation, in three set queries.
    const findDuplicates = async (db: any) => {
      const emails = parsed.map((p) => p.email)
      const numbers = parsed.map((p) => p.d.employeeNumber).filter(Boolean)
      const ids = parsed.map((p) => p.d.idNumber).filter(Boolean)
      const [u, n, x] = await Promise.all([
        emails.length ? db.user.findMany({ where: { email: { in: emails } }, select: { email: true } }) : [],
        numbers.length ? db.employee.findMany({ where: { employeeNumber: { in: numbers } }, select: { employeeNumber: true } }) : [],
        ids.length ? db.employee.findMany({ where: { idNumber: { in: ids } }, select: { idNumber: true } }) : [],
      ])
      const takenEmail = new Set(u.map((v: any) => String(v.email).toLowerCase()))
      const takenNumber = new Set(n.map((v: any) => v.employeeNumber))
      const takenId = new Set(x.map((v: any) => v.idNumber))
      for (const { r, d, email } of parsed) {
        if (takenEmail.has(email)) throw new EmployeeImportError(409, `Row ${r.row_no}: email ${email} now already exists. Validate the file again.`)
        if (d.employeeNumber && takenNumber.has(d.employeeNumber)) throw new EmployeeImportError(409, `Row ${r.row_no}: employee number ${d.employeeNumber} now already exists. Validate the file again.`)
        if (d.idNumber && takenId.has(d.idNumber)) throw new EmployeeImportError(409, `Row ${r.row_no}: national ID now already exists. Validate the file again.`)
      }
    }
    await findDuplicates(prisma)
    try {
    await prisma.$transaction(async (tx) => {
      // Claim the batch first so two concurrent confirms cannot both create.
      const claimed = await tx.$executeRawUnsafe(`UPDATE payroll_employee_import_batches SET status = 'CONFIRMING' WHERE id = ? AND status = 'VALIDATED'`, b.id)
      if (!Number(claimed)) throw new EmployeeImportError(409, "This import batch is already being confirmed.")
      await findDuplicates(tx)
      // One scan for the next EMP number, then numbers are handed out in row order (was a full employee scan per row).
      let lastNo: number | null = null
      const allocateNumber = async () => {
        if (lastNo === null) lastNo = Number(/^EMP(\d+)$/i.exec(await nextEmployeeNumber(tx))![1]) - 1
        lastNo += 1
        return `EMP${String(lastNo).padStart(3, "0")}`
      }
      for (const [index, { r, d, email }] of parsed.entries()) {
        const hashed = hashes[index]
        const user = await tx.user.create({
          data: {
            firstName: d.firstName, lastName: d.lastName, email, password: hashed, mustChangePassword: false,
            roleId: d.roleId, roleCode: d.roleCode ?? null, departmentId: d.departmentId, jobTitle: d.roleName,
          },
          select: { id: true },
        })
        const employee = await tx.employee.create({
          data: {
            userId: user.id,
            employeeNumber: d.employeeNumber || await allocateNumber(),
            basicSalary: Number(d.basicSalary),
            currencyId: d.currencyId || null,
            bankName: d.bankName || null,
            branchCode: d.branchCode || null,
            accountNumber: d.accountNumber || null,
            idNumber: d.idNumber || null,
            zimraBpNumber: d.zimraBpNumber || null,
            departmentCode: d.departmentName,
            salarySplitUsdPct: d.usdShare,
            salarySplitZigPct: d.zigShare,
            contractEffectiveDate: new Date(d.startDate),
            isActive: true,
            lifecycleStatus: "ACTIVE",
          },
          select: { id: true, employeeNumber: true },
        })
        await tx.$executeRawUnsafe(`UPDATE payroll_employee_import_rows SET employee_id = ?, employee_number = ? WHERE id = ?`, employee.id, employee.employeeNumber, r.id)
        created.push({ rowNumber: Number(r.row_no), employeeId: employee.id, employeeNumber: employee.employeeNumber })
      }
      await tx.$executeRawUnsafe(
        `UPDATE payroll_employee_import_batches SET status = 'CONFIRMED', created_count = ?, confirmed_by_id = ?, confirmed_by_name = ?, confirmed_at = CURRENT_TIMESTAMP(3) WHERE id = ?`,
        created.length, actor?.id ?? null, actorName(actor), b.id,
      )
    }, { timeout: 180000, maxWait: 20000 })
    } catch (error: any) {
      if (error instanceof EmployeeImportError) throw error
      const code = error?.code ? ` (${error.code})` : ""
      throw new EmployeeImportError(500, `The import could not be completed${code}; no employees from this batch were created and the batch is still ready to confirm. ${error?.code === "P2028" ? "The database took too long to save the rows. Try again, or split the file into smaller batches." : "Try again; if it fails again, contact support with batch " + b.reference + "."}`)
    }

    await PayrollAuditService.record({
      action: "EMPLOYEE_IMPORT_CONFIRMED", eventClass: "Change", entityType: "employee_import", entityId: b.id, entityLabel: b.reference,
      detail: `Imported ${created.length} employees (${created.map((c) => c.employeeNumber).join(", ")}); ${Number(b.rejected_rows)} rejected rows not created; ${Number(b.total_rows)} rows in file.`,
      actor,
    })
    const batch = await PayrollEmployeeImportService.getBatch(b.id)
    return { ...batch, createdCount: created.length, rejectedCount: Number(b.rejected_rows), created }
  }
}
