// @ts-nocheck
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { ContractError } from "./PerformanceContractLifecycleService";

const PNG = /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/;
const MAX_CHARS = 400000; // about 300 KB of image

const rowOf = async (userId: string) =>
  (await prisma.$queryRawUnsafe("SELECT image, updated_at AS updatedAt FROM performance_user_signatures WHERE user_id = ?", userId))[0] || null;

/** Signatures are personal: a person can only read, set or remove their own. Documents get them per signed contract. */
export class PerformanceSignatureService {
  static async mine(userId: string) {
    const r = await rowOf(userId);
    return { image: r?.image || null, updatedAt: r?.updatedAt || null };
  }

  static async save(userId: string, image: any) {
    const s = String(image || "");
    if (!PNG.test(s)) throw new ContractError("Upload or draw a signature image (PNG).");
    if (s.length > MAX_CHARS) throw new ContractError("That signature image is too large. Use a smaller one.");
    await prisma.$executeRawUnsafe(
      "INSERT INTO performance_user_signatures (user_id, image, updated_at) VALUES (?, ?, NOW(3)) ON DUPLICATE KEY UPDATE image = VALUES(image), updated_at = NOW(3)",
      userId, s);
    await AuditService.log({ userId, action: "UPDATE", entityType: "PerformanceSignature", entityId: userId, newValues: { set: true } });
    return PerformanceSignatureService.mine(userId);
  }

  static async remove(userId: string) {
    await prisma.$executeRawUnsafe("DELETE FROM performance_user_signatures WHERE user_id = ?", userId);
    await AuditService.log({ userId, action: "DELETE", entityType: "PerformanceSignature", entityId: userId, newValues: { set: false } });
    return { image: null, updatedAt: null };
  }

  /** Who has signed the current version of a contract, with their signature image where they have set one. */
  static async forContract(contractId: string) {
    const c = await prisma.performanceContract.findUnique({ where: { id: contractId } });
    if (!c) throw new ContractError("Contract not found.", 404);
    const sigs = await prisma.performanceContractSignature.findMany({ where: { contractId, versionNo: c.versionNo }, orderBy: { signedAt: "asc" } });
    const users = await prisma.user.findMany({ where: { id: { in: sigs.map((s) => s.userId) } }, select: { id: true, firstName: true, lastName: true, email: true } });
    return Promise.all(sigs.map(async (s) => {
      const u = users.find((x) => x.id === s.userId);
      return {
        role: s.role,
        name: u ? [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email : "",
        signedAt: s.signedAt,
        image: (await rowOf(s.userId))?.image || null
      };
    }));
  }
}
