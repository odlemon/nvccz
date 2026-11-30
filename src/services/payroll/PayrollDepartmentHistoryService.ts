/**
 * PAY-INT-006: employee master sync with HR (department / cost centre), effective-dated.
 *
 * HR (Performance > Organisation, PUT /api/performance/org/people/:id/reporting) changes a person's
 * department on users.departmentId and writes an AuditLog row (entityType "ReportingLine"); it has no
 * effective date. Payroll keeps its own effective-dated history in payroll_employee_department_history:
 *   - syncFromHr() pulls the authorised HR department of each employee, and where it differs from the
 *     department Payroll holds, records it with source HR, the HR audit row id and its timestamp, and the
 *     effective date given by the payroll user (default: the HR change date).
 *   - departmentsAsOf() resolves the department / cost centre in force on a date (period end).
 *   - snapshotRun() writes that onto employee_payrolls when a run is processed, so posted runs keep the
 *     department they were paid under.
 * Table + columns: prisma/migrations/20261129030000_payroll_department_history_and_employer_entity.
 */
import { randomUUID } from "crypto"
import { prisma } from "../../utils/database"

const q = (sql: string, ...a: any[]) => prisma.$queryRawUnsafe(sql, ...a) as Promise<any[]>
const x = (sql: string, ...a: any[]) => prisma.$executeRawUnsafe(sql, ...a)
const day = (d: Date | string) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10))
const isDay = (v: any) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`))

export type DeptAsOf = { departmentName: string | null; costCentre: string | null; effectiveFrom: string | null; source: string }

export class PayrollDepartmentHistoryService {
  /** Department / cost centre in force on `onDate` per employee; current master when no history row applies. */
  static async departmentsAsOf(employeeIds: string[], onDate: Date | string): Promise<Map<string, DeptAsOf>> {
    const out = new Map<string, DeptAsOf>()
    if (!employeeIds.length) return out
    const marks = employeeIds.map(() => "?").join(",")
    const hist = await q(
      `SELECT h.employee_id AS e, h.department_name AS d, h.cost_centre AS c, DATE_FORMAT(h.effective_from,'%Y-%m-%d') AS f, h.source AS s
         FROM payroll_employee_department_history h
        WHERE h.employee_id IN (${marks}) AND h.effective_from <= ?
        ORDER BY h.employee_id, h.effective_from`, ...employeeIds, day(onDate)).catch(() => [])
    for (const r of hist) out.set(r.e, { departmentName: r.d, costCentre: r.c, effectiveFrom: r.f, source: r.s })
    const missing = employeeIds.filter((id) => !out.has(id))
    if (missing.length) {
      const cur = await q(
        `SELECT e.id AS e, COALESCE(d.name, e.department_code) AS d, u.cost_centre AS c
           FROM employees e LEFT JOIN users u ON u.id = e.userId LEFT JOIN departments d ON d.id = u.departmentId
          WHERE e.id IN (${missing.map(() => "?").join(",")})`, ...missing)
      for (const r of cur) out.set(r.e, { departmentName: r.d, costCentre: r.c, effectiveFrom: null, source: "MASTER" })
    }
    return out
  }

  /** Writes the period-end department / cost centre onto every employee_payrolls row of the run. */
  static async snapshotRun(payrollRunId: string) {
    const run = await prisma.payrollRun.findUnique({ where: { id: payrollRunId }, select: { endDate: true } })
    if (!run) return
    const rows = await q("SELECT id, employeeId FROM employee_payrolls WHERE payrollRunId = ?", payrollRunId)
    const map = await PayrollDepartmentHistoryService.departmentsAsOf(rows.map((r) => r.employeeId), run.endDate)
    for (const r of rows) {
      const d = map.get(r.employeeId)
      await x("UPDATE employee_payrolls SET department_name = ?, cost_centre = ?, department_effective_from = ? WHERE id = ?",
        d?.departmentName ?? null, d?.costCentre ?? null, d?.effectiveFrom ?? null, r.id)
    }
  }

  /** Snapshot per employee_payrolls id (for reports); rows without one are absent. */
  static async snapshotsFor(employeePayrollIds: string[]) {
    const out = new Map<string, { departmentName: string | null; costCentre: string | null }>()
    for (let i = 0; i < employeePayrollIds.length; i += 500) {
      const part = employeePayrollIds.slice(i, i + 500)
      if (!part.length) continue
      const rows = await q(`SELECT id, department_name AS d, cost_centre AS c FROM employee_payrolls WHERE id IN (${part.map(() => "?").join(",")}) AND department_name IS NOT NULL`, ...part).catch(() => [])
      for (const r of rows) out.set(r.id, { departmentName: r.d, costCentre: r.c })
    }
    return out
  }

  static async history(employeeId: string) {
    return q(`SELECT id, department_name AS departmentName, cost_centre AS costCentre, DATE_FORMAT(effective_from,'%Y-%m-%d') AS effectiveFrom,
                     source, source_ref AS sourceRef, source_timestamp AS sourceTimestamp, created_by AS createdBy, created_at AS createdAt
                FROM payroll_employee_department_history WHERE employee_id = ? ORDER BY effective_from`, employeeId)
  }

  /**
   * Pulls authorised HR departments into Payroll. body: { effectiveFrom?: 'YYYY-MM-DD', employeeIds?: string[] }.
   * A change is not dated into a period already processed for that employee (closed periods are corrected by
   * an approved adjustment, never re-allocated by a sync).
   */
  static async syncFromHr(body: any, actorId?: string) {
    const effectiveOverride = body?.effectiveFrom
    if (effectiveOverride !== undefined && effectiveOverride !== null && !isDay(effectiveOverride)) throw Object.assign(new Error("Effective date must be a real date (YYYY-MM-DD)."), { status: 400 })
    const only: string[] | null = Array.isArray(body?.employeeIds) && body.employeeIds.length ? body.employeeIds.map(String) : null
    const employees = await q(
      `SELECT e.id, e.employeeNumber AS number, e.userId, e.department_code AS code, e.contract_effective_date AS contractFrom, e.createdAt,
              u.departmentId AS hrDeptId, d.name AS hrDept, u.cost_centre AS hrCostCentre, u.updatedAt AS userUpdatedAt
         FROM employees e JOIN users u ON u.id = e.userId LEFT JOIN departments d ON d.id = u.departmentId
        WHERE e.terminated = 0 ${only ? `AND e.id IN (${only.map(() => "?").join(",")})` : ""}`, ...(only || []))
    const changes: any[] = [], unchanged: string[] = [], refused: any[] = []
    for (const e of employees) {
      const latest = (await q(
        "SELECT department_name AS d, cost_centre AS c, DATE_FORMAT(effective_from,'%Y-%m-%d') AS f FROM payroll_employee_department_history WHERE employee_id = ? ORDER BY effective_from DESC LIMIT 1", e.id))[0]
      const heldDept = latest ? latest.d : e.code
      const heldCc = latest ? latest.c : e.hrCostCentre
      if ((heldDept || null) === (e.hrDept || null) && (heldCc || null) === (e.hrCostCentre || null)) { unchanged.push(e.number); continue }
      // The HR record that authorised it: latest ReportingLine audit row for this user (HR's own log).
      const auditRow = (await q(
        "SELECT id, createdAt FROM audit_logs WHERE entityType = 'ReportingLine' AND entityId = ? ORDER BY createdAt DESC LIMIT 1", e.userId).catch(() => []))[0]
      const sourceTs: Date = auditRow?.createdAt || e.userUpdatedAt
      const effectiveFrom = effectiveOverride || day(sourceTs)
      const closed = (await q(
        "SELECT r.payPeriod AS p FROM employee_payrolls ep JOIN payroll_runs r ON r.id = ep.payrollRunId WHERE ep.employeeId = ? AND r.status IN ('COMPLETED','PAID') AND r.endDate >= ? LIMIT 1",
        e.id, effectiveFrom))[0]
      if (closed) { refused.push({ employeeNumber: e.number, reason: `${closed.p} is already processed for this employee. Date the move after it; a closed period is corrected by an approved adjustment.` }); continue }
      if (!latest) {
        const openFrom = e.contractFrom ? day(e.contractFrom) : day(e.createdAt)
        if (openFrom < effectiveFrom) await x(
          "INSERT IGNORE INTO payroll_employee_department_history (id, employee_id, department_name, cost_centre, effective_from, source, created_by, created_at) VALUES (?,?,?,?,?,?,?,UTC_TIMESTAMP(3))",
          `pedh_${randomUUID()}`, e.id, e.code, e.hrCostCentre, openFrom, "OPENING", actorId || null)
      }
      await x(
        `INSERT INTO payroll_employee_department_history (id, employee_id, department_id, department_name, cost_centre, effective_from, source, source_ref, source_timestamp, created_by, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3))
         ON DUPLICATE KEY UPDATE department_id = VALUES(department_id), department_name = VALUES(department_name), cost_centre = VALUES(cost_centre),
           source = VALUES(source), source_ref = VALUES(source_ref), source_timestamp = VALUES(source_timestamp), created_by = VALUES(created_by)`,
        `pedh_${randomUUID()}`, e.id, e.hrDeptId, e.hrDept, e.hrCostCentre, effectiveFrom, "HR", auditRow?.id || null, sourceTs, actorId || null)
      // The master (today's value) follows HR once the move is in force.
      if (effectiveFrom <= day(new Date())) await x("UPDATE employees SET department_code = ? WHERE id = ?", e.hrDept, e.id)
      changes.push({ employeeNumber: e.number, from: heldDept || null, to: e.hrDept || null, costCentre: e.hrCostCentre || null, effectiveFrom, source: "HR", sourceRef: auditRow?.id || null, sourceTimestamp: sourceTs })
    }
    return { synced: changes.length, changes, unchanged: unchanged.length, refused }
  }
}
