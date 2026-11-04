import { accountingKeysFor } from "../middleware/accountingAccessGuard";
import { ACC } from "../config/accountingAccess";
import { getAccountingSelfPermissionKeys } from "../routes/accountingMeRoutes";

describe("Accounting RBAC route policy", () => {
  test("period audit API requires period audit or access permission", () => {
    expect(accountingKeysFor("GET", "/api/accounting/audit")).toEqual([ACC.PERIOD_AUDIT, ACC.ACCESS]);
  });

  test("period close task writes require period management", () => {
    expect(accountingKeysFor("GET", "/api/accounting/close-tasks")).toEqual([ACC.PERIOD_VIEW, ACC.PERIOD_MANAGE, ACC.PERIOD_AUDIT]);
    expect(accountingKeysFor("POST", "/api/accounting/close-tasks")).toEqual([ACC.PERIOD_MANAGE]);
  });

  test("PE accounting feed is guarded by report access, not the legacy role allowlist", () => {
    expect(accountingKeysFor("GET", "/api/accounting/v1/pe/portfolio-irr")).toEqual([ACC.REPORTS]);
  });

  test("the compatibility journal endpoint requires posting permission", () => {
    expect(accountingKeysFor("POST", "/accounting/api/post_journal_entry")).toEqual([ACC.LEDGER_POST]);
  });

  test("self-service identity keys remain available without broad Accounting access", () => {
    expect(accountingKeysFor("GET", "/api/accounting/me")).toBeNull();
    expect(accountingKeysFor("GET", "/api/accounting/me/counts")).toBeNull();
  });

  test("the self-permissions endpoint refuses roles with no Accounting grants but preserves timesheets-only access", () => {
    const marketing = { roleCode: "MKT_OFF", role: { name: "Marketing Officer", permissions: [] } };
    const staff = { roleCode: "STAFF", role: { name: "Staff", permissions: [{ name: "accounting.timesheets.view", value: true }] } };
    expect(getAccountingSelfPermissionKeys(marketing)).toEqual([]);
    expect(getAccountingSelfPermissionKeys(staff)).toEqual(["accounting.timesheets.view"]);
  });
});
