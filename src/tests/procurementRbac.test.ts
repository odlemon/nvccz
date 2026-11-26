import {
  PROCUREMENT_PERMISSION_KEYS,
  PROCUREMENT_SRD_ROLE_DEFAULTS,
} from "../config/procurementRbacCatalog";
import { ProcurementRbacService } from "../services/ProcurementRbacService";
import { procurementRouteRequirement } from "../middleware/procurementRbac";
import { userHasEffectivePermission } from "../config/cfoModulePermissions";
import fs from "node:fs";
import path from "node:path";

describe("Procurement module RBAC", () => {
  it("keeps every SRD staff role inside the Procurement catalog and excludes Vendor/Supplier", () => {
    const known = new Set(PROCUREMENT_PERMISSION_KEYS);
    expect(PROCUREMENT_SRD_ROLE_DEFAULTS.some((role) => /^(vendor|supplier)$/i.test(role.name))).toBe(false);
    for (const role of PROCUREMENT_SRD_ROLE_DEFAULTS) {
      expect(Object.keys(role.permissions).filter((key) => !known.has(key))).toEqual([]);
      expect(PROCUREMENT_PERMISSION_KEYS.filter((key) => role.permissions[key] === true).length).toBeGreaterThan(0);
    }
  });

  it("fails closed for users without a Procurement assignment", async () => {
    const access = await ProcurementRbacService.effective({ id: "user-1", roleCode: "REQUESTOR", role: { name: "Requestor", permissions: [] } });
    expect(access.source).toBe("no-procurement-role");
    expect(Object.values(access.permissions).every((value) => value === false)).toBe(true);
  });

  it("uses an assigned Procurement policy without changing the platform role", async () => {
    const user = {
      id: "user-2", roleCode: "EMPLOYEE", role: { name: "Employee", permissions: [{ name: "procurement.rfq.manage", value: true }] },
      procurementRoleAssignment: { revision: 3, subject: { id: "proc-role", name: "Requestor", status: "enabled", activeVersion: { version: 2, permissions: { "procurement.requisitions.create": true } } } },
    };
    const access = await ProcurementRbacService.effective(user);
    expect(access.source).toBe("configured");
    expect(access.roleName).toBe("Requestor");
    expect(access.permissions["procurement.requisitions.create"]).toBe(true);
    expect(access.permissions["procurement.rfq.manage"]).toBe(false);
  });

  it("keeps an assigned Procurement policy authoritative over legacy administrator grants", () => {
    const user = {
      roleCode: "PROCUREMENT_ADMIN",
      role: { name: "Procurement Admin", permissions: [{ name: "procurement.dashboard.view", value: true }] },
      procurementRoleAssignment: {
        subject: {
          status: "enabled",
          activeVersion: { permissions: { "procurement.settings.administer": true } },
        },
      },
    };
    expect(userHasEffectivePermission(user, "procurement.dashboard.view")).toBe(false);
    expect(userHasEffectivePermission(user, "procurement.settings.administer")).toBe(true);
    expect(userHasEffectivePermission({
      roleCode: "SYSADMIN",
      role: { name: "Procurement Member" },
      procurementRoleAssignment: { subject: { status: "enabled", activeVersion: { permissions: {} } } },
    }, "procurement.dashboard.view")).toBe(true);
  });

  it("lets only an active Procurement access administrator manage scoped roles", () => {
    const user = { roleCode: "EMPLOYEE", role: { name: "Employee" }, procurementRoleAssignment: { subject: { status: "enabled", activeVersion: { permissions: { "procurement.access.administer": true } } } } };
    expect(ProcurementRbacService.isPolicyAdmin(user)).toBe(true);
    expect(ProcurementRbacService.isPolicyAdmin({ ...user, procurementRoleAssignment: { subject: { status: "disabled", activeVersion: { permissions: { "procurement.access.administer": true } } } } })).toBe(false);
  });

  it("rejects an attempted Vendor/Supplier staff role without touching the database", async () => {
    await expect(ProcurementRbacService.createRole({ name: "Vendor/Supplier" }, { id: "admin" })).rejects.toThrow("external portal role");
  });

  it("requires an explicit mapping for each staff endpoint and preserves only requisition self-service", () => {
    expect(procurementRouteRequirement("GET", "/requisitions/my")).toEqual({ selfService: true });
    expect(procurementRouteRequirement("POST", "/requisitions")).toEqual({ selfService: true });
    expect(procurementRouteRequirement("POST", "/requisitions/context")).toEqual({ selfService: true });
    expect(procurementRouteRequirement("GET", "/ai/usage")).toEqual({ any: ["procurement.audit.view", "procurement.audit.manage"] });
    expect(procurementRouteRequirement("GET", "/requisitions")).toEqual({ any: ["procurement.requisitions.view", "procurement.requisitions.manage"] });
    expect(procurementRouteRequirement("GET", "/unmapped-new-route")).toBeNull();
  });

  it("maps every authenticated Procurement staff route or fails the route-census test", () => {
    const routeFiles = [
      { file: "procurementRoutes.ts", after: "router.use(requireInternalStaffUser());" },
      { file: "procurementRegistersRoutes.ts" },
      { file: "procurementSuite06Routes.ts" },
    ];
    const unmapped: string[] = [];
    for (const item of routeFiles) {
      const file = path.join(__dirname, "..", "routes", item.file);
      let source = fs.readFileSync(file, "utf8");
      if (item.after) source = source.slice(source.indexOf(item.after) + item.after.length);
      const routes = source.matchAll(/router\.(get|post|put|patch|delete)\s*\(\s*["']([^"']+)["']/g);
      for (const [, method, route] of routes) {
        if (procurementRouteRequirement(method, route) === null) unmapped.push(`${item.file} ${method.toUpperCase()} ${route}`);
      }
    }
    expect(unmapped).toEqual([]);
  });
});
