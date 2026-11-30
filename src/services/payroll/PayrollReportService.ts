// @ts-nocheck
import { prisma } from "../../utils/database"

const catalog = [
  { id: "payroll-summary", name: "Payroll Summary", category: "Payroll control", frequency: "Every run", description: "Calculated headcount, gross pay, deductions and net pay by currency." },
  { id: "p4-schedule", name: "P4 Statutory Schedule", category: "Statutory", frequency: "Monthly", description: "Employee payroll and statutory deduction schedule for statutory filing review." },
  { id: "nssa-schedule", name: "NSSA Contribution Schedule", category: "Statutory", frequency: "Monthly", description: "Employee gross pay and recorded NSSA deductions for contribution reconciliation." },
  { id: "department-cost-centre", name: "Payroll by Department and Cost Centre", category: "Payroll control", frequency: "Every run", description: "Headcount, gross, deductions and net pay per department and cost centre, by currency." },
  { id: "payroll-variance", name: "Period-on-Period Variance", category: "Payroll control", frequency: "Every run", description: "Each employee's gross and net pay in the selected period against the previous completed period." },
  { id: "missing-statutory-ids", name: "Missing Statutory Identifiers", category: "Statutory", frequency: "Before each run", description: "Active employees without a national ID, ZIMRA BP number or NSSA number." },
  { id: "payroll-audit", name: "Payroll Audit Activity", category: "Audit", frequency: "On demand", description: "Payroll changes recorded in the system audit trail during the selected period." },
  { id: "training-compliance", name: "Training and Certification Compliance", category: "Human capital", frequency: "Monthly", description: "Certification status and expiry dates from the training compliance register." },
]

const money = (v: any) => Number(v || 0)

const FILING_REPORTS = new Set(["p4-schedule", "nssa-schedule"])
const blank = (v: any) => v == null || String(v).trim() === ""
/** Statutory identifiers printed on P4/NSSA schedule rows, plus which ones are missing. */
function statutoryIds(e: any) {
  const missing = [blank(e?.idNumber) && "National ID", blank(e?.zimraBpNumber) && "ZIMRA BP number", blank(e?.nssaNumber) && "NSSA number"].filter(Boolean).join(", ")
  return { nationalId: e?.idNumber || "", zimraBpNumber: e?.zimraBpNumber || "", nssaNumber: e?.nssaNumber || "", missingIdentifiers: missing }
}
function filingState(rows: any[]) {
  const seen = new Map<string, any>()
  for (const r of rows) if (r?.missingIdentifiers && !seen.has(r.employeeNumber)) seen.set(r.employeeNumber, { employeeNumber: r.employeeNumber, employee: r.employee, missingIdentifiers: r.missingIdentifiers })
  const exceptions = [...seen.values()]
  return { status: exceptions.length ? "WITHHELD" : "DRAFT", exceptions }
}

/**
 * Department scoping for Payroll reports (UAT PAY-RPT-007). A user with rows in
 * payroll_report_department_scopes sees only those departments; a Payroll Manager with no rows
 * is scoped to their own department. Everyone else (Payroll Administrator, platform admin)
 * is unscoped (null).
 */
export async function payrollReportDepartmentScope(user: any): Promise<string[] | null> {
  if (!user?.id) return []
  const rows: any[] = await prisma.$queryRawUnsafe(
    "SELECT department_name AS name FROM payroll_report_department_scopes WHERE user_id = ?", user.id,
  ).catch(() => [])
  if (rows.length) return rows.map((r) => String(r.name))
  const roleName = String(user?.role?.name || "").trim().toLowerCase()
  const roleCode = String(user?.roleCode || user?.role?.code || "").trim().toUpperCase()
  if (roleName === "payroll manager" || roleCode === "PAYROLL_MGR") {
    const own = await prisma.user.findUnique({ where: { id: user.id }, select: { department: { select: { name: true } } } })
    return own?.department?.name ? [own.department.name] : []
  }
  return null
}

const departmentOf = (employee: any) => employee?.user?.department?.name || employee?.departmentCode || "No department"
const inScope = (scope: string[] | null, employee: any) =>
  !scope || scope.some((name) => name.toLowerCase() === String(departmentOf(employee)).toLowerCase())
const label = (e: any) => `${e?.user?.firstName || ""} ${e?.user?.lastName || ""}`.trim() || "Employee"

export class PayrollReportService {
  static async list({ page = 1, limit = 10, search = "", type = "", generatedById = undefined as string | undefined } = {}) {
    const take = Math.min(50, Math.max(1, Number(limit) || 10))
    const current = Math.max(1, Number(page) || 1)
    const where = {
      ...(type ? { reportType: String(type) } : {}),
      ...(search ? { reportName: { contains: String(search) } } : {}),
      // A department-scoped user lists only the reports they generated (already scoped).
      ...(generatedById ? { generatedById } : {}),
    }
    const [items, total, totalGenerated, pendingApproval] = await Promise.all([
      prisma.payrollReportRun.findMany({ where, orderBy: { generatedAt: "desc" }, skip: (current - 1) * take, take,
        select: { id: true, reportType: true, reportName: true, periodStart: true, periodEnd: true, currencyCode: true, filters: true, columns: true, rows: true, generatedAt: true, generatedBy: { select: { firstName: true, lastName: true } } } }),
      prisma.payrollReportRun.count({ where }),
      prisma.payrollReportRun.count(),
      prisma.payrollReportRun.count({ where: { reportType: { in: ["p4-schedule", "nssa-schedule"] } } }),
    ])
    return { catalog, items, pagination: { page: current, limit: take, total, totalPages: Math.ceil(total / take) }, metrics: { templates: catalog.length, generated: totalGenerated, awaitingReview: pendingApproval } }
  }

  static async generate({ reportType, periodStart, periodEnd, currencyCode, generatedById, departmentScope = null }: any) {
    const scope: string[] | null = departmentScope
    if (scope && reportType === "payroll-audit") {
      throw Object.assign(new Error(`Your Payroll report access is limited to ${scope.join(", ") || "no"} department data; the audit activity report covers every department.`), { status: 403 })
    }
    const template = catalog.find((r) => r.id === reportType)
    if (!template) throw Object.assign(new Error("Choose a supported Payroll report."), { status: 400 })
    // Store DATE columns at midday UTC: Prisma/MySQL otherwise applies the host
    // timezone to a near-midnight Date and can shift the saved day by one.
    const start = new Date(`${periodStart}T12:00:00.000Z`)
    const end = new Date(`${periodEnd}T12:00:00.000Z`)
    const endBoundary = new Date(`${periodEnd}T23:59:59.999Z`)
    if (!periodStart || !periodEnd || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) throw Object.assign(new Error("Choose a valid start and end date."), { status: 400 })
    const currency = currencyCode ? String(currencyCode).trim().toUpperCase() : null
    const filters = { periodStart, periodEnd, currencyCode: currency, ...(scope ? { departmentScope: scope } : {}) }
    let columns: string[] = []
    let rows: any[] = []

    if (["payroll-summary", "p4-schedule", "nssa-schedule"].includes(reportType)) {
      const runs = await prisma.payrollRun.findMany({
        where: { startDate: { lte: endBoundary }, endDate: { gte: start }, status: "COMPLETED" },
        include: { employeePayrolls: { include: { legs: true, employee: { include: { user: { select: { firstName: true, lastName: true, department: { select: { name: true } } } } } }, currency: { select: { code: true } }, deductions: { include: { deductionType: { select: { code: true, name: true } }, currency: { select: { code: true } } } } } }, currency: { select: { code: true } } },
        orderBy: { endDate: "asc" },
      })
      for (const run of runs) for (const p of run.employeePayrolls) {
        if (!inScope(scope, p.employee)) continue
        // Per-currency legs are the authoritative statutory record (AIDS levy lives only
        // there): one row per currency paid. Employees without legs keep the scalar row.
        if (p.legs?.length) {
          for (const leg of p.legs) {
            const legCcy = String(leg.currencyCode || "").toUpperCase()
            if (currency && legCcy !== currency) continue
            const legRow = { period: run.payPeriod, employeeNumber: p.employee?.employeeNumber || "", employee: label(p.employee), currency: legCcy, grossPay: money(leg.grossPay), totalDeductions: money(leg.totalDeductions), deductions: money(leg.totalDeductions), netPay: money(leg.netPay) }
            if (reportType === "payroll-summary") rows.push(legRow)
            else rows.push({ ...legRow, ...statutoryIds(p.employee), paye: money(leg.payeAmount), nssa: money(leg.nssaAmount), aidsLevy: money(leg.aidsLevyAmount) })
          }
          continue
        }
        const ccy = String(p.currency?.code || run.currency?.code || "USD").toUpperCase()
        if (currency && ccy !== currency) continue
        const deductions = p.deductions || []
        const findDeduction = (needle: string) => deductions.filter((d: any) => `${d.deductionType?.code || ""} ${d.deductionType?.name || ""}`.toUpperCase().includes(needle)).reduce((sum: number, d: any) => sum + money(d.amount), 0)
        const common = { period: run.payPeriod, employeeNumber: p.employee?.employeeNumber || "", employee: label(p.employee), currency: ccy, grossPay: money(p.grossPay), totalDeductions: money(p.totalDeductions), deductions: money(p.totalDeductions), netPay: money(p.netPay) }
        if (reportType === "payroll-summary") rows.push(common)
        else rows.push({ ...common, ...statutoryIds(p.employee), paye: findDeduction("PAYE"), nssa: findDeduction("NSSA"), aidsLevy: findDeduction("AIDS") })
      }
      columns = reportType === "payroll-summary" ? ["Period", "Employee number", "Employee", "Currency", "Gross pay", "Deductions", "Net pay"] : ["Period", "Employee number", "Employee", "National ID", "ZIMRA BP number", "NSSA number", "Missing identifiers", "Currency", "Gross pay", "PAYE", "NSSA", "AIDS levy", "Net pay"]
    } else if (reportType === "training-compliance") {
      const certs = (await prisma.employeeCertification.findMany({ where: { OR: [{ issuedDate: { gte: start, lte: end } }, { expirationDate: { gte: start, lte: end } }] }, include: { employee: { include: { user: { select: { firstName: true, lastName: true, department: { select: { name: true } } } } } }, course: { select: { code: true, title: true } } }, orderBy: [{ expirationDate: "asc" }] }))
        .filter((c: any) => inScope(scope, c.employee))
      rows = certs.map((c: any) => ({ employeeNumber: c.employee?.employeeNumber || "", employee: label(c.employee), courseCode: c.course?.code || "", course: c.course?.title || "", issuedDate: c.issuedDate, expirationDate: c.expirationDate, status: c.status }))
      columns = ["Employee number", "Employee", "Course code", "Course", "Issued", "Expires", "Status"]
    } else if (reportType === "department-cost-centre" || reportType === "payroll-variance") {
      const completed = await prisma.payrollRun.findMany({
        where: { status: "COMPLETED", endDate: { lte: endBoundary } },
        include: { employeePayrolls: { include: { legs: true, employee: { include: { user: { select: { firstName: true, lastName: true, costCentre: true, department: { select: { name: true } } } } } } } } },
        orderBy: { endDate: "asc" },
      })
      const r3 = (n: number) => Math.round(n * 1000) / 1000
      // One amount set per currency paid; employees without legs are single-currency USD.
      const legRows = (p: any) =>
        (p.legs?.length
          ? p.legs.map((l: any) => ({ ccy: String(l.currencyCode).toUpperCase(), gross: money(l.grossPay), ded: money(l.totalDeductions), net: money(l.netPay) }))
          : [{ ccy: "USD", gross: money(p.grossPay), ded: money(p.totalDeductions), net: money(p.netPay) }]
        ).filter((r: any) => !currency || r.ccy === currency)
      // PAY-INT-006: a processed run reports the department / cost centre frozen on it at processing,
      // not the employee's department today (a later HR move never re-allocates a posted period).
      const snaps = await (await import("./PayrollDepartmentHistoryService")).PayrollDepartmentHistoryService.snapshotsFor(completed.flatMap((run: any) => run.employeePayrolls.map((p: any) => p.id)))
      for (const run of completed) for (const p of run.employeePayrolls as any[]) {
        const snap = snaps.get(p.id)
        if (snap && p.employee) p.employee = { ...p.employee, departmentCode: snap.departmentName, user: { ...(p.employee.user || {}), department: snap.departmentName ? { name: snap.departmentName } : null, costCentre: snap.costCentre } }
      }
      if (scope) for (const run of completed) run.employeePayrolls = run.employeePayrolls.filter((p: any) => inScope(scope, p.employee))
      const inPeriod = completed.filter((run: any) => run.startDate <= endBoundary && run.endDate >= start)
      if (reportType === "department-cost-centre") {
        const groups = new Map<string, any>()
        for (const run of inPeriod) for (const p of run.employeePayrolls) for (const r of legRows(p)) {
          const department = p.employee?.user?.department?.name || p.employee?.departmentCode || "No department"
          const costCentre = p.employee?.user?.costCentre || "No cost centre"
          const key = `${department}|${costCentre}|${r.ccy}`
          const g = groups.get(key) || { department, costCentre, currency: r.ccy, employees: new Set(), grossPay: 0, totalDeductions: 0, netPay: 0 }
          g.employees.add(p.employeeId)
          g.grossPay += r.gross
          g.totalDeductions += r.ded
          g.netPay += r.net
          groups.set(key, g)
        }
        rows = [...groups.values()]
          .sort((a, b) => `${a.department}${a.costCentre}${a.currency}`.localeCompare(`${b.department}${b.costCentre}${b.currency}`))
          .map((g) => ({ department: g.department, costCentre: g.costCentre, currency: g.currency, headcount: g.employees.size, grossPay: r3(g.grossPay), deductions: r3(g.totalDeductions), netPay: r3(g.netPay) }))
        columns = ["Department", "Cost centre", "Currency", "Headcount", "Gross pay", "Deductions", "Net pay"]
      } else {
        const current = inPeriod[inPeriod.length - 1]
        if (!current) throw Object.assign(new Error("No completed payroll run falls in the selected period."), { status: 400 })
        const previous = [...completed].reverse().find((run: any) => run.endDate < current.startDate)
        const totals = (run: any) => {
          const m = new Map<string, any>()
          for (const p of run?.employeePayrolls || []) for (const r of legRows(p)) {
            const key = `${p.employeeId}|${r.ccy}`
            const t = m.get(key) || { employee: p.employee, ccy: r.ccy, gross: 0, net: 0 }
            t.gross += r.gross
            t.net += r.net
            m.set(key, t)
          }
          return m
        }
        const now = totals(current)
        const before = totals(previous)
        for (const key of new Set([...now.keys(), ...before.keys()])) {
          const a = before.get(key)
          const b = now.get(key)
          const e = (b || a).employee
          const prevGross = a?.gross || 0
          const curGross = b?.gross || 0
          rows.push({
            employeeNumber: e?.employeeNumber || "", employee: label(e), currency: (b || a).ccy,
            previousPeriod: previous?.payPeriod || "None", previousGross: r3(prevGross),
            currentPeriod: current.payPeriod, currentGross: r3(curGross),
            grossChange: r3(curGross - prevGross), percentChange: prevGross ? Math.round(((curGross - prevGross) / prevGross) * 10000) / 100 : null,
            previousNet: r3(a?.net || 0), currentNet: r3(b?.net || 0), netChange: r3((b?.net || 0) - (a?.net || 0)),
          })
        }
        rows.sort((x, y) => Math.abs(y.grossChange) - Math.abs(x.grossChange))
        columns = ["Employee number", "Employee", "Currency", "Previous period", "Previous gross", "Current period", "Current gross", "Gross change", "Percent change", "Previous net", "Current net", "Net change"]
      }
    } else if (reportType === "missing-statutory-ids") {
      const employees = await prisma.employee.findMany({
        where: { isActive: true, terminated: false, OR: [{ idNumber: null }, { idNumber: "" }, { zimraBpNumber: null }, { zimraBpNumber: "" }, { nssaNumber: null }, { nssaNumber: "" }] },
        include: { user: { select: { firstName: true, lastName: true, department: { select: { name: true } } } } },
        orderBy: { employeeNumber: "asc" },
      })
      rows = employees.filter((e: any) => inScope(scope, e)).map((e: any) => ({
        employeeNumber: e.employeeNumber || "", employee: label(e), department: e.user?.department?.name || e.departmentCode || "",
        missingIdentifiers: [!e.idNumber && "National ID", !e.zimraBpNumber && "ZIMRA BP number", !e.nssaNumber && "NSSA number"].filter(Boolean).join(", "),
      }))
      columns = ["Employee number", "Employee", "Department", "Missing identifiers"]
    } else {
      // Payroll's own audit trail records salary, bank, approval and file events with
      // before → after detail (UAT PAY-RPT-008); the generic audit log held none of them.
      const events: any[] = await prisma.$queryRawUnsafe(
        "SELECT occurred_at, actor_name, actor_role, action, event_class, entity_label, detail FROM payroll_audit_events WHERE occurred_at >= ? AND occurred_at <= ? AND event_class <> 'Access' ORDER BY occurred_at DESC LIMIT 500",
        new Date(`${periodStart}T00:00:00.000Z`), endBoundary,
      )
      rows = events.map((event: any) => ({ occurredAt: event.occurred_at, performedBy: event.actor_name || "", role: event.actor_role || "", class: event.event_class || "", activity: event.action, record: event.entity_label || "", detail: event.detail || "" }))
      columns = ["Occurred at", "Performed by", "Role", "Class", "Activity", "Record", "Detail"]
    }
    if (rows.length > 500) rows = rows.slice(0, 500)
    // Statutory schedules carry a filing state (UAT PAY-RPT-009): any employee without a National ID,
    // ZIMRA BP number or NSSA number is listed as an exception and the snapshot is withheld from filing.
    const filing = FILING_REPORTS.has(reportType) ? filingState(rows) : null
    const savedFilters = filing ? { ...filters, filing } : filters
    const saved = await prisma.payrollReportRun.create({ data: { reportType, reportName: template.name, periodStart: start, periodEnd: end, currencyCode: currency, filters: savedFilters, columns, rows, generatedById } })
    return { id: saved.id, reportType, reportName: template.name, periodStart: start, periodEnd: end, currencyCode: currency, filters: savedFilters, filing, departmentScope: scope, columns, rows, generatedAt: saved.generatedAt, rowCount: rows.length }
  }

  /**
   * Marks a statutory schedule ready for filing. Sign-off policy: a schedule that lists any employee with a
   * missing statutory identifier is withheld (409 PAYROLL_REPORT_WITHHELD); add the identifiers and regenerate.
   */
  static async markReadyForFiling(id: string, user: any) {
    const report: any = await prisma.payrollReportRun.findUnique({ where: { id } })
    if (!report) throw Object.assign(new Error("Payroll report not found."), { status: 404 })
    if (!FILING_REPORTS.has(report.reportType)) throw Object.assign(new Error("Only statutory schedules (P4, NSSA) are marked ready for filing."), { status: 400 })
    const filters = (report.filters && typeof report.filters === "object") ? report.filters : {}
    const filing = filters.filing || filingState(Array.isArray(report.rows) ? report.rows : [])
    if (filing.status === "READY_FOR_FILING") return { id, reportName: report.reportName, filing }
    if (filing.exceptions?.length) {
      const list = filing.exceptions.slice(0, 5).map((e: any) => `${e.employeeNumber} (${e.missingIdentifiers})`).join("; ")
      throw Object.assign(new Error(`This schedule is withheld from filing: ${filing.exceptions.length} employee(s) are missing statutory identifiers - ${list}${filing.exceptions.length > 5 ? "; ..." : ""}. Add the identifiers and regenerate the report.`), { status: 409, code: "PAYROLL_REPORT_WITHHELD", exceptions: filing.exceptions })
    }
    const next = { ...filing, status: "READY_FOR_FILING", readyById: user?.id || null, readyByName: `${user?.firstName || ""} ${user?.lastName || ""}`.trim() || null, readyAt: new Date().toISOString() }
    await prisma.payrollReportRun.update({ where: { id }, data: { filters: { ...filters, filing: next } } })
    return { id, reportName: report.reportName, filing: next }
  }
}
