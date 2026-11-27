// @ts-nocheck
/**
 * Performance data import (UAT workstream 14). Preview -> (revalidate)* -> commit, all-or-nothing.
 * Kinds: GOALS, SCORECARDS (employee KPI weights), LEGACY_GRADES (5-point, kept separate from the 1-6 scale),
 * KPI_ACTUALS (monthly goal progress events). Tables: performance_import_batches / _records, performance_legacy_grades.
 */
import { randomUUID } from "crypto";
import { prisma } from "../utils/database";

export class ImportError extends Error {
  statusCode: number;
  data: any;
  constructor(message: string, statusCode = 400, data?: any) {
    super(message);
    this.statusCode = statusCode;
    this.data = data;
  }
}

export const KINDS = ["GOALS", "SCORECARDS", "LEGACY_GRADES", "KPI_ACTUALS"] as const;

const TEMPLATES: Record<string, { header: string[]; sample: string[][] }> = {
  GOALS: {
    header: ["externalId", "title", "parentExternalId", "parentId", "ownerId", "ownerEmail", "periodStart", "periodEnd", "perspective", "weight"],
    sample: [
      ["GOAL-01", "Grow revenue", "", "", "", "owner@example.com", "2026-01-01", "2026-12-31", "Financial", "40"],
      ["GOAL-02", "Win new clients", "GOAL-01", "", "", "owner@example.com", "2026-01-01", "2026-12-31", "Customer", "30"],
    ],
  },
  SCORECARDS: {
    header: ["employee", "period", "kpiCode", "title", "weight"],
    sample: [
      ["employee@example.com", "Q1 2026", "REV", "Revenue", "60"],
      ["employee@example.com", "Q1 2026", "NPS", "Client satisfaction", "40"],
    ],
  },
  LEGACY_GRADES: {
    header: ["employee", "period", "legacyScore"],
    sample: [["employee@example.com", "2025", "4"]],
  },
  KPI_ACTUALS: {
    header: ["employee", "kpiCode", "month", "actual"],
    sample: [["employee@example.com", "REV", "2026-01-01", "90"]],
  },
};

export function template(kind: string): string {
  const k = String(kind || "").toUpperCase();
  const t = TEMPLATES[k];
  if (!t) throw new ImportError(`Unknown import kind ${kind}`, 404);
  return [t.header, ...t.sample].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

const csvCell = (v: any) => {
  const s = String(v ?? "");
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** RFC4180-ish parser; returns array of string arrays. */
export function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  const s = String(text || "").replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; } else q = false;
      } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); out.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); out.push(row); }
  return out;
}

const norm = (h: string) => String(h || "").toLowerCase().replace(/[\s_\-]/g, "");
const ALIASES: Record<string, string> = {
  externalid: "externalId", title: "title", parentexternalid: "parentExternalId", parentid: "parentId",
  ownerid: "ownerId", owneremail: "ownerEmail", owner: "owner", periodstart: "periodStart", periodend: "periodEnd",
  perspective: "perspective", weight: "weight", employee: "employee", employeeid: "employee", employeeemail: "employee",
  period: "period", kpicode: "kpiCode", kpi: "kpiCode", legacyscore: "legacyScore", score: "legacyScore",
  month: "month", actual: "actual",
};

const REQUIRED: Record<string, string[]> = {
  GOALS: ["externalId", "title", "periodStart", "periodEnd"],
  SCORECARDS: ["employee", "period", "weight"],
  LEGACY_GRADES: ["employee", "period", "legacyScore"],
  KPI_ACTUALS: ["employee", "kpiCode", "month", "actual"],
};

/** Strict YYYY-MM-DD; rejects 2026-02-31. */
export function strictDate(v: any): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || "").trim());
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  return d;
}

function periodRange(label: string): { start: Date; end: Date } | null {
  const s = String(label || "").trim();
  let m = /^(?:FY\s*)?(\d{4})$/i.exec(s);
  if (m) return { start: new Date(Date.UTC(+m[1], 0, 1)), end: new Date(Date.UTC(+m[1], 11, 31)) };
  m = /^Q([1-4])\s*(?:FY\s*)?(\d{4})$/i.exec(s) || /^(?:FY\s*)?(\d{4})\s*-?\s*Q([1-4])$/i.exec(s);
  if (m) {
    const [q, y] = /^Q/i.test(s) ? [+m[1], +m[2]] : [+m[2], +m[1]];
    return { start: new Date(Date.UTC(y, (q - 1) * 3, 1)), end: new Date(Date.UTC(y, q * 3, 0)) };
  }
  m = /^(\d{4})-(\d{2})$/.exec(s);
  if (m && +m[2] >= 1 && +m[2] <= 12) return { start: new Date(Date.UTC(+m[1], +m[2] - 1, 1)), end: new Date(Date.UTC(+m[1], +m[2], 0)) };
  return null;
}

const num = (v: any) => {
  const s = String(v ?? "").trim().replace(/%$/, "");
  if (s === "" || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
};

async function userIndex(values: string[]) {
  const keys = Array.from(new Set(values.map((v) => String(v || "").trim()).filter(Boolean)));
  if (!keys.length) return new Map();
  const users = await prisma.user.findMany({
    where: { OR: [{ id: { in: keys } }, { email: { in: keys } }] },
    select: { id: true, email: true, firstName: true, lastName: true},
  }).catch(() => prisma.user.findMany({ where: { OR: [{ id: { in: keys } }, { email: { in: keys } }] }, select: { id: true, email: true, firstName: true, lastName: true } }));
  const map = new Map();
  for (const u of users) { map.set(u.id, u); map.set(String(u.email).toLowerCase(), u); }
  return map;
}
const findUser = (idx: Map<string, any>, v: any) => {
  const s = String(v || "").trim();
  return s ? idx.get(s) || idx.get(s.toLowerCase()) || null : null;
};

/** Validates the CSV. Pure read: writes nothing. */
export async function validate(kindIn: string, csv: string, batchId: string | null) {
  const kind = String(kindIn || "").toUpperCase();
  if (!KINDS.includes(kind as any)) throw new ImportError(`Unknown import kind ${kindIn}`);
  const grid = parseCsv(csv).filter((r) => r.some((c) => String(c).trim() !== ""));
  if (grid.length < 2) throw new ImportError("The file has no data rows.");
  const header = grid[0].map((h) => ALIASES[norm(h)] || h.trim());
  const batchErrors: string[] = [];
  const missing = REQUIRED[kind].filter((c) => !header.includes(c));
  if (kind === "GOALS" && !header.some((h) => ["ownerId", "ownerEmail", "owner"].includes(h))) missing.push("ownerId/ownerEmail");
  if (kind === "SCORECARDS" && !header.some((h) => ["kpiCode", "title"].includes(h))) missing.push("kpiCode/title");
  if (missing.length) throw new ImportError(`Missing required column(s): ${missing.join(", ")}`);

  const rows = grid.slice(1).map((r, i) => {
    const data: any = {};
    header.forEach((h, j) => { data[h] = String(r[j] ?? "").trim(); });
    return { row: i + 2, data, errors: [] as string[], status: "VALID", resolved: {} as any };
  });
  const err = (r, m) => r.errors.push(m);

  if (kind === "GOALS") {
    const idx = await userIndex(rows.flatMap((r) => [r.data.ownerId, r.data.ownerEmail, r.data.owner]));
    const ext = rows.map((r) => r.data.externalId).filter(Boolean);
    const prior: any[] = ext.length
      ? await prisma.$queryRawUnsafe(
          `SELECT r.external_id, r.entity_id, r.batch_id FROM performance_import_records r JOIN performance_goals g ON g.id = r.entity_id
           WHERE r.kind = 'GOALS' AND r.external_id IN (${ext.map(() => "?").join(",")})`, ...ext)
      : [];
    const priorMap = new Map(prior.filter((p) => p.batch_id !== batchId).map((p) => [p.external_id, p.entity_id]));
    const parentIds = rows.map((r) => r.data.parentId).filter(Boolean);
    const existingParents = new Set(
      parentIds.length ? (await prisma.performanceGoal.findMany({ where: { id: { in: parentIds } }, select: { id: true } })).map((g) => g.id) : [],
    );
    const count = new Map();
    for (const r of rows) if (r.data.externalId) count.set(r.data.externalId, (count.get(r.data.externalId) || 0) + 1);
    const seen = new Set();
    for (const r of rows) {
      const d = r.data;
      if (!d.externalId) err(r, "externalId is required");
      else if (count.get(d.externalId) > 1) err(r, `Duplicate externalId ${d.externalId} (appears ${count.get(d.externalId)} times in file)`);
      else if (priorMap.has(d.externalId)) err(r, `externalId ${d.externalId} was already imported by another batch`);
      if (!d.title) err(r, "title is required");
      const ownerKey = d.ownerId || d.ownerEmail || d.owner;
      const owner = findUser(idx, d.ownerId) || findUser(idx, d.ownerEmail) || findUser(idx, d.owner);
      if (!ownerKey) err(r, "Owner is missing (ownerId or ownerEmail)");
      else if (!owner) err(r, `Unknown owner ${ownerKey}`);
      else r.resolved.ownerId = owner.id;
      const s = strictDate(d.periodStart), e = strictDate(d.periodEnd);
      if (!s) err(r, `Invalid periodStart "${d.periodStart}" on row ${r.row} (use a real date, YYYY-MM-DD)`);
      if (!e) err(r, `Invalid periodEnd "${d.periodEnd}" on row ${r.row} (use a real date, YYYY-MM-DD)`);
      if (s && e && e < s) err(r, "periodEnd is before periodStart");
      if (d.weight) {
        const w = num(d.weight);
        if (w === null || w < 0 || w > 100) err(r, `Invalid weight "${d.weight}" (0-100)`);
      }
      if (d.parentId && !existingParents.has(d.parentId)) err(r, `parentId ${d.parentId} does not match an existing goal`);
      if (d.parentExternalId) {
        if (d.parentExternalId === d.externalId) err(r, "A goal cannot be its own parent");
        else if (!seen.has(d.parentExternalId) && !priorMap.has(d.parentExternalId)) err(r, `parentExternalId ${d.parentExternalId} does not match an existing goal or an earlier row`);
        else if (priorMap.has(d.parentExternalId) && !seen.has(d.parentExternalId)) r.resolved.parentGoalId = priorMap.get(d.parentExternalId);
      }
      if (d.externalId) seen.add(d.externalId);
    }
  }

  if (kind === "SCORECARDS") {
    const idx = await userIndex(rows.map((r) => r.data.employee));
    const keyCount = new Map();
    for (const r of rows) {
      const d = r.data;
      const u = findUser(idx, d.employee);
      if (!d.employee) err(r, "employee is missing");
      else if (!u) err(r, `Unknown employee/owner ${d.employee}`);
      else r.resolved.employeeId = u.id;
      if (!d.period) err(r, "period is required");
      else if (!periodRange(d.period)) err(r, `Unrecognised period "${d.period}" (use YYYY, Qn YYYY or YYYY-MM)`);
      if (!d.kpiCode && !d.title) err(r, "kpiCode or title is required");
      const w = num(d.weight);
      if (w === null || w < 0 || w > 100) err(r, `Invalid weight "${d.weight}" (0-100)`);
      const k = `${(u?.id || d.employee).toLowerCase()}|${d.period.toLowerCase()}|${(d.kpiCode || d.title).toLowerCase()}`;
      r.resolved.key = k;
      keyCount.set(k, (keyCount.get(k) || 0) + 1);
    }
    for (const r of rows) if (keyCount.get(r.resolved.key) > 1) err(r, `Duplicate KPI ${r.data.kpiCode || r.data.title} for ${r.data.employee} in ${r.data.period}`);
    const groups = new Map();
    for (const r of rows) {
      const g = `${r.resolved.employeeId || r.data.employee}|${r.data.period}`;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(r);
    }
    for (const [, list] of groups) {
      const total = list.reduce((a, r) => a + (num(r.data.weight) || 0), 0);
      if (Math.abs(total - 100) > 0.0001) {
        const msg = `Weight total for ${list[0].data.employee} / ${list[0].data.period} is ${+total.toFixed(4)}% (must equal 100%)`;
        batchErrors.push(msg);
        list.forEach((r) => err(r, msg));
      }
    }
  }

  if (kind === "LEGACY_GRADES") {
    const idx = await userIndex(rows.map((r) => r.data.employee));
    const cnt = new Map();
    for (const r of rows) {
      const d = r.data;
      const u = findUser(idx, d.employee);
      if (!d.employee) err(r, "employee is missing");
      else if (!u) err(r, `Unknown employee ${d.employee}`);
      else r.resolved.employeeId = u.id;
      if (!d.period) err(r, "period is required");
      const v = num(d.legacyScore);
      if (v === null || v < 1 || v > 5) err(r, `legacyScore "${d.legacyScore}" must be on the legacy 1-5 scale`);
      const k = `${(u?.id || d.employee).toLowerCase()}|${d.period.toLowerCase()}`;
      r.resolved.key = k;
      cnt.set(k, (cnt.get(k) || 0) + 1);
    }
    for (const r of rows) if (cnt.get(r.resolved.key) > 1) err(r, `Duplicate legacy grade for ${r.data.employee} in ${r.data.period}`);
  }

  if (kind === "KPI_ACTUALS") {
    const idx = await userIndex(rows.map((r) => r.data.employee));
    const cnt = new Map();
    for (const r of rows) {
      const d = r.data;
      const u = findUser(idx, d.employee);
      if (!d.employee) err(r, "employee is missing");
      else if (!u) err(r, `Unknown employee ${d.employee}`);
      else r.resolved.employeeId = u.id;
      const m = strictDate(d.month);
      if (!m) err(r, `Invalid month "${d.month}" on row ${r.row} (use a real date, YYYY-MM-DD)`);
      else r.resolved.month = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth(), 1)).toISOString();
      if (num(d.actual) === null) err(r, `actual "${d.actual}" is not a number`);
      if (u && d.kpiCode) {
        const goals: any[] = await prisma.$queryRawUnsafe(
          `SELECT g.id, g.title FROM performance_goals g LEFT JOIN kpis k ON k.id = g.kpiId
           WHERE g.assignedToId = ? AND (k.kpi_code = ? OR g.measureName = ? OR g.title = ?) ORDER BY g.createdAt LIMIT 1`,
          u.id, d.kpiCode, d.kpiCode, d.kpiCode);
        if (!goals.length) err(r, `No goal/KPI ${d.kpiCode} assigned to ${d.employee}`);
        else r.resolved.goalId = goals[0].id;
      }
      const k = `${r.resolved.goalId || d.employee + d.kpiCode}|${(d.month || "").slice(0, 7)}`;
      r.resolved.key = k;
      cnt.set(k, (cnt.get(k) || 0) + 1);
    }
    for (const r of rows) if (cnt.get(r.resolved.key) > 1) err(r, `Duplicate actual for ${r.data.kpiCode} in ${(r.data.month || "").slice(0, 7)}`);
    for (const r of rows) {
      if (!r.resolved.goalId || !r.resolved.month) continue;
      const ex: any[] = await prisma.$queryRawUnsafe(
        `SELECT source_ref FROM performance_goal_progress_events WHERE goal_id = ? AND source = 'import'
         AND recorded_at >= ? AND recorded_at < DATE_ADD(?, INTERVAL 1 MONTH)`, r.resolved.goalId, new Date(r.resolved.month), new Date(r.resolved.month));
      if (ex.some((e) => !String(e.source_ref || "").startsWith(`import:${batchId}:`))) err(r, `An actual for ${r.data.kpiCode} in ${r.resolved.month.slice(0, 7)} was already imported`);
    }
  }

  for (const r of rows) r.status = r.errors.length ? "ERROR" : "VALID";
  const errorRows = rows.filter((r) => r.errors.length).length;
  return { kind, rows, batchErrors, total: rows.length, errorRows, validRows: rows.length - errorRows };
}

const J = (v: any) => JSON.stringify(v ?? null);
const P = (v: any, d: any) => { try { return v == null ? d : JSON.parse(v); } catch { return d; } };

async function userName(id: string | null) {
  if (!id) return null;
  const u = await prisma.user.findUnique({ where: { id }, select: { firstName: true, lastName: true, email: true } });
  return u ? `${u.firstName || ""} ${u.lastName || ""}`.trim() || u.email : id;
}

export async function getBatch(id: string) {
  const rs: any[] = await prisma.$queryRawUnsafe(`SELECT * FROM performance_import_batches WHERE id = ?`, id);
  if (!rs.length) throw new ImportError("Import batch not found", 404);
  const b = rs[0];
  const records: any[] = await prisma.$queryRawUnsafe(
    `SELECT row_no, entity_type, entity_id, external_id, created_at FROM performance_import_records WHERE batch_id = ? ORDER BY row_no`, id);
  const options = P(b.options_json, {});
  return {
    batchId: b.id, kind: b.kind, status: b.status, fileName: b.file_name,
    totalRows: b.total_rows, validRows: b.valid_rows, errorRows: b.error_rows, createdCount: b.created_count,
    rows: P(b.rows_json, []), batchErrors: P(b.batch_errors_json, []), retryHistory: P(b.retry_history_json, []),
    options, mappingApprovedBy: await userName(b.mapping_approved_by_id), mappingApprovedAt: b.mapping_approved_at,
    createdBy: await userName(b.created_by_id), createdAt: b.created_at,
    committedBy: await userName(b.committed_by_id), committedAt: b.committed_at, updatedAt: b.updated_at,
    createdRecords: records.map((r) => ({ row: r.row_no, entityType: r.entity_type, entityId: r.entity_id, externalId: r.external_id, createdAt: r.created_at })),
    canCommit: b.status !== "COMMITTED" && b.error_rows === 0 && (b.kind !== "LEGACY_GRADES" || !!options.mode),
  };
}

export async function listBatches(kind?: string) {
  const k = kind ? String(kind).toUpperCase() : null;
  const rs: any[] = await prisma.$queryRawUnsafe(
    `SELECT b.id, b.kind, b.status, b.file_name, b.total_rows, b.valid_rows, b.error_rows, b.created_count, b.retry_history_json,
            b.created_at, b.committed_at, CONCAT(COALESCE(u.firstName,''),' ',COALESCE(u.lastName,'')) AS created_by
     FROM performance_import_batches b LEFT JOIN users u ON u.id = b.created_by_id
     ${k ? "WHERE b.kind = ?" : ""} ORDER BY b.created_at DESC LIMIT 200`, ...(k ? [k] : []));
  return rs.map((b) => ({
    batchId: b.id, kind: b.kind, status: b.status, fileName: b.file_name, totalRows: b.total_rows, validRows: b.valid_rows,
    errorRows: b.error_rows, createdCount: b.created_count, retries: P(b.retry_history_json, []).filter((h) => h.event === "REVALIDATED").length,
    createdBy: String(b.created_by || "").trim(), createdAt: b.created_at, committedAt: b.committed_at,
  }));
}

const storeRows = (rows) => rows.map((r) => ({ row: r.row, status: r.status, errors: r.errors, data: r.data, resolved: r.resolved }));

export async function preview(body: any, actor: any) {
  const csv = String(body?.csv ?? "");
  const v = await validate(body?.kind, csv, null);
  const id = `IMP-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 8).toUpperCase()}`;
  const history = [{ event: "PREVIEWED", at: new Date().toISOString(), by: actor.id, totalRows: v.total, errorRows: v.errorRows }];
  await prisma.$executeRawUnsafe(
    `INSERT INTO performance_import_batches (id, kind, status, file_name, csv_text, total_rows, valid_rows, error_rows, rows_json, batch_errors_json, retry_history_json, options_json, created_by_id, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
    id, v.kind, v.errorRows ? "INVALID" : "VALIDATED", body?.fileName || null, csv, v.total, v.validRows, v.errorRows,
    J(storeRows(v.rows)), J(v.batchErrors), J(history), J({}), actor.id);
  return getBatch(id);
}

export async function revalidate(id: string, body: any, actor: any) {
  const b = await getBatch(id);
  if (b.status === "COMMITTED") throw new ImportError("This batch is already committed; start a new import.", 409, b);
  const csv = String(body?.csv ?? "");
  const v = await validate(b.kind, csv, id);
  const history = [...b.retryHistory, {
    event: "REVALIDATED", at: new Date().toISOString(), by: actor.id, previousErrorRows: b.errorRows, previousTotalRows: b.totalRows,
    totalRows: v.total, errorRows: v.errorRows, fileName: body?.fileName || b.fileName,
  }];
  await prisma.$executeRawUnsafe(
    `UPDATE performance_import_batches SET status = ?, csv_text = ?, file_name = ?, total_rows = ?, valid_rows = ?, error_rows = ?, rows_json = ?, batch_errors_json = ?, retry_history_json = ?, updated_at = UTC_TIMESTAMP(3) WHERE id = ?`,
    v.errorRows ? "INVALID" : "VALIDATED", csv, body?.fileName || b.fileName, v.total, v.validRows, v.errorRows, J(storeRows(v.rows)), J(v.batchErrors), J(history), id);
  return getBatch(id);
}

/** LEGACY_GRADES only: choose PRESERVE (tag as Legacy 5-point) or MAP with an HR-approved 1-5 -> 1-6 map. */
export async function setLegacyMode(id: string, body: any, actor: any) {
  const b = await getBatch(id);
  if (b.kind !== "LEGACY_GRADES") throw new ImportError("Only legacy grade batches take a mapping.");
  if (b.status === "COMMITTED") throw new ImportError("This batch is already committed.", 409);
  const mode = String(body?.mode || "").toUpperCase();
  let options: any;
  if (mode === "PRESERVE") options = { mode: "PRESERVE" };
  else if (mode === "MAP") {
    const map = body?.mapping || {};
    const clean: any = {};
    for (const k of ["1", "2", "3", "4", "5"]) {
      const v = num(map[k]);
      if (v === null || v < 1 || v > 6) throw new ImportError(`Mapping for legacy ${k} must be a 1-6 rating`);
      clean[k] = v;
    }
    options = { mode: "MAP", mapping: clean };
  } else throw new ImportError("mode must be MAP or PRESERVE");
  const history = [...b.retryHistory, { event: mode === "MAP" ? "MAPPING_APPROVED" : "PRESERVE_SELECTED", at: new Date().toISOString(), by: actor.id, mapping: options.mapping || null }];
  await prisma.$executeRawUnsafe(
    `UPDATE performance_import_batches SET options_json = ?, mapping_approved_by_id = ?, mapping_approved_at = ${mode === "MAP" ? "UTC_TIMESTAMP(3)" : "NULL"}, retry_history_json = ?, updated_at = UTC_TIMESTAMP(3) WHERE id = ?`,
    J(options), mode === "MAP" ? actor.id : null, J(history), id);
  return getBatch(id);
}

export async function commit(id: string, actor: any) {
  const b = await getBatch(id);
  if (b.status === "COMMITTED") return { ...b, alreadyCommitted: true };
  const blocked = async (msg: string) => {
    const history = [...b.retryHistory, { event: "COMMIT_BLOCKED", at: new Date().toISOString(), by: actor.id, reason: msg, errorRows: b.errorRows }];
    await prisma.$executeRawUnsafe(`UPDATE performance_import_batches SET retry_history_json = ?, updated_at = UTC_TIMESTAMP(3) WHERE id = ?`, J(history), id);
    throw new ImportError(msg, 422, await getBatch(id));
  };
  // Re-validate against current data so nothing stale is published.
  const v = await validate(b.kind, (await prisma.$queryRawUnsafe(`SELECT csv_text FROM performance_import_batches WHERE id = ?`, id))[0].csv_text, id);
  if (v.errorRows) {
    await prisma.$executeRawUnsafe(`UPDATE performance_import_batches SET status='INVALID', valid_rows=?, error_rows=?, rows_json=?, batch_errors_json=? WHERE id=?`,
      v.validRows, v.errorRows, J(storeRows(v.rows)), J(v.batchErrors), id);
    b.errorRows = v.errorRows;
    return blocked(`Commit blocked: ${v.errorRows} row(s) have errors. Nothing was imported.`);
  }
  if (b.kind === "LEGACY_GRADES" && !b.options?.mode) return blocked("Commit blocked: approve a 1-5 to 1-6 mapping or choose to preserve grades as Legacy 5-point.");
  const opts = b.options || {};
  let created = 0;
  const approval: any = (await prisma.$queryRawUnsafe(`SELECT mapping_approved_by_id, mapping_approved_at FROM performance_import_batches WHERE id = ?`, id))[0];
  await prisma.$transaction(async (tx) => {
    const lock = await tx.$executeRawUnsafe(`UPDATE performance_import_batches SET status = 'COMMITTING' WHERE id = ? AND status <> 'COMMITTED'`, id);
    if (!lock) return;
    const rec = (row, type, entityId, ext = null) => tx.$executeRawUnsafe(
      `INSERT INTO performance_import_records (id, batch_id, row_no, kind, entity_type, entity_id, external_id, created_at) VALUES (?,?,?,?,?,?,?,UTC_TIMESTAMP(3))`,
      randomUUID(), id, row, b.kind, type, entityId, ext);
    if (b.kind === "GOALS") {
      const byExt = new Map();
      for (const r of v.rows) {
        const d = r.data;
        const parentGoalId = d.parentId || (d.parentExternalId ? byExt.get(d.parentExternalId) || r.resolved.parentGoalId : null) || null;
        const g = await tx.performanceGoal.create({
          data: {
            title: d.title, type: "individual", parentGoalId, startDate: strictDate(d.periodStart), endDate: strictDate(d.periodEnd),
            assignedToId: r.resolved.ownerId, createdById: actor.id, scorecardPillar: d.perspective || null,
            scorecardWeight: d.weight ? num(d.weight) : null, description: `Imported (batch ${id}, externalId ${d.externalId})`,
          },
        });
        byExt.set(d.externalId, g.id);
        await rec(r.row, "PerformanceGoal", g.id, d.externalId);
        created++;
      }
    } else if (b.kind === "SCORECARDS") {
      const groups = new Map();
      for (const r of v.rows) {
        const k = `${r.resolved.employeeId}|${r.data.period}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(r);
      }
      for (const [, list] of groups) {
        const p = periodRange(list[0].data.period);
        const sc = await tx.performanceScorecard.create({
          data: {
            scorecardType: "EMPLOYEE", status: "DRAFT", subjectUserId: list[0].resolved.employeeId, generatedById: actor.id,
            periodLabel: list[0].data.period, periodStart: p.start, periodEnd: p.end,
            matrixRows: list.map((r) => ({ kpiCode: r.data.kpiCode || null, title: r.data.title || r.data.kpiCode, weight: num(r.data.weight) })),
            documentPayload: { importBatchId: id, imported: true, activated: false },
          },
        });
        for (const r of list) await rec(r.row, "PerformanceScorecard", sc.id, r.data.kpiCode || r.data.title);
        created++;
      }
    } else if (b.kind === "LEGACY_GRADES") {
      for (const r of v.rows) {
        const raw = r.data.legacyScore;
        const score = num(raw);
        const mapped = opts.mode === "MAP" ? opts.mapping[String(Math.round(score))] ?? null : null;
        const gid = randomUUID();
        await tx.$executeRawUnsafe(
          `INSERT INTO performance_legacy_grades (id, batch_id, row_no, employee_id, period, legacy_scale, legacy_score_raw, legacy_score, mapping_mode, mapped_rating, mapping_approved_by_id, mapping_approved_at, tag, created_by_id, created_at)
           VALUES (?,?,?,?,?,'5-point',?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3))`,
          gid, id, r.row, r.resolved.employeeId, r.data.period, raw, score, opts.mode, mapped,
          opts.mode === "MAP" ? approval.mapping_approved_by_id : null, opts.mode === "MAP" ? approval.mapping_approved_at : null,
          opts.mode === "PRESERVE" ? "Legacy 5-point" : "Legacy 5-point (mapped)", actor.id);
        await rec(r.row, "PerformanceLegacyGrade", gid);
        created++;
      }
    } else if (b.kind === "KPI_ACTUALS") {
      for (const r of v.rows) {
        const ev = await tx.performanceGoalProgressEvent.create({
          data: {
            goalId: r.resolved.goalId, amount: num(r.data.actual), recordedAt: new Date(r.resolved.month), source: "import",
            sourceRef: `import:${id}:${r.row}`, note: `${r.data.kpiCode} actual for ${r.resolved.month.slice(0, 7)} (import ${id})`, createdById: actor.id,
          },
        });
        await rec(r.row, "PerformanceGoalProgressEvent", ev.id, r.data.kpiCode);
        created++;
      }
      // Keep each goal's running value equal to the sum of its progress events (single roll-up).
      const goalIds = Array.from(new Set(v.rows.map((r) => r.resolved.goalId)));
      for (const g of goalIds) {
        await tx.$executeRawUnsafe(
          `UPDATE performance_goals SET currentValue = (SELECT COALESCE(SUM(amount),0) FROM performance_goal_progress_events WHERE goal_id = ?), updatedAt = UTC_TIMESTAMP(3) WHERE id = ?`, g, g);
      }
    }
    const history = [...b.retryHistory, { event: "COMMITTED", at: new Date().toISOString(), by: actor.id, createdCount: created }];
    await tx.$executeRawUnsafe(
      `UPDATE performance_import_batches SET status = 'COMMITTED', created_count = ?, committed_by_id = ?, committed_at = UTC_TIMESTAMP(3), retry_history_json = ?, updated_at = UTC_TIMESTAMP(3) WHERE id = ?`,
      created, actor.id, J(history), id);
  }, { timeout: 120000, maxWait: 20000 });
  return { ...(await getBatch(id)), alreadyCommitted: false };
}
