/**
 * PAY-E2E-008: in-product end-to-end UAT register and client acceptance sign-off.
 *
 * Tables (migration 20261129200000_payroll_e2e_uat_acceptance):
 *   payroll_uat_cases           one row per UAT case (Pass / Fail / Blocked / Not Run / N/A)
 *   payroll_uat_defects         defect register; a waiver needs a reason and an approver
 *   payroll_uat_training_items  training completion checklist (one row per handbook session)
 *   payroll_uat_signoffs        client acceptance records, each with a frozen P0 / blocker snapshot
 *
 * Sign-off is refused (409) while any P0 case is Fail / Blocked / Not Run, or while any Critical defect is
 * open without a waiver. Statutory approval is derived from payroll_statutory_versions (maker-checker).
 */
import { randomUUID } from "crypto";
import { prisma } from "../../utils/database";

const q = (sql: string, ...a: any[]) => prisma.$queryRawUnsafe(sql, ...a) as Promise<any[]>;
const x = (sql: string, ...a: any[]) => prisma.$executeRawUnsafe(sql, ...a);
const newId = (p: string) => `${p}_${randomUUID().replace(/-/g, "").slice(0, 22)}`;
const fail = (status: number, message: string, extra?: Record<string, unknown>): never => {
  throw Object.assign(new Error(message), { status, ...(extra || {}) });
};

export const UAT_STATUSES = ["Pass", "Fail", "Blocked", "Not Run", "N/A"] as const;
export const DEFECT_SEVERITIES = ["Critical", "High", "Medium", "Low"] as const;
export const DEFECT_STATUSES = ["Open", "Fixed", "Closed", "Waived"] as const;
/** The case that the client sign-off itself satisfies: it is excluded from the blocker check and set to Pass by a successful sign-off. */
export const ACCEPTANCE_CASE_ID = "PAY-E2E-008";

const userName = async (userId?: string) => {
  if (!userId) return { name: "", role: "" };
  const [u] = await q(
    "SELECT TRIM(CONCAT(COALESCE(u.firstName,''),' ',COALESCE(u.lastName,''))) AS name, u.email, r.name AS role FROM users u LEFT JOIN roles r ON r.id = u.roleId WHERE u.id = ?",
    userId,
  );
  return { name: u?.name || u?.email || userId, role: u?.role || "" };
};

const day = (v: any) => (v ? new Date(v).toISOString().slice(0, 10) : null);

export class PayrollUatService {
  /** Company (pay group) and pay period choices for the page context. */
  static async context() {
    const payGroups = await q("SELECT id, code, name, currency_code AS currencyCode FROM payroll_pay_groups WHERE is_active = 1 ORDER BY name");
    const periods = await q(
      "SELECT p.id, p.pay_group_id AS payGroupId, p.period_label AS label, DATE_FORMAT(p.period_start,'%Y-%m-%d') AS periodStart, DATE_FORMAT(p.period_end,'%Y-%m-%d') AS periodEnd, p.status FROM payroll_calendar_periods p ORDER BY p.period_start DESC",
    );
    return { payGroups, periods };
  }

  static async listCases(filters: { priority?: string; status?: string; search?: string }) {
    const where: string[] = [];
    const args: any[] = [];
    if (filters.priority) { where.push("priority = ?"); args.push(String(filters.priority)); }
    if (filters.status) {
      const list = String(filters.status).split(",").map((s) => s.trim()).filter(Boolean);
      if (list.length) { where.push(`status IN (${list.map(() => "?").join(",")})`); args.push(...list); }
    }
    if (filters.search) { where.push("(case_id LIKE ? OR title LIKE ? OR workstream LIKE ?)"); const s = `%${filters.search}%`; args.push(s, s, s); }
    const rows = await q(
      `SELECT case_id AS caseId, workstream, priority, role, title, status, evidence, tester, DATE_FORMAT(tested_on,'%Y-%m-%d') AS testedOn, updated_at AS updatedAt
         FROM payroll_uat_cases ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY case_id`,
      ...args,
    );
    return { items: rows, counts: await this.counts() };
  }

  static async counts() {
    const rows = await q("SELECT priority, status, COUNT(*) AS n FROM payroll_uat_cases GROUP BY priority, status");
    const out: Record<string, Record<string, number>> = {};
    for (const r of rows) { (out[r.priority] ||= {})[r.status] = Number(r.n); }
    return out;
  }

  static async updateCase(caseId: string, body: any, actorId?: string) {
    const [c] = await q("SELECT case_id FROM payroll_uat_cases WHERE case_id = ?", caseId);
    if (!c) fail(404, "UAT case not found.");
    const status = String(body?.status || "");
    if (!UAT_STATUSES.includes(status as any)) fail(400, `Status must be one of ${UAT_STATUSES.join(", ")}.`);
    const evidence = String(body?.evidence || "").trim();
    if (status === "Pass" && !evidence) fail(400, "A Pass needs evidence.");
    if ((status === "Fail" || status === "Blocked") && !evidence) fail(400, "Record what failed or what blocks the case.");
    const tester = (await userName(actorId)).name;
    await x(
      "UPDATE payroll_uat_cases SET status = ?, evidence = ?, tester = ?, tested_on = CURDATE(), updated_by = ? WHERE case_id = ?",
      status, evidence || null, tester, actorId || null, caseId,
    );
    return (await q("SELECT case_id AS caseId, priority, title, status, evidence, tester, DATE_FORMAT(tested_on,'%Y-%m-%d') AS testedOn FROM payroll_uat_cases WHERE case_id = ?", caseId))[0];
  }

  // ---------------------------------------------------------------- defects
  static async listDefects() {
    return q(
      `SELECT d.id, d.defect_ref AS defectRef, d.case_id AS caseId, d.severity, d.title, d.detail, d.status, d.waiver_reason AS waiverReason,
              d.waiver_approver AS waiverApprover, d.waived_at AS waivedAt, d.created_at AS createdAt, d.updated_at AS updatedAt, c.priority AS casePriority
         FROM payroll_uat_defects d LEFT JOIN payroll_uat_cases c ON c.case_id = d.case_id
        ORDER BY FIELD(d.status,'Open','Fixed','Waived','Closed'), FIELD(d.severity,'Critical','High','Medium','Low'), d.created_at`,
    );
  }

  private static validateDefect(body: any, partial: boolean) {
    const out: Record<string, any> = {};
    if (!partial || body?.title !== undefined) { const t = String(body?.title || "").trim(); if (!t) fail(400, "A defect needs a title."); out.title = t.slice(0, 255); }
    if (!partial || body?.severity !== undefined) { if (!DEFECT_SEVERITIES.includes(body?.severity)) fail(400, `Severity must be one of ${DEFECT_SEVERITIES.join(", ")}.`); out.severity = body.severity; }
    if (body?.status !== undefined) { if (!DEFECT_STATUSES.includes(body.status)) fail(400, `Status must be one of ${DEFECT_STATUSES.join(", ")}.`); out.status = body.status; }
    if (body?.detail !== undefined) out.detail = String(body.detail || "").trim() || null;
    if (body?.caseId !== undefined) out.caseId = String(body.caseId || "").trim() || null;
    return out;
  }

  static async createDefect(body: any, actorId?: string) {
    const v = this.validateDefect(body, false);
    if (v.caseId) { const [c] = await q("SELECT case_id FROM payroll_uat_cases WHERE case_id = ?", v.caseId); if (!c) fail(400, `UAT case ${v.caseId} does not exist.`); }
    if (v.status === "Waived") fail(400, "Record the defect first, then waive it with a reason and approver.");
    const [{ n }] = await q("SELECT COALESCE(MAX(CAST(SUBSTRING(defect_ref, 13) AS UNSIGNED)), 0) AS n FROM payroll_uat_defects");
    const ref = `PAY-UAT-DEF-${String(Number(n) + 1).padStart(3, "0")}`;
    const id = newId("pud");
    await x(
      "INSERT INTO payroll_uat_defects (id, defect_ref, case_id, severity, title, detail, status, created_by) VALUES (?,?,?,?,?,?,?,?)",
      id, ref, v.caseId || null, v.severity, v.title, v.detail || null, v.status || "Open", actorId || null,
    );
    return (await this.listDefects()).find((d: any) => d.id === id);
  }

  static async updateDefect(id: string, body: any, actorId?: string) {
    const [d] = await q("SELECT * FROM payroll_uat_defects WHERE id = ?", id);
    if (!d) fail(404, "Defect not found.");
    const v = this.validateDefect(body, true);
    if (v.caseId) { const [c] = await q("SELECT case_id FROM payroll_uat_cases WHERE case_id = ?", v.caseId); if (!c) fail(400, `UAT case ${v.caseId} does not exist.`); }
    let waiver: { reason: string | null; approver: string | null; at: Date | null } = { reason: d.waiver_reason, approver: d.waiver_approver, at: d.waived_at };
    if (v.status === "Waived") {
      const reason = String(body?.waiverReason || "").trim();
      if (!reason) fail(400, "A waiver needs a reason.");
      const approver = String(body?.waiverApprover || "").trim() || (await userName(actorId)).name;
      if (!approver) fail(400, "A waiver needs an approver.");
      waiver = { reason, approver, at: new Date() };
    } else if (v.status) {
      waiver = { reason: null, approver: null, at: null };
    }
    await x(
      "UPDATE payroll_uat_defects SET case_id = ?, severity = ?, title = ?, detail = ?, status = ?, waiver_reason = ?, waiver_approver = ?, waived_at = ? WHERE id = ?",
      v.caseId !== undefined ? v.caseId : d.case_id, v.severity || d.severity, v.title || d.title, v.detail !== undefined ? v.detail : d.detail,
      v.status || d.status, waiver.reason, waiver.approver, waiver.at, id,
    );
    return (await this.listDefects()).find((r: any) => r.id === id);
  }

  static async deleteDefect(id: string) {
    const [d] = await q("SELECT status FROM payroll_uat_defects WHERE id = ?", id);
    if (!d) fail(404, "Defect not found.");
    if (d.status !== "Open") fail(409, "Only an open defect recorded in error can be deleted; close or waive it instead.");
    await x("DELETE FROM payroll_uat_defects WHERE id = ?", id);
    return { deleted: id };
  }

  // ---------------------------------------------------------------- statutory + training
  static async statutorySummary() {
    const rows = await q(
      `SELECT v.id, v.label, v.currency_code AS currencyCode, DATE_FORMAT(v.effective_from,'%Y-%m-%d') AS effectiveFrom, v.status, v.approved_at AS approvedAt,
              TRIM(CONCAT(COALESCE(cu.firstName,''),' ',COALESCE(cu.lastName,''))) AS createdByName,
              TRIM(CONCAT(COALESCE(au.firstName,''),' ',COALESCE(au.lastName,''))) AS approvedByName
         FROM payroll_statutory_versions v LEFT JOIN users cu ON cu.id = v.created_by LEFT JOIN users au ON au.id = v.approved_by
        ORDER BY v.effective_from DESC, v.created_at DESC`,
    );
    const approved = rows.filter((r) => r.status === "APPROVED");
    const pending = rows.filter((r) => r.status === "DRAFT");
    const currencies = Array.from(new Set(rows.map((r) => r.currencyCode)));
    const latestApprovedByCurrency = currencies.map((c) => approved.find((r) => r.currencyCode === c) || { currencyCode: c, status: "NONE_APPROVED" });
    return {
      approvedCount: approved.length,
      pendingCount: pending.length,
      latestApprovedByCurrency,
      pending,
      ok: approved.length > 0 && pending.length === 0,
    };
  }

  static async trainingSummary() {
    const items = await q(
      "SELECT code, title, sort_order AS sortOrder, completed, completed_by AS completedBy, completed_at AS completedAt, note FROM payroll_uat_training_items ORDER BY sort_order, code",
    );
    const done = items.filter((i) => Number(i.completed) === 1).length;
    return { items: items.map((i) => ({ ...i, completed: Number(i.completed) === 1 })), completed: done, total: items.length, ok: items.length > 0 && done === items.length };
  }

  static async setTraining(code: string, body: any, actorId?: string) {
    const [t] = await q("SELECT code FROM payroll_uat_training_items WHERE code = ?", code);
    if (!t) fail(404, "Training item not found.");
    const completed = !!body?.completed;
    const note = String(body?.note || "").trim();
    if (completed && !note) fail(400, "Record who attended or where the attendance evidence is.");
    const by = completed ? (await userName(actorId)).name : null;
    await x("UPDATE payroll_uat_training_items SET completed = ?, completed_by = ?, completed_at = ?, note = ? WHERE code = ?", completed ? 1 : 0, by, completed ? new Date() : null, note || null, code);
    return (await this.trainingSummary()).items.find((i: any) => i.code === code);
  }

  // ---------------------------------------------------------------- readiness + sign-off
  static async readiness() {
    const p0Open = await q("SELECT case_id AS caseId, title, status FROM payroll_uat_cases WHERE priority = 'P0' AND status IN ('Fail','Blocked','Not Run') AND case_id <> ? ORDER BY case_id", ACCEPTANCE_CASE_ID);
    const [p0] = await q("SELECT COUNT(*) AS total, SUM(status='Pass') AS pass, SUM(status='N/A') AS na FROM payroll_uat_cases WHERE priority = 'P0' AND case_id <> ?", ACCEPTANCE_CASE_ID);
    const criticalOpen = await q("SELECT id, defect_ref AS defectRef, case_id AS caseId, title, status FROM payroll_uat_defects WHERE severity = 'Critical' AND status IN ('Open','Fixed') ORDER BY defect_ref");
    const openDefects = await q("SELECT severity, COUNT(*) AS n FROM payroll_uat_defects WHERE status IN ('Open','Fixed') GROUP BY severity");
    const waived = await q("SELECT defect_ref AS defectRef, severity, title, waiver_reason AS waiverReason, waiver_approver AS waiverApprover FROM payroll_uat_defects WHERE status = 'Waived'");
    const statutory = await this.statutorySummary();
    const training = await this.trainingSummary();
    const blockers: string[] = [];
    const unmet: string[] = [];
    if (!statutory.ok) unmet.push(statutory.approvedCount === 0 ? "no approved statutory rate set" : `${statutory.pendingCount} statutory rate set(s) awaiting approval`);
    if (!training.ok) unmet.push(`training completion ${training.completed}/${training.total}`);
    if (p0Open.length) blockers.push(`${p0Open.length} P0 case(s) not passed: ${p0Open.map((c) => `${c.caseId} (${c.status})`).join(", ")}`);
    if (criticalOpen.length) blockers.push(`${criticalOpen.length} critical defect(s) open without waiver: ${criticalOpen.map((d) => d.defectRef).join(", ")}`);
    return {
      p0: { total: Number(p0?.total || 0), pass: Number(p0?.pass || 0), na: Number(p0?.na || 0), open: p0Open },
      criticalOpen,
      openDefectsBySeverity: Object.fromEntries(openDefects.map((r) => [r.severity, Number(r.n)])),
      waived,
      statutory: { ok: statutory.ok, approvedCount: statutory.approvedCount, pendingCount: statutory.pendingCount },
      training: { ok: training.ok, completed: training.completed, total: training.total },
      canSign: blockers.length === 0,
      blockers,
      /** Not hard blockers, but the sign-off must list them as agreed outstanding items. */
      unmet,
    };
  }

  static async listSignoffs() {
    const rows = await q(
      `SELECT id, pay_group_id AS payGroupId, period_id AS periodId, context_label AS contextLabel, environment, build_version AS buildVersion,
              signer_name AS signerName, signer_role AS signerRole, signed_at AS signedAt, outstanding_items AS outstandingItems, p0_summary AS p0Summary
         FROM payroll_uat_signoffs ORDER BY signed_at DESC`,
    );
    return rows.map((r) => ({ ...r, p0Summary: typeof r.p0Summary === "string" ? JSON.parse(r.p0Summary) : r.p0Summary }));
  }

  static async signOff(body: any, actorId?: string) {
    if (!actorId) fail(401, "Sign in to sign client acceptance.");
    const environment = String(body?.environment || "").trim();
    const buildVersion = String(body?.buildVersion || "").trim();
    const outstanding = String(body?.outstandingItems || "").trim();
    if (!environment) fail(400, "Record the environment tested.");
    if (!buildVersion) fail(400, "Record the build or version accepted.");
    const readiness = await this.readiness();
    if (!readiness.canSign) {
      fail(409, `Client acceptance cannot be signed: ${readiness.blockers.join("; ")}.`, { code: "PAYROLL_UAT_BLOCKERS_OPEN", details: { blockers: readiness.blockers, p0Open: readiness.p0.open, criticalOpen: readiness.criticalOpen } });
    }
    if (readiness.unmet.length && !outstanding) fail(400, `List the agreed outstanding items before signing: ${readiness.unmet.join("; ")}.`);
    const payGroupId = String(body?.payGroupId || "").trim() || null;
    const periodId = String(body?.periodId || "").trim() || null;
    let contextLabel: string | null = null;
    if (payGroupId) {
      const [g] = await q("SELECT code, name FROM payroll_pay_groups WHERE id = ?", payGroupId);
      if (!g) fail(400, "Unknown company / pay group.");
      contextLabel = `${g.name} (${g.code})`;
    }
    if (periodId) {
      const [p] = await q("SELECT period_label AS label, pay_group_id AS pg FROM payroll_calendar_periods WHERE id = ?", periodId);
      if (!p) fail(400, "Unknown pay period.");
      if (payGroupId && p.pg !== payGroupId) fail(400, "The pay period belongs to a different pay group.");
      contextLabel = `${contextLabel ? contextLabel + " · " : ""}${p.label}`;
    }
    const who = await userName(actorId);
    const id = newId("pus");
    const snapshot = { ...readiness, signedAgainst: { environment, buildVersion } };
    await x(
      "INSERT INTO payroll_uat_signoffs (id, pay_group_id, period_id, context_label, environment, build_version, signer_id, signer_name, signer_role, outstanding_items, p0_summary) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      id, payGroupId, periodId, contextLabel, environment.slice(0, 64), buildVersion.slice(0, 128), actorId, who.name, who.role || null, outstanding || null, JSON.stringify(snapshot),
    );
    await x(
      "UPDATE payroll_uat_cases SET status = 'Pass', evidence = ?, tester = ?, tested_on = CURDATE(), updated_by = ? WHERE case_id = ?",
      `Client acceptance signed by ${who.name} (${environment}, build ${buildVersion}) ${contextLabel ? "for " + contextLabel + " " : ""}- sign-off ${id}.`, who.name, actorId, ACCEPTANCE_CASE_ID,
    );
    return (await this.listSignoffs()).find((s: any) => s.id === id);
  }

  static async overview() {
    return { readiness: await this.readiness(), statutory: await this.statutorySummary(), training: await this.trainingSummary(), signoffs: await this.listSignoffs(), today: day(new Date()) };
  }
}
