// @ts-nocheck
/** Cashbook maker-checker decisions (see CashbookApprovalService). Approve / return / reject need manage_ledger (guarded in
 *  config/accountingAccess.ts and again in the service); resubmit is the preparer's. */
import express from "express";
import { authenticate } from "../middleware/authenticate";
import { CashbookApprovalService as S } from "../services/CashbookApprovalService";

const router = express.Router();
router.use(authenticate);

const handler = (fn: (req: any) => Promise<any>, message: string) => async (req: any, res: any) => {
  try {
    const data = await fn(req);
    res.json({ success: true, message, data });
  } catch (e: any) {
    const status = Number(e?.statusCode) || 500;
    if (status >= 500) console.error("[cashbook approvals]", e);
    res.status(status).json({ success: false, message: e?.message || "The request could not be completed." });
  }
};
const note = (req: any) => req.body?.note ?? req.body?.reason;

router.post("/entries/:id/approve", handler((r) => S.approveEntry(r.params.id, r.user), "Entry approved and posted."));
router.post("/entries/:id/return", handler((r) => S.returnEntry(r.params.id, note(r), r.user), "Entry returned to its requester."));
router.post("/entries/:id/reject", handler((r) => S.rejectEntry(r.params.id, note(r), r.user), "Entry rejected."));
router.post("/entries/:id/withdraw", handler((r) => S.withdrawEntry(r.params.id, note(r), r.user), "Entry withdrawn; nothing was posted."));
router.post("/entries/:id/resubmit", handler((r) => S.resubmitEntry(r.params.id, r.user), "Entry sent for approval."));
router.post("/batches/:id/approve", handler((r) => S.approveBatch(r.params.id, r.user), "Batch approved and posted."));
router.post("/batches/:id/return", handler((r) => S.returnBatch(r.params.id, note(r), r.user), "Batch returned to its requester."));
router.post("/batches/:id/reject", handler((r) => S.rejectBatch(r.params.id, note(r), r.user), "Batch rejected."));
router.post("/transfers/:id/approve", handler((r) => S.approveTransfer(r.params.id, r.user), "Transfer approved and posted."));
router.post("/transfers/:id/return", handler((r) => S.returnTransfer(r.params.id, note(r), r.user), "Transfer returned to its requester."));
router.post("/transfers/:id/reject", handler((r) => S.rejectTransfer(r.params.id, note(r), r.user), "Transfer rejected."));

export default router;
