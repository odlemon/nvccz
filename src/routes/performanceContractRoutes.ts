// @ts-nocheck
import express from "express";
import { authenticate } from "../middleware/authenticate";
import { methodGuard } from "../middleware/methodGuard"
import { requireAnyPermission } from "../middleware/permissionAuth"
import { prisma } from "../utils/database"
import { scoped, orgOnly, contractVisible, contractWritable, departmentInScope, personInScope, perfActor, perfCan } from "../services/PerformanceScope"
import { PerformanceContractController } from "../controllers/PerformanceContractController";
import { PerformanceContractLifecycleService, ContractError } from "../services/PerformanceContractLifecycleService";
import { PerformanceContractWorkspaceService } from "../services/PerformanceContractWorkspaceService";
import { partiesOf } from "../services/performanceContractModel";
import { PerformanceSignatureService } from "../services/PerformanceSignatureService";

const router = express.Router();
const READ_KEYS = ["performance.contracts.view", "performance.contracts.manage"]
const WRITE_KEYS = ["performance.contracts.manage"]
const guard = methodGuard(READ_KEYS, WRITE_KEYS)

/**
 * Annual performance contract setup (one PC per scorecard type per period).
 * Resource guard (contracts.view / .manage) plus row scope (PerformanceScope): a contract is seen by the people named on it
 * and by the scope it falls in; signing needs only view, because the service admits only the contract's own signatories.
 */
const readGuard = requireAnyPermission(READ_KEYS)
const contractRule = (mode: "view" | "write") => scoped(async (req, a) => {
  const c = await prisma.performanceContract.findUnique({ where: { id: String(req.params.id) } });
  if (!c) return null;
  if (mode === "view") return (await contractVisible(a, c)) ? null : "This contract is outside what your role can see.";
  return (await contractWritable(a, c)) ? null : "Your role cannot change this contract.";
})
router.get("/", authenticate, guard, PerformanceContractController.list);
const crun = (fn) => async (req: any, res: any) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (e: any) {
    const known = e instanceof ContractError || !!e?.statusCode;
    const status = known ? e.statusCode : 500;
    // never hand raw database / runtime error text to a client: log it, answer in plain words
    if (!known || status >= 500 && !(e instanceof ContractError)) console.error("[contracts]", req.method, req.originalUrl, e?.code || "", e?.message);
    const message = known && (status < 500 || e instanceof ContractError) ? e.message || "Error" : "Something went wrong and nothing was changed. Please try again.";
    res.status(status).json({ success: false, message, ...(known ? e?.extra || {} : {}) });
  }
};
const W = PerformanceContractWorkspaceService;
const L = PerformanceContractLifecycleService;
const actorOf = (req) => perfActor(req.user);
// Registry: server-side filters, KPI counts, paging (`?legacy=1` keeps the old flat array for scripts).
router.get("/registry", authenticate, guard, crun(async (req) => (String(req.query.legacy || "") === "1" ? L.registry(await actorOf(req)) : W.registry(await actorOf(req), req.query))));
// Export register: the ONE source for CSV / Excel / PDF. JSON has `data.export {filename, columns[], rows[][]}`; `?format=csv` sends the same table as a file.
router.get("/registry/export", authenticate, guard, async (req: any, res: any, next: any) => {
  if (String(req.query.format || "").toLowerCase() !== "csv") return crun(async (r) => W.registryAll(await actorOf(r), r.query))(req, res);
  try {
    const all = await W.registryAll(await actorOf(req), req.query);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${all.export.filename}-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(W.exportCsv(all.export));
  } catch (e: any) {
    const known = e instanceof ContractError || !!e?.statusCode;
    if (!known) console.error("[contracts] export", e?.message);
    res.status(known ? e.statusCode : 500).json({ success: false, message: known ? e.message : "The register could not be exported. Please try again.", ...(known ? e?.extra || {} : {}) });
  }
});
// The signed-in person's own signature image.
router.get("/my-signature", authenticate, crun((req) => PerformanceSignatureService.mine(req.user.id)));
router.put("/my-signature", authenticate, crun((req) => PerformanceSignatureService.save(req.user.id, req.body?.image)));
router.delete("/my-signature", authenticate, crun((req) => PerformanceSignatureService.remove(req.user.id)));
router.get("/:id/signature-images", authenticate, guard, contractRule("view"), crun((req) => PerformanceSignatureService.forContract(req.params.id)));
router.get("/options", authenticate, guard, crun(async (req) => W.options(await actorOf(req), req.query)));
// A new contract: draft / send for review in one payload (see design: contracts-api-shapes).
router.post("/", authenticate, guard, crun(async (req) => W.save(await actorOf(req), req.body || {}, null)));
router.get("/:id/workspace", authenticate, guard, contractRule("view"), crun(async (req) => W.workspace(req.params.id, await actorOf(req))));
router.get("/:id/document", authenticate, guard, contractRule("view"), crun(async (req) => W.document(req.params.id, await actorOf(req))));
router.get("/:id/document/versions", authenticate, guard, contractRule("view"), crun(async (req) => (await W.document(req.params.id, await actorOf(req))).versions));
router.get("/:id/detail", authenticate, guard, contractRule("view"), crun((req) => W.detailCompat(req.params.id)));
router.put("/:id", authenticate, guard, contractRule("write"), crun(async (req) => W.save(await actorOf(req), req.body || {}, req.params.id)));
router.delete("/:id", authenticate, guard, contractRule("write"), crun(async (req) => W.remove(req.params.id, await actorOf(req))));
router.put("/:id/amend", authenticate, guard, contractRule("write"), crun(async (req) => W.amend(req.params.id, req.body || {}, await actorOf(req))));
router.post("/:id/duplicate", authenticate, guard, contractRule("view"), crun(async (req) => W.duplicate(req.params.id, req.body || {}, await actorOf(req))));
const compat = (fn) => crun(async (req) => { await fn(req); return W.detailCompat(req.params.id); });
router.put("/:id/objectives", authenticate, guard, contractRule("write"), compat((req) => L.saveObjectives(req.params.id, req.body || {}, req.user)));
// 7.S3: template-only fields on one objective (owner tag, Strategic Initiatives / Actions, Evidence of results). No effect on scoring.
router.put("/:id/objectives/:goalId/template-fields", authenticate, guard, contractRule("write"), compat((req) => L.saveTemplateFields(req.params.id, req.params.goalId, req.body || {}, req.user)));
// Budget block (allocation, variance, actual spend) and the appraisal narrative (overall comments, career potential).
router.put("/:id/budget", authenticate, guard, contractRule("write"), compat((req) => L.saveBudget(req.params.id, req.body || {}, req.user)));
router.put("/:id/qualitative-summary", authenticate, guard, contractRule("write"), compat((req) => L.saveQualitativeSummary(req.params.id, req.body || {}, req.user)));
router.put("/:id/checkpoints/:key", authenticate, guard, contractRule("write"), crun(async (req) => W.checkpoint(req.params.id, req.params.key, req.body || {}, await actorOf(req))));
router.post("/:id/request-signatures", authenticate, guard, contractRule("write"), crun(async (req) => W.requestSignatures(req.params.id, await actorOf(req))));
router.post("/:id/sign", authenticate, readGuard, contractRule("view"), crun(async (req) => W.sign(req.params.id, req.body?.note, await actorOf(req))));
// The line manager / HR approver (or someone who manages the contract; never the employee party) sends an In Review contract back to Draft.
router.post("/:id/return", authenticate, readGuard, contractRule("view"), crun(async (req) => W.returnToDraft(req.params.id, req.body?.note, await actorOf(req))));
router.post("/:id/lock", authenticate, guard, contractRule("write"), compat((req) => L.lock(req.params.id, req.user)));
router.post("/:id/close", authenticate, guard, contractRule("write"), crun(async (req) => W.close(req.params.id, req.body?.note, await actorOf(req))));
router.post("/:id/reopen", authenticate, guard, contractRule("write"), crun(async (req) => W.reopen(req.params.id, req.body?.note, await actorOf(req))));
router.post("/board", authenticate, guard, orgOnly("Only an organisation-wide role can set up the Board contract."), PerformanceContractController.createBoard);
router.post("/ceo", authenticate, guard, orgOnly("Only an organisation-wide role can set up the CEO contract."), PerformanceContractController.createCEO);
router.post("/department", authenticate, guard, scoped(async (req, a) => (departmentInScope(a, req.body?.departmentName) ? null : "You can only set up your own department's contract.")), PerformanceContractController.createDepartment);
router.post("/employee", authenticate, guard, scoped(async (req, a) => { const s = req.body?.subjectUserId; if (s && s === a.id && !a.isAdmin) return "No one sets up the contract they are measured by."; return (await personInScope(a, s)) ? null : "You can only set up contracts for people in your department."; }), PerformanceContractController.createEmployee);

export default router;
