// @ts-nocheck
import { Router } from "express";
import crypto from "crypto";
import multer from "multer";
import { authenticate } from "../middleware/authenticate";
import { requireInternalStaffUser } from "../middleware/permissionAuth";
import { prisma } from "../utils/database";
import { remoteUploadService } from "../services/RemoteUploadService";

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const allowedDocumentMimeTypes = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);
const documentCategories = [
  { code: "identity_document", label: "Identity document", requiredFor: ["individual", "entity"] },
  { code: "address_proof", label: "Proof of residential or registered address", requiredFor: ["individual", "entity"] },
  { code: "authority_to_act", label: "Authority to act or board resolution", requiredFor: ["entity"] },
  { code: "bank_evidence", label: "Bank or custodian evidence", requiredFor: ["individual", "entity"] },
  { code: "source_of_funds", label: "Source of wealth and source of funds evidence", requiredFor: ["individual", "entity"] },
  { code: "ownership_structure", label: "Ownership chart or control evidence", requiredFor: ["entity"] },
  { code: "tax_evidence", label: "Tax identification evidence", requiredFor: ["individual", "entity"] },
  { code: "supporting_document", label: "Other supporting document", requiredFor: ["individual", "entity"] },
];
const documentCategoryCodes = new Set(documentCategories.map((category) => category.code));
const logExternalAction = (req: any, action: string, objectType: string, objectId: string, metadataJson?: any) =>
  prisma.fundraisingKycExternalAuditLog.create({
    data: { caseId: req.kycInvitation.kycCase.id, invitationId: req.kycInvitation.id, action, objectType, objectId, metadataJson },
  });

const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
const publicToken = (req: any) => {
  const header = String(req.headers.authorization || "");
  return header.startsWith("Bearer ") ? header.slice(7).trim() : String(req.query.token || "").trim();
};

async function resolveInvitation(req: any, res: any, next: any) {
  const token = publicToken(req);
  if (!token || token.length < 32) return res.status(401).json({ success: false, message: "A valid KYC invitation is required." });
  const invitation = await prisma.fundraisingKycInvitation.findUnique({
    where: { tokenHash: hashToken(token) },
    include: { kycCase: true },
  });
  if (!invitation || invitation.revokedAt || invitation.expiresAt <= new Date()) {
    return res.status(401).json({ success: false, message: "This KYC invitation is invalid or expired." });
  }
  req.kycInvitation = invitation;
  next();
}

// Staff creates an invitation. The raw token is returned once and is never stored or logged.
router.post("/invitations", authenticate, requireInternalStaffUser(), async (req: any, res: any, next: any) => {
  try {
    const { caseId, expiresInHours = 72 } = req.body || {};
    if (!caseId) return res.status(400).json({ success: false, message: "caseId is required" });
    const kycCase = await prisma.fundraisingKycCase.findUnique({ where: { id: String(caseId) }, select: { id: true } });
    if (!kycCase) return res.status(404).json({ success: false, message: "KYC case not found" });
    const token = crypto.randomBytes(32).toString("base64url");
    const hours = Math.min(Math.max(Number(expiresInHours) || 72, 1), 720);
    const invitation = await prisma.fundraisingKycInvitation.create({
      data: { caseId: kycCase.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + hours * 60 * 60 * 1000) },
      select: { id: true, caseId: true, expiresAt: true, createdAt: true },
    });
    return res.status(201).json({ success: true, data: { ...invitation, token } });
  } catch (error) { return next(error); }
});

router.delete("/invitations/:invitationId", authenticate, requireInternalStaffUser(), async (req: any, res: any, next: any) => {
  try {
    const invitation = await prisma.fundraisingKycInvitation.findUnique({ where: { id: String(req.params.invitationId) }, select: { id: true } });
    if (!invitation) return res.status(404).json({ success: false, message: "Invitation not found" });
    await prisma.fundraisingKycInvitation.update({ where: { id: invitation.id }, data: { revokedAt: new Date() } });
    return res.status(204).send();
  } catch (error) { return next(error); }
});

router.use(resolveInvitation);

router.get("/session/document-categories", async (req: any, res: any) => {
  const applicantType = String(req.kycInvitation.kycCase.detailsJson?.applicantType || "entity").toLowerCase();
  const kind = applicantType === "individual" ? "individual" : "entity";
  return res.json({ success: true, data: documentCategories.filter((category) => category.requiredFor.includes(kind)).map((category) => ({ ...category, required: category.code !== "supporting_document" })) });
});

router.post("/session/liveness", async (req: any, res: any, next: any) => {
  try {
    const row = req.kycInvitation.kycCase;
    if (!applicantEditableKycStatuses.includes(row.status)) return res.status(409).json({ success: false, message: "This KYC case is no longer editable." });
    const challenge = `LOCAL-${crypto.randomBytes(8).toString("hex")}`;
    const session = await prisma.fundraisingKycLivenessSession.create({
      data: { caseId: row.id, invitationId: req.kycInvitation.id, challenge, expiresAt: new Date(Date.now() + 15 * 60 * 1000) },
      select: { id: true, challenge: true, status: true, expiresAt: true },
    });
    await logExternalAction(req, "KYC_LIVENESS_SESSION_CREATED", "FundraisingKycLivenessSession", session.id);
    return res.status(201).json({ success: true, data: session });
  } catch (error) { return next(error); }
});

router.post("/session/liveness/:sessionId/complete", async (req: any, res: any, next: any) => {
  try {
    const session = await prisma.fundraisingKycLivenessSession.findFirst({ where: { id: String(req.params.sessionId), caseId: req.kycInvitation.kycCase.id, invitationId: req.kycInvitation.id } });
    if (!session) return res.status(404).json({ success: false, message: "Liveness session not found" });
    if (session.expiresAt <= new Date()) return res.status(410).json({ success: false, message: "Liveness session expired" });
    if (session.status !== "PENDING") return res.status(409).json({ success: false, message: "Liveness session is already completed" });
    const evidenceRef = String(req.body?.evidenceRef || "").trim();
    const challengeResponse = String(req.body?.challengeResponse || "").trim();
    if (!evidenceRef || challengeResponse !== session.challenge) return res.status(400).json({ success: false, message: "Evidence and the challenge response are required." });
    const updated = await prisma.fundraisingKycLivenessSession.update({ where: { id: session.id }, data: { status: "ASSISTED_REVIEW", evidenceRef: evidenceRef.slice(0, 512), resultMetadata: { mode: "LOCAL_ASSISTED", automatedVerification: false } }, select: { id: true, status: true, expiresAt: true } });
    await logExternalAction(req, "KYC_LIVENESS_ASSISTED_REVIEW", "FundraisingKycLivenessSession", updated.id, { automatedVerification: false });
    return res.json({ success: true, data: updated });
  } catch (error) { return next(error); }
});

router.get("/session", async (req: any, res: any, next: any) => {
  try {
    const row = req.kycInvitation.kycCase;
    return res.json({ success: true, data: { caseId: row.id, status: row.status, details: row.detailsJson || {}, expiresAt: req.kycInvitation.expiresAt } });
  } catch (error) { return next(error); }
});

router.patch("/session", async (req: any, res: any, next: any) => {
  try {
    const row = req.kycInvitation.kycCase;
    if (!applicantEditableKycStatuses.includes(row.status)) return res.status(409).json({ success: false, message: "This KYC case is no longer editable." });
    const details = { ...(row.detailsJson || {}), ...(req.body?.details || {}) };
    const updated = await prisma.fundraisingKycCase.update({ where: { id: row.id }, data: { status: "DRAFT", detailsJson: details } });
    await logExternalAction(req, "KYC_DRAFT_SAVED", "FundraisingKycCase", updated.id);
    return res.json({ success: true, data: { caseId: updated.id, status: updated.status, details: updated.detailsJson } });
  } catch (error) { return next(error); }
});

router.post("/submit", async (req: any, res: any, next: any) => {
  try {
    const row = req.kycInvitation.kycCase;
    if (!applicantEditableKycStatuses.includes(row.status)) return res.status(409).json({ success: false, message: "This KYC case cannot be submitted again." });
    const details = { ...(row.detailsJson || {}), ...(req.body?.details || {}) };
    if (!details.identity || !details.declarations) return res.status(400).json({ success: false, message: "Identity and declarations are required before submission." });
    const updated = await prisma.fundraisingKycCase.update({ where: { id: row.id }, data: { status: "SUBMITTED", detailsJson: details } });
    await logExternalAction(req, "KYC_SUBMITTED", "FundraisingKycCase", updated.id);
    return res.json({ success: true, data: { caseId: updated.id, status: updated.status } });
  } catch (error) { return next(error); }
});

router.post("/session/documents", upload.single("file"), async (req: any, res: any, next: any) => {
  try {
    const row = req.kycInvitation.kycCase;
    if (!applicantEditableKycStatuses.includes(row.status)) return res.status(409).json({ success: false, message: "This KYC case is no longer editable." });
    if (!req.file?.buffer) return res.status(400).json({ success: false, message: "file is required" });
    if (!allowedDocumentMimeTypes.has(String(req.file.mimetype || "").toLowerCase())) {
      return res.status(415).json({ success: false, message: "Unsupported document type. Upload PDF, JPG, PNG, WEBP, or DOCX." });
    }
    const category = String(req.body?.category || "supporting_document").slice(0, 64);
    if (!documentCategoryCodes.has(category)) {
      return res.status(422).json({ success: false, message: "Unsupported document category.", allowedCategories: documentCategories.map((item) => item.code) });
    }
    const uploaded = await remoteUploadService.uploadSingleFile(req.file, "fundraising-kyc");
    const sha256 = crypto.createHash("sha256").update(req.file.buffer).digest("hex");
    const document = await prisma.fundraisingDocument.create({
      data: {
        name: String(req.file.originalname || "KYC document").slice(0, 255),
        category,
        sourceType: "FUNDRAISING_KYC",
        sourceId: row.id,
        investorId: row.investorId,
        confidential: true,
        status: "ACTIVE",
        fileUrl: uploaded.downloadURL,
        storagePath: uploaded.filePath,
        fileName: String(req.file.originalname || "document").slice(0, 255),
        mimeType: req.file.mimetype ? String(req.file.mimetype).slice(0, 128) : null,
        sha256,
        createdById: row.createdById,
        externalInvitationId: req.kycInvitation.id,
      },
      select: { id: true, name: true, category: true, fileName: true, mimeType: true, sha256: true, createdAt: true },
    });
    await logExternalAction(req, "KYC_DOCUMENT_UPLOADED", "FundraisingDocument", document.id, { category });
    return res.status(201).json({ success: true, data: document });
  } catch (error) { return next(error); }
});

router.get("/session/documents", async (req: any, res: any, next: any) => {
  try {
    const row = req.kycInvitation.kycCase;
    const documents = await prisma.fundraisingDocument.findMany({
      where: { sourceType: "FUNDRAISING_KYC", sourceId: row.id },
      orderBy: { createdAt: "asc" },
      select: { id: true, name: true, category: true, fileName: true, mimeType: true, createdAt: true },
    });
    return res.json({ success: true, data: documents });
  } catch (error) { return next(error); }
});

router.get("/session/documents/:documentId", async (req: any, res: any, next: any) => {
  try {
    const row = req.kycInvitation.kycCase;
    const document = await prisma.fundraisingDocument.findFirst({ where: { id: String(req.params.documentId), sourceType: "FUNDRAISING_KYC", sourceId: row.id } });
    if (!document) return res.status(404).json({ success: false, message: "Document not found" });
    const buffer = await remoteUploadService.downloadFile(document.storagePath || document.fileUrl!);
    res.setHeader("Content-Type", document.mimeType || "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${String(document.fileName || document.name).replace(/[\\\"\r\n]/g, "_")}"`);
    return res.send(buffer);
  } catch (error) { return next(error); }
});

export default router;
const applicantEditableKycStatuses = ["OPEN", "DRAFT", "DOCUMENTS_REQUESTED", "ADDITIONAL_INFO_REQUIRED"];

