// @ts-nocheck
import { Request, Response, NextFunction } from "express";
import { prisma } from "../utils/database";
import { DEPARTMENTS, getRoleByCode } from "../config/hardcodedRoles";

const roleDto = (role: any) => {
  const legacy = role.code ? getRoleByCode(role.code) : undefined;
  return {
    id: role.id,
    code: role.code || legacy?.code || String(role.name).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, ""),
    name: role.name,
    level: Number(role.level ?? legacy?.level ?? 1),
    department: role.department || legacy?.department || "General",
    description: role.description || legacy?.description || "",
    userCount: role._count?.users ?? 0,
  };
};

export class HardcodedRoleController {
  /**
   * Get all hardcoded roles
   */
  async getAllRoles(req: Request, res: Response, next: NextFunction) {
    try {
      const rows = await prisma.role.findMany({ include: { _count: { select: { users: true } } }, orderBy: [{ department: "asc" }, { level: "desc" }, { name: "asc" }] });
      const roles = rows.map(roleDto);

      res.status(200).json({
        success: true,
        message: "Hardcoded roles retrieved successfully",
        data: roles,
        count: roles.length
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get roles by department
   */
  async getRolesByDepartment(req: Request, res: Response, next: NextFunction) {
    try {
      const { department } = req.params;

      const rows = await prisma.role.findMany({ where: { department: { equals: department } }, include: { _count: { select: { users: true } } }, orderBy: [{ level: "desc" }, { name: "asc" }] });
      if (!rows.length && !DEPARTMENTS.includes(department as any)) return res.status(404).json({ success: false, message: `Department '${department}' not found.` });
      const roles = rows.map(roleDto);

      res.status(200).json({
        success: true,
        message: `Roles for ${department} department retrieved successfully`,
        data: {
          department: department,
          roles: roles,
          count: roles.length
        }
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get role by code
   */
  async getRoleByCode(req: Request, res: Response, next: NextFunction) {
    try {
      const { code } = req.params;

      const row = await prisma.role.findFirst({ where: { code } , include: { _count: { select: { users: true } } } });
      const role = row ? roleDto(row) : undefined;

      if (!role) {
        res.status(404).json({
          success: false,
          message: `Role with code '${code}' not found`
        });
        return;
      }

      res.status(200).json({
        success: true,
        message: "Role retrieved successfully",
        data: role
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get all departments with their roles
   */
  async getAllDepartmentsWithRoles(req: Request, res: Response, next: NextFunction) {
    try {
      const rows = await prisma.role.findMany({ include: { _count: { select: { users: true } } }, orderBy: [{ department: "asc" }, { level: "desc" }, { name: "asc" }] });
      const grouped = new Map<string, any[]>();
      for (const row of rows) {
        const dto = roleDto(row);
        const key = dto.department || "General";
        grouped.set(key, [...(grouped.get(key) || []), dto]);
      }
      const departmentsWithRoles = [...grouped.entries()].map(([department, roles]) => ({ department, departmentCode: department.toUpperCase().replace(/\\s+/g, "_"), description: `${department} Department`, roles }));

      res.status(200).json({
        success: true,
        message: "All departments with roles retrieved successfully",
        data: departmentsWithRoles,
        count: departmentsWithRoles.length
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get single department with roles
   */
  async getDepartmentWithRoles(req: Request, res: Response, next: NextFunction) {
    try {
      const { department } = req.params;

      const rows = await prisma.role.findMany({ where: { department: { equals: department } }, include: { _count: { select: { users: true } } }, orderBy: [{ level: "desc" }, { name: "asc" }] });
      const departmentWithRoles = rows.length ? { department, departmentCode: department.toUpperCase().replace(/\\s+/g, "_"), description: `${department} Department`, roles: rows.map(roleDto) } : null;

      if (!departmentWithRoles) {
        res.status(404).json({
          success: false,
          message: `Department '${department}' not found. Valid departments: ${DEPARTMENTS.join(', ')}`
        });
        return;
      }

      res.status(200).json({
        success: true,
        message: `Department with roles retrieved successfully`,
        data: departmentWithRoles
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get list of all departments
   */
  async getAllDepartments(req: Request, res: Response, next: NextFunction) {
    try {
      const rows = await prisma.role.findMany({ where: { department: { not: null } }, select: { department: true }, distinct: ["department"], orderBy: { department: "asc" } });
      const values = [...new Set([...DEPARTMENTS, ...rows.map((row: any) => row.department).filter(Boolean)])];
      const departments = values.map(dept => ({ name: dept, code: dept.toUpperCase().replace(/\s+/g, '_'), description: `${dept} Department` }));

      res.status(200).json({
        success: true,
        message: "All departments retrieved successfully",
        data: departments,
        count: departments.length
      });
    } catch (error) {
      next(error);
    }
  }
}






