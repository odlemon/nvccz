// @ts-nocheck
/**
 * Performance data import (UAT workstream 14). Mounted at /api/performance/imports. Org-scope / admin only.
 *  GET  /templates/:kind           CSV template (GOALS | SCORECARDS | LEGACY_GRADES | KPI_ACTUALS)
 *  POST /preview                   {kind, csv, fileName} -> batch with per-row status; writes no domain records
 *  GET  /                          batch history (?kind=)
 *  GET  /:batchId                  batch detail: counts, rows, retry history, created records
 *  POST /:batchId/revalidate       {csv, fileName} corrected file, same batchId, appends retry history
 *  POST /:batchId/legacy-mode      {mode: MAP|PRESERVE, mapping:{1..5 -> 1..6}} legacy grades only
 *  POST /:batchId/commit           all-or-nothing; idempotent once committed
 */
import express from "express";
import { authenticate } from "../middleware/authenticate";
import { isPerfAdmin, perfScopeOf } from "../services/PerformanceScope";
import * as S from "../services/PerformanceImportService";

const router = express.Router();
const gate = (req: any, res: any, next: any) =>
  isPerfAdmin(req.user) || perfScopeOf(req.user) === "organization"
    ? next()
    : res.status(403).json({ success: false, message: "Only HR or a Performance administrator can import data." });
const run = (fn) => async (req: any, res: any) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (e: any) {
    res.status(e instanceof S.ImportError ? e.statusCode : 500).json({ success: false, message: e?.message || "Error", data: e?.data });
  }
};
const csvOf = (req: any) => (typeof req.body === "string" ? { csv: req.body, kind: req.query.kind, fileName: req.query.fileName } : req.body || {});

router.use(authenticate, gate, express.text({ type: ["text/csv", "text/plain"], limit: "10mb" }));
router.get("/templates/:kind", (req: any, res: any) => {
  try {
    const body = S.template(req.params.kind);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="performance-${String(req.params.kind).toLowerCase()}-template.csv"`);
    res.send(body);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});
router.post("/preview", run((req) => S.preview(csvOf(req), req.user)));
router.get("/", run((req) => S.listBatches(req.query.kind)));
router.get("/:batchId", run((req) => S.getBatch(req.params.batchId)));
router.post("/:batchId/revalidate", run((req) => S.revalidate(req.params.batchId, csvOf(req), req.user)));
router.post("/:batchId/legacy-mode", run((req) => S.setLegacyMode(req.params.batchId, req.body || {}, req.user)));
router.post("/:batchId/commit", run((req) => S.commit(req.params.batchId, req.user)));
export default router;
