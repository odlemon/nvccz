import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../utils/database";

function parseObject(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function taskMembers(task: { team: unknown }): string[] {
  let members = task.team;
  if (typeof members === "string") {
    try { members = JSON.parse(members); } catch { return []; }
  }
  if (!Array.isArray(members)) return [];
  return members.map((member: unknown) => { const record = parseObject(member); return String(typeof member === "string" ? member : record.id ?? record.userId ?? ""); }).filter(Boolean);
}

export class TaskLifecycleService {
  static async assertCanAccess(taskId: string, actorId: string) { await this.task(taskId, actorId); }
  private static async task(taskId: string, actorId: string) {
    const task = await prisma.task.findUnique({ where: { id: taskId } });
    if (!task) throw Object.assign(new Error("Task not found"), { statusCode: 404 });
    const actor = await prisma.user.findUnique({
      where: { id: actorId }, include: { role: true, department: { select: { name: true } } },
    });
    if (!actor) throw Object.assign(new Error("User not found"), { statusCode: 404 });
    const role = String(actor.role?.name || actor.roleCode || "").toLowerCase();
    const meta = parseObject(task.taskMetadata);
    const department = actor.userDepartment || actor.department?.name;
    const canAccess = ["admin", "ceo", "super admin", "superadmin"].includes(role)
      || task.createdBy === actorId || taskMembers(task).includes(actorId)
      || (task.department && department && task.department === department)
      || (Array.isArray(meta.sharedWith) && meta.sharedWith.includes(actorId));
    if (!canAccess) throw Object.assign(new Error("You do not have access to this task"), { statusCode: 403 });
    return { task, meta, actor };
  }

  private static async save(taskId: string, meta: Record<string, unknown>) {
    return prisma.task.update({ where: { id: taskId }, data: { taskMetadata: meta as Prisma.InputJsonObject, updatedAt: new Date() } });
  }

  static async listSubtasks(taskId: string, actorId: string) {
    const { meta } = await this.task(taskId, actorId);
    return Array.isArray(meta.subtasks) ? meta.subtasks : [];
  }

  static async addSubtask(taskId: string, actorId: string, title: string) {
    const text = String(title || "").trim();
    if (!text) throw Object.assign(new Error("Subtask title is required"), { statusCode: 400 });
    const { meta } = await this.task(taskId, actorId);
    const row = { id: randomUUID(), title: text, completed: false, createdBy: actorId, createdAt: new Date().toISOString() };
    meta.subtasks = [...(Array.isArray(meta.subtasks) ? meta.subtasks : []), row];
    await this.save(taskId, meta);
    return row;
  }

  static async updateSubtask(taskId: string, subtaskId: string, actorId: string, completed: boolean) {
    const { meta } = await this.task(taskId, actorId);
    const rows = Array.isArray(meta.subtasks) ? meta.subtasks : [];
    const index = rows.findIndex((row: unknown) => parseObject(row).id === subtaskId);
    if (index < 0) throw Object.assign(new Error("Subtask not found"), { statusCode: 404 });
    rows[index] = { ...parseObject(rows[index]), completed: Boolean(completed), updatedAt: new Date().toISOString() };
    meta.subtasks = rows;
    await this.save(taskId, meta);
    return rows[index];
  }

  static async deleteSubtask(taskId: string, subtaskId: string, actorId: string) {
    const { meta } = await this.task(taskId, actorId);
    const rows = Array.isArray(meta.subtasks) ? meta.subtasks : [];
    if (!rows.some((row: unknown) => parseObject(row).id === subtaskId)) throw Object.assign(new Error("Subtask not found"), { statusCode: 404 });
    meta.subtasks = rows.filter((row: unknown) => parseObject(row).id !== subtaskId);
    await this.save(taskId, meta);
    return { id: subtaskId };
  }

  static async listDependencies(taskId: string, actorId: string) {
    const { meta } = await this.task(taskId, actorId);
    const ids: string[] = Array.isArray(meta.dependencies) ? meta.dependencies.map(String) : [];
    if (!ids.length) return [];
    return prisma.task.findMany({ where: { id: { in: ids }, isTrashed: false }, select: { id: true, title: true, stage: true, date: true, priority: true } });
  }

  static async addDependency(taskId: string, dependencyId: string, actorId: string) {
    if (!dependencyId || dependencyId === taskId) throw Object.assign(new Error("Choose a different task as the dependency"), { statusCode: 400 });
    const { meta } = await this.task(taskId, actorId);
    const dependency = await prisma.task.findUnique({ where: { id: dependencyId }, select: { id: true, taskMetadata: true, isTrashed: true } });
    if (!dependency || dependency.isTrashed) throw Object.assign(new Error("Dependency task not found"), { statusCode: 404 });
    const seen = new Set<string>();
    const reachesSource = async (id: string): Promise<boolean> => {
      if (id === taskId) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      const row = await prisma.task.findUnique({ where: { id }, select: { taskMetadata: true } });
      const deps = parseObject(row?.taskMetadata).dependencies;
      for (const next of Array.isArray(deps) ? deps : []) if (await reachesSource(String(next))) return true;
      return false;
    };
    if (await reachesSource(dependencyId)) throw Object.assign(new Error("This dependency would create a cycle"), { statusCode: 409 });
    const ids = Array.isArray(meta.dependencies) ? meta.dependencies.map(String) : [];
    meta.dependencies = [...new Set([...ids, dependencyId])];
    await this.save(taskId, meta);
    return (await this.listDependencies(taskId, actorId));
  }

  static async removeDependency(taskId: string, dependencyId: string, actorId: string) {
    const { meta } = await this.task(taskId, actorId);
    meta.dependencies = (Array.isArray(meta.dependencies) ? meta.dependencies : []).filter((id: string) => String(id) !== dependencyId);
    await this.save(taskId, meta);
    return this.listDependencies(taskId, actorId);
  }

  static async share(taskId: string, actorId: string, userIds: unknown) {
    if (!Array.isArray(userIds)) throw Object.assign(new Error("Choose one or more users to share this task with"), { statusCode: 400 });
    const { meta } = await this.task(taskId, actorId);
    const ids = [...new Set(userIds.map((id) => String(id || "").trim()).filter(Boolean))];
    if (ids.length) {
      const users = await prisma.user.findMany({ where: { id: { in: ids }, status: "ACTIVE" }, select: { id: true } });
      if (users.length !== ids.length) throw Object.assign(new Error("One or more selected users are unavailable"), { statusCode: 400 });
    }
    meta.sharedWith = ids;
    await this.save(taskId, meta);
    return { sharedWith: ids };
  }

  static async duplicate(taskId: string, actorId: string) {
    const { task } = await this.task(taskId, actorId);
    const meta = parseObject(task.taskMetadata);
    if (Array.isArray(meta.subtasks)) meta.subtasks = meta.subtasks.map((row: unknown) => ({ ...parseObject(row), id: randomUUID(), completed: false }));
    meta.dependencies = [];
    const copy = await prisma.task.create({ data: {
      title: `${task.title} (Copy)`, description: task.description, team: task.team as Prisma.InputJsonValue,
      stage: "todo", status: "todo", date: task.date, priority: task.priority, assets: task.assets,
      branch: task.branch, department: task.department, ruleset: task.ruleset, goalId: task.goalId,
      performanceCategory: task.performanceCategory, isPerformanceTask: task.isPerformanceTask,
      monetaryValue: task.monetaryValue, percentValue: task.percentValue, kpi: task.kpi as Prisma.InputJsonValue,
      projectId: task.projectId, category: task.category, taskMetadata: meta as Prisma.InputJsonObject, createdBy: actorId,
    } });
    return copy;
  }

  static async archive(taskId: string, actorId: string) {
    await this.task(taskId, actorId);
    return prisma.task.update({ where: { id: taskId }, data: { stage: "archived", status: "archived", isOverdue: false, updatedAt: new Date() } });
  }

  static async priorities() {
    const values = await prisma.task.findMany({ where: { isTrashed: false }, distinct: ["priority"], select: { priority: true }, orderBy: { priority: "asc" } });
    const supported = ["low", "medium", "high", "critical"];
    return [...new Set([...supported, ...values.map((x) => String(x.priority || "").toLowerCase()).filter(Boolean)])].sort();
  }
}
