jest.mock("../utils/database", () => ({
  prisma: {
    performanceDocument: { findUnique: jest.fn(), update: jest.fn() },
    performanceDocumentEvent: { findFirst: jest.fn(), create: jest.fn() }
  }
}));
jest.mock("../services/AuditService", () => ({ __esModule: true, default: { log: jest.fn() } }));
import { prisma } from "../utils/database";
import { PerformanceVaultService } from "../services/PerformanceVaultService";
import { PerformanceDocumentService } from "../services/PerformanceDocumentService";

const doc = { id: "d1", status: "in_review", ownerId: "owner", uploadedById: null, retentionClass: "7_years" };
describe("vault separation of duties (D61)", () => {
  beforeEach(() => { (prisma.performanceDocument.findUnique as jest.Mock).mockResolvedValue(doc); (prisma.performanceDocumentEvent.findFirst as jest.Mock).mockResolvedValue({ actorId: "submitter" }); });
  it.each([["submitter"], ["owner"]])("refuses %s even as administrator", async (who) => {
    await expect(PerformanceVaultService.transition("d1", "approved", null, { id: who }, true)).rejects.toMatchObject({ statusCode: 403 });
    expect(prisma.performanceDocument.update).not.toHaveBeenCalled();
  });
  it("lets a different user approve", async () => {
    (prisma.performanceDocument.update as jest.Mock).mockResolvedValue({ id: "d1" });
    jest.spyOn(PerformanceVaultService, "get").mockResolvedValue({ id: "d1", status: "approved" } as any);
    const r: any = await PerformanceVaultService.transition("d1", "approved", null, { id: "other" }, false);
    expect(r.status).toBe("approved");
    expect(prisma.performanceDocument.update).toHaveBeenCalled();
  });
});

describe("an approved document is not renamed", () => {
  beforeEach(() => { (prisma.performanceDocument.findUnique as jest.Mock).mockResolvedValue({ ...doc, status: "approved" }); });
  it("refuses it on the vault route and on the older document route", async () => {
    await expect(PerformanceVaultService.updateMeta("d1", { name: "New name" }, { id: "other" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(PerformanceDocumentService.updatePerformanceDocument("d1", { name: "New name" })).rejects.toThrow(/cannot be edited/);
    expect(prisma.performanceDocument.update).not.toHaveBeenCalled();
  });
});

describe("the older document route cannot approve", () => {
  it("refuses a status change on a draft", async () => {
    (prisma.performanceDocument.update as jest.Mock).mockClear();
    (prisma.performanceDocument.findUnique as jest.Mock).mockResolvedValue({ ...doc, status: "draft" });
    await expect(PerformanceDocumentService.updatePerformanceDocument("d1", { status: "approved" })).rejects.toThrow(/submit and approval/);
    expect(prisma.performanceDocument.update).not.toHaveBeenCalled();
  });
});
