import type { Request, Response, NextFunction } from "express"

/**
 * PAY-NFR-004: when the database connection drops mid-request, Payroll must say so plainly
 * (HTTP 503, PAYROLL_DB_UNAVAILABLE) instead of the generic "feature not available" text that
 * friendlyDbErrorMiddleware substitutes for Prisma wording. Writes run inside transactions, so
 * a connection loss rolls back and nothing partial is saved.
 */
const DB_CONN = /\bP10(01|02|08|17)\b|PrismaClientInitializationError|Can't reach database server|Server has closed the connection|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|PROTOCOL_CONNECTION_LOST|Connection (lost|closed|refused)|Timed out fetching a new connection|connection pool|Error in connector|Lost connection to MySQL/i

export const PAYROLL_DB_UNAVAILABLE = {
  success: false,
  code: "PAYROLL_DB_UNAVAILABLE",
  message: "The payroll database could not be reached. Nothing was saved — please try again.",
}

export function isDbConnectionError(err: any): boolean {
  if (!err) return false
  if (typeof err === "string") return DB_CONN.test(err)
  if (err.name === "PrismaClientInitializationError") return true
  if (typeof err.code === "string" && /^(P1001|P1002|P1008|P1017|ECONNREFUSED|ECONNRESET|ETIMEDOUT|PROTOCOL_CONNECTION_LOST)$/.test(err.code)) return true
  return [err.message, err.error, err.details].some((v) => typeof v === "string" && DB_CONN.test(v))
}

/** Rewrites any Payroll error response that carries a DB connection failure. Mount before Payroll routes. */
export function payrollDbUnavailableResponse(req: Request, res: Response, next: NextFunction) {
  const origJson = res.json.bind(res)
  ;(res as any).json = (body: any) => {
    try {
      if (res.statusCode >= 400 && body && typeof body === "object" && isDbConnectionError(body)) {
        console.error("[payroll-db-unavailable]", req.method, req.originalUrl, String(body.message || body.error).slice(0, 300))
        res.status(503)
        body = { ...PAYROLL_DB_UNAVAILABLE }
      }
    } catch {
      /* never block a response */
    }
    return origJson(body)
  }
  next()
}

/** Error handler for errors thrown/forwarded with next(err) on Payroll routes. Mount after Payroll routes. */
export function payrollDbUnavailableErrorHandler(err: any, req: Request, res: Response, next: NextFunction) {
  if (isDbConnectionError(err) && !res.headersSent) {
    console.error("[payroll-db-unavailable]", req.method, req.originalUrl, String(err?.message || err).slice(0, 300))
    return res.status(503).json({ ...PAYROLL_DB_UNAVAILABLE })
  }
  return next(err)
}
