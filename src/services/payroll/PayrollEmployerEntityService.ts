/**
 * PAY-INT-008: legal-employer (tenant) isolation for Payroll.
 *
 * The platform's legal-entity concept is Accounting's: forecast_entities (INTERNAL_SUBSIDIARY rows are the
 * group's own companies, exactly one is_default), journal_entries.forecast_entity_id, and
 * accounting_entity_access (a user with rows is restricted to those entities; a user with none is
 * unrestricted). Payroll had no employer column, so a pay group now names its employer
 * (payroll_pay_groups.forecast_entity_id, NULL = default entity) and a run belongs to its calendar
 * period's pay group's employer.
 *   - Payroll journals are tagged with the employer entity (so Accounting's own scope applies to them).
 *   - assertRunAccess() refuses (403) a run of an employer the user is not granted.
 *   - accountingPayload() returns the payroll-to-accounting payload of one employer: its runs and their
 *     posted journals only.
 */
import { prisma } from "../../utils/database"
import { loadEntityScope } from "../../utils/entityScope"

const q = (sql: string, ...a: any[]) => prisma.$queryRawUnsafe(sql, ...a) as Promise<any[]>
const httpError = (status: number, message: string) => Object.assign(new Error(message), { status, statusCode: status })

export class PayrollEmployerEntityService {
  static async defaultEntityId(): Promise<string | null> {
    const d = await prisma.forecastEntity.findFirst({ where: { isDefault: true }, select: { id: true } })
    return d?.id || null
  }

  /** Employer entity id of a run (pay group's, else the default entity). */
  static async entityOfRun(runId: string, db: any = prisma): Promise<string | null> {
    const r = (await db.$queryRawUnsafe(
      `SELECT g.forecast_entity_id AS e FROM payroll_runs r LEFT JOIN payroll_calendar_periods p ON p.id = r.calendar_period_id
         LEFT JOIN payroll_pay_groups g ON g.id = p.pay_group_id WHERE r.id = ?`, runId) as any[])[0]
    return r?.e || (await PayrollEmployerEntityService.defaultEntityId())
  }

  /** Entity ids the user may see, or null when unrestricted. */
  static async allowedEntities(userId: string): Promise<string[] | null> {
    const scope = await loadEntityScope(prisma, userId)
    return scope ? scope.entityIds : null
  }

  static async assertRunAccess(userId: string | undefined, runId: string) {
    if (!userId || !runId) return
    const allowed = await PayrollEmployerEntityService.allowedEntities(userId)
    if (!allowed) return
    const exists = await prisma.payrollRun.findUnique({ where: { id: runId }, select: { id: true } })
    if (!exists) return
    const entity = await PayrollEmployerEntityService.entityOfRun(runId)
    if (!entity || !allowed.includes(entity)) throw httpError(403, "This payroll run belongs to another employer. You do not have access to it.")
  }

  /** Run ids the user may not see (for list filtering). */
  static async hiddenRunIds(userId: string | undefined): Promise<Set<string>> {
    if (!userId) return new Set()
    const allowed = await PayrollEmployerEntityService.allowedEntities(userId)
    if (!allowed) return new Set()
    const def = await PayrollEmployerEntityService.defaultEntityId()
    const rows = await q(`SELECT r.id, COALESCE(g.forecast_entity_id, ?) AS e FROM payroll_runs r LEFT JOIN payroll_calendar_periods p ON p.id = r.calendar_period_id
                            LEFT JOIN payroll_pay_groups g ON g.id = p.pay_group_id`, def)
    return new Set(rows.filter((r) => !allowed.includes(r.e)).map((r) => r.id))
  }

  /** Tags a payroll journal with the run's employer entity. `db` may be a transaction client. */
  static async tagJournal(journalEntryId: string, runId: string, db: any = prisma) {
    const entity = await PayrollEmployerEntityService.entityOfRun(runId, db)
    if (entity) await db.$executeRawUnsafe("UPDATE journal_entries SET forecast_entity_id = ? WHERE id = ?", entity, journalEntryId)
  }

  static async setPayGroupEntity(payGroupId: string, entityId: string | null) {
    if (entityId) {
      const e = await prisma.forecastEntity.findFirst({ where: { id: entityId, isActive: true, type: "INTERNAL_SUBSIDIARY" }, select: { id: true } })
      if (!e) throw httpError(400, "Choose an active group company (internal subsidiary) as the employer.")
    }
    const n = await prisma.$executeRawUnsafe("UPDATE payroll_pay_groups SET forecast_entity_id = ? WHERE id = ?", entityId, payGroupId)
    if (!n) throw httpError(404, "Pay group not found")
    return { payGroupId, forecastEntityId: entityId }
  }

  static async employers() {
    const def = await PayrollEmployerEntityService.defaultEntityId()
    return q(`SELECT f.id, f.name, f.is_default AS isDefault, COUNT(g.id) AS payGroups FROM forecast_entities f
                LEFT JOIN payroll_pay_groups g ON COALESCE(g.forecast_entity_id, ?) = f.id
               WHERE f.entity_type = 'INTERNAL_SUBSIDIARY' AND f.is_active = 1 GROUP BY f.id, f.name, f.is_default ORDER BY f.is_default DESC, f.name`, def)
      .then((rows) => rows.map((r) => ({ ...r, isDefault: !!r.isDefault, payGroups: Number(r.payGroups) })))
  }

  /**
   * Payroll-to-accounting payload for one employer: completed/paid runs whose employer is `entityId`, with
   * their posted journal lines. A restricted user may ask only for an entity they are granted.
   */
  static async accountingPayload(userId: string | undefined, entityId: string | undefined) {
    const allowed = userId ? await PayrollEmployerEntityService.allowedEntities(userId) : null
    const def = await PayrollEmployerEntityService.defaultEntityId()
    const target = entityId || (allowed && allowed.length === 1 ? allowed[0] : def)
    if (!target) throw httpError(400, "Choose an employer.")
    if (allowed && !allowed.includes(target)) throw httpError(403, "You do not have access to this employer's payroll.")
    const entity = await prisma.forecastEntity.findUnique({ where: { id: target }, select: { id: true, name: true } })
    if (!entity) throw httpError(404, "Employer not found")
    const runs = await q(
      `SELECT r.id, r.name, r.payPeriod, r.status, r.totalGrossPay, r.totalNetPay, r.journal_entry_id AS journalEntryId, g.code AS payGroup,
              COALESCE(g.forecast_entity_id, ?) AS employerEntityId
         FROM payroll_runs r JOIN payroll_calendar_periods p ON p.id = r.calendar_period_id JOIN payroll_pay_groups g ON g.id = p.pay_group_id
        WHERE COALESCE(g.forecast_entity_id, ?) = ? AND r.status IN ('COMPLETED','PAID') ORDER BY r.startDate`, def, def, target)
    const jeIds = runs.map((r) => r.journalEntryId).filter(Boolean)
    const lines = jeIds.length ? await q(
      `SELECT je.id AS journalEntryId, je.referenceNumber, je.forecast_entity_id AS journalEntityId, a.accountNo, l.debitAmount, l.creditAmount, l.description
         FROM journal_entries je JOIN journal_entry_lines l ON l.journalEntryId = je.id JOIN chart_of_accounts a ON a.id = l.chartOfAccountId
        WHERE je.id IN (${jeIds.map(() => "?").join(",")})`, ...jeIds) : []
    return {
      employer: entity,
      runs: runs.map((r) => ({ ...r, totalGrossPay: String(r.totalGrossPay), totalNetPay: String(r.totalNetPay),
        journal: lines.filter((l) => l.journalEntryId === r.journalEntryId).map((l) => ({ ...l, debitAmount: String(l.debitAmount), creditAmount: String(l.creditAmount) })) })),
    }
  }
}
