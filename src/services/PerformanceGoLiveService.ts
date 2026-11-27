// @ts-nocheck
/**
 * Performance go-live decision register (UAT PM-14-007). Decisions with a stable code (e.g. DEC-RATING-VARIANCE),
 * HR/Executive approval with versioned signed-policy evidence, approved exceptions, audited history, and a
 * go-live sign-off that is blocked while any P0 decision is OPEN.
 * Tables: performance_golive_decisions / _evidence / _audit / _signoffs.
 */
import { randomUUID, createHash } from "crypto";
import { prisma } from "../utils/database";

export class GoLiveError extends Error {
  statusCode: number;
  data: any;
  constructor(message: string, statusCode = 400, data?: any) {
    super(message);
    this.statusCode = statusCode;
    this.data = data;
  }
}

export const STATUSES = ["OPEN", "APPROVED", "EXCEPTION"];
export const PRIORITIES = ["P0", "P1"];
export const CATEGORIES = ["RATING_VARIANCE", "PERIOD_POLICY", "WEIGHTED_GRADING", "HR_APPROVALS", "OTHER"];

const q = (sql: string, ...p: any[]) => prisma.$queryRawUnsafe<any[]>(sql, ...p);
const x = (sql: string, ...p: any[]) => prisma.$executeRawUnsafe(sql, ...p);
const uid = (u: any) => String(u?.id || u?.userId || "unknown");
const ymd = (d: any) => (d ? new Date(d).toISOString().slice(0, 10) : null);

async function audit(decisionId: string | null, action: string, user: any, detail: any) {
  await x(
    "INSERT INTO performance_golive_audit (id, decision_id, action, actor_id, detail_json, created_at) VALUES (?,?,?,?,?,UTC_TIMESTAMP(3))",
    randomUUID(), decisionId, action, uid(user), JSON.stringify(detail ?? {}),
  );
}

async function userNames(ids: string[]) {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return {};
  const rows = await q(`SELECT id, firstName, lastName, email FROM users WHERE id IN (${list.map(() => "?").join(",")})`, ...list).catch(() => []);
  return Object.fromEntries(rows.map((r) => [r.id, `${r.firstName || ""} ${r.lastName || ""}`.trim() || r.email]));
}

function shape(r: any, names: any = {}) {
  return {
    id: r.id, code: r.code, title: r.title, category: r.category, priority: r.priority, status: r.status,
    owner: r.owner, targetDate: ymd(r.target_date), version: Number(r.version || 0),
    approvedById: r.approved_by_id, approvedBy: names[r.approved_by_id] || r.approved_by_id || null, approvedAt: r.approved_at,
    evidenceId: r.evidence_id, evidenceFileName: r.evidence_file_name || null,
    exceptionReason: r.exception_reason, exceptionById: r.exception_by_id, exceptionBy: names[r.exception_by_id] || r.exception_by_id || null,
    exceptionAt: r.exception_at, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

const SELECT = `SELECT d.*, e.file_name AS evidence_file_name FROM performance_golive_decisions d
  LEFT JOIN performance_golive_evidence e ON e.id = d.evidence_id`;

async function rowById(id: string) {
  const [r] = await q(`${SELECT} WHERE d.id = ? OR d.code = ?`, id, id);
  if (!r) throw new GoLiveError("Decision not found", 404);
  return r;
}

export async function list() {
  const rows = await q(`${SELECT} ORDER BY FIELD(d.priority,'P0','P1'), d.code`);
  const names = await userNames(rows.flatMap((r) => [r.approved_by_id, r.exception_by_id]));
  const decisions = rows.map((r) => shape(r, names));
  const [last] = await q("SELECT * FROM performance_golive_signoffs ORDER BY signed_at DESC LIMIT 1");
  return { decisions, blockers: blockersOf(decisions), lastSignOff: last ? await shapeSignOff(last) : null };
}

export async function get(id: string) {
  const r = await rowById(id);
  const names = await userNames([r.approved_by_id, r.exception_by_id]);
  return { ...shape(r, names), history: await history(r.id) };
}

export async function history(id: string) {
  const rows = await q("SELECT * FROM performance_golive_audit WHERE decision_id = ? ORDER BY created_at, id", id);
  const names = await userNames(rows.map((r) => r.actor_id));
  return rows.map((r) => ({ id: r.id, action: r.action, actorId: r.actor_id, actor: names[r.actor_id] || r.actor_id, at: r.created_at, detail: JSON.parse(r.detail_json || "{}") }));
}

function validate(d: any) {
  const errors: string[] = [];
  if (!String(d.title || "").trim()) errors.push("Title is required");
  if (!CATEGORIES.includes(d.category)) errors.push(`Category must be one of ${CATEGORIES.join(", ")}`);
  if (!PRIORITIES.includes(d.priority)) errors.push("Priority must be P0 or P1");
  if (d.status !== "APPROVED") {
    if (!String(d.owner || "").trim()) errors.push("An unapproved decision needs an owner");
    if (!d.targetDate || isNaN(Date.parse(d.targetDate))) errors.push("An unapproved decision needs a valid target date");
  }
  if (errors.length) throw new GoLiveError(errors.join("; "), 400, { errors });
}

export async function create(body: any, user: any) {
  const d = {
    title: body.title, category: String(body.category || "").toUpperCase(), priority: String(body.priority || "P1").toUpperCase(),
    status: "OPEN", owner: body.owner, targetDate: body.targetDate,
  };
  validate(d);
  const code = String(body.code || `DEC-${d.category.replace(/_/g, "-")}`).toUpperCase().replace(/[^A-Z0-9-]/g, "-");
  const [dup] = await q("SELECT id FROM performance_golive_decisions WHERE code = ?", code);
  if (dup) throw new GoLiveError(`Decision code ${code} already exists`, 409);
  const id = randomUUID();
  await x(
    `INSERT INTO performance_golive_decisions (id, code, title, category, priority, status, owner, target_date, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
    id, code, String(d.title).trim(), d.category, d.priority, "OPEN", String(d.owner).trim(), ymd(d.targetDate),
  );
  await audit(id, "CREATED", user, { code, ...d });
  return get(id);
}

export async function update(id: string, body: any, user: any) {
  const r = await rowById(id);
  const cur = shape(r);
  const next = {
    ...cur,
    ...(body.title !== undefined && { title: body.title }),
    ...(body.category !== undefined && { category: String(body.category).toUpperCase() }),
    ...(body.priority !== undefined && { priority: String(body.priority).toUpperCase() }),
    ...(body.owner !== undefined && { owner: body.owner }),
    ...(body.targetDate !== undefined && { targetDate: body.targetDate }),
  };
  validate(next);
  const changes: any = {};
  for (const k of ["title", "category", "priority", "owner", "targetDate"]) {
    if (String(next[k] ?? "") !== String(cur[k] ?? "")) changes[k] = { from: cur[k], to: next[k] };
  }
  if (!Object.keys(changes).length) return get(r.id);
  await x(
    "UPDATE performance_golive_decisions SET title=?, category=?, priority=?, owner=?, target_date=?, updated_at=UTC_TIMESTAMP(3) WHERE id=?",
    String(next.title).trim(), next.category, next.priority, next.owner || null, ymd(next.targetDate), r.id,
  );
  await audit(r.id, "UPDATED", user, { changes });
  return get(r.id);
}

export async function approve(id: string, file: any, body: any, user: any) {
  const r = await rowById(id);
  if (!file || !file.buffer || !file.size) throw new GoLiveError("Upload the signed policy file as evidence (field 'evidence')", 400);
  const version = Number(r.version || 0) + 1;
  const evidenceId = randomUUID();
  const sha256 = createHash("sha256").update(file.buffer).digest("hex");
  await x(
    `INSERT INTO performance_golive_evidence (id, decision_id, version, file_name, mime_type, size_bytes, sha256, content_base64, uploaded_by_id, uploaded_at)
     VALUES (?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3))`,
    evidenceId, r.id, version, file.originalname || "signed-policy", file.mimetype || null, file.size, sha256, file.buffer.toString("base64"), uid(user),
  );
  await x(
    `UPDATE performance_golive_decisions SET status='APPROVED', version=?, approved_by_id=?, approved_at=UTC_TIMESTAMP(3), evidence_id=?,
     updated_at=UTC_TIMESTAMP(3) WHERE id=?`,
    version, uid(user), evidenceId, r.id,
  );
  await audit(r.id, "APPROVED", user, { fromStatus: r.status, version, evidenceId, fileName: file.originalname, sha256, note: body?.note || null });
  return get(r.id);
}

export async function recordException(id: string, body: any, user: any) {
  const r = await rowById(id);
  const reason = String(body?.reason || "").trim();
  if (reason.length < 20) throw new GoLiveError("An exception needs a reason of at least 20 characters", 400);
  if (r.status === "APPROVED") throw new GoLiveError("Decision is already approved", 409);
  await x(
    "UPDATE performance_golive_decisions SET status='EXCEPTION', exception_reason=?, exception_by_id=?, exception_at=UTC_TIMESTAMP(3), updated_at=UTC_TIMESTAMP(3) WHERE id=?",
    reason, uid(user), r.id,
  );
  await audit(r.id, "EXCEPTION", user, { fromStatus: r.status, reason });
  return get(r.id);
}

export async function evidence(evidenceId: string) {
  const [e] = await q("SELECT * FROM performance_golive_evidence WHERE id = ?", evidenceId);
  if (!e) throw new GoLiveError("Evidence not found", 404);
  return { fileName: e.file_name, mimeType: e.mime_type || "application/octet-stream", buffer: Buffer.from(e.content_base64, "base64") };
}

function blockersOf(decisions: any[]) {
  return decisions
    .filter((d) => d.priority === "P0" && d.status === "OPEN")
    .map((d) => ({ id: d.id, code: d.code, title: d.title, owner: d.owner, targetDate: d.targetDate, reason: "P0 decision is OPEN" }));
}

async function shapeSignOff(s: any) {
  const names = await userNames([s.signed_by_id]);
  return { id: s.id, signedById: s.signed_by_id, signedBy: names[s.signed_by_id] || s.signed_by_id, signedAt: s.signed_at, note: s.note, snapshot: JSON.parse(s.snapshot_json || "[]") };
}

export async function signOffs() {
  const rows = await q("SELECT * FROM performance_golive_signoffs ORDER BY signed_at DESC");
  return Promise.all(rows.map(shapeSignOff));
}

export async function signOff(body: any, user: any) {
  const { decisions, blockers } = await list();
  if (blockers.length) {
    await audit(null, "SIGNOFF_BLOCKED", user, { blockers: blockers.map((b) => b.code) });
    throw new GoLiveError(`Go-live sign-off is blocked by ${blockers.length} open P0 decision(s)`, 409, { blockers });
  }
  const snapshot = decisions.map((d) => ({
    code: d.code, title: d.title, priority: d.priority, status: d.status, version: d.version, evidenceId: d.evidenceId, exceptionReason: d.exceptionReason,
  }));
  const id = randomUUID();
  await x(
    "INSERT INTO performance_golive_signoffs (id, signed_by_id, signed_at, note, snapshot_json) VALUES (?,?,UTC_TIMESTAMP(3),?,?)",
    id, uid(user), body?.note || null, JSON.stringify(snapshot),
  );
  for (const d of decisions) await audit(d.id, "SIGNED_OFF", user, { signOffId: id, status: d.status, version: d.version, evidenceId: d.evidenceId });
  const [s] = await q("SELECT * FROM performance_golive_signoffs WHERE id = ?", id);
  return shapeSignOff(s);
}
