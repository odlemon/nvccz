// @ts-nocheck
import { hasAnySignal, isAdminViewer } from "../services/performanceScorecardSupport";
import { procurementScopeAllows } from "./userMasterAccess";
import { PAYROLL_ROLE_GRANTS } from "./payrollPermissions";

export type PermissionEntry = { name: string; value: boolean };

/** Admin-equivalent module access for CFO — accounting, procurement, payroll shell, forecasting shell, events. */
export const CFO_MODULE_PERMISSIONS: PermissionEntry[] = [
  { name: "view_dashboard", value: true },
  { name: "view_reports", value: true },
  { name: "view_accounting", value: true },
  { name: "manage_accounting", value: true },
  { name: "view_ledger", value: true },
  { name: "manage_ledger", value: true },
  { name: "view_financial_reports", value: true },
  { name: "manage_financial_reports", value: true },
  { name: "bank_reconciliation", value: true },
  { name: "accounting.period_lock.view", value: true },
  { name: "accounting.period_lock.manage", value: true },
  { name: "accounting.period_lock.override", value: true },
  { name: "accounting.period_lock.audit_view", value: true },
  { name: "accounting.treasury.manage", value: true },
  { name: "accounting.treasury.approve", value: true },
  { name: "accounting.timesheets.view", value: true },
  { name: "accounting.timesheets.manage", value: true },
  { name: "view_business_operations", value: true },
  { name: "manage_business_operations", value: true },
  { name: "view_events", value: true },
  { name: "create_events", value: true },
  { name: "edit_events", value: true },
  { name: "delete_events", value: true },
];

const CFO_PERMISSION_NAMES = new Set(CFO_MODULE_PERMISSIONS.map((p) => p.name));

/** Accounting permissions are the bounded grant set the CEO receives under the task's full Accounting rule. */
export const ACCOUNTING_PERMISSION_NAMES = new Set([
  "view_accounting", "manage_accounting", "view_ledger", "manage_ledger", "view_financial_reports",
  "manage_financial_reports", "bank_reconciliation", "accounting.period_lock.view", "accounting.period_lock.manage",
  "accounting.period_lock.override", "accounting.period_lock.audit_view", "accounting.treasury.manage",
  "accounting.treasury.approve", "accounting.timesheets.view", "accounting.timesheets.manage", "accounting.access.manage",
]);

export function isCeo(user: any): boolean {
  if (!user) return false;
  const code = String(user.roleCode || user.role?.code || "").trim().toUpperCase();
  const name = String(user.role?.name || "").trim().toUpperCase().replace(/\\s+/g, "_");
  return code === "CEO" || name === "CEO";
}

const PLATFORM_ADMIN_IDENTITIES = new Set(["ADMIN", "ADMINISTRATOR", "SYSADMIN", "SYSTEM_ADMIN", "SYSTEM_ADMINISTRATOR", "SUPER_ADMIN", "SUPERADMIN"]);

export function isPlatformAdministrator(user: any): boolean {
  if (!user) return false;
  const code = String(user.roleCode || user.role?.code || "").trim().toUpperCase();
  const name = String(user.role?.name || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
  return PLATFORM_ADMIN_IDENTITIES.has(code) || PLATFORM_ADMIN_IDENTITIES.has(name);
}

export function isCeoOrPlatformAdministrator(user: any): boolean {
  return isCeo(user) || isPlatformAdministrator(user);
}

/**
 * Accounting approval authority (NVCCZ rule, 2026-11): only the Finance Manager and the CFO approve anything in
 * Accounting — posting journals, approving invoices, credit notes, customers, payments and payment runs, cashbook
 * approvals, treasury accruals, period close/reopen. The keys below are the approver keys: whoever else holds them
 * (CEO, platform administrators, a role JSON that carries them) is treated as not holding them. Finance Officers and
 * Finance Assistants prepare and submit; the services' maker-checker then queues their work for an approver.
 * Identity is exact (role code or role name), not the loose wording signals isCfoUser uses, so a UAT role named
 * "... Temporary CFO Access" is not an approver.
 */
export const ACCOUNTING_APPROVER_KEYS = new Set(["manage_ledger", "accounting.treasury.approve", "accounting.period_lock.override"]);
const ACCOUNTING_APPROVER_IDENTITIES = new Set(["FIN_MGR", "FINANCE_MANAGER", "CFO", "CHIEF_FINANCIAL_OFFICER"]);

export function isAccountingApprover(user: any): boolean {
  if (!user) return false;
  const norm = (v: unknown) => String(v || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
  // The assigned role row decides; the denormalised users.roleCode is only a fallback when no role row is loaded
  // (a stale roleCode "CFO" on a user whose role is now "admin" must not make them an approver).
  const identities = user.role ? [user.role.code, user.role.name] : [user.roleCode];
  return identities.some((v) => ACCOUNTING_APPROVER_IDENTITIES.has(norm(v)));
}

/** A system integration acting on a workflow's behalf (e.g. portfolio fee billing posts its own invoice), not a person. */
function isAccountingSystemActor(user: any): boolean {
  return String(user?.roleCode || "").trim().toUpperCase() === "INTEGRATION" && String(user?.role?.name || "") === "Integration" && !user?.role?.id;
}

/** The Accounting Audit Trail (page and API) is for the CEO and system administrators only — not Finance Manager or CFO. */
export function canViewAccountingAuditTrail(user: any): boolean {
  return isCeoOrPlatformAdministrator(user);
}

export function isCfoUser(user: any): boolean {
  if (!user) return false;
  const code = String(user.roleCode || "")
    .trim()
    .toUpperCase();
  if (code === "CFO") return true;
  return hasAnySignal(user, ["chief financial officer", "cfo"]);
}

export function roleHasPermissionInJson(
  user: any,
  permissionName: string
): boolean {
  const perms = user?.role?.permissions;
  if (!Array.isArray(perms)) return false;
  return perms.some((p: any) => p?.name === permissionName && p?.value === true);
}

/** Payroll Administrator is a business role, not a platform administrator. */
function isPayrollPlatformAdministrator(user: any): boolean {
  const code = String(user?.roleCode || user?.role?.code || "").trim().toUpperCase();
  if (["ADMIN", "SYSADMIN", "SUPER_ADMIN"].includes(code)) return true;
  const name = String(user?.role?.name || "").trim().toLowerCase();
  return [
    "admin",
    "administrator",
    "system administrator",
    "super admin",
    "super administrator",
  ].includes(name);
}

export function userHasEffectivePermission(user: any, permissionName: string): boolean {
  // User Master: a person's procurement function / access profile can only narrow what their role grants.
  if (!procurementScopeAllows(user, permissionName)) return false;
  // Platform administrators are intentionally not required to carry every
  // Platform administrator grants are based on exact role identities. Payroll's
  // business administrator role is intentionally excluded from that global grant.
  const isPayrollPermission = permissionName.startsWith("payroll.");
  if (isPayrollPermission ? isPayrollPlatformAdministrator(user) : isPlatformAdministrator(user)) return true;
  // The CEO receives full Accounting access only.
  if (!isPayrollPermission && isCeo(user) && ACCOUNTING_PERMISSION_NAMES.has(permissionName)) return true;
  // Payroll policies are module-scoped overlays. When a user has an assigned
  // Payroll role, its active grants are authoritative for payroll.* only; their
  // platform Role remains untouched and continues governing other modules.
  if (permissionName.startsWith("payroll.") && user?.payrollAccessRoleAssignment) {
    const assigned = user.payrollAccessRoleAssignment.role;
    if (!assigned || assigned.status !== "enabled" || !assigned.activeVersion) return false;
    const grants = assigned.activeVersion.permissions;
    return Boolean(grants && typeof grants === "object" && grants[permissionName] === true);
  }
  // Accounting approver keys: Finance Manager / CFO only, ahead of every administrator or CEO bypass below.
  if (ACCOUNTING_APPROVER_KEYS.has(permissionName) && !isAccountingApprover(user) && !isAccountingSystemActor(user)) return false;
  // Payroll administration is limited to the three designated business roles.
  // Other staff, including Finance managers and executives, retain employee
  // self-service through the separately authenticated and self-scoped My Pay API.
  // Explicit platform administrators were granted above.
  if (permissionName.startsWith("payroll.")) {
    const roleName = String(user?.role?.name || "").trim().toLowerCase();
    const roleCode = String(user?.roleCode || user?.role?.code || "").trim().toUpperCase();
    const roleNameByCode: Record<string, string> = {
      PAYROLL_ADMIN: "Payroll Administrator",
      PAYROLL_MGR: "Payroll Manager",
      HR_MGR: "HR Manager",
    };
    const configuredRoleName = Object.keys(PAYROLL_ROLE_GRANTS).find(
      (name) => name.toLowerCase() === roleName,
    ) || roleNameByCode[roleCode];
    const allowedGrants = configuredRoleName
      ? PAYROLL_ROLE_GRANTS[configuredRoleName]
      : undefined;
    // Treat the code policy as an upper bound as well as the stored grant. This
    // keeps stale or overbroad Role.permissions entries from adding Payroll
    // capabilities beyond the approved Payroll/HR persona responsibilities.
    if (!allowedGrants?.includes(permissionName)) return false;
  }
  if (roleHasPermissionInJson(user, permissionName)) return true;
  if (isCfoUser(user) && CFO_PERMISSION_NAMES.has(permissionName)) return true;
  return false;
}

/** Admin or CFO — for module controllers (procurement, events) without granting global admin. */
export function isModulePrivilegedUser(user: any): boolean {
  if (!user) return false;
  if (isAdminViewer(user)) return true;
  const code = String(user.roleCode || "")
    .trim()
    .toUpperCase();
  if (code === "ADMIN") return true;
  return isCfoUser(user);
}

export function normalizeRoleToken(value: unknown): string {
  return String(value || "").toLowerCase().trim();
}

/** Legacy `authorize([...])` role-name list match (case-insensitive, roleCode, CFO alias). */
export function userMatchesAuthorizeRoleList(user: any, allowedRoles: string[]): boolean {
  const allowed = allowedRoles.map(normalizeRoleToken);
  const name = normalizeRoleToken(user?.role?.name);
  const code = normalizeRoleToken(user?.roleCode);
  if (allowed.includes(name) || (code && allowed.includes(code))) return true;
  if (name === "chief financial officer" && allowed.includes("cfo")) return true;
  return false;
}

/**
 * CFO bypass for legacy `authorize(["admin","accountant",...])` routes.
 * Does not grant admin-only or investment-manager routes.
 */
export function cfoPassesLegacyAuthorize(user: any, allowedRoles: string[]): boolean {
  if (!isCfoUser(user)) return false;
  const allowed = new Set(allowedRoles.map(normalizeRoleToken));
  const hasInvestmentScope = ["fund_manager", "investments_manager"].some((s) => allowed.has(s));

  if (allowed.has("accountant") && userHasEffectivePermission(user, "view_accounting")) {
    return true;
  }
  if (
    allowed.has("finance_manager") &&
    !hasInvestmentScope &&
    userHasEffectivePermission(user, "view_accounting")
  ) {
    return true;
  }
  if (["hr_manager", "payroll_manager"].some((s) => allowed.has(s))) {
    return true;
  }
  if (
    (allowed.has("manager") || allowed.has("user")) &&
    userHasEffectivePermission(user, "view_financial_reports")
  ) {
    return true;
  }
  if (
    allowed.has("procurement") ||
    allowed.has("proc_mgr") ||
    (allowed.has("operations") && userHasEffectivePermission(user, "view_business_operations"))
  ) {
    return true;
  }
  return false;
}

export function mergeCfoModulePermissions(
  existing: PermissionEntry[] | null | undefined
): PermissionEntry[] {
  const merged = new Map<string, PermissionEntry>();
  for (const p of Array.isArray(existing) ? existing : []) {
    if (p?.name) merged.set(p.name, { name: p.name, value: !!p.value });
  }
  for (const p of CFO_MODULE_PERMISSIONS) {
    merged.set(p.name, { ...p });
  }
  return [...merged.values()];
}

/** Role JSON merged with CFO module grants — for period-lock override and similar checks. */
export function getEffectiveRolePermissions(user: any): PermissionEntry[] {
  return mergeCfoModulePermissions(
    Array.isArray(user?.role?.permissions) ? user.role.permissions : []
  );
}
