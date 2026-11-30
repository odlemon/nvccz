// @ts-nocheck
/**
 * Proxies uploaded files from the internal HTTP file server so browsers can load them over HTTPS
 * (same origin as the API). Proxies from REMOTE_MEDIA_INTERNAL_BASE (env).
 */
import { Router, Request, Response } from "express";
import axios from "axios";
import { logger } from "../utils/logger";
import {
  normalizeMalformedSignaturePath,
  resolveInternalMediaBaseUrl,
} from "../services/RemoteUploadService";

const router = Router();

router.use(async (req: Request, res: Response) => {
  // Explicit cross-origin embedding (SPA on another host than the API).
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  // Lets COEP/credentialed contexts load the resource when needed; <img> is often no-cors.
  res.setHeader("Access-Control-Allow-Origin", "*");
  // no-store: shared caches (e.g. Cloudflare) must not keep a stale CORP header on this response.
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Pragma", "no-cache");

  // req.path is the full URL path (/api/public-media/...), not stripped by mount — strip prefix or upstream 404s.
  const pathname = (req.originalUrl || req.url || "").split("?")[0];
  const prefix = "/api/public-media";
  let relativePath = pathname.startsWith(prefix)
    ? pathname.slice(prefix.length)
    : pathname;
  relativePath = relativePath.replace(/^\/+/, "");
  relativePath = normalizeMalformedSignaturePath(relativePath);
  if (!relativePath || relativePath.includes("..")) {
    return res.status(400).send("Invalid path");
  }
  // Vendor record attachments (quotation documents, supplier invoices) are served only by their authorised download endpoints:
  // a quotation document must never be reachable by address alone, before or after bid opening (SRD 16).
  if (/^vendor-record-attachments(\/|$)/i.test(relativePath)) {
    return res.status(403).send("This file is available only through an authorised download.");
  }

  // PAY-SEC-010: payroll files (payslip PDFs, payroll vault documents, employee certificates) share the media store's
  // temp/ folder with public images, so they are refused here by lookup and served only by the authenticated
  // payroll download endpoints (which read the store server-side, not through this route).
  if (/\.(pdf|csv|txt|xlsx?|docx?|zip)$/i.test(relativePath)) {
    const fileName = relativePath.split("/").pop() || "";
    try {
      const { prisma } = require("../utils/database");
      const like = `%/${fileName}%`;
      const hit: any[] = await prisma.$queryRawUnsafe(
        "SELECT 1 FROM payslips WHERE storage_path = ? OR file_url LIKE ? UNION ALL SELECT 1 FROM payroll_documents WHERE storage_path = ? OR storage_path LIKE ? OR file_url LIKE ? UNION ALL SELECT 1 FROM employee_certifications WHERE storage_path = ? OR storage_path LIKE ? OR file_url LIKE ? LIMIT 1",
        fileName, like, fileName, like, like, fileName, like, like
      );
      if (hit.length) {
        prisma.auditLog.create({ data: { userId: null, action: "DOCUMENT_ACCESS_DENIED", entityType: "PayrollFile", entityId: relativePath.slice(0, 190), newValues: { reason: "payroll file requested through public media", ip: req.ip } } }).catch(() => undefined);
        return res.status(403).json({ success: false, code: "PAYROLL_FILE_AUTH_REQUIRED", message: "Payroll files are available only through an authorised payroll download." });
      }
    } catch (e: any) {
      // Fail closed for payroll-named files if the lookup itself fails.
      if (/payslip|payroll/i.test(fileName)) return res.status(503).send("Temporarily unavailable");
      logger.warn("public media payroll lookup failed", { error: e?.message });
    }
  }

  const eventVideo = /^event-anniversary-videos\//i.test(relativePath);
  const base = eventVideo
    ? (process.env.EVENTS_MEDIA_INTERNAL_BASE?.trim() || resolveInternalMediaBaseUrl()).replace(/\/+$/, "")
    : resolveInternalMediaBaseUrl();
  const url = `${base}/${relativePath}`;
  const localBase = "http://127.0.0.1:3050/uploads";

  const tryFetch = async (upstreamUrl: string) =>
    axios.get(upstreamUrl, {
      responseType: "stream",
      headers: req.headers.range ? { Range: req.headers.range } : {},
      timeout: 60000,
      validateStatus: (s) => s < 500,
    });

  try {
    let upstream;
    try {
      upstream = await tryFetch(url);
      if (upstream.status >= 400 && base !== localBase && !eventVideo) {
        upstream = await tryFetch(`${localBase}/${relativePath}`);
      }
    } catch (primaryErr: any) {
      if (base === localBase || eventVideo) throw primaryErr;
      logger.warn("public media primary failed; retrying local upload mock", {
        url,
        error: primaryErr?.message,
      });
      upstream = await tryFetch(`${localBase}/${relativePath}`);
    }

    if (upstream.status === 416) {
      if (upstream.headers['content-range']) res.setHeader('Content-Range', upstream.headers['content-range']);
      upstream.data.destroy();
      return res.status(416).end();
    }
    if (upstream.status >= 400) {
      upstream.data.destroy();
      return res.status(404).end();
    }

    const ct = upstream.headers["content-type"];
    if (ct) res.setHeader("Content-Type", ct);
    for (const header of ['accept-ranges', 'content-range', 'content-length']) {
      if (upstream.headers[header]) res.setHeader(header, upstream.headers[header]);
    }
    res.status(upstream.status);
    res.on('close', () => upstream.data.destroy());
    upstream.data.pipe(res);
  } catch (e: any) {
    logger.warn("public media proxy failed", { url, error: e.message });
    res.status(502).end();
  }
});

export default router;
