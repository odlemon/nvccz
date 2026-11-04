// @ts-nocheck
import { prisma } from "../../utils/database"

const catalog = [
  { id: "payroll-summary", name: "Payroll Summary", category: "Payroll control", frequency: "Every run", description: "Calculated headcount, gross pay, deductions and net pay by currency." },
  { id: "p4-schedule", name: "P4 Statutory Schedule", category: "Statutory", frequency: "Monthly", description: "Employee payroll and statutory deduction schedule for statutory filing review." },
  { id: "nssa-schedule", name: "NSSA Contribution Schedule", category: "Statutory", frequency: "Monthly", description: "Employee gross pay and recorded NSSA deductions for contribution reconciliation." },
  { id: "payroll-audit", name: "Payroll Audit Activity", category: "Audit", frequency: "On demand", description: "Payroll changes recorded in the system audit trail during the selected period." },
  { id: "training-compliance", name: "Training and Certification Compliance", category: "Human capital", frequency: "Monthly", description: "Certification status and expiry dates from the training compliance register." },
]

const money = (v: any) => Number(v || 0)
const label = (e: any) => `${e?.user?.firstName || ""} ${e?.user?.lastName || ""}`.trim() || "Employee"

export class PayrollReportService {
  static async list({ page = 1, limit = 10, search = "", type = "" } = {}) {
    const take = Math.min(50, Math.max(1, Number(limit) || 10))
    const current = Math.max(1, Number(page) || 1)
    const where = {
      ...(type ? { reportType: String(type) } : {}),
      ...(search ? { reportName: { contains: String(search) } } : {}),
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

  static async generate({ reportType, periodStart, periodEnd, currencyCode, generatedById }) {
    const template = catalog.find((r) => r.id === reportType)
    if (!template) throw Object.assign(new Error("Choose a supported Payroll report."), { status: 400 })
    // Store DATE columns at midday UTC: Prisma/MySQL otherwise applies the host
    // timezone to a near-midnight Date and can shift the saved day by one.
    const start = new Date(`${periodStart}T12:00:00.000Z`)
    const end = new Date(`${periodEnd}T12:00:00.000Z`)
    const endBoundary = new Date(`${periodEnd}T23:59:59.999Z`)
    if (!periodStart || !periodEnd || Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) throw Object.assign(new Error("Choose a valid start and end date."), { status: 400 })
    const currency = currencyCode ? String(currencyCode).trim().toUpperCase() : null
    const filters = { periodStart, periodEnd, currencyCode: currency }
    let columns: string[] = []
    let rows: any[] = []

    if (["payroll-summary", "p4-schedule", "nssa-schedule"].includes(reportType)) {
      const runs = await prisma.payrollRun.findMany({
        where: { startDate: { lte: endBoundary }, endDate: { gte: start }, status: "COMPLETED" },
        include: { employeePayrolls: { include: { employee: { include: { user: { select: { firstName: true, lastName: true } } } }, currency: { select: { code: true } }, deductions: { include: { deductionType: { select: { code: true, name: true } }, currency: { select: { code: true } } } } } }, currency: { select: { code: true } } },
        orderBy: { endDate: "asc" },
      })
      for (const run of runs) for (const p of run.employeePayrolls) {
        const ccy = String(p.currency?.code || run.currency?.code || "").toUpperCase()
        if (currency && ccy !== currency) continue
        const deductions = p.deductions || []
        const findDeduction = (needle: string) => deductions.filter((d: any) => `${d.deductionType?.code || ""} ${d.deductionType?.name || ""}`.toUpperCase().includes(needle)).reduce((sum: number, d: any) => sum + money(d.amount), 0)
        const common = { period: run.payPeriod, employeeNumber: p.employee?.employeeNumber || "", employee: label(p.employee), currency: ccy, grossPay: money(p.grossPay), totalDeductions: money(p.totalDeductions), netPay: money(p.netPay) }
        if (reportType === "payroll-summary") rows.push(common)
        else rows.push({ ...common, paye: findDeduction("PAYE"), nssa: findDeduction("NSSA"), aidsLevy: findDeduction("AIDS") })
      }
      columns = reportType === "payroll-summary" ? ["Period", "Employee number", "Employee", "Currency", "Gross pay", "Deductions", "Net pay"] : ["Period", "Employee number", "Employee", "Currency", "Gross pay", "PAYE", "NSSA", "AIDS levy", "Net pay"]
    } else if (reportType === "training-compliance") {
      const certs = await prisma.employeeCertification.findMany({ where: { OR: [{ issuedDate: { gte: start, lte: end } }, { expirationDate: { gte: start, lte: end } }] }, include: { employee: { include: { user: { select: { firstName: true, lastName: true } } } }, course: { select: { code: true, title: true } } }, orderBy: [{ expirationDate: "asc" }] })
      rows = certs.map((c: any) => ({ employeeNumber: c.employee?.employeeNumber || "", employee: label(c.employee), courseCode: c.course?.code || "", course: c.course?.title || "", issuedDate: c.issuedDate, expirationDate: c.expirationDate, status: c.status }))
      columns = ["Employee number", "Employee", "Course code", "Course", "Issued", "Expires", "Status"]
    } else {
      const events = await prisma.auditLog.findMany({ where: { createdAt: { gte: start, lte: endBoundary }, entityType: { in: ["PayrollRun", "EmployeePayroll", "Payslip", "PayrollDocument", "PayrollDeduction"] } }, orderBy: { createdAt: "desc" }, take: 500, select: { action: true, entityType: true, createdAt: true, user: { select: { firstName: true, lastName: true } } } })
      rows = events.map((event: any) => ({ activity: event.action, recordType: event.entityType, performedBy: label(event.user), occurredAt: event.createdAt }))
      columns = ["Activity", "Record type", "Performed by", "Occurred at"]
    }
    if (rows.length > 500) rows = rows.slice(0, 500)
    const saved = await prisma.payrollReportRun.create({ data: { reportType, reportName: template.name, periodStart: start, periodEnd: end, currencyCode: currency, filters, columns, rows, generatedById } })
    return { id: saved.id, reportType, reportName: template.name, periodStart: start, periodEnd: end, currencyCode: currency, filters, columns, rows, generatedAt: saved.generatedAt, rowCount: rows.length }
  }
}
