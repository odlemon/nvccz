/**
 * Payroll V6 permission catalogue and default role grants.
 *
 * Naming follows the house convention already used by the performance module:
 *   <module>.<area>.<view|manage>
 *
 * IMPORTANT (code + data coupling): adding a guard here does nothing on its own.
 * Roles carry their grants in `Role.permissions` (a JSON array of {name,value}).
 * A guard shipped without a matching grant produces a 403 on every request.
 * Run `npm run db:migrate:payroll-v6-permissions` after changing this file.
 */

export const PAYROLL_PERMISSIONS = {
  dashboardView: "payroll.dashboard.view",

  employeesView: "payroll.employees.view",
  employeesManage: "payroll.employees.manage",

  runsView: "payroll.runs.view",
  runsManage: "payroll.runs.manage",
  /** Maker-checker checker side. Deliberately NOT granted to the same role that prepares runs. */
  runsApprove: "payroll.runs.approve",
  /** Releasing bank files / distributing payslips. */
  runsRelease: "payroll.runs.release",

  componentsView: "payroll.components.view",
  componentsManage: "payroll.components.manage",

  taxView: "payroll.tax.view",
  taxManage: "payroll.tax.manage",

  leaveView: "payroll.leave.view",
  leaveManage: "payroll.leave.manage",

  trainingView: "payroll.training.view",
  trainingManage: "payroll.training.manage",

  vaultView: "payroll.vault.view",
  vaultManage: "payroll.vault.manage",

  reportsView: "payroll.reports.view",
  reportsManage: "payroll.reports.manage",

  auditView: "payroll.audit.view",

  accessView: "payroll.access.view",
  accessManage: "payroll.access.manage",

  settingsView: "payroll.settings.view",
  settingsManage: "payroll.settings.manage",

  vendorsView: "payroll.vendors.view",
  vendorsManage: "payroll.vendors.manage",

  calendarView: "payroll.calendar.view",
  calendarManage: "payroll.calendar.manage",

  exceptionsView: "payroll.exceptions.view",
  exceptionsManage: "payroll.exceptions.manage",

  // Inputs & Validation and Onboarding had no backend at all, so no permission was ever minted
  // for them. Added with the endpoints, and granted below in the same change — a guard shipped
  // without its grant 403s every request, which has bitten this codebase twice.
  inputsView: "payroll.inputs.view",
  inputsManage: "payroll.inputs.manage",

  onboardingView: "payroll.onboarding.view",
  onboardingManage: "payroll.onboarding.manage",

  // Payroll bank file (salary payment instruction file). Separate from runs.release on purpose:
  // the file carries every employee's account number, so who may configure the layout, who may
  // generate it and who may take the file away are each their own grant.
  bankFileView: "payroll.bankfile.view",
  bankFileManage: "payroll.bankfile.manage",
  bankFileGenerate: "payroll.bankfile.generate",
  bankFileDownload: "payroll.bankfile.download",
} as const

export type PayrollPermission =
  (typeof PAYROLL_PERMISSIONS)[keyof typeof PAYROLL_PERMISSIONS]

export const ALL_PAYROLL_PERMISSIONS: string[] = Object.values(PAYROLL_PERMISSIONS)

const P = PAYROLL_PERMISSIONS

/**
 * Default grants per role NAME (matched case-insensitively against `Role.name`,
 * falling back to `Role.roleCode`). Roles absent from this map are left untouched
 * by the migration, so hand-tuned grants elsewhere are never clobbered.
 *
 * Segregation of duties: `payroll.runs.manage` (maker) and `payroll.runs.approve`
 * (checker) are never granted to the same non-admin role.
 */
export const PAYROLL_ROLE_GRANTS: Record<string, string[]> = {
  // Full administrative access, both sides of maker-checker.
  "System Administrator": ALL_PAYROLL_PERMISSIONS,
  "Super Admin": ALL_PAYROLL_PERMISSIONS,
  admin: ALL_PAYROLL_PERMISSIONS,
  // Employee records, payroll configuration (pay calendar, earnings and deduction
  // components, bank file templates, inputs, leave), statutory controls, and payroll output
  // distribution. The client UAT pack (PAY-SET/SAL/DED/FX) has this role own configuration.
  // Approval remains with a separate approver for maker-checker: no runs.approve here.
  "Payroll Administrator": [
    P.dashboardView,
    P.employeesView,
    P.employeesManage,
    P.runsView,
    P.runsManage,
    P.runsRelease,
    P.componentsView,
    P.componentsManage,
    P.calendarView,
    P.calendarManage,
    P.settingsView,
    P.settingsManage,
    P.inputsView,
    P.inputsManage,
    P.exceptionsView,
    P.exceptionsManage,
    P.leaveView,
    P.leaveManage,
    P.vaultView,
    P.vaultManage,
    P.onboardingView,
    P.onboardingManage,
    P.taxView,
    P.taxManage,
    P.reportsView,
    P.reportsManage,
    P.auditView,
    P.bankFileView,
    P.bankFileManage,
    P.bankFileGenerate,
    P.bankFileDownload,
  ],

  // Defines salary structures and is the independent run approver (UAT PAY-RUN-006).
  // Cannot release. Approval of a run they prepared or submitted is refused by
  // PayrollRunApprovalService, so maker-checker holds even with runs.manage.
  "Payroll Manager": [
    P.dashboardView,
    P.employeesView,
    P.runsView,
    P.runsManage,
    P.runsApprove,
    P.componentsView,
    P.componentsManage,
    P.calendarView,
    // Approves leave requests and imported time entries (checker on period inputs).
    P.leaveView,
    P.leaveManage,
    P.inputsView,
    P.inputsManage,
    // Payroll reports, limited to the manager's own department(s) by
    // PayrollReportService department scoping (UAT PAY-RPT-007).
    P.reportsView,
    P.reportsManage,
    P.bankFileView,
    P.bankFileManage,
    P.bankFileGenerate,
    P.bankFileDownload,
  ],

  // Standing maker access for Finance Assistants (replaces ad-hoc temporary roles).
  // Prepares and edits runs and their inputs and can read the supporting data, but holds
  // NEITHER runs.approve (checker) NOR runs.release, so a Finance Assistant can never
  // approve or release a run they prepared. May view bank-file status (masked accounts) but
  // may NOT generate, regenerate or download a bank file carrying full account numbers
  // (UAT PAY-BNK-010). No access, settings or employee-record management.
  "Finance Assistant": [
    P.dashboardView,
    P.employeesView,
    P.runsView,
    P.runsManage,
    P.componentsView,
    P.calendarView,
    P.inputsView,
    P.inputsManage,
    P.reportsView,
    P.bankFileView,
  ],

  // Generates the statutory outputs required by HR (P4 and NSSA schedules).
  "HR Manager": [
    P.dashboardView,
    P.reportsView,
    P.reportsManage,
  ],

  // All other staff roles use authenticated, self-scoped My Pay routes only.
  // They receive no Payroll administration grants by virtue of their global role.
}

/**
 * Areas whose write routes must never be reachable by an authenticated user
 * with no payroll grant at all. Used by tests and the verification script.
 */
export const PAYROLL_WRITE_PERMISSIONS: string[] = ALL_PAYROLL_PERMISSIONS.filter(
  (n) => n.endsWith(".manage") || n.endsWith(".approve") || n.endsWith(".release"),
)
