/**
 * Public Events links must always point at the portal belonging to the
 * environment that sent the email. Keep this in one place so invitations,
 * calendar links, and future Events notifications cannot drift apart.
 */
export function getEventsPortalUrl(): string {
  const configured = String(process.env.EVENTS_PORTAL_URL || process.env.FRONTEND_URL || "").trim();
  if (configured) return configured.replace(/\/+$/, "");

  if (process.env.NODE_ENV === "production") {
    return "https://events.nvccz.online";
  }

  return "http://localhost:3001";
}

