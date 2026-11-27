// @ts-nocheck
/**
 * Performance go-live decision register (UAT PM-14-007). Mounted at /api/performance/go-live.
 *  GET   /                          decisions + current blockers + last sign-off
 *  GET   /decisions/:id             one decision (id or code, e.g. DEC-RATING-VARIANCE) with audit history
 *  GET   /decisions/:id/history     audit history
 *  GET   /evidence/:evidenceId      download the stored signed policy file
 *  GET   /signoffs                  sign-off history with snapshots
 *  POST  /decisions                 {code?, title, category, priority, owner, targetDate}    HR/admin
 *  PATCH /decisions/:id             partial update, re-validated                             HR/admin
 *  POST  /decisions/:id/approve     multipart: evidence=<file>, note?; bumps version        HR/admin
 *  POST  /decisions/:id/exception   {reason >= 20 chars}                                     HR/admin
 *  POST  /signoff                   {note?}; 409 {blockers} while any P0 decision is OPEN    HR/admin
 */
import express from "express";
import multer from "multer";
import { authenticate } from "../middleware/authenticate";
import { isPerfAdmin, perfScopeOf } from "../services/PerformanceScope";
import * as S from "../services/PerformanceGoLiveService";

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const hr = (req: any, res: any, next: any) =>
  isPerfAdmin(req.user) || perfScopeOf(req.user) === "organization"
    ? next()
    : res.status(403).json({ success: false, message: "Only HR or an Executive can change go-live decisions." });
const run = (fn) => async (req: any, res: any) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (e: any) {
    res.status(e instanceof S.GoLiveError ? e.statusCode : 500).json({ success: false, message: e?.message || "Error", data: e?.data });
  }
};

router.use(authenticate);
router.get("/", run(() => S.list()));
router.get("/signoffs", run(() => S.signOffs()));
router.get("/decisions/:id", run((req) => S.get(req.params.id)));
router.get("/decisions/:id/history", run(async (req) => S.history((await S.get(req.params.id)).id)));
router.get("/evidence/:evidenceId", async (req: any, res: any) => {
  try {
    const f = await S.evidence(req.params.evidenceId);
    res.setHeader("Content-Type", f.mimeType);
    res.setHeader("Content-Disposition", `attachment; filename="${String(f.fileName).replace(/"/g, "")}"`);
    res.send(f.buffer);
  } catch (e: any) {
    res.status(e.statusCode || 500).json({ success: false, message: e.message });
  }
});
router.post("/decisions", hr, run((req) => S.create(req.body || {}, req.user)));
router.patch("/decisions/:id", hr, run((req) => S.update(req.params.id, req.body || {}, req.user)));
router.post("/decisions/:id/approve", hr, upload.single("evidence"), run((req) => S.approve(req.params.id, req.file, req.body || {}, req.user)));
router.post("/decisions/:id/exception", hr, run((req) => S.recordException(req.params.id, req.body || {}, req.user)));
router.post("/signoff", hr, run((req) => S.signOff(req.body || {}, req.user)));
export default router;
