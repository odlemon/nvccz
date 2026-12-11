// @ts-nocheck
/**
 * The Document Vault's library: documents kept in the vault plus the controlled records that belong in its folders
 * (performance contracts, reviews, KPI evidence, corrective actions, generated reports). Linked records are read live
 * from their own module — nothing is copied — and each is shown only to someone who could open it there.
 * A linked key is "<source>~<id>"; a vault document's key is its id.
 */
import { orgDay } from "./timesheetRules";
import { prisma } from "../utils/database";
import { perfActor, perfCan, documentWhere, documentVisible, documentWritable, registerWhere, goalVisible, personInScope, sameDepartment, GOAL_SCOPE_SELECT } from "./PerformanceScope";
import { PerformanceVaultService, VaultError, RETENTION_CLASSES } from "./PerformanceVaultService";
import { PerformanceContractWorkspaceService } from "./PerformanceContractWorkspaceService";
import { PerformanceReviewWorkspaceService } from "./PerformanceReviewWorkspaceService";
import { PerformanceReviewDocumentService } from "./PerformanceReviewDocumentService";
import { PerformanceReviewEvidenceService } from "./PerformanceReviewEvidenceService";
import { isReviewHr } from "./PerformanceReviewControlService";
import { PerformanceKpiIntelligenceService } from "./PerformanceKpiIntelligenceService";
import { ReportWorkspace, scopeOf } from "./PerformanceReportWorkspace";
import { sanitizeHtml, documentPdf, esc } from "./PerformanceVaultContent";

const q = (sql: string, ...p: any[]) => prisma.$queryRawUnsafe<any[]>(sql, ...p);
const marks = (a: any[]) => a.map(() => "?").join(",");
const name = (u: any) => (u ? [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email : null);
const day = (v: any) => (v ? orgDay(v) : "—");
const human = (v: any) => { const s = String(v || "").replace(/_/g, " ").toLowerCase().trim(); return s ? s[0].toUpperCase() + s.slice(1) : "—"; };
const STATUS_LABEL = { draft: "Draft", in_review: "In Review", approved: "Approved", archived: "Archived" };
const short = (id: string) => String(id).slice(-6).toUpperCase();
const table = (head: string[], rows: any[][], empty: string) => (rows.length ? `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c ?? "—")}</td>`).join("")}</tr>`).join("")}</tbody></table>` : `<p>${esc(empty)}</p>`);
const para = (v: any, empty = "Not written yet.") => `<p>${esc(v || empty).replace(/\n/g, "<br>")}</p>`;

const row = (o: any) => ({
  source: "vault", type: "Controlled Document", badge: "DOC", version: "v1", ownerName: null, status: "draft", retentionClass: "7_years", retentionUntil: null, audience: "Restricted by source record", canEdit: false, link: null,
  ...o, statusLabel: STATUS_LABEL[o.status || "draft"], retentionLabel: RETENTION_CLASSES[o.retentionClass || "7_years"]?.label || o.retentionClass || "Not set"
});

// ------------------------------------------------------------------------------------------------------------- sources
const typeOfStored = (d: any) => {
  const m = String(d.mimeType || "");
  const badge = m === "application/pdf" || /Report/.test(d.folder) ? "PDF" : /sheet|excel|csv/.test(m) ? "XLS" : "DOC";
  const type = d.category || (!String(d.fileUrl).startsWith("inline:") ? "Uploaded file" : "Controlled Document");
  return { badge, type };
};

/** Edit: documents.manage, the row rule, and a draft; an approved document is reopened only by an administrator (as a new draft version). */
const mayEdit = (a: any, d: any) => perfCan(a.user, "documents", "manage") && documentWritable(a, d) && (d.status === "draft" || (d.status === "approved" && a.isAdmin));

async function stored(a: any) {
  const rows = await PerformanceVaultService.list(documentWhere(a));
  return rows.map((d) => row({ id: d.id, code: `DOC-${new Date(d.createdAt).getUTCFullYear()}-${short(d.id)}`, name: d.name, folder: d.folder, version: d.version, ownerName: d.ownerName, status: d.status, updatedAt: d.updatedAt, retentionClass: d.retentionClass, retentionUntil: d.retentionUntil, audience: d.audience || "All staff", canEdit: mayEdit(a, d), ...typeOfStored(d) }));
}

async function contracts(a: any) {
  if (!perfCan(a.user, "contracts")) return [];
  const first = await PerformanceContractWorkspaceService.registryAll(a, {});
  const all = [...first.rows];
  for (const fy of first.availableFiscalYears || []) if (fy !== first.fy) all.push(...(await PerformanceContractWorkspaceService.registryAll(a, { fy })).rows);
  const updated = new Map((await prisma.performanceContract.findMany({ where: { id: { in: all.map((r) => r.id) } }, select: { id: true, updatedAt: true } })).map((c) => [c.id, c.updatedAt]));
  const map = { DRAFT: "draft", IN_REVIEW: "in_review", APPROVED: "approved", CLOSED: "archived" };
  return all.map((r) => row({ id: `contract~${r.id}`, source: "contract", code: r.code || `CTR-${short(r.id)}`, name: r.title, type: "Performance Contract", folder: "Performance Contracts", version: r.version || "v1", ownerName: r.employee?.name || r.department || null, status: map[r.status] || "draft", updatedAt: updated.get(r.id), retentionClass: "employment_7", link: { page: "contracts", query: `/${r.id}` } }));
}

async function visibleReviews(a: any) {
  if (!perfCan(a.user, "reviews")) return [];
  const all: any[] = [];
  for (let page = 1; page <= 25; page++) {
    const r = await PerformanceReviewWorkspaceService.queue(a.user, { page, limit: 200 });
    all.push(...r.rows);
    if (all.length >= r.total || !r.rows.length) break;
  }
  return all;
}

async function reviews(a: any, list: any[]) {
  if (!list.length) return [];
  const hr = await isReviewHr(a.user);
  const extra = new Map((await q(`SELECT id, doc_code, signoff_requested_at, updatedAt, isLocked FROM performance_reviews WHERE id IN (${marks(list)})`, ...list.map((r) => r.id))).map((x) => [x.id, x]));
  const map = { PENDING: "draft", IN_PROGRESS: "draft", SUBMITTED: "in_review", CALIBRATED: "in_review", COMPLETED: "approved" };
  return list
    // the reviewed person sees the document once sign-off is requested or it is locked (same rule as the review itself)
    .filter((r) => hr || r.reviewee.id !== a.id || r.isLocked || extra.get(r.id)?.signoff_requested_at)
    .map((r) => row({ id: `review~${r.id}`, source: "review", code: extra.get(r.id)?.doc_code || `REV-${short(r.id)}`, name: `${r.reviewee.name} · ${r.period} Performance Review`, type: "Review", folder: "Reviews", version: r.isLocked ? "Final" : "Draft", ownerName: r.reviewer.name, status: map[r.phase] || "draft", updatedAt: extra.get(r.id)?.updatedAt, retentionClass: "employment_7", link: { page: "reviews", query: `?review=${r.id}` } }));
}

async function evidence(a: any, reviewList: any[]) {
  const out: any[] = [];
  if (reviewList.length) {
    const hr = await isReviewHr(a.user);
    const files = await q(`SELECT e.id, e.review_id, e.file_name, e.mime, e.created_at, e.uploaded_by_id, u.firstName, u.lastName, r.revieweeId, r.isLocked, r.signoff_requested_at FROM perf_review_evidence e JOIN performance_reviews r ON r.id = e.review_id LEFT JOIN users u ON u.id = e.uploaded_by_id WHERE e.deleted_at IS NULL AND e.review_id IN (${marks(reviewList)})`, ...reviewList.map((r) => r.id));
    for (const f of files) {
      if (!hr && f.revieweeId === a.id && f.uploaded_by_id !== a.id && !Number(f.isLocked) && !f.signoff_requested_at) continue;
      out.push(row({ id: `reviewfile~${f.id}`, source: "reviewfile", code: `EVD-${short(f.id)}`, name: f.file_name, type: "Review evidence", badge: f.mime === "application/pdf" ? "PDF" : "DOC", folder: "KPI Evidence", ownerName: name(f), status: Number(f.isLocked) ? "approved" : "draft", updatedAt: f.created_at, link: { page: "reviews", query: `?review=${f.review_id}` } }));
    }
  }
  if (perfCan(a.user, "goals")) {
    const notes = await q("SELECT v.id, v.goal_id, v.status, v.effective_date, v.created_at, v.validated_at, u.firstName, u.lastName FROM performance_goal_evidence v LEFT JOIN users u ON u.id = v.created_by_id ORDER BY v.created_at DESC LIMIT 2000");
    const goals = new Map((await prisma.performanceGoal.findMany({ where: { id: { in: notes.map((n) => n.goal_id) } }, select: { ...GOAL_SCOPE_SELECT, title: true } })).map((g) => [g.id, g]));
    for (const n of notes) {
      const g = goals.get(n.goal_id);
      if (!g || !(await goalVisible(a, g))) continue;
      out.push(row({ id: `goalevidence~${n.id}`, source: "goalevidence", code: `EVD-${short(n.id)}`, name: `Evidence · ${g.title}`, type: "KPI evidence", folder: "KPI Evidence", ownerName: name(n), status: ["validated", "manager_confirmed"].includes(n.status) ? "approved" : n.status === "rejected" ? "draft" : "in_review", updatedAt: n.validated_at || n.created_at, link: { page: "objectives", query: "" } }));
    }
  }
  if (perfCan(a.user, "scorecards")) {
    const files = await q("SELECT e.id, e.goal_id, e.title, e.mime, e.status, e.uploaded_at, u.firstName, u.lastName FROM perf_scorecard_evidence e LEFT JOIN users u ON u.id = e.uploaded_by ORDER BY e.uploaded_at DESC LIMIT 2000");
    const goalsOf = new Map((await prisma.performanceGoal.findMany({ where: { id: { in: files.map((f) => f.goal_id) } }, select: GOAL_SCOPE_SELECT })).map((g) => [g.id, g]));
    for (const f of files) {
      const g = goalsOf.get(f.goal_id);
      if (!g || !(await goalVisible(a, g))) continue;
      out.push(row({ id: `kpifile~${f.id}`, source: "kpifile", code: `EVD-${short(f.id)}`, name: f.title, type: "KPI evidence", badge: f.mime === "application/pdf" ? "PDF" : "DOC", folder: "KPI Evidence", ownerName: name(f), status: f.status === "VERIFIED" ? "approved" : f.status === "REJECTED" ? "draft" : "in_review", updatedAt: f.uploaded_at, link: { page: "scorecards", query: "" } }));
    }
    const entries = await prisma.performanceScorecardEntry.findMany({ where: { kind: "evidence" }, orderBy: { createdAt: "desc" }, take: 2000, include: { actor: { select: { firstName: true, lastName: true, email: true } } } });
    for (const e of entries) {
      if (!(await personInScope(a, e.employeeId))) continue;
      out.push(row({ id: `scorecardfile~${e.id}`, source: "scorecardfile", code: `EVD-${short(e.id)}`, name: e.text || "Scorecard evidence", type: "Scorecard evidence", badge: e.mimeType === "application/pdf" ? "PDF" : "DOC", folder: "KPI Evidence", ownerName: name(e.actor), status: "approved", updatedAt: e.createdAt, link: { page: "scorecards", query: "" } }));
    }
  }
  return out;
}

async function corrective(a: any) {
  if (!perfCan(a.user, "corrective")) return [];
  const rows = await prisma.performanceCorrectiveAction.findMany({ where: registerWhere(a, ["ownerId", "createdById"]), include: { owner: { select: { firstName: true, lastName: true, email: true } } } });
  return rows.map((c) => row({ id: `corrective~${c.id}`, source: "corrective", code: c.reference, name: c.title, type: "Corrective Action", folder: "Corrective Actions", ownerName: name(c.owner), status: c.status === "closed" ? "approved" : "draft", updatedAt: c.updatedAt, link: { page: "corrective", query: "" } }));
}

/** Same rule as the Reports routes: an organisation role reads every run; a department role only runs wholly about its department. */
async function reports(a: any) {
  if (!perfCan(a.user, "analytics")) return [];
  let runs = await prisma.performanceReportRun.findMany({ where: { status: { not: "failed" } }, orderBy: { generatedAt: "desc" }, take: 500, select: { id: true, definitionId: true, status: true, generatedAt: true, generatedById: true, publishedAt: true, format: true } });
  const defs = new Map((await prisma.performanceReportDefinition.findMany({ where: { id: { in: [...new Set(runs.map((r) => r.definitionId))] } } })).map((d) => [d.id, d]));
  const meta = await ReportWorkspace.metaFor(runs.map((r) => r.id));
  if (!a.org) {
    runs = runs.filter((r) => {
      const scope: any = meta.has(r.id) ? meta.get(r.id).dataScope : defs.has(r.definitionId) ? scopeOf(defs.get(r.definitionId)) : null;
      return Array.isArray(scope) && scope.length > 0 && scope.every((d: any) => sameDepartment(a, d));
    });
  }
  const users = new Map((await prisma.user.findMany({ where: { id: { in: [...new Set([...defs.values()].map((d: any) => d.ownerId).filter(Boolean))] } }, select: { id: true, firstName: true, lastName: true, email: true } })).map((u) => [u.id, name(u)]));
  return runs.map((r) => {
    const d: any = defs.get(r.definitionId);
    const m: any = meta.get(r.id);
    const compliance = d?.category === "Compliance";
    return row({ id: `report~${r.id}`, source: "report", code: m?.reference || `RUN-${short(r.id)}`, name: d?.name || "Removed report", type: compliance ? "Compliance Report" : "Performance Report", badge: "PDF", folder: compliance ? "Compliance Reports" : "Performance Reports", version: `v${m?.version || 1}`, ownerName: d?.ownerId ? users.get(d.ownerId) || null : null, status: r.status === "pending_publication" ? "in_review" : "approved", updatedAt: r.publishedAt || r.generatedAt, link: { page: "performanceReports", query: "?tab=history" } });
  });
}

export class PerformanceVaultLibrary {
  static async list(user: any) {
    const a = await perfActor(user);
    const reviewList = await visibleReviews(a);
    const unavailable: string[] = [];
    const safe = async (label: string, p: Promise<any[]>) => { try { return await p; } catch (e: any) { console.error("[vault-library]", label, e?.message); unavailable.push(label); return []; } };
    const groups = await Promise.all([
      stored(a), safe("Performance Contracts", contracts(a)), safe("Reviews", reviews(a, reviewList)), safe("KPI Evidence", evidence(a, reviewList)), safe("Corrective Actions", corrective(a)), safe("Reports", reports(a))
    ]);
    const rows = groups.flat().sort((x, y) => +new Date(y.updatedAt || 0) - +new Date(x.updatedAt || 0));
    return { rows, unavailable, can: { create: perfCan(user, "documents", "manage") } };
  }

  private static async find(key: string, user: any) {
    const a = await perfActor(user);
    const [source, id] = key.includes("~") ? key.split("~") : ["vault", key];
    if (source === "vault") {
      const d = await prisma.performanceDocument.findUnique({ where: { id } });
      if (!d) throw new VaultError("Document not found.", 404);
      if (!documentVisible(a, d)) throw new VaultError("This document is outside what your role can see.", 403);
      return { a, source, id, doc: d, row: null };
    }
    const loaders = {
      contract: () => contracts(a), review: async () => reviews(a, await visibleReviews(a)), reviewfile: async () => evidence(a, await visibleReviews(a)),
      goalevidence: () => evidence(a, []), kpifile: () => evidence(a, []), scorecardfile: () => evidence(a, []), corrective: () => corrective(a), report: () => reports(a)
    };
    if (!loaders[source]) throw new VaultError("Document not found.", 404);
    const found = (await loaders[source]()).find((r) => r.id === key);
    if (!found) throw new VaultError("This document does not exist or is outside what your role can see.", 403);
    return { a, source, id, doc: null, row: found };
  }

  /** Everything the preview needs: the row, the content, the versions, the history and what this reader may do. */
  static async view(key: string, user: any, versionNo?: number) {
    const f = await PerformanceVaultLibrary.find(key, user);
    const none = { edit: false, submit: false, approve: false, reject: false, archive: false, remove: false, details: false, download: false };
    if (f.source === "vault") {
      const d: any = await PerformanceVaultService.get(f.id);
      const [meta] = (await stored(f.a)).filter((r) => r.id === f.id);
      const no = versionNo || d.currentVersionNo || 1;
      const v = await prisma.performanceDocumentVersion.findFirst({ where: { documentId: f.id, versionNo: no } });
      if (!v) throw new VaultError("Version not found.", 404);
      const authored = String(v.fileUrl).startsWith("inline:");
      const manage = perfCan(user, "documents", "manage") && documentWritable(f.a, d);
      const current = no === (d.currentVersionNo || 1);
      const submitter = await PerformanceVaultService.lastSubmitter(f.id);
      const own = [d.ownerId, d.uploadedById, submitter].includes(f.a.id);
      const everApproved = d.events.some((e) => e.event === "approved");
      return {
        ...meta, version: `v${no}`, historic: !current, authored,
        content: authored ? sanitizeHtml(v.content) : null,
        file: authored ? null : { mime: v.mimeType, size: v.fileSizeBytes, stored: String(v.fileUrl).startsWith("db:") },
        approvedByName: d.approvedByName, approvedAt: d.approvedAt, folderName: d.folder, ownerId: d.ownerId, departmentId: d.departmentId, category: d.category,
        versions: d.versions.map((x) => ({ no: x.versionNo, label: `v${x.versionNo}`, at: x.createdAt, by: x.uploadedByName, note: x.changeNote, current: x.versionNo === d.currentVersionNo })),
        events: d.events.map((e) => ({ title: human(e.event), at: e.createdAt, by: e.actorName, note: e.note })),
        actions: {
          ...none, download: true,
          edit: current && authored && mayEdit(f.a, d), newFile: current && !authored && mayEdit(f.a, d),
          details: current && manage && d.status === "draft",
          submit: current && manage && d.status === "draft",
          approve: current && manage && d.status === "in_review" && !own,
          reject: current && manage && d.status === "in_review",
          archive: current && manage && d.status === "approved",
          remove: current && manage && d.status === "draft" && !everApproved
        },
        approvalNote: d.status === "in_review" && own ? "You own, uploaded or submitted this document, so another person has to approve it." : null
      };
    }
    const base = { ...f.row, historic: false, authored: false, content: null, file: null, versions: [{ no: 1, label: f.row.version, at: f.row.updatedAt, by: f.row.ownerName, note: `Current record in ${f.row.folder}`, current: true }], events: [], actions: { ...none, download: true } };
    if (f.source === "contract") {
      const d = await PerformanceContractWorkspaceService.document(f.id, f.a);
      const h = d.header;
      const html = `<h1>${esc(d.title)}</h1>`
        + `<h2>Parties</h2>${table(["Contract ID", "Period", "Employee", "Role", "Department", "Manager", "Review cadence"], [[h.contractId, h.period, h.employee, h.role, h.department, h.manager, h.cadence]], "")}`
        + `<h2>Contract narrative</h2>${para(d.narrative)}`
        + `<h2>Performance objectives and KPI alignment</h2>${table(["Objective / KPI", "Linked company goal", "Perspective", "Weight", "Measure", "Target", "Evidence"], d.objectives.map((o) => [o.title, o.linkedGoal, o.perspective, o.weight != null ? `${o.weight}%` : "—", o.measure, o.target, o.evidenceSource]), "No objectives are recorded on this contract.")}`
        + `<h2>Governance</h2>${para(d.governanceText)}`
        + `<h2>Sign-off</h2>${table(["Role", "Name", "State", "Date"], Object.values(d.signoff).map((s: any) => [s.label, s.name, human(s.state), day(s.signedAt)]), "")}`;
      return { ...base, content: html, versions: d.versions.map((v, i) => ({ no: i + 1, label: v.label, at: v.at, by: v.by, note: v.note, current: i === 0, readOnlyList: true })) };
    }
    if (f.source === "review") {
      const p: any = await PerformanceReviewDocumentService.preview(f.id, user);
      const s = p.summary || {};
      const html = `<h1>${esc(p.title)}</h1>`
        + table(["Employee", "Review", "Manager", "Overall rating", "KPI score", "Goal completion"], [[[s.reviewee, s.jobTitle, s.department].filter(Boolean).join(" · "), `${s.reviewType || ""} · ${s.period || ""}`, s.manager, s.rating != null ? `${s.rating}${s.ratingLabel ? ` (${s.ratingLabel})` : ""}` : "Not rated yet", s.kpiScore != null ? `${s.kpiScore}%` : "No KPI data", s.goalCompletion != null ? `${s.goalCompletion}%` : "No goals"]], "")
        + `<h2>Strengths</h2>${para(p.sections?.strengths)}<h2>Development priorities</h2>${para(p.sections?.developmentPriorities)}<h2>Manager assessment</h2>${para(p.sections?.managerAssessment)}`
        + `<h2>Competency ratings</h2>${table(["Competency", "Rating"], (p.competencies || []).map((c) => [c.name, `${c.rating} / ${c.scaleMax}`]), "No competency ratings recorded.")}`
        + `<h2>Performance measures</h2>${table(["Measure", "Actual", "Target", "Progress", "Evidence"], (p.measures || []).map((m) => [m.name, m.current, [m.target, m.unit].filter((x) => x != null && x !== "").join(" "), m.progressPct != null ? `${m.progressPct}%` : "—", human(m.evidenceStatus)]), "No measures in scope for this review.")}`;
      const versions = await PerformanceReviewDocumentService.versions(f.id, user);
      return { ...base, code: p.docId, version: p.versionLabel, content: html, versions: versions.map((v: any, i) => ({ no: v.versionNo, label: v.versionLabel, at: v.createdAt, by: v.createdBy?.name, note: v.reason, current: i === 0, readOnlyList: true })) };
    }
    if (f.source === "corrective") {
      const c: any = await prisma.performanceCorrectiveAction.findUnique({ where: { id: f.id }, include: { owner: true, department: true, createdBy: true } });
      const events = await prisma.performanceCorrectiveActionEvent.findMany({ where: { actionId: f.id }, orderBy: { createdAt: "desc" }, take: 100 });
      const users = new Map((await prisma.user.findMany({ where: { id: { in: events.map((e) => e.actorId).filter(Boolean) } }, select: { id: true, firstName: true, lastName: true, email: true } })).map((u) => [u.id, name(u)]));
      const html = `<h1>${esc(c.title)}</h1>`
        + table(["Reference", "Owner", "Department", "Severity", "Status", "Progress", "Target date"], [[c.reference, name(c.owner), c.department?.name, human(c.severity), human(c.status), c.progress != null ? `${c.progress}%` : "—", day(c.targetDate)]], "")
        + `<h2>Problem statement</h2>${para(c.description, "Not recorded.")}<h2>Trigger</h2>${para(c.trigger, "Not recorded.")}<h2>Root cause</h2>${para(c.rootCause, "Not recorded.")}<h2>Resolution</h2>${para(c.resolutionNotes, "Not resolved yet.")}`
        + `<h2>Progress history</h2>${table(["Date", "Event", "Who", "Note"], events.map((e) => [day(e.createdAt), human(e.eventType), users.get(e.actorId), e.note]), "No progress has been recorded.")}`;
      return { ...base, content: html, events: events.map((e) => ({ title: human(e.eventType), at: e.createdAt, by: users.get(e.actorId), note: e.note })) };
    }
    if (f.source === "report") {
      const r = await prisma.performanceReportRun.findUnique({ where: { id: f.id }, select: { contentHtml: true } });
      return { ...base, reportHtml: r?.contentHtml || null };
    }
    if (f.source === "goalevidence") {
      const [n] = await q("SELECT v.note, v.status, v.effective_date, v.validated_at, u.firstName, u.lastName FROM performance_goal_evidence v LEFT JOIN users u ON u.id = v.validated_by_id WHERE v.id = ?", f.id);
      return { ...base, content: `<h1>${esc(f.row.name)}</h1>${table(["Effective date", "Status", "Validated by", "Validated on"], [[day(n.effective_date), human(n.status), name(n), day(n.validated_at)]], "")}<h2>Evidence note</h2>${para(n.note)}` };
    }
    const bytes = await PerformanceVaultLibrary.file(key, user);
    return { ...base, file: { mime: bytes.mime, size: bytes.base64 ? Math.round((bytes.base64.length * 3) / 4) : null, stored: !!bytes.base64 } };
  }

  /** The stored file behind a document (uploads, evidence attachments, report packs). Every hand-out is recorded. */
  static async file(key: string, user: any, versionNo?: number, record = false) {
    const f = await PerformanceVaultLibrary.find(key, user);
    if (f.source === "vault") {
      const no = versionNo || f.doc.currentVersionNo || 1;
      const v = await prisma.performanceDocumentVersion.findFirst({ where: { documentId: f.id, versionNo: no } });
      if (!v) throw new VaultError("Version not found.", 404);
      if (String(v.fileUrl).startsWith("inline:")) throw new VaultError("This document is authored in the vault; use Print / PDF.");
      if (record) await prisma.performanceDocumentEvent.create({ data: { documentId: f.id, event: "downloaded", note: `Version ${no}`, actorId: user.id } });
      if (!String(v.fileUrl).startsWith("db:")) return { url: v.fileUrl, mime: v.mimeType, filename: f.doc.name };
      const [x] = await q("SELECT file_name, mime, content, sha256 FROM performance_document_files WHERE document_id = ? AND version_no = ?", f.id, no);
      if (!x) throw new VaultError("The stored file is missing.", 404);
      return { filename: x.file_name, mime: x.mime, base64: Buffer.from(x.content).toString("base64"), sha256: x.sha256 };
    }
    if (f.source === "reviewfile") {
      const [e] = await q("SELECT review_id FROM perf_review_evidence WHERE id = ?", f.id);
      const x = await PerformanceReviewEvidenceService.file(e.review_id, f.id, user);
      return { filename: x.name, mime: x.mime, base64: x.body.toString("base64") };
    }
    if (f.source === "kpifile") {
      const [e] = await q("SELECT goal_id FROM perf_scorecard_evidence WHERE id = ?", f.id);
      const x: any = await PerformanceKpiIntelligenceService.evidenceFile(user, e.goal_id, f.id);
      return { filename: x.name, mime: x.mime, base64: Buffer.from(x.data).toString("base64") };
    }
    if (f.source === "scorecardfile") {
      const e = await prisma.performanceScorecardEntry.findUnique({ where: { id: f.id } });
      if (!e?.fileUrl) throw new VaultError("This entry has no file.", 404);
      return { url: e.fileUrl, mime: e.mimeType, filename: e.text || "evidence" };
    }
    if (f.source === "report") {
      const x = await ReportWorkspace.file(f.id, "PDF", user);
      if (!x) throw new VaultError("This run has no PDF.", 404);
      return x;
    }
    throw new VaultError("This record has no attached file; use Print / PDF.");
  }

  /** Print / PDF: the full document on the letterhead; a stored PDF (report pack, upload) is handed over as it is. */
  static async pdf(key: string, user: any, versionNo?: number) {
    const v: any = await PerformanceVaultLibrary.view(key, user, versionNo);
    if (key.startsWith("review~")) {
      const x = await PerformanceReviewDocumentService.pdf(key.split("~")[1], user);
      return { filename: x.fileName, mime: "application/pdf", base64: x.buffer.toString("base64") };
    }
    // runs generated before report files were stored have only their HTML: print that on the letterhead
    if (v.source === "report") {
      const x = await ReportWorkspace.file(key.split("~")[1], "PDF", user);
      if (x) return x;
      if (!v.reportHtml) throw new VaultError("This run has no stored document.", 404);
      v.content = v.reportHtml.replace(/^[\s\S]*<body[^>]*>/i, "").replace(/<\/body>[\s\S]*$/i, "");
    }
    if (v.content == null) {
      const x: any = await PerformanceVaultLibrary.file(key, user, versionNo, true);
      if (x.mime !== "application/pdf") throw new VaultError("This file type cannot be turned into a PDF; download it instead.");
      return x;
    }
    const buffer = await documentPdf({
      title: v.name, html: v.content, footer: "CONTROLLED COPY",
      meta: [["Document ID", v.code], ["Version", v.version], ["Status", v.statusLabel], ["Owner", v.ownerName || "—"], ["Audience", v.audience], ["Retention", v.retentionUntil ? `${v.retentionLabel} (until ${day(v.retentionUntil)})` : v.retentionLabel], ["Updated", day(v.updatedAt)]]
    });
    if (!key.includes("~")) await prisma.performanceDocumentEvent.create({ data: { documentId: key, event: "downloaded", note: `PDF ${v.version}`, actorId: user.id } });
    return { filename: `${v.code}-${String(v.name).replace(/[^\w.-]+/g, "_").slice(0, 80)}.pdf`, mime: "application/pdf", base64: buffer.toString("base64") };
  }
}
