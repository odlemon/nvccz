// @ts-nocheck
import { prisma } from "../utils/database";
import { remoteUploadService } from "./RemoteUploadService";

export class PortfolioCompanyDocumentService {
  static async list(companyId: string, folder?: string) {
    const company = await prisma.portfolioCompany.findUnique({ where: { id: companyId }, select: { id: true } });
    if (!company) throw new Error("Portfolio company not found");
    const [documents, requests] = await Promise.all([
      prisma.portfolioCompanyDocument.findMany({ where: { portfolioCompanyId: companyId, ...(folder ? { folder } : {}) }, orderBy: { createdAt: "desc" } }),
      prisma.portfolioCompanyDocumentRequest.findMany({ where: { portfolioCompanyId: companyId, ...(folder ? { folder } : {}) }, orderBy: { createdAt: "desc" } }),
    ]);
    return { documents, requests, folders: [...new Set(documents.map((row) => row.folder).concat(requests.map((row) => row.folder)))].sort() };
  }

  static async upload(companyId: string, userId: string, file: Express.Multer.File, folder: string) {
    const company = await prisma.portfolioCompany.findUnique({ where: { id: companyId }, select: { id: true, name: true } });
    if (!company) throw new Error("Portfolio company not found");
    if (!file?.buffer || !file.originalname) throw new Error("A document file is required");
    if (!folder.trim()) throw new Error("A document folder is required");
    const originalName = file.originalname.replace(/[\\/]/g, "_").slice(0, 512);
    const upload = await remoteUploadService.uploadSingleFile({ ...file, originalname: `${company.id}_${Date.now()}_${originalName}` }, "application-documents");
    const document = await prisma.portfolioCompanyDocument.create({ data: {
      portfolioCompanyId: companyId, folder: folder.trim().slice(0, 191), name: originalName,
      originalName, mimeType: file.mimetype || "application/octet-stream", size: file.size,
      storagePath: upload.filePath, url: upload.downloadURL, uploadedById: userId,
    } });
    await prisma.auditLog.create({ data: { userId, action: "PORTFOLIO_COMPANY_DOCUMENT_UPLOADED", entityType: "PortfolioCompany", entityId: companyId, newValues: { documentName: originalName, folder: folder.trim() } } });
    return document;
  }

  static async request(companyId: string, userId: string, input: { title: string; folder: string; dueDate?: string }) {
    const company = await prisma.portfolioCompany.findUnique({ where: { id: companyId }, select: { id: true } });
    if (!company) throw new Error("Portfolio company not found");
    const title = String(input.title || "").trim();
    const folder = String(input.folder || "").trim();
    if (!title || !folder) throw new Error("Document name and folder are required");
    const dueDate = input.dueDate ? new Date(input.dueDate) : null;
    if (dueDate && Number.isNaN(dueDate.getTime())) throw new Error("Due date is invalid");
    const request = await prisma.portfolioCompanyDocumentRequest.create({ data: { portfolioCompanyId: companyId, title: title.slice(0, 512), folder: folder.slice(0, 191), dueDate, requestedById: userId } });
    await prisma.auditLog.create({ data: { userId, action: "PORTFOLIO_COMPANY_DOCUMENT_REQUESTED", entityType: "PortfolioCompany", entityId: companyId, newValues: { documentName: title, folder, dueDate } } });
    return request;
  }

  static async getFile(companyId: string, documentId: string) {
    const document = await prisma.portfolioCompanyDocument.findFirst({ where: { id: documentId, portfolioCompanyId: companyId } });
    if (!document) throw new Error("Portfolio company document not found");
    return { document, buffer: await remoteUploadService.downloadFile(document.storagePath) };
  }

  static async activity(companyId: string) {
    const company = await prisma.portfolioCompany.findUnique({ where: { id: companyId }, select: { id: true } });
    if (!company) throw new Error("Portfolio company not found");
    return prisma.auditLog.findMany({ where: { entityType: "PortfolioCompany", entityId: companyId }, include: { user: { select: { firstName: true, lastName: true, email: true } } }, orderBy: { createdAt: "desc" }, take: 100 });
  }

  static async logEdit(companyId: string, userId: string, fields: string[]) {
    return prisma.auditLog.create({ data: { userId, action: "PORTFOLIO_COMPANY_UPDATED", entityType: "PortfolioCompany", entityId: companyId, newValues: { updatedFields: fields } } });
  }
}
