import { prisma } from "../../utils/database";
import { EmployeeChangeRequestService } from "./EmployeeChangeRequestService";
import { isPrivilegedCheckerUserId } from "./payrollAccessHelpers";

export class PayrollRunApprovalService {
  static async submitForApproval(payrollRunId: string, makerUserId: string) {
    const run = await prisma.payrollRun.findUnique({ where: { id: payrollRunId } });
    if (!run) throw new Error("Payroll run not found");
    if (run.status !== "DRAFT") {
      throw new Error("Only DRAFT payroll runs can be submitted for approval");
    }

    const employeeIds = (
      await prisma.employee.findMany({
        where: {
          isActive: true,
          terminated: false,
          lifecycleStatus: { in: ["ACTIVE"] },
        },
        select: { id: true },
      })
    ).map((e) => e.id);

    const hasPending = await EmployeeChangeRequestService.hasPendingForEmployees(employeeIds);
    if (hasPending) {
      throw new Error("Cannot submit: one or more employees have pending change requests");
    }

    return prisma.payrollRun.update({
      where: { id: payrollRunId },
      data: {
        status: "PENDING_APPROVAL",
        approvalStatus: "PENDING",
        submittedById: makerUserId,
        submittedForApprovalAt: new Date(),
        processError: null,
      },
    });
  }

  static async approve(payrollRunId: string, checkerUserId: string) {
    const run = await prisma.payrollRun.findUnique({ where: { id: payrollRunId } });
    if (!run) throw new Error("Payroll run not found");
    if (run.status !== "PENDING_APPROVAL" || run.approvalStatus !== "PENDING") {
      throw new Error("Payroll run is not pending approval");
    }
    // Segregation of duties is absolute for approval (UAT PAY-RUN-006): the person who
    // prepared or submitted the run can never approve it, whatever their role.
    if (run.submittedById === checkerUserId || run.createdById === checkerUserId) {
      throw new Error("You prepared or submitted this payroll run, so it needs an independent approver.");
    }

    return prisma.payrollRun.update({
      where: { id: payrollRunId },
      data: {
        status: "APPROVED",
        approvalStatus: "APPROVED",
        approvedById: checkerUserId,
        approvedAt: new Date(),
      },
    });
  }

  static async reject(payrollRunId: string, checkerUserId: string, reason?: string) {
    const run = await prisma.payrollRun.findUnique({ where: { id: payrollRunId } });
    if (!run) throw new Error("Payroll run not found");
    // An approved run that has not posted can be sent back too (UAT PAY-BNK-015): when its
    // inputs change after approval, the checker must be able to return it to the maker.
    const approvedNotPosted = ["APPROVED", "FAILED"].includes(String(run.status)) && run.approvalStatus === "APPROVED" && !run.journalEntryId;
    if (run.status !== "PENDING_APPROVAL" && !approvedNotPosted) {
      throw new Error("Payroll run is not pending approval, and an approved run can only be sent back before it is processed");
    }
    if (run.submittedById === checkerUserId) {
      const bypass = await isPrivilegedCheckerUserId(checkerUserId);
      if (!bypass) throw new Error("Checker must be different from submitter");
    }

    return prisma.payrollRun.update({
      where: { id: payrollRunId },
      data: {
        status: "DRAFT",
        approvalStatus: "REJECTED",
        approvedById: checkerUserId,
        approvedAt: new Date(),
        processError: reason || "Rejected by checker",
      },
    });
  }

  static assertCanProcess(run: { status: string; approvalStatus: string; journalEntryId?: string | null }) {
    if (["COMPLETED", "PAID", "PROCESSING"].includes(run.status)) {
      throw new Error(
        run.status === "PROCESSING"
          ? "This payroll run is already being processed."
          : "This payroll run has already been processed and finalised, so it cannot be processed again."
      );
    }
    // A FAILED run posted nothing (processing stops before the journal) and keeps its
    // approval, so once the cause is fixed it can be processed again instead of being stuck.
    const retryableFailure = run.status === "FAILED" && run.approvalStatus === "APPROVED" && !run.journalEntryId;
    if (!retryableFailure && (run.status !== "APPROVED" || run.approvalStatus !== "APPROVED")) {
      throw new Error(
        "Payroll run must be approved before processing. Submit for approval and have a checker approve first."
      );
    }
  }
}
