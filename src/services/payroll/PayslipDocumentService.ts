// @ts-nocheck
import { createHash } from "crypto";
import { prisma } from "../../utils/database";
import { buildPayslipPdfBuffer, safePayslipPdfFileBaseName } from "../../utils/payslipPdf";
import { loadCapitalCallAccountingLetterhead } from "../../utils/capitalCallAccountingLetterhead";
import { remoteUploadService } from "../RemoteUploadService";
import { runCached } from "./payrollRunCache";

/**
 * The date printed as "Payment date" on a payslip: the pay date of the run's pay-calendar
 * period when it has one (e.g. 27 Nov), otherwise the run's period end date.
 */
export async function payslipPaymentDateLabel(run: { calendarPeriodId?: string | null; endDate: Date | string }): Promise<string> {
  if (run.calendarPeriodId) {
    const rows = await prisma
      .$queryRawUnsafe<Array<{ pay_date: Date | null }>>(
        "SELECT pay_date FROM payroll_calendar_periods WHERE id = ? LIMIT 1",
        run.calendarPeriodId
      )
      .catch(() => []);
    if (rows[0]?.pay_date) return new Date(rows[0].pay_date).toISOString().slice(0, 10);
  }
  return new Date(run.endDate).toISOString().slice(0, 10);
}

export class PayslipDocumentService {
  static sha256(buffer: Buffer): string {
    return createHash("sha256").update(buffer).digest("hex");
  }

  static async buildPdfForPayslip(employeeId: string, payrollRunId: string): Promise<Buffer> {
    const payslip = await prisma.payslip.findUnique({
      where: { employeeId_payrollRunId: { employeeId, payrollRunId } },
      include: {
        employee: {
          include: {
            user: { select: { firstName: true, lastName: true, email: true } },
            currency: true,
          },
        },
        payrollRun: true,
        currency: true,
      },
    });
    if (!payslip) throw new Error("Payslip not found");

    const employeePayroll = await prisma.employeePayroll.findFirst({
      where: { payrollRunId, employeeId },
      include: {
        allowances: { include: { allowanceType: true } },
        deductions: { include: { deductionType: true, currency: true } },
        legs: true,
      },
    });

    // Same letterhead (and logo download) for every payslip in a processing run: loaded once per run (NFR-003).
    const letterhead = await runCached("payslip:letterhead", () => loadCapitalCallAccountingLetterhead().catch(() => null));
    const employeeName = `${payslip.employee.user.firstName} ${payslip.employee.user.lastName}`;
    const ccy = employeePayroll?.legs?.length
      ? "USD"
      : String(payslip.currency?.code || payslip.currency?.symbol || "USD").toUpperCase();
    const paymentDateLabel = await runCached(`payslip:payDate:${payrollRunId}`, () => payslipPaymentDateLabel(payslip.payrollRun));

    const allowances =
      employeePayroll?.allowances?.map((a) => ({
        name: a.allowanceType?.name || "Allowance",
        amount: Number(a.amount || 0),
      })) || [];

    // The catalogue code is AIDSLEVY (no underscore); accept both spellings so the AIDS row is not listed twice.
    // A statutory line is recognised by catalogue code or by its name ("AIDS Levy" has a space, the code AIDSLEVY does not).
    const isStatutoryDeduction = (d) => /^(PAYE|NSSA|AIDS_?LEVY|SDL)(?:\b|_)/i.test(String(d.deductionType?.code || "")) || /^(PAYE|NSSA|AIDS\s*LEVY|SDL)\b/i.test(String(d.deductionType?.name || ""));
    const deductions = (employeePayroll?.deductions || [])
      // A prior-period PAYE correction is a labelled line of its own, not the leg's PAYE.
      .filter((d) => String(d.deductionType?.code || "").toUpperCase() === "PAYE_CORRECTION" || !isStatutoryDeduction(d))
      .map((d) => ({
        name: d.deductionType?.name || "Deduction",
        amount: Number(d.amount || 0),
        currencyCode: String(d.currency?.code || ccy).toUpperCase(),
      }));
    const currencyLegs = (employeePayroll?.legs || []).map((leg) => ({
      currencyCode: String(leg.currencyCode || "USD").toUpperCase(),
      grossPay: Number(leg.grossPay || 0),
      totalDeductions: Number(leg.totalDeductions || 0),
      netPay: Number(leg.netPay || 0),
    }));
    deductions.push(...(employeePayroll?.legs || []).flatMap((leg) => [
      { name: `PAYE (${leg.currencyCode})`, amount: Number(leg.payeAmount || 0), currencyCode: String(leg.currencyCode).toUpperCase() },
      { name: `AIDS Levy (${leg.currencyCode})`, amount: Number(leg.aidsLevyAmount || 0), currencyCode: String(leg.currencyCode).toUpperCase() },
      { name: `NSSA (${leg.currencyCode})`, amount: Number(leg.nssaAmount || 0), currencyCode: String(leg.currencyCode).toUpperCase() },
    ]));
    const employerContributions = (employeePayroll?.legs || []).flatMap((leg) => [
      { name: `Employer NSSA (${leg.currencyCode})`, amount: Number(leg.nssaAmount || 0), currencyCode: String(leg.currencyCode).toUpperCase() },
      { name: `Employer SDL (${leg.currencyCode})`, amount: Number(leg.sdlAmount || 0), currencyCode: String(leg.currencyCode).toUpperCase() },
    ]);

    return buildPayslipPdfBuffer({
      payslipNumber: payslip.id,
      payPeriod: String(payslip.payrollRun.payPeriod || ""),
      paymentDateLabel,
      currencyCode: ccy,
      employeeName,
      employeeNumber: payslip.employee.employeeNumber || null,
      employeeEmail: payslip.employee.user.email || null,
      bankName: payslip.employee.bankName || null,
      bankAccountNumber: payslip.employee.accountNumber || null,
      bankBranchCode: payslip.employee.branchCode || null,
      grossPay: Number(payslip.grossPay || 0),
      totalDeductions: Number(payslip.totalDeductions || 0),
      netPay: Number(payslip.netPay || 0),
      // The run's own basic (UAT PAY-SAL-002), not today's salary, so old payslips stay true.
      basicSalary: employeePayroll?.basicSalary != null ? Number(employeePayroll.basicSalary) : payslip.employee.basicSalary ? Number(payslip.employee.basicSalary) : null,
      allowances,
      deductions,
      employerContributions,
      currencyLegs,
      letterhead,
      calculationNotes: await PayslipDocumentService.calculationNotes(payslip.payrollRunId, payslip.employeeId),
    });
  }

  /** Notes stored when the run was processed (payroll_calc_details), for the payslip. */
  static async calculationNotes(payrollRunId: string, employeeId: string): Promise<string[]> {
    const rows: any[] = await prisma.$queryRawUnsafe(
      "SELECT detail FROM payroll_calc_details WHERE payroll_run_id = ? AND employee_id = ? LIMIT 1", payrollRunId, employeeId,
    ).catch(() => []);
    if (!rows.length) return [];
    const d = typeof rows[0].detail === "string" ? JSON.parse(rows[0].detail) : rows[0].detail;
    const notes: string[] = [...(d?.notes || [])];
    for (const l of d?.loans || []) {
      notes.push(`${l.type === "ADVANCE" ? "Advance" : "Loan"} ${l.reference || ""}: balance ${l.opening} less ${l.recovered} recovered = ${l.closing} outstanding.`.replace("  ", " "));
    }
    return notes;
  }

  static async generateAndStore(employeeId: string, payrollRunId: string) {
    const payslip = await prisma.payslip.findUnique({
      where: { employeeId_payrollRunId: { employeeId, payrollRunId } },
    });
    if (!payslip) throw new Error("Payslip record not found");

    const pdfBuffer = await this.buildPdfForPayslip(employeeId, payrollRunId);
    const sha256 = this.sha256(pdfBuffer);

    const employee = await prisma.employee.findUnique({
      where: { id: employeeId },
      include: { user: true },
    });
    const payrollRun = await prisma.payrollRun.findUnique({ where: { id: payrollRunId } });
    const employeeName = employee?.user
      ? `${employee.user.firstName} ${employee.user.lastName}`
      : "employee";
    const pdfFilename = `Payslip-${safePayslipPdfFileBaseName(employeeName)}-${safePayslipPdfFileBaseName(
      String(payrollRun?.payPeriod || "period")
    )}.pdf`;

    let storagePath: string | null = null;
    let fileUrl: string | null = null;

    const upload = await remoteUploadService.uploadFiles(
      {
        buffer: pdfBuffer,
        originalname: pdfFilename,
        mimetype: "application/pdf",
      },
      "payroll-payslips"
    );

    if (upload.success && upload.files?.[0]) {
      storagePath = upload.files[0].filename || null;
      fileUrl = upload.files[0].url || null;
    }

    const updated = await prisma.payslip.update({
      where: { id: payslip.id },
      data: {
        sha256Checksum: sha256,
        storagePath,
        fileUrl,
        pdfPath: fileUrl || storagePath,
        isGenerated: true,
        generatedAt: new Date(),
      },
    });

    return { payslipId: updated.id, sha256, fileUrl };
  }

  static async verify(payslipId: string) {
    const payslip = await prisma.payslip.findUnique({ where: { id: payslipId } });
    if (!payslip?.sha256Checksum) {
      return { valid: false, sha256: null };
    }
    return { valid: true, sha256: payslip.sha256Checksum };
  }

  static async getPdfBuffer(payslipId: string): Promise<Buffer> {
    const payslip = await prisma.payslip.findUnique({ where: { id: payslipId } });
    if (!payslip) throw new Error("Payslip not found");

    if (payslip.storagePath || payslip.fileUrl) {
      const path = payslip.storagePath || payslip.fileUrl!;
      try {
        const downloaded = await remoteUploadService.downloadFile(path);
        if (downloaded?.length) return downloaded;
      } catch {
        // regenerate below
      }
    }

    return this.buildPdfForPayslip(payslip.employeeId, payslip.payrollRunId);
  }
}
