import {
  CFO_MODULE_PERMISSIONS,
  cfoPassesLegacyAuthorize,
  isCfoUser,
  isModulePrivilegedUser,
  mergeCfoModulePermissions,
  userHasEffectivePermission,
  userMatchesAuthorizeRoleList,
} from "../config/cfoModulePermissions";

const cfoUser = {
  roleCode: "CFO",
  role: { name: "Chief Financial Officer", permissions: [] },
};

const regularUser = {
  roleCode: "FIN_ASST",
  role: { name: "Finance Assistant", permissions: [{ name: "view_accounting", value: true }] },
};

describe("cfoModulePermissions", () => {
  test("isCfoUser matches roleCode and role name", () => {
    expect(isCfoUser(cfoUser)).toBe(true);
    expect(isCfoUser({ roleCode: null, role: { name: "Chief Financial Officer" } })).toBe(true);
    expect(isCfoUser(regularUser)).toBe(false);
  });

  test("userHasEffectivePermission grants CFO accounting and events perms without JSON", () => {
    expect(userHasEffectivePermission(cfoUser, "manage_accounting")).toBe(true);
    expect(userHasEffectivePermission(cfoUser, "accounting.period_lock.override")).toBe(true);
    expect(userHasEffectivePermission(cfoUser, "view_business_operations")).toBe(true);
    expect(userHasEffectivePermission(cfoUser, "edit_events")).toBe(true);
    expect(userHasEffectivePermission(cfoUser, "manage_users")).toBe(false);
  });

  test("userHasEffectivePermission uses role JSON when present", () => {
    expect(userHasEffectivePermission(regularUser, "view_accounting")).toBe(true);
    expect(userHasEffectivePermission(regularUser, "manage_accounting")).toBe(false);
  });

  test("Payroll administration is limited to designated roles and platform admins", () => {
    const payrollManager = {
      roleCode: "PAYROLL_MGR",
      role: {
        name: "Payroll Manager",
        permissions: [
          { name: "payroll.runs.manage", value: true },
          { name: "payroll.runs.approve", value: true },
          { name: "payroll.components.manage", value: true },
        ],
      },
    };
    const hrManager = {
      roleCode: "HR_MGR",
      role: {
        name: "HR Manager",
        permissions: [
          { name: "payroll.reports.view", value: true },
          { name: "payroll.reports.manage", value: true },
          { name: "payroll.runs.manage", value: true },
        ],
      },
    };
    const financeManager = {
      roleCode: "FIN_MGR",
      role: {
        name: "Finance Manager",
        permissions: [{ name: "payroll.runs.approve", value: true }],
      },
    };
    const employee = {
      roleCode: "OPS_MEM",
      role: {
        name: "Operations Member",
        permissions: [{ name: "payroll.employees.view", value: true }],
      },
    };

    expect(userHasEffectivePermission(payrollManager, "payroll.runs.manage")).toBe(true);
    expect(userHasEffectivePermission(payrollManager, "payroll.runs.approve")).toBe(false);
    expect(userHasEffectivePermission(payrollManager, "payroll.runs.release")).toBe(false);
    expect(userHasEffectivePermission(payrollManager, "payroll.components.manage")).toBe(true);
    expect(userHasEffectivePermission(payrollManager, "payroll.employees.manage")).toBe(false);
    expect(userHasEffectivePermission(hrManager, "payroll.reports.view")).toBe(true);
    expect(userHasEffectivePermission(hrManager, "payroll.reports.manage")).toBe(true);
    expect(userHasEffectivePermission(hrManager, "payroll.employees.manage")).toBe(false);
    expect(userHasEffectivePermission(hrManager, "payroll.runs.view")).toBe(false);
    const payrollAdmin = {
      roleCode: "PAYROLL_ADMIN",
      role: {
        name: "Payroll Administrator",
        permissions: [
          { name: "payroll.employees.manage", value: true },
          { name: "payroll.runs.release", value: true },
          { name: "payroll.runs.approve", value: true },
        ],
      },
    };
    expect(userHasEffectivePermission(payrollAdmin, "payroll.employees.manage")).toBe(true);
    expect(userHasEffectivePermission(payrollAdmin, "payroll.runs.release")).toBe(true);
    expect(userHasEffectivePermission(payrollAdmin, "payroll.runs.approve")).toBe(false);
    expect(userHasEffectivePermission(payrollAdmin, "manage_accounting")).toBe(false);
    expect(userHasEffectivePermission(payrollAdmin, "manage_users")).toBe(false);
    expect(userHasEffectivePermission(financeManager, "payroll.runs.approve")).toBe(false);
    expect(userHasEffectivePermission(employee, "payroll.employees.view")).toBe(false);
    expect(userHasEffectivePermission({ roleCode: "SUPER_ADMIN", role: { name: "Super Admin" } }, "payroll.settings.manage")).toBe(true);
  });

  test("CEO receives the bounded full Accounting override, not global user administration", () => {
    const ceo = { roleCode: "CEO", role: { name: "CEO", permissions: [] } };
    expect(userHasEffectivePermission(ceo, "accounting.access.manage")).toBe(true);
    expect(userHasEffectivePermission(ceo, "manage_ledger")).toBe(true);
    expect(userHasEffectivePermission(ceo, "manage_users")).toBe(false);
  });

  test("platform administrator aliases receive Accounting grants without rows", () => {
    for (const user of [
      { roleCode: "SYSADMIN", role: { name: "System Administrator", permissions: [] } },
      { roleCode: "SUPER_ADMIN", role: { name: "Super Admin", permissions: [] } },
      { roleCode: "ADMIN", role: { name: "admin", permissions: [] } },
    ]) {
      expect(userHasEffectivePermission(user, "accounting.access.manage")).toBe(true);
      expect(userHasEffectivePermission(user, "manage_ledger")).toBe(true);
    }
  });

  test("a department or title containing admin does not grant Accounting access", () => {
    const employee = { roleCode: "OPS_OFF", userDepartment: "Administration", departmentRole: "Admin assistant", role: { name: "Operations Officer", permissions: [] } };
    expect(userHasEffectivePermission(employee, "view_accounting")).toBe(false);
    expect(userHasEffectivePermission(employee, "accounting.timesheets.view")).toBe(false);
  });

  test("isModulePrivilegedUser includes CFO but not regular finance user", () => {
    expect(isModulePrivilegedUser(cfoUser)).toBe(true);
    expect(isModulePrivilegedUser({ roleCode: "ADMIN", role: { name: "Admin" } })).toBe(true);
    expect(isModulePrivilegedUser(regularUser)).toBe(false);
  });

  test("userMatchesAuthorizeRoleList matches roleCode and CFO alias", () => {
    expect(userMatchesAuthorizeRoleList(cfoUser, ["admin", "cfo"])).toBe(true);
    expect(userMatchesAuthorizeRoleList(cfoUser, ["admin", "accountant"])).toBe(false);
    expect(
      userMatchesAuthorizeRoleList(
        { roleCode: "FIN_ASST", role: { name: "Finance Assistant" } },
        ["finance assistant"]
      )
    ).toBe(true);
  });

  test("cfoPassesLegacyAuthorize allows accounting routes but not admin-only", () => {
    expect(cfoPassesLegacyAuthorize(cfoUser, ["admin", "accountant", "finance_manager"])).toBe(
      true
    );
    expect(cfoPassesLegacyAuthorize(cfoUser, ["admin", "accountant"])).toBe(true);
    expect(cfoPassesLegacyAuthorize(cfoUser, ["admin"])).toBe(false);
    expect(
      cfoPassesLegacyAuthorize(cfoUser, [
        "admin",
        "ceo",
        "fund_manager",
        "investments_manager",
        "finance_manager",
      ])
    ).toBe(false);
    expect(
      cfoPassesLegacyAuthorize(cfoUser, ["admin", "hr_manager", "payroll_manager", "finance_manager"])
    ).toBe(true);
  });

  test("cfoPassesLegacyAuthorize allows financial reporting manager routes", () => {
    expect(cfoPassesLegacyAuthorize(cfoUser, ["ADMIN", "MANAGER"])).toBe(true);
    expect(cfoPassesLegacyAuthorize(cfoUser, ["ADMIN", "MANAGER", "USER"])).toBe(true);
  });

  test("mergeCfoModulePermissions adds missing grants without dropping existing", () => {
    const merged = mergeCfoModulePermissions([
      { name: "manage_users", value: true },
      { name: "view_accounting", value: false },
    ]);
    const byName = new Map(merged.map((p) => [p.name, p.value]));
    expect(byName.get("manage_users")).toBe(true);
    expect(byName.get("view_accounting")).toBe(true);
    expect(byName.get("edit_events")).toBe(true);
    expect(merged.length).toBeGreaterThanOrEqual(CFO_MODULE_PERMISSIONS.length);
  });
});
