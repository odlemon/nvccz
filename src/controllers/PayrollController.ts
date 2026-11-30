// @ts-nocheck
import { Request, Response } from 'express';
import { maskAccount } from '../utils/maskAccount';
import { PayrollAuditService } from "../services/payroll/PayrollAuditService";
import { PrismaClient } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { PayrollService } from '../services/PayrollService';
import { StaffReimbursementVendorService } from '../services/StaffReimbursementVendorService';

import { companyNameFullFromEnv } from '../config/companyDisplay';
import { prisma } from '../utils/database';
import { PerformancePayrollBscHookService } from '../services/PerformancePayrollBscHookService';
import { EmployeeTerminationService } from '../services/EmployeeTerminationService';
import { userHasEffectivePermission } from '../config/cfoModulePermissions';
import { parseDate } from '../utils/dateHelper';
import { isEmployeeLoanRepaymentCode } from '../services/payroll/loanRepaymentClassification';
import {
  formatEmployeeForApi,
  payrollFormField,
  resolveEmployeePictureUrl,
  isEmployeePictureUrlFieldPresent,
  resolveEmployeePictureUrlFromFormField
} from '../services/payrollEmployeePictureUpload';

/** Payroll readiness metadata is safe to expose without returning the sensitive values themselves. */
function employeePayrollReadiness(employee: any) {
  const missing: string[] = [];
  if (!employee.bankName || !employee.accountNumber) missing.push('Bank account details missing');
  if (!employee.zimraBpNumber) missing.push('ZIMRA tax number missing');
  if (!employee.idNumber) missing.push('National ID missing');
  if (!(Number(employee.basicSalary || 0) > 0)) missing.push('Basic salary not configured');
  if (!employee.isActive || employee.terminated) missing.push('Employee is inactive');
  return { score: Math.round(((5 - missing.length) / 5) * 100), gaps: missing };
}

function payrollRoleIsPrivileged(role: any): boolean {
  const name = String(role?.name ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ');
  if (['admin', 'administrator', 'super admin', 'super administrator', 'system administrator', 'platform admin'].includes(name)) return true;
  const permissions = role?.permissions;
  const tokens = Array.isArray(permissions)
    ? permissions.map((permission: any) => String(permission).toLowerCase())
    : permissions && typeof permissions === 'object'
      ? Object.entries(permissions).filter(([, enabled]) => enabled === true).map(([permission]) => permission.toLowerCase())
      : [String(permissions ?? '').toLowerCase()];
  return tokens.some((permission) => {
    const normalized = permission.replace(/[^a-z]/g, '');
    return normalized.includes('manageusers') || normalized.includes('usersmanage') || normalized.includes('manageroles') || normalized.includes('rolesmanage') || normalized.includes('rbacmanage');
  });
}

function payrollRoleMatchesDepartment(role: any, department: any): boolean {
  const roleDepartment = String(role?.department ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!roleDepartment || ['general', 'all', 'all departments', 'company wide'].includes(roleDepartment)) return true;
  return roleDepartment === String(department?.name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Pay component codes are one catalogue across earnings and deductions (PAY-SET-005): a code is
 * trimmed and upper-cased, and must not already belong to another earning OR deduction. Returns
 * an error message, or null when the code is free. `selfId` skips the record being updated.
 */
async function componentCodeConflict(rawCode: unknown, rawName: unknown, selfId?: string, requireBoth = true): Promise<string | null> {
  const code = String(rawCode ?? '').trim().toUpperCase();
  const name = String(rawName ?? '').trim();
  if (requireBoth && (!code || !name)) return 'Enter both a code and a name for the component.';
  if (!code) return null;
  const [earning, deduction] = await Promise.all([
    prisma.allowanceTypes.findFirst({ where: { code, ...(selfId ? { id: { not: selfId } } : {}) }, select: { name: true } }),
    prisma.deductionTypes.findFirst({ where: { code, ...(selfId ? { id: { not: selfId } } : {}) }, select: { name: true } }),
  ]);
  const clash = earning ? `earning "${earning.name}"` : deduction ? `deduction "${deduction.name}"` : null;
  return clash ? `Component code ${code} is already used by the ${clash}. Choose a different code.` : null;
}

/** Returns a message when a supplied date is not a real calendar date, else null (absent values pass). */
function invalidCalendarDate(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const text = value instanceof Date ? value.toISOString() : String(value).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(text);
  if (!m) return `"${text}" is not a valid date. Use YYYY-MM-DD.`;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (mo < 1 || mo > 12 || probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    return `"${text.slice(0, 10)}" is not a real calendar date.`;
  }
  return Number.isNaN(new Date(text).getTime()) ? `"${text}" is not a valid date.` : null;
}

export class PayrollController {
  static async listComponentAccounts(req: Request, res: Response) {
    try {
      const data = await prisma.chartOfAccounts.findMany({
        where: { isActive: true },
        select: { id: true, accountNo: true, accountName: true, accountType: true },
        orderBy: { accountNo: 'asc' },
      });
      return res.json({ success: true, data });
    } catch (error) {
      return res.status(500).json({ success: false, message: 'Unable to load payroll ledger accounts' });
    }
  }

  static async listComponentEmployees(req: Request, res: Response) {
    try {
      const data = await prisma.employee.findMany({
        where: { isActive: true, terminated: false },
        select: { id: true, employeeNumber: true, user: { select: { firstName: true, lastName: true } } },
        orderBy: { employeeNumber: 'asc' },
      });
      return res.json({ success: true, data });
    } catch (error) {
      return res.status(500).json({ success: false, message: 'Unable to load employees for component assignment.' });
    }
  }

  static async assignComponent(req: Request, res: Response) {
    try {
      const { kind, componentId, currencyId } = req.body;
      const employeeIds = [...new Set(Array.isArray(req.body.employeeIds) ? req.body.employeeIds.filter((x: unknown) => typeof x === 'string' && x) : [])];
      const start = new Date(req.body.effectiveDate);
      const end = req.body.endDate ? new Date(req.body.endDate) : null;
      const amount = req.body.amount === '' || req.body.amount == null ? null : Number(req.body.amount);
      const rate = req.body.rate === '' || req.body.rate == null ? null : Number(req.body.rate);
      if (!['EARNING', 'DEDUCTION'].includes(kind) || !componentId || !employeeIds.length || !req.body.effectiveDate || Number.isNaN(start.getTime()) || (end && (Number.isNaN(end.getTime()) || end < start))) return res.status(400).json({ success: false, message: 'Choose a component, employees and valid effective dates.' });
      if ((amount !== null && (!Number.isFinite(amount) || amount < 0)) || (rate !== null && (!Number.isFinite(rate) || rate < 0 || rate > 100)) || (amount !== null && rate !== null)) return res.status(400).json({ success: false, message: 'Enter either a non-negative fixed amount or a rate between 0 and 100 percent.' });
      const employees = await prisma.employee.findMany({ where: { id: { in: employeeIds }, isActive: true, terminated: false }, select: { id: true } });
      if (employees.length !== employeeIds.length) return res.status(400).json({ success: false, message: 'All selected employees must be active.' });
      if (currencyId) {
        const currency = await prisma.currency.findFirst({ where: { id: currencyId, isActive: true } });
        if (!currency || !['USD', 'ZIG'].includes(String(currency.code).toUpperCase())) return res.status(400).json({ success: false, message: 'Choose an active USD or ZiG currency.' });
      }
      const overlaps = { isActive: true, effectiveDate: end ? { lte: end } : undefined, OR: [{ endDate: null }, { endDate: { gte: start } }] };
      // A finalised period is closed (UAT PAY-RUN-015): an assignment reaching back into it would silently
      // change what re-calculation shows for a run that has already posted and paid.
      // Closed for the employee (they were paid in it) or for their pay group (its run is finalised).
      const groupIds = (await prisma.employee.findMany({ where: { id: { in: employeeIds } }, select: { payGroupId: true } })).map((e) => e.payGroupId).filter(Boolean) as string[];
      const closedRun = { status: 'COMPLETED' as const, endDate: { gte: start }, ...(end ? { startDate: { lte: end } } : {}) };
      const closed = await prisma.employeePayroll.findFirst({
        where: { OR: [{ employeeId: { in: employeeIds }, payrollRun: closedRun }, ...(groupIds.length ? [{ payrollRun: { ...closedRun, calendarPeriod: { payGroupId: { in: groupIds } } } }] : [])] },
        select: { payrollRun: { select: { payPeriod: true } } },
        orderBy: { payrollRun: { endDate: 'desc' } },
      });
      if (closed) return res.status(409).json({ success: false, message: `${closed.payrollRun.payPeriod} has already been finalised for at least one selected employee. Start the assignment after that period; corrections to a closed period go through a new adjustment in an open period.` });
      if (kind === 'EARNING') {
        const component = await prisma.allowanceTypes.findFirst({ where: { id: componentId, isActive: true } });
        if (!component) return res.status(400).json({ success: false, message: 'Earning component not found or inactive.' });
        if (component.calculationMethod === 'FIXED' && amount === null) return res.status(400).json({ success: false, message: 'Enter the fixed earning amount.' });
        const existing = await prisma.salaryStructure.findFirst({ where: { ...overlaps, employeeId: { in: employeeIds }, allowanceTypeId: componentId } });
        if (existing) return res.status(409).json({ success: false, message: 'An employee already has an overlapping assignment for this earning.' });
        // Policy limit (UAT PAY-SET-008): an amount over the earning's limit is held as an exception for a second approver.
        const policy: any[] = await prisma.$queryRawUnsafe('SELECT max_amount AS maxAmount FROM allowance_types WHERE id = ?', componentId);
        const limit = policy[0]?.maxAmount != null ? Number(policy[0].maxAmount) : null;
        if (limit !== null && amount !== null && amount > limit) {
          const actorId = (req as any).user?.id || null;
          for (const employeeId of employeeIds) {
            await prisma.$executeRawUnsafe('INSERT INTO payroll_allowance_exceptions (id, employee_id, allowance_type_id, requested_amount, limit_amount, effective_date, requested_by) VALUES (?,?,?,?,?,?,?)',
              `pax_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`, employeeId, componentId, amount.toFixed(2), limit.toFixed(2), start, actorId);
          }
          return res.status(409).json({ success: false, code: 'ALLOWANCE_OVER_LIMIT', message: `${component.name} is limited to ${limit.toFixed(2)}. The ${amount.toFixed(2)} request was sent for exception approval and is not applied until a second authorised user approves it.` });
        }
        await prisma.salaryStructure.createMany({ data: employeeIds.map(employeeId => ({ employeeId, allowanceTypeId: componentId, amount: component.calculationMethod === 'FIXED' ? amount : 0, currencyId: currencyId || null, effectiveDate: start, endDate: end })) });
      } else {
        const component = await prisma.deductionTypes.findFirst({ where: { id: componentId, isActive: true } });
        if (!component || component.isStatutory) return res.status(400).json({ success: false, message: 'Choose an active non-statutory deduction; statutory deductions apply automatically.' });
        const existing = await prisma.employeeDeduction.findFirst({ where: { ...overlaps, employeeId: { in: employeeIds }, deductionTypeId: componentId } });
        if (existing) return res.status(409).json({ success: false, message: 'An employee already has an overlapping assignment for this deduction.' });
        await prisma.employeeDeduction.createMany({ data: employeeIds.map(employeeId => ({ employeeId, deductionTypeId: componentId, amount, rate, effectiveDate: start, endDate: end })) });
      }
      // Traceable assignment history (UAT PAY-DED-007): who assigned which component, to whom, for which dates.
      try {
        const comp: any = kind === 'EARNING'
          ? await prisma.allowanceTypes.findFirst({ where: { id: componentId }, select: { name: true } })
          : await prisma.deductionTypes.findFirst({ where: { id: componentId }, select: { name: true } });
        const numbers = (await prisma.employee.findMany({ where: { id: { in: employeeIds } }, select: { employeeNumber: true } })).map((e) => e.employeeNumber).filter(Boolean);
        const day = (d: Date | null) => d ? d.toISOString().slice(0, 10) : 'open-ended';
        await PayrollAuditService.record({ action: kind === 'EARNING' ? 'EARNING_ASSIGNED' : 'DEDUCTION_ASSIGNED', eventClass: 'Change', entityType: 'payroll_component_assignment', entityId: String(componentId), entityLabel: numbers.join(', ').slice(0, 255), detail: `${comp?.name || componentId}: ${amount !== null ? amount.toFixed(2) : rate !== null ? `${rate}%` : 'policy amount'} for ${numbers.join(', ')} from ${day(start)} to ${day(end)}`.slice(0, 900), actor: (req as any).user, request: req });
      } catch { /* the assignment stands even if the audit row cannot be written; the request log still records it */ }
      return res.status(201).json({ success: true, data: { assigned: employeeIds.length } });
    } catch (error) {
      return res.status(500).json({ success: false, message: 'Unable to assign the pay component.', error: error instanceof Error ? error.message : undefined });
    }
  }

  static async listStatutoryMappings(req: Request, res: Response) {
    try {
      const data = await prisma.deductionTypes.findMany({
        where: { isActive: true, OR: [{ isStatutory: true }, { code: { in: ['PAYE', 'NSSA', 'AIDS_LEVY', 'SDL'] } }] },
        select: { id: true, code: true, name: true, glAccountId: true, effectiveDate: true },
        orderBy: { code: 'asc' },
      });
      return res.json({ success: true, data });
    } catch (error) {
      return res.status(500).json({ success: false, message: 'Unable to load statutory account mappings' });
    }
  }

  static async updateStatutoryMapping(req: Request, res: Response) {
    try {
      const { deductionTypeId, glAccountId } = req.body;
      const type = await prisma.deductionTypes.findFirst({ where: { id: deductionTypeId, isActive: true, OR: [{ isStatutory: true }, { code: { in: ['PAYE', 'NSSA', 'AIDS_LEVY', 'SDL'] } }] } });
      if (!type) return res.status(400).json({ success: false, message: 'Choose an active statutory deduction component.' });
      if (glAccountId) {
        const account = await prisma.chartOfAccounts.findFirst({ where: { id: glAccountId, isActive: true } });
        if (!account || !String(account.accountType).toLowerCase().includes('liabil')) return res.status(400).json({ success: false, message: 'Choose an active liability account.' });
      }
      const data = await prisma.deductionTypes.update({ where: { id: type.id }, data: { glAccountId: glAccountId || null } });
      return res.json({ success: true, data });
    } catch (error) {
      return res.status(500).json({ success: false, message: 'Unable to save statutory account mapping' });
    }
  }
  /**
   * Create a new employee from user
   */
  static async createEmployee(req: Request, res: Response) {
    try {
      const userId = payrollFormField(req, 'userId');
      const basicSalaryRaw = payrollFormField(req, 'basicSalary');
      const bankName = payrollFormField(req, 'bankName');
      const branchCode = payrollFormField(req, 'branchCode');
      const accountNumber = payrollFormField(req, 'accountNumber');
      const currencyId = payrollFormField(req, 'currencyId');
      const idNumber = payrollFormField(req, 'idNumber');
      const nextOfKin = payrollFormField(req, 'nextOfKin');
      const nextOfKinContact = payrollFormField(req, 'nextOfKinContact');
      const address = payrollFormField(req, 'address');
      const employmentType = payrollFormField(req, 'employmentType');
      const grade = payrollFormField(req, 'grade');
      const nssaNumber = payrollFormField(req, 'nssaNumber');
      const taxResidence = payrollFormField(req, 'taxResidence');
      const roleId = payrollFormField(req, 'roleId');
      const payGroupId = payrollFormField(req, 'payGroupId');
      const mobileNumber = payrollFormField(req, 'mobileNumber');
      const userBranch = payrollFormField(req, 'branch');
      const costCentre = payrollFormField(req, 'costCentre');
      const departmentId = payrollFormField(req, 'departmentId');
      const lineManagerUserId = payrollFormField(req, 'lineManagerUserId');
      const bscNewHireCounterGoalId = payrollFormField(req, 'bscNewHireCounterGoalId');

      if (!userId) {
        return res.status(400).json({ success: false, message: 'userId is required' });
      }
      if (basicSalaryRaw === undefined) {
        return res.status(400).json({ success: false, message: 'basicSalary is required' });
      }
      const basicSalaryNum = parseFloat(basicSalaryRaw);
      if (!Number.isFinite(basicSalaryNum)) {
        return res.status(400).json({ success: false, message: 'basicSalary must be a number' });
      }
      if (basicSalaryNum <= 0) {
        return res.status(400).json({ success: false, message: 'Basic salary must be greater than zero.' });
      }

      let pictureUrl: string | null = null;
      try {
        pictureUrl = await resolveEmployeePictureUrl(req);
      } catch (uploadErr) {
        return res.status(400).json({
          success: false,
          message: uploadErr instanceof Error ? uploadErr.message : 'Picture upload failed'
        });
      }

      // Check if user exists
      const user = await prisma.user.findUnique({
        where: { id: userId }
      });

      if (!user) {
        return res.status(404).json({
          success: false,
          message: 'User not found'
        });
      }

      if (payGroupId) {
        const payGroup = await prisma.payrollPayGroup.findFirst({
          where: { id: payGroupId, isActive: true },
          select: { id: true },
        });
        if (!payGroup) return res.status(400).json({ success: false, message: 'Choose an active payroll pay group.' });
      }

      // Check if employee already exists for this user
      const existingEmployee = await prisma.employee.findUnique({
        where: { userId }
      });

      if (existingEmployee) {
        return res.status(400).json({
          success: false,
          message: 'Employee already exists for this user'
        });
      }

      // Auto-generate employee number
      // Scan every number and ignore malformed ones: a lexical 'desc' sort picked
      // a value such as "EMPNaN" (parseInt of non-digits) and cascaded NaN into new records.
      const numberRows = await prisma.employee.findMany({ select: { employeeNumber: true } });
      const maxNumber = numberRows.reduce((max: number, row: any) => {
        const match = /^EMP(\d+)$/i.exec(String(row.employeeNumber ?? '').trim());
        return match ? Math.max(max, Number(match[1])) : max;
      }, 0);
      const nextEmployeeNumber = `EMP${String(maxNumber + 1).padStart(3, '0')}`;

      const actorId = (req as any).user?.id;
      if (!actorId) {
        return res.status(401).json({
          success: false,
          message: 'Unauthorized'
        });
      }

      const employee = await prisma.$transaction(async (tx) => {
        const created = await tx.employee.create({
          data: {
            userId,
            employeeNumber: nextEmployeeNumber,
            bankName,
            branchCode,
            accountNumber,
            basicSalary: basicSalaryNum,
            currencyId,
            idNumber,
            nextOfKin,
            nextOfKinContact,
            address,
            pictureUrl
          },
          include: {
            user: {
              select: {
                firstName: true,
                lastName: true,
                email: true,
                jobTitle: true,
                departmentRole: true,
                role: { select: { name: true } },
              }
            },
            currency: true,
          }
        });
        if (payGroupId) {
          await tx.$executeRawUnsafe('UPDATE employees SET pay_group_id = ? WHERE id = ?', payGroupId, created.id);
        }
        return { ...created, payGroupId: payGroupId || null };
      });

      PerformancePayrollBscHookService.onEmployeeCreated({
        bscNewHireCounterGoalId:
          bscNewHireCounterGoalId != null ? String(bscNewHireCounterGoalId).trim() : undefined,
        createdByUserId: actorId ? String(actorId) : null
      }).catch((err) => console.warn("[payroll-bsc-hook] new hire KPI skipped:", err?.message || err));

      res.status(201).json({
        success: true,
        message: 'Employee created successfully',
        data: formatEmployeeForApi(employee)
      });
    } catch (error) {
      console.error('Error creating employee:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to create employee',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Get all employees
   */
  static async getEmployees(req: Request, res: Response) {
    try {
      // `isActive: false` also covers a SUSPENDED employee, not only a terminated one — filtering on `isActive: true`
      // here made suspending someone remove them from the roster entirely, with no page left in the UI that could
      // show their record again to reinstate them. `terminated: true` is the one state that actually leaves the
      // roster; a suspended employee stays listed (the frontend already derives a "Suspended employee" exception
      // for them precisely because they're still on the roster) and its drawer offers Reinstate instead of Edit.
      // PAY-NFR-006: honour list filters server-side so a filtered view/export never carries unfiltered records.
      const q = req.query as Record<string, any>;
      const search = String(q.search || '').trim();
      const department = String(q.department || '').trim();
      const and: any[] = [{ terminated: false }];
      if (search) and.push({ OR: [
        { employeeNumber: { contains: search } },
        { idNumber: { contains: search } },
        { user: { is: { firstName: { contains: search } } } },
        { user: { is: { lastName: { contains: search } } } },
        { user: { is: { email: { contains: search } } } },
      ] });
      if (department) and.push({ OR: [
        { departmentCode: department },
        { user: { is: { department: { is: { name: department } } } } },
      ] });
      const employees = await prisma.employee.findMany({
        where: { AND: and },
        include: {
          user: {
            select: { id: true, firstName: true, lastName: true, email: true, mobileNumber: true, jobTitle: true, branch: true, costCentre: true, department: { select: { name: true, branch: true } }, role: { select: { name: true, code: true } } }
          },
          currency: true,
          reimbursementVendor: {
            select: { id: true, name: true, isActive: true, email: true }
          }
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const employeeIds = employees.map((employee) => employee.id);
      const payGroupRows = employeeIds.length ? await prisma.$queryRawUnsafe(
        `SELECT e.id AS employeeId, e.pay_group_id AS payGroupId, pg.name AS payGroupName,
                pg.code AS payGroupCode, pg.frequency AS payGroupFrequency
           FROM employees e LEFT JOIN payroll_pay_groups pg ON pg.id = e.pay_group_id
          WHERE e.id IN (${employeeIds.map(() => '?').join(',')})`,
        ...employeeIds,
      ) as Array<{ employeeId: string; payGroupId: string | null; payGroupName: string | null; payGroupCode: string | null; payGroupFrequency: string | null }> : [];
      const payGroupByEmployee = new Map(payGroupRows.map((row) => [row.employeeId, row]));

      const canViewCompensation = userHasEffectivePermission((req as any).user, 'payroll.components.view') || userHasEffectivePermission((req as any).user, 'payroll.components.manage');
      const canViewBankAndStatutory = userHasEffectivePermission((req as any).user, 'payroll.tax.view') || userHasEffectivePermission((req as any).user, 'payroll.tax.manage');
      res.json({
        success: true,
        data: employees.map((employee) => {
          const shaped = formatEmployeeForApi(employee) as any;
          const payGroup = payGroupByEmployee.get(employee.id);
          shaped.payGroupId = payGroup?.payGroupId ?? null;
          shaped.payGroup = payGroup?.payGroupId ? { id: payGroup.payGroupId, name: payGroup.payGroupName, code: payGroup.payGroupCode, frequency: payGroup.payGroupFrequency } : null;
          const readiness = employeePayrollReadiness(employee);
          shaped.salaryConfigured = Number(employee.basicSalary || 0) > 0;
          shaped.payrollReadiness = readiness.score;
          shaped.payrollReadinessGaps = readiness.gaps;
          if (!canViewCompensation) {
            delete shaped.basicSalary;
            delete shaped.salarySplitUsdPct;
            delete shaped.salarySplitZigPct;
          }
          if (!canViewBankAndStatutory) {
            delete shaped.bankName;
            delete shaped.branchCode;
            delete shaped.accountNumber;
            delete shaped.idNumber;
            delete shaped.zimraBpNumber;
            delete shaped.nssaNumber;
          }
          return shaped;
        })
      });
    } catch (error) {
      console.error('Error getting employees:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get employees',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /** Return the persisted employee profile used by the seven detail tabs. */
  static async getEmployeeProfile(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const employee = await prisma.employee.findFirst({
        where: { OR: [{ id }, { employeeNumber: id }] },
        include: {
          user: { select: { id: true, firstName: true, lastName: true, email: true, mobileNumber: true, jobTitle: true, branch: true, costCentre: true, departmentId: true, roleId: true, department: { select: { name: true, branch: true } }, role: { select: { name: true, code: true } } } },
          lineManager: { select: { firstName: true, lastName: true, email: true } },
          currency: { select: { code: true, name: true } },
          leaveBalances: { orderBy: { leaveType: 'asc' } },
          salaryStructures: { where: { isActive: true, OR: [{ endDate: null }, { endDate: { gte: new Date() } }] }, include: { allowanceType: { select: { name: true, code: true, calculationMethod: true } }, currency: { select: { code: true } } }, orderBy: { effectiveDate: 'desc' } },
          employeeDeductions: { where: { isActive: true, OR: [{ endDate: null }, { endDate: { gte: new Date() } }] }, include: { deductionType: { select: { name: true, code: true, isStatutory: true } } }, orderBy: { effectiveDate: 'desc' } },
          employeePayrolls: { where: { payrollRun: { status: { in: ['COMPLETED', 'APPROVED'] } } }, orderBy: { createdAt: 'desc' }, take: 1, include: { payrollRun: { select: { name: true, payPeriod: true, status: true, endDate: true } }, currency: { select: { code: true } }, allowances: { include: { allowanceType: { select: { name: true, code: true } }, currency: { select: { code: true } } } }, deductions: { include: { deductionType: { select: { name: true, code: true } }, currency: { select: { code: true } } } } } },
          certifications: { orderBy: { expirationDate: 'desc' }, include: { course: { select: { code: true, title: true } } } },
          changeRequests: { orderBy: { createdAt: 'desc' }, take: 30, include: { maker: { select: { firstName: true, lastName: true } }, checker: { select: { firstName: true, lastName: true } } } },
        },
      });
      if (!employee) return res.status(404).json({ success: false, message: 'Employee not found' });
      const payGroupRows = await prisma.$queryRawUnsafe(
        `SELECT e.pay_group_id AS payGroupId, pg.name AS payGroupName, pg.code AS payGroupCode,
                pg.frequency AS payGroupFrequency
           FROM employees e LEFT JOIN payroll_pay_groups pg ON pg.id = e.pay_group_id
          WHERE e.id = ? LIMIT 1`,
        employee.id,
      ) as Array<{ payGroupId: string | null; payGroupName: string | null; payGroupCode: string | null; payGroupFrequency: string | null }>;
      const payGroup = payGroupRows[0];

      const actor = (req as any).user;
      const canViewCompensation = userHasEffectivePermission(actor, 'payroll.components.view') || userHasEffectivePermission(actor, 'payroll.components.manage');
      const canViewBankAndStatutory = userHasEffectivePermission(actor, 'payroll.tax.view') || userHasEffectivePermission(actor, 'payroll.tax.manage');
      const canViewDocuments = userHasEffectivePermission(actor, 'payroll.vault.view') || userHasEffectivePermission(actor, 'payroll.vault.manage');
      const canManageDocuments = userHasEffectivePermission(actor, 'payroll.vault.manage');
      const canViewAudit = userHasEffectivePermission(actor, 'payroll.audit.view');

      await PayrollAuditService.record({ action: 'EMPLOYEE_PROFILE_VIEWED', eventClass: 'Sensitive', entityType: 'payroll_employee', entityId: employee.id, entityLabel: employee.employeeNumber, detail: 'Employee profile details viewed', actor, request: req });

      const documentRows = canViewDocuments ? await prisma.payrollDocument.findMany({
        where: { employeeNumber: employee.employeeNumber },
        orderBy: { createdAt: 'desc' },
        select: { id: true, name: true, documentType: true, category: true, classification: true, mimeType: true, fileSizeBytes: true, createdAt: true, updatedAt: true, uploadedBy: { select: { firstName: true, lastName: true } } },
      }) : [];
      const audit = canViewAudit ? await PayrollAuditService.list({ entityType: 'payroll_employee', entityId: employee.id, limit: 50, page: 1 }) : null;
      const roleName = employee.user?.role?.name ?? null;
      const departmentName = employee.user?.department?.name ?? employee.departmentCode ?? employee.user?.userDepartment ?? null;
      const matchingAssignments = await prisma.trainingAssignment.findMany({
        where: { isActive: true, OR: [{ scopeType: 'ALL' }, ...(departmentName ? [{ scopeType: 'DEPARTMENT', scopeValue: departmentName }] : []), ...(roleName ? [{ scopeType: 'ROLE', scopeValue: roleName }] : [])] },
        include: { course: { select: { code: true, title: true, renewalPeriodMonths: true } } },
        orderBy: { createdAt: 'desc' },
      });

      const data: any = {
        id: employee.id,
        employeeNumber: employee.employeeNumber,
        name: `${employee.user?.firstName ?? ''} ${employee.user?.lastName ?? ''}`.trim(),
        status: employee.terminated ? 'TERMINATED' : employee.lifecycleStatus,
        employment: {
          jobTitle: employee.user?.jobTitle ?? roleName,
          department: departmentName,
          role: roleName,
          branch: employee.user?.branch ?? employee.user?.department?.branch ?? null,
          employmentType: employee.employmentType,
          startDate: employee.contractEffectiveDate,
          lineManager: employee.lineManager ? `${employee.lineManager.firstName} ${employee.lineManager.lastName}`.trim() : null,
          grade: employee.grade,
          payGroup: payGroup?.payGroupId ? { id: payGroup.payGroupId, name: payGroup.payGroupName, code: payGroup.payGroupCode, frequency: payGroup.payGroupFrequency } : null,
          costCentre: employee.user?.costCentre,
        },
        editContext: {
          departmentId: employee.user?.departmentId ?? null,
          roleId: employee.user?.roleId ?? null,
          lineManagerUserId: employee.lineManagerUserId ?? null,
          payGroupId: payGroup?.payGroupId ?? null,
          // Version stamp for the stale-write check (UAT PAY-SEC-011): send it back as expectedUpdatedAt.
          updatedAt: employee.updatedAt,
        },
        updatedAt: employee.updatedAt,
        contact: { email: employee.user?.email, mobile: employee.user?.mobileNumber, address: employee.address, nextOfKin: employee.nextOfKin, nextOfKinContact: employee.nextOfKinContact },
        leaveBalances: employee.leaveBalances.map((x: any) => ({ leaveType: x.leaveType, balance: Number(x.balance) })),
        training: {
          certifications: employee.certifications.map((x: any) => ({ course: x.course?.title, code: x.course?.code, status: x.status, issuedDate: x.issuedDate, expirationDate: x.expirationDate, evidenceAvailable: Boolean(x.storagePath || x.fileUrl) })),
          assignments: matchingAssignments.map((x: any) => ({ course: x.course?.title, code: x.course?.code, renewalPeriodMonths: x.course?.renewalPeriodMonths, scope: x.scopeType })),
        },
        documents: documentRows.map((x: any) => ({ id: x.id, name: x.name, documentType: x.documentType, category: x.category, classification: x.classification, mimeType: x.mimeType, fileSizeBytes: x.fileSizeBytes, createdAt: x.createdAt, updatedAt: x.updatedAt, uploadedBy: x.uploadedBy ? `${x.uploadedBy.firstName} ${x.uploadedBy.lastName}`.trim() : null })),
        changeRequests: employee.changeRequests.map((x: any) => ({ changeType: x.changeType, status: x.status, createdAt: x.createdAt, resolvedAt: x.resolvedAt, rejectionReason: x.rejectionReason, maker: `${x.maker?.firstName ?? ''} ${x.maker?.lastName ?? ''}`.trim(), checker: x.checker ? `${x.checker.firstName} ${x.checker.lastName}`.trim() : null })),
        auditEvents: audit?.items?.map((x: any) => ({ action: x.action, eventClass: x.eventClass, detail: x.detail, occurredAt: x.occurredAt, actorName: x.actorName, actorRole: x.actorRole })) ?? [],
        permissions: { canViewCompensation, canViewBankAndStatutory, canViewDocuments, canManageDocuments, canViewAudit, canManage: userHasEffectivePermission(actor, 'payroll.employees.manage') },
      };
      if (canViewCompensation) {
        const latest = employee.employeePayrolls[0] as any;
        // Currency the monthly base is held in (UAT PAY-SAL-009); ZIG = paid 100% in ZiG.
        const salaryCurrency = String(((await prisma.$queryRawUnsafe('SELECT salary_currency AS c FROM employees WHERE id = ?', employee.id)) as any[])[0]?.c || 'USD').toUpperCase();
        data.compensation = {
          monthlyBase: Number(employee.basicSalary),
          // The monthly base is labelled in its own salary currency, so a ZiG salary never reads
          // as "USD 1,016.00"; the payment currency stays under bankAndStatutory.paymentCurrency.
          currency: salaryCurrency,
          monthlyBaseCurrency: salaryCurrency,
          salaryCurrency,
          salarySplitUsdPct: Number(employee.salarySplitUsdPct),
          salarySplitZigPct: Number(employee.salarySplitZigPct),
          latestPayroll: latest ? { period: latest.payrollRun?.payPeriod ?? latest.payrollRun?.name, status: latest.payrollRun?.status, gross: Number(latest.grossPay), net: Number(latest.netPay), deductions: Number(latest.totalDeductions), currency: latest.currency?.code ?? null, allowances: latest.allowances.map((x: any) => ({ name: x.allowanceType?.name, amount: Number(x.amount), currency: x.currency?.code ?? null })), payrollDeductions: latest.deductions.map((x: any) => ({ name: x.deductionType?.name, amount: Number(x.amount), currency: x.currency?.code ?? null })) } : null,
          recurringEarnings: employee.salaryStructures.map((x: any) => ({ name: x.allowanceType?.name, code: x.allowanceType?.code, amount: Number(x.amount), currency: x.currency?.code ?? null, effectiveDate: x.effectiveDate, endDate: x.endDate, calculationMethod: x.allowanceType?.calculationMethod })),
          recurringDeductions: employee.employeeDeductions.map((x: any) => ({ name: x.deductionType?.name, code: x.deductionType?.code, amount: x.amount == null ? null : Number(x.amount), rate: x.rate == null ? null : Number(x.rate), effectiveDate: x.effectiveDate, endDate: x.endDate, statutory: x.deductionType?.isStatutory })),
        };
      }
      if (canViewBankAndStatutory) data.bankAndStatutory = { bankName: employee.bankName, branchCode: employee.branchCode, accountNumber: employee.accountNumber, paymentCurrency: employee.currency?.code ?? null, idNumber: employee.idNumber, zimraBpNumber: employee.zimraBpNumber, nssaNumber: employee.nssaNumber, taxResidence: employee.taxResidence };
      res.json({ success: true, data });
    } catch (error: any) {
      console.error('Error getting employee profile:', error);
      res.status(500).json({ success: false, message: 'Failed to load employee profile', error: error?.message || 'Unknown error' });
    }
  }

  /**
   * Staff reimbursement: linked shell vendor for creditors sub-ledger (cashbook SUPPLIER payment).
   */
  static async getEmployeeReimbursementVendor(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const data = await StaffReimbursementVendorService.getReimbursementVendor(id);
      res.json({ success: true, data });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      if (msg === 'Employee not found') {
        return res.status(404).json({ success: false, message: msg });
      }
      console.error('Error getting reimbursement vendor:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get reimbursement vendor',
        error: msg
      });
    }
  }

  static async ensureEmployeeReimbursementVendor(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const data = await StaffReimbursementVendorService.ensureReimbursementVendor(id);
      res.json({ success: true, data });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      if (msg === 'Employee not found') {
        return res.status(404).json({ success: false, message: msg });
      }
      console.error('Error ensuring reimbursement vendor:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to ensure reimbursement vendor',
        error: msg
      });
    }
  }

  /**
   * Create a new payroll run
   */
  static async createPayrollRun(req: Request, res: Response) {
    try {
      const {
        name,
        payPeriod,
        startDate,
        endDate,
        currencyId,
        dualCurrency,
        calendarPeriodId,
      } = req.body;

      const createdById = (req as any).user.id;

      // Reject impossible dates (2026-02-31) instead of letting Date roll them over (UAT PAY-NFR-008).
      for (const [label, value] of [['start date', startDate], ['end date', endDate]] as const) {
        const problem = invalidCalendarDate(value);
        if (problem) return res.status(400).json({ success: false, message: `The payroll run ${label} ${problem}` });
      }

      let startDateObj = new Date(startDate);
      let endDateObj = new Date(endDate);
      let resolvedName = name;
      let resolvedPayPeriod = payPeriod;
      let calendarPeriod: any = null;
      if (calendarPeriodId) {
        calendarPeriod = await prisma.payrollCalendarPeriod.findUnique({
          where: { id: String(calendarPeriodId) },
          include: { payGroup: { include: { currencies: true } } },
        });
        if (!calendarPeriod || !calendarPeriod.payGroup?.isActive) {
          return res.status(400).json({ success: false, message: 'Choose a calendar period in an active pay group.' });
        }
        if (calendarPeriod.status !== 'OPEN') {
          return res.status(409).json({ success: false, message: `The ${calendarPeriod.periodLabel} calendar period is ${String(calendarPeriod.status).toLowerCase()}; only open periods can start a payroll run.` });
        }
        startDateObj = calendarPeriod.periodStart;
        endDateObj = calendarPeriod.periodEnd;
        resolvedPayPeriod = calendarPeriod.periodLabel;
        resolvedName = `${calendarPeriod.periodLabel} ${calendarPeriod.payGroup.name}`;
      }
      if (!Number.isFinite(startDateObj.getTime()) || !Number.isFinite(endDateObj.getTime()) || endDateObj < startDateObj) {
        return res.status(400).json({ success: false, message: 'A valid payroll period start and end date are required.' });
      }

      // Calendar-linked groups may run the same dates independently. A calendar
      // period can have only one run; overlap checks are scoped to that group.
      // Legacy, unlinked runs retain their historical global overlap rule.
      const duplicateRows = calendarPeriodId ? await prisma.$queryRawUnsafe(
        `SELECT id, name, payPeriod, startDate, endDate, status
           FROM payroll_runs WHERE calendar_period_id = ? AND status <> 'CANCELLED' LIMIT 1`,
        String(calendarPeriodId),
      ) as any[] : [];
      const duplicateCalendarRun = duplicateRows[0] ?? null;
      if (duplicateCalendarRun) {
        return res.status(409).json({
          success: false,
          message: `A payroll run already exists for ${calendarPeriod.periodLabel} in ${calendarPeriod.payGroup.name}.`,
          existingPayrollRun: duplicateCalendarRun,
        });
      }
      const existingPayrollRun = calendarPeriodId
        ? ((await prisma.$queryRawUnsafe(
            `SELECT pr.id, pr.name, pr.payPeriod, pr.startDate, pr.endDate, pr.status
               FROM payroll_runs pr
               JOIN payroll_calendar_periods cp ON cp.id = pr.calendar_period_id
              WHERE cp.pay_group_id = ? AND pr.status <> 'CANCELLED'
                AND pr.startDate <= ? AND pr.endDate >= ? LIMIT 1`,
            calendarPeriod.payGroupId, endDateObj, startDateObj,
          ) as any[])[0] ?? null)
        : await prisma.payrollRun.findFirst({
        where: {
          OR: [
            // Check if new period overlaps with existing period
            {
              AND: [
                { startDate: { lte: endDateObj } },
                { endDate: { gte: startDateObj } }
              ]
            },
            // Check if existing period is within new period
            {
              AND: [
                { startDate: { gte: startDateObj } },
                { endDate: { lte: endDateObj } }
              ]
            },
            // Check if new period is within existing period
            {
              AND: [
                { startDate: { lte: startDateObj } },
                { endDate: { gte: endDateObj } }
              ]
            }
          ],
          // Exclude cancelled payroll runs
          status: {
            not: 'CANCELLED'
          }
        }
      });

      if (existingPayrollRun) {
        return res.status(400).json({
          success: false,
          message: 'A payroll run already exists for this period',
          error: `Payroll run "${existingPayrollRun.name}" (${existingPayrollRun.payPeriod}) already covers the period ${startDate} to ${endDate}`,
          existingPayrollRun: {
            id: existingPayrollRun.id,
            name: existingPayrollRun.name,
            payPeriod: existingPayrollRun.payPeriod,
            startDate: existingPayrollRun.startDate,
            endDate: existingPayrollRun.endDate,
            status: existingPayrollRun.status
          }
        });
      }

      const { resolvePayrollUsdZigRate, resolveHistoricalPayrollUsdZigAskRate } = await import('../services/payroll/PayrollFxService');
      const groupCurrencies = new Set((calendarPeriod?.payGroup?.currencies ?? []).map((c: any) => String(c.currencyCode).toUpperCase()));
      const groupUsesZig = Boolean(dualCurrency) || groupCurrencies.has('ZIG');
      const isHistoricalPeriod = endDateObj.toISOString().slice(0, 10) < new Date().toISOString().slice(0, 10);
      // The run carries the approved rate effective for its period end (UAT PAY-FX-008); preview
      // and processing resolve the same date, so a future period never inherits today's rate.
      // A USD-only pay group never converts to ZiG, so a missing or unreachable USD/ZiG quote must
      // not block its run (UAT PAY-TAX-015 regression run 2); the run then carries no rate.
      const fxRateUsdZig = isHistoricalPeriod && groupUsesZig
        ? await resolveHistoricalPayrollUsdZigAskRate(endDateObj)
        : groupUsesZig
          ? await resolvePayrollUsdZigRate(endDateObj)
          : await resolvePayrollUsdZigRate(endDateObj).catch(() => null);

      const payrollRun = await prisma.$transaction(async (tx) => {
        const created = await tx.payrollRun.create({
          data: {
            name: resolvedName,
            payPeriod: resolvedPayPeriod,
            startDate: startDateObj,
            endDate: endDateObj,
            currencyId,
            createdById,
            dualCurrency: Boolean(dualCurrency),
            fxRateUsdZig,
          },
          include: {
            currency: true,
            createdBy: { select: { firstName: true, lastName: true, email: true } },
          }
        });
        if (calendarPeriodId) {
          await tx.$executeRawUnsafe('UPDATE payroll_runs SET calendar_period_id = ? WHERE id = ?', String(calendarPeriodId), created.id);
        }
        return created;
      });
      const payrollRunWithPeriod = {
        ...payrollRun,
        calendarPeriod: calendarPeriod ? {
          id: calendarPeriod.id,
          periodLabel: calendarPeriod.periodLabel,
          periodStart: calendarPeriod.periodStart,
          periodEnd: calendarPeriod.periodEnd,
          status: calendarPeriod.status,
          payGroup: { id: calendarPeriod.payGroup.id, name: calendarPeriod.payGroup.name, code: calendarPeriod.payGroup.code, frequency: calendarPeriod.payGroup.frequency },
        } : null,
      };

      await PayrollAuditService.record({
        action: 'PAYROLL_RUN_CREATED',
        eventClass: 'Change',
        entityType: 'payroll_run',
        entityId: (payrollRunWithPeriod as any)?.id ?? null,
        entityLabel: (payrollRunWithPeriod as any)?.name ?? null,
        detail: `Created payroll run for ${(payrollRunWithPeriod as any)?.payPeriod ?? 'an unnamed period'}`,
        actor: (req as any).user,
        request: req,
      });
      res.status(201).json({
        success: true,
        message: 'Payroll run created successfully',
        data: payrollRunWithPeriod
      });
    } catch (error) {
      console.error('Error creating payroll run:', error);
      const createMessage = error instanceof Error ? error.message : 'Unknown error';
      // Business-rule failures (no ask rate, ...) are shown to the user as the reason, not a generic failure.
      const createClientError = /ask rate/i.test(createMessage);
      res.status(createClientError ? 422 : 500).json({
        success: false,
        message: createClientError ? createMessage : 'Failed to create payroll run',
        error: createMessage
      });
    }
  }

  /**
   * Process payroll run
   */
  static async processPayrollRun(req: Request, res: Response) {
    try {
      const { payrollRunId } = req.params;
      const createdById = (req as any).user.id;

      await PayrollService.processPayrollRun(payrollRunId, createdById);

      const summaryStart = Date.now();
      const payrollRun = await PayrollService.getPayrollRunSummary(payrollRunId);
      console.info(`[Payroll] process ${payrollRunId}: response summary ${Date.now() - summaryStart} ms`);

      await PayrollAuditService.record({
        action: 'PAYROLL_RUN_PROCESSED',
        eventClass: 'Change',
        entityType: 'payroll_run',
        entityId: payrollRunId,
        entityLabel: (payrollRun as any)?.name ?? null,
        detail: `Calculated payroll and generated payslips: gross ${(payrollRun as any)?.totalGrossPay ?? '0'}, net ${(payrollRun as any)?.totalNetPay ?? '0'}`,
        actor: (req as any).user,
        request: req,
      });
      res.json({
        success: true,
        message: 'Payroll run processed successfully',
        data: payrollRun
      });
    } catch (error) {
      console.error('Error processing payroll run:', error);
      const message = error instanceof Error ? error.message : 'Unknown error';
      if ((error as any)?.notClaimed) {
        return res.status(409).json({ success: false, message });
      }
      const isClientError =
        /must be approved|not found|Cannot process|pending employee change|Only DRAFT|No employees assigned|No active employees|ask rate|already been processed|already being processed|exceed gross pay|liability account mapping|receivable mapping|is configured for|PAYE bands|PAYE bracket|FX rate|exchange rate is set|USD\/ZiG rate|unsupported payroll currency|open pay-group calendar period|changed after this run was approved|no basic salary above zero|is configured for/i.test(message);
      res.status(isClientError ? 400 : 500).json({
        success: false,
        message: isClientError ? message : 'Failed to process payroll run',
        error: message
      });
    }
  }

  /**
   * Get payroll run summary
   */
  static async getPayrollRunSummary(req: Request, res: Response) {
    try {
      const { payrollRunId } = req.params;

      const payrollRun = await PayrollService.getPayrollRunSummary(payrollRunId);

      res.json({
        success: true,
        data: payrollRun
      });
    } catch (error) {
      console.error('Error getting payroll run summary:', error);
      const notFound = error instanceof Error && /not found/i.test(error.message);
      res.status(notFound ? 404 : 500).json({
        success: false,
        message: notFound ? 'Payroll run not found' : 'Failed to get payroll run summary',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Generate bank file
   */
  static async generateBankFile(req: Request, res: Response) {
    try {
      const { payrollRunId } = req.params;
      const { bankTemplateId } = req.body;

      if (!bankTemplateId) {
        return res.status(400).json({
          success: false,
          message: 'Bank template ID is required',
          error: 'Please provide bankTemplateId in the request body'
        });
      }

      const csvContent = await PayrollService.generateBankFile(payrollRunId, bankTemplateId);

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="payroll_${payrollRunId}.csv"`);
      res.send(csvContent);
    } catch (error) {
      console.error('Error generating bank file:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to generate bank file',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Get employee payslip
   */
  static async getEmployeePayslip(req: Request, res: Response) {
    try {
      const { employeeId, payrollRunId } = req.params;

      const payslip = await PayrollService.getEmployeePayslip(employeeId, payrollRunId);

      if (!payslip) {
        return res.json({
          success: true,
          message: 'No payslip found for this employee and payroll run',
          data: null
        });
      }

      res.json({
        success: true,
        data: payslip
      });
    } catch (error) {
      console.error('Error getting employee payslip:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get employee payslip',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Create tax rule
   */
  static async createTaxRule(req: Request, res: Response) {
    try {
      const {
        name,
        type,
        rate,
        threshold,
        ceiling,
        effectiveDate,
        endDate,
        currencyId
      } = req.body;

      const createdById = (req as any).user.id;

      const taxRule = await prisma.taxRules.create({
        data: {
          name,
          type,
          rate: parseFloat(rate),
          threshold: threshold ? parseFloat(threshold) : null,
          ceiling: ceiling ? parseFloat(ceiling) : null,
          effectiveDate: new Date(effectiveDate),
          endDate: endDate ? new Date(endDate) : null,
          currencyId,
          createdById
        },
        include: {
          currency: true,
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          }
        }
      });

      res.status(201).json({
        success: true,
        message: 'Tax rule created successfully',
        data: taxRule
      });
    } catch (error) {
      console.error('Error creating tax rule:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to create tax rule',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Get tax rules
   */
  static async getTaxRules(req: Request, res: Response) {
    try {
      const { currencyId } = req.query;

      const whereClause: any = { isActive: true };
      if (currencyId) {
        whereClause.currencyId = currencyId;
      }

      const taxRules = await prisma.taxRules.findMany({
        where: whereClause,
        include: {
          currency: true,
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          }
        },
        orderBy: { effectiveDate: 'desc' }
      });

      res.json({
        success: true,
        data: taxRules
      });
    } catch (error) {
      console.error('Error getting tax rules:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get tax rules',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Create allowance type
   */
  static async createAllowanceType(req: Request, res: Response) {
    try {
      const method = String(req.body.calculationMethod || 'FIXED').toUpperCase();
      const calculationRate = req.body.calculationRate;
      if (!['FIXED', 'PERCENT_BASIC'].includes(method) || (method === 'PERCENT_BASIC' && (calculationRate === null || calculationRate === undefined || calculationRate === '' || !Number.isFinite(Number(calculationRate)) || Number(calculationRate) < 0 || Number(calculationRate) > 100))) return res.status(400).json({ success: false, message: 'Choose a calculation method and a rate between 0 and 100 percent.' });
      if (req.body.glAccountId) {
        const account = await prisma.chartOfAccounts.findFirst({ where: { id: req.body.glAccountId, isActive: true } });
        if (!account || !String(account.accountType).toLowerCase().includes('expense')) return res.status(400).json({ success: false, message: 'Choose an active expense account for the earning.' });
      }
      const {
        name,
        code,
        description,
        isTaxable
      } = req.body;

      const codeError = await componentCodeConflict(code, name);
      if (codeError) return res.status(409).json({ success: false, message: codeError });
      const createdById = (req as any).user.id;

      const allowanceType = await prisma.allowanceTypes.create({
        data: {
          name: String(name).trim(),
          code: String(code).trim().toUpperCase(),
          description,
          glAccountId: req.body.glAccountId || null,
          calculationMethod: method,
          calculationRate: method === 'PERCENT_BASIC' ? new Decimal(calculationRate) : null,
          isTaxable: isTaxable === 'true' || isTaxable === true,
          createdById
        },
        include: {
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          }
        }
      });

      res.status(201).json({
        success: true,
        message: 'Allowance type created successfully',
        data: allowanceType
      });
    } catch (error) {
      console.error('Error creating allowance type:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to create allowance type',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Get allowance types
   */
  static async getAllowanceTypes(req: Request, res: Response) {
    try {
      const allowanceTypes = await prisma.allowanceTypes.findMany({
        where: { isActive: true },
        include: {
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          }
        }
      });

      // Policy columns (UAT PAY-SAL-007/008) live outside the Prisma model.
      const policy: any[] = await prisma.$queryRawUnsafe('SELECT id, is_non_cash AS isNonCash, max_amount AS maxAmount FROM allowance_types').catch(() => []);
      const byId = new Map(policy.map((p: any) => [p.id, p]));
      for (const t of allowanceTypes as any[]) { const p: any = byId.get(t.id); t.isNonCash = !!Number(p?.isNonCash || 0); t.maxAmount = p?.maxAmount != null ? Number(p.maxAmount) : null; }
      res.json({
        success: true,
        data: allowanceTypes
      });
    } catch (error) {
      console.error('Error getting allowance types:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get allowance types',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Create deduction type
   */
  static async createDeductionType(req: Request, res: Response) {
    try {
      if (req.body.glAccountId) {
        const account = await prisma.chartOfAccounts.findFirst({ where: { id: req.body.glAccountId, isActive: true } });
        const isLoanRepayment = isEmployeeLoanRepaymentCode(req.body.code);
        const validType = isLoanRepayment
          ? String(account?.accountType || '').toLowerCase().includes('asset')
          : String(account?.accountType || '').toLowerCase().includes('liabil');
        if (!account || !validType) return res.status(400).json({ success: false, message: isLoanRepayment ? 'Choose an active employee-loan receivable asset account for this repayment.' : 'Choose an active liability account for the deduction.' });
      }
      const {
        name,
        code,
        description,
        rate,
        threshold,
        ceiling,
        isStatutory,
        effectiveDate,
        endDate,
        currencyId
      } = req.body;

      const codeError = await componentCodeConflict(code, name);
      if (codeError) return res.status(409).json({ success: false, message: codeError });
      if (!effectiveDate || Number.isNaN(new Date(effectiveDate).getTime())) {
        return res.status(400).json({ success: false, message: 'Enter the date this deduction takes effect.' });
      }
      if (endDate && new Date(endDate) < new Date(effectiveDate)) {
        return res.status(400).json({ success: false, message: 'The end date cannot be before the effective date.' });
      }
      const createdById = (req as any).user.id;

      // Validate that statutory deductions don't require employee assignment
      if (isStatutory === true || isStatutory === 'true') {
        // Statutory deductions apply to ALL employees automatically
        // No employee assignment needed
      }

      const deductionType = await prisma.deductionTypes.create({
        data: {
          name: String(name).trim(),
          code: String(code).trim().toUpperCase(),
          description,
          glAccountId: req.body.glAccountId || null,
          rate: new Decimal(rate || 0),
          threshold: threshold ? new Decimal(threshold) : null,
          ceiling: ceiling ? new Decimal(ceiling) : null,
          isStatutory: isStatutory === 'true' || isStatutory === true,
          effectiveDate: new Date(effectiveDate),
          endDate: endDate ? new Date(endDate) : null,
          currencyId,
          createdById
        },
        include: {
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          },
          currency: {
            select: { code: true, name: true, symbol: true }
          }
        }
      });

      res.status(201).json({
        success: true,
        message: 'Deduction type created successfully',
        data: deductionType
      });
    } catch (error) {
      console.error('Error creating deduction type:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to create deduction type',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Get deduction types
   */
  static async getDeductionTypes(req: Request, res: Response) {
    try {
      const deductionTypes = await prisma.deductionTypes.findMany({
        where: { isActive: true },
        include: {
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          },
          currency: {
            select: { code: true, name: true, symbol: true }
          },
          employeeDeductions: {
            where: { isActive: true },
            select: {
              id: true,
              employeeId: true,
              amount: true,
              rate: true,
              isActive: true,
              effectiveDate: true,
              endDate: true,
              employee: {
                select: {
                  id: true,
                  employeeNumber: true,
                  isActive: true,
                  terminated: true,
                  user: {
                    select: {
                      firstName: true,
                      lastName: true,
                      email: true
                    }
                  }
                }
              }
            }
          }
        }
      });

      // Clean up the response to only show meaningful employee deduction data
      const cleanedDeductionTypes = deductionTypes.map(deductionType => ({
        ...deductionType,
        employeeDeductions: deductionType.employeeDeductions.map(empDed => {
          const cleanedEmpDed: any = {
            id: empDed.id,
            employeeId: empDed.employeeId,
            isActive: empDed.isActive,
            effectiveDate: empDed.effectiveDate,
            endDate: empDed.endDate,
            employee: empDed.employee
          };
          
          // Only include amount/rate if they have values (custom overrides)
          if (empDed.amount) cleanedEmpDed.amount = empDed.amount;
          if (empDed.rate) cleanedEmpDed.rate = empDed.rate;
          
          return cleanedEmpDed;
        })
      }));

      res.json({
        success: true,
        data: cleanedDeductionTypes
      });
    } catch (error) {
      console.error('Error getting deduction types:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get deduction types',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Get single deduction type with employees
   */
  static async getDeductionType(req: Request, res: Response) {
    try {
      const { id } = req.params;

      const deductionType = await prisma.deductionTypes.findUnique({
        where: { id },
        include: {
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          },
          currency: {
            select: { code: true, name: true, symbol: true }
          },
          employeeDeductions: {
            where: { isActive: true },
            select: {
              id: true,
              employeeId: true,
              amount: true,
              rate: true,
              isActive: true,
              effectiveDate: true,
              endDate: true,
              employee: {
                select: {
                  id: true,
                  employeeNumber: true,
                  isActive: true,
                  terminated: true,
                  user: {
                    select: {
                      firstName: true,
                      lastName: true,
                      email: true
                    }
                  }
                }
              }
            }
          }
        }
      });

      if (!deductionType) {
        return res.status(404).json({
          success: false,
          message: 'Deduction type not found'
        });
      }

      // Clean up the response to only show meaningful employee deduction data
      const cleanedDeductionType = {
        ...deductionType,
        employeeDeductions: deductionType.employeeDeductions.map(empDed => {
          const cleanedEmpDed: any = {
            id: empDed.id,
            employeeId: empDed.employeeId,
            isActive: empDed.isActive,
            effectiveDate: empDed.effectiveDate,
            endDate: empDed.endDate,
            employee: empDed.employee
          };
          
          // Only include amount/rate if they have values (custom overrides)
          if (empDed.amount) cleanedEmpDed.amount = empDed.amount;
          if (empDed.rate) cleanedEmpDed.rate = empDed.rate;
          
          return cleanedEmpDed;
        })
      };

      res.json({
        success: true,
        data: cleanedDeductionType
      });
    } catch (error) {
      console.error('Error getting deduction type:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get deduction type',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Assign employees to deduction type (Non-Statutory Only)
   */
  static async assignEmployeesToDeduction(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const { employeeIds, amount, rate } = req.body;

      // Check if deduction type exists and is not statutory
      const deductionType = await prisma.deductionTypes.findUnique({
        where: { id }
      });

      if (!deductionType) {
        return res.status(404).json({
          success: false,
          message: 'Deduction type not found'
        });
      }

      if (deductionType.isStatutory) {
        return res.status(400).json({
          success: false,
          message: 'Cannot assign employees to statutory deductions. Statutory deductions apply to all employees automatically.'
        });
      }

      for (const employeeId of employeeIds) {
        const row = await prisma.employee.findUnique({
          where: { id: employeeId },
          select: { id: true, employeeNumber: true, terminated: true }
        });
        if (!row) {
          return res.status(400).json({ success: false, message: `Employee not found: ${employeeId}` });
        }
        if (row.terminated) {
          return res.status(400).json({
            success: false,
            message: `Cannot assign deductions to a terminated employee (${row.employeeNumber || row.id}).`
          });
        }
      }

      // Create employee deductions
      const employeeDeductions = [];
      for (const employeeId of employeeIds) {
        const employeeDeduction = await prisma.employeeDeduction.create({
          data: {
            employeeId,
            deductionTypeId: id,
            amount: amount ? new Decimal(amount) : null,
            rate: rate ? new Decimal(rate) : null, // Only set if custom rate provided
            effectiveDate: new Date() // Use current date as assignment date
          },
          include: {
            employee: {
              select: {
                id: true,
                employeeNumber: true,
                user: {
                  select: {
                    firstName: true,
                    lastName: true,
                    email: true
                  }
                }
              }
            }
          }
        });
        employeeDeductions.push(employeeDeduction);
      }

      res.json({
        success: true,
        message: 'Employees assigned to deduction type successfully',
        data: employeeDeductions
      });
    } catch (error) {
      console.error('Error assigning employees to deduction:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to assign employees to deduction type',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Remove employees from deduction type (Non-Statutory Only)
   */
  static async removeEmployeesFromDeduction(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const { employeeIds } = req.body;

      // Check if deduction type exists and is not statutory
      const deductionType = await prisma.deductionTypes.findUnique({
        where: { id }
      });

      if (!deductionType) {
        return res.status(404).json({
          success: false,
          message: 'Deduction type not found'
        });
      }

      if (deductionType.isStatutory) {
        return res.status(400).json({
          success: false,
          message: 'Cannot remove employees from statutory deductions. Statutory deductions apply to all employees automatically.'
        });
      }

      // Remove employee deductions
      const removedCount = await prisma.employeeDeduction.deleteMany({
        where: {
          deductionTypeId: id,
          employeeId: { in: employeeIds }
        }
      });

      // Get remaining employees
      const remainingEmployees = await prisma.employeeDeduction.findMany({
        where: { deductionTypeId: id },
        include: {
          employee: {
            select: {
              id: true,
              employeeNumber: true,
              user: {
                select: {
                  firstName: true,
                  lastName: true,
                  email: true
                }
              }
            }
          }
        }
      });

      res.json({
        success: true,
        message: 'Employees removed from deduction type successfully',
        data: {
          removedCount: removedCount.count,
          remainingEmployees
        }
      });
    } catch (error) {
      console.error('Error removing employees from deduction:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to remove employees from deduction type',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Create bank file template
   */
  static async createBankFileTemplate(req: Request, res: Response) {
    try {
      const {
        name,
        bankName,
        delimiter,
        hasHeader,
        columnOrder
      } = req.body;

      const createdById = (req as any).user.id;

      const bankTemplate = await prisma.bankFileTemplate.create({
        data: {
          name,
          bankName,
          delimiter: delimiter || ',',
          hasHeader: hasHeader === 'true' || hasHeader === true,
          columnOrder: JSON.stringify(columnOrder),
          createdById
        },
        include: {
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          }
        }
      });

      res.status(201).json({
        success: true,
        message: 'Bank file template created successfully',
        data: bankTemplate
      });
    } catch (error) {
      console.error('Error creating bank file template:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to create bank file template',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Get bank file templates
   */
  static async getBankFileTemplates(req: Request, res: Response) {
    try {
      const bankTemplates = await prisma.bankFileTemplate.findMany({
        where: { isActive: true },
        include: {
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          }
        }
      });

      res.json({
        success: true,
        data: bankTemplates
      });
    } catch (error) {
      console.error('Error getting bank file templates:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get bank file templates',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  // ===== EMPLOYEE PORTAL ENDPOINTS =====

  /**
   * Get employee's own payroll information
   */
  static async getEmployeePayrollInfo(req: Request, res: Response) {
    try {
      const userId = (req as any).user.id;

      // Find employee record for this user
      const employee = await prisma.employee.findUnique({
        where: { userId },
        include: {
          user: {
            select: { firstName: true, lastName: true, email: true }
          },
          currency: true,
          salaryStructures: {
            where: { isActive: true },
            include: { allowanceType: true }
          },
          leaveBalances: true
        }
      });

      if (!employee) {
        // No linked employee record: a clean empty self-service view, not an error.
        return res.json({ success: true, data: null });
      }
      if (employee.terminated) {
        return res.status(403).json({
          success: false,
          message: 'This employment has been terminated. Payroll self-service is not available.'
        });
      }

      res.json({
        success: true,
        data: formatEmployeeForApi(employee)
      });
    } catch (error) {
      console.error('Error getting employee payroll info:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get employee payroll info',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Get employee's payslips
   */
  static async getEmployeePayslips(req: Request, res: Response) {
    try {
      const userId = (req as any).user.id;
      const { page = 1, limit = 10 } = req.query;

      // Find employee record for this user
      const employee = await prisma.employee.findUnique({
        where: { userId }
      });

      if (!employee) {
        return res.json({ success: true, data: [] });
      }
      if (employee.terminated) {
        return res.status(403).json({
          success: false,
          message: 'This employment has been terminated. Payslip self-service is not available.'
        });
      }

      const skip = (Number(page) - 1) * Number(limit);

      const payslips = await prisma.payslip.findMany({
        where: { employeeId: employee.id },
        include: {
          employee: {
            include: {
              user: {
                select: {
                  firstName: true,
                  lastName: true,
                  email: true
                }
              },
              currency: true
            }
          },
          payrollRun: {
            select: {
              id: true,
              name: true,
              payPeriod: true,
              startDate: true,
              endDate: true,
              status: true
            }
          },
          currency: true
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: Number(limit)
      });

      // Transform payslips to include all employee fields and company name
      const transformedPayslips = payslips.map(payslip => ({
        id: payslip.id,
        employeeId: payslip.employeeId,
        payrollRunId: payslip.payrollRunId,
        grossPay: payslip.grossPay,
        totalDeductions: payslip.totalDeductions,
        netPay: payslip.netPay,
        currencyId: payslip.currencyId,
        createdAt: payslip.createdAt,
        updatedAt: payslip.updatedAt,
        // Employee details with all fields
        employee: {
          id: payslip.employee.id,
          userId: payslip.employee.userId,
          employeeNumber: payslip.employee.employeeNumber,
          bankName: payslip.employee.bankName,
          branchCode: payslip.employee.branchCode,
          accountNumber: payslip.employee.accountNumber,
          basicSalary: payslip.employee.basicSalary,
          currencyId: payslip.employee.currencyId,
          idNumber: payslip.employee.idNumber,
          nextOfKin: payslip.employee.nextOfKin,
          nextOfKinContact: payslip.employee.nextOfKinContact,
          address: payslip.employee.address,
          pictureUrl: payslip.employee.pictureUrl,
          isActive: payslip.employee.isActive,
          createdAt: payslip.employee.createdAt,
          updatedAt: payslip.employee.updatedAt,
          user: payslip.employee.user,
          currency: payslip.employee.currency
        },
        payrollRun: payslip.payrollRun,
        currency: payslip.currency,
        // Company information
        companyName: companyNameFullFromEnv()
      }));

      const total = await prisma.payslip.count({
        where: { employeeId: employee.id }
      });

      res.json({
        success: true,
        data: transformedPayslips,
        pagination: {
          page: Number(page),
          limit: Number(limit),
          total,
          pages: Math.ceil(total / Number(limit))
        }
      });
    } catch (error) {
      console.error('Error getting employee payslips:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get employee payslips',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Get employee's leave balances
   */
  static async getEmployeeLeaveBalances(req: Request, res: Response) {
    try {
      const userId = (req as any).user.id;

      // Find employee record for this user
      const employee = await prisma.employee.findUnique({
        where: { userId }
      });

      if (!employee) {
        return res.json({ success: true, data: [] });
      }
      if (employee.terminated) {
        return res.status(403).json({
          success: false,
          message: 'This employment has been terminated. Leave self-service is not available.'
        });
      }

      const leaveBalances = await prisma.leaveBalance.findMany({
        where: { employeeId: employee.id },
        include: { currency: true },
        orderBy: { leaveType: 'asc' }
      });

      res.json({
        success: true,
        data: leaveBalances
      });
    } catch (error) {
      console.error('Error getting employee leave balances:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get employee leave balances',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  // ===== SALARY STRUCTURE MANAGEMENT =====

  /**
   * Create salary structure for employee
   */
  static async createSalaryStructure(req: Request, res: Response) {
    try {
      const {
        employeeId,
        allowanceTypeId,
        amount,
        currencyId,
        effectiveDate,
        endDate
      } = req.body;

      const start = new Date(effectiveDate);
      const end = endDate ? new Date(endDate) : null;
      const amountNum = parseFloat(amount);
      if (!employeeId || !allowanceTypeId || Number.isNaN(start.getTime()) || (end && (Number.isNaN(end.getTime()) || end < start))) {
        return res.status(400).json({ success: false, message: 'Choose an employee, an earning and valid effective dates.' });
      }
      if (!Number.isFinite(amountNum) || amountNum < 0) {
        return res.status(400).json({ success: false, message: 'Enter an amount of zero or more.' });
      }
      // The same earning twice over overlapping dates would pay it twice (PAY-SAL-010).
      const duplicate = await prisma.salaryStructure.findFirst({
        where: { employeeId, allowanceTypeId, isActive: true, ...(end ? { effectiveDate: { lte: end } } : {}), OR: [{ endDate: null }, { endDate: { gte: start } }] },
        select: { id: true },
      });
      if (duplicate) {
        return res.status(409).json({ success: false, message: 'This employee already has this earning for an overlapping period. End or edit the existing line instead.' });
      }

      const salaryStructure = await prisma.salaryStructure.create({
        data: {
          employeeId,
          allowanceTypeId,
          amount: parseFloat(amount),
          currencyId,
          effectiveDate: new Date(effectiveDate),
          endDate: endDate ? new Date(endDate) : null
        },
        include: {
          employee: {
            include: {
              user: {
                select: { firstName: true, lastName: true, email: true }
              }
            }
          },
          allowanceType: true,
          currency: true
        }
      });

      res.status(201).json({
        success: true,
        message: 'Salary structure created successfully',
        data: salaryStructure
      });
    } catch (error) {
      console.error('Error creating salary structure:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to create salary structure',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Get salary structures for employee
   */
  static async getEmployeeSalaryStructures(req: Request, res: Response) {
    try {
      const { employeeId } = req.params;
      const { active = 'true' } = req.query;

      const whereClause: any = { employeeId };
      if (active === 'true') {
        whereClause.isActive = true;
      }

      const salaryStructures = await prisma.salaryStructure.findMany({
        where: whereClause,
        include: {
          employee: {
            include: {
              user: {
                select: { firstName: true, lastName: true, email: true }
              }
            }
          },
          allowanceType: true,
          currency: true
        },
        orderBy: { effectiveDate: 'desc' }
      });

      res.json({
        success: true,
        data: salaryStructures
      });
    } catch (error) {
      console.error('Error getting salary structures:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get salary structures',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Update salary structure
   */
  static async updateSalaryStructure(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const {
        allowanceTypeId,
        amount,
        currencyId,
        isActive,
        effectiveDate,
        endDate
      } = req.body;

      const salaryStructure = await prisma.salaryStructure.update({
        where: { id },
        data: {
          allowanceTypeId,
          amount: amount ? parseFloat(amount) : undefined,
          currencyId,
          isActive: isActive !== undefined ? isActive : undefined,
          effectiveDate: effectiveDate ? new Date(effectiveDate) : undefined,
          endDate: endDate ? new Date(endDate) : undefined
        },
        include: {
          employee: {
            include: {
              user: {
                select: { firstName: true, lastName: true, email: true }
              }
            }
          },
          allowanceType: true,
          currency: true
        }
      });

      res.json({
        success: true,
        message: 'Salary structure updated successfully',
        data: salaryStructure
      });
    } catch (error) {
      console.error('Error updating salary structure:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to update salary structure',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Delete salary structure
   */
  static async deleteSalaryStructure(req: Request, res: Response) {
    try {
      const { id } = req.params;

      await prisma.salaryStructure.delete({
        where: { id }
      });

      res.json({
        success: true,
        message: 'Salary structure deleted successfully'
      });
    } catch (error) {
      console.error('Error deleting salary structure:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to delete salary structure',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  // ===== LEAVE BALANCE MANAGEMENT =====

  /**
   * Create or update leave balance
   */
  static async updateLeaveBalance(req: Request, res: Response) {
    try {
      const {
        employeeId,
        leaveType,
        balance,
      } = req.body;

      const normalizedType = String(leaveType || "").trim().toUpperCase();
      const parsedBalance = Number(balance);
      if (!employeeId || !/^[A-Z][A-Z0-9_]{1,39}$/.test(normalizedType) || !Number.isFinite(parsedBalance) || parsedBalance < 0) {
        return res.status(400).json({ success: false, message: "Choose an employee and leave type, and enter a non-negative balance." });
      }
      const employee = await prisma.employee.findFirst({
        where: { id: String(employeeId), isActive: true, terminated: false },
        select: { id: true },
      });
      if (!employee) {
        return res.status(400).json({ success: false, message: "Choose an active employee." });
      }

      // First, try to find existing leave balance
      const existingBalance = await prisma.leaveBalance.findFirst({
        where: {
          employeeId: employee.id,
          leaveType: normalizedType,
        }
      });

      // Leave ledger (UAT PAY-LVE): opening or manual adjustment row so the balance history is complete.
      await prisma.$executeRawUnsafe(
        'INSERT INTO payroll_leave_transactions (id, employee_id, leave_type, entry_type, days, opening_balance, closing_balance, note, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
        `plt_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`, employee.id, normalizedType, existingBalance ? 'ADJUSTMENT' : 'OPENING',
        (parsedBalance - Number(existingBalance?.balance || 0)).toFixed(2), Number(existingBalance?.balance || 0).toFixed(2), parsedBalance.toFixed(2),
        existingBalance ? 'Manual balance adjustment' : 'Opening balance', (req as any).user?.id || null,
      ).catch((e: any) => console.warn('[Payroll] leave ledger write failed', e?.message));

      let leaveBalance;
      if (existingBalance) {
        // Update existing balance
        leaveBalance = await prisma.leaveBalance.update({
          where: { id: existingBalance.id },
          data: {
            balance: parsedBalance,
          },
          include: {
            employee: {
              include: {
                user: {
                  select: { firstName: true, lastName: true, email: true }
                }
              }
            },
            currency: true
          }
        });
      } else {
        // Create new balance
        leaveBalance = await prisma.leaveBalance.create({
          data: {
            employeeId: employee.id,
            leaveType: normalizedType,
            balance: parsedBalance,
          },
          include: {
            employee: {
              include: {
                user: {
                  select: { firstName: true, lastName: true, email: true }
                }
              }
            },
            currency: true
          }
        });
      }

      res.json({
        success: true,
        message: 'Leave balance updated successfully',
        data: leaveBalance
      });
    } catch (error) {
      console.error('Error updating leave balance:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to update leave balance',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /** Active employee options for the Leave & Benefits balance form. */
  static async getLeaveBalanceEmployees(_req: Request, res: Response) {
    try {
      const employees = await prisma.employee.findMany({
        where: { isActive: true, terminated: false },
        select: {
          id: true,
          employeeNumber: true,
          departmentCode: true,
          user: { select: { firstName: true, lastName: true } },
        },
        orderBy: [{ user: { firstName: "asc" } }, { user: { lastName: "asc" } }],
      });
      res.json({ success: true, data: employees });
    } catch (error) {
      console.error("Error getting leave balance employee options:", error);
      res.status(500).json({ success: false, message: "Could not load active employees." });
    }
  }

  /**
   * Get all leave balances
   */
  static async getAllLeaveBalances(req: Request, res: Response) {
    try {
      const { employeeId } = req.query;

      const whereClause: any = {};
      if (employeeId) {
        whereClause.employeeId = employeeId;
      }

      const leaveBalances = await prisma.leaveBalance.findMany({
        where: whereClause,
        include: {
          employee: {
            include: {
              user: {
                select: { firstName: true, lastName: true, email: true }
              }
            }
          },
          currency: true
        },
        orderBy: [
          { employee: { user: { firstName: 'asc' } } },
          { leaveType: 'asc' }
        ]
      });

      res.json({
        success: true,
        data: leaveBalances
      });
    } catch (error) {
      console.error('Error getting leave balances:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get leave balances',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  // ===== ADMIN CONFIGURATION ENDPOINTS =====

  /**
   * Update tax rule
   */
  static async updateTaxRule(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const {
        name,
        type,
        rate,
        threshold,
        ceiling,
        isActive,
        effectiveDate,
        endDate,
        currencyId
      } = req.body;

      const taxRule = await prisma.taxRules.update({
        where: { id },
        data: {
          name,
          type,
          rate: rate !== undefined ? parseFloat(rate) : undefined,
          threshold: threshold === undefined ? undefined : threshold === null || threshold === '' ? null : parseFloat(threshold),
          ceiling: ceiling === undefined ? undefined : ceiling === null || ceiling === '' ? null : parseFloat(ceiling),
          isActive: isActive !== undefined ? isActive : undefined,
          effectiveDate: effectiveDate ? new Date(effectiveDate) : undefined,
          endDate: endDate === undefined ? undefined : endDate ? new Date(endDate) : null,
          currencyId
        },
        include: {
          currency: true,
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          }
        }
      });

      res.json({
        success: true,
        message: 'Tax rule updated successfully',
        data: taxRule
      });
    } catch (error) {
      console.error('Error updating tax rule:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to update tax rule',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Delete tax rule
   */
  static async deleteTaxRule(req: Request, res: Response) {
    try {
      const { id } = req.params;

      await prisma.taxRules.delete({
        where: { id }
      });

      res.json({
        success: true,
        message: 'Tax rule deleted successfully'
      });
    } catch (error) {
      console.error('Error deleting tax rule:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to delete tax rule',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Update allowance type
   */
  static async updateAllowanceType(req: Request, res: Response) {
    try {
      const existing = await prisma.allowanceTypes.findUnique({ where: { id: req.params.id } });
      if (!existing) return res.status(404).json({ success: false, message: 'Earning component not found.' });
      const method = String(req.body.calculationMethod ?? existing.calculationMethod ?? 'FIXED').toUpperCase();
      const calculationRate = req.body.calculationRate === undefined ? existing.calculationRate : req.body.calculationRate;
      if (!['FIXED', 'PERCENT_BASIC'].includes(method) || (method === 'PERCENT_BASIC' && (calculationRate === null || calculationRate === undefined || calculationRate === '' || !Number.isFinite(Number(calculationRate)) || Number(calculationRate) < 0 || Number(calculationRate) > 100))) return res.status(400).json({ success: false, message: 'Choose a calculation method and a rate between 0 and 100 percent.' });
      if (req.body.glAccountId) {
        const account = await prisma.chartOfAccounts.findFirst({ where: { id: req.body.glAccountId, isActive: true } });
        if (!account || !String(account.accountType).toLowerCase().includes('expense')) return res.status(400).json({ success: false, message: 'Choose an active expense account for the earning.' });
      }
      const { id } = req.params;
      const {
        name,
        code,
        description,
        isTaxable,
        isActive
      } = req.body;

      const codeError = await componentCodeConflict(code, name, id, false);
      if (codeError) return res.status(409).json({ success: false, message: codeError });

      const allowanceType = await prisma.allowanceTypes.update({
        where: { id },
        data: {
          name,
          code,
          description,
          glAccountId: req.body.glAccountId === undefined ? undefined : req.body.glAccountId || null,
          calculationMethod: method,
          calculationRate: method === 'PERCENT_BASIC' ? new Decimal(calculationRate) : null,
          isTaxable: isTaxable !== undefined ? isTaxable : undefined,
          isActive: isActive !== undefined ? isActive : undefined
        },
        include: {
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          }
        }
      });

      res.json({
        success: true,
        message: 'Allowance type updated successfully',
        data: allowanceType
      });
    } catch (error) {
      console.error('Error updating allowance type:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to update allowance type',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Delete allowance type
   */
  static async deleteAllowanceType(req: Request, res: Response) {
    try {
      const { id } = req.params;

      await prisma.allowanceTypes.delete({
        where: { id }
      });

      res.json({
        success: true,
        message: 'Allowance type deleted successfully'
      });
    } catch (error) {
      console.error('Error deleting allowance type:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to delete allowance type',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Update deduction type
   */
  static async updateDeductionType(req: Request, res: Response) {
    try {
      const existing = await prisma.deductionTypes.findUnique({ where: { id: req.params.id }, select: { code: true } });
      if (!existing) return res.status(404).json({ success: false, message: 'Deduction component not found.' });
      if (req.body.glAccountId) {
        const account = await prisma.chartOfAccounts.findFirst({ where: { id: req.body.glAccountId, isActive: true } });
        const code = req.body.code === undefined ? existing.code : req.body.code;
        const isLoanRepayment = isEmployeeLoanRepaymentCode(code);
        const validType = isLoanRepayment
          ? String(account?.accountType || '').toLowerCase().includes('asset')
          : String(account?.accountType || '').toLowerCase().includes('liabil');
        if (!account || !validType) return res.status(400).json({ success: false, message: isLoanRepayment ? 'Choose an active employee-loan receivable asset account for this repayment.' : 'Choose an active liability account for the deduction.' });
      }
      const { id } = req.params;
      const {
        name,
        code,
        description,
        rate,
        threshold,
        ceiling,
        isStatutory,
        isActive,
        effectiveDate,
        endDate,
        currencyId
      } = req.body;

      const codeError = await componentCodeConflict(code, name, id, false);
      if (codeError) return res.status(409).json({ success: false, message: codeError });

      const updateData: any = {
        name,
        code: code === undefined ? undefined : String(code).trim().toUpperCase(),
        description,
        glAccountId: req.body.glAccountId === undefined ? undefined : req.body.glAccountId || null,
        isStatutory: isStatutory === undefined ? undefined : isStatutory === 'true' || isStatutory === true,
        isActive: isActive === undefined ? undefined : isActive === 'true' || isActive === true
      };

      // Only update fields that are provided
      if (rate !== undefined) updateData.rate = new Decimal(rate);
      if (threshold !== undefined) updateData.threshold = threshold ? new Decimal(threshold) : null;
      if (ceiling !== undefined) updateData.ceiling = ceiling ? new Decimal(ceiling) : null;
      if (effectiveDate !== undefined) updateData.effectiveDate = new Date(effectiveDate);
      if (endDate !== undefined) updateData.endDate = endDate ? new Date(endDate) : null;
      if (currencyId !== undefined) updateData.currencyId = currencyId;

      const deductionType = await prisma.deductionTypes.update({
        where: { id },
        data: updateData,
        include: {
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          },
          currency: {
            select: { code: true, name: true, symbol: true }
          }
        }
      });

      res.json({
        success: true,
        message: 'Deduction type updated successfully',
        data: deductionType
      });
    } catch (error) {
      console.error('Error updating deduction type:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to update deduction type',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Delete deduction type
   */
  static async deleteDeductionType(req: Request, res: Response) {
    try {
      const { id } = req.params;

      await prisma.deductionTypes.delete({
        where: { id }
      });

      res.json({
        success: true,
        message: 'Deduction type deleted successfully'
      });
    } catch (error) {
      console.error('Error deleting deduction type:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to delete deduction type',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Update bank file template
   */
  static async updateBankFileTemplate(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const {
        name,
        bankName,
        delimiter,
        hasHeader,
        columnOrder,
        isActive
      } = req.body;

      const bankTemplate = await prisma.bankFileTemplate.update({
        where: { id },
        data: {
          name,
          bankName,
          delimiter,
          hasHeader: hasHeader !== undefined ? hasHeader : undefined,
          columnOrder: columnOrder ? JSON.stringify(columnOrder) : undefined,
          isActive: isActive !== undefined ? isActive : undefined
        },
        include: {
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          }
        }
      });

      res.json({
        success: true,
        message: 'Bank file template updated successfully',
        data: bankTemplate
      });
    } catch (error) {
      console.error('Error updating bank file template:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to update bank file template',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Delete bank file template
   */
  static async deleteBankFileTemplate(req: Request, res: Response) {
    try {
      const { id } = req.params;

      await prisma.bankFileTemplate.delete({
        where: { id }
      });

      res.json({
        success: true,
        message: 'Bank file template deleted successfully'
      });
    } catch (error) {
      console.error('Error deleting bank file template:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to delete bank file template',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Get all payroll runs
   */
  static async getAllPayrollRuns(req: Request, res: Response) {
    try {
      const { page = 1, limit = 10, status } = req.query;

      const whereClause: any = {};
      // PAY-INT-008: runs of employers the user is not granted are not listed.
      const hiddenRuns = await (await import('../services/payroll/PayrollEmployerEntityService')).PayrollEmployerEntityService.hiddenRunIds((req as any).user?.id);
      if (hiddenRuns.size) whereClause.id = { notIn: [...hiddenRuns] };
      if (status) {
        whereClause.status = status;
      }

      const skip = (Number(page) - 1) * Number(limit);

      const payrollRuns = await prisma.payrollRun.findMany({
        where: whereClause,
        include: {
          currency: true,
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          },
          _count: {
            select: { employeePayrolls: true, payslips: true }
          }
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: Number(limit)
      });

      const total = await prisma.payrollRun.count({
        where: whereClause
      });

      const calendarRunIds = payrollRuns.map((run: any) => String(run.id));
      const calendarRows: any[] = calendarRunIds.length
        ? await prisma.$queryRawUnsafe(
            `SELECT pr.id AS runId, cp.id AS calendarPeriodId, cp.period_label AS periodLabel,
                    cp.period_start AS periodStart, cp.period_end AS periodEnd, cp.status AS periodStatus,
                    pg.id AS payGroupId, pg.name AS payGroupName, pg.code AS payGroupCode, pg.frequency AS payGroupFrequency
               FROM payroll_runs pr
               LEFT JOIN payroll_calendar_periods cp ON cp.id = pr.calendar_period_id
               LEFT JOIN payroll_pay_groups pg ON pg.id = cp.pay_group_id
              WHERE pr.id IN (${calendarRunIds.map(() => '?').join(',')})`,
            ...calendarRunIds,
          )
        : [];
      const calendarByRun = new Map(calendarRows.map((row: any) => [String(row.runId), row]));

      // Per-currency components, from the legs.
      //
      // The module's command centre shows a "USD component" and a "local
      // component" card for the latest run, and neither figure existed in this
      // payload. The UI fell back to totalGrossPay for USD -- which is the
      // COMBINED figure, so it overstated the USD component by the converted
      // ZiG -- and computed ZiG as gross * fxRate gated on `dualCurrency`, a
      // flag that is false on every run in this database. So ZiG rendered as 0
      // while each run carried 155,772.24 ZiG in legs.
      //
      // employee_payroll_legs is the only place the real split lives.
      const runIds = payrollRuns.map((r: any) => r.id);
      const legTotals: any[] = runIds.length
        ? await prisma.$queryRawUnsafe(
            `SELECT ep.payrollRunId AS runId, l.currency_code AS currencyCode,
                    SUM(l.gross_pay) AS gross, SUM(l.net_pay) AS net,
                    SUM(l.total_deductions) AS deductions
               FROM employee_payroll_legs l
               JOIN employee_payrolls ep ON ep.id = l.employee_payroll_id
              WHERE ep.payrollRunId IN (${runIds.map(() => '?').join(',')})
              GROUP BY ep.payrollRunId, l.currency_code`,
            ...runIds
          )
        : [];

      const componentsByRun = new Map<string, Record<string, any>>();
      for (const row of legTotals) {
        const forRun = componentsByRun.get(row.runId) || {};
        forRun[String(row.currencyCode).toUpperCase()] = {
          gross: Number(row.gross) || 0,
          net: Number(row.net) || 0,
          deductions: Number(row.deductions) || 0,
        };
        componentsByRun.set(row.runId, forRun);
      }

      const runsWithComponents = payrollRuns.map((r: any) => {
        const components = componentsByRun.get(r.id) || {};
        const currencies = Object.keys(components);
        const calendar = calendarByRun.get(String(r.id)) as any;
        return {
          ...r,
          calendarPeriod: calendar?.calendarPeriodId ? {
            id: calendar.calendarPeriodId,
            periodLabel: calendar.periodLabel,
            periodStart: calendar.periodStart,
            periodEnd: calendar.periodEnd,
            status: calendar.periodStatus,
            payGroup: calendar.payGroupId ? {
              id: calendar.payGroupId,
              name: calendar.payGroupName,
              code: calendar.payGroupCode,
              frequency: calendar.payGroupFrequency,
            } : null,
          } : null,
          currencyComponents: components,
          // null, not 0, when the run has no legs in that currency at all —
          // so the UI can say "not recorded" rather than assert a zero.
          grossUsdComponent: components.USD ? components.USD.gross : null,
          grossZigComponent: components.ZIG ? components.ZIG.gross : null,
          isDualCurrency: currencies.length > 1,
        };
      });

      res.json({
        success: true,
        data: runsWithComponents,
        pagination: {
          page: Number(page),
          limit: Number(limit),
          total,
          pages: Math.ceil(total / Number(limit))
        }
      });
    } catch (error) {
      console.error('Error getting payroll runs:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to get payroll runs',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Update employee
   */
  static async updateEmployee(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const bankName = payrollFormField(req, 'bankName');
      const branchCode = payrollFormField(req, 'branchCode');
      const accountNumber = payrollFormField(req, 'accountNumber');
      const basicSalaryRaw = payrollFormField(req, 'basicSalary');
      const currencyId = payrollFormField(req, 'currencyId');
      const idNumber = payrollFormField(req, 'idNumber');
      const nextOfKin = payrollFormField(req, 'nextOfKin');
      const nextOfKinContact = payrollFormField(req, 'nextOfKinContact');
      const address = payrollFormField(req, 'address');
      const employmentType = payrollFormField(req, 'employmentType');
      const grade = payrollFormField(req, 'grade');
      const nssaNumber = payrollFormField(req, 'nssaNumber');
      const taxResidence = payrollFormField(req, 'taxResidence');
      const roleId = payrollFormField(req, 'roleId');
      const mobileNumber = payrollFormField(req, 'mobileNumber');
      const userBranch = payrollFormField(req, 'branch');
      const costCentre = payrollFormField(req, 'costCentre');
      const departmentId = payrollFormField(req, 'departmentId');
      const salarySplitUsdRaw = payrollFormField(req, 'salarySplitUsdPct');
      const salarySplitZigRaw = payrollFormField(req, 'salarySplitZigPct');
      const lineManagerUserId = payrollFormField(req, 'lineManagerUserId');
      const contractEffectiveDateRaw = payrollFormField(req, 'contractEffectiveDate');
      const isActiveRaw = payrollFormField(req, 'isActive');

      let isActive: boolean | undefined;
      if (isActiveRaw !== undefined) {
        const lower = isActiveRaw.toLowerCase();
        if (lower === 'true' || lower === '1') isActive = true;
        else if (lower === 'false' || lower === '0') isActive = false;
        else {
          return res.status(400).json({
            success: false,
            message: 'isActive must be true or false'
          });
        }
      } else if (req.body?.isActive !== undefined && typeof req.body.isActive === 'boolean') {
        isActive = req.body.isActive;
      }

      const existing = await prisma.employee.findUnique({
        where: { id },
        include: { user: { select: { id: true, roleId: true, departmentId: true, mobileNumber: true, branch: true, costCentre: true, jobTitle: true } } },
      });
      if (!existing) {
        return res.status(404).json({ success: false, message: 'Employee not found' });
      }
      // Stale-write check (UAT PAY-SEC-011): a form opened before someone else saved this
      // employee must not silently overwrite their change (last-write-wins on salary).
      const expectedUpdatedAt = payrollFormField(req, 'expectedUpdatedAt');
      if (expectedUpdatedAt) {
        const expected = new Date(String(expectedUpdatedAt));
        // Any save after the stamp the form was opened with is a conflict, even within the same second.
        if (!Number.isNaN(expected.getTime()) && existing.updatedAt.getTime() !== expected.getTime()) {
          return res.status(409).json({
            success: false,
            code: 'EMPLOYEE_CHANGED_SINCE_OPENED',
            message: `${existing.employeeNumber || 'This employee'} was changed by someone else after you opened it. Reopen the record to see the latest values, then make your change again.`,
          });
        }
      }
      if (existing.terminated) {
        return res.status(400).json({
          success: false,
          message: 'This employee is terminated. Updates are not allowed except through a formal reinstatement process.'
        });
      }
      const actor = (req as any).user;
      const salaryCurrencyRaw = payrollFormField(req, 'salaryCurrency');
      const asksCompensationChange = basicSalaryRaw !== undefined || currencyId !== undefined || salarySplitUsdRaw !== undefined || salarySplitZigRaw !== undefined || salaryCurrencyRaw !== undefined;
      const asksBankOrStatutoryChange = [bankName, branchCode, accountNumber, idNumber, nssaNumber, taxResidence, payrollFormField(req, 'zimraBpNumber')].some((value) => value !== undefined);
      if (asksCompensationChange && !userHasEffectivePermission(actor, 'payroll.components.manage')) {
        return res.status(403).json({ success: false, message: 'Your Payroll role cannot change employee compensation.' });
      }
      if (asksBankOrStatutoryChange && !userHasEffectivePermission(actor, 'payroll.tax.manage')) {
        return res.status(403).json({ success: false, message: 'Your Payroll role cannot change bank or statutory details.' });
      }
      if (isActive === true) {
        /* allow */
      } else if (isActive === false) {
        const performedBy = (req as any).user;
        if (!performedBy?.id) {
          return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        const out = await EmployeeTerminationService.terminateEmployee({
          employeeId: id,
          performedBy,
          reason: 'Deactivated via employee update (isActive set to false)'
        });
        return res.json({
          success: true,
          message: 'Employee deactivated; treated as termination (payroll, scorecards, contracts, turnover KPI).',
          data: formatEmployeeForApi(out.employee)
        });
      }

      const hasPictureFile = Boolean((req as { file?: Express.Multer.File }).file?.buffer?.length);
      let pictureUrl: string | null | undefined;
      if (hasPictureFile) {
        try {
          pictureUrl = await resolveEmployeePictureUrl(req);
        } catch (uploadErr) {
          return res.status(400).json({
            success: false,
            message: uploadErr instanceof Error ? uploadErr.message : 'Picture upload failed'
          });
        }
      } else if (isEmployeePictureUrlFieldPresent(req)) {
        // Empty pictureUrl in form-data means user removed the photo.
        pictureUrl = resolveEmployeePictureUrlFromFormField(req);
      }

      const data: Record<string, unknown> = {};
      const payGroupId = payrollFormField(req, 'payGroupId');
      let resolvedPayGroupId: string | null | undefined;
      if (payGroupId !== undefined) {
        if (payGroupId) {
          const payGroup = await prisma.payrollPayGroup.findFirst({ where: { id: payGroupId, isActive: true }, select: { id: true } });
          if (!payGroup) return res.status(400).json({ success: false, message: 'Choose an active payroll pay group.' });
          resolvedPayGroupId = payGroup.id;
        } else {
          resolvedPayGroupId = null;
        }
      }
      if (bankName !== undefined) data.bankName = bankName;
      if (branchCode !== undefined) data.branchCode = branchCode;
      if (accountNumber !== undefined) data.accountNumber = accountNumber;
      if (currencyId !== undefined) data.currencyId = currencyId;
      // National ID and NSSA number identify one person (PAY-EMP-002).
      for (const [field, value, label] of [['idNumber', idNumber, 'National ID'], ['nssaNumber', nssaNumber, 'NSSA number']] as const) {
        const v = value === undefined || value === null ? '' : String(value).trim();
        if (!v) continue;
        const clash = await prisma.employee.findFirst({ where: { [field]: v, id: { not: existing.id } } as any, select: { employeeNumber: true } });
        if (clash) return res.status(409).json({ success: false, message: `${label} ${v} is already recorded for employee ${clash.employeeNumber}.` });
      }
      if (idNumber !== undefined) data.idNumber = idNumber;
      if (nextOfKin !== undefined) data.nextOfKin = nextOfKin;
      if (nextOfKinContact !== undefined) data.nextOfKinContact = nextOfKinContact;
      if (address !== undefined) data.address = address;
      if (employmentType !== undefined) data.employmentType = employmentType;
      if (grade !== undefined) data.grade = grade;
      if (nssaNumber !== undefined) data.nssaNumber = nssaNumber;
      if (taxResidence !== undefined) data.taxResidence = taxResidence;
      if (lineManagerUserId !== undefined) data.lineManagerUserId = lineManagerUserId || null;
      const zimraBpNumber = payrollFormField(req, 'zimraBpNumber');
      if (zimraBpNumber !== undefined) data.zimraBpNumber = zimraBpNumber;
      if (contractEffectiveDateRaw !== undefined && contractEffectiveDateRaw !== '') {
        const startDate = new Date(contractEffectiveDateRaw);
        if (Number.isNaN(startDate.getTime())) return res.status(400).json({ success: false, message: 'Start date is invalid.' });
        data.contractEffectiveDate = startDate;
      }
      if (pictureUrl !== undefined) data.pictureUrl = pictureUrl;

      if (basicSalaryRaw !== undefined) {
        const basicSalaryNum = parseFloat(basicSalaryRaw);
        if (!Number.isFinite(basicSalaryNum)) {
          return res.status(400).json({ success: false, message: 'basicSalary must be a number' });
        }
        if (basicSalaryNum <= 0) {
          return res.status(400).json({ success: false, message: 'Basic salary must be greater than zero.' });
        }
        data.basicSalary = basicSalaryNum;
      } else if (req.body?.basicSalary !== undefined && req.body.basicSalary !== '') {
        const n = parseFloat(String(req.body.basicSalary));
        if (!Number.isFinite(n)) {
          return res.status(400).json({ success: false, message: 'basicSalary must be a number' });
        }
        if (n <= 0) {
          return res.status(400).json({ success: false, message: 'Basic salary must be greater than zero.' });
        }
        data.basicSalary = n;
      }

      if (salarySplitUsdRaw !== undefined || salarySplitZigRaw !== undefined) {
        const usdShare = salarySplitUsdRaw === undefined ? Number(existing.salarySplitUsdPct) : Number(salarySplitUsdRaw);
        const zigShare = salarySplitZigRaw === undefined ? Number(existing.salarySplitZigPct) : Number(salarySplitZigRaw);
        if (!Number.isFinite(usdShare) || !Number.isFinite(zigShare) || usdShare < 0 || zigShare < 0 || usdShare > 1 || zigShare > 1 || Math.abs(usdShare + zigShare - 1) > 0.000001) {
          return res.status(400).json({ success: false, message: 'USD and ZiG salary allocations must be between 0 and 100 percent and total exactly 100 percent.' });
        }
        if (zigShare > 0) {
          // Same rate source payroll processing uses (stored ask rate, then live ask quote),
          // so an allocation accepted here can be processed and vice versa.
          const { resolvePayrollUsdZigRate } = await import('../services/payroll/PayrollFxService');
          const currentRate = await resolvePayrollUsdZigRate().then((r) => Number(r.toString())).catch(() => null);
          if (!Number.isFinite(Number(currentRate)) || Number(currentRate) <= 0) {
            return res.status(409).json({ success: false, message: 'A current USD/ZiG ask rate is unavailable. Keep the allocation USD-only or try again after the daily rate has loaded.' });
          }
        }
        data.salarySplitUsdPct = usdShare;
        data.salarySplitZigPct = zigShare;
      }

      // Salary source currency (UAT PAY-SAL-009): ZIG = the basic is a ZiG amount, paid 100% in ZiG.
      let salaryCurrency: string | undefined;
      if (salaryCurrencyRaw !== undefined && salaryCurrencyRaw !== '') {
        salaryCurrency = String(salaryCurrencyRaw).trim().toUpperCase();
        if (!['USD', 'ZIG'].includes(salaryCurrency)) return res.status(400).json({ success: false, message: 'Salary currency must be USD or ZIG.' });
        if (salaryCurrency === 'ZIG') {
          const { resolvePayrollUsdZigRate } = await import('../services/payroll/PayrollFxService');
          const currentRate = await resolvePayrollUsdZigRate().then((r) => Number(r.toString())).catch(() => null);
          if (!Number.isFinite(Number(currentRate)) || Number(currentRate) <= 0) {
            return res.status(409).json({ success: false, message: 'A current USD/ZiG ask rate is unavailable. Try again after the daily rate has loaded.' });
          }
          data.salarySplitUsdPct = 0;
          data.salarySplitZigPct = 1;
        } else if (salarySplitUsdRaw === undefined && salarySplitZigRaw === undefined) {
          const currentCcy: any[] = await prisma.$queryRawUnsafe('SELECT salary_currency AS c FROM employees WHERE id = ?', id);
          if (String(currentCcy[0]?.c || 'USD').toUpperCase() === 'ZIG') { data.salarySplitUsdPct = 1; data.salarySplitZigPct = 0; }
        }
      }

      const userData: Record<string, unknown> = {};
      if (mobileNumber !== undefined) userData.mobileNumber = mobileNumber;
      if (userBranch !== undefined) userData.branch = userBranch;
      if (costCentre !== undefined) userData.costCentre = costCentre;
      if (departmentId !== undefined) {
        if (departmentId) {
          const department = await prisma.department.findUnique({ where: { id: departmentId }, select: { id: true, name: true } });
          if (!department) return res.status(400).json({ success: false, message: 'Choose a valid department.' });
          userData.departmentId = department.id;
          data.departmentCode = department.name;
        } else {
          userData.departmentId = null;
          data.departmentCode = null;
        }
      }
      if (roleId !== undefined || departmentId !== undefined) {
        const targetRoleId = roleId !== undefined ? roleId : existing.user?.roleId;
        const targetDepartmentId = departmentId !== undefined ? (departmentId || null) : existing.user?.departmentId;
        const [role, department] = await Promise.all([
          targetRoleId ? prisma.role.findUnique({ where: { id: targetRoleId } }) : Promise.resolve(null),
          targetDepartmentId ? prisma.department.findUnique({ where: { id: targetDepartmentId }, select: { id: true, name: true } }) : Promise.resolve(null),
        ]);
        if (targetRoleId && !role) return res.status(400).json({ success: false, message: 'Choose a valid role.' });
        if (role && payrollRoleIsPrivileged(role)) return res.status(400).json({ success: false, message: 'A platform administrator role cannot be assigned through employee management.' });
        if (role && !payrollRoleMatchesDepartment(role, department)) return res.status(400).json({ success: false, message: 'Choose a role configured for the selected department.' });
        if (roleId !== undefined) {
          userData.roleId = role?.id ?? null;
          userData.roleCode = role?.code ?? null;
          userData.jobTitle = role?.name ?? null;
        }
      }
      // Contact and placement fields live on the user row; still advance the employee's
      // version stamp so a stale contact-only save is caught too (UAT PAY-SEC-011).
      if (Object.keys(userData).length || resolvedPayGroupId !== undefined || salaryCurrency !== undefined) data.updatedAt = new Date();
      const employee = await prisma.$transaction(async (tx) => {
        const updated = await tx.employee.update({ where: { id }, data, include: { currency: true } });
        if (resolvedPayGroupId !== undefined) {
          await tx.$executeRawUnsafe('UPDATE employees SET pay_group_id = ? WHERE id = ?', resolvedPayGroupId, id);
        }
        if (salaryCurrency !== undefined) {
          await tx.$executeRawUnsafe('UPDATE employees SET salary_currency = ? WHERE id = ?', salaryCurrency, id);
        }
        if (Object.keys(userData).length) await tx.user.update({ where: { id: existing.userId }, data: userData });
        return tx.employee.findUnique({ where: { id }, include: { user: { select: { firstName: true, lastName: true, email: true, mobileNumber: true, jobTitle: true, branch: true, costCentre: true, department: { select: { name: true, branch: true } }, role: { select: { name: true } } } }, currency: true } });
      });
      if (employee && resolvedPayGroupId !== undefined) (employee as any).payGroupId = resolvedPayGroupId;
      // Pay, bank and statutory changes carry before → after values (UAT PAY-SEC-005);
      // account numbers are masked. Any of them makes the event Sensitive.
      const tracked: Record<string, string> = { basicSalary: 'Basic salary', salarySplitUsdPct: 'USD share', salarySplitZigPct: 'ZiG share', bankName: 'Bank', branchCode: 'Branch code', accountNumber: 'Account number', idNumber: 'National ID', nssaNumber: 'NSSA number', zimraBpNumber: 'ZIMRA BP', payGroupId: 'Pay group' };
      const shown = (key: string, value: any) => value == null || value === '' ? '—' : key === 'accountNumber' ? maskAccount(String(value)) : String(value);
      const valueChanges = Object.keys(data)
        .filter((key) => tracked[key] && shown(key, (existing as any)[key]) !== shown(key, (data as any)[key]))
        .map((key) => `${tracked[key]} ${shown(key, (existing as any)[key])} → ${shown(key, (data as any)[key])}`);
      // Contact and placement fields live on the user record; show their before → after too (UAT PAY-EMP-004).
      const userTracked: Record<string, string> = { mobileNumber: 'Mobile number', branch: 'Branch', costCentre: 'Cost centre', jobTitle: 'Job title' };
      const userBefore: any = (existing as any).user || {};
      for (const key of Object.keys(userData)) {
        if (userTracked[key] && shown(key, userBefore[key]) !== shown(key, (userData as any)[key])) valueChanges.push(`${userTracked[key]} ${shown(key, userBefore[key])} → ${shown(key, (userData as any)[key])}`);
      }
      if (salaryCurrency !== undefined) valueChanges.push(`Salary currency → ${salaryCurrency}`);
      const otherFields = [...Object.keys(data).filter((key) => !tracked[key] && key !== 'updatedAt'), ...Object.keys(userData).filter((key) => !userTracked[key])];
      const changeDetail = [valueChanges.join('; '), otherFields.length ? `also updated: ${otherFields.join(', ')}` : ''].filter(Boolean).join('. ');
      await PayrollAuditService.record({ action: 'EMPLOYEE_PROFILE_UPDATED', eventClass: Object.keys(data).some((key) => tracked[key] && shown(key, (existing as any)[key]) !== shown(key, (data as any)[key])) ? 'Sensitive' : 'Change', entityType: 'payroll_employee', entityId: id, entityLabel: employee?.employeeNumber, detail: `Employee profile updated: ${changeDetail || 'no field changed'}${(() => { const why = String(payrollFormField(req, 'changeReason') ?? '').trim(); return why ? `. Reason: ${why.slice(0, 300)}` : ''; })()}`, actor: (req as any).user, request: req });

      res.json({
        success: true,
        message: 'Employee updated successfully',
        data: formatEmployeeForApi(employee)
      });
    } catch (error) {
      console.error('Error updating employee:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to update employee',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Delete employee (soft delete — same as terminate: off payroll, contracts cancelled, turnover sync)
   */
  static async deleteEmployee(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const performedBy = (req as any).user;
      if (!performedBy?.id) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }
      const out = await EmployeeTerminationService.terminateEmployee({
        employeeId: id,
        performedBy,
        reason: 'Soft delete (legacy DELETE /employees/:id)'
      });
      res.json({
        success: true,
        message: 'Employee terminated and removed from active roster',
        data: { employee: out.employee, performanceContractsCancelled: out.performanceContractsCancelled }
      });
    } catch (error: any) {
      if (String(error?.message || '').includes('not found')) {
        return res.status(404).json({ success: false, message: 'Employee not found' });
      }
      if (String(error?.message || '').includes('already terminated')) {
        return res.status(400).json({ success: false, message: error.message });
      }
      console.error('Error deleting employee:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to delete employee',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Terminate employment (FHA / HR). Excludes employee from payroll & scorecard lists; cancels open EMPLOYEE performance contracts; syncs turnover KPIs.
   */
  // Set an employee's number (repairs a malformed number such as "EMPNaN"). Format
  // EMP + 3 or more digits, unique across employees, audited with before and after values.
  static async setEmployeeNumber(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const actor = (req as any).user;
      if (!actor?.id) return res.status(401).json({ success: false, message: 'Unauthorized' });
      const next = String(req.body?.employeeNumber ?? '').trim().toUpperCase();
      if (!/^EMP\d{3,}$/.test(next)) {
        return res.status(400).json({ success: false, message: 'Employee number must look like EMP001 (EMP followed by at least three digits).' });
      }
      const employee = await prisma.employee.findUnique({ where: { id }, select: { id: true, employeeNumber: true } });
      if (!employee) return res.status(404).json({ success: false, message: 'Employee not found' });
      const clash = await prisma.employee.findFirst({ where: { employeeNumber: next, NOT: { id } }, select: { id: true } });
      if (clash) return res.status(409).json({ success: false, message: `${next} is already used by another employee.` });
      const before = employee.employeeNumber;
      await prisma.employee.update({ where: { id }, data: { employeeNumber: next } });
      await PayrollAuditService.record({
        action: 'EMPLOYEE_NUMBER_SET',
        eventClass: 'Change',
        entityType: 'payroll_employee',
        entityId: id,
        entityLabel: next,
        detail: `Employee number changed from ${before ?? 'none'} to ${next}.`,
      } as any);
      return res.json({ success: true, data: { id, employeeNumber: next, previousEmployeeNumber: before } });
    } catch (error: any) {
      return res.status(500).json({ success: false, message: error?.message || 'Could not set employee number' });
    }
  }

  static async terminateEmployee(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const { reason } = req.body || {};
      const performedBy = (req as any).user;
      if (!performedBy?.id) {
        return res.status(401).json({ success: false, message: 'Unauthorized' });
      }
      const out = await EmployeeTerminationService.terminateEmployee({
        employeeId: id,
        performedBy,
        reason: reason != null ? String(reason) : null
      });
      res.json({
        success: true,
        message: 'Employee terminated successfully',
        data: {
          employee: out.employee,
          performanceContractsCancelled: out.performanceContractsCancelled,
          turnoverKpiSyncAttempts: out.turnoverKpiSyncAttempts
        }
      });
    } catch (error: any) {
      if (String(error?.message || '').includes('not found')) {
        return res.status(404).json({ success: false, message: 'Employee not found' });
      }
      if (String(error?.message || '').includes('already terminated')) {
        return res.status(400).json({ success: false, message: error.message });
      }
      console.error('Error terminating employee:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to terminate employee',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Permanently delete employee (hard delete with cascade)
   * WARNING: This will delete all related payroll data permanently
   */
  static async permanentlyDeleteEmployee(req: Request, res: Response) {
    try {
      const { id } = req.params;

      // Check if employee exists
      const employee = await prisma.employee.findUnique({
        where: { id }
      });

      if (!employee) {
        return res.status(404).json({
          success: false,
          message: 'Employee not found'
        });
      }

      // Use transaction to delete all related records first
      await prisma.$transaction(async (tx) => {
        // Delete employee payrolls first
        await tx.employeePayroll.deleteMany({
          where: { employeeId: id }
        });

        // Delete payslips
        await tx.payslip.deleteMany({
          where: { employeeId: id }
        });

        // Delete salary structures
        await tx.salaryStructure.deleteMany({
          where: { employeeId: id }
        });

        // Delete leave balances
        await tx.leaveBalance.deleteMany({
          where: { employeeId: id }
        });

        // Finally delete the employee
        await tx.employee.delete({
          where: { id }
        });
      });

      res.json({
        success: true,
        message: 'Employee permanently deleted successfully'
      });
    } catch (error) {
      console.error('Error permanently deleting employee:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to permanently delete employee',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Update payroll run
   */
  static async updatePayrollRun(req: Request, res: Response) {
    try {
      for (const [label, value] of [['start date', req.body?.startDate], ['end date', req.body?.endDate]] as const) {
        const problem = invalidCalendarDate(value);
        if (problem) return res.status(400).json({ success: false, message: `The payroll run ${label} ${problem}` });
      }
      const { payrollRunId } = req.params;
      const {
        name,
        payPeriod,
        startDate,
        endDate,
        currencyId,
        refreshFxRate,
        applyHistoricalAskRate,
      } = req.body;

      // Check if payroll run exists and is in draft status
      const existingPayrollRun = await prisma.payrollRun.findUnique({
        where: { id: payrollRunId }
      });

      if (!existingPayrollRun) {
        return res.status(404).json({
          success: false,
          message: 'Payroll run not found'
        });
      }

      if (existingPayrollRun.status !== 'DRAFT') {
        return res.status(400).json({
          success: false,
          message: 'Only draft payroll runs can be updated'
        });
      }

      const linkedPeriods = await prisma.$queryRawUnsafe(
        `SELECT cp.id AS id, cp.period_start AS periodStart, cp.period_end AS periodEnd, cp.status AS status
           FROM payroll_runs pr
           LEFT JOIN payroll_calendar_periods cp ON cp.id = pr.calendar_period_id
          WHERE pr.id = ? LIMIT 1`,
        payrollRunId,
      ) as Array<{ id: string | null; periodStart: Date | null; periodEnd: Date | null; status: string | null }>;
      const linkedPeriod = linkedPeriods[0];
      if (linkedPeriod?.id) {
        if (linkedPeriod.status !== 'OPEN') {
          return res.status(409).json({ success: false, message: 'The linked pay-group calendar period is no longer open.' });
        }
        const requestedStartDate = startDate ? new Date(startDate) : null;
        const requestedEndDate = endDate ? new Date(endDate) : null;
        if ((requestedStartDate && Number.isNaN(requestedStartDate.getTime())) || (requestedEndDate && Number.isNaN(requestedEndDate.getTime()))) {
          return res.status(400).json({ success: false, message: 'Payroll run dates must be valid dates.' });
        }
        if ((requestedStartDate && linkedPeriod.periodStart && requestedStartDate.toISOString().slice(0, 10) !== new Date(linkedPeriod.periodStart).toISOString().slice(0, 10)) ||
            (requestedEndDate && linkedPeriod.periodEnd && requestedEndDate.toISOString().slice(0, 10) !== new Date(linkedPeriod.periodEnd).toISOString().slice(0, 10))) {
          return res.status(400).json({ success: false, message: 'Dates for a calendar-linked payroll run must match its pay-group calendar period.' });
        }
      }

      // If dates are being updated, check for overlapping periods
      if (startDate && endDate && !linkedPeriod?.id) {
        const startDateObj = new Date(startDate);
        const endDateObj = new Date(endDate);

        // Check for overlapping payroll runs (excluding current one)
        const overlappingPayrollRun = await prisma.payrollRun.findFirst({
          where: {
            id: { not: payrollRunId }, // Exclude current payroll run
            OR: [
              // Check if new period overlaps with existing period
              {
                AND: [
                  { startDate: { lte: endDateObj } },
                  { endDate: { gte: startDateObj } }
                ]
              },
              // Check if existing period is within new period
              {
                AND: [
                  { startDate: { gte: startDateObj } },
                  { endDate: { lte: endDateObj } }
                ]
              },
              // Check if new period is within existing period
              {
                AND: [
                  { startDate: { lte: startDateObj } },
                  { endDate: { gte: endDateObj } }
                ]
              }
            ],
            // Exclude cancelled payroll runs
            status: {
              not: 'CANCELLED'
            }
          }
        });

        if (overlappingPayrollRun) {
          return res.status(400).json({
            success: false,
            message: 'A payroll run already exists for this period',
            error: `Payroll run "${overlappingPayrollRun.name}" (${overlappingPayrollRun.payPeriod}) already covers the period ${startDate} to ${endDate}`,
            existingPayrollRun: {
              id: overlappingPayrollRun.id,
              name: overlappingPayrollRun.name,
              payPeriod: overlappingPayrollRun.payPeriod,
              startDate: overlappingPayrollRun.startDate,
              endDate: overlappingPayrollRun.endDate,
              status: overlappingPayrollRun.status
            }
          });
        }
      }

      let refreshedFxRate;
      if (refreshFxRate === true) {
        const { resolvePayrollUsdZigRate } = await import('../services/payroll/PayrollFxService');
        refreshedFxRate = await resolvePayrollUsdZigRate(endDate ? new Date(endDate) : existingPayrollRun.endDate);
      }

      let historicalAskRate;
      if (applyHistoricalAskRate === true) {
        if (refreshFxRate === true) {
          return res.status(400).json({ success: false, message: 'Choose either the current rate or the historical period-end ask rate, not both.' });
        }
        const runEndDate = endDate ? new Date(endDate) : existingPayrollRun.endDate;
        const today = new Date().toISOString().slice(0, 10);
        if (!runEndDate || runEndDate.toISOString().slice(0, 10) >= today) {
          return res.status(400).json({ success: false, message: 'A period-end ask rate can only be applied to a completed historical pay period.' });
        }
        const { resolveHistoricalPayrollUsdZigAskRate } = await import('../services/payroll/PayrollFxService');
        historicalAskRate = await resolveHistoricalPayrollUsdZigAskRate(runEndDate);
      }

      const payrollRun = await prisma.payrollRun.update({
        where: { id: payrollRunId },
        data: {
          name,
          payPeriod,
          startDate: startDate ? new Date(startDate) : undefined,
          endDate: endDate ? new Date(endDate) : undefined,
          currencyId,
          ...(refreshedFxRate ? { fxRateUsdZig: refreshedFxRate } : {}),
          ...(historicalAskRate ? { fxRateUsdZig: historicalAskRate } : {})
        },
        include: {
          currency: true,
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          }
        }
      });

      if (historicalAskRate) {
        await PayrollAuditService.record({
          action: 'PAYROLL_RUN_HISTORICAL_FX_RATE_APPLIED',
          eventClass: 'Change',
          entityType: 'payroll_run',
          entityId: payrollRunId,
          entityLabel: payrollRun.name,
          detail: `Applied the classified USD/ZiG ask quote effective ${payrollRun.endDate.toISOString().slice(0, 10)} (${historicalAskRate.toString()} ZiG per USD).`,
          actor: (req as any).user,
          request: req,
        });
      }

      res.json({
        success: true,
        message: historicalAskRate
          ? 'Payroll run updated with its historical period-end USD/ZiG ask rate'
          : refreshedFxRate
          ? 'Payroll run updated with the current USD/ZiG ask rate'
          : 'Payroll run updated successfully',
        data: payrollRun
      });
    } catch (error) {
      console.error('Error updating payroll run:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to update payroll run',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Process Payroll Payment - Wages Clearing
   * POST /api/payroll/payroll-runs/:payrollRunId/payment
   */
  static async processPayrollPayment(req: Request, res: Response) {
    try {
      const { payrollRunId } = req.params;
      const { bankId, paymentDate } = req.body;
      const createdById = (req as any).user.id;

      if (!bankId) {
        return res.status(400).json({
          success: false,
          message: 'Bank ID is required'
        });
      }

      // the payment date defaults to today; a given date must be a real date (locked periods are refused by the service)
      const when = paymentDate ? parseDate(paymentDate) : new Date();
      if (Number.isNaN(when.getTime())) {
        return res.status(400).json({ success: false, message: 'Payment date is not a valid date.' });
      }

      const result = await PayrollService.processPayrollPayment(
        payrollRunId,
        bankId,
        when,
        createdById
      );

      res.json({
        success: true,
        message: result.message,
        data: {
          cashbookEntry: result.cashbookEntry,
          journalEntry: result.journalEntry
        }
      });
    } catch (error) {
      console.error('Error processing payroll payment:', error);
      if (error instanceof Error && /already paid|cannot be dated after today/.test(error.message)) {
        return res.status(/after today/.test(error.message) ? 400 : 409).json({ success: false, message: error.message });
      }
      // Business-rule refusals (bank reconciled up to the date, run not completed, bank without a GL account) were
      // returned as a 500 "Failed to process payroll payment", hiding the reason the user can act on.
      if (error instanceof Error && ((error as any).statusCode === 400 || /is reconciled up to|must be completed|not found|no linked GL|closed period|period is (closed|locked)|locked|closed/i.test(error.message))) {
        return res.status(400).json({ success: false, message: error.message });
      }
      res.status(500).json({
        success: false,
        message: 'Failed to process payroll payment',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Delete payroll run
   */
  static async deletePayrollRun(req: Request, res: Response) {
    try {
      const { payrollRunId } = req.params;

      // Check if payroll run exists
      const existingPayrollRun = await prisma.payrollRun.findUnique({
        where: { id: payrollRunId }
      });

      if (!existingPayrollRun) {
        return res.status(404).json({
          success: false,
          message: 'Payroll run not found'
        });
      }

      if (existingPayrollRun.status === 'COMPLETED') {
        return res.status(400).json({
          success: false,
          message: 'Completed payroll runs cannot be deleted'
        });
      }

      // Delete related records first (cascade should handle this, but being explicit)
      await prisma.payrollDeduction.deleteMany({
        where: {
          employeePayroll: {
            payrollRunId
          }
        }
      });

      await prisma.payrollAllowance.deleteMany({
        where: {
          employeePayroll: {
            payrollRunId
          }
        }
      });

      await prisma.employeePayroll.deleteMany({
        where: { payrollRunId }
      });

      await prisma.payslip.deleteMany({
        where: { payrollRunId }
      });

      // Delete the payroll run
      await prisma.payrollRun.delete({
        where: { id: payrollRunId }
      });

      res.json({
        success: true,
        message: 'Payroll run deleted successfully'
      });
    } catch (error) {
      console.error('Error deleting payroll run:', error);
      res.status(500).json({
        success: false,
        message: 'Failed to delete payroll run',
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }
}
