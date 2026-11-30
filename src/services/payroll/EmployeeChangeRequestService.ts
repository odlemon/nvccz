// @ts-nocheck
import { prisma } from "../../utils/database";
import { isPrivilegedCheckerUserId } from "./payrollAccessHelpers";

export const SENSITIVE_EMPLOYEE_FIELDS = [
  "basicSalary",
  "salarySplitUsdPct",
  "salarySplitZigPct",
  "bankName",
  "branchCode",
  "accountNumber",
  "contractEffectiveDate",
  "departmentCode",
] as const;

/** Contact details an employee may ask to change about themselves (UAT PAY-PAY-009). */
export const CONTACT_SELF_SERVICE_FIELDS = ["mobileNumber", "email", "address"] as const;
export const CONTACT_CHANGE_TYPE = "CONTACT_DETAILS";
const USER_CONTACT_FIELDS = new Set(["mobileNumber", "email"]);

export function validateContactPayload(payload: Record<string, unknown>): string | null {
  for (const [key, raw] of Object.entries(payload)) {
    const value = String(raw ?? "").trim();
    if (!value) return `Enter the new ${key === "mobileNumber" ? "mobile number" : key}.`;
    if (key === "mobileNumber" && !/^\+?[0-9 ()-]{7,20}$/.test(value)) return "Enter a valid mobile number (digits, optionally starting with +).";
    if (key === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return "Enter a valid email address.";
    if (key === "address" && value.length > 500) return "The address must be 500 characters or fewer.";
  }
  return null;
}

export type SensitiveField = (typeof SENSITIVE_EMPLOYEE_FIELDS)[number];

export class EmployeeChangeRequestService {
  static async submitChangeRequest(
    employeeId: string,
    makerUserId: string,
    changeType: string,
    payload: Record<string, unknown>,
    reason?: string
  ) {
    const employee = await prisma.employee.findUnique({ where: { id: employeeId } });
    if (!employee) throw new Error("Employee not found");

    const pending = await prisma.employeeChangeRequest.findFirst({
      where: { employeeId, status: "PENDING" },
    });
    if (pending) {
      throw new Error("Employee already has a pending change request");
    }

    return prisma.employeeChangeRequest.create({
      data: {
        employeeId,
        changeType,
        payload: reason ? { ...payload, _reason: reason } : payload,
        status: "PENDING",
        makerUserId,
      },
      include: {
        maker: { select: { id: true, firstName: true, lastName: true, email: true } },
        employee: { select: { id: true, employeeNumber: true } },
      },
    });
  }

  static async listForEmployee(employeeId: string, status?: string) {
    return prisma.employeeChangeRequest.findMany({
      where: {
        employeeId,
        ...(status ? { status } : {}),
      },
      orderBy: { submittedAt: "desc" },
      include: {
        maker: { select: { id: true, firstName: true, lastName: true } },
        checker: { select: { id: true, firstName: true, lastName: true } },
      },
    });
  }

  static async approve(requestId: string, checkerUserId: string) {
    const req = await prisma.employeeChangeRequest.findUnique({
      where: { id: requestId },
      include: { employee: true },
    });
    if (!req) throw new Error("Change request not found");
    if (req.status !== "PENDING") throw new Error("Change request is not pending");
    if (req.makerUserId === checkerUserId) {
      const bypass = await isPrivilegedCheckerUserId(checkerUserId);
      if (!bypass) throw new Error("Checker must be different from maker");
    }

    const payload = { ...(req.payload as Record<string, unknown>) };
    delete payload._reason;
    const updateData: Record<string, unknown> = {};
    if (req.changeType === CONTACT_CHANGE_TYPE) {
      const problem = validateContactPayload(payload);
      if (problem) throw new Error(problem);
      const userData: Record<string, unknown> = {};
      for (const key of Object.keys(payload)) {
        if (!(CONTACT_SELF_SERVICE_FIELDS as readonly string[]).includes(key)) throw new Error(`A contact change request cannot change ${key}.`);
        const value = String(payload[key]).trim();
        if (key === "email") {
          const normalised = value.toLowerCase();
          const clash = await prisma.user.findFirst({ where: { email: normalised, id: { not: req.employee.userId } }, select: { id: true } });
          if (clash) throw new Error("That email address is already used by another user.");
          userData.email = normalised;
        } else if (USER_CONTACT_FIELDS.has(key)) userData[key] = value;
        else updateData[key] = value;
      }
      const [updatedEmployee] = await prisma.$transaction([
        prisma.employee.update({ where: { id: req.employeeId }, data: { ...updateData, updatedAt: new Date() } }),
        ...(Object.keys(userData).length ? [prisma.user.update({ where: { id: req.employee.userId }, data: userData })] : []),
        prisma.employeeChangeRequest.update({ where: { id: requestId }, data: { status: "APPROVED", checkerUserId, resolvedAt: new Date() } }),
      ]);
      return { request: req, employee: updatedEmployee };
    }
    for (const key of Object.keys(payload)) {
      if (key === "contractEffectiveDate" && payload[key]) {
        updateData.contractEffectiveDate = new Date(String(payload[key]));
      } else if (["basicSalary", "salarySplitUsdPct", "salarySplitZigPct"].includes(key)) {
        updateData[key] = payload[key];
      } else {
        updateData[key] = payload[key];
      }
    }

    const [updatedEmployee] = await prisma.$transaction([
      prisma.employee.update({
        where: { id: req.employeeId },
        data: updateData,
      }),
      prisma.employeeChangeRequest.update({
        where: { id: requestId },
        data: {
          status: "APPROVED",
          checkerUserId,
          resolvedAt: new Date(),
        },
      }),
    ]);

    return { request: req, employee: updatedEmployee };
  }

  static async reject(requestId: string, checkerUserId: string, reason?: string) {
    const req = await prisma.employeeChangeRequest.findUnique({ where: { id: requestId } });
    if (!req) throw new Error("Change request not found");
    if (req.status !== "PENDING") throw new Error("Change request is not pending");
    if (req.makerUserId === checkerUserId) {
      const bypass = await isPrivilegedCheckerUserId(checkerUserId);
      if (!bypass) throw new Error("Checker must be different from maker");
    }

    return prisma.employeeChangeRequest.update({
      where: { id: requestId },
      data: {
        status: "REJECTED",
        checkerUserId,
        rejectionReason: reason || null,
        resolvedAt: new Date(),
      },
    });
  }

  static async hasPendingForEmployees(employeeIds: string[]): Promise<boolean> {
    if (!employeeIds.length) return false;
    const count = await prisma.employeeChangeRequest.count({
      // A pending contact-detail request (mobile, email, address) does not change pay, so it
      // must not hold up a payroll run.
      where: { employeeId: { in: employeeIds }, status: "PENDING", changeType: { not: CONTACT_CHANGE_TYPE } },
    });
    return count > 0;
  }

  static filterSensitivePayload(body: Record<string, unknown>) {
    const sensitive: Record<string, unknown> = {};
    const direct: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body)) {
      if ((SENSITIVE_EMPLOYEE_FIELDS as readonly string[]).includes(k)) {
        sensitive[k] = v;
      } else {
        direct[k] = v;
      }
    }
    return { sensitive, direct };
  }
}
