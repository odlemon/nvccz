import { AuthRequest } from "./authenticate";

const normalized = (value: unknown) => String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");

/** Marketing Officers have no Performance module access, including direct API requests. */
export function denyMarketingOfficerFromPerformance(req: AuthRequest, res: any, next: any) {
  if (!req.user) return res.status(401).json({ success: false, message: "Unauthorized" });
  const code = normalized(req.user.roleCode || req.user.role?.code);
  const name = normalized(req.user.role?.name);
  if (["MKT_OFF", "MARKETING_OFFICER"].includes(code) || ["MKT_OFF", "MARKETING_OFFICER"].includes(name)) {
    return res.status(403).json({ success: false, code: "PERFORMANCE_FORBIDDEN", message: "Your role does not include access to Performance." });
  }
  return next();
}
