// @ts-nocheck
/**
 * Payroll audit trail.
 *
 * The runtime's logEvent() wrote to an in-memory array that died with the page,
 * so the Audit Trail screen — a governance screen — showed six invented events
 * and nothing that had actually happened was recorded anywhere.
 *
 * Backed by `payroll_audit_events`, created by
 *   npm run db:migrate:payroll-v6-audit-table
 * That table is managed outside Prisma on purpose (see the migration script),
 * so everything here goes through $queryRaw/$executeRaw and schema.prisma is
 * untouched.
 *
 * Recording must never break the thing it is recording: every write is
 * best-effort and swallows its own errors, so a missing table or a failed
 * insert cannot fail a payroll run.
 */
import { randomUUID } from "crypto"
import { prisma } from "../../utils/database"

export type PayrollAuditInput = {
  action: string
  eventClass?: "Change" | "Approval" | "Access" | "Release" | "Security" | "Sensitive"
  entityType?: string | null
  entityId?: string | null
  entityLabel?: string | null
  detail?: string | null
  actor?: { id?: string | null; firstName?: string | null; lastName?: string | null; role?: { name?: string | null } | null } | null
  /** Request hook lets route-wide auditing avoid duplicating a controller's richer event. */
  request?: any
}

export class PayrollAuditService {
  /** Best-effort write. Never throws. */
  static async record(input: PayrollAuditInput): Promise<void> {
    try {
      const actorName = input.actor
        ? `${input.actor.firstName ?? ""} ${input.actor.lastName ?? ""}`.trim() || null
        : null
      await prisma.$executeRawUnsafe(
        `INSERT INTO payroll_audit_events
           (id, occurred_at, actor_user_id, actor_name, actor_role, action,
            event_class, entity_type, entity_id, entity_label, detail)
         VALUES (?, UTC_TIMESTAMP(3), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        randomUUID(),
        input.actor?.id ?? null,
        actorName,
        input.actor?.role?.name ?? null,
        input.action,
        input.eventClass ?? "Change",
        input.entityType ?? null,
        input.entityId ?? null,
        input.entityLabel ?? null,
        input.detail ?? null,
      )
      if (input.request) input.request.__payrollAuditRecorded = true
    } catch (err) {
      // Deliberately swallowed: an audit write must not fail a payroll run.
      console.error("[payroll-audit] failed to record event", input.action, err)
    }
  }

  /**
   * Most recent events first. `limit` is clamped so a caller cannot ask for the
   * whole table.
   */
  static async list(options: {
    limit?: number
    page?: number
    search?: string
    actor?: string
    eventClass?: string
    from?: string
    to?: string
    entityType?: string
    entityId?: string
    action?: string
  } = {}) {
    const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 100)
    const page = Math.max(1, Math.floor(Number(options.page) || 1))
    const offset = (page - 1) * limit

    const where: string[] = []
    const params: any[] = []
    if (options.entityType) {
      where.push("entity_type = ?")
      params.push(options.entityType)
    }
    if (options.entityId) {
      where.push("entity_id = ?")
      params.push(options.entityId)
    }
    if (options.action) {
      where.push("action LIKE ?")
      params.push(`%${options.action.trim()}%`)
    }
    if (options.eventClass) { where.push("event_class = ?"); params.push(options.eventClass) }
    if (options.actor) {
      where.push("(actor_name LIKE ? OR actor_role LIKE ?)")
      params.push(`%${options.actor.trim()}%`, `%${options.actor.trim()}%`)
    }
    if (options.search) {
      const q = `%${options.search.trim()}%`
      where.push("(action LIKE ? OR entity_label LIKE ? OR entity_type LIKE ? OR detail LIKE ? OR actor_name LIKE ? OR actor_role LIKE ?)")
      params.push(q, q, q, q, q, q)
    }
    const dateValue = (value?: string) => value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
    const from = dateValue(options.from)
    const to = dateValue(options.to)
    if (from) { where.push("occurred_at >= ?"); params.push(`${from} 00:00:00.000`) }
    if (to) { where.push("occurred_at <= ?"); params.push(`${to} 23:59:59.999`) }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : ""

    try {
      const [rows, countRows, statRows] = await Promise.all([
        prisma.$queryRawUnsafe<any[]>(
        `SELECT id, occurred_at, actor_user_id, actor_name, actor_role, action,
                event_class, entity_type, entity_id, entity_label, detail
           FROM payroll_audit_events
           ${clause}
          ORDER BY occurred_at DESC, id DESC
          LIMIT ${limit} OFFSET ${offset}`,
        ...params,
        ),
        prisma.$queryRawUnsafe<any[]>(`SELECT COUNT(*) AS total FROM payroll_audit_events ${clause}`, ...params),
        prisma.$queryRawUnsafe<any[]>(`SELECT COUNT(*) AS total,
          SUM(event_class = 'Approval') AS approvals,
          SUM(event_class = 'Change') AS changes,
          SUM(event_class = 'Access') AS accesses,
          SUM(event_class = 'Release') AS releases,
          SUM(event_class = 'Security') AS security,
          SUM(event_class = 'Sensitive') AS sensitive_events,
          COUNT(DISTINCT actor_user_id) AS actors
          FROM payroll_audit_events`),
      ])
      const items = rows.map((r) => ({
        id: r.id,
        occurredAt: r.occurred_at,
        actorUserId: r.actor_user_id,
        actorName: r.actor_name,
        actorRole: r.actor_role,
        action: r.action,
        eventClass: r.event_class,
        entityType: r.entity_type,
        entityId: r.entity_id,
        entityLabel: r.entity_label,
        detail: r.detail,
      }))
      const total = Number(countRows?.[0]?.total ?? 0)
      const rawStats = statRows?.[0] ?? {}
      const stats = Object.fromEntries(Object.entries(rawStats)
        .filter(([key]) => key !== "sensitive_events")
        .map(([key, value]) => [key, Number(value ?? 0)]))
      stats.sensitive = Number(rawStats.sensitive_events ?? 0)
      return { items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }, stats }
    } catch (err) {
      // The table is created by a migration script rather than by Prisma, so a
      // database that has not had it applied yet must degrade to an empty
      // trail rather than a 500.
      console.error("[payroll-audit] failed to read events", err)
      return { items: [], pagination: { page, limit, total: 0, totalPages: 0 }, stats: { total: 0, approvals: 0, changes: 0, accesses: 0, releases: 0, security: 0, sensitive: 0, actors: 0 } }
    }
  }
}
