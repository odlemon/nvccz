// @ts-nocheck
import { Router } from 'express';
import { PayrollUatService } from '../services/payroll/PayrollUatService';
import multer from 'multer';
import { PayrollController } from '../controllers/PayrollController';
import { PayrollExtendedController } from '../controllers/PayrollExtendedController';
import { PayrollAccessController } from '../controllers/PayrollAccessController';
import { PayrollEmployeeProvisionController } from '../controllers/PayrollEmployeeProvisionController';
import { PayrollDocumentController } from '../controllers/PayrollDocumentController';
import { PayrollReportController } from '../controllers/PayrollReportController';
import { PayrollBankFileController, bankFileSessionFallback, bankFileDownloadRefusalAudit } from '../controllers/PayrollBankFileController';
import { PayrollAccessRosterService } from '../services/payroll/PayrollAccessRosterService';
import { authenticate } from '../middleware/authenticate';
import { payrollAuditRequest } from '../middleware/payrollAudit';
import { requireAnyPermission } from '../middleware/permissionAuth';
import { PAYROLL_PERMISSIONS as P } from '../config/payrollPermissions';
import { PayrollVendorService } from '../services/payroll/PayrollVendorService';
import { PayrollAuditService } from '../services/payroll/PayrollAuditService';
import { PayrollAccessPolicyService } from '../services/payroll/PayrollAccessPolicyService';
import {
  PayrollInputService,
  PayrollCalendarService,
  PayrollOnboardingService,
  PayrollRfqService,
} from '../services/payroll/PayrollOperationsService';

/**
 * Authorisation note.
 *
 * Every route below used to be `authenticate` only, which meant any logged-in
 * user — including a plain employee — could create, process, approve and release
 * payroll runs. Guards are now permission-based; the matching grants live in
 * src/config/payrollPermissions.ts and are applied by
 *   npm run db:migrate:payroll-v6-permissions
 * Shipping a guard without running that migration 403s every request.
 *
 * The `/employee/*` self-service routes stay authenticate-only on purpose: the
 * controllers scope them to the caller's own employee record, so every
 * authenticated user may read their own pay data and nobody else's.
 */
const router = Router();
// Wrap every route before permission/controller middleware so the response
// hook can record successful changes, failed attempts, and sensitive detail views.
router.use(payrollAuditRequest);

const canViewEmployees = requireAnyPermission([P.employeesView, P.employeesManage]);
const canManageEmployees = requireAnyPermission([P.employeesManage]);
const canViewRuns = requireAnyPermission([P.runsView, P.runsManage]);
const canManageRuns = requireAnyPermission([P.runsManage]);
const canApproveRuns = requireAnyPermission([P.runsApprove]);
const canReleaseRuns = requireAnyPermission([P.runsRelease]);
const canViewComponents = requireAnyPermission([P.componentsView, P.componentsManage]);
const canManageComponents = requireAnyPermission([P.componentsManage]);
const canViewTax = requireAnyPermission([P.taxView, P.taxManage]);
const canManageTax = requireAnyPermission([P.taxManage]);
const canViewLeave = requireAnyPermission([P.leaveView, P.leaveManage]);
const canManageLeave = requireAnyPermission([P.leaveManage]);
const canViewSettings = requireAnyPermission([P.settingsView, P.settingsManage]);
const canViewBankFile = requireAnyPermission([P.bankFileView, P.bankFileManage, P.bankFileGenerate, P.bankFileDownload]);
const canManageBankFile = requireAnyPermission([P.bankFileManage]);
const canGenerateBankFile = requireAnyPermission([P.bankFileGenerate]);
const canDownloadBankFile = requireAnyPermission([P.bankFileDownload]);
const canViewBankTemplates = requireAnyPermission([P.settingsView, P.settingsManage, P.bankFileView, P.bankFileManage]);
const canManageBankTemplates = requireAnyPermission([P.settingsManage, P.bankFileManage]);
const canViewVendors = requireAnyPermission([P.vendorsView]);
const canManageVendors = requireAnyPermission([P.vendorsManage]);
const canViewInputs = requireAnyPermission([P.inputsView, P.inputsManage]);
const canManageInputs = requireAnyPermission([P.inputsManage]);
const canViewCalendar = requireAnyPermission([P.calendarView, P.calendarManage]);
const canManageCalendar = requireAnyPermission([P.calendarManage]);
const canViewOnboarding = requireAnyPermission([P.onboardingView, P.onboardingManage]);
const canManageOnboarding = requireAnyPermission([P.onboardingManage]);
const canManageSettings = requireAnyPermission([P.settingsManage]);
const canViewReports = requireAnyPermission([P.reportsView, P.reportsManage]);
const canManageReports = requireAnyPermission([P.reportsManage]);
// Checkers for maker-checker queues: the run approver (Payroll Manager) or the owner of that setting.
const canCheckSettings = requireAnyPermission([P.runsApprove, P.settingsManage]);
const canCheckTax = requireAnyPermission([P.runsApprove, P.taxManage]);
const canCheckSettings2 = requireAnyPermission([P.runsApprove, P.settingsView, P.settingsManage]);
const canCheckTax2 = requireAnyPermission([P.runsApprove, P.taxView, P.taxManage]);

const employeePictureUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }
});

/** Parse multipart only when client sends form-data; JSON body still works without a file. */
function employeeMultipart(req: any, res: any, next: any) {
  const ct = String(req.headers['content-type'] || '');
  if (ct.includes('multipart/form-data')) {
    return employeePictureUpload.single('picture')(req, res, (err: any) => {
      if (err) {
        return res.status(400).json({
          success: false,
          message: err.code === 'LIMIT_FILE_SIZE' ? 'Picture must be 10MB or less' : err.message
        });
      }
      next();
    });
  }
  next();
}

// ===== CURRENT-USER ACCESS =====
// Authenticated-only and self-scoped: tells the caller which payroll grants
// they hold so the UI can gate on the same answer the guards enforce.
router.get('/me/access', authenticate, PayrollAccessController.getMyAccess);

// ===== AUDIT TRAIL =====
// Payroll had no audit store at all: the runtime logged events to an in-memory
// array that died with the page, so the governance screen showed invented
// history. Backed by payroll_audit_events (npm run db:migrate:payroll-v6-audit-table).
router.get('/audit', authenticate, requireAnyPermission([P.auditView]), PayrollAccessController.listAudit);
router.post('/audit/export', authenticate, requireAnyPermission([P.auditView]), async (req, res) => {
  const format = String(req.body?.format || '').toLowerCase();
  if (!['pdf', 'excel', 'csv'].includes(format)) {
    return res.status(400).json({ success: false, message: 'Choose PDF, Excel, or CSV.' });
  }
  await PayrollAuditService.record({
    action: 'AUDIT_EVIDENCE_EXPORTED', eventClass: 'Access', entityType: 'payroll_audit_export',
    entityLabel: format.toUpperCase(), detail: `Exported the filtered Payroll audit ledger as ${format.toUpperCase()}.`,
    actor: (req as any).user, request: req,
  });
  res.json({ success: true, message: 'Audit export recorded.' });
});

// ===== EMPLOYEE MANAGEMENT ROUTES =====
/* Swagger: multipart create/update in src/config/payroll-endpoints.ts (Payroll tag) */
router.get('/employees/onboarding-options', authenticate, canManageEmployees, PayrollEmployeeProvisionController.getOnboardingOptions);
router.post(
  '/employees',
  authenticate,
  canManageEmployees,
  employeeMultipart,
  PayrollController.createEmployee
);
// Employee.userId is required and unique -- an employee IS a user account with
// payroll data attached -- and the module's "Add employee" form has no user id
// to give, so POST /employees could never be driven from it. This provisions
// both rows in one transaction.
router.post('/employees/with-user', authenticate, canManageEmployees, employeeMultipart, PayrollEmployeeProvisionController.createWithUser);
router.get('/employees', authenticate, canViewEmployees, PayrollController.getEmployees);
router.get('/employees/:id/profile', authenticate, canViewEmployees, PayrollController.getEmployeeProfile);
router.get('/employees/:id/reimbursement-vendor', authenticate, canViewEmployees, PayrollController.getEmployeeReimbursementVendor);
router.post('/employees/:id/reimbursement-vendor', authenticate, canManageEmployees, PayrollController.ensureEmployeeReimbursementVendor);
router.put(
  '/employees/:id',
  authenticate,
  canManageEmployees,
  employeeMultipart,
  PayrollController.updateEmployee
);
// Employee update. `PayrollController.updateEmployee` has existed all along with no route in
// front of it, so the module's Edit Employee control called PUT /employees/:id and got a 404.
router.put('/employees/:id', authenticate, canManageEmployees, employeeMultipart, PayrollController.updateEmployee);
router.put('/employees/:id/employee-number', authenticate, canManageEmployees, PayrollController.setEmployeeNumber);
router.post('/employees/:id/terminate', authenticate, canManageEmployees, PayrollController.terminateEmployee);
router.post('/employees/:id/suspend', authenticate, canManageEmployees, PayrollExtendedController.suspendEmployee);
router.post('/employees/:id/reinstate', authenticate, canManageEmployees, PayrollExtendedController.reinstateEmployee);
// An employee may raise a change request against their own record; the controller
// enforces the ownership check, so this stays authenticate-only.
router.post('/employees/:id/change-requests', authenticate, PayrollExtendedController.submitChangeRequest);
router.get('/employees/:id/change-requests', authenticate, canViewEmployees, PayrollExtendedController.listChangeRequests);
router.post('/change-requests/:requestId/approve', authenticate, canManageEmployees, PayrollExtendedController.approveChangeRequest);
router.post('/change-requests/:requestId/reject', authenticate, canManageEmployees, PayrollExtendedController.rejectChangeRequest);
router.delete('/employees/:id', authenticate, canManageEmployees, PayrollController.deleteEmployee);
router.delete('/employees/:id/permanent', authenticate, canManageEmployees, PayrollController.permanentlyDeleteEmployee);

// ===== EMPLOYEE PORTAL ROUTES (self-scoped in the controller) =====
router.get('/employee/portal', authenticate, PayrollController.getEmployeePayrollInfo);
router.get('/employee/payslips', authenticate, PayrollController.getEmployeePayslips);
router.get('/employee/payslips/:payslipId/download', authenticate, PayrollExtendedController.downloadOwnPayslip);
router.get('/employee/payslips/:payslipId/verify', authenticate, PayrollExtendedController.verifyOwnPayslip);
router.get('/employee/leave-balances', authenticate, PayrollController.getEmployeeLeaveBalances);

// ===== PAYROLL RUN ROUTES =====
// PAY-INT-008: a user restricted to some employer entities (accounting_entity_access) is refused any
// run of another employer, on every /payroll-runs/:payrollRunId/* and /runs/:id/* route.
const runEmployerGuard = (param: string) => async (req: any, res: any, next: any) => {
  try {
    await PayrollEmployerEntityService.assertRunAccess(req.user?.id, String(req.params[param] || ''));
    next();
  } catch (e: any) {
    res.status(e?.status || 400).json({ success: false, message: e?.message || 'Error' });
  }
};
router.use('/payroll-runs/:payrollRunId', authenticate, runEmployerGuard('payrollRunId'));
router.use('/runs/:id', authenticate, runEmployerGuard('id'));
// The staff payslip routes read one run's results too, so the same employer check applies
// (UAT run 3: another employer's payroll user could read a payslip by employee + run id).
router.use('/payslips/by-id/:payslipId', authenticate, async (req: any, res: any, next: any) => {
  try {
    const { prisma } = await import('../utils/database');
    const slip = await prisma.payslip.findUnique({ where: { id: String(req.params.payslipId || '') }, select: { payrollRunId: true } });
    if (slip?.payrollRunId) await PayrollEmployerEntityService.assertRunAccess(req.user?.id, slip.payrollRunId);
    next();
  } catch (e: any) {
    res.status(e?.status || 400).json({ success: false, message: e?.message || 'Error' });
  }
});
router.get('/payslips/:employeeId/:payrollRunId', authenticate, runEmployerGuard('payrollRunId'));
// Bank-file preview/generate name the run in the body, and a stored file belongs to its run.
const bodyRunEmployerGuard = async (req: any, res: any, next: any) => {
  try {
    await PayrollEmployerEntityService.assertRunAccess(req.user?.id, String(req.body?.payrollRunId || ''));
    next();
  } catch (e: any) {
    res.status(e?.status || 400).json({ success: false, message: e?.message || 'Error' });
  }
};
router.post('/bank-file/preview', authenticate, bodyRunEmployerGuard);
router.post('/bank-file/generate', authenticate, bodyRunEmployerGuard);

// Maker-checker: prepare/process require runs.manage, approve/reject require
// runs.approve, and no non-admin role is granted both.
router.post('/payroll-runs', authenticate, canManageRuns, PayrollController.createPayrollRun);
router.get('/payroll-runs', authenticate, canViewRuns, PayrollController.getAllPayrollRuns);
router.put('/payroll-runs/:payrollRunId', authenticate, canManageRuns, PayrollController.updatePayrollRun);
router.delete('/payroll-runs/:payrollRunId', authenticate, canManageRuns, PayrollController.deletePayrollRun);
router.post('/payroll-runs/:payrollRunId/process', authenticate, canManageRuns, PayrollController.processPayrollRun);
router.post('/payroll-runs/:payrollRunId/submit-for-approval', authenticate, canManageRuns, PayrollExtendedController.submitRunForApproval);
router.post('/payroll-runs/:payrollRunId/approve', authenticate, canApproveRuns, PayrollExtendedController.approveRun);
router.post('/payroll-runs/:payrollRunId/reject', authenticate, canApproveRuns, PayrollExtendedController.rejectRun);
router.post('/payroll-runs/:payrollRunId/payment', authenticate, canReleaseRuns, PayrollController.processPayrollPayment);
router.get('/payroll-runs/:payrollRunId', authenticate, canViewRuns, PayrollController.getPayrollRunSummary);

// ===== BANK FILE GENERATION =====
router.post('/payroll-runs/:payrollRunId/bank-file', authenticate, canGenerateBankFile, PayrollBankFileController.legacyGenerate);

// Payroll > Bank File: run readiness, profiles with validation rules, preview, generation and the secured file register.
router.get('/bank-file/overview', authenticate, canViewBankFile, PayrollBankFileController.overview);
router.get('/bank-file/profiles', authenticate, canViewBankFile, PayrollBankFileController.listProfiles);
router.post('/bank-file/profiles', authenticate, canManageBankFile, PayrollBankFileController.createProfile);
router.put('/bank-file/profiles/:id', authenticate, canManageBankFile, PayrollBankFileController.updateProfile);
router.delete('/bank-file/profiles/:id', authenticate, canManageBankFile, PayrollBankFileController.deleteProfile);
router.post('/bank-file/preview', authenticate, canViewBankFile, PayrollBankFileController.preview);
router.post('/bank-file/generate', authenticate, canGenerateBankFile, PayrollBankFileController.generate);
router.get('/bank-files', authenticate, canViewBankFile, PayrollBankFileController.listFiles);
// A normal authenticated GET, so it can be opened directly. Refusals (no session, or no permission) are audited.
router.get('/bank-files/:id/download', bankFileDownloadRefusalAudit, bankFileSessionFallback, authenticate, canDownloadBankFile, PayrollBankFileController.download);

// ===== PAYSLIP ROUTES (administrative access to any employee's payslip) =====
router.get('/payslips/:employeeId/:payrollRunId', authenticate, canViewRuns, PayrollController.getEmployeePayslip);
router.get('/payslips/by-id/:payslipId/download', authenticate, canViewRuns, PayrollExtendedController.downloadPayslip);
router.get('/payslips/by-id/:payslipId/verify', authenticate, canViewRuns, PayrollExtendedController.verifyPayslip);

// ===== STATUTORY BRACKETS & LEVIES =====
router.get('/statutory/brackets', authenticate, canViewTax, PayrollExtendedController.listBrackets);
router.post('/statutory/brackets', authenticate, canManageTax, PayrollExtendedController.createBracket);
router.put('/statutory/brackets/:id', authenticate, canManageTax, PayrollExtendedController.updateBracket);
router.delete('/statutory/brackets/:id', authenticate, canManageTax, PayrollExtendedController.deleteBracket);
router.get('/statutory/levies', authenticate, canViewTax, PayrollExtendedController.listLevies);
router.put('/statutory/levies', authenticate, canManageTax, PayrollExtendedController.upsertLevies);
router.get('/statutory/mappings', authenticate, canViewTax, PayrollController.listStatutoryMappings);
router.put('/statutory/mappings', authenticate, canManageTax, PayrollController.updateStatutoryMapping);

// ===== SALARY STRUCTURE MANAGEMENT =====
router.post('/salary-structures', authenticate, canManageComponents, PayrollController.createSalaryStructure);
router.get('/salary-structures/employee/:employeeId', authenticate, canViewComponents, PayrollController.getEmployeeSalaryStructures);
router.put('/salary-structures/:id', authenticate, canManageComponents, PayrollController.updateSalaryStructure);
router.delete('/salary-structures/:id', authenticate, canManageComponents, PayrollController.deleteSalaryStructure);

// ===== LEAVE BALANCE MANAGEMENT =====
router.post('/leave-balances', authenticate, canManageLeave, PayrollController.updateLeaveBalance);
router.get('/leave-balances', authenticate, canViewLeave, PayrollController.getAllLeaveBalances);
router.get('/leave-balances/employee-options', authenticate, canManageLeave, PayrollController.getLeaveBalanceEmployees);

// ===== TAX RULES MANAGEMENT =====
router.post('/tax-rules', authenticate, canManageTax, PayrollController.createTaxRule);
router.get('/tax-rules', authenticate, canViewTax, PayrollController.getTaxRules);
router.put('/tax-rules/:id', authenticate, canManageTax, PayrollController.updateTaxRule);
router.delete('/tax-rules/:id', authenticate, canManageTax, PayrollController.deleteTaxRule);

// ===== ALLOWANCE TYPES MANAGEMENT =====
router.get('/component-accounts', authenticate, requireAnyPermission([P.componentsView, P.componentsManage, P.taxView, P.taxManage]), PayrollController.listComponentAccounts);
router.get('/component-employees', authenticate, canManageComponents, PayrollController.listComponentEmployees);
router.post('/component-assignments', authenticate, canManageComponents, PayrollController.assignComponent);
router.post('/allowance-types', authenticate, canManageComponents, PayrollController.createAllowanceType);
router.get('/allowance-types', authenticate, canViewComponents, PayrollController.getAllowanceTypes);
router.put('/allowance-types/:id', authenticate, canManageComponents, PayrollController.updateAllowanceType);
router.delete('/allowance-types/:id', authenticate, canManageComponents, PayrollController.deleteAllowanceType);

// ===== DEDUCTION TYPES MANAGEMENT =====
router.post('/deduction-types', authenticate, canManageComponents, PayrollController.createDeductionType);
router.get('/deduction-types', authenticate, canViewComponents, PayrollController.getDeductionTypes);
router.get('/deduction-types/:id', authenticate, canViewComponents, PayrollController.getDeductionType);
router.put('/deduction-types/:id', authenticate, canManageComponents, PayrollController.updateDeductionType);
router.delete('/deduction-types/:id', authenticate, canManageComponents, PayrollController.deleteDeductionType);

// ===== EMPLOYEE DEDUCTION ASSIGNMENTS (Non-Statutory Only) =====
router.put('/deduction-types/:id/employees', authenticate, canManageComponents, PayrollController.assignEmployeesToDeduction);
router.delete('/deduction-types/:id/employees', authenticate, canManageComponents, PayrollController.removeEmployeesFromDeduction);

// ===== BANK FILE TEMPLATES MANAGEMENT =====
router.post('/bank-templates', authenticate, canManageBankTemplates, PayrollController.createBankFileTemplate);
// Vendors & Quotations read its suppliers from a hardcoded fixture — invented companies with
// invented ratings and contract values, shown to staff as real records. `payroll.vendors.view`
// already existed as a permission and was already granted; only the endpoint was missing.
router.get('/vendors', authenticate, canViewVendors, async (req, res) => {
  try {
    res.json({ success: true, data: await PayrollVendorService.list(req.query) });
  } catch (e: any) {
    res.status(e?.status || 500).json({ success: false, message: e?.message || 'Error' });
  }
});

// Four screens that had no backend at all and rendered the runtime's fixtures instead:
// Inputs & Validation, Pay Groups & Calendar, Onboarding, and the RFQ half of Vendors.
// See design-refs/payroll-v6-backend-asks.md sections 2.2, 2.4, 2.5 and 2.8.
const handle = (fn: (req: any) => Promise<unknown>) => async (req: any, res: any) => {
  try {
    res.json({ success: true, data: await fn(req) });
  } catch (e: any) {
    res.status(e?.status || 400).json({ success: false, message: e?.message || 'Error' });
  }
};

// Inputs & Validation
router.get('/inputs/batches', authenticate, canViewInputs, handle((req) => PayrollInputService.listBatches(req.query)));
router.get('/inputs/batches/:id', authenticate, canViewInputs, handle((req) => PayrollInputService.getBatch(req.params.id)));
router.post('/inputs/batches', authenticate, canManageInputs, handle((req) => PayrollInputService.createBatch({ ...req.body, uploadedById: req.user?.id, actor: req.user })));
router.post('/inputs/batches/:id/commit', authenticate, canManageInputs, handle((req) => PayrollInputService.commitBatch(req.params.id)));
router.patch('/inputs/rows/:rowId/resolve', authenticate, canManageInputs, handle((req) => PayrollInputService.resolveRow(req.params.rowId, { ...req.body, resolvedById: req.user?.id })));

// Pay groups and calendar
router.get('/pay-groups', authenticate, canViewCalendar, handle(() => PayrollCalendarService.listGroups()));
router.post('/pay-groups', authenticate, canManageCalendar, handle((req) => PayrollCalendarService.createGroup(req.body)));
router.patch('/pay-groups/:id', authenticate, canManageCalendar, handle((req) => PayrollCalendarService.updateGroup(req.params.id, req.body)));
router.put('/pay-groups/:id/periods', authenticate, canManageCalendar, handle(async (req) => { const r = await PayrollCalendarService.upsertPeriod(req.params.id, req.body, req.user); req.__payrollAuditRecorded = true; return r; }));

// Onboarding
router.get('/onboarding/candidates', authenticate, canViewOnboarding, handle((req) => PayrollOnboardingService.list(req.query)));
router.post('/onboarding/candidates', authenticate, canManageOnboarding, handle((req) => PayrollOnboardingService.create({ ...req.body, createdById: req.user?.id })));
router.patch('/onboarding/candidates/:id', authenticate, canManageOnboarding, handle((req) => PayrollOnboardingService.update(req.params.id, req.body)));

// RFQs and quotations
router.get('/rfqs', authenticate, canViewVendors, handle((req) => PayrollRfqService.list(req.query)));
router.post('/rfqs', authenticate, canManageVendors, handle((req) => PayrollRfqService.create({ ...req.body, createdById: req.user?.id })));
router.post('/rfqs/:id/bids', authenticate, canManageVendors, handle((req) => PayrollRfqService.recordBid(req.params.id, req.body)));
router.post('/rfqs/:id/award/:bidId', authenticate, canManageVendors, handle((req) => PayrollRfqService.award(req.params.id, req.params.bidId)));

router.get('/bank-templates', authenticate, canViewBankTemplates, PayrollController.getBankFileTemplates);
router.put('/bank-templates/:id', authenticate, canManageBankTemplates, PayrollController.updateBankFileTemplate);
router.delete('/bank-templates/:id', authenticate, canManageBankTemplates, PayrollController.deleteBankFileTemplate);

// ===== ACCESS REGISTER & DOCUMENT VAULT =====
// FINDING-017: both screens rendered the vendored runtime's demo roster and document
// register, because nothing existed behind them to read. authenticate and the grant run
// before multer, so an unauthorised upload is refused without its body being parsed.
const canViewAccess = requireAnyPermission([P.accessView, P.accessManage]);
const canManageAccess = requireAnyPermission([P.accessManage]);
const canViewVault = requireAnyPermission([P.vaultView, P.vaultManage]);
const canManageVault = requireAnyPermission([P.vaultManage]);

const payrollDocumentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }
});

function payrollDocumentMultipart(req: any, res: any, next: any) {
  return payrollDocumentUpload.single('file')(req, res, (err: any) => {
    if (err) {
      return res.status(400).json({
        success: false,
        message: err.code === 'LIMIT_FILE_SIZE' ? 'Documents must be 20MB or less' : err.message
      });
    }
    next();
  });
}

router.get('/access/roster', authenticate, canViewAccess, handle(() => PayrollAccessRosterService.roster()));
router.get('/access/roles', authenticate, canViewAccess, async (_req, res) => {
  try { res.json({ success: true, data: await PayrollAccessPolicyService.list() }); }
  catch (error: any) { res.status(500).json({ success: false, message: error?.message || 'Payroll roles could not be loaded.' }); }
});
router.get('/access/assignable-users', authenticate, canManageAccess, async (req, res) => {
  try {
    const data = await PayrollAccessPolicyService.assignableUsers({ search: String(req.query.search || ''), page: Number(req.query.page) || 1, limit: Number(req.query.limit) || 20 });
    res.json({ success: true, data });
  } catch (error: any) { res.status(500).json({ success: false, message: error?.message || 'Staff accounts could not be loaded.' }); }
});
router.post('/access/roles', authenticate, canManageAccess, async (req, res) => {
  try { res.status(201).json({ success: true, data: await PayrollAccessPolicyService.create(req.body, (req as any).user, req) }); }
  catch (error: any) { res.status(/exists|unique/i.test(error?.message || '') ? 409 : 422).json({ success: false, message: error?.message || 'Payroll role could not be created.' }); }
});
router.put('/access/roles/:roleId/draft', authenticate, canManageAccess, async (req, res) => {
    try { res.json({ success: true, data: await PayrollAccessPolicyService.saveDraft(req.params.roleId, req.body?.permissions, Number(req.body?.expectedRevision ?? -1), (req as any).user, req, req.body?.description) }); }
  catch (error: any) { res.status(error?.code === 'CONFLICT' ? 409 : /not found/i.test(error?.message || '') ? 404 : 422).json({ success: false, message: error?.message || 'Payroll role draft could not be saved.' }); }
});
router.post('/access/roles/:roleId/activate', authenticate, canManageAccess, async (req, res) => {
  try { res.json({ success: true, data: await PayrollAccessPolicyService.activate(req.params.roleId, Number(req.body?.expectedRevision ?? -1), (req as any).user, req) }); }
  catch (error: any) { res.status(error?.code === 'CONFLICT' ? 409 : /not found/i.test(error?.message || '') ? 404 : 422).json({ success: false, message: error?.message || 'Payroll role could not be activated.' }); }
});
router.post('/access/roles/:roleId/status', authenticate, canManageAccess, async (req, res) => {
  try { res.json({ success: true, data: await PayrollAccessPolicyService.setStatus(req.params.roleId, req.body?.enabled === true, Number(req.body?.expectedRevision ?? -1), (req as any).user, req) }); }
  catch (error: any) { res.status(error?.code === 'CONFLICT' ? 409 : /not found/i.test(error?.message || '') ? 404 : 422).json({ success: false, message: error?.message || 'Payroll role status could not be changed.' }); }
});
router.put('/access/role-assignments/:userId', authenticate, canManageAccess, async (req, res) => {
  try { res.json({ success: true, data: await PayrollAccessPolicyService.assign(req.params.userId, String(req.body?.roleId || ''), (req as any).user, req) }); }
  catch (error: any) { res.status(error?.code === 'CONFLICT' ? 409 : /not found/i.test(error?.message || '') ? 404 : 422).json({ success: false, message: error?.message || 'Payroll role could not be assigned.' }); }
});
router.delete('/access/role-assignments/:userId', authenticate, canManageAccess, async (req, res) => {
  try { res.json({ success: true, data: await PayrollAccessPolicyService.unassign(req.params.userId, (req as any).user, req) }); }
  catch (error: any) { res.status(/not found/i.test(error?.message || '') ? 404 : 422).json({ success: false, message: error?.message || 'Payroll role assignment could not be removed.' }); }
});
router.get('/documents', authenticate, canViewVault, PayrollDocumentController.list);
router.post('/documents', authenticate, canManageVault, payrollDocumentMultipart, PayrollDocumentController.upload);
router.get('/documents/:id/download', authenticate, canViewVault, PayrollDocumentController.download);

// ===== COMPLIANCE REPORT STUDIO =====
router.get('/reports', authenticate, canViewReports, PayrollReportController.list);
router.get('/reports/:id/export', authenticate, canViewReports, PayrollReportController.export);
// Department scoping of Payroll reports (UAT PAY-RPT-007): which departments a user's reports cover.
router.get('/access/report-scopes/:userId', authenticate, requireAnyPermission([P.accessView, P.accessManage]), async (req, res) => {
  const { prisma } = await import('../utils/database');
  const rows: any[] = await prisma.$queryRawUnsafe('SELECT department_name AS departmentName FROM payroll_report_department_scopes WHERE user_id = ? ORDER BY department_name', req.params.userId);
  res.json({ success: true, data: { userId: req.params.userId, departments: rows.map((r) => r.departmentName) } });
});
router.put('/access/report-scopes/:userId', authenticate, requireAnyPermission([P.accessManage]), async (req, res) => {
  const { prisma } = await import('../utils/database');
  const { randomUUID } = await import('crypto');
  const departments = Array.isArray(req.body?.departments) ? [...new Set(req.body.departments.map((d: any) => String(d || '').trim()).filter(Boolean))] : null;
  if (!departments) return res.status(400).json({ success: false, message: 'Send the list of departments (an empty list removes the scope).' });
  const user = await prisma.user.findUnique({ where: { id: req.params.userId }, select: { id: true, email: true } });
  if (!user) return res.status(404).json({ success: false, message: 'User not found.' });
  const known = await prisma.department.findMany({ where: { name: { in: departments as string[] } }, select: { name: true } });
  const unknown = (departments as string[]).filter((d) => !known.some((k) => k.name.toLowerCase() === d.toLowerCase()));
  if (unknown.length) return res.status(400).json({ success: false, message: `Unknown department: ${unknown.join(', ')}` });
  await prisma.$transaction([
    prisma.$executeRawUnsafe('DELETE FROM payroll_report_department_scopes WHERE user_id = ?', user.id),
    ...known.map((d) => prisma.$executeRawUnsafe('INSERT INTO payroll_report_department_scopes (id, user_id, department_name, created_by) VALUES (?,?,?,?)', randomUUID(), user.id, d.name, (req as any).user?.id || null)),
  ]);
  await PayrollAuditService.record({ action: 'REPORT_SCOPE_UPDATED', eventClass: 'Security', entityType: 'payroll_report_scope', entityId: user.id, entityLabel: user.email, detail: `Payroll report department scope set to ${known.map((d) => d.name).join(', ') || 'role default'}.`, actor: (req as any).user, request: req }).catch(() => undefined);
  res.json({ success: true, data: { userId: user.id, departments: known.map((d) => d.name) } });
});
router.post('/reports/generate', authenticate, canManageReports, PayrollReportController.generate);
router.post('/reports/:id/ready-for-filing', authenticate, canManageReports, PayrollReportController.markReadyForFiling);

// ===== BULK EMPLOYEE IMPORT (PAY-EMP-009/010, PAY-SEC-012) + EXTERNAL BANK FILE VALIDATION (PAY-BNK-013) =====
import { PayrollImportValidationController as PIV, importUpload } from '../controllers/PayrollImportValidationController';
router.get('/employee-imports/template', authenticate, canManageEmployees, PIV.template);
router.post('/employee-imports/validate', authenticate, canManageEmployees, importUpload, PIV.validate);
router.post('/employee-imports/:id/confirm', authenticate, canManageEmployees, PIV.confirm);
router.get('/employee-imports/:id', authenticate, canManageEmployees, PIV.getBatch);
router.post('/bank-file/external/validate', authenticate, canManageBankFile, importUpload, PIV.validateBankFile);
router.get('/bank-file/external/:id', authenticate, canViewBankFile, PIV.getExternalBankFile);
router.post('/bank-file/external/:id/ready', authenticate, canManageBankFile, PIV.markReady);

// ---- Lifecycle and period inputs (UAT 2026-11 gap build) -------------------------------------
import { PayrollLifecycleController as PLC } from '../controllers/PayrollLifecycleController';
import { PayrollDepartmentHistoryService } from '../services/payroll/PayrollDepartmentHistoryService';
import { PayrollEmployerEntityService } from '../services/payroll/PayrollEmployerEntityService';
router.get('/runs/:id/preview', authenticate, canViewRuns, PLC.preview);
router.get('/employees/:id/salary-changes', authenticate, canViewEmployees, PLC.listSalaryChanges);
router.post('/employees/:id/salary-changes', authenticate, canManageEmployees, PLC.scheduleSalaryChange);
router.post('/employees/:id/terminate-effective', authenticate, canManageEmployees, PLC.terminateEffective);
router.post('/employees/:id/rehire', authenticate, canManageEmployees, PLC.rehire);
router.get('/employees/:id/episodes', authenticate, canViewEmployees, PLC.episodes);
router.put('/employees/:id/pay-basis', authenticate, canManageEmployees, PLC.setPayBasis);
// Creating a loan sets a recurring deduction: same grant as deduction components (UAT PAY-DED-008).
router.post('/loans', authenticate, canManageComponents, PLC.createLoan);
router.get('/loans', authenticate, canViewInputs, PLC.listLoans);
router.get('/loans/:id', authenticate, canViewInputs, PLC.getLoan);
router.put('/loans/:id', authenticate, canManageComponents, PLC.updateLoan);
router.post('/leave-requests', authenticate, canManageLeave, PLC.requestLeave);
router.get('/leave-requests', authenticate, canViewLeave, PLC.listLeave);
router.post('/leave-requests/:id/approve', authenticate, canManageLeave, PLC.decideLeave(true));
router.post('/leave-requests/:id/reject', authenticate, canManageLeave, PLC.decideLeave(false));
router.get('/leave-transactions', authenticate, canViewLeave, PLC.leaveTransactions);
router.post('/employee/leave-requests', authenticate, PLC.requestOwnLeave);
router.get('/employee/leave-history', authenticate, PLC.ownLeaveHistory);
router.post('/time-entries/import', authenticate, canManageInputs, PLC.importTime);
router.post('/time-entries/sync', authenticate, canManageInputs, PLC.syncTime);
router.post('/time-entries/:id/approve', authenticate, canManageInputs, PLC.approveTime);
router.get('/time-entries', authenticate, canViewInputs, PLC.listTime);
router.get('/time-sync-batches', authenticate, canViewInputs, PLC.listTimeBatches);
router.put('/allowance-types/:id/policy', authenticate, canManageComponents, PLC.setAllowancePolicy);
router.get('/allowance-exceptions', authenticate, requireAnyPermission([P.runsApprove, P.componentsView, P.componentsManage]), PLC.listAllowanceExceptions);
router.post('/allowance-exceptions/:id/approve', authenticate, canApproveRuns, PLC.decideAllowanceException(true));
router.post('/allowance-exceptions/:id/reject', authenticate, canApproveRuns, PLC.decideAllowanceException(false));
router.post('/fx-rate-requests', authenticate, canManageSettings, PLC.requestFxRate);
router.get('/fx-rate-requests', authenticate, canCheckSettings2, PLC.listFxRequests);
router.post('/fx-rate-requests/:id/approve', authenticate, canCheckSettings, PLC.decideFx(true));
router.post('/fx-rate-requests/:id/reject', authenticate, canCheckSettings, PLC.decideFx(false));
router.post('/statutory/versions', authenticate, canManageTax, PLC.createStatutoryVersion);
router.get('/statutory/versions', authenticate, canCheckTax2, PLC.listStatutoryVersions);
router.post('/statutory/versions/:id/approve', authenticate, canCheckTax, PLC.decideStatutoryVersion(true));
router.post('/statutory/versions/:id/reject', authenticate, canCheckTax, PLC.decideStatutoryVersion(false));
router.post('/statutory-corrections', authenticate, canManageTax, PLC.createCorrection);
router.get('/statutory-corrections', authenticate, canCheckTax2, PLC.listCorrections);
router.post('/statutory-corrections/:id/approve', authenticate, canCheckTax, PLC.decideCorrection(true));
router.post('/statutory-corrections/:id/reject', authenticate, canCheckTax, PLC.decideCorrection(false));
router.get('/payslip-deliveries', authenticate, canViewRuns, PLC.listDeliveries);

// PAY-INT-006: HR -> Payroll department / cost-centre sync (effective-dated, source HR + timestamp).
router.post('/hr-sync/departments', authenticate, canManageEmployees, handle((req) => PayrollDepartmentHistoryService.syncFromHr(req.body, req.user?.id)));
router.get('/employees/:id/department-history', authenticate, canViewEmployees, handle((req) => PayrollDepartmentHistoryService.history(req.params.id)));
// PAY-INT-008: legal employer of a pay group, and the per-employer payroll-to-accounting payload.
router.get('/employers', authenticate, canViewRuns, handle(() => PayrollEmployerEntityService.employers()));
router.put('/pay-groups/:id/employer', authenticate, canManageSettings, handle((req) => PayrollEmployerEntityService.setPayGroupEntity(req.params.id, req.body?.forecastEntityId || null)));
router.get('/accounting-payload', authenticate, canViewRuns, handle((req) => PayrollEmployerEntityService.accountingPayload(req.user?.id, req.query.entityId ? String(req.query.entityId) : undefined)));

// PAY-E2E-008: end-to-end UAT register, defect register, statutory/training summary and client acceptance sign-off.
// Sign-off is refused with 409 PAYROLL_UAT_BLOCKERS_OPEN while a P0 case is Fail/Blocked/Not Run or a critical
// defect is open without a waiver. No dedicated UAT permission exists, so existing grants are reused.
const canViewUat = requireAnyPermission([P.reportsView, P.reportsManage, P.auditView]);
const canManageUat = requireAnyPermission([P.reportsManage, P.settingsManage]);
const canSignUat = requireAnyPermission([P.runsApprove, P.settingsManage]);
const uat = (fn: (req: any) => Promise<unknown>, created = false) => async (req: any, res: any) => {
  try {
    res.status(created ? 201 : 200).json({ success: true, data: await fn(req) });
  } catch (e: any) {
    res.status(e?.status || 400).json({ success: false, message: e?.message || 'Error', ...(e?.code ? { code: e.code } : {}), ...(e?.details ? { details: e.details } : {}) });
  }
};
router.get('/uat/overview', authenticate, canViewUat, uat(() => PayrollUatService.overview()));
router.get('/uat/context', authenticate, canViewUat, uat(() => PayrollUatService.context()));
router.get('/uat/cases', authenticate, canViewUat, uat((req) => PayrollUatService.listCases({ priority: req.query.priority, status: req.query.status, search: req.query.search })));
router.put('/uat/cases/:caseId', authenticate, canManageUat, uat((req) => PayrollUatService.updateCase(req.params.caseId, req.body, req.user?.id)));
router.get('/uat/defects', authenticate, canViewUat, uat(() => PayrollUatService.listDefects()));
router.post('/uat/defects', authenticate, canManageUat, uat((req) => PayrollUatService.createDefect(req.body, req.user?.id), true));
router.put('/uat/defects/:id', authenticate, canManageUat, uat((req) => PayrollUatService.updateDefect(req.params.id, req.body, req.user?.id)));
router.delete('/uat/defects/:id', authenticate, canManageUat, uat((req) => PayrollUatService.deleteDefect(req.params.id)));
router.get('/uat/statutory', authenticate, canViewUat, uat(() => PayrollUatService.statutorySummary()));
router.get('/uat/training', authenticate, canViewUat, uat(() => PayrollUatService.trainingSummary()));
router.put('/uat/training/:code', authenticate, canManageUat, uat((req) => PayrollUatService.setTraining(req.params.code, req.body, req.user?.id)));
router.get('/uat/readiness', authenticate, canViewUat, uat(() => PayrollUatService.readiness()));
router.get('/uat/signoffs', authenticate, canViewUat, uat(() => PayrollUatService.listSignoffs()));
router.post('/uat/signoffs', authenticate, canSignUat, uat((req) => PayrollUatService.signOff(req.body, req.user?.id), true));

export default router;
