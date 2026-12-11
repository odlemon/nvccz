// @ts-nocheck
/** What a report run keeps beyond the run row (files, recipients, delivery, evidence), and who may read it. */
import { orgDay } from "./timesheetRules";
import crypto from "crypto";
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { emailTransport, getFromAddress } from "../config/email.config";
import { brandName } from "./p2p/BrandService";
import { dispatchProcurementNotification } from "./ProcurementNotificationService";
import { perfCan, perfScopeOf } from "./PerformanceScope";
import { REPORT_TYPES } from "./PerformanceReportGenerators";
import { MIME } from "./PerformanceReportDocument";
import { PACK_SECTIONS, packData, packSections, resolvePeriod, studioSections, tidy } from "./PerformancePackBuilder";

export const PACK = "performance_pack";
export const RETENTION_YEARS = 7;

const sql = (q: string, ...p: any[]) => prisma.$queryRawUnsafe<any[]>(q, ...p);
const exec = (q: string, ...p: any[]) => prisma.$executeRawUnsafe(q, ...p);
const json = (v) => (typeof v === "string" ? JSON.parse(v) : v);
const nameOf = (u) => (u ? [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email : null);
const lc = (s) => String(s || "").trim().toLowerCase();
const marks = (n) => Array(n).fill("?").join(",");

/** Formats a report downloads as. Reports defined before formats were chosen get the closest set. */
export const formatsOf = (d: any): string[] => (d.filters && Array.isArray(d.filters.formats) && d.filters.formats.length ? d.filters.formats : d.format === "CSV" ? ["CSV", "PDF"] : ["PDF", "XLSX"]);
/** The departments a report reads: null = the whole organisation. */
export const scopeOf = (d: any): string[] | null => { const f = d.filters || {}; return Array.isArray(f.departments) && f.departments.length ? f.departments : f.department ? [f.department] : null; };
export const classificationOf = (category: string) => (category === "Compliance" ? "Restricted" : category === "Board" || category === "Executive" ? "Confidential" : "Internal");

/** A person may receive or read a document when their analytics access and data scope cover everything in it. */
export function readerOf(user: any, scope: string[] | null): boolean {
  if (!user || !perfCan(user, "analytics")) return false;
  const s = perfScopeOf(user);
  if (s === "organization") return true;
  return s === "department" && !!scope && scope.every((d) => lc(d) === lc(user.perfDepartment || user.userDepartment));
}

/** The department a person's data scope means: their department record, as perfActor resolves it. */
export async function withDepartment<T extends any>(users: T[]): Promise<T[]> {
  const rows = await prisma.department.findMany({ select: { id: true, name: true } });
  const names = new Map(rows.map((d) => [d.id, d.name]));
  return users.map((u: any) => ({ ...u, perfDepartment: names.get(u.departmentId) || u.userDepartment || null }));
}

/** Next due time: whole intervals after the previous one, keeping its time of day. */
export function advance(frequency: string, previous: Date, now: Date): Date {
  const d = new Date(previous);
  const step = () => { if (frequency === "daily") d.setUTCDate(d.getUTCDate() + 1); else if (frequency === "weekly") d.setUTCDate(d.getUTCDate() + 7); else d.setUTCMonth(d.getUTCMonth() + (frequency === "monthly" ? 1 : 3)); };
  do step(); while (+d <= +now);
  return d;
}

export async function buildModel(def: any, o: { actor?: any; departments: string[] | null; version: string; reference?: string }) {
  const f = def.filters || {};
  const period = f.period ? resolvePeriod(f.period) : { label: f.from || f.to ? `${f.from || "start"} to ${f.to || "today"}` : "All records", from: f.from, to: f.to };
  const sponsor = f.sponsorId ? await prisma.user.findUnique({ where: { id: f.sponsorId }, select: { firstName: true, lastName: true, email: true } }) : null;
  const model: any = { title: def.name, reference: o.reference || def.reference || "", category: def.category, classification: classificationOf(def.category), version: o.version, period: period.label, audience: f.audience || null, scope: o.departments ? o.departments.join(", ") : "Organisation", preparedBy: o.actor ? nameOf(o.actor) : "Scheduled run", sponsor: nameOf(sponsor), note: f.note || null, generatedAt: new Date(), sections: [] };
  if (def.type === PACK) {
    const data = await packData(o.departments, period);
    model.sections = [...(await packSections(f.sections || (f.blocks?.length ? [] : PACK_SECTIONS), data, o.departments)), ...studioSections(f.blocks, data)];
    const rows = model.sections.reduce((n, s) => n + (s.table ? s.table.rows.length : 0), 0);
    return { model, rows, summary: model.sections[0]?.kpis || [] };
  }
  const t = REPORT_TYPES[def.type];
  if (o.departments && !t.usesDepartment) throw new Error(`"${t.label}" covers the whole organisation and cannot be limited to a department.`);
  const out = await t.run({ from: period.from, to: period.to, department: o.departments ? o.departments[0] : undefined });
  const table = tidy(out.columns, out.rows);
  const by = ["Status", "Stage", "Appetite", "Severity", "Perspective", "Data status", "Project"].find((c) => table.columns.includes(c));
  const i = table.columns.indexOf(by);
  const tally = new Map();
  if (by) table.rows.forEach((r) => { const k = String(r[i] || "Not set"); tally.set(k, (tally.get(k) || 0) + 1); });
  model.sections = [{ title: t.label, text: t.description, kpis: out.summary, chart: by ? { title: `Records by ${by.toLowerCase()}`, xLabel: by, yLabel: "Records", items: [...tally.entries()] } : null, table }];
  const csvCell = (v) => { const s = String(v ?? "").replace(/\s+/g, " ").trim(); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const legacyCsv = "﻿" + [out.columns.map(csvCell).join(","), ...out.rows.map((r) => r.map(csvCell).join(","))].join("\r\n") + "\r\n";
  return { model, rows: out.rows.length, summary: out.summary, legacyCsv };
}

export class ReportWorkspace {
  static async nextRunReference(now: Date) {
    const prefix = `RUN-${orgDay(now).slice(2).replace(/-/g, "")}-`;
    const [r] = await sql("SELECT MAX(CAST(SUBSTRING(reference, ?) AS UNSIGNED)) AS n FROM performance_report_run_meta WHERE reference LIKE ?", prefix.length + 1, `${prefix}%`);
    return prefix + String(Number(r?.n || 0) + 1).padStart(3, "0");
  }
  static async saveRun(runId: string, m: any) {
    const hashes = m.files.map((f) => ({ ...f, sha: crypto.createHash("sha256").update(f.content).digest("hex") }));
    const integrity = hashes.length ? crypto.createHash("sha256").update(hashes.map((h) => `${h.format}:${h.sha}`).sort().join("|")).digest("hex") : null;
    for (let i = 0, ref = m.reference; ; i++) {
      try {
        await exec("INSERT INTO performance_report_run_meta (run_id, reference, runtime_ms, version, classification, period_label, data_scope, recipients, approval_required, schedule_id, snapshot_at, integrity) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
          runId, ref, m.runtimeMs, m.version, m.classification, m.periodLabel, m.dataScope ? JSON.stringify(m.dataScope) : null, JSON.stringify(m.recipients), m.approvalRequired ? 1 : 0, m.scheduleId, new Date(), integrity);
        break;
      } catch (e) { if (i > 4 || !/Duplicate/i.test(String(e?.message))) throw e; ref = `${m.reference}-${i + 2}`; }
    }
    for (const h of hashes) await exec("INSERT INTO performance_report_run_files (run_id, format, content, sha256, size) VALUES (?,?,?,?,?)", runId, h.format, h.content, h.sha, h.content.length);
  }
  static async metaFor(ids: string[]) {
    const out = new Map<string, any>();
    if (!ids.length) return out;
    const rows = await sql(`SELECT * FROM performance_report_run_meta WHERE run_id IN (${marks(ids.length)})`, ...ids);
    const files = await sql(`SELECT run_id, format FROM performance_report_run_files WHERE run_id IN (${marks(ids.length)})`, ...ids);
    for (const r of rows) out.set(r.run_id, { reference: r.reference, runtimeMs: r.runtime_ms == null ? null : Number(r.runtime_ms), version: Number(r.version), classification: r.classification, periodLabel: r.period_label, dataScope: json(r.data_scope), recipients: json(r.recipients) || [], delivery: json(r.delivery) || [], approvalRequired: !!Number(r.approval_required), scheduleId: r.schedule_id, snapshotAt: r.snapshot_at, distributedAt: r.distributed_at, integrity: r.integrity, files: files.filter((f) => f.run_id === r.run_id).map((f) => f.format) });
    return out;
  }
  /** Runs made before this record existed keep their stored HTML and CSV. */
  static runSummary(run: any, m: any) {
    const legacy = `RUN-${orgDay(run.generatedAt).slice(2).replace(/-/g, "")}-${String(run.id).slice(-4).toUpperCase()}`;
    return { runReference: m?.reference || legacy, recipientCount: m ? m.recipients.length : 0, deliveredCount: m ? m.delivery.filter((d) => d.status === "sent").length : 0, files: run.status === "failed" ? [] : m ? m.files : ["HTML", "CSV"] };
  }
  static async detail(runId: string) {
    const run = await prisma.performanceReportRun.findUnique({ where: { id: runId }, select: { id: true, definitionId: true, status: true, trigger: true, rowCount: true, generatedAt: true, generatedById: true, publishedById: true, publishedAt: true, error: true, checksum: true } });
    if (!run) return null;
    const m = (await ReportWorkspace.metaFor([runId])).get(runId);
    const def = await prisma.performanceReportDefinition.findUnique({ where: { id: run.definitionId } });
    const audit = await prisma.auditLog.findMany({ where: { entityType: "PerformanceReportRun", entityId: runId }, orderBy: { createdAt: "asc" }, take: 200 });
    const ids = [...new Set([run.generatedById, run.publishedById, def?.ownerId, ...audit.map((a) => a.userId), ...(m?.recipients || [])].filter(Boolean))];
    const users = await prisma.user.findMany({ where: { id: { in: ids as string[] } }, select: { id: true, firstName: true, lastName: true, email: true } });
    const who = (id) => nameOf(users.find((u) => u.id === id)) || "System";
    let integrityState = "Not recorded";
    if (m?.integrity) {
      const files = await sql("SELECT format, content, sha256 FROM performance_report_run_files WHERE run_id = ?", runId);
      integrityState = files.every((f) => crypto.createHash("sha256").update(f.content).digest("hex") === f.sha256) ? "Verified" : "Mismatch";
    }
    const events = [];
    if (m?.snapshotAt && run.status !== "failed") events.push({ title: "Data snapshot locked", by: "System", at: m.snapshotAt });
    for (const a of audit) {
      const label = { GENERATE: run.status === "failed" ? "Generation failed" : "Report generated", PUBLISH: "Publication approved", DISTRIBUTE: "Distribution completed", DOWNLOAD: "Downloaded" }[a.action] || a.action;
      events.push({ title: label, by: a.userId ? who(a.userId) : "Reporting service", at: a.createdAt, action: a.action, detail: (a.newValues as any)?.format || (a.newValues as any)?.result || null });
    }
    return {
      ...run, ...ReportWorkspace.runSummary(run, m),
      name: def?.name || "Removed report", reference: def?.reference || null, ownerName: def?.ownerId ? who(def.ownerId) : null, generatedByName: run.generatedById ? who(run.generatedById) : "Schedule", publishedByName: run.publishedById ? who(run.publishedById) : null,
      runtimeMs: m?.runtimeMs ?? null, version: m ? `v${m.version}` : null, classification: m?.classification || classificationOf(def?.category), periodLabel: m?.periodLabel || null, dataScope: m?.dataScope || null,
      approvalRequired: m?.approvalRequired || run.status === "pending_publication", integrity: m?.integrity || run.checksum, integrityState, retentionYears: RETENTION_YEARS,
      retainUntil: new Date(new Date(run.generatedAt).setUTCFullYear(new Date(run.generatedAt).getUTCFullYear() + RETENTION_YEARS)),
      distributedAt: m?.distributedAt || null,
      recipients: (m?.recipients || []).map((id) => { const d = (m.delivery || []).find((x) => x.userId === id); return { userId: id, name: who(id), status: d?.status || "waiting", error: d?.error || null }; }),
      events,
    };
  }
  static async file(runId: string, format: string, actor: any) {
    const run = await prisma.performanceReportRun.findUnique({ where: { id: runId } });
    if (!run || run.status === "failed") return null;
    const def = await prisma.performanceReportDefinition.findUnique({ where: { id: run.definitionId }, select: { name: true } });
    const [row] = await sql("SELECT content FROM performance_report_run_files WHERE run_id = ? AND format = ?", runId, format);
    const legacy = format === "HTML" ? run.contentHtml : format === "CSV" ? run.contentCsv : null;
    const content = row ? Buffer.from(row.content) : legacy != null ? Buffer.from(legacy, "utf8") : null;
    if (!content) return null;
    const m = (await ReportWorkspace.metaFor([runId])).get(runId);
    await AuditService.log({ userId: actor.id, action: "DOWNLOAD", entityType: "PerformanceReportRun", entityId: runId, newValues: { format } });
    return { filename: `${String(def?.name || "report").replace(/[^\w.-]+/g, "_")}_${m?.reference || runId.slice(-6)}.${format.toLowerCase()}`, mime: MIME[format], base64: content.toString("base64"), size: content.length };
  }
  /** Emails the stored files to the recipients still allowed to see them; each person is sent a run once. */
  static async distribute(runId: string, actor: any | null) {
    const run = await prisma.performanceReportRun.findUnique({ where: { id: runId }, select: { id: true, definitionId: true, status: true } });
    const m = (await ReportWorkspace.metaFor([runId])).get(runId);
    if (!run || !m || !m.recipients.length || !["generated", "published"].includes(run.status)) return;
    const def = await prisma.performanceReportDefinition.findUnique({ where: { id: run.definitionId }, select: { name: true } });
    const people = await withDepartment(await prisma.user.findMany({ where: { id: { in: m.recipients } }, include: { role: true } }));
    const files = await sql("SELECT format, content FROM performance_report_run_files WHERE run_id = ?", runId);
    const from = getFromAddress("platform");
    const base = String(process.env.FRONTEND_URL || "").replace(/\/+$/, "");
    const delivery = [...m.delivery.filter((d) => d.status === "sent")];
    const sentTo = new Set(delivery.map((d) => d.userId));
    const title = def?.name || "Performance report";
    const newly: string[] = [];
    for (const u of people) {
      if (sentTo.has(u.id)) continue;
      if (!readerOf(u, m.dataScope) || u.status !== "ACTIVE") { delivery.push({ userId: u.id, status: "failed", error: "Not allowed to see this report's data", at: new Date() }); continue; }
      try {
        await emailTransport.sendMail({
          from: `"${from.name}" <${from.address}>`, to: u.email,
          subject: `${title} (${m.reference}) — ${brandName()}`,
          text: `Hello ${nameOf(u)},\n\n${title} for ${m.periodLabel || "the current period"} is attached. Classification: ${m.classification}.\n${base ? `\n${base}/performance/performance-reports\n` : ""}`,
          attachments: files.map((f) => ({ filename: `${title.replace(/[^\w.-]+/g, "_")}.${f.format.toLowerCase()}`, content: Buffer.from(f.content), contentType: MIME[f.format] })),
        });
        delivery.push({ userId: u.id, status: "sent", at: new Date() });
        newly.push(u.id);
      } catch (e) { delivery.push({ userId: u.id, status: "failed", error: String(e?.message || e).slice(0, 200), at: new Date() }); }
    }
    const sent = delivery.filter((d) => d.status === "sent");
    await exec("UPDATE performance_report_run_meta SET delivery = ?, distributed_at = ? WHERE run_id = ?", JSON.stringify(delivery), sent.length ? new Date() : null, runId);
    await AuditService.log({ userId: actor?.id || null, action: "DISTRIBUTE", entityType: "PerformanceReportRun", entityId: runId, newValues: { result: `${sent.length} of ${m.recipients.length} delivered` } });
    if (newly.length) await dispatchProcurementNotification({ userIds: newly, title: `Report ready: ${title}`, message: "The report was emailed to you. Open Reports to read it.", type: "PERFORMANCE_REPORT", relatedEntity: "PerformanceReportRun", relatedEntityId: runId, data: { path: "/performance/performance-reports" } }).catch(() => undefined);
  }
  static async claim(scheduleId: string, periodKey: string) {
    return Number(await exec("INSERT IGNORE INTO performance_report_schedule_claims (schedule_id, period_key) VALUES (?,?)", scheduleId, periodKey)) === 1;
  }
  static async scheduleMeta(ids: string[]) {
    const rows = ids.length ? await sql(`SELECT * FROM performance_report_schedule_meta WHERE schedule_id IN (${marks(ids.length)})`, ...ids) : [];
    return new Map<string, any>(rows.map((r) => [r.schedule_id, { publicationControl: r.publication_control, paused: !!Number(r.paused) }]));
  }
  static async setScheduleMeta(id: string, m: { publicationControl?: string; paused?: boolean }) {
    const cur = (await ReportWorkspace.scheduleMeta([id])).get(id) || { publicationControl: "auto", paused: false };
    const next = { publicationControl: m.publicationControl ?? cur.publicationControl, paused: m.paused ?? cur.paused };
    await exec("INSERT INTO performance_report_schedule_meta (schedule_id, publication_control, paused) VALUES (?,?,?) ON DUPLICATE KEY UPDATE publication_control = VALUES(publication_control), paused = VALUES(paused)", id, next.publicationControl, next.paused ? 1 : 0);
  }
  static async pausedSchedule(definitionId: string): Promise<string | null> {
    const rows = await prisma.performanceReportSchedule.findMany({ where: { definitionId, isActive: false }, select: { id: true } });
    const meta = await ReportWorkspace.scheduleMeta(rows.map((r) => r.id));
    return rows.find((r) => meta.get(r.id)?.paused)?.id || null;
  }
  static async draft(ownerId: string) {
    const [r] = await sql("SELECT title, description, blocks, updated_at FROM performance_report_drafts WHERE owner_id = ?", ownerId);
    return r ? { title: r.title, description: r.description, blocks: json(r.blocks), updatedAt: r.updated_at } : null;
  }
  static async saveDraft(ownerId: string, d: any) {
    await exec("INSERT INTO performance_report_drafts (owner_id, title, description, blocks, updated_at) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE title = VALUES(title), description = VALUES(description), blocks = VALUES(blocks), updated_at = VALUES(updated_at)", ownerId, d.title, d.description, JSON.stringify(d.blocks), new Date());
  }
}
