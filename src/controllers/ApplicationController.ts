//@ts-nocheck
import { Request, Response } from 'express';
import { ApplicationService, CreateApplicationRequest, UpdateApplicationRequest } from '../services/ApplicationService';
import { EmailNotificationService } from '../services/EmailNotificationService';
import { ResponseHelper } from '../utils/responseHelper';
import { logger } from '../utils/logger';
import { FirebaseStorageService } from '../services/FirebaseStorageService';
import { prisma } from '../utils/database';
import { parseDate } from "../utils/dateHelper";
import { userCanAccessApplication } from "../utils/applicationFundAccess";
import { RBZ_EXCHANGE_CONTROL_DOCUMENT_TYPE } from "../config/applicationStatutoryCompliance";
import { DealCollaborationService } from "../services/DealCollaborationService";
import jwt from "jsonwebtoken";
import { isExternalPortalUser } from "../utils/portalAuth";

/**
 * Fund context for a new application. The public apply form is unauthenticated, so a fundId in its body is user
 * controlled and is never trusted: public submissions bind to the server-configured intake fund
 * (PORTFOLIO_PUBLIC_INTAKE_FUND_ID) or stay unallocated for staff to allocate. A signed-in staff member (Add Deal)
 * may choose the fund. UAT INT-005.
 */
const INTAKE_LOCKS = new Map<string, Promise<void>>();

async function resolveIntakeFundId(req: Request, requested: string | undefined | null): Promise<string | undefined> {
  try {
    const hdr = String(req.headers.authorization || "");
    if (hdr.startsWith("Bearer ")) {
      const decoded: any = jwt.verify(hdr.slice(7), process.env.JWT_SECRET || "your_jwt_secret_here");
      const uid = decoded?.userId || decoded?.id;
      if (uid) {
        const user: any = await prisma.user.findUnique({ where: { id: String(uid) }, include: { role: true } });
        if (user && !isExternalPortalUser(user)) return requested || undefined;
      }
    }
  } catch {
    /* invalid or expired token: treat as public */
  }
  const configured = String(process.env.PORTFOLIO_PUBLIC_INTAKE_FUND_ID || "").trim();
  if (requested && requested !== configured) {
    logger.warn("Public application supplied a fundId that was ignored", { requested });
  }
  if (!configured) return undefined;
  // A stale intake-fund setting (fund deleted, or the id belongs to another database) must not turn every public
  // submission into "Fund not found" for the applicant: fall back to unallocated and leave it for staff to allocate.
  const fund = await prisma.fund.findUnique({ where: { id: configured }, select: { id: true, status: true } });
  if (!fund || fund.status !== "OPEN") {
    logger.error("PORTFOLIO_PUBLIC_INTAKE_FUND_ID does not name an open fund; public application left unallocated", {
      configured,
      status: fund?.status ?? null,
    });
    return undefined;
  }
  return configured;
}
import { attachDealLeads, setDealLead } from "../services/portfolio/portfolioStageAExtras";

export class ApplicationController {
  /**
   * Create a new application (PUBLIC - no authentication required)
   * Supports both multipart/form-data (with files) and application/json (with document URLs)
   */
  /**
   * Intake is serialised per applicant email so a double-click or a retry that arrives while the first request is
   * still running waits for it and then hits the existing-email check, instead of creating a second deal (UAT INT-004).
   */
  static async createApplication(req: Request, res: Response): Promise<void> {
    const key = String((req.body && req.body.applicantEmail) || "").trim().toLowerCase();
    if (!key) return ApplicationController.createApplicationUnlocked(req, res);
    const previous = INTAKE_LOCKS.get(key) || Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => { release = resolve; });
    const chained = previous.then(() => mine);
    INTAKE_LOCKS.set(key, chained);
    try {
      await previous;
      await ApplicationController.createApplicationUnlocked(req, res);
    } finally {
      release();
      if (INTAKE_LOCKS.get(key) === chained) INTAKE_LOCKS.delete(key);
    }
  }

  static async createApplicationUnlocked(req: Request, res: Response): Promise<void> {
    // Declare files outside try block so it's accessible in catch
    let files: Express.Multer.File[] = [];
    let isMultipart = false;

    try {
      try {
        if (req.files) {
          const filesObj = req.files as { [fieldname: string]: Express.Multer.File[] };
          files = filesObj.files || [];
        }
        isMultipart = files.length > 0;
      } catch (filesError: any) {
        logger.warn("Error extracting files from request", { error: filesError.message });
        files = [];
        isMultipart = false;
      }

      let {
        applicantName,
        applicantEmail,
        applicantPhone,
        applicantAddress,
        businessName,
        businessDescription,
        industry,
        businessStage,
        foundingDate,
        requestedAmount,
        fundId,
        source,
        documents,
        documentTypes,
        applicationFormData,
      } = req.body;

      fundId = await resolveIntakeFundId(req, fundId);

      // Validate required fields
      if (!applicantName || !applicantEmail || !businessName || !requestedAmount) {
        const missingCore = (
          [
            ["applicantName", applicantName],
            ["applicantEmail", applicantEmail],
            ["businessName", businessName],
            ["requestedAmount", requestedAmount],
          ] as Array<[string, unknown]>
        )
          .filter(([, v]) => !v)
          .map(([k]) => k);
        ResponseHelper.error(res, `Missing required fields: ${missingCore.join(", ")}`, undefined, 400);
        return;
      }

      {
        const missingFields = [
          ["applicantPhone", applicantPhone],
          ["applicantAddress", applicantAddress],
          ["businessDescription", businessDescription],
          ["industry", industry],
          ["businessStage", businessStage],
        ].filter(([, v]) => v === undefined || v === null || String(v).trim() === "").map(([k]) => k);
        if (missingFields.length > 0) {
          // Structured, PII-free log line: correlation id, error type, stage, time and the NAMES of the missing fields only.
          logger.warn("Public application intake validation failed", {
            requestId: String(res.getHeader("X-Request-Id") || (req as any).requestId || ""),
            errorType: "VALIDATION_ERROR",
            stage: "INTAKE",
            missingFields,
            at: new Date().toISOString(),
          });
          ResponseHelper.error(res, `Missing required fields: ${missingFields.join(", ")}`, undefined, 400);
          return;
        }
      }

      // Check if email already exists in applications (BEFORE any file uploads)
      logger.info('🔍 Checking if email already exists (before file uploads)', {
        applicantEmail: applicantEmail.toLowerCase().trim(),
        hasFiles: isMultipart && files.length > 0,
        fileCount: files.length
      });

      const existingApplication = await prisma.application.findFirst({
        where: { applicantEmail: applicantEmail.toLowerCase().trim() }
      });

      if (existingApplication) {
        logger.warn('⚠️ Email already exists - rejecting application before file upload', {
          applicantEmail: applicantEmail.toLowerCase().trim(),
          existingApplicationId: existingApplication.id,
          existingBusinessName: existingApplication.businessName
        });
        ResponseHelper.error(res, "This email already applied for investment", undefined, 400);
        return;
      }

      logger.info('✅ Email validation passed - proceeding with file uploads', {
        applicantEmail: applicantEmail.toLowerCase().trim()
      });

      // If files are provided, upload them to Firebase first
      let processedDocuments: Array<{
        documentType: string;
        fileName: string;
        fileUrl: string;
        fileSize: number;
        isRequired: boolean;
      }> = [];

      if (isMultipart && files.length > 0) {
        let docTypes: string[] = [];
        if (documentTypes) {
          try {
            docTypes =
              typeof documentTypes === "string" ? JSON.parse(documentTypes) : documentTypes;
          } catch (e) {
            ResponseHelper.error(res, "Invalid documentTypes format. Expected JSON array.", undefined, 400);
            return;
          }
        }

        if (docTypes.length !== files.length) {
          logger.info("Auto-detecting document types from filenames", {
            filesCount: files.length,
            docTypesCount: docTypes.length
          });

          docTypes = files.map(file => {
            const fileName = file.originalname.toUpperCase();
            // Auto-detect document type from filename
            if (fileName.includes('BUSINESS_PLAN') || fileName.includes('BUSINESS')) {
              return 'BUSINESS_PLAN';
            } else if (fileName.includes('PROOF_OF_CONCEPT') || fileName.includes('POC')) {
              return 'PROOF_OF_CONCEPT';
            } else if (fileName.includes('MARKET_RESEARCH') || fileName.includes('MARKET')) {
              return 'MARKET_RESEARCH';
            } else if (fileName.includes('PROJECTED_CASH_FLOWS') || fileName.includes('CASH_FLOW') || fileName.includes('CASH_FLOWS')) {
              return 'PROJECTED_CASH_FLOWS';
            } else {
              return 'OTHER';
            }
          });
          
          logger.info('Auto-detected document types', { docTypes });
        }

        // Generate temporary application ID for upload (will be replaced after creation)
        const tempApplicationId = `temp-${Date.now()}`;

        // Upload files to Firebase and prepare document objects
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const documentType = docTypes[i] || 'OTHER';

          try {
            logger.info(`Uploading document ${i + 1}/${files.length}: ${file.originalname}`, {
              fileName: file.originalname,
              fileSize: file.size,
              documentType: documentType
            });

            // Upload to Firebase
            const { filePath, downloadURL } = await FirebaseStorageService.uploadApplicationDocument(
              file.buffer,
              file.originalname,
              tempApplicationId,
              documentType
            );

            logger.info(`✅ Successfully uploaded document ${i + 1}/${files.length}`, {
              fileName: file.originalname,
              downloadURL: downloadURL
            });

            processedDocuments.push({
              documentType: documentType,
              fileName: file.originalname,
              fileUrl: downloadURL,
              fileSize: file.size,
              isRequired: ['BUSINESS_PLAN', 'PROOF_OF_CONCEPT', 'MARKET_RESEARCH', 'PROJECTED_CASH_FLOWS'].includes(documentType)
            });
          } catch (uploadError: any) {
            logger.error(`❌ Failed to upload document ${i + 1}/${files.length}`, {
              fileName: file.originalname,
              fileSize: file.size,
              documentType: documentType,
              error: uploadError.message,
              stack: uploadError.stack
            });
            
            // Provide detailed error message
            const errorMessage = uploadError.message || 'Unknown upload error';
            throw new Error(`Failed to upload document "${file.originalname}" (${i + 1} of ${files.length}): ${errorMessage}`);
          }
        }
      } else if (documents && Array.isArray(documents)) {
        // Use provided document URLs (from JSON request)
        processedDocuments = documents;
      } else {
        ResponseHelper.error(res, "Either files must be uploaded or documents array must be provided", undefined, 400);
        return;
      }

      let parsedFormData: Record<string, unknown> | null = null;
      if (applicationFormData != null) {
        try {
          parsedFormData =
            typeof applicationFormData === "string"
              ? JSON.parse(applicationFormData)
              : applicationFormData;
        } catch {
          ResponseHelper.error(res, "Invalid applicationFormData JSON", undefined, 400);
          return;
        }
      }

      const applicationParams: CreateApplicationRequest = {
        applicantName,
        applicantEmail,
        applicantPhone,
        applicantAddress,
        businessName,
        businessDescription,
        industry,
        businessStage,
        foundingDate: foundingDate ? parseDate(foundingDate) : undefined,
        requestedAmount: Number(requestedAmount),
        fundId,
        source,
        applicationFormData: parsedFormData,
        documents: processedDocuments
      };

      const rawDealLeadId = String((req.body && req.body.dealLeadId) || "").trim();
      if (rawDealLeadId) {
        const leadUser = await prisma.user.findUnique({ where: { id: rawDealLeadId }, select: { id: true, status: true } });
        if (!leadUser) throw new Error("Deal lead user not found");
        if (String(leadUser.status || "ACTIVE").toUpperCase() !== "ACTIVE") throw new Error("Deal lead user is not active");
      }
      const application = await ApplicationService.createApplication(applicationParams);
      if (rawDealLeadId) await setDealLead(application.id, rawDealLeadId);

      // If files were uploaded with temporary ID, update Firebase paths if needed
      // (The upload already happened with temp ID, but files are linked to application now)
      // Note: Firebase paths are already set, so this is fine

      // Respond immediately — email + AI shortlisting must not block the applicant UI
      // (DeepSeek + document extraction can take 1–2+ minutes).
      void ApplicationController.runPostCreateSideEffects(application).catch((sideEffectError: any) => {
        logger.error("Post-create side effects failed", {
          applicationId: application.id,
          error: sideEffectError?.message || String(sideEffectError),
        });
      });

      ResponseHelper.success(res, "Application created successfully", application, 201);
    } catch (error: any) {
      const fileCount = files ? files.length : 0;
      const hasFiles = isMultipart || false;

      logger.error("❌ Error creating application", {
        error: error?.message,
        stack: error?.stack,
        applicantEmail: req.body?.applicantEmail,
        businessName: req.body?.businessName,
        fileCount,
        hasFiles,
        errorName: error?.name,
        errorCode: error?.code
      });

      const msg =
        typeof error?.message === "string" && error.message.trim()
          ? error.message.trim()
          : "An unexpected error occurred";

      const statusCode = ApplicationController.resolveCreateApplicationErrorStatus(error, msg);
      ResponseHelper.error(res, msg, msg, statusCode);
    }
  }

  /** Maps thrown errors to HTTP status; response body uses the real `message` (no generic wrapper). */
  private static resolveCreateApplicationErrorStatus(err: any, msg: string): number {
    if (err?.name === "ReferenceError") {
      return 500;
    }
    if (err?.code === "P2002") {
      return 409;
    }
    const clientError =
      msg.includes("Missing required fields") ||
      msg.includes("Missing required documents") ||
      msg.includes("At least one document is required") ||
      msg.includes("Requested amount must be greater than zero") ||
      msg.includes("Invalid email format") ||
      msg.includes("already applied for investment") ||
      msg.includes("already linked to an internal user account") ||
      msg.includes("Fund not found") ||
      msg.includes("Fund is not accepting applications") ||
      msg.includes("Invalid documentTypes format") ||
      msg.includes("Failed to upload document") ||
      msg.includes("Either files must be uploaded") ||
      msg.includes("This email already applied");
    if (clientError) {
      return 400;
    }
    return 500;
  }

  /**
   * Upload application documents (PUBLIC - no authentication required)
   * Handles multipart/form-data file uploads and uploads to Firebase
   */
  static async uploadDocuments(req: Request, res: Response): Promise<void> {
    try {
      // Handle both single file and array of files
      const files = (req.files as Express.Multer.File[]) || (req.file ? [req.file] : []);
      const { applicationId, documentTypes } = req.body;

      if (!files || files.length === 0) {
        ResponseHelper.error(res, "No files uploaded", undefined, 400);
        return;
      }

      // Parse documentTypes if it's a string (JSON)
      let docTypes: string[] = [];
      if (documentTypes) {
        try {
          docTypes = typeof documentTypes === 'string' ? JSON.parse(documentTypes) : documentTypes;
        } catch (e) {
          ResponseHelper.error(res, "Invalid documentTypes format. Expected JSON array.", undefined, 400);
          return;
        }
      }

      if (docTypes.length !== files.length) {
        ResponseHelper.error(res, "Number of document types must match number of files", undefined, 400);
        return;
      }

      const uploadedDocuments = [];

      // If applicationId is provided, update existing application
      if (applicationId) {
        const application = await prisma.application.findUnique({
          where: { id: applicationId }
        });

        if (!application) {
          ResponseHelper.error(res, "Application not found", undefined, 404);
          return;
        }

        // Upload files to Firebase and create document records
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const documentType = docTypes[i] || 'OTHER';

          // Upload to Firebase
          const { filePath, downloadURL } = await FirebaseStorageService.uploadApplicationDocument(
            file.buffer,
            file.originalname,
            applicationId,
            documentType
          );

          // Create document record
          const document = await prisma.applicationDocument.create({
            data: {
              applicationId: applicationId,
              documentType: documentType,
              fileName: file.originalname,
              fileUrl: downloadURL,
              fileSize: file.size,
              isRequired: ['BUSINESS_PLAN', 'PROOF_OF_CONCEPT', 'MARKET_RESEARCH', 'PROJECTED_CASH_FLOWS'].includes(documentType),
              isSubmitted: true
            }
          });

          uploadedDocuments.push({
            id: document.id,
            documentType: document.documentType,
            fileName: document.fileName,
            fileUrl: document.fileUrl,
            fileSize: document.fileSize
          });
        }

        ResponseHelper.success(res, "Documents uploaded successfully", {
          applicationId,
          documents: uploadedDocuments
        }, 201);
      } else {
        // If no applicationId, just upload files and return URLs
        // This allows frontend to upload files first, then create application
        const uploadedFiles = [];

        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const documentType = docTypes[i] || 'OTHER';
          
          // Generate temporary application ID for upload
          const tempId = `temp-${Date.now()}`;
          
          // Upload to Firebase
          const { filePath, downloadURL } = await FirebaseStorageService.uploadApplicationDocument(
            file.buffer,
            file.originalname,
            tempId,
            documentType
          );

          uploadedFiles.push({
            documentType: documentType,
            fileName: file.originalname,
            fileUrl: downloadURL,
            fileSize: file.size,
            filePath: filePath
          });
        }

        ResponseHelper.success(res, "Documents uploaded successfully. Use these URLs when creating application.", {
          documents: uploadedFiles
        }, 201);
      }
    } catch (error: any) {
      logger.error("Error uploading documents", { error: error.message });
      ResponseHelper.error(res, `Failed to upload documents: ${error.message}`, undefined, 500);
    }
  }

  /**
   * Get application by ID (PROTECTED - admin/fund manager access)
   */
  static async getApplicationById(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      if (!id) {
        ResponseHelper.error(res, "Application ID is required", undefined, 400);
        return;
      }

      const gate = await prisma.application.findUnique({
        where: { id },
        select: {
          id: true,
          fundId: true,
          assignedAnalystId: true,
          dueDiligenceReview: { select: { reviewerId: true } }
        }
      });

      if (!gate) {
        ResponseHelper.error(res, "Application not found", undefined, 404);
        return;
      }

      const user = (req as any).user;
      if (!(await userCanAccessApplication(user, gate))) {
        ResponseHelper.error(res, "Forbidden: you cannot access this deal", undefined, 403);
        return;
      }

      const light =
        req.query.light === "true" ||
        req.query.light === "1" ||
        String(req.query.light || "").toLowerCase() === "yes";

      const application = await ApplicationService.getApplicationById(id, { light });

      if (!application) {
        ResponseHelper.error(res, "Application not found", undefined, 404);
        return;
      }

      const [withLead] = await attachDealLeads([application as any]);
      ResponseHelper.success(res, "Application retrieved successfully", withLead);
    } catch (error: any) {
      logger.error("Error getting application", { error: error.message });
      ResponseHelper.error(res, `Failed to get application: ${error.message}`, undefined, 500);
    }
  }

  /**
   * Get application status (PUBLIC - no authentication required)
   */
  static async getApplicationStatus(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      if (!id) {
        ResponseHelper.error(res, "Application ID is required", undefined, 400);
        return;
      }

      const status = await ApplicationService.getApplicationStatus(id);

      ResponseHelper.success(res, "Application status retrieved successfully", status);
    } catch (error: any) {
      logger.error("Error getting application status", { error: error.message });
      ResponseHelper.error(res, `Failed to get application status: ${error.message}`, undefined, 500);
    }
  }

  /**
   * Update application (PROTECTED - admin/fund manager access)
   */
  static async updateApplication(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const updateData = req.body;

      if (!id) {
        ResponseHelper.error(res, "Application ID is required", undefined, 400);
        return;
      }

      const updateParams: UpdateApplicationRequest = {
        applicantName: updateData.applicantName,
        applicantEmail: updateData.applicantEmail,
        applicantPhone: updateData.applicantPhone,
        applicantAddress: updateData.applicantAddress,
        businessName: updateData.businessName,
        businessDescription: updateData.businessDescription,
        industry: updateData.industry,
        businessStage: updateData.businessStage,
        foundingDate: updateData.foundingDate ? parseDate(updateData.foundingDate) : undefined,
        requestedAmount: updateData.requestedAmount ? Number(updateData.requestedAmount) : undefined,
        fundId: updateData.fundId
      };

      const application = await ApplicationService.updateApplication(id, updateParams);

      logger.info("Application updated successfully", {
        applicationId: application.id,
        updatedBy: (req as any).user?.id
      });

      ResponseHelper.success(res, "Application updated successfully", application);
    } catch (error: any) {
      logger.error("Error updating application", { error: error.message });
      ResponseHelper.error(res, `Failed to update application: ${error.message}`, undefined, 500);
    }
  }

  /**
   * Submit application (PUBLIC - no authentication required)
   */
  static async submitApplication(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      if (!id) {
        ResponseHelper.error(res, "Application ID is required", undefined, 400);
        return;
      }

      const application = await ApplicationService.submitApplication(id);

      logger.info("Application submitted successfully", {
        applicationId: application.id,
        businessName: application.businessName
      });

      ResponseHelper.success(res, "Application submitted successfully", application);
    } catch (error: any) {
      logger.error("Error submitting application", { error: error.message });
      ResponseHelper.error(res, `Failed to submit application: ${error.message}`, undefined, 500);
    }
  }

  /**
   * Request clarification from applicant (sends real email)
   */
  static async requestClarification(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { subject, message, recipientEmail } = req.body || {};
      if (!id) {
        ResponseHelper.error(res, "Application ID is required", undefined, 400);
        return;
      }
      const user = (req as any).user;
      const result = await ApplicationService.requestClarification(id, {
        subject: String(subject || ""),
        message: String(message || ""),
        recipientEmail: recipientEmail ? String(recipientEmail) : undefined,
        requestedByUserId: user?.id,
        requestedByName:
          [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() ||
          user?.email ||
          undefined,
      });
      logger.info("Clarification request sent", {
        applicationId: id,
        recipientEmail: result.recipientEmail,
        requestedBy: user?.id,
      });
      ResponseHelper.success(res, "Clarification request sent", result);
    } catch (error: any) {
      logger.error("Error requesting clarification", { error: error.message });
      const status = /not found/i.test(error.message)
        ? 404
        : /required|recipient/i.test(error.message)
          ? 400
          : 500;
      ResponseHelper.error(res, `Failed to request clarification: ${error.message}`, undefined, status);
    }
  }

  /**
   * Change application stage (PROTECTED - admin/fund manager access)
   */
  static async changeApplicationStage(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { newStage, notes } = req.body;

      if (!id) {
        ResponseHelper.error(res, "Application ID is required", undefined, 400);
        return;
      }

      if (!newStage) {
        ResponseHelper.error(res, "New stage is required", undefined, 400);
        return;
      }

      const application = await ApplicationService.changeApplicationStage(
        id,
        newStage,
        notes,
        (req as any).user?.id
      );

      logger.info("Application stage changed", {
        applicationId: application.id,
        oldStage: application.currentStage,
        newStage,
        changedBy: (req as any).user?.id
      });

      ResponseHelper.success(res, "Application stage changed successfully", application);
    } catch (error: any) {
      logger.error("Error changing application stage", { error: error.message });
      if (/Invalid stage transition/i.test(String(error.message))) {
        ResponseHelper.error(res, String(error.message).replace(/^Failed to change application stage:\s*/i, ""), undefined, 409);
        return;
      }
      if (/not found/i.test(String(error.message))) {
        ResponseHelper.error(res, String(error.message), undefined, 404);
        return;
      }
      ResponseHelper.error(res, `Failed to change application stage: ${error.message}`, undefined, 500);
    }
  }

  /**
   * Legal/compliance — KYC + RBZ document gate for fund disbursement (statutory guardrail).
   */
  /** PUT /applications/:id/deal-lead  { dealLeadId: string | null } */
  static async setDealLead(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const raw = req.body?.dealLeadId;
      const dealLeadId = raw === null || raw === undefined || raw === "" ? null : String(raw);
      const app = await prisma.application.findUnique({ where: { id }, select: { id: true } });
      if (!app) {
        ResponseHelper.error(res, "Application not found", undefined, 404);
        return;
      }
      await setDealLead(id, dealLeadId);
      const [withLead] = await attachDealLeads([{ id }]);
      ResponseHelper.success(res, dealLeadId ? "Deal lead set" : "Deal lead cleared", withLead);
    } catch (error: any) {
      logger.error("setDealLead", { error: error.message });
      ResponseHelper.error(res, error.message || "Failed to set deal lead", undefined, 400);
    }
  }

  static async assignLeadAnalyst(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const analystUserId = req.body?.analystUserId;
      const actorId = (req as any).user?.id;

      if (!id || !analystUserId || !actorId) {
        ResponseHelper.error(res, "Application id, analystUserId, and authentication are required", undefined, 400);
        return;
      }

      const application = await ApplicationService.assignLeadAnalyst(id, analystUserId, actorId);

      const an = application.assignedAnalyst;
      if (an?.email) {
        void EmailNotificationService.sendLeadAnalystAssignedEmail({
          analystName: `${an.firstName} ${an.lastName}`.trim() || "Analyst",
          analystEmail: an.email,
          businessName: application.businessName,
          dealReference: application.dealReference ?? null
        });
      }

      ResponseHelper.success(res, "Lead analyst assigned", application);
    } catch (error: any) {
      logger.error("assignLeadAnalyst", { error: error.message });
      const msg = error.message || "Failed to assign analyst";
      let status = 400;
      if (
        msg.includes("Application not found") ||
        msg.includes("Analyst user not found") ||
        msg.includes("Actor not found")
      ) {
        status = 404;
      } else if (msg.includes("Only fund managers or executives")) {
        status = 403;
      }
      ResponseHelper.error(res, msg, undefined, status);
    }
  }

  static async rejectAtScreening(req: Request, res: Response): Promise<void> {
    try {
      const { ApplicationScoringService } = await import("../services/ApplicationScoringService");
      await ApplicationScoringService.rejectAtScreening(String(req.params.id), String(req.body?.reason || ""));
      ResponseHelper.success(res, "Application rejected at screening", { id: req.params.id });
    } catch (error: any) {
      const msg = error?.message || "Failed to reject application";
      ResponseHelper.error(res, msg, undefined, /not found/i.test(msg) ? 404 : 400);
    }
  }

  static async recordAnalystScreeningScore(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const score = req.body?.score;
      const actorId = (req as any).user?.id;

      if (!id || actorId == null) {
        ResponseHelper.error(res, "Application id and authentication are required", undefined, 400);
        return;
      }

      if (typeof score !== "number") {
        ResponseHelper.error(res, "score (number 0-100) is required", undefined, 400);
        return;
      }

      const application = await ApplicationService.recordAnalystScreeningScore(id, actorId, score, req.body?.checklist);
      ResponseHelper.success(res, "Screening score recorded", application);
    } catch (error: any) {
      logger.error("recordAnalystScreeningScore", { error: error.message });
      const msg = error.message || "Failed to record screening score";
      let status = 500;
      if (msg.includes("not found")) {
        status = 404;
      } else if (msg.includes("Only the assigned lead analyst")) {
        status = 403;
      } else if (
        msg.includes("Assign a lead analyst before") ||
        msg.includes("SCREENING stage") ||
        msg.includes("score must be a number")
      ) {
        status = 400;
      }
      ResponseHelper.error(res, msg, undefined, status);
    }
  }

  /**
   * RBZ Exchange Control approval upload: multipart/form-data, `:id` = application id, field `file`.
   * UAT: any authenticated user (Legal/Compliance role check disabled for testing).
   */
  static async uploadRbzExchangeControlDocument(req: Request, res: Response): Promise<void> {
    try {
      const id = String(req.params.id || "").trim();
      const file = req.file as Express.Multer.File | undefined;

      if (!id) {
        ResponseHelper.error(res, "Application ID is required", undefined, 400);
        return;
      }
      if (!file) {
        ResponseHelper.error(
          res,
          "file is required (multipart/form-data, field name: file)",
          undefined,
          400
        );
        return;
      }

      const { downloadURL } = await FirebaseStorageService.uploadApplicationDocument(
        file.buffer,
        file.originalname,
        id,
        RBZ_EXCHANGE_CONTROL_DOCUMENT_TYPE
      );

      const document = await ApplicationService.replaceRbzExchangeControlDocument(id, {
        fileName: file.originalname,
        fileUrl: downloadURL,
        fileSize: file.size
      });

      ResponseHelper.success(
        res,
        "RBZ Exchange Control document uploaded",
        {
          applicationId: id,
          document: {
            id: document.id,
            documentType: document.documentType,
            fileName: document.fileName,
            fileUrl: document.fileUrl,
            fileSize: document.fileSize
          }
        },
        201
      );
    } catch (error: any) {
      logger.error("Error uploading RBZ Exchange Control document", { error: error.message });
      const msg = error.message || "Failed to upload document";
      const notFound = msg.includes("Application not found");
      ResponseHelper.error(res, msg, undefined, notFound ? 404 : 500);
    }
  }

  static async updateStatutoryCompliance(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const kycVerified = req.body?.kycVerified;

      if (!id) {
        ResponseHelper.error(res, "Application ID is required", undefined, 400);
        return;
      }

      if (typeof kycVerified !== "boolean") {
        ResponseHelper.error(res, "kycVerified (boolean) is required", undefined, 400);
        return;
      }

      const application = await ApplicationService.updateStatutoryCompliance(id, kycVerified);
      ResponseHelper.success(res, "Statutory compliance updated", application);
    } catch (error: any) {
      logger.error("Error updating statutory compliance", { error: error.message });
      const msg = error.message || "Failed to update statutory compliance";
      const isValidation =
        msg.includes("RBZ Exchange Control") || msg.includes("Application not found");
      ResponseHelper.error(
        res,
        msg,
        undefined,
        isValidation ? (msg.includes("not found") ? 404 : 400) : 500
      );
    }
  }

  /** Portfolio deal collaboration — mirrors task `GET /api/tasks/:id/messages` shape. */
  static async getDealCollaborationMessages(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const userId = (req as any).user?.id;
      if (!id?.trim() || !userId) {
        return res.status(400).json({ success: false, message: "Application ID required" });
      }
      const messages = await DealCollaborationService.listMessages(id.trim(), userId);
      return res.status(200).json({
        success: true,
        messages,
        realtime: {
          subscribeEvent: "deal_collaboration_message",
          roomPattern: `deal:${id.trim()}`
        }
      });
    } catch (error: any) {
      return res.status(400).json({ success: false, message: error.message });
    }
  }

  /** JSON-only deal message (no attachments). Same persistence + Socket.IO as multipart `.../collaboration/comments`. */
  static async createDealCollaborationMessage(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const userId = (req as any).user?.id;
      const { content, mentionUserIds: rawMentions, visibleToApplicant } = req.body || {};
      const mentionUserIds = Array.isArray(rawMentions)
        ? rawMentions
        : rawMentions != null && rawMentions !== ""
          ? [String(rawMentions)]
          : [];

      if (!id?.trim() || !userId) {
        return res.status(400).json({ success: false, message: "Application ID required" });
      }

      const data = await DealCollaborationService.createMessage({
        applicationId: id.trim(),
        actorId: userId,
        content: String(content || ""),
        mentionUserIds,
        files: [],
        visibleToApplicant: visibleToApplicant === true || visibleToApplicant === "true"
      });

      return res.status(201).json({
        success: true,
        message: "Deal collaboration message sent successfully",
        data,
        realtime: {
          event: "deal_collaboration_message",
          room: `deal:${id.trim()}`,
          hint: "Subscribe via Socket.IO after emit join_deal { applicationId }"
        }
      });
    } catch (error: any) {
      return res.status(400).json({ success: false, message: error.message });
    }
  }

  /** Multipart deal comment with optional attachments (mirrors `POST /api/tasks/:id/comments`). */
  static async createDealCollaborationComment(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const userId = (req as any).user?.id;
      if (!id?.trim() || !userId) {
        return res.status(400).json({ success: false, message: "Application ID required" });
      }

      const mentionUserIds = Array.isArray(req.body.mentionUserIds)
        ? req.body.mentionUserIds
        : typeof req.body.mentionUserIds === "string"
          ? (() => {
              // multipart form: either a JSON array string or one raw user id per repeated field
              const raw = String(req.body.mentionUserIds).trim();
              if (!raw) return [];
              try {
                const parsed = JSON.parse(raw);
                return Array.isArray(parsed) ? parsed : [String(parsed)];
              } catch {
                return [raw];
              }
            })()
          : [];

      const comment = await DealCollaborationService.createMessage({
        applicationId: id.trim(),
        actorId: userId,
        content: req.body.content,
        mentionUserIds,
        files: Array.isArray(req.files) ? req.files : []
      });

      return res.status(201).json({
        success: true,
        message: "Deal collaboration comment created successfully",
        comment,
        realtime: {
          event: "deal_collaboration_message",
          room: `deal:${id.trim()}`
        }
      });
    } catch (error: any) {
      return res.status(400).json({ success: false, message: error.message });
    }
  }

  static async deleteDealCollaborationMessage(req: Request, res: Response): Promise<void> {
    try {
      const { id, msgId } = req.params;
      const userId = (req as any).user?.id;
      if (!id?.trim() || !msgId || !userId) {
        return res.status(400).json({ success: false, message: "Application ID and message ID required" });
      }

      const result = await DealCollaborationService.deleteMessage(id.trim(), msgId, userId);

      return res.status(200).json({
        success: true,
        message: "Deal collaboration message deleted successfully",
        result,
        realtime: {
          events: ["deal_collaboration_message", "deal_comment_deleted"],
          roomPattern: `deal:${id.trim()}`,
          hint: "Payload includes isDeleted: true; remove row from UI by id"
        }
      });
    } catch (error: any) {
      return res.status(400).json({ success: false, message: error.message });
    }
  }

  /** Single message row (mirrors `GET /api/tasks/:id/chats/:msgId`). */
  static async getDealCollaborationChatMessage(req: Request, res: Response): Promise<void> {
    try {
      const { id, msgId } = req.params;
      const userId = (req as any).user?.id;
      if (!id?.trim() || !msgId || !userId) {
        return res.status(400).json({ success: false, message: "Application ID and message ID required" });
      }
      const message = await DealCollaborationService.getChatMessage(id.trim(), msgId, userId);
      return res.status(200).json({ success: true, message });
    } catch (error: any) {
      return res.status(400).json({ success: false, message: error.message });
    }
  }

  static async getDealCollaborationMentionSuggestions(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const userId = (req as any).user?.id;
      const q = req.query.q as string | undefined;
      if (!id?.trim() || !userId) {
        return res.status(400).json({ success: false, message: "Application ID required" });
      }
      const users = await DealCollaborationService.getMentionSuggestions(id.trim(), userId, q);
      return res.status(200).json({ success: true, users });
    } catch (error: any) {
      return res.status(400).json({ success: false, message: error.message });
    }
  }

  /**
   * Email + AI shortlisting after create. Always run in the background — never await
   * from the HTTP create handler (applicant submit must stay fast).
   */
  private static async runPostCreateSideEffects(application: {
    id: string;
    applicantName: string;
    applicantEmail: string;
    businessName: string;
    currentStage: string;
    dealReference?: string | null;
  }): Promise<void> {
    try {
      await EmailNotificationService.sendApplicationReceivedEmail({
        applicantName: application.applicantName,
        applicantEmail: application.applicantEmail,
        businessName: application.businessName,
        applicationId: application.id,
        currentStage: application.currentStage,
        additionalInfo: { dealReference: application.dealReference || null },
      });
      logger.info("Application received email sent successfully", {
        applicationId: application.id,
        applicantEmail: application.applicantEmail,
      });
    } catch (emailError: any) {
      logger.error("Failed to send application received email", {
        applicationId: application.id,
        error: emailError?.message || String(emailError),
      });
    }

    logger.info("Application created - starting shortlisting pipeline (background)", {
      applicationId: application.id,
      businessName: application.businessName,
      applicantEmail: application.applicantEmail,
    });

    try {
      await ApplicationController.startShortlisting(application.id);
    } catch (shortlistingError: any) {
      logger.error("Failed to process shortlisting after creation", {
        applicationId: application.id,
        error: shortlistingError?.message || String(shortlistingError),
      });
    }
  }

  /**
   * Internal helper to start shortlisting asynchronously
   */
  private static async startShortlisting(applicationId: string): Promise<void> {
    try {
      const { ApplicationScoringService } = require('../services/ApplicationScoringService');

      logger.info("➡️ Initiating shortlisting pipeline", { applicationId });

      await ApplicationScoringService.processApplicationForShortlisting(applicationId);

      logger.info("✅ Shortlisting pipeline finished", { applicationId });
    } catch (error: any) {
      logger.error("❌ Shortlisting pipeline error", {
        applicationId,
        error: error.message
      });
      throw error;
    }
  }

  /**
   * Trigger shortlisting (PROTECTED - admin/fund manager access)
   */
  static async triggerShortlisting(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      if (!id) {
        ResponseHelper.error(res, "Application ID is required", undefined, 400);
        return;
      }

      const application = await ApplicationService.getApplicationById(id);

      if (!application) {
        ResponseHelper.error(res, "Application not found", undefined, 404);
        return;
      }

      if (application.currentStage !== "SCREENING_PENDING") {
        ResponseHelper.error(
          res,
          `Application is currently in ${application.currentStage}. Only applications in SCREENING_PENDING can be processed.`,
          undefined,
          400
        );
        return;
      }

      const { ApplicationScoringService } = require('../services/ApplicationScoringService');

      ApplicationScoringService.processApplicationForShortlisting(id)
        .then(() => {
          logger.info("Shortlisting completed", {
            applicationId: id,
            applicantEmail: application.applicantEmail
          });
        })
        .catch((error: any) => {
          logger.error("Shortlisting failed", {
            applicationId: id,
            error: error.message
          });
        });

      logger.info("Shortlisting triggered", {
        applicationId: id,
        requestedBy: (req as any).user?.id
      });

      ResponseHelper.success(res, "Shortlisting process started", { applicationId: id }, 202);
    } catch (error: any) {
      logger.error("Error triggering shortlisting", { error: error.message });
      ResponseHelper.error(res, `Failed to trigger shortlisting: ${error.message}`, undefined, 500);
    }
  }

  /**
   * Get all applications (PROTECTED - admin/fund manager access)
   */
  static async getAllApplications(req: Request, res: Response): Promise<void> {
    try {
      const {
        page: pageParam,
        limit: limitParam,
        stage,
        fundId,
        paginate: paginateParam,
        light: lightParam
      } = req.query;

      const paginationExplicit = typeof paginateParam !== 'undefined' || typeof pageParam !== 'undefined' || typeof limitParam !== 'undefined';
      const paginate = paginationExplicit ? paginateParam !== 'false' && paginateParam !== '0' : false;
      const light =
        lightParam === 'true' ||
        lightParam === '1' ||
        String(lightParam || '').toLowerCase() === 'yes';

      const page = paginate ? Number(pageParam ?? 1) : undefined;
      const limit = paginate ? Number(limitParam ?? 10) : undefined;

      const result = await ApplicationService.getAllApplications(
        page,
        limit,
        stage as string,
        fundId as string,
        paginate,
        light
      );

      logger.info("Applications retrieved successfully", {
        total: result.total,
        page: result.page,
        paginate,
        requestedBy: (req as any).user?.id
      });

      const appsWithLeads = await attachDealLeads(result.applications as any[]);
      ResponseHelper.success(res, "Applications retrieved successfully", { ...result, applications: appsWithLeads });
    } catch (error: any) {
      logger.error("Error getting applications", { error: error.message });
      ResponseHelper.error(res, `Failed to get applications: ${error.message}`, undefined, 500);
    }
  }

  /**
   * Delete application (PROTECTED - admin only)
   */
  static async deleteApplication(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;

      if (!id) {
        ResponseHelper.error(res, "Application ID is required", undefined, 400);
        return;
      }

      await ApplicationService.deleteApplication(id);

      logger.info("Application deleted successfully", {
        applicationId: id,
        deletedBy: (req as any).user?.id
      });

      ResponseHelper.success(res, "Application deleted successfully");
    } catch (error: any) {
      logger.error("Error deleting application", { error: error.message });
      ResponseHelper.error(res, `Failed to delete application: ${error.message}`, undefined, 500);
    }
  }

  /**
   * Get applications below threshold (PROTECTED - admin/fund manager access)
   * Returns both REJECTED and BELOW_THRESHOLD applications
   */
  static async getBelowThresholdApplications(req: Request, res: Response): Promise<void> {
    try {
      const page = req.query.page ? parseInt(req.query.page as string) : 1;
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 10;

      const result = await ApplicationService.getAllApplications(
        page,
        limit,
        ["REJECTED", "REJECTED_SCREENING", "AUTO_REJECTED", "BELOW_THRESHOLD"],
        undefined,
        true
      );

      logger.info("Below threshold applications retrieved", {
        count: result.applications.length,
        total: result.total,
        requestedBy: (req as any).user?.id
      });

      ResponseHelper.success(res, "Below threshold applications retrieved successfully", result);
    } catch (error: any) {
      logger.error("Error getting below threshold applications", { error: error.message });
      ResponseHelper.error(res, `Failed to get below threshold applications: ${error.message}`, undefined, 500);
    }
  }

}
