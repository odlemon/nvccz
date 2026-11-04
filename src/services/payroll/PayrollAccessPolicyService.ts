// @ts-nocheck
import { randomUUID } from "crypto"
import { prisma } from "../../utils/database"
import { isExternalPortalUser } from "../../utils/portalAuth"
import { ALL_PAYROLL_PERMISSIONS, PAYROLL_PERMISSIONS as P } from "../../config/payrollPermissions"
import { PayrollAuditService } from "./PayrollAuditService"

const permissionSet = new Set(ALL_PAYROLL_PERMISSIONS)
const relation = { activeVersion: true, draftVersion: true, _count: { select: { assignments: true } } }

function normalizePermissions(raw: any) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Select a Payroll permission policy.")
  for (const [key, value] of Object.entries(raw)) {
    if (!permissionSet.has(key)) throw new Error(`Unknown Payroll permission: ${key}`)
    if (typeof value !== "boolean") throw new Error(`Payroll permission ${key} must be enabled or disabled.`)
  }
  const permissions = Object.fromEntries(ALL_PAYROLL_PERMISSIONS.map((key) => [key, raw[key] === true]))
  if (permissions[P.runsManage] && permissions[P.runsApprove]) {
    throw new Error("A Payroll role cannot both prepare and approve payroll runs. Keep maker and checker permissions separate.")
  }
  return permissions
}

function roleState(role: any) {
  if (role.status === "disabled") return "Disabled"
  if (role.activeVersion && role.draftVersion) return "Changes pending"
  if (role.activeVersion) return "Active"
  return "Draft"
}

export class PayrollAccessPolicyService {
  static async list() {
    const roles = await prisma.payrollAccessRole.findMany({
      include: {
        ...relation,
        assignments: { include: { user: { select: { id: true, firstName: true, lastName: true, email: true, role: { select: { name: true } }, userDepartment: true } } } },
      },
      orderBy: { name: "asc" },
    })
    return roles.map((role) => ({
      ...role,
      stateLabel: roleState(role),
      permissions: role.draftVersion?.permissions || role.activeVersion?.permissions || {},
      members: role.assignments.map(({ user }) => ({
        id: user.id,
        name: `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.email,
        email: user.email,
        baseRoleName: user.role?.name || null,
        department: user.userDepartment || null,
      })),
      memberCount: role.assignments.length,
    }))
  }

  static async assignableUsers(options: { search?: string; page?: number; limit?: number } = {}) {
    const page = Math.max(1, Math.floor(Number(options.page) || 1))
    const limit = Math.min(100, Math.max(1, Math.floor(Number(options.limit) || 20)))
    const search = String(options.search || "").trim()
    const where: any = search ? { OR: [
      { firstName: { contains: search } }, { lastName: { contains: search } },
      { email: { contains: search } }, { userDepartment: { contains: search } },
    ] } : {}
    const [users, total] = await Promise.all([
      prisma.user.findMany({ where, include: { role: { select: { name: true } }, payrollAccessRoleAssignment: { include: { role: { select: { id: true, name: true, status: true } } } } }, orderBy: [{ firstName: "asc" }, { lastName: "asc" }], skip: (page - 1) * limit, take: limit }),
      prisma.user.count({ where }),
    ])
    const staff = users.filter((user) => !isExternalPortalUser(user))
    return {
      items: staff.map((user) => ({ id: user.id, name: `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.email, email: user.email, baseRoleName: user.role?.name || null, department: user.userDepartment || null, payrollRole: user.payrollAccessRoleAssignment?.role || null })),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    }
  }

  static async create(input: any, actor: any, request?: any) {
    const name = String(input?.name || "").trim()
    if (!name || name.length > 100) throw new Error("Role name must contain 1 to 100 characters.")
    const permissions = normalizePermissions(input?.permissions)
    const description = String(input?.description || "").trim().slice(0, 500) || null
    const role = await prisma.$transaction(async (tx) => {
      const id = randomUUID()
      const versionId = randomUUID()
      const created = await tx.payrollAccessRole.create({ data: { id, name, description, status: "draft", revision: 1, createdById: actor.id } })
      const version = await tx.payrollAccessRoleVersion.create({ data: { id: versionId, roleId: created.id, version: 1, permissions, state: "draft", createdById: actor.id } })
      return tx.payrollAccessRole.update({ where: { id: created.id }, data: { draftVersionId: version.id }, include: relation })
    })
    await PayrollAuditService.record({ action: "PAYROLL_ACCESS_ROLE_CREATED", eventClass: "Change", entityType: "payroll_access_role", entityId: role.id, entityLabel: name, detail: "A Payroll-only role draft was created.", actor, request })
    return { ...role, stateLabel: "Draft", permissions: role.draftVersion?.permissions || permissions, memberCount: 0, members: [] }
  }

  static async saveDraft(roleId: string, rawPermissions: any, expectedRevision: number, actor: any, request?: any, rawDescription?: string) {
    const permissions = normalizePermissions(rawPermissions)
    const description = String(rawDescription ?? "").trim().slice(0, 500) || null
    const role = await prisma.$transaction(async (tx) => {
      const current = await tx.payrollAccessRole.findUnique({ where: { id: roleId } })
      if (!current) throw new Error("Payroll role not found.")
      if (current.revision !== expectedRevision) { const e: any = new Error("This role changed in another session. Refresh it before saving."); e.code = "CONFLICT"; throw e }
      const version = await tx.payrollAccessRoleVersion.count({ where: { roleId } }) + 1
      const draft = await tx.payrollAccessRoleVersion.create({ data: { id: randomUUID(), roleId, version, permissions, state: "draft", createdById: actor.id } })
      return tx.payrollAccessRole.update({ where: { id: roleId }, data: { description, draftVersionId: draft.id, revision: { increment: 1 } }, include: relation })
    })
    await PayrollAuditService.record({ action: "PAYROLL_ACCESS_ROLE_DRAFT_SAVED", eventClass: "Change", entityType: "payroll_access_role", entityId: roleId, entityLabel: role.name, detail: `Draft permission version ${role.draftVersion?.version || ""} saved; it is not active until approved and activated.`.trim(), actor, request })
    return { ...role, stateLabel: roleState(role), permissions: role.draftVersion?.permissions || permissions, memberCount: role._count.assignments }
  }

  static async activate(roleId: string, expectedRevision: number, actor: any, request?: any) {
    const role = await prisma.$transaction(async (tx) => {
      const current = await tx.payrollAccessRole.findUnique({ where: { id: roleId }, include: { draftVersion: true } })
      if (!current) throw new Error("Payroll role not found.")
      if (current.revision !== expectedRevision) { const e: any = new Error("This role changed in another session. Refresh it before activating."); e.code = "CONFLICT"; throw e }
      if (!current.draftVersion) throw new Error("Save a permission draft before activating this role.")
      await tx.payrollAccessRoleVersion.update({ where: { id: current.draftVersion.id }, data: { state: "active" } })
      return tx.payrollAccessRole.update({ where: { id: roleId }, data: { activeVersionId: current.draftVersion.id, draftVersionId: null, status: "enabled", revision: { increment: 1 } }, include: relation })
    })
    await PayrollAuditService.record({ action: "PAYROLL_ACCESS_ROLE_ACTIVATED", eventClass: "Approval", entityType: "payroll_access_role", entityId: roleId, entityLabel: role.name, detail: `Payroll role policy version ${role.activeVersion?.version} activated.`, actor, request })
    return { ...role, stateLabel: roleState(role), permissions: role.activeVersion?.permissions || {}, memberCount: role._count.assignments }
  }

  static async setStatus(roleId: string, enabled: boolean, expectedRevision: number, actor: any, request?: any) {
    const role = await prisma.payrollAccessRole.findUnique({ where: { id: roleId }, include: relation })
    if (!role) throw new Error("Payroll role not found.")
    if (role.revision !== expectedRevision) { const e: any = new Error("This role changed in another session. Refresh it before updating status."); e.code = "CONFLICT"; throw e }
    if (enabled && !role.activeVersion) throw new Error("Activate a permission version before enabling this role.")
    const updated = await prisma.payrollAccessRole.update({ where: { id: roleId }, data: { status: enabled ? "enabled" : "disabled", revision: { increment: 1 } }, include: relation })
    await PayrollAuditService.record({ action: enabled ? "PAYROLL_ACCESS_ROLE_ENABLED" : "PAYROLL_ACCESS_ROLE_DISABLED", eventClass: "Change", entityType: "payroll_access_role", entityId: roleId, entityLabel: role.name, detail: enabled ? "Payroll role assignments are active." : "Payroll role assignments are blocked until the role is enabled again.", actor, request })
    return { ...updated, stateLabel: roleState(updated), permissions: updated.draftVersion?.permissions || updated.activeVersion?.permissions || {}, memberCount: updated._count.assignments }
  }

  static async assign(userId: string, roleId: string, actor: any, request?: any) {
    const [user, role] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, include: { role: { select: { name: true } }, payrollAccessRoleAssignment: { include: { role: { select: { id: true, name: true } } } } } }),
      prisma.payrollAccessRole.findUnique({ where: { id: roleId }, include: { activeVersion: true } }),
    ])
    if (!user || isExternalPortalUser(user)) throw new Error("Select an internal staff account.")
    if (!role || role.status !== "enabled" || !role.activeVersion) throw new Error("Select an active Payroll role.")
    if (["admin", "administrator", "system administrator", "sysadmin", "ceo"].includes(String(user.role?.name || "").trim().toLowerCase()) || ["ADMIN", "SUPER_ADMIN", "SYSADMIN", "CEO"].includes(String(user.roleCode || "").trim().toUpperCase())) throw new Error("Platform administrators keep their protected Payroll access and cannot be restricted by a Payroll role.")
    const existing = user.payrollAccessRoleAssignment
    const assignment = await prisma.payrollAccessRoleAssignment.upsert({
      where: { userId },
      create: { id: randomUUID(), userId, roleId, assignedById: actor.id },
      update: { roleId, assignedById: actor.id, revision: { increment: 1 } },
      include: { role: { select: { id: true, name: true, status: true } } },
    })
    await PayrollAuditService.record({ action: "PAYROLL_ACCESS_ROLE_ASSIGNED", eventClass: "Change", entityType: "payroll_access_role_assignment", entityId: assignment.id, entityLabel: role.name, detail: `${user.firstName} ${user.lastName} was assigned a Payroll-only role; their global role is unchanged.`, actor, request })
    return { ...assignment, user: { id: user.id, name: `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.email, email: user.email, baseRoleName: user.role?.name || null }, previousRoleName: existing?.role?.name || null }
  }

  static async unassign(userId: string, actor: any, request?: any) {
    const assignment = await prisma.payrollAccessRoleAssignment.findUnique({ where: { userId }, include: { role: { select: { name: true } }, user: { select: { firstName: true, lastName: true, email: true } } } })
    if (!assignment) throw new Error("Payroll role assignment not found.")
    await prisma.payrollAccessRoleAssignment.delete({ where: { userId } })
    await PayrollAuditService.record({ action: "PAYROLL_ACCESS_ROLE_UNASSIGNED", eventClass: "Change", entityType: "payroll_access_role_assignment", entityId: assignment.id, entityLabel: assignment.role.name, detail: `${assignment.user.firstName} ${assignment.user.lastName} was returned to the Payroll permissions on their global role.`, actor, request })
    return assignment
  }
}
