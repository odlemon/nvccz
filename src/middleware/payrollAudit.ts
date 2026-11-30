import type { Request, Response, NextFunction } from "express"
import { PayrollAuditService } from "../services/payroll/PayrollAuditService"

const MUTATIONS = new Set(["POST", "PUT", "PATCH", "DELETE"])
const SENSITIVE_READ = new Set([
  "/employees/:id",
  "/employees/:id/reimbursement-vendor",
  "/employees/:id/change-requests",
  "/payroll-runs/:payrollRunId",
  "/payslips/:employeeId/:payrollRunId",
  "/payslips/by-id/:payslipId/download",
  "/payslips/by-id/:payslipId/verify",
  "/employee/payslips/:payslipId/download",
  "/employee/payslips/:payslipId/verify",
  "/inputs/batches/:id",
  "/documents/:id/download",
])

function eventClass(path: string, method: string, status: number): "Change" | "Approval" | "Access" | "Release" | "Security" {
  if (status === 401 || status === 403) return "Security"
  // Match whole path segments. A substring match filed plain creates under Approval
  // (e.g. "post" inside another word, "review" inside a longer segment).
  const segments = path.toLowerCase().split("/").filter(Boolean)
  const hasSegment = (pattern: RegExp) => segments.some((segment) => pattern.test(segment))
  if (hasSegment(/^(approve|approvals|reject|rejections|submit|submitted|review|reviews|decision|decisions)(-|$)/)) return "Approval"
  if (hasSegment(/^(release|releases|close|post|posting|void|payment|payments)(-|$)/)) return "Release"
  return method === "GET" ? "Access" : "Change"
}

function businessLabel(req: Request): string | null {
  const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>
  for (const key of ["employeeNumber", "payPeriod", "period", "name", "code", "reference"]) {
    const value = body[key]
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 255)
  }
  return null
}

// Repeat opens of the same record by the same person are not logged again within this window.
// Without it every page open adds a "Viewed" row and buries the real changes.
const VIEW_DEDUPE_MS = 5 * 60 * 1000
const recentViews = new Map<string, number>()

function isRepeatView(key: string, now: number): boolean {
  const last = recentViews.get(key)
  if (last !== undefined && now - last < VIEW_DEDUPE_MS) return true
  if (recentViews.size > 5000) recentViews.clear()
  recentViews.set(key, now)
  return false
}

/** Records successful and failed Payroll writes plus individual sensitive record views. */
export function payrollAuditRequest(req: Request, res: Response, next: NextFunction) {
  const started = Date.now()
  res.once("finish", () => {
    const method = String(req.method || "").toUpperCase()
    if (method === "OPTIONS" || method === "HEAD" || req.path === "/audit") return
    const routePath = String((req as any).route?.path || "")
    if (!routePath) return
    const isMutation = MUTATIONS.has(method)
    const isSensitiveRead = method === "GET" && SENSITIVE_READ.has(routePath)
    if (!isMutation && !isSensitiveRead) return
    if (res.statusCode < 400 && (req as any).__payrollAuditRecorded) return

    const params = (req as any).params || {}
    if (isSensitiveRead && !isMutation && res.statusCode < 400) {
      const actorId = String((req as any).user?.id || "anon")
      const viewKey = `${actorId}|${routePath}|${String(params.payrollRunId || params.id || params.employeeId || "")}`
      if (isRepeatView(viewKey, Date.now())) return
    }

    const entityId = params.employeeId || params.payrollRunId || params.id || params.requestId || params.documentId || null
    const normalizedPath = routePath.replace(/\/(?=[0-9a-z_-]*[0-9])[0-9a-z_-]{18,}/gi, "/:id")
    const action = `${method} ${normalizedPath}`.slice(0, 128)
    const firstSegment = normalizedPath.split("/").filter(Boolean)[0] || "action"
    const status = Number(res.statusCode) || 0
    const detail = `${method} ${normalizedPath} returned HTTP ${status} in ${Date.now() - started}ms${status >= 400 ? " (failed or denied)" : ""}`

    void PayrollAuditService.record({
      action,
      eventClass: eventClass(normalizedPath, method, status),
      entityType: `payroll_${firstSegment.replace(/[^a-z0-9_]/gi, "_")}`.slice(0, 64),
      entityId: entityId ? String(entityId) : null,
      entityLabel: businessLabel(req),
      detail,
      actor: (req as any).user,
      request: req,
    })
  })
  next()
}
