// @ts-nocheck
import { prisma } from "../utils/database";
import bcrypt from "bcrypt";
import { randomInt } from "crypto";
import { emailTransport, getFromAddress } from "../config/email.config";
import AuditService from "./AuditService";
import {
  ACCESS_PROFILES,
  PROCUREMENT_FUNCTIONS,
  SOD_RESTRICTIONS,
  SOD_RESTRICTION_LABELS,
  USER_STATUSES,
  fullNameOf,
  normalizeAccessProfile,
  normalizeProcurementFunction,
  parseSodRestrictions,
} from "../config/userMasterAccess";
import {
  deleteUserRecord,
  formatReassignedRecordsMessage,
  getUserDeleteBlockers,
  reassignUserReferences,
  resolveAdminReassignTarget,
  scanUserReferences
} from "./userDeleteHelpers";

const BOARD_VOTING_ROLE_CODES = ["BOARD_CHAIR", "BOARD_MEMBER", "INV_COMM_MEM", "CIO"];
const ALLOWED_USER_STATUSES = [...USER_STATUSES] as string[];

/** Master-data columns exposed on the admin list/detail (User Master). */
const USER_MASTER_SELECT = {
  employeeCode: true,
  mobileNumber: true,
  location: true,
  jobTitle: true,
  branch: true,
  businessUnit: true,
  costCentre: true,
  reportingManagerId: true,
  procurementFunction: true,
  accessProfile: true,
  approvalLevel: true,
  approvalLimitAmount: true,
  delegatedApproverId: true,
  sodRestrictions: true,
  ssoUsername: true,
  uatRole: true,
  effectiveDate: true,
  endDate: true,
  lastLoginAt: true,
  createdById: true,
  updatedById: true,
  deactivatedAt: true,
} as const;

/** Tables that record that a person merely used the system, not that they transacted. They never block removal. */
const NON_TRANSACTIONAL_TABLES = new Set([
  "audit_logs",
  "user_activity",
  "notifications",
  "password_reset_tokens",
  "user_mfa_totp",
  "saved_filter_favorites",
]);

export type UserMasterInput = {
  employeeCode?: string | null;
  fullName?: string | null;
  mobileNumber?: string | null;
  location?: string | null;
  jobTitle?: string | null;
  branch?: string | null;
  businessUnit?: string | null;
  costCentre?: string | null;
  reportingManagerId?: string | null;
  procurementFunction?: string | null;
  accessProfile?: string | null;
  approvalLevel?: number | string | null;
  approvalLimitAmount?: number | string | null;
  delegatedApproverId?: string | null;
  sodRestrictions?: string[] | null;
  ssoUsername?: string | null;
  uatRole?: string | null;
  effectiveDate?: string | Date | null;
  endDate?: string | Date | null;
};

export class UserService {

  // ---------------------------------------------------------------- User Master ----

  /** Option lists for the admin form, so the UI never hard-codes them. */
  static masterOptions() {
    return {
      statuses: [...USER_STATUSES],
      procurementFunctions: [...PROCUREMENT_FUNCTIONS],
      accessProfiles: [...ACCESS_PROFILES],
      sodRestrictions: SOD_RESTRICTIONS.map((code) => ({ code, label: SOD_RESTRICTION_LABELS[code] })),
    };
  }

  private static cleanText(v: any, label: string, max: number): string | null {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    if (!s) return null;
    if (s.length > max) throw new Error(`${label} must be at most ${max} characters`);
    return s;
  }

  private static cleanDate(v: any, label: string): Date | null {
    if (v === null || v === undefined || v === "") return null;
    const d = v instanceof Date ? v : new Date(v);
    if (Number.isNaN(d.getTime())) throw new Error(`${label} is not a valid date`);
    return d;
  }

  /**
   * Validate the User Master input. Only keys present in `input` are returned, so a partial update leaves the rest
   * alone; an explicit null / empty string clears a field.
   */
  private static async normalizeMasterInput(
    input: UserMasterInput,
    ctx: { userId?: string; firstName?: string; lastName?: string; existing?: any }
  ): Promise<Record<string, any>> {
    const out: Record<string, any> = {};
    const has = (k: keyof UserMasterInput) => input[k] !== undefined;

    if (has("employeeCode")) {
      const code = this.cleanText(input.employeeCode, "Employee/User ID", 64);
      if (code) {
        const clash = await prisma.user.findFirst({
          where: { employeeCode: code, ...(ctx.userId ? { id: { not: ctx.userId } } : {}) },
          select: { id: true },
        });
        if (clash) throw new Error(`Employee/User ID ${code} is already assigned to another user`);
      }
      out.employeeCode = code;
    }
    if (has("mobileNumber")) {
      const m = this.cleanText(input.mobileNumber, "Mobile number", 32);
      if (m && !/^\+?[0-9][0-9 ()-]{5,30}$/.test(m)) throw new Error("Mobile number is not a valid phone number");
      out.mobileNumber = m;
    }
    for (const [key, label] of [
      ["location", "Location"],
      ["jobTitle", "Job title"],
      ["branch", "Branch"],
      ["businessUnit", "Business unit"],
      ["costCentre", "Cost centre"],
    ] as const) {
      if (has(key)) out[key] = this.cleanText(input[key], label, 128);
    }
    if (has("uatRole")) out.uatRole = this.cleanText(input.uatRole, "UAT role", 64);

    if (has("ssoUsername")) {
      const sso = this.cleanText(input.ssoUsername, "Network/SSO username", 128);
      if (sso) {
        if (!/^[A-Za-z0-9._\\-]{2,128}$/.test(sso)) {
          throw new Error("Network/SSO username may contain letters, numbers, dot, dash, underscore and backslash only");
        }
        const clash = await prisma.user.findFirst({
          where: { ssoUsername: sso, ...(ctx.userId ? { id: { not: ctx.userId } } : {}) },
          select: { id: true },
        });
        if (clash) throw new Error(`Network/SSO username ${sso} is already assigned to another user`);
      }
      out.ssoUsername = sso;
    }

    if (has("procurementFunction")) {
      const raw = this.cleanText(input.procurementFunction, "Procurement function", 48);
      const fn = raw ? normalizeProcurementFunction(raw) : null;
      if (raw && !fn) throw new Error(`Invalid procurement function. Valid: ${PROCUREMENT_FUNCTIONS.join(", ")}`);
      out.procurementFunction = fn;
    }
    if (has("accessProfile")) {
      const raw = this.cleanText(input.accessProfile, "Access profile", 48);
      const ap = raw ? normalizeAccessProfile(raw) : null;
      if (raw && !ap) throw new Error(`Invalid access profile. Valid: ${ACCESS_PROFILES.join(", ")}`);
      out.accessProfile = ap;
    }

    if (has("approvalLevel")) {
      const v = input.approvalLevel;
      if (v === null || v === "") out.approvalLevel = null;
      else {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 99) throw new Error("Approval level must be a whole number from 0 to 99");
        out.approvalLevel = n;
      }
    }
    if (has("approvalLimitAmount")) {
      const v = input.approvalLimitAmount;
      if (v === null || v === "") out.approvalLimitAmount = null;
      else {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) throw new Error("Approval limit must be zero or more");
        if (n > 9999999999999) throw new Error("Approval limit is too large");
        out.approvalLimitAmount = n;
      }
    }

    if (has("sodRestrictions")) {
      const list = input.sodRestrictions;
      if (list === null) out.sodRestrictions = [];
      else {
        if (!Array.isArray(list)) throw new Error("Segregation-of-duties restrictions must be a list");
        const known = new Set<string>(SOD_RESTRICTIONS);
        const bad = list.filter((c) => !known.has(String(c).trim().toUpperCase()));
        if (bad.length) throw new Error(`Unknown segregation-of-duties restriction: ${bad.join(", ")}`);
        out.sodRestrictions = parseSodRestrictions(list);
      }
    }

    if (has("effectiveDate")) out.effectiveDate = this.cleanDate(input.effectiveDate, "Effective date");
    if (has("endDate")) out.endDate = this.cleanDate(input.endDate, "End date");
    const eff = "effectiveDate" in out ? out.effectiveDate : ctx.existing?.effectiveDate;
    const end = "endDate" in out ? out.endDate : ctx.existing?.endDate;
    if (eff && end && new Date(end).getTime() < new Date(eff).getTime()) {
      throw new Error("End date cannot be before the effective date");
    }

    if (has("reportingManagerId")) {
      const id = this.cleanText(input.reportingManagerId, "Reporting manager", 191);
      if (id) {
        if (ctx.userId && id === ctx.userId) throw new Error("A user cannot report to themselves");
        const mgr = await prisma.user.findUnique({ where: { id }, select: { id: true } });
        if (!mgr) throw new Error("Reporting manager not found");
        // Walk up the reporting line: assigning must not create a loop.
        if (ctx.userId) {
          let cursor: string | null = id;
          for (let hop = 0; cursor && hop < 25; hop++) {
            const up = await prisma.user.findUnique({ where: { id: cursor }, select: { reportingManagerId: true } });
            cursor = up?.reportingManagerId ?? null;
            if (cursor === ctx.userId) throw new Error("That reporting manager already reports (directly or indirectly) to this user");
          }
        }
      }
      out.reportingManagerId = id;
    }
    if (has("delegatedApproverId")) {
      const id = this.cleanText(input.delegatedApproverId, "Delegated approver", 191);
      if (id) {
        if (ctx.userId && id === ctx.userId) throw new Error("A user cannot delegate approvals to themselves");
        const d = await prisma.user.findUnique({ where: { id }, select: { id: true, status: true } });
        if (!d) throw new Error("Delegated approver not found");
        if (String(d.status || "ACTIVE").toUpperCase() !== "ACTIVE") {
          throw new Error("The delegated approver must be an active user");
        }
      }
      out.delegatedApproverId = id;
    }

    // Full name is derived from first name + surname. A supplied value that contradicts them is refused.
    if (input.fullName != null && String(input.fullName).trim() !== "") {
      const first = ctx.firstName ?? ctx.existing?.firstName;
      const last = ctx.lastName ?? ctx.existing?.lastName;
      const derived = fullNameOf({ firstName: first, lastName: last });
      if (derived && String(input.fullName).trim().replace(/\s+/g, " ").toLowerCase() !== derived.toLowerCase()) {
        throw new Error(`Full name "${String(input.fullName).trim()}" does not match first name and surname ("${derived}")`);
      }
    }
    return out;
  }

  private static async nextEmployeeCode(): Promise<string> {
    const rows = await prisma.$queryRawUnsafe(
      "SELECT MAX(CAST(SUBSTRING(`employee_code`, 5) AS UNSIGNED)) AS n FROM `users` WHERE `employee_code` REGEXP '^EMP-[0-9]+$'"
    );
    const next = Number(rows?.[0]?.n ?? 0) + 1;
    return `EMP-${String(next).padStart(5, "0")}`;
  }

  /** Adds derived fields (fullName, approvalLimit as a number) and resolves people ids to names. */
  private static async shapeUser(u: any, opts: { resolveNames?: boolean } = {}) {
    if (!u) return u;
    const shaped: any = {
      ...u,
      fullName: fullNameOf(u),
      approvalLimitAmount: u.approvalLimitAmount != null ? Number(u.approvalLimitAmount) : null,
      approvalLimit: u.approvalLimit != null ? Number(u.approvalLimit) : null,
      sodRestrictions: parseSodRestrictions(u.sodRestrictions),
    };
    if (opts.resolveNames) {
      const ids = [u.reportingManagerId, u.delegatedApproverId, u.createdById, u.updatedById].filter(Boolean);
      const people = ids.length
        ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true, email: true } })
        : [];
      const name = (id?: string | null) => {
        const p = people.find((x) => x.id === id);
        return p ? fullNameOf(p) || p.email : null;
      };
      shaped.reportingManagerName = name(u.reportingManagerId);
      shaped.delegatedApproverName = name(u.delegatedApproverId);
      shaped.createdByName = name(u.createdById);
      shaped.updatedByName = name(u.updatedById);
    }
    return shaped;
  }

  /**
   * True when the person appears on any business record. Two sources: every database foreign key that points at them
   * (minus pure "used the system" tables), and the procurement/approval tables checked by name because their user
   * columns are not all declared as foreign keys.
   */
  private static async hasTransactionalHistory(id: string): Promise<boolean> {
    const refs = await scanUserReferences(id);
    if (refs.database.some((r: any) => !NON_TRANSACTIONAL_TABLES.has(String(r.table)) && Number(r.count) > 0)) return true;
    const counts = await Promise.all([
      prisma.approval.count({ where: { OR: [{ approverId: id }, { delegatedToId: id }] } }),
      prisma.approvalRequest.count({ where: { requestedById: id } }),
      prisma.purchaseRequisition.count({ where: { OR: [{ requestedById: id }, { approvedById: id }] } }),
      prisma.purchaseOrder.count({ where: { OR: [{ createdById: id }, { approvedById: id }, { sentById: id }] } }),
      prisma.goodsReceivedNote.count({ where: { OR: [{ receivedById: id }, { approvedById: id }] } }),
      prisma.procurementInvoice.count({ where: { OR: [{ createdById: id }, { approvedById: id }] } }),
    ]);
    return counts.some((c) => c > 0);
  }

  private static isBoardVotingRole(roleCode?: string | null): boolean {
    return !!roleCode && BOARD_VOTING_ROLE_CODES.includes(roleCode);
  }

  /**
   * System role "CEO" (hardcoded role code / DB role name) — at most one user may hold it.
   */
  private static async assertAtMostOneCeoInSystem(params: { excludeUserId?: string; assigningCeo: boolean }) {
    if (!params.assigningCeo) return;
    const existing = await prisma.user.findFirst({
      where: {
        ...(params.excludeUserId ? { id: { not: params.excludeUserId } } : {}),
        OR: [{ roleCode: "CEO" }, { roleCode: "ceo" }, { role: { name: "CEO" } }]
      },
      select: { id: true, email: true, firstName: true, lastName: true }
    });
    if (existing) {
      throw new Error(
        `Only one CEO is allowed in the system. Current CEO: ${existing.firstName} ${existing.lastName} (${existing.email}). Reassign that user before assigning another CEO.`
      );
    }
  }

  private static validateVotingPowerValue(value: number) {
    if (Number.isNaN(value)) {
      throw new Error("Voting power must be a valid number");
    }
    if (value <= 0 || value > 100) {
      throw new Error("Voting power must be greater than 0 and less than or equal to 100");
    }
  }

  private static async fetchBoardVotingMembers(params?: { includeDisabled?: boolean }) {
    const strict = process.env.NVCCZ_STRICT_BOARD_VOTE === "true";
    const includeDisabled = Boolean(params?.includeDisabled);
    return prisma.user.findMany({
      where: {
        ...(includeDisabled ? {} : { boardVotingDisabled: false }),
        ...(strict ? { userDepartment: "Investments" } : {}),
        roleCode: {
          in: BOARD_VOTING_ROLE_CODES
        }
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        roleCode: true,
        departmentRole: true,
        votingPower: true,
        boardVotingDisabled: true
      }
    });
  }

  static async getBoardVotingMembers() {
    // Returns all board voting-role users, including those removed from voting.
    const members = await this.fetchBoardVotingMembers({ includeDisabled: true });
    return members.map(member => ({
      ...member,
      votingPower: member.votingPower !== null && member.votingPower !== undefined
        ? Number(member.votingPower)
        : null
    }));
  }

  /** Only members currently allowed to vote (and receive vote-invite emails). */
  static async getActiveBoardVotingMembers() {
    const members = await this.fetchBoardVotingMembers({ includeDisabled: false });
    return members.map(member => ({
      ...member,
      votingPower: member.votingPower !== null && member.votingPower !== undefined
        ? Number(member.votingPower)
        : null
    }));
  }

  private static async getTotalBoardVotingPower(): Promise<number> {
    const voters = await this.fetchBoardVotingMembers({ includeDisabled: false });

    return voters.reduce((sum, voter) => {
      const value = voter.votingPower ? Number(voter.votingPower) : 0;
      return sum + value;
    }, 0);
  }

  private static ensureVotingPowerTotalWithinBounds(total: number) {
    if (total > 100.0001) {
      throw new Error(`Total board voting power cannot exceed 100%. Current total: ${total.toFixed(2)}%`);
    }
  }

  /**
   * Get users filtered by department and/or role
   * Used for approval configuration
   */
  static async getUsersByDepartmentAndRole(
    department?: string,
    departmentRole?: string
  ) {
    try {
      const where: any = {};

      if (department) {
        where.userDepartment = department;
      }

      if (departmentRole) {
        where.departmentRole = departmentRole;
      }

      const users = await prisma.user.findMany({
        where,
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          userDepartment: true,
          departmentRole: true,
          role: {
            select: {
              id: true,
              name: true
            }
          }
        },
        orderBy: [
          { userDepartment: 'asc' },
          { departmentRole: 'asc' },
          { firstName: 'asc' }
        ]
      });

      return users;
    } catch (error) {
      console.error("Error getting users by department and role:", error);
      throw error;
    }
  }

  /**
   * Generate a secure password
   */
  static generatePassword(): string {
    // No '&' or '<': the password is interpolated into the credentials email HTML unescaped.
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%*';
    let password = '';
    for (let i = 0; i < 12; i++) {
      password += chars.charAt(randomInt(chars.length));
    }
    return password;
  }

  /**
   * Issue a fresh temporary password to an existing staff user and email it with the login link.
   * The user must choose their own password at next sign-in, and any open sessions are ended.
   */
  static async resendCredentials(
    userId: string,
    auditContext?: { actorUserId?: string | null; ipAddress?: string | null; userAgent?: string | null }
  ) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { role: { select: { name: true } } },
    });
    if (!user) throw new Error("User not found");

    const roleCode = String(user.roleCode || "").toUpperCase();
    if (roleCode === "APPLICANT" || roleCode === "LIMITED_PARTNER") {
      throw new Error("Investee and LP accounts sign in through their own portals; use the portal invite instead");
    }
    if (String(user.status || "").toUpperCase() === "DEACTIVATED") {
      throw new Error("User is deactivated; reactivate the account before resending credentials");
    }

    const password = this.generatePassword();
    await prisma.user.update({
      where: { id: user.id },
      data: {
        password: await bcrypt.hash(password, 10),
        mustChangePassword: true,
        tokenVersion: { increment: 1 },
        updatedById: auditContext?.actorUserId ?? null,
      },
    });

    await AuditService.log({
      userId: auditContext?.actorUserId ?? null,
      action: "USER_CREDENTIALS_RESENT",
      entityType: "User",
      entityId: user.id,
      newValues: { email: user.email },
      ipAddress: auditContext?.ipAddress ?? null,
      userAgent: auditContext?.userAgent ?? null,
    }).catch(() => undefined);

    try {
      await this.sendCredentialsEmail(
        user.email,
        String(user.firstName || "").trim(),
        String(user.lastName || "").trim(),
        password,
        user.userDepartment || "General",
        user.role?.name || user.roleCode || "Staff"
      );
    } catch (error: any) {
      throw new Error(`Password was reset but the email to ${user.email} failed: ${error?.message || error}`);
    }

    return { email: user.email, message: `Credentials sent to ${user.email}` };
  }

  /**
   * Get email template for user credentials
   */
  static getCredentialsEmailHTML(firstName: string, lastName: string, email: string, password: string, department: string, roleName: string): string {
    return `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Your ${process.env.COMPANY_NAME_SHORT || 'NVCCZ'} Account Credentials</title>
        <style>
          body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
          .container { max-width: 600px; margin: 0 auto; padding: 20px; }
          .header { background: #007bff; color: white; padding: 20px; text-align: center; }
          .content { padding: 20px; background: #f9f9f9; }
          .credentials { background: #e9ecef; padding: 15px; border-radius: 5px; margin: 20px 0; }
          .button { display: inline-block; padding: 12px 24px; background: #007bff; color: white; text-decoration: none; border-radius: 5px; }
          .footer { text-align: center; padding: 20px; color: #666; font-size: 14px; }
          .warning { background: #fff3cd; border: 1px solid #ffeaa7; padding: 10px; border-radius: 5px; margin: 15px 0; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h1>Welcome to ${process.env.COMPANY_NAME_SHORT || 'NVCCZ'}!</h1>
            <p>Your account has been created successfully</p>
          </div>
          <div class="content">
            <p>Hi ${firstName} ${lastName},</p>
            <p>Welcome to the ${process.env.COMPANY_NAME_SHORT || 'NVCCZ'} system! Your account has been created and you've been assigned to the <strong>${department} Department</strong> as a <strong>${roleName}</strong>.</p>
            
            <div class="credentials">
              <h3>🔐 Your Login Credentials</h3>
              <p><strong>Email:</strong> ${email}</p>
              <p><strong>Password:</strong> <code style="background: #f8f9fa; padding: 2px 6px; border-radius: 3px;">${password}</code></p>
            </div>

            <div class="warning">
              <strong>⚠️ Important Security Notice:</strong>
              <ul>
                <li>Please change your password immediately after first login</li>
                <li>Keep your credentials secure and do not share them</li>
                <li>This is a temporary password for initial access</li>
              </ul>
            </div>

            <p>You can now access the system using these credentials. If you have any questions or need assistance, please contact the IT department.</p>
            
            <p style="text-align: center;">
              <a href="${process.env.FRONTEND_URL || 'http://localhost:3001'}/login" class="button">Login to ${process.env.COMPANY_NAME_SHORT || 'NVCCZ'}</a>
            </p>
          </div>
          <div class="footer">
            <p>© 2026 ${process.env.COMPANY_NAME_SHORT || 'NVCCZ'}. All rights reserved.</p>
            <p>This is an automated message. Please do not reply to this email.</p>
          </div>
        </div>
      </body>
      </html>
    `;
  }

  /**
   * Get text version of credentials email
   */
  static getCredentialsEmailText(firstName: string, lastName: string, email: string, password: string, department: string, roleName: string): string {
    return `
Welcome to ${process.env.COMPANY_NAME_SHORT || 'NVCCZ'}!

Hi ${firstName} ${lastName},

Welcome to the ${process.env.COMPANY_NAME_SHORT || 'NVCCZ'} system! Your account has been created and you've been assigned to the ${department} Department as a ${roleName}.

Your Login Credentials:
Email: ${email}
Password: ${password}

IMPORTANT SECURITY NOTICE:
- Please change your password immediately after first login
- Keep your credentials secure and do not share them
- This is a temporary password for initial access

You can now access the system using these credentials. If you have any questions or need assistance, please contact the IT department.

Login URL: ${process.env.FRONTEND_URL || 'http://localhost:3001'}/login

© 2026 ${process.env.COMPANY_NAME_SHORT || 'NVCCZ'}. All rights reserved.
This is an automated message. Please do not reply to this email.
    `;
  }

  /**
   * Send credentials email
   */
  static async sendCredentialsEmail(email: string, firstName: string, lastName: string, password: string, department: string, roleName: string): Promise<boolean> {
    try {
      const subject = `Your ${process.env.COMPANY_NAME_SHORT || 'NVCCZ'} Account Credentials - Welcome!`;
      const htmlContent = this.getCredentialsEmailHTML(firstName, lastName, email, password, department, roleName);
      const textContent = this.getCredentialsEmailText(firstName, lastName, email, password, department, roleName);
      
      const from = getFromAddress('it');
      await emailTransport.sendMail({
        from: `"${from.name}" <${from.address}>`,
        to: `"${firstName} ${lastName}" <${email}>`,
        subject: subject,
        html: htmlContent,
        text: textContent
      });

      console.log(`✅ Credentials email sent to ${email}`);
      return true;
    } catch (error) {
      console.error("❌ Error sending credentials email:", error);
      throw error;
    }
  }

  /**
   * Resolve a roleCode (e.g. "IT_SUPPORT") to the Role record that actually grants
   * permissions, via hardcodedRoles.ts's roleCode -> role name mapping.
   *
   * Extracted out of createUser so updateUser can share it. Before this, updateUser
   * only ever wrote userData.roleId onto the row, and only when the caller passed one
   * explicitly -- which the admin UI's Edit User form never does; it only sends
   * roleCode. So changing a user's role through Edit User changed the roleCode label
   * everywhere it's displayed, updated the audit log with the new code, and returned
   * 200 "User updated successfully" -- while the user's roleId, and therefore every
   * permission check in the system (all of which read role.permissions via the roleId
   * relation, not the roleCode string), silently kept pointing at their OLD role. An
   * admin "promoting" someone via Edit User believed it took effect; it hadn't.
   */
  static async resolveRoleIdFromRoleCode(roleCode: string): Promise<{ id: string; name: string; code: string }> {
    const { getRoleByCode } = await import('../config/hardcodedRoles');
    const hardcodedRole = getRoleByCode(roleCode);
    let role = await prisma.role.findFirst({ where: { code: roleCode } });
    if (!role) {
      const dynamicRoles = await prisma.role.findMany({ where: { code: null } });
      role = dynamicRoles.find((candidate) => String(candidate.name).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "") === String(roleCode).toUpperCase()) || null;
    }

    // Legacy roles are upgraded gradually; keep resolving their old code/name
    // mapping until the metadata backfill has populated Role.code.
    if (!role && hardcodedRole) role = await prisma.role.findFirst({ where: { name: hardcodedRole.name } });

    // If exact match fails, try case-insensitive (for MySQL compatibility)
    if (!role && hardcodedRole) {
      const allRoles = await prisma.role.findMany({
        where: {
          name: {
            notIn: ["admin", "applicant"]
          }
        }
      });
      role = allRoles.find(r => r.name.toLowerCase() === hardcodedRole.name.toLowerCase()) || null;
    }

    if (!role) throw new Error(`Invalid role code: ${roleCode}. Select a role that exists in Admin Management.`);
    return { id: role.id, name: role.name, code: role.code || hardcodedRole?.code || roleCode };
  }

  /**
   * Create a new user with auto-generated password and email credentials
   */
  static async createUser(
    userData: {
      firstName: string;
      lastName: string;
      email: string;
      department: string;
      roleCode: string;
      departmentRole: string;
      status?: string;
    } & UserMasterInput,
    auditContext?: { actorUserId?: string | null; ipAddress?: string | null; userAgent?: string | null }
  ) {
    try {
      const normalizedEmail = userData.email.trim().toLowerCase();

      // Check if user already exists
      const existingUser = await prisma.user.findFirst({
        where: {
          email: {
            equals: normalizedEmail
          }
        }
      });

      if (existingUser) {
        throw new Error("User already exists with this email address");
      }

      // Prevent creating users for emails that already have an application
      const existingApplication = await prisma.application.findFirst({
        where: {
          applicantEmail: {
            equals: normalizedEmail
          }
        }
      });

      if (existingApplication) {
        throw new Error("An application already exists with this email address");
      }

      // Find the role by mapping roleCode to role name using hardcoded roles
      const role = await this.resolveRoleIdFromRoleCode(userData.roleCode);

      const assigningCeo = role.code === "CEO" || String(role.name || "").trim().toUpperCase() === "CEO";
      await this.assertAtMostOneCeoInSystem({ assigningCeo });

      const isBoardRole = this.isBoardVotingRole(userData.roleCode);

      if (isBoardRole) {
        if (userData.department !== "Investments") {
          throw new Error("Board roles must be assigned to the Investments department");
        }

        if (userData.roleCode === "BOARD_CHAIR") {
          const existingChair = await prisma.user.findFirst({
            where: {
              roleCode: "BOARD_CHAIR"
            }
          });

          if (existingChair) {
            throw new Error("Only one Board Chairman is allowed in the system");
          }
        }
      }

      const master = await this.normalizeMasterInput(userData, {
        firstName: userData.firstName,
        lastName: userData.lastName,
      });
      if (!master.employeeCode) master.employeeCode = await this.nextEmployeeCode();
      let initialStatus = "ACTIVE";
      if (userData.status) {
        initialStatus = String(userData.status).trim().toUpperCase();
        if (!ALLOWED_USER_STATUSES.includes(initialStatus)) {
          throw new Error(`Invalid status. Valid statuses: ${ALLOWED_USER_STATUSES.join(", ")}`);
        }
      }

      // Generate password
      const password = this.generatePassword();
      const hashedPassword = await bcrypt.hash(password, 10);

      // Create user
      const user = await prisma.user.create({
        data: {
          firstName: userData.firstName,
          lastName: userData.lastName,
          email: normalizedEmail,
          password: hashedPassword,
          mustChangePassword: true,
          userDepartment: userData.department,
          departmentRole: userData.departmentRole,
          roleCode: userData.roleCode,
          roleId: role.id,
          votingPower: null,
          ...master,
          status: initialStatus,
          ...(initialStatus === "DEACTIVATED" ? { deactivatedAt: new Date() } : {}),
          createdById: auditContext?.actorUserId ?? null,
          updatedById: auditContext?.actorUserId ?? null
        }
      });

      await AuditService.log({
        userId: auditContext?.actorUserId ?? null,
        action: "USER_CREATE",
        entityType: "User",
        entityId: user.id,
        newValues: { email: user.email, employeeCode: user.employeeCode, status: user.status, roleCode: user.roleCode },
        ipAddress: auditContext?.ipAddress ?? null,
        userAgent: auditContext?.userAgent ?? null
      }).catch(() => undefined);

      // Send credentials email
      await this.sendCredentialsEmail(
        normalizedEmail,
        userData.firstName,
        userData.lastName,
        password,
        userData.department,
        role.name
      );

      return {
        user: {
          ...user,
          votingPower: user.votingPower ? Number(user.votingPower) : null
        },
        password, // Return plain password for immediate use if needed
        message: "User created successfully and credentials sent via email"
      };
    } catch (error) {
      console.error("Error creating user:", error);
      throw error;
    }
  }

  /**
   * Get all users
   * Excludes applicants (users with role name "applicant")
   */
  static async getAllUsers() {
    try {
      const users = await prisma.user.findMany({
        where: {
          role: {
            name: {
              not: "applicant" // Exclude applicants
            }
          }
        },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          userDepartment: true,
          departmentRole: true,
          roleCode: true,
          status: true,
          votingPower: true,
          ...USER_MASTER_SELECT,
          approvalLimit: true,
          role: {
            select: {
              id: true,
              name: true,
              description: true
            }
          },
          createdAt: true,
          updatedAt: true
        },
        orderBy: [
          { firstName: 'asc' },
          { lastName: 'asc' }
        ]
      });

      return Promise.all(users.map((u) => this.shapeUser(u)));
    } catch (error) {
      console.error("Error getting all users:", error);
      throw error;
    }
  }

  /**
   * Get user by ID
   */
  static async getUserById(id: string) {
    try {
      const user = await prisma.user.findUnique({
        where: { id },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          userDepartment: true,
          departmentRole: true,
          roleCode: true,
          status: true,
          votingPower: true,
          ...USER_MASTER_SELECT,
          approvalLimit: true,
          role: {
            select: {
              id: true,
              name: true,
              description: true,
              permissions: true
            }
          },
          createdAt: true,
          updatedAt: true
        }
      });

      if (!user) {
        throw new Error("User not found");
      }

      return this.shapeUser(user, { resolveNames: true });
    } catch (error) {
      console.error("Error getting user by ID:", error);
      throw error;
    }
  }

  /**
   * Update user
   */
  static async updateUser(
    id: string,
    userData: {
      firstName?: string;
      lastName?: string;
      email?: string;
      department?: string;
      roleCode?: string;
      departmentRole?: string;
      roleId?: string;
      status?: string;
    } & UserMasterInput & { approvalLimit?: number | string | null },
    auditContext?: {
      actorUserId: string;
      ipAddress?: string | null;
      userAgent?: string | null;
    }
  ) {
    try {
      // Check if user exists
      const existingUser = await prisma.user.findUnique({
        where: { id },
        include: { role: true }
      });

      if (!existingUser) {
        throw new Error("User not found");
      }

      // If email is being updated, check if it's already taken
      if (userData.email && userData.email !== existingUser.email) {
        const emailTaken = await prisma.user.findUnique({
          where: { email: userData.email }
        });

        if (emailTaken) {
          throw new Error("Email already taken by another user");
        }
      }

      // Validate department if provided
      if (userData.department) {
        const validDepartments = ["Finance", "Sales", "Operations", "Procurement", "Human Resources", "Marketing", "Legal", "IT", "Investments"];
        if (!validDepartments.includes(userData.department)) {
          throw new Error(`Invalid department. Valid departments: ${validDepartments.join(", ")}`);
        }
      }

      // Validate email format if provided
      if (userData.email) {
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(userData.email)) {
          throw new Error("Invalid email format");
        }
      }

      // Validate status if provided (SRD User Master states)
      if (userData.status !== undefined && userData.status !== null) {
        const normalizedStatus = String(userData.status).trim().toUpperCase();
        if (!ALLOWED_USER_STATUSES.includes(normalizedStatus)) {
          throw new Error(
            `Invalid status. Valid statuses: ${ALLOWED_USER_STATUSES.join(", ")}`
          );
        }
        userData.status = normalizedStatus;
      }

      // Validate approvalLimit if provided (SRD User Master "Approval Limit"). `undefined` means the caller
      // didn't send the field -- left untouched. An explicit `null` clears a previously-set personal ceiling,
      // reverting the user to "no override, defer to workflow routing" -- so it must not be rejected here.
      let normalizedApprovalLimit: number | null | undefined = undefined;
      if (userData.approvalLimit !== undefined) {
        if (userData.approvalLimit === null || userData.approvalLimit === "") {
          normalizedApprovalLimit = null;
        } else {
          const n = Number(userData.approvalLimit);
          if (!Number.isFinite(n) || n < 0) {
            throw new Error("Invalid approvalLimit. Must be a non-negative number, or null to clear it.");
          }
          normalizedApprovalLimit = n;
        }
      }

      // Validate roleId if provided
      if (userData.roleId) {
        const role = await prisma.role.findUnique({
          where: { id: userData.roleId }
        });

        if (!role) {
          throw new Error("Role not found");
        }
      }

      const targetRoleCode = userData.roleCode ?? existingUser.roleCode;
      const isBoardRole = this.isBoardVotingRole(targetRoleCode);

      let assigningCeo = false;
      if (userData.roleCode !== undefined && userData.roleCode !== null) {
        assigningCeo = String(userData.roleCode).trim().toUpperCase() === "CEO";
      } else if (userData.roleId !== undefined && userData.roleId !== null) {
        const r = await prisma.role.findUnique({ where: { id: userData.roleId } });
        assigningCeo = String(r?.name || "").trim().toUpperCase() === "CEO";
      }
      await this.assertAtMostOneCeoInSystem({ excludeUserId: id, assigningCeo });

      if (isBoardRole) {
        const departmentToSet = userData.department ?? existingUser.userDepartment;
        if (departmentToSet !== "Investments") {
          throw new Error("Board roles must be assigned to the Investments department");
        }

        if (targetRoleCode === "BOARD_CHAIR") {
          const existingChair = await prisma.user.findFirst({
            where: {
              roleCode: "BOARD_CHAIR",
              id: {
                not: id
              }
            }
          });

          if (existingChair) {
            throw new Error("Only one Board Chairman is allowed in the system");
          }
        }
      }

      const master = await this.normalizeMasterInput(userData, {
        userId: id,
        firstName: userData.firstName || undefined,
        lastName: userData.lastName || undefined,
        existing: existingUser,
      });

      // Update user - explicitly exclude password (password should only be changed via change-password endpoint)
      const updateData: any = { ...master };
      if (auditContext?.actorUserId) updateData.updatedById = auditContext.actorUserId;
      if (userData.firstName) updateData.firstName = userData.firstName;
      if (userData.lastName) updateData.lastName = userData.lastName;
      if (userData.email) updateData.email = userData.email.toLowerCase().trim();
      if (userData.department) updateData.userDepartment = userData.department;
      if (userData.roleCode) updateData.roleCode = userData.roleCode;
      if (userData.departmentRole) updateData.departmentRole = userData.departmentRole;
      if (userData.status) updateData.status = userData.status;
      if (normalizedApprovalLimit !== undefined) updateData.approvalLimit = normalizedApprovalLimit;
      if (userData.roleId) {
        // Caller passed roleId explicitly -- honour it as-is, same as before.
        updateData.roleId = userData.roleId;
      } else if (userData.roleCode) {
        // The admin UI's Edit User form sends roleCode, never roleId. Resolve it the
        // same way createUser does, so roleId (the relation every permission check in
        // the system actually reads) moves together with the roleCode label instead of
        // being left pointed at the user's previous role.
        const resolved = await this.resolveRoleIdFromRoleCode(userData.roleCode);
        updateData.roleId = resolved.id;
      }
      if (!isBoardRole && this.isBoardVotingRole(existingUser.roleCode)) {
        updateData.votingPower = null;
      }
      // Password is explicitly excluded - must use change-password endpoint

      const previousStatus = String(existingUser.status ?? "ACTIVE").toUpperCase();
      const nextStatus = userData.status
        ? String(userData.status).toUpperCase()
        : previousStatus;
      const statusChanged = userData.status != null && nextStatus !== previousStatus;
      // Invalidate outstanding JWTs when leaving ACTIVE (same pattern as LP revocation).
      if (statusChanged && nextStatus !== "ACTIVE") {
        updateData.tokenVersion = (existingUser.tokenVersion ?? 0) + 1;
      }
      if (statusChanged) updateData.deactivatedAt = nextStatus === "DEACTIVATED" ? new Date() : null;
      // Someone who is the last active administrator cannot be taken out of service.
      if (statusChanged && nextStatus !== "ACTIVE" && existingUser.role?.name === "admin") {
        const otherActiveAdmins = await prisma.user.count({
          where: { id: { not: id }, status: "ACTIVE", role: { name: "admin" } }
        });
        if (otherActiveAdmins === 0) throw new Error("Cannot take the last active admin user out of service");
      }
      if (statusChanged && nextStatus !== "ACTIVE" && auditContext?.actorUserId === id) {
        throw new Error("You cannot suspend, lock or deactivate your own account");
      }

      const user = await prisma.user.update({
        where: { id },
        data: updateData,
        include: {
          role: {
            select: {
              id: true,
              name: true,
              description: true
            }
          }
        }
      });

      const roleIdChanged =
        userData.roleId != null && String(userData.roleId) !== String(existingUser.roleId);
      const roleCodeChanged =
        userData.roleCode != null && String(userData.roleCode) !== String(existingUser.roleCode ?? "");
      if (roleIdChanged || roleCodeChanged) {
        // Admin Management is the canonical staff-role assignment surface. Remove
        // any Portfolio mirror assignment so access follows the newly selected Role.
        await (prisma as any).portfolioRoleAssignment.deleteMany({ where: { userId: id } });
      }
      if (auditContext?.actorUserId && (roleIdChanged || roleCodeChanged)) {
        await AuditService.log({
          userId: auditContext.actorUserId,
          action: "USER_ROLE_UPDATE",
          entityType: "User",
          entityId: id,
          oldValues: {
            targetUserId: id,
            oldRoleId: existingUser.roleId,
            oldRoleName: existingUser.role?.name ?? null,
            oldRoleCode: existingUser.roleCode ?? null
          },
          newValues: {
            targetUserId: id,
            newRoleId: user.roleId,
            newRoleName: user.role?.name ?? null,
            newRoleCode: user.roleCode ?? null
          },
          ipAddress: auditContext.ipAddress ?? null,
          userAgent: auditContext.userAgent ?? null
        });
      }

      const masterKeys = Object.keys(master);
      if (auditContext?.actorUserId && masterKeys.length) {
        const norm = (v: any) => (v instanceof Date ? v.toISOString() : v != null && typeof v === "object" ? JSON.stringify(v) : v ?? null);
        const oldValues: Record<string, any> = {};
        const newValues: Record<string, any> = {};
        for (const k of masterKeys) {
          if (norm(existingUser[k]) !== norm(user[k]) && !(k === "approvalLimitAmount" && Number(existingUser[k]) === Number(user[k]))) {
            oldValues[k] = norm(existingUser[k]);
            newValues[k] = norm(user[k]);
          }
        }
        if (Object.keys(newValues).length) {
          await AuditService.log({
            userId: auditContext.actorUserId,
            action: "USER_MASTER_UPDATE",
            entityType: "User",
            entityId: id,
            oldValues,
            newValues,
            ipAddress: auditContext.ipAddress ?? null,
            userAgent: auditContext.userAgent ?? null
          });
        }
      }

      if (auditContext?.actorUserId && statusChanged) {
        await AuditService.log({
          userId: auditContext.actorUserId,
          action: "USER_STATUS_UPDATE",
          entityType: "User",
          entityId: id,
          oldValues: { targetUserId: id, oldStatus: previousStatus },
          newValues: { targetUserId: id, newStatus: user.status },
          ipAddress: auditContext.ipAddress ?? null,
          userAgent: auditContext.userAgent ?? null
        });
      }

      const oldApprovalLimit = existingUser.approvalLimit != null ? Number(existingUser.approvalLimit) : null;
      const newApprovalLimit = user.approvalLimit != null ? Number(user.approvalLimit) : null;
      const approvalLimitChanged = normalizedApprovalLimit !== undefined && oldApprovalLimit !== newApprovalLimit;
      if (auditContext?.actorUserId && approvalLimitChanged) {
        await AuditService.log({
          userId: auditContext.actorUserId,
          action: "USER_APPROVAL_LIMIT_UPDATE",
          entityType: "User",
          entityId: id,
          oldValues: { targetUserId: id, oldApprovalLimit },
          newValues: { targetUserId: id, newApprovalLimit },
          ipAddress: auditContext.ipAddress ?? null,
          userAgent: auditContext.userAgent ?? null
        });
      }

      // Return only the fields we want, with role as optional
      return {
        id: user.id,
        firstName: user.firstName,
        lastName: user.lastName,
        email: user.email,
        userDepartment: user.userDepartment,
        departmentRole: user.departmentRole,
        roleCode: user.roleCode,
        status: user.status,
        approvalLimit: newApprovalLimit,
        votingPower: user.votingPower ? Number(user.votingPower) : null,
        ...(await this.shapeUser(
          Object.fromEntries(Object.keys(USER_MASTER_SELECT).map((k) => [k, user[k]])),
          { resolveNames: true }
        )),
        fullName: fullNameOf(user),
        role: user.role ? {
          id: user.role.id,
          name: user.role.name,
          description: user.role.description
        } : null,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt
      };
    } catch (error) {
      console.error("Error updating user:", error);
      throw error;
    }
  }

  /**
   * Delete user. Related records (journal entries, etc.) are reassigned to an admin user automatically.
   */
  static async deleteUser(
    id: string,
    auditContext?: { actorUserId?: string | null; ipAddress?: string | null; userAgent?: string | null }
  ) {
    try {
      // Check if user exists
      const user = await prisma.user.findUnique({
        where: { id },
        include: {
          role: true
        }
      });

      if (!user) {
        throw new Error("User not found");
      }

      // Check if this is the last admin user
      if (user.role?.name === "admin") {
        const adminCount = await prisma.user.count({
          where: {
            role: {
              name: "admin"
            }
          }
        });

        if (adminCount <= 1) {
          throw new Error("Cannot delete the last admin user");
        }
      }

      if (auditContext?.actorUserId && auditContext.actorUserId === id) {
        throw new Error("You cannot delete your own account");
      }

      // Records with historical transactions are never permanently deleted: the person is deactivated and the
      // record, with everything that points at it, is kept exactly as it was.
      if (await this.hasTransactionalHistory(id)) {
        if (user.role?.name === "admin") {
          const otherActiveAdmins = await prisma.user.count({
            where: { id: { not: id }, status: "ACTIVE", role: { name: "admin" } }
          });
          if (otherActiveAdmins === 0) throw new Error("Cannot deactivate the last active admin user");
        }
        const previousStatus = String(user.status ?? "ACTIVE").toUpperCase();
        await prisma.user.update({
          where: { id },
          data: {
            status: "DEACTIVATED",
            deactivatedAt: user.deactivatedAt ?? new Date(),
            tokenVersion: (user.tokenVersion ?? 0) + 1,
            updatedById: auditContext?.actorUserId ?? null
          }
        });
        await AuditService.log({
          userId: auditContext?.actorUserId ?? null,
          action: "USER_SOFT_DELETE",
          entityType: "User",
          entityId: id,
          oldValues: { targetUserId: id, oldStatus: previousStatus },
          newValues: { targetUserId: id, newStatus: "DEACTIVATED", reason: "Has transaction history; record preserved" },
          ipAddress: auditContext?.ipAddress ?? null,
          userAgent: auditContext?.userAgent ?? null
        }).catch(() => undefined);
        return {
          deactivated: true,
          message: `${fullNameOf(user) || user.email} has transaction history, so the record was kept and the user was deactivated instead of deleted.`
        };
      }

      // No history: safe to remove. Clear other users' pointers at this person first.
      await prisma.user.updateMany({ where: { reportingManagerId: id }, data: { reportingManagerId: null } });
      await prisma.user.updateMany({ where: { delegatedApproverId: id }, data: { delegatedApproverId: null } });

      const blockers = await getUserDeleteBlockers(id);
      const admin = await resolveAdminReassignTarget(id);
      await reassignUserReferences(id, admin.id);
      await deleteUserRecord(id);

      await AuditService.log({
        userId: auditContext?.actorUserId ?? null,
        action: "USER_DELETE",
        entityType: "User",
        entityId: id,
        oldValues: { email: user.email, employeeCode: user.employeeCode ?? null },
        ipAddress: auditContext?.ipAddress ?? null,
        userAgent: auditContext?.userAgent ?? null
      }).catch(() => undefined);

      return { deactivated: false, message: formatReassignedRecordsMessage(blockers, admin) };
    } catch (error: any) {
      console.error("Error deleting user:", error);
      const message = error?.message ?? "";
      if (
        message.includes("required relation") ||
        message.includes("Foreign key constraint") ||
        message.includes("P2003")
      ) {
        throw new Error(
          "Cannot delete user: still referenced by records that could not be reassigned. Contact support."
        );
      }
      throw error;
    }
  }

  /**
   * Configure voting power for board members
   */
  static async setVotingPower(userId: string, votingPower: number | null) {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId }
      });

      if (!user) {
        throw new Error("User not found");
      }

      if (user.boardVotingDisabled) {
        throw new Error("This user has been removed from board voting and cannot be assigned voting power.");
      }

      if (!this.isBoardVotingRole(user.roleCode)) {
        throw new Error("Voting power can only be configured for board roles");
      }

      if (user.userDepartment !== "Investments") {
        throw new Error("Board voting roles must belong to the Investments department");
      }

      let valueToSet: number | null = null;
      if (votingPower !== null && votingPower !== undefined) {
        const numericValue = Number(votingPower);
        this.validateVotingPowerValue(numericValue);
        valueToSet = numericValue;
      }

      const currentValue = user.votingPower ? Number(user.votingPower) : 0;
      const totalVotingPower = await this.getTotalBoardVotingPower();
      const newTotal = totalVotingPower - currentValue + (valueToSet ?? 0);
      this.ensureVotingPowerTotalWithinBounds(newTotal);

      const updatedUser = await prisma.user.update({
        where: { id: userId },
        data: {
          votingPower: valueToSet
        },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          userDepartment: true,
          departmentRole: true,
          roleCode: true,
          votingPower: true
        }
      });

      return {
        ...updatedUser,
        votingPower: updatedUser.votingPower !== null && updatedUser.votingPower !== undefined
          ? Number(updatedUser.votingPower)
          : null
      };
    } catch (error) {
      console.error("Error setting voting power:", error);
      throw error;
    }
  }

  /**
   * Remove or restore a user from board voting member lists and vote-invite emails.
   * When disabled, they are excluded from board voting members and cannot be assigned voting power.
   */
  static async setBoardVotingDisabled(userId: string, disabled: boolean) {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new Error("User not found");
    }
    if (!this.isBoardVotingRole(user.roleCode)) {
      throw new Error("Only board voting roles can be removed from voting.");
    }
    const updated = await prisma.user.update({
      where: { id: userId },
      data: {
        boardVotingDisabled: Boolean(disabled),
        ...(disabled ? { votingPower: null } : {})
      },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        userDepartment: true,
        departmentRole: true,
        roleCode: true,
        votingPower: true,
        boardVotingDisabled: true
      }
    });
    return {
      ...updated,
      votingPower:
        updated.votingPower !== null && updated.votingPower !== undefined ? Number(updated.votingPower) : null
    };
  }
}


