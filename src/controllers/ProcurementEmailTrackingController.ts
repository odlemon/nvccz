import { Request, Response } from "express";
import { prisma } from "../utils/database";
import { ProcurementTrackedEmailService } from "../services/ProcurementTrackedEmailService";
import { vendorPortalBaseUrl } from "../utils/vendorPortalBase";

const PIXEL = Buffer.from("R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=", "base64");

export class ProcurementEmailTrackingController {
  /**
   * The Respond button of an RFQ invitation goes through here so the click is counted (Events does the same for its RSVP link),
   * then the supplier is sent on to the response page. A stale token still reaches the portal home rather than an error.
   */
  static async trackRfqInvitationClick(req: Request, res: Response) {
    // Same address chain as every other vendor link: with VENDOR_PORTAL_BASE_URL unset, a stale click went to localhost.
    const portalHome = `${vendorPortalBaseUrl()}/vendor-portal`;
    let target = portalHome;
    try {
      const rows: any[] = await prisma.$queryRawUnsafe("SELECT id, procurement_rfq_id, vendor_id, invitation_token FROM rfq_vendor_invitations WHERE tracking_token = ? LIMIT 1", req.params.token);
      const inv = rows[0];
      if (inv) {
        const rfq = await prisma.procurementRfq.findUnique({ where: { id: inv.procurement_rfq_id }, select: { rfqNumber: true } });
        const { storedRfqVendorPortalUrl } = await import("../services/sourcing/RfqVendorPortalLinkService");
        const url = rfq ? storedRfqVendorPortalUrl({ invitationToken: inv.invitation_token, vendorId: inv.vendor_id, procurementRfqId: inv.procurement_rfq_id } as any, rfq.rfqNumber) : null;
        if (url) target = url;
        const clickedAt = new Date();
        await prisma.$executeRawUnsafe("UPDATE rfq_vendor_invitations SET email_clicked_at = COALESCE(email_clicked_at, ?), email_last_clicked_at = ?, email_click_count = email_click_count + 1 WHERE id = ?", clickedAt, clickedAt, inv.id);
      }
    } catch (error) {
      console.warn("Could not record Procurement invitation click:", error instanceof Error ? error.message : "unknown error");
    }
    res.redirect(302, target);
  }

  /** A pixel load is a signal that the message was fetched, not proof a human read it. */
  static async trackRfqInvitationOpen(req: Request, res: Response) {
    res.set({
      "Content-Type": "image/gif",
      "Content-Length": PIXEL.length,
      "Cache-Control": "no-store, no-cache, must-revalidate",
    });
    res.status(200).end(PIXEL);

    try {
      const invitation = await prisma.rfqVendorInvitation.findUnique({
        where: { trackingToken: req.params.token },
        select: { id: true, emailOpenedAt: true },
      });
      if (!invitation) {
        await ProcurementTrackedEmailService.recordOpen(req.params.token);
        return;
      }
      const now = new Date();
      await prisma.rfqVendorInvitation.update({
        where: { id: invitation.id },
        data: {
          emailOpenedAt: invitation.emailOpenedAt || now,
          emailLastOpenedAt: now,
          emailOpenCount: { increment: 1 },
        },
      });
    } catch (error) {
      // Keep the pixel response successful even for stale tokens or transient database errors.
      console.warn("Could not record Procurement invitation open:", error instanceof Error ? error.message : "unknown error");
    }
  }
}
