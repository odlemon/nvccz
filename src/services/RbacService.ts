import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { STAFF_RBAC_CATALOG, STAFF_MODULE_ALIASES, moduleAccessKey, rbacKey, type RbacAction } from "../config/rbacCatalog";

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
const isRbacAdmin = (user: any) => {
  const code = String(user?.roleCode || "").trim().toUpperCase();
  const name = String(user?.role?.name || "").trim().toUpperCase().replace(/\s+/g, "_");
  return ["CEO", "ADMIN", "ADMINISTRATOR", "SYSADMIN", "SYSTEM_ADMIN", "SYSTEM_ADMINISTRATOR"].includes(code) || ["CEO", "ADMIN", "ADMINISTRATOR", "SYSADMIN", "SYSTEM_ADMIN", "SYSTEM_ADMINISTRATOR"].includes(name);
};

export class RbacService {
  static isAdministrator(user: any) { return isRbacAdmin(user); }

  static permissionNames(raw: unknown) {
    return new Set(asEntries(raw).filter((entry) => entry.value).map((entry) => entry.name));
  }

  static modulesFor(raw: unknown) {
    const grants = this.permissionNames(raw);
    const modules = new Set<string>(["home"]);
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
    const administrator = isRbacAdmin(user);
    // Administrators retain access to the entire staff suite even when a
    // legacy role record has not yet been populated with every new catalogue
    // grant. This keeps the app switcher and effective-access response in
    // agreement while roles are migrated incrementally.
    const modules = administrator
      ? [...new Set([...STAFF_RBAC_CATALOG.map((resource) => resource.module), "events"])]
      : this.modulesFor(user?.role?.permissions);
    return { permissions: [...permissions], modules, isAdministrator: administrator };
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
    const created = await prisma.role.create({ data: { name, description: String(input?.description || "").trim() || null, permissions: clone ? asEntries(clone.permissions) : [] } });
    await AuditService.log({ userId: actor.id, action: "RBAC_ROLE_CREATED", entityType: "Role", entityId: created.id, newValues: { name: created.name, clonedFrom: clone?.id || null }, eventType: "PERMISSION_CHANGE" });
    return { id: created.id, name: created.name, description: created.description, permissions: [...this.permissionNames(created.permissions)] };
  }

  static async assignRole(userId: string, roleId: string, actor: any) {
    const [user, role] = await Promise.all([prisma.user.findUnique({ where: { id: userId }, include: { role: true } }), prisma.role.findUnique({ where: { id: roleId } })]);
    if (!user || !role) throw new Error(!user ? "User not found." : "Role not found.");
    if (user.id === actor.id && !isRbacAdmin({ ...actor, role, roleCode: role.name })) throw new Error("You cannot remove your own administrative role.");
    await prisma.user.update({ where: { id: userId }, data: { roleId } });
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
