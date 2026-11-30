// @ts-nocheck
/**
 * Payroll V6 — create an employee and the user account behind it, together.
 *
 * `Employee.userId` is required and unique: an employee IS a user account with
 * payroll data attached. The module's "Add employee" form collects a person's
 * details and has no user id to give, so `POST /payroll/employees` could never
 * be driven from it — the control looked live and could not work.
 *
 * This provisions both rows in one transaction. The user is created with a
 * random password they can never guess; onboarding is expected to run the
 * normal password-reset flow, and no password is ever accepted from or returned
 * to the caller.
 *
 * Guarded by payroll.employees.manage on the route.
 */
import type { Request, Response } from "express"
import bcrypt from "bcryptjs"
import { randomBytes } from "crypto"
import { prisma } from "../utils/database"
import { PayrollAuditService } from "../services/payroll/PayrollAuditService"
import { resolveEmployeePictureUrl } from "../services/payrollEmployeePictureUpload"
import { UserService } from "../services/UserService"
import { resolvePayrollUsdZigRate } from "../services/payroll/PayrollFxService"

// The same rate payroll processing uses (stored ask rate, then live ask quote), so the
// salary preview and the ZiG allocation check agree with the run (UAT PAY-FX-002).
const payrollUsdZigRate = () => resolvePayrollUsdZigRate().then((rate) => Number(rate.toString()))
import { userHasEffectivePermission } from "../config/cfoModulePermissions"

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function isPrivilegedRole(role: any): boolean {
  const name = String(role?.name ?? "").trim().toLowerCase().replace(/[_-]+/g, " ")
  if (["admin", "administrator", "super admin", "super administrator", "system administrator", "platform admin"].includes(name)) return true
  const permissions = role?.permissions
  const tokens = Array.isArray(permissions)
    ? permissions.map((permission: any) => String(permission).toLowerCase())
    : permissions && typeof permissions === "object"
      ? Object.entries(permissions).filter(([, enabled]) => enabled === true).map(([permission]) => permission.toLowerCase())
      : [String(permissions ?? "").toLowerCase()]
  return tokens.some((permission) => {
    const normalized = permission.replace(/[^a-z]/g, "")
    return normalized.includes("manageusers") || normalized.includes("usersmanage") ||
      normalized.includes("manageroles") || normalized.includes("rolesmanage") || normalized.includes("rbacmanage")
  })
}

function normaliseDepartmentName(value: unknown): string {
  return String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ")
}

function roleBelongsToDepartment(role: any, department: any): boolean {
  const roleDepartment = normaliseDepartmentName(role?.department)
  if (!roleDepartment || ["general", "all", "all departments", "company wide"].includes(roleDepartment)) return true
  return roleDepartment === normaliseDepartmentName(department?.name)
}

function credentialEmailFailure(error?: unknown): string {
  const errorText = error instanceof Error ? error.message : String(error ?? '')
  const knownConfigurationKeys = [
    'MAIL_PROVIDER',
    'ZEPTO_SMTP_KEY',
    'BREVO_SMTP_USER',
    'BREVO_SMTP_KEY',
    'EMAIL_FROM_ADDRESS',
    'BREVO_SMTP_PORT',
  ]
  const missing = knownConfigurationKeys.filter((name) => errorText.includes(name))
  if (missing.length) {
    return `Credential email was not sent. Backend email configuration needs attention: ${missing.join(', ')}.`
  }
  if (String(process.env.MAIL_REDIRECT_ENFORCE || '').toLowerCase() === 'true') {
    return 'Credential email was held or redirected by outbound-mail safety controls and was not delivered to the employee.'
  }
  return 'Credential email was not accepted for the employee. Check the backend email provider configuration and retry the invitation.'
}

async function nextEmployeeNumber(tx: any): Promise<string> {
  const employees = await tx.employee.findMany({ select: { employeeNumber: true } })
  const max = employees.reduce((value: number, employee: any) => {
    const match = /^EMP(\d+)$/i.exec(String(employee.employeeNumber ?? "").trim())
    return match ? Math.max(value, Number(match[1])) : value
  }, 0)
  return `EMP${String(max + 1).padStart(3, "0")}`
}

export class PayrollEmployeeProvisionController {
  static async getOnboardingOptions(_req: Request, res: Response) {
    try {
      const [departments, roles, usdZigRate] = await Promise.all([
        prisma.department.findMany({
          where: { isActive: true },
          select: { id: true, name: true, branch: true },
          orderBy: { name: "asc" },
        }),
        prisma.role.findMany({
          select: { id: true, name: true, code: true, department: true, permissions: true },
          orderBy: { name: "asc" },
        }),
        payrollUsdZigRate().catch(() => null),
      ])
      return res.json({
        success: true,
        data: {
          departments,
          // The UI only needs labels and identifiers; do not expose the role permission matrix here.
          roles: roles
            .filter((role) => !isPrivilegedRole(role))
            .map(({ id, name, code, department }) => ({ id, name, code, department })),
          // Preview only. Payroll stores the USD-equivalent base and split fractions;
          // the actual ZiG amount is calculated from the payroll run's rate snapshot.
          usdZigRate: Number.isFinite(Number(usdZigRate)) && Number(usdZigRate) > 0 ? Number(usdZigRate) : null,
        },
      })
    } catch (error) {
      console.error("Error loading payroll employee onboarding options:", error)
      return res.status(500).json({ success: false, message: "Could not load departments and roles" })
    }
  }

  static async createWithUser(req: Request, res: Response) {
    try {
      const {
        firstName,
        lastName,
        email,
        roleId,
        departmentId,
        basicSalary,
        currencyId,
        bankName,
        branchCode,
        accountNumber,
        idNumber,
        zimraBpNumber,
        salarySplitUsdPct,
        salarySplitZigPct,
        payGroupId,
        contractEffectiveDate,
        salaryCurrency,
      } = req.body ?? {}

      // --- validate up front, with messages the UI can show ------------------
      const problems: string[] = []
      if (!firstName || !String(firstName).trim()) problems.push("First name is required")
      if (!lastName || !String(lastName).trim()) problems.push("Last name is required")
      if (!email || !EMAIL_RE.test(String(email))) problems.push("A valid email address is required")
      if (!departmentId) problems.push("Department is required")
      if (!roleId) problems.push("Role is required")
      const startText = contractEffectiveDate === undefined || contractEffectiveDate === null ? "" : String(contractEffectiveDate).trim()
      if (!startText) problems.push("Start date is required")
      else if (!/^\d{4}-\d{2}-\d{2}/.test(startText) || Number.isNaN(new Date(startText).getTime()) || new Date(startText).toISOString().slice(0, 10) !== startText.slice(0, 10)) problems.push(`Start date "${startText}" is not a real calendar date. Use YYYY-MM-DD.`)
      const basic = Number(basicSalary)
      if (basicSalary === undefined || basicSalary === null || String(basicSalary).trim() === "" || !Number.isFinite(basic)) problems.push("Basic salary must be a number")
      else if (basic <= 0) problems.push("Basic salary must be greater than zero.")
      // Salary source currency (UAT PAY-SAL-009): "ZIG" means basicSalary is a ZiG amount, paid
      // in full in ZiG. It implies a 0% USD / 100% ZiG allocation.
      const salaryCcy = salaryCurrency === undefined || salaryCurrency === null || salaryCurrency === "" ? "USD" : String(salaryCurrency).trim().toUpperCase()
      if (!["USD", "ZIG"].includes(salaryCcy)) problems.push("Salary currency must be USD or ZIG")
      const zigSalary = salaryCcy === "ZIG"
      const splitGiven = !(salarySplitUsdPct === undefined || salarySplitUsdPct === null || salarySplitUsdPct === "")
      if (zigSalary && splitGiven && (Number(salarySplitUsdPct) !== 0 || Number(salarySplitZigPct ?? 1) !== 1)) problems.push("A ZiG salary is paid 100% in ZiG; leave the USD/ZiG allocation at 0% / 100%")
      const usdShare = zigSalary ? 0 : salarySplitUsdPct === undefined || salarySplitUsdPct === null || salarySplitUsdPct === "" ? 1 : Number(salarySplitUsdPct)
      const zigShare = zigSalary ? 1 : salarySplitZigPct === undefined || salarySplitZigPct === null || salarySplitZigPct === "" ? 0 : Number(salarySplitZigPct)
      if (!Number.isFinite(usdShare) || !Number.isFinite(zigShare) || usdShare < 0 || zigShare < 0 || usdShare > 1 || zigShare > 1 || Math.abs(usdShare + zigShare - 1) > 0.000001) {
        problems.push("USD and ZiG salary allocations must be between 0 and 100 percent and total exactly 100 percent")
      }
      if (problems.length) {
        return res.status(400).json({
          success: false,
          message: problems[0],
          error: problems.join("; "),
        })
      }

      const normalisedEmail = String(email).trim().toLowerCase()

      if (idNumber && String(idNumber).trim()) {
        const clash = await prisma.employee.findFirst({ where: { idNumber: String(idNumber).trim() }, select: { employeeNumber: true } })
        if (clash) return res.status(409).json({ success: false, message: `National ID ${String(idNumber).trim()} is already recorded for employee ${clash.employeeNumber}.` })
      }
      const existingUser = await prisma.user.findUnique({ where: { email: normalisedEmail }, select: { id: true } })
      if (existingUser) {
        return res.status(409).json({
          success: false,
          message: `A user already exists for ${normalisedEmail}`,
          error: "Use the existing account rather than creating a second one.",
        })
      }
      // --- resolve the role --------------------------------------------------
      const [role, department] = await Promise.all([
        prisma.role.findUnique({ where: { id: String(roleId) } }),
        prisma.department.findFirst({ where: { id: String(departmentId), isActive: true } }),
      ])
      const payGroup = payGroupId
        ? await prisma.payrollPayGroup.findFirst({ where: { id: String(payGroupId), isActive: true }, select: { id: true } })
        : null
      if (payGroupId && !payGroup) {
        return res.status(400).json({ success: false, message: "Choose an active payroll pay group." })
      }
      if (!role) {
        return res.status(400).json({
          success: false,
          message: "Choose a valid role for the new employee",
        })
      }
      if (isPrivilegedRole(role)) {
        return res.status(400).json({ success: false, message: "A platform administrator role cannot be assigned through employee onboarding" })
      }
      if (!department) return res.status(400).json({ success: false, message: "Choose an active department" })
      if (!roleBelongsToDepartment(role, department)) {
        return res.status(400).json({
          success: false,
          message: "Choose a role configured for the selected department",
        })
      }
      const hasBankOrStatutoryData = [bankName, branchCode, accountNumber, idNumber, zimraBpNumber].some((value) => value !== undefined && value !== null && String(value).trim() !== "")
      if (hasBankOrStatutoryData && !userHasEffectivePermission((req as any).user, "payroll.tax.manage")) {
        return res.status(403).json({ success: false, message: "Your Payroll role cannot add bank or statutory employee details." })
      }
      if (zigShare > 0) {
        const currentRate = await payrollUsdZigRate().catch(() => null)
        if (!Number.isFinite(Number(currentRate)) || Number(currentRate) <= 0) {
          return res.status(409).json({ success: false, message: "A current USD/ZiG ask rate is unavailable. Save this employee as USD-only or try again after the daily rate has loaded." })
        }
      }

      // The generated credential is emailed to the new user; no password is accepted or returned.
      const provisionalPassword = randomBytes(24).toString("base64url")
      const hashed = await bcrypt.hash(provisionalPassword, 10)

      // Upload the optional photo before the transaction: a slow or failed upload shouldn't hold DB locks, and a
      // failure here rejects the request before any user or employee row exists.
      let pictureUrl: string | null = null
      try {
        pictureUrl = await resolveEmployeePictureUrl(req)
      } catch (uploadErr) {
        return res.status(400).json({
          success: false,
          message: uploadErr instanceof Error ? uploadErr.message : "Picture upload failed",
        })
      }

      const created = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            firstName: String(firstName).trim(),
            lastName: String(lastName).trim(),
            email: normalisedEmail,
            password: hashed,
            mustChangePassword: false,
            roleId: role.id,
            roleCode: role.code ?? null,
            departmentId: department.id,
            jobTitle: role.name,
          },
          select: { id: true, firstName: true, lastName: true, email: true },
        })

        const employee = await tx.employee.create({
          data: {
            pictureUrl,
            userId: user.id,
            employeeNumber: await nextEmployeeNumber(tx),
            basicSalary: basic,
            currencyId: currencyId || null,
            bankName: bankName || null,
            branchCode: branchCode || null,
            accountNumber: accountNumber || null,
            idNumber: idNumber || null,
            zimraBpNumber: zimraBpNumber || null,
            departmentCode: department.name,
            salarySplitUsdPct:
              usdShare,
            salarySplitZigPct:
              zigShare,
            contractEffectiveDate: contractEffectiveDate
              ? new Date(contractEffectiveDate)
              : new Date(),
            isActive: true,
            lifecycleStatus: "ACTIVE",
          },
          include: { user: { select: { firstName: true, lastName: true, email: true } } },
        })

        if (payGroup?.id) {
          await tx.$executeRawUnsafe('UPDATE employees SET pay_group_id = ? WHERE id = ?', payGroup.id, employee.id)
        }
        await tx.$executeRawUnsafe('UPDATE employees SET salary_currency = ? WHERE id = ?', salaryCcy, employee.id)

        return { user, employee }
      })

      await PayrollAuditService.record({
        action: "EMPLOYEE_CREATED",
        eventClass: "Change",
        entityType: "employee",
        entityId: created.employee.id,
        entityLabel: created.employee.employeeNumber,
        detail: `Created ${created.user.firstName} ${created.user.lastName} (${created.user.email}) with role ${role.name}; basic salary ${salaryCcy} ${basic.toFixed(2)}`,
        actor: (req as any).user,
        request: req,
      })

      // Send the one-time credential only after the account and employee are
      // committed. Email outages are reported separately so an import does not
      // falsely tell the operator that a created account failed to persist.
      let credentialEmailSent = false
      let credentialEmailIssue: string | null = null
      try {
        credentialEmailSent = await UserService.sendCredentialsEmail(
          normalisedEmail,
          String(firstName).trim(),
          String(lastName).trim(),
          provisionalPassword,
          department.name,
          role.name,
          false,
        )
        if (!credentialEmailSent) credentialEmailIssue = credentialEmailFailure()
      } catch (mailError) {
        credentialEmailIssue = credentialEmailFailure(mailError)
        console.error("Payroll employee was created but credential email failed:", mailError)
      }

      // the same optional Performance new-hire counter as POST /payroll/employees (this is the path the Add employee form
      // uses, so a hire made here was never counted)
      const counterGoalId = (req.body ?? {}).bscNewHireCounterGoalId
      if (counterGoalId != null && String(counterGoalId).trim()) {
        const { PerformancePayrollBscHookService } = await import("../services/PerformancePayrollBscHookService")
        PerformancePayrollBscHookService.onEmployeeCreated({
          bscNewHireCounterGoalId: String(counterGoalId).trim(),
          createdByUserId: (req as any).user?.id ?? null,
        }).catch((err) => console.warn("[payroll-bsc-hook] new hire KPI skipped:", err?.message || err))
      }

      return res.status(201).json({
        success: true,
        message: credentialEmailSent
          ? "Employee and user account created; credentials accepted by the email service"
          : `Employee and user account created; ${credentialEmailIssue || 'credential email needs retry'}`,
        data: {
          ...created.employee,
          employeeNumber: created.employee.employeeNumber,
          credentialEmailSent,
          credentialEmailIssue,
        },
      })
    } catch (error) {
      console.error("Error provisioning payroll employee:", error)
      return res.status(500).json({
        success: false,
        message: "Failed to create the employee",
        error: error instanceof Error ? error.message : "Unknown error",
      })
    }
  }
}
