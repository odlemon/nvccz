// @ts-nocheck
/**
 * Hardcoded Roles Repository
 * 
 * This file contains all hardcoded roles grouped by department.
 * These roles are used for user assignment and system organization.
 * Approval permissions are configured separately in procurement configurations.
 */

export interface HardcodedRole {
  code: string;
  name: string;
  level: number; // 5 = Manager, 4 = Officer, 3 = Specialist, 2 = Assistant, 1 = Member
  department: string;
  description: string;
}

export interface DepartmentWithRoles {
  department: string;
  departmentCode: string;
  description: string;
  roles: HardcodedRole[];
}

// Hardcoded Departments
export const DEPARTMENTS = [
  "Finance",
  "Sales",
  "Operations",
  "Procurement",
  "Human Resources",
  "Marketing",
  "Legal",
  "IT",
  "Investments"
] as const;

// All Hardcoded Roles
export const HARDCODED_ROLES: HardcodedRole[] = [
  // ===== FINANCE DEPARTMENT =====
  {
    code: "FIN_MGR",
    name: "Finance Manager",
    level: 5,
    department: "Finance",
    description: "Head of finance department, oversees all financial operations"
  },
  {
    code: "CFO",
    name: "Chief Financial Officer",
    level: 5,
    department: "Finance",
    description: "Executive responsible for overall financial strategy, reporting, and stewardship"
  },
  {
    code: "FORECAST_LOCK",
    name: "FP&A Version Lock Authority",
    level: 5,
    department: "Finance",
    description: "Can lock FP&A planning versions into immutable approved versions"
  },
  {
    code: "FIN_OFF",
    name: "Finance Officer",
    level: 4,
    department: "Finance",
    description: "Senior finance role, handles transactions and processes payments"
  },
  {
    code: "ACCOUNTANT",
    name: "Accountant",
    level: 3,
    department: "Finance",
    description: "Manages accounting entries, reconciliations, and financial records"
  },
  {
    code: "FIN_ASST",
    name: "Finance Assistant",
    level: 2,
    department: "Finance",
    description: "Supports finance operations and assists senior staff"
  },
  {
    code: "PAYROLL_ADMIN",
    name: "Payroll Administrator",
    level: 4,
    department: "Finance",
    description: "Full payroll administration without widening general Finance Assistant access"
  },
  {
    code: "FIN_MEM",
    name: "Finance Member",
    level: 1,
    department: "Finance",
    description: "Basic finance access, view and create only"
  },

  // ===== SALES DEPARTMENT =====
  {
    code: "SALES_MGR",
    name: "Sales Manager",
    level: 5,
    department: "Sales",
    description: "Head of sales department, oversees all sales operations and revenue generation"
  },
  {
    code: "SALES_OFF",
    name: "Sales Officer",
    level: 4,
    department: "Sales",
    description: "Senior sales role, manages sales processes and client relationships"
  },
  {
    code: "SALES_REP",
    name: "Sales Representative",
    level: 3,
    department: "Sales",
    description: "Handles direct sales, client acquisition, and revenue generation"
  },
  {
    code: "SALES_COORD",
    name: "Sales Coordinator",
    level: 2,
    department: "Sales",
    description: "Coordinates sales activities and supports sales team"
  },
  {
    code: "SALES_MEM",
    name: "Sales Member",
    level: 1,
    department: "Sales",
    description: "Basic sales tasks and support"
  },

  // ===== OPERATIONS DEPARTMENT =====
  {
    code: "OPS_MGR",
    name: "Operations Manager",
    level: 5,
    department: "Operations",
    description: "Head of operations department, oversees all operational activities"
  },
  {
    code: "MONITORING_EVALUATION",
    name: "Monitoring & Evaluation Officer",
    level: 4,
    department: "Operations",
    description: "Monitors organizational performance, outcomes, and evaluation reporting"
  },
  {
    code: "OPS_OFF",
    name: "Operations Officer",
    level: 4,
    department: "Operations",
    description: "Manages daily operations and coordinates activities"
  },
  {
    code: "OPS_COORD",
    name: "Operations Coordinator",
    level: 3,
    department: "Operations",
    description: "Coordinates operational tasks and processes"
  },
  {
    code: "OPS_ANALYST",
    name: "Operations Analyst",
    level: 2,
    department: "Operations",
    description: "Analyzes operational data and provides insights"
  },
  {
    code: "OPS_MEM",
    name: "Operations Member",
    level: 1,
    department: "Operations",
    description: "Basic operational tasks and support"
  },

  // ===== PROCUREMENT DEPARTMENT =====
  {
    code: "PROC_MGR",
    name: "Procurement Manager",
    level: 5,
    department: "Procurement",
    description: "Head of procurement, oversees all purchasing activities"
  },
  {
    code: "PROC_OFF",
    name: "Procurement Officer",
    level: 4,
    department: "Procurement",
    description: "Handles procurement processes and vendor management"
  },
  {
    code: "BUYER",
    name: "Buyer",
    level: 3,
    department: "Procurement",
    description: "Creates requisitions, manages vendors, and negotiates purchases"
  },
  {
    code: "PROC_COORD",
    name: "Procurement Coordinator",
    level: 2,
    department: "Procurement",
    description: "Coordinates procurement activities and documentation"
  },
  {
    code: "PROC_MEM",
    name: "Procurement Member",
    level: 1,
    department: "Procurement",
    description: "Basic procurement tasks and support"
  },

  // ===== HUMAN RESOURCES DEPARTMENT =====
  {
    code: "HR_MGR",
    name: "HR Manager",
    level: 5,
    department: "Human Resources",
    description: "Head of HR department, oversees all HR operations"
  },
  {
    // The maker in payroll's segregation of duties: prepares and releases runs and
    // is deliberately denied payroll.runs.approve. PAYROLL_ROLE_GRANTS in
    // src/config/payrollPermissions.ts has always granted this role, but no code
    // mapped to it here and no seeder created it, so the maker side of
    // maker-checker was unassignable through the product — only System
    // Administrator, which holds BOTH sides, could prepare a run.
    code: "PAYROLL_MGR",
    name: "Payroll Manager",
    level: 5,
    department: "Human Resources",
    description: "Prepares and releases payroll runs; cannot approve its own work"
  },
  {
    code: "HR_OFF",
    name: "HR Officer",
    level: 4,
    department: "Human Resources",
    description: "Manages HR processes, employee relations, and policies"
  },
  {
    code: "RECRUITER",
    name: "Recruiter",
    level: 3,
    department: "Human Resources",
    description: "Handles recruitment, hiring, and onboarding processes"
  },
  {
    code: "HR_COORD",
    name: "HR Coordinator",
    level: 2,
    department: "Human Resources",
    description: "Coordinates HR activities and employee services"
  },
  {
    code: "HR_MEM",
    name: "HR Member",
    level: 1,
    department: "Human Resources",
    description: "Basic HR tasks and administrative support"
  },

  // ===== MARKETING DEPARTMENT =====
  {
    code: "MKT_MGR",
    name: "Marketing Manager",
    level: 5,
    department: "Marketing",
    description: "Head of marketing, oversees all marketing initiatives"
  },
  {
    code: "MKT_OFF",
    name: "Marketing Officer",
    level: 4,
    department: "Marketing",
    description: "Manages marketing campaigns and strategies"
  },
  {
    code: "CONTENT_CREATOR",
    name: "Content Creator",
    level: 3,
    department: "Marketing",
    description: "Creates marketing content and brand materials"
  },
  {
    code: "SOCIAL_MEDIA_MGR",
    name: "Social Media Manager",
    level: 2,
    department: "Marketing",
    description: "Manages social media platforms and online presence"
  },
  {
    code: "MKT_MEM",
    name: "Marketing Member",
    level: 1,
    department: "Marketing",
    description: "Basic marketing tasks and support"
  },

  // ===== LEGAL DEPARTMENT =====
  {
    code: "LEGAL_MGR",
    name: "Legal Manager",
    level: 5,
    department: "Legal",
    description: "Head of legal department, oversees all legal matters"
  },
  {
    code: "LEGAL_OFF",
    name: "Legal Officer",
    level: 4,
    department: "Legal",
    description: "Handles legal processes and documentation"
  },
  {
    code: "COMPLIANCE_OFF",
    name: "Compliance Officer",
    level: 3,
    department: "Legal",
    description: "Ensures regulatory compliance and risk management"
  },
  {
    code: "LEGAL_ADVISOR",
    name: "Legal Advisor",
    level: 2,
    department: "Legal",
    description: "Provides legal advice and guidance"
  },
  {
    code: "LEGAL_MEM",
    name: "Legal Member",
    level: 1,
    department: "Legal",
    description: "Basic legal support and documentation"
  },

  // ===== IT DEPARTMENT =====
  {
    code: "IT_MGR",
    name: "IT Manager",
    level: 5,
    department: "IT",
    description: "Head of IT department, oversees all technology operations"
  },
  {
    code: "SYSADMIN",
    name: "System Administrator",
    level: 4,
    department: "IT",
    description: "Manages systems, infrastructure, and network"
  },
  {
    code: "DEVELOPER",
    name: "Developer",
    level: 3,
    department: "IT",
    description: "Develops and maintains applications and systems"
  },
  {
    code: "IT_SUPPORT",
    name: "IT Support Specialist",
    level: 2,
    department: "IT",
    description: "Provides technical support to users"
  },
  {
    code: "IT_MEM",
    name: "IT Member",
    level: 1,
    department: "IT",
    description: "Basic IT tasks and support"
  },

  // ===== INVESTMENTS DEPARTMENT =====
  {
    code: "CEO",
    name: "CEO",
    level: 5,
    department: "Investments",
    description: "Chief Executive Officer, highest level executive authority"
  },
  {
    code: "CIO",
    name: "CIO",
    level: 5,
    department: "Investments",
    description: "Chief Investment Officer, oversees investment strategy and portfolio management"
  },
  {
    code: "BOARD_CHAIR",
    name: "Board Chairman",
    level: 5,
    department: "Investments",
    description: "Chairperson of the board review committee with final sign-off authority"
  },
  {
    code: "INV_ANALYST",
    name: "Investment Analyst",
    level: 3,
    department: "Investments",
    description: "Analyzes investment opportunities and market trends"
  },
  {
    code: "BOARD_MEMBER",
    name: "Board Member",
    level: 4,
    department: "Investments",
    description: "Voting board member participating in investment decisions"
  },
  {
    code: "INV_COMM_MEM",
    name: "Investment Committee Member",
    level: 4,
    department: "Investments",
    description: "Senior member of investment committee, participates in investment decisions"
  },
  {
    code: "COMPLIANCE_OFF_INV",
    name: "Investments Compliance Officer",
    level: 4,
    department: "Investments",
    description: "Ensures compliance with investment regulations and policies"
  },
  {
    code: "FUND_MGR",
    name: "Fund Manager",
    level: 5,
    department: "Investments",
    description: "Manages investment funds and portfolio performance"
  },
  {
    code: "PORTFOLIO_MGR",
    name: "Portfolio Manager",
    level: 5,
    department: "Investments",
    description: "Manages investment portfolios and asset allocation"
  },
  {
    code: "LIMITED_PARTNER",
    name: "Limited Partner",
    level: 2,
    department: "Investments",
    description: "Limited partner with restricted access to investment information"
  },
  {
    code: "LP_VIEWER",
    name: "LP Viewer",
    level: 1,
    department: "Investments",
    description: "External LP portal read-only access"
  },
  {
    code: "LP_INSTITUTIONAL_MANAGER",
    name: "LP Institutional Manager",
    level: 3,
    department: "Investments",
    description: "External LP portal manager — can invite/revoke colleague viewers"
  },
  {
    code: "EXT_AUDITOR",
    name: "External Auditor",
    level: 3,
    department: "Investments",
    description: "External auditor with access to investment records for audit purposes"
  },
  {
    // Read-only reviewer across payroll. Granted ALL_VIEW by PAYROLL_ROLE_GRANTS
    // in src/config/payrollPermissions.ts and, like Payroll Manager, never given
    // a code here or a seeded role record — so it could not be assigned to anyone.
    code: "INT_AUDITOR",
    name: "Internal Auditor",
    level: 4,
    department: "Finance",
    description: "Internal read-only review across payroll and finance records"
  }
];

/**
 * Get all hardcoded roles
 */
export function getAllRoles(): HardcodedRole[] {
  return HARDCODED_ROLES;
}

/**
 * Get roles by department
 */
export function getRolesByDepartment(department: string): HardcodedRole[] {
  return HARDCODED_ROLES.filter(role => role.department === department);
}

/**
 * Get role by code
 */
export function getRoleByCode(code: string): HardcodedRole | undefined {
  return HARDCODED_ROLES.find(role => role.code === code);
}

/**
 * Get all departments with their roles
 */
export function getAllDepartmentsWithRoles(): DepartmentWithRoles[] {
  return DEPARTMENTS.map(dept => ({
    department: dept,
    departmentCode: dept.toUpperCase().replace(/\s+/g, '_'),
    description: `${dept} Department`,
    roles: getRolesByDepartment(dept)
  }));
}

/**
 * Get department with roles
 */
export function getDepartmentWithRoles(department: string): DepartmentWithRoles | null {
  if (!DEPARTMENTS.includes(department as any)) {
    return null;
  }

  return {
    department: department,
    departmentCode: department.toUpperCase().replace(/\s+/g, '_'),
    description: `${department} Department`,
    roles: getRolesByDepartment(department)
  };
}

/**
 * Validate if role code exists
 */
export function isValidRoleCode(code: string): boolean {
  return HARDCODED_ROLES.some(role => role.code === code);
}

/**
 * Validate if role belongs to department
 */
export function rolebelongsToDepartment(roleCode: string, department: string): boolean {
  const role = getRoleByCode(roleCode);
  return role?.department === department;
}






