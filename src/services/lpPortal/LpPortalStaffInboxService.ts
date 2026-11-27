// @ts-nocheck
/**
 * Staff (GP / investor-relations) side of LP portal messaging.
 *
 * The LP portal could read and reply to message threads, but nothing internal could see them:
 * an investor's message went into lp_messages and no staff user was ever told or able to answer.
 * These methods give staff a cross-client inbox, let them reply as authorType "OPS" (which is what
 * the LP side already counts as unread and renders as the fund team), and push both directions
 * over the existing socket.io server:
 *   - LP -> staff: notifyStaffOfInvestorMessage() writes a Notification row per staff user (so the
 *     staff bell shows it) and emits "lp_staff_message" to the "lp_staff" room and each user room.
 *   - staff -> LP: reply() reuses LpPortalRealtimeService.emitThreadMessage, which the LP thread
 *     view already subscribes to.
 */
import { prisma } from "../../utils/database";
import { LpPortalError, parseListQuery } from "../../middleware/lpPortalFoundation";
import { LpPortalRealtimeService } from "./LpPortalRealtimeService";
import { emitToUsers, emitToRoom } from "../RealtimeSocketService";

const db = () => prisma as any;

const STAFF_ROLE_CODES = ["admin", "fund_manager", "cfo", "FUND_MGR", "CFO"];

export const LP_STAFF_ROOM = "lp_staff";

export class LpPortalStaffInboxService {
  /** Active staff users who handle investor messages (same role set requireGpAdmin admits). */
  static async staffUserIds(): Promise<string[]> {
    const rows = await db().user.findMany({
      where: {
        OR: [
          { roleCode: { in: STAFF_ROLE_CODES } },
          { role: { name: { in: STAFF_ROLE_CODES } } },
        ],
      },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  private static async authorNames(ids: string[]) {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return new Map();
    const users = await db().user.findMany({
      where: { id: { in: unique } },
      select: { id: true, firstName: true, lastName: true, email: true },
    });
    return new Map(users.map((u) => [u.id, `${u.firstName || ""} ${u.lastName || ""}`.trim() || u.email]));
  }

  static async list(query: Record<string, unknown> = {}) {
    const q = parseListQuery(query);
    const search = String(query.q || "").trim();
    const where: any = search
      ? {
          OR: [
            { subject: { contains: search } },
            { client: { legalName: { contains: search } } },
          ],
        }
      : {};
    const [total, rows] = await Promise.all([
      db().lpMessageThread.count({ where }),
      db().lpMessageThread.findMany({
        where,
        orderBy: [{ lastMessageAt: "desc" }, { createdAt: "desc" }],
        skip: q.skip,
        take: q.take,
        include: {
          fund: { select: { name: true } },
          client: { select: { id: true, legalName: true } },
          messages: { orderBy: { createdAt: "desc" }, take: 1 },
        },
      }),
    ]);
    const items = [];
    for (const t of rows) {
      const unread = await db().lpMessage.count({
        where: { threadId: t.id, readAt: null, authorType: "INVESTOR" },
      });
      items.push({
        id: t.id,
        subject: t.subject,
        clientId: t.clientId,
        clientName: t.client?.legalName ?? null,
        fundId: t.fundId,
        fundName: t.fund?.name ?? null,
        status: t.status,
        lastMessageAt: t.lastMessageAt?.toISOString?.() ?? null,
        lastMessagePreview: t.messages?.[0]?.body?.slice(0, 160) ?? null,
        lastAuthorType: t.messages?.[0]?.authorType ?? null,
        unreadCount: unread,
      });
    }
    const unreadTotal = await db().lpMessage.count({ where: { readAt: null, authorType: "INVESTOR" } });
    return { items, page: q.page, pageSize: q.pageSize, total, unreadTotal };
  }

  static async get(threadId: string) {
    const thread = await db().lpMessageThread.findUnique({
      where: { id: threadId },
      include: {
        fund: { select: { name: true } },
        client: { select: { id: true, legalName: true } },
        messages: { orderBy: { createdAt: "asc" } },
      },
    });
    if (!thread) throw new LpPortalError("LP_NOT_FOUND", "Thread not found", 404);
    const names = await this.authorNames(thread.messages.map((m) => m.authorId));
    return {
      id: thread.id,
      subject: thread.subject,
      clientId: thread.clientId,
      clientName: thread.client?.legalName ?? null,
      fundId: thread.fundId,
      fundName: thread.fund?.name ?? null,
      status: thread.status,
      messages: thread.messages.map((m) => ({
        id: m.id,
        authorType: m.authorType,
        authorId: m.authorId,
        authorName: names.get(m.authorId) ?? null,
        body: m.body,
        readAt: m.readAt?.toISOString?.() ?? null,
        createdAt: m.createdAt?.toISOString?.() ?? null,
      })),
    };
  }

  static async reply(threadId: string, body: string, staffUserId: string) {
    const text = String(body || "").trim();
    if (!text) throw new LpPortalError("LP_VALIDATION", "body is required", 422, { body: "Required" });
    const thread = await db().lpMessageThread.findUnique({ where: { id: threadId } });
    if (!thread) throw new LpPortalError("LP_NOT_FOUND", "Thread not found", 404);
    const msg = await db().lpMessage.create({
      data: { threadId, authorType: "OPS", authorId: staffUserId, body: text },
    });
    await db().lpMessageThread.update({
      where: { id: threadId },
      data: { lastMessageAt: msg.createdAt, status: "OPEN" },
    });
    const names = await this.authorNames([staffUserId]);
    const mapped = {
      id: msg.id,
      authorType: msg.authorType,
      authorId: staffUserId,
      authorName: names.get(staffUserId) ?? null,
      body: msg.body,
      attachments: [],
      createdAt: msg.createdAt.toISOString(),
    };
    // To the investor organisation (thread room + org room + per-user lp_notification).
    await LpPortalRealtimeService.emitThreadMessage(thread.clientId, threadId, mapped, { subject: thread.subject }, staffUserId);
    // To other staff with the inbox open.
    emitToRoom(LP_STAFF_ROOM, "lp_staff_message", { threadId, clientId: thread.clientId, message: mapped });
    return mapped;
  }

  static async markRead(threadId: string) {
    const result = await db().lpMessage.updateMany({
      where: { threadId, authorType: "INVESTOR", readAt: null },
      data: { readAt: new Date() },
    });
    emitToRoom(LP_STAFF_ROOM, "lp_staff_thread_read", { threadId, markedRead: result.count });
    return { threadId, markedRead: result.count };
  }

  /** Staff opens a new conversation with an investor organisation. */
  static async create(input: { clientId: string; subject: string; body: string; fundId?: string | null }, staffUserId: string) {
    const subject = String(input.subject || "").trim();
    if (!input.clientId || !subject) {
      throw new LpPortalError("LP_VALIDATION", "clientId and subject are required", 422);
    }
    const thread = await db().lpMessageThread.create({
      data: { clientId: input.clientId, fundId: input.fundId || null, subject, status: "OPEN", lastMessageAt: new Date() },
    });
    if (String(input.body || "").trim()) await this.reply(thread.id, input.body, staffUserId);
    return this.get(thread.id);
  }

  /** Called after an investor posts to a thread: staff bell notification + live inbox push. */
  static async notifyStaffOfInvestorMessage(
    clientId: string,
    threadId: string,
    message: Record<string, unknown>,
    subject?: string
  ) {
    try {
      const [staffIds, client] = await Promise.all([
        this.staffUserIds(),
        db().client.findUnique({ where: { id: clientId }, select: { legalName: true } }),
      ]);
      const clientName = client?.legalName || "An investor";
      if (staffIds.length) {
        await db().notification.createMany({
          data: staffIds.map((userId) => ({
            userId,
            type: "LP_MESSAGE",
            title: `New investor message${subject ? `: ${subject}` : ""}`,
            message: `${clientName}: ${String(message.body || "").slice(0, 200)}`,
            relatedEntity: "LpMessageThread",
            relatedEntityId: threadId,
            data: { threadId, clientId, path: `/admin/lp-messages?thread=${threadId}` },
          })),
        });
        emitToUsers(staffIds, "notification_created", { type: "LP_MESSAGE", threadId });
      }
      emitToRoom(LP_STAFF_ROOM, "lp_staff_message", { threadId, clientId, clientName, subject, message });
    } catch (e) {
      console.error("[LpPortalStaffInbox] staff notification failed", e);
    }
  }
}
