import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { ACCOUNTING_APPROVER_KEYS, isAccountingApprover } from "../config/cfoModulePermissions";
import { STAFF_RBAC_CATALOG, STAFF_MODULE_ALIASES, moduleAccessKey, rbacKey, type RbacAction } from "../config/rbacCatalog";
import { PORTFOLIO_CATALOGUE_VERSION, PORTFOLIO_PERMISSION_KEYS, portfolioCatalogue } from "../config/portfolioRbacCatalog";

type Entry = { name: string; value: boolean };

const asEntries = (raw: unknown): Entry[] => {
  if (Array.isArray(raw)) return raw.filter((item: any) => item && typeof item.name === "string").map((item: any) => ({ name: item.name, value: item.value === true }));
  if (raw && typeof raw === "object") return Object.entries(raw as Record<string, unknown>).map(([name, value]) => ({ name, value: value === true }));
  return [];
};

const isKnown = (name: string) => name === "rbac.manage" || STAFF_RBAC_CATALOG.some((item) => item.actions.some((action) => rbacKey(item.module, item.resource, action) === name));
const isSupportedLegacyGrant = (name: string) =>
  /^(portfolio|performance|procurement|accounting|payroll|home)\.[a-z0-9_]+\.(view|create|edit|approve|export|manage|delete)$/.test(name) ||
  /^(view|create|edit|delete)_events$/.test(name);
const roleIdentity = (user: any) => ({
  code: String(user?.roleCode || user?.role?.code || "").trim().toUpperCase(),
  name: String(user?.role?.name || "").trim().toUpperCase().replace(/\s+/g, "_"),
});
const isCeo = (user: any) => { const { code, name } = roleIdentity(user); return code === "CEO" || name === "CEO"; };
const isPlatformAdmin = (user: any) => {
  const { code, name } = roleIdentity(user);
  const admins = ["ADMIN", "ADMINISTRATOR", "SYSADMIN", "SYSTEM_ADMIN", "SYSTEM_ADMINISTRATOR", "SUPER_ADMIN", "SUPERADMIN"];
  return admins.includes(code) || admins.includes(name);
};
const isRbacAdmin = (user: any) => {
  return isCeo(user) || isPlatformAdmin(user);
};

export class RbacService {
  static isAdministrator(user: any) { return isPlatformAdmin(user); }
  static isPortfolioPolicyAdmin(user: any) {
    const code = String(user?.roleCode || "").trim().toUpperCase();
    const name = String(user?.role?.name || "").trim().toUpperCase().replace(/\s+/g, "_");
    return isPlatformAdmin(user) || ["ADMIN", "ADMINISTRATOR", "SYSADMIN", "SYSTEM_ADMIN", "SYSTEM_ADMINISTRATOR", "SUPER_ADMIN", "SUPERADMIN"].includes(code) ||
      ["ADMIN", "ADMINISTRATOR", "SYSADMIN", "SYSTEM_ADMIN", "SYSTEM_ADMINISTRATOR", "SUPER_ADMIN", "SUPERADMIN"].includes(name);
  }

  static async effectivePortfolio(user: any) {
    const legacy = this.permissionNames(user?.role?.permissions);
    // Temporary, reversible rollback mode while Portfolio role policy semantics
    // are being confirmed. Routes then continue through their pre-existing
    // legacy role and business-scope guards; no policy or assignment data is
    // modified by this switch.
    if (String(process.env.PORTFOLIO_RBAC_MODE || "").trim().toLowerCase() === "legacy") {
      return { source: "legacy", subjectId: null, policyVersion: null, assignmentRevision: null, permissions: Object.fromEntries(PORTFOLIO_PERMISSION_KEYS.map((key) => [key, legacy.has(key)])), canManagePolicies: false };
    }
    if (this.isPortfolioPolicyAdmin(user)) return { source: "protected-admin", subjectId: null, policyVersion: null, assignmentRevision: null, permissions: Object.fromEntries(PORTFOLIO_PERMISSION_KEYS.map((key) => [key, true])), canManagePolicies: true };
    const assignment = await (prisma as any).portfolioRoleAssignment.findUnique({ where: { userId: user.id }, include: { subject: { include: { activeVersion: true } } } });
    const subject = assignment?.subject || await (prisma as any).portfolioAccessRole.findUnique({ where: { globalRoleId: user.roleId }, include: { activeVersion: true } });
    const version = subject?.status === "enabled" ? subject.activeVersion : null;
    if (!version) return { source: "legacy", subjectId: subject?.id || null, policyVersion: null, assignmentRevision: assignment?.revision || null, permissions: Object.fromEntries(PORTFOLIO_PERMISSION_KEYS.map((key) => [key, legacy.has(key)])), canManagePolicies: false };
    const raw = version.permissions && typeof version.permissions === "object" ? version.permissions as Record<string, unknown> : {};
    const permissions = Object.fromEntries(PORTFOLIO_PERMISSION_KEYS.map((key) => [key, raw[key] === true]));
    return { source: "configured", subjectId: subject.id, policyVersion: version.version, assignmentRevision: assignment?.revision || null, permissions, canManagePolicies: false };
  }

  static async portfolioCatalogue() { return portfolioCatalogue(); }
  static async portfolioRoles() {
    const roles = await (prisma as any).portfolioAccessRole.findMany({
      include: {
        activeVersion: true,
        draftVersion: true,
        globalRole: {
          include: {
            users: {
              select: {
                id: true, firstName: true, lastName: true, email: true,
                departmentRole: true, updatedAt: true,
                portfolioRoleAssignment: { select: { subjectId: true } },
              },
            },
          },
        },
        assignments: {
          include: {
            user: {
              select: {
                id: true, firstName: true, lastName: true, email: true,
                departmentRole: true, updatedAt: true,
              },
            },
          },
        },
        _count: { select: { assignments: true } },
      },
      orderBy: { name: "asc" },
    });

    return roles.map((role: any) => {
      const inheritedMembers = (role.globalRole?.users || []).filter(
        (user: any) => !user.portfolioRoleAssignment || user.portfolioRoleAssignment.subjectId === role.id,
      );
      const membersById = new Map<string, any>();
      for (const user of inheritedMembers) membersById.set(user.id, user);
      for (const assignment of role.assignments || []) membersById.set(assignment.user.id, assignment.user);
      const legacyPermissions = role.globalRole
        ? [...this.permissionNames(role.globalRole.permissions)].filter((key) => PORTFOLIO_PERMISSION_KEYS.includes(key as any))
        : [];

      return {
        ...role,
        globalRole: role.globalRole
          ? { id: role.globalRole.id, name: role.globalRole.name, description: role.globalRole.description }
          : null,
        legacyPermissions,
        members: [...membersById.values()],
        memberCount: membersById.size,
      };
    });
  }

  static async createPortfolioRole(input: any, actor: any) {
    const name = String(input?.name || "").trim();
    if (!name || name.length > 80) throw new Error("Role name must contain 1 to 80 characters.");
    const code = String(input?.code || name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "")).slice(0, 64);
    const permissions = input?.permissions && typeof input.permissions === "object" ? input.permissions : {};
    const role = await prisma.$transaction(async (tx: any) => {
      let globalRole = input?.globalRoleId ? await tx.role.findUnique({ where: { id: String(input.globalRoleId) } }) : await tx.role.findUnique({ where: { name } });
      if (!globalRole) globalRole = await tx.role.create({ data: { name, code, level: 1, department: "Portfolio", description: String(input?.description || "").trim() || null, permissions: [] } });
      const linkedPolicy = await tx.portfolioAccessRole.findUnique({ where: { globalRoleId: globalRole.id } });
      if (linkedPolicy) throw new Error("This global role already has a Portfolio policy.");
      const subject = await tx.portfolioAccessRole.create({ data: { name: globalRole.name, description: String(input?.description || globalRole.description || "").trim() || null, globalRoleId: globalRole.id, createdById: actor.id } });
      return subject;
    });
    if (input?.permissions) await this.savePortfolioDraft(role.id, permissions, 0, actor);
    return (prisma as any).portfolioAccessRole.findUnique({
      where: { id: role.id },
      include: { activeVersion: true, draftVersion: true, _count: { select: { assignments: true } } },
    });
  }

  static validatePortfolioPermissions(raw: any) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Portfolio permissions must be an object.");
    for (const key of Object.keys(raw)) if (!PORTFOLIO_PERMISSION_KEYS.includes(key as any) || typeof raw[key] !== "boolean") throw new Error(`Invalid Portfolio permission: ${key}`);
    for (const key of PORTFOLIO_PERMISSION_KEYS) if (!(key in raw)) throw new Error(`Missing Portfolio permission: ${key}`);
  }

  static async savePortfolioDraft(subjectId: string, permissions: any, expectedRevision: number, actor: any) {
    this.validatePortfolioPermissions(permissions);
    return prisma.$transaction(async (tx: any) => {
      const subject = await tx.portfolioAccessRole.findUnique({ where: { id: subjectId } });
      if (!subject) throw new Error("Portfolio role not found.");
      if (subject.revision !== expectedRevision) { const e: any = new Error("Portfolio role was changed by another user."); e.code = "CONFLICT"; throw e; }
      const next = await tx.portfolioPolicyVersion.count({ where: { subjectId } }) + 1;
      const version = await tx.portfolioPolicyVersion.create({ data: { subjectId, version: next, catalogueVersion: PORTFOLIO_CATALOGUE_VERSION, permissions, state: "draft", createdById: actor.id } });
      await tx.portfolioAccessRole.update({ where: { id: subjectId }, data: { draftVersionId: version.id, revision: { increment: 1 } } });
      await AuditService.log({ userId: actor.id, action: "PORTFOLIO_POLICY_DRAFT_SAVED", entityType: "PortfolioAccessRole", entityId: subjectId, newValues: { version: next }, eventType: "PERMISSION_CHANGE" });
      return version;
    });
  }

  static async activatePortfolioRole(subjectId: string, expectedRevision: number, actor: any) {
    return prisma.$transaction(async (tx: any) => {
      const subject = await tx.portfolioAccessRole.findUnique({ where: { id: subjectId }, include: { draftVersion: true } });
      if (!subject) throw new Error("Portfolio role not found.");
      if (subject.revision !== expectedRevision) { const e: any = new Error("Portfolio role was changed by another user."); e.code = "CONFLICT"; throw e; }
      if (!subject.draftVersion) throw new Error("A draft policy is required before activation.");
      await tx.portfolioAccessRole.update({ where: { id: subjectId }, data: { activeVersionId: subject.draftVersion.id, status: "enabled", revision: { increment: 1 } } });
      return { subjectId, version: subject.draftVersion.version };
    });
  }
  static async setPortfolioRoleStatus(subjectId: string, status: "disabled" | "enabled", expectedRevision: number, actor: any) {
    return prisma.$transaction(async (tx: any) => {
      const subject = await tx.portfolioAccessRole.findUnique({ where: { id: subjectId } });
      if (!subject) throw new Error("Portfolio role not found.");
      if (subject.revision !== expectedRevision) { const e: any = new Error("Portfolio role was changed by another user."); e.code = "CONFLICT"; throw e; }
      const updated = await tx.portfolioAccessRole.update({ where: { id: subjectId }, data: { status, revision: { increment: 1 } } });
      await AuditService.log({ userId: actor.id, action: status === "disabled" ? "PORTFOLIO_POLICY_DISABLED" : "PORTFOLIO_POLICY_RESTORED", entityType: "PortfolioAccessRole", entityId: subjectId, newValues: { status }, eventType: "PERMISSION_CHANGE" });
      return updated;
    });
  }
  static async previewPortfolioRole(subjectId: string) {
    const subject = await (prisma as any).portfolioAccessRole.findUnique({ where: { id: subjectId }, include: { activeVersion: true, draftVersion: true, _count: { select: { assignments: true } } } });
    if (!subject) throw new Error("Portfolio role not found.");
    const active = subject.activeVersion?.permissions || {};
    const draft = subject.draftVersion?.permissions || active;
    const changed = PORTFOLIO_PERMISSION_KEYS.filter((key) => Boolean(active[key]) !== Boolean(draft[key])).map((key) => ({ key, from: active[key] === true, to: draft[key] === true }));
    return { subjectId, role: subject.name, status: subject.status, revision: subject.revision, activeVersion: subject.activeVersion?.version || null, draftVersion: subject.draftVersion?.version || null, affectedAssignments: subject._count.assignments, changed, legacyFallbackOnDisable: subject.status !== "disabled" };
  }
  static async portfolioHistory(subjectId?: string) {
    return prisma.auditLog.findMany({ where: { entityType: { in: ["PortfolioAccessRole", "PortfolioRoleAssignment"] }, ...(subjectId ? { entityId: subjectId } : {}) }, orderBy: { createdAt: "desc" }, take: 100, select: { id: true, action: true, entityType: true, entityId: true, userId: true, oldValues: true, newValues: true, createdAt: true } });
  }

  static async assignPortfolioRole(userId: string, subjectId: string, actor: any) {
    return prisma.$transaction(async (tx: any) => {
      const [user, subject] = await Promise.all([
        tx.user.findUnique({ where: { id: userId }, include: { role: true } }),
        tx.portfolioAccessRole.findUnique({ where: { id: subjectId }, include: { globalRole: true } }),
      ]);
      if (!user || !subject) throw new Error("User or Portfolio role not found.");
      if (!subject.globalRole) throw new Error("This Portfolio role is not linked to a staff role and cannot be assigned.");
      const existing = await tx.portfolioRoleAssignment.findUnique({ where: { userId } });
      const previousRoleId = existing?.previousRoleId || user.roleId;
      const previousRoleCode = existing?.previousRoleCode ?? user.roleCode ?? null;
      await tx.user.update({ where: { id: userId }, data: { roleId: subject.globalRoleId, roleCode: subject.globalRole.code || String(subject.globalRole.name).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "") } });
      const result = await tx.portfolioRoleAssignment.upsert({
        where: { userId },
        create: { userId, subjectId, previousRoleId, previousRoleCode, assignedById: actor.id },
        update: { subjectId, previousRoleId, previousRoleCode, assignedById: actor.id, revision: { increment: 1 } },
      });
      await AuditService.log({ userId: actor.id, action: "PORTFOLIO_ROLE_ASSIGNED", entityType: "PortfolioRoleAssignment", entityId: result.id, oldValues: { roleId: user.roleId, role: user.role?.name }, newValues: { userId, subjectId, roleId: subject.globalRoleId, role: subject.globalRole.name }, eventType: "PERMISSION_CHANGE" });
      return result;
    });
  }

  static async removePortfolioRole(userId: string, actor?: any) {
    return prisma.$transaction(async (tx: any) => {
      const assignment = await tx.portfolioRoleAssignment.findUnique({ where: { userId }, include: { subject: { select: { globalRoleId: true, name: true } } } });
      if (!assignment) throw new Error("Portfolio role assignment not found.");
      const user = await tx.user.findUnique({ where: { id: userId } });
      const currentRoleId = assignment.subject.globalRoleId;
      const shouldRestore = user && currentRoleId && user.roleId === currentRoleId && assignment.previousRoleId;
      if (shouldRestore) await tx.user.update({ where: { id: userId }, data: { roleId: assignment.previousRoleId, roleCode: assignment.previousRoleCode } });
      await tx.portfolioRoleAssignment.delete({ where: { userId } });
      if (actor) await AuditService.log({ userId: actor.id, action: "PORTFOLIO_ROLE_UNASSIGNED", entityType: "PortfolioRoleAssignment", entityId: assignment.id, oldValues: { userId, subjectId: assignment.subjectId, role: assignment.subject.name }, newValues: shouldRestore ? { roleId: assignment.previousRoleId, roleCode: assignment.previousRoleCode } : null, eventType: "PERMISSION_CHANGE" });
      return assignment;
    });
  }
  static async deletePortfolioRole(subjectId: string) {
    const subject = await (prisma as any).portfolioAccessRole.findUnique({ where: { id: subjectId }, include: { _count: { select: { assignments: true } } } });
    if (!subject) throw new Error("Portfolio role not found.");
    if (subject._count.assignments > 0) throw new Error("Remove Portfolio assignments before deleting this role.");
    await (prisma as any).portfolioPolicyVersion.deleteMany({ where: { subjectId } });
    return (prisma as any).portfolioAccessRole.delete({ where: { id: subjectId } });
  }

  static permissionNames(raw: unknown) {
    return new Set(asEntries(raw).filter((entry) => entry.value).map((entry) => entry.name));
  }

  static modulesFor(raw: unknown) {
    const grants = this.permissionNames(raw);
    const modules = new Set<string>(["home"]);
    // Accounting still has stable legacy permission keys. Treat them as the module
    // access contract alongside the newer dotted catalogue grants.
    if (["view_accounting", "manage_accounting", "view_ledger", "manage_ledger", "view_financial_reports", "manage_financial_reports", "bank_reconciliation", "accounting.access.manage", "accounting.timesheets.view", "accounting.timesheets.manage", "accounting.treasury.manage", "accounting.treasury.approve", "accounting.period_lock.view", "accounting.period_lock.manage", "accounting.period_lock.audit_view", "accounting.period_lock.override"].some((key) => grants.has(key))) modules.add("accounting");
    if (["view_events", "create_events", "edit_events", "delete_events"].some((grant) => grants.has(grant))) {
      modules.add("events");
    }
    for (const resource of STAFF_RBAC_CATALOG) {
      const prefix = `${resource.module}.`;
      if (grants.has(moduleAccessKey(resource.module)) || [...grants].some((grant) => grant.startsWith(prefix))) modules.add(resource.module);
    }
    return [...modules];
  }

  static async effective(user: any) {
    const permissions = this.permissionNames(user?.role?.permissions);
    const administrator = isPlatformAdmin(user);
    const ceo = isCeo(user);
    const identity = roleIdentity(user);
    const marketingOfficer = ["MKT_OFF", "MARKETING_OFFICER"].includes(identity.code) || ["MKT_OFF", "MARKETING_OFFICER"].includes(identity.name);
    if (ceo) {
      for (const key of ["view_accounting", "manage_accounting", "view_ledger", "manage_ledger", "view_financial_reports", "manage_financial_reports", "bank_reconciliation", "accounting.period_lock.view", "accounting.period_lock.manage", "accounting.period_lock.override", "accounting.period_lock.audit_view", "accounting.treasury.manage", "accounting.treasury.approve", "accounting.timesheets.view", "accounting.timesheets.manage", "accounting.access.manage"]) permissions.add(key);
    }
    // Administrators retain access to the entire staff suite even when a
    // legacy role record has not yet been populated with every new catalogue
    // grant. This keeps the app switcher and effective-access response in
    // agreement while roles are migrated incrementally.
    const modules = administrator
      ? [...new Set([...STAFF_RBAC_CATALOG.map((resource) => resource.module), "events", "admin-management"])]
      : this.modulesFor([...permissions].map((name) => ({ name, value: true })));
    if (ceo && !administrator) modules.push("accounting", "admin-management");
    if (marketingOfficer) {
      for (const key of [...permissions]) if (key.startsWith("performance.")) permissions.delete(key);
    }
    const visibleModules = marketingOfficer ? modules.filter((module) => !["performance", "performance-management"].includes(module)) : modules;
    // Accounting approver keys are Finance Manager / CFO only (cfoModulePermissions): never report them to anyone else,
    // so no screen offers an approval the server will refuse.
    if (!isAccountingApprover(user)) for (const key of ACCOUNTING_APPROVER_KEYS) permissions.delete(key);
    return { permissions: [...permissions].sort(), modules: [...new Set(visibleModules)], isAdministrator: administrator };
  }

  static async catalogue() { return { modules: STAFF_RBAC_CATALOG, aliases: STAFF_MODULE_ALIASES }; }

  static async matrix() {
    const [roles, counts] = await Promise.all([
      prisma.role.findMany({ orderBy: { name: "asc" } }),
      prisma.user.groupBy({ by: ["roleId"], _count: { _all: true } }),
    ]);
    const count = new Map(counts.map((item) => [item.roleId, item._count._all]));
    return {
      catalogue: STAFF_RBAC_CATALOG,
      roles: roles.map((role) => ({
        id: role.id,
        name: role.name,
        description: role.description,
        users: count.get(role.id) || 0,
        permissions: [...this.permissionNames(role.permissions)],
        modules: this.modulesFor(role.permissions),
        protected: ["admin", "administrator", "system administrator", "ceo"].includes(String(role.name).toLowerCase()),
      })),
    };
  }

  static async replaceGrants(roleId: string, requested: unknown, actor: any) {
    const role = await prisma.role.findUnique({ where: { id: roleId } });
    if (!role) throw new Error("Role not found.");
    if (!Array.isArray(requested) || requested.some((permission) => typeof permission !== "string" || (!isKnown(permission) && !isSupportedLegacyGrant(permission)))) throw new Error("The role grants are invalid.");
    const before = asEntries(role.permissions);
    const knownBefore = before.filter((entry) => isKnown(entry.name) || STAFF_RBAC_CATALOG.some((resource) => entry.name.startsWith(`${resource.module}.`)));
    const preserved = before.filter((entry) => !knownBefore.includes(entry));
    const grants = [...new Set(requested)].map((name) => ({ name, value: true }));
    // Role edits do not change the role identity. A CEO/System Administrator
    // may refine its grants, but another role cannot edit itself into an
    // administrator or remove its own administrative identity.
    if (actor?.roleId === roleId && !isRbacAdmin(actor)) throw new Error("You cannot change your own role grants.");
    const updated = await prisma.role.update({ where: { id: roleId }, data: { permissions: [...preserved, ...grants] } });
    await AuditService.log({ userId: actor.id, action: "RBAC_GRANTS_REPLACED", entityType: "Role", entityId: roleId, oldValues: { grants: knownBefore }, newValues: { grants, role: role.name }, eventType: "PERMISSION_CHANGE" });
    return { id: updated.id, permissions: [...this.permissionNames(updated.permissions)] };
  }

  static async createRole(input: any, actor: any) {
    const name = String(input?.name || "").trim();
    if (!name || name.length > 80) throw new Error("Role name must contain 1 to 80 characters.");
    if (await prisma.role.findUnique({ where: { name } })) throw new Error("A role with this name already exists.");
    const clone = input?.cloneFromId ? await prisma.role.findUnique({ where: { id: String(input.cloneFromId) } }) : null;
    if (input?.cloneFromId && !clone) throw new Error("The role to clone was not found.");
    const code = String(input?.code || name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "")).slice(0, 64);
    const created = await prisma.role.create({ data: { name, code, level: Number(input?.level) || 1, department: String(input?.department || "General").trim(), description: String(input?.description || "").trim() || null, permissions: clone ? asEntries(clone.permissions) : [] } });
    await AuditService.log({ userId: actor.id, action: "RBAC_ROLE_CREATED", entityType: "Role", entityId: created.id, newValues: { name: created.name, clonedFrom: clone?.id || null }, eventType: "PERMISSION_CHANGE" });
    return { id: created.id, name: created.name, description: created.description, permissions: [...this.permissionNames(created.permissions)] };
  }

  static async assignRole(userId: string, roleId: string, actor: any) {
    const [user, role] = await Promise.all([prisma.user.findUnique({ where: { id: userId }, include: { role: true } }), prisma.role.findUnique({ where: { id: roleId } })]);
    if (!user || !role) throw new Error(!user ? "User not found." : "Role not found.");
    if (user.id === actor.id && !isRbacAdmin({ ...actor, role, roleCode: role.name })) throw new Error("You cannot remove your own administrative role.");
    await prisma.$transaction(async (tx: any) => {
      await tx.user.update({ where: { id: userId }, data: { roleId, roleCode: role.code || String(role.name).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "") } });
      await tx.portfolioRoleAssignment.deleteMany({ where: { userId } });
    });
    await AuditService.log({ userId: actor.id, action: "RBAC_ROLE_ASSIGNED", entityType: "User", entityId: userId, oldValues: { role: user.role?.name }, newValues: { role: role.name }, eventType: "PERMISSION_CHANGE" });
    return { userId, roleId, role: role.name };
  }

  static async deleteRole(roleId: string, actor: any) {
    const role = await prisma.role.findUnique({
      where: { id: roleId },
      include: { _count: { select: { users: true } } },
    });
    if (!role) throw new Error("Role not found.");
    if (["admin", "administrator", "system administrator", "ceo"].includes(String(role.name).toLowerCase())) throw new Error("Built-in administrative roles cannot be deleted.");
    if (role.id === actor?.roleId) throw new Error("You cannot delete your own role.");
    if (role._count.users > 0) throw new Error("Assign the role's users before deleting it.");
    await prisma.role.delete({ where: { id: roleId } });
    await AuditService.log({ userId: actor.id, action: "RBAC_ROLE_DELETED", entityType: "Role", entityId: roleId, oldValues: { name: role.name, permissions: [...this.permissionNames(role.permissions)] }, eventType: "PERMISSION_CHANGE" });
    return { id: roleId, name: role.name };
  }
}
