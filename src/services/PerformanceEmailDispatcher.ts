/**
 * Performance email outbox dispatcher.
 *
 * PerformanceNotificationCentre writes one EMAIL row per recipient into perf_notification_log with status QUEUED.
 * This job delivers those rows through the platform mail transport (emailTransport, the same one that sends the
 * "New performance task" email), so MAIL_PROVIDER and the MAIL_REDIRECT_ENFORCE / MAIL_REDIRECT_TO guard apply.
 *
 * Backlog safety:
 *  - First run (no prior perf_job_runs row for this job): every QUEUED row older than
 *    PERFORMANCE_EMAIL_BACKLOG_CUTOFF_HOURS (default 1) is marked EXPIRED, unsent. That is the backlog that built up
 *    while nothing dispatched; it is not blasted out.
 *  - Every run: QUEUED/FAILED rows older than PERFORMANCE_EMAIL_MAX_AGE_HOURS (default 72) are marked EXPIRED.
 * Sending: at most PERFORMANCE_EMAIL_BATCH (default 50) rows per run, PERFORMANCE_EMAIL_SEND_GAP_MS (default 250)
 * between messages. Each row is claimed atomically (QUEUED/FAILED -> SENDING) so two workers never send it twice.
 * Status: SENT (sent_at), FAILED (attempts, last_error; retried with backoff until PERFORMANCE_EMAIL_MAX_ATTEMPTS,
 * default 5, then left FAILED for good), DUPLICATE (same recipient + category + dedupe_key already SENT), EXPIRED.
 * Disable: PERFORMANCE_EMAIL_DISPATCH=off, or DISABLE_BACKGROUND_JOBS=true (the scheduler list is skipped).
 */
import { brandName, brandProfile } from "./p2p/BrandService";
import { randomUUID } from "crypto";
import { prisma } from "../utils/database";
import { emailTransport, getFromAddress } from "../config/email.config";

const JOB = "perf_email_dispatch";
const num = (v: string | undefined, d: number) => (v != null && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
const cfg = () => ({
  batch: Math.max(1, Math.floor(num(process.env.PERFORMANCE_EMAIL_BATCH, 50))),
  gapMs: num(process.env.PERFORMANCE_EMAIL_SEND_GAP_MS, 250),
  maxAgeH: num(process.env.PERFORMANCE_EMAIL_MAX_AGE_HOURS, 72),
  backlogH: num(process.env.PERFORMANCE_EMAIL_BACKLOG_CUTOFF_HOURS, 1),
  maxAttempts: num(process.env.PERFORMANCE_EMAIL_MAX_ATTEMPTS, 5),
});
const rows = (sql: string, ...p: any[]) => prisma.$queryRawUnsafe<any[]>(sql, ...p);
const exec = (sql: string, ...p: any[]) => prisma.$executeRawUnsafe(sql, ...p);
const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: any) => String(s ?? "").replace(/[&<>"']/g, (ch) => ESC[ch]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type DispatchStats = {
  firstRun: boolean; expired: number; staleReset: number; claimed: number;
  sent: number; failed: number; duplicate: number; noEmail: number; skipped?: string;
};

let running = false;

export class PerformanceEmailDispatcher {
  static disabled() {
    return String(process.env.PERFORMANCE_EMAIL_DISPATCH || "").toLowerCase() === "off";
  }

  static async run(): Promise<DispatchStats> {
    const st: DispatchStats = { firstRun: false, expired: 0, staleReset: 0, claimed: 0, sent: 0, failed: 0, duplicate: 0, noEmail: 0 };
    if (PerformanceEmailDispatcher.disabled()) return { ...st, skipped: "PERFORMANCE_EMAIL_DISPATCH=off" };
    if (running) return { ...st, skipped: "already running" };
    running = true;
    const c = cfg();
    const runId = randomUUID();
    try {
      st.firstRun = !(await rows("SELECT id FROM perf_job_runs WHERE job=? LIMIT 1", JOB))[0];
      await exec("INSERT INTO perf_job_runs (id, job, triggered_by_id, started_at) VALUES (?,?,NULL,UTC_TIMESTAMP(3))", runId, JOB);

      // 1. Backlog and staleness: expire without sending.
      if (st.firstRun) {
        st.expired += Number(await exec(
          "UPDATE perf_notification_log SET status='EXPIRED', last_error='backlog queued before dispatcher first run' WHERE channel='EMAIL' AND status='QUEUED' AND created_at < UTC_TIMESTAMP(3) - INTERVAL ? HOUR",
          c.backlogH));
      }
      st.expired += Number(await exec(
        "UPDATE perf_notification_log SET status='EXPIRED', last_error=COALESCE(last_error,'older than max age') WHERE channel='EMAIL' AND (status='QUEUED' OR (status='FAILED' AND attempts < ?)) AND created_at < UTC_TIMESTAMP(3) - INTERVAL ? HOUR",
        c.maxAttempts, c.maxAgeH));
      // A row left SENDING by a crashed worker for 30+ minutes goes back to FAILED so it can be retried.
      st.staleReset = Number(await exec(
        "UPDATE perf_notification_log SET status='FAILED', last_error='interrupted while sending' WHERE channel='EMAIL' AND status='SENDING' AND last_attempt_at < UTC_TIMESTAMP(3) - INTERVAL 30 MINUTE"));

      // 2. Candidates: fresh QUEUED, or FAILED under the cap whose backoff (5 min * 2^attempts) has passed.
      const cand = await rows(
        `SELECT l.id, l.category, l.user_id, l.dedupe_key, l.title, l.detail, u.email, u.firstName, u.lastName
           FROM perf_notification_log l LEFT JOIN users u ON u.id = l.user_id
          WHERE l.channel='EMAIL' AND (l.status='QUEUED' OR (l.status='FAILED' AND l.attempts < ? AND
                (l.last_attempt_at IS NULL OR l.last_attempt_at < UTC_TIMESTAMP(3) - INTERVAL (5 * POW(2, l.attempts)) MINUTE)))
          ORDER BY l.created_at ASC LIMIT ${c.batch}`,
        c.maxAttempts);

      const from = getFromAddress("platform");
      const base = String(process.env.FRONTEND_URL || "http://app.kyntaro.com").replace(/\/+$/, "");
      const company = process.env.COMPANY_NAME_SHORT || brandName();
      for (const r of cand) {
        // Atomic claim: only one worker moves a row to SENDING.
        const claimed = Number(await exec(
          "UPDATE perf_notification_log SET status='SENDING', attempts=attempts+1, last_attempt_at=UTC_TIMESTAMP(3) WHERE id=? AND status IN ('QUEUED','FAILED')",
          r.id));
        if (!claimed) continue;
        st.claimed++;
        // Dedupe: recipient + template (category) + reference (dedupe_key) already delivered.
        if (r.dedupe_key) {
          const dup = (await rows(
            "SELECT id FROM perf_notification_log WHERE channel='EMAIL' AND status IN ('SENT','SENDING') AND user_id=? AND category=? AND dedupe_key=? AND id<>? LIMIT 1",
            r.user_id, r.category, r.dedupe_key, r.id))[0];
          if (dup) {
            await exec("UPDATE perf_notification_log SET status='DUPLICATE', last_error=? WHERE id=?", `already sent as ${dup.id}`, r.id);
            st.duplicate++;
            continue;
          }
        }
        if (!r.email) {
          await exec("UPDATE perf_notification_log SET status='FAILED', attempts=?, last_error='recipient has no email address' WHERE id=?", c.maxAttempts, r.id);
          st.noEmail++;
          continue;
        }
        let detail: any = r.detail;
        if (typeof detail === "string") { try { detail = JSON.parse(detail); } catch { detail = {}; } }
        const path = detail?.path ? String(detail.path) : "/performance";
        const link = `${base}${path.startsWith("/") ? "" : "/"}${path}`;
        const name = [r.firstName, r.lastName].filter(Boolean).join(" ") || r.email;
        const title = r.title || "Performance notification";
        const items: any[] = Array.isArray(detail?.items) ? detail.items : [];
        const listHtml = items.length ? `<ul>${items.map((i) => `<li><a href="${esc(base + i.path)}">${esc(i.title)}</a>: ${esc(i.review)}, ${esc(i.overdueDays)} days overdue</li>`).join("")}</ul>` : "";
        const listText = items.map((i) => `- ${i.title}: ${i.review}, ${i.overdueDays} days overdue (${base}${i.path})`).join("\n");
        try {
          await emailTransport.sendMail({
            from: `"${from.name}" <${from.address}>`,
            to: `"${String(name).replace(/"/g, "")}" <${r.email}>`,
            subject: `${title} — ${company}`,
            text: `Hello ${name},\n\n${title}\n${detail?.message ? "\n" + detail.message + "\n" : ""}${listText ? "\n" + listText + "\n" : ""}\nOpen in Performance: ${link}\n`,
            html: `<div style="font-family:Arial,sans-serif;max-width:600px"><p>Hello ${esc(name)},</p><p><strong>${esc(title)}</strong></p>${detail?.message ? `<p>${esc(detail.message)}</p>` : ""}${listHtml}<p><a href="${esc(link)}" style="display:inline-block;padding:10px 16px;background:#1f3a5f;color:#fff;text-decoration:none;border-radius:4px">Open in Performance</a></p><p style="color:#777;font-size:12px">${esc(company)} Performance Management</p></div>`,
            headers: { "X-Perf-Notification-Id": r.id },
          });
          await exec("UPDATE perf_notification_log SET status='SENT', sent_at=UTC_TIMESTAMP(3), last_error=NULL WHERE id=?", r.id);
          st.sent++;
        } catch (e: any) {
          await exec("UPDATE perf_notification_log SET status='FAILED', last_error=? WHERE id=?", String(e?.message || e).slice(0, 1000), r.id);
          st.failed++;
        }
        if (c.gapMs > 0) await sleep(c.gapMs);
      }
      return st;
    } finally {
      running = false;
      await exec("UPDATE perf_job_runs SET finished_at=UTC_TIMESTAMP(3), stats=? WHERE id=?", JSON.stringify(st), runId).catch(() => undefined);
    }
  }
}

/** Runs every PERFORMANCE_EMAIL_DISPATCH_MINUTES (default 2) minutes; first run 90 s after start. */
export function startPerformanceEmailDispatchScheduler() {
  if (PerformanceEmailDispatcher.disabled()) return;
  const every = Math.max(1, num(process.env.PERFORMANCE_EMAIL_DISPATCH_MINUTES, 2)) * 60_000;
  const run = () => PerformanceEmailDispatcher.run()
    .then((s) => { if (s.claimed || s.expired || s.staleReset) console.log("[perf-email-dispatch]", JSON.stringify(s)); })
    .catch((e) => console.error("[perf-email-dispatch] failed:", e?.message || e));
  setTimeout(() => { run(); setInterval(run, every).unref?.(); }, 90_000).unref?.();
}

export default PerformanceEmailDispatcher;
