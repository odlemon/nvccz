// @ts-nocheck
import { PrismaClient } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { GoogleCalendarService } from './GoogleCalendarService';
import { EmailNotificationService } from './EmailNotificationService';
import { JournalEntryService, CreateExpenseJournalEntryParams } from './JournalEntryService';
import VATService from './VATService';
import crypto from 'crypto';

import { prisma } from '../utils/database';
import { createJournalEntryWithAuditSequence } from './AuditTrailSequenceService';
const googleCalendarService = new GoogleCalendarService();

export interface EventCreationData {
  title: string;
  description: string;
  startDate: string;
  endDate: string;
  location?: string;
  eventType?: string;
  maxAttendees?: number;
  isPublic?: boolean;
  requiresRSVP?: boolean;
  rsvpDeadline?: string;
  estimatedBudget?: number;
  checkInRequired?: boolean;
  feedbackRequired?: boolean;
  authorId: string;
}

export interface GuestData {
  email: string;
  name: string;
  salutation?: string;
  phone?: string;
  company?: string;
  title?: string;
  dietaryRequirements?: string;
  accessibilityNeeds?: string;
  emergencyContact?: string;
  emergencyPhone?: string;
}

export interface BudgetItemData {
  category: string;
  itemName: string;
  description?: string;
  estimatedCost: number;
  quantity?: number;
  unit?: string;
  vendor?: string;
  vendorContact?: string;
  notes?: string;
}

// Invitation delivery/open tracking is persisted on EventGuest.
export class EventService {
  /**
   * Create a new event with enhanced features
   */
  static async createEvent(data: EventCreationData): Promise<any> {
    try {
      // Create the event
      const event = await prisma.event.create({
        data: {
          title: data.title,
          description: data.description,
          startDate: new Date(data.startDate),
          endDate: new Date(data.endDate),
          location: data.location,
          authorId: data.authorId,
          eventType: data.eventType,
          maxAttendees: data.maxAttendees,
          isPublic: data.isPublic || false,
          requiresRSVP: data.requiresRSVP || true,
          rsvpDeadline: data.rsvpDeadline ? new Date(data.rsvpDeadline) : null,
          estimatedBudget: data.estimatedBudget ? new Decimal(data.estimatedBudget) : null,
          checkInRequired: data.checkInRequired || false,
          feedbackRequired: data.feedbackRequired || false,
          status: 'PLANNING',
          budgetStatus: 'DRAFT',
        },
        include: {
          author: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
            },
          },
        },
      });

      // Sync with Google Calendar if enabled
      if (process.env.GOOGLE_CALENDAR_ENABLED === 'true') {
        try {
          const googleData = await googleCalendarService.syncEventWithGoogle(event);
          
          await prisma.event.update({
            where: { id: event.id },
            data: {
              googleCalendarEventId: googleData.googleEventId,
              googleCalendarLink: googleData.googleCalendarLink,
            },
          });

          event.googleCalendarEventId = googleData.googleEventId;
          event.googleCalendarLink = googleData.googleCalendarLink;
        } catch (error) {
          console.error('Failed to sync with Google Calendar:', error);
          // Continue without Google Calendar sync
        }
      }

      return event;
    } catch (error) {
      console.error('Error creating event:', error);
      throw error;
    }
  }

  static async updateEvent(eventId: string, updateData: any): Promise<any> {
    const updatedEvent = await prisma.event.update({
      where: { id: eventId },
      data: updateData,
      include: { author: { select: { id: true, firstName: true, lastName: true, email: true } } },
    });

    if (process.env.GOOGLE_CALENDAR_ENABLED === 'true') {
      try {
        console.log(
          `[GoogleCalendar] Update event (eventId=${updatedEvent.id}, googleEventId=${updatedEvent.googleCalendarEventId || "null"})`
        );
        const googleEvent: any = {
          summary: updatedEvent.title,
          description: updatedEvent.description,
          start: { dateTime: updatedEvent.startDate, timeZone: undefined },
          end: { dateTime: updatedEvent.endDate, timeZone: undefined },
          location: updatedEvent.location,
        };

        if (updatedEvent.googleCalendarEventId) {
          await googleCalendarService.updateEvent(updatedEvent.googleCalendarEventId, googleEvent);
          console.log(`[GoogleCalendar] Update event OK (sendUpdates=all)`);
        } else {
          const googleData = await googleCalendarService.syncEventWithGoogle(updatedEvent);
          await prisma.event.update({
            where: { id: updatedEvent.id },
            data: {
              googleCalendarEventId: googleData.googleEventId,
              googleCalendarLink: googleData.googleCalendarLink,
            },
          });
          updatedEvent.googleCalendarEventId = googleData.googleEventId;
          updatedEvent.googleCalendarLink = googleData.googleCalendarLink;
          console.log(`[GoogleCalendar] Created + linked Google event OK (sendUpdates=all)`);
        }
      } catch (e) {
        console.error("Failed to update Google Calendar event:", e);
      }
    }

    return updatedEvent;
  }

  static async deleteEvent(eventId: string): Promise<void> {
    const existing = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true, googleCalendarEventId: true } });
    if (!existing) return;

    if (process.env.GOOGLE_CALENDAR_ENABLED === 'true' && existing.googleCalendarEventId) {
      try {
        console.log(
          `[GoogleCalendar] Delete event (eventId=${existing.id}, googleEventId=${existing.googleCalendarEventId})`
        );
        await googleCalendarService.deleteEvent(existing.googleCalendarEventId);
        console.log(`[GoogleCalendar] Delete event OK (sendUpdates=all)`);
      } catch (e) {
        console.error("Failed to delete Google Calendar event:", e);
      }
    }

    await prisma.event.update({ where: { id: eventId }, data: { isActive: false } });
  }

  static async removeGuests(eventId: string, emails: string[]): Promise<{ deletedCount: number }> {
    const norm = (e: any) => String(e || "").trim().toLowerCase();
    const list = Array.from(new Set((emails || []).map(norm).filter(Boolean)));
    if (!list.length) return { deletedCount: 0 };

    const ev = await prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, googleCalendarEventId: true },
    });
    if (!ev) throw new Error("Event not found");

    const del = await prisma.eventGuest.deleteMany({
      where: { eventId, email: { in: list } },
    });

    // Re-sync attendees after deletion
    if (process.env.GOOGLE_CALENDAR_ENABLED === "true" && ev.googleCalendarEventId) {
      try {
        console.log(
          `[GoogleCalendar] Re-sync attendees after delete (eventId=${eventId}, googleEventId=${ev.googleCalendarEventId})`
        );
        const allGuests = await prisma.eventGuest.findMany({
          where: { eventId },
          select: { email: true, name: true },
          orderBy: { createdAt: "asc" },
        });
        console.log(`[GoogleCalendar] Attendees count=${allGuests.length}`);
        await googleCalendarService.updateEventAttendees(
          ev.googleCalendarEventId,
          allGuests.map((g) => ({ email: g.email, name: g.name }))
        );
        console.log(`[GoogleCalendar] Attendees sync OK`);
      } catch (e) {
        console.error("Failed to sync Google Calendar attendees after delete:", e);
      }
    }

    return { deletedCount: del.count };
  }

  /**
   * Add guests to an event
   */
  static async addGuests(eventId: string, guests: GuestData[]): Promise<any> {
    try {
      const invalidSalutation = guests.find((guest) => !["mr", "mrs"].includes(String(guest.salutation || "").trim().toLowerCase()));
      if (invalidSalutation) throw new Error(`Choose Mr or Mrs for ${invalidSalutation.name || invalidSalutation.email}`);
      const event = await prisma.event.findUnique({
        where: { id: eventId },
      });

      if (!event) {
        throw new Error('Event not found');
      }

      const normEmail = (e: any) => String(e || "").trim().toLowerCase();
      const incoming = (guests || [])
        .map((g) => ({ ...g, email: normEmail(g.email) }))
        .filter((g) => g.email && g.name);
      const deduped: GuestData[] = [];
      const seen = new Set<string>();
      for (const g of incoming) {
        if (seen.has(g.email)) continue;
        seen.add(g.email);
        deduped.push(g);
      }

      const existing = await prisma.eventGuest.findMany({
        where: { eventId, email: { in: deduped.map((g) => g.email) } },
        select: { email: true },
      });
      const existingSet = new Set(existing.map((r) => normEmail(r.email)));
      const toCreate = deduped.filter((g) => !existingSet.has(g.email));

      const skippedExisting = deduped.length - toCreate.length;
      if (skippedExisting > 0) {
        console.log(`[EventGuests] Skipping existing guests: ${skippedExisting}`);
      }

      const createdResults = await Promise.all(toCreate.map(async (guest) => {
        const invitationToken = crypto.randomBytes(32).toString('hex');
        try {
          const created = await prisma.eventGuest.create({
            data: {
              eventId,
              email: guest.email,
              name: guest.name,
              salutation: guest.salutation,
              phone: guest.phone,
              company: guest.company,
              title: guest.title,
              invitationToken,
              dietaryRequirements: guest.dietaryRequirements,
              accessibilityNeeds: guest.accessibilityNeeds,
              emergencyContact: guest.emergencyContact,
              emergencyPhone: guest.emergencyPhone,
            },
          });
          return created;
        } catch (e: any) {
          // Defensive: still skip duplicates if a race happens.
          if (e?.code === "P2002") {
            console.log(`[EventGuests] Duplicate skipped at create: ${guest.email}`);
            return null;
          }
          throw e;
        }
      }));
      const guestRecords = createdResults.filter((guest): guest is NonNullable<typeof guest> => guest !== null);
      const delivery = guestRecords.map((guest) => ({ guestId: guest.id, email: guest.email, status: "QUEUED" as const }));

      // Persist the guests first; SMTP can take tens of seconds. Run announcements
      // after the API response so the organizer can continue working immediately.
      if (guestRecords.length) {
        setImmediate(() => {
          void this.sendAnnouncementEmails(guestRecords, event).catch((error) => {
            console.error(`[EventGuests] Background announcement batch failed for event ${eventId}:`, error);
          });
        });
      }

      // Sync attendees to Google Calendar (if event is already linked)
      if (process.env.GOOGLE_CALENDAR_ENABLED === 'true' && event.googleCalendarEventId) {
        try {
          console.log(
            `[GoogleCalendar] Sync attendees (eventId=${eventId}, googleEventId=${event.googleCalendarEventId})`
          );
          const allGuests = await prisma.eventGuest.findMany({
            where: { eventId },
            select: { email: true, name: true },
            orderBy: { createdAt: 'asc' },
          });
          console.log(`[GoogleCalendar] Attendees count=${allGuests.length}`);
          await googleCalendarService.updateEventAttendees(
            event.googleCalendarEventId,
            allGuests.map((g) => ({ email: g.email, name: g.name }))
          );
          console.log(`[GoogleCalendar] Attendees sync OK`);
        } catch (e) {
          console.error("Failed to sync Google Calendar attendees:", e);
        }
      }

      // Return created records (callers can compute effective/skipped from request vs result if needed)
      return { guests: guestRecords, skippedExisting, delivery };
    } catch (error) {
      console.error('Error adding guests:', error);
      throw error;
    }
  }

  /** Send invitations for guests already on an event, or all guests when no ids are supplied. */
  static async resendInvitations(eventId: string, guestIds?: string[], emails?: string[]): Promise<any> {
    const event = await prisma.event.findUnique({ where: { id: eventId } });
    if (!event) throw new Error("Event not found");

    const normalizedEmails = (emails || []).map((e) => String(e || "").trim().toLowerCase()).filter(Boolean);
    const guests = await prisma.eventGuest.findMany({
      where: {
        eventId,
        ...(guestIds?.length ? { id: { in: guestIds } } : {}),
        ...(normalizedEmails.length ? { email: { in: normalizedEmails } } : {}),
      },
      orderBy: { createdAt: "asc" },
    });
    if (!guests.length) throw new Error("No matching guests found");

    return { guests, delivery: await this.sendInvitationEmails(event, guests) };
  }

  /** Send official RSVP invitations to guests who have not received one successfully. */
  static async sendOfficialInvitations(eventId: string): Promise<any> {
    const event = await prisma.event.findUnique({ where: { id: eventId } });
    if (!event) throw new Error("Event not found");

    const guests = await prisma.eventGuest.findMany({
      where: { eventId, invitationSentAt: null, deliveryStatus: { not: "SENDING" } },
      orderBy: { createdAt: "asc" },
    });

    return { guests, delivery: await this.sendInvitationEmails(event, guests, true) };
  }

  /** Retry failed or pending Save the Date announcements for selected guests. */
  static async resendAnnouncements(eventId: string, guestIds?: string[]): Promise<any> {
    const guests = await prisma.eventGuest.findMany({
      where: {
        eventId,
        announcementSentAt: null,
        announcementDeliveryStatus: { in: ["PENDING", "FAILED"] },
        ...(guestIds?.length ? { id: { in: guestIds } } : {}),
      },
      orderBy: { createdAt: "asc" },
    });
    if (!guests.length) throw new Error("No pending announcements found");
    return { guests, delivery: await this.sendAnnouncementEmails(guests) };
  }

  private static async sendAnnouncementEmails(guests: any[], eventContext?: any) {
    const results: Array<{ guestId: string; email: string; status: "SENT" | "FAILED"; error?: string }> = [];
    await Promise.all(guests.map(async (guest) => {
      const claim = await prisma.eventGuest.updateMany({
        where: { id: guest.id, announcementSentAt: null, announcementDeliveryStatus: { not: "SENDING" } },
        data: { announcementDeliveryStatus: "SENDING", announcementDeliveryError: null },
      });
      if (!claim.count) return;

      try {
        const event = eventContext || guest.event || await prisma.event.findUnique({ where: { id: guest.eventId } });
        if (!event) throw new Error("Event not found");
        await EmailNotificationService.sendEventAnnouncementEmail({
          guestName: guest.name,
          guestSalutation: guest.salutation,
          guestEmail: guest.email,
          eventTitle: event.title,
        });
        await prisma.eventGuest.update({
          where: { id: guest.id },
          data: { announcementSentAt: new Date(), announcementDeliveryStatus: "ACCEPTED", announcementDeliveryError: null },
        });
        results.push({ guestId: guest.id, email: guest.email, status: "SENT" });
      } catch (emailError: any) {
        const message = emailError?.message || "Announcement email failed";
        await prisma.eventGuest.update({
          where: { id: guest.id },
          data: { announcementDeliveryStatus: "FAILED", announcementDeliveryError: message },
        }).catch((updateError) => console.error(`Failed to record announcement status for ${guest.email}:`, updateError));
        results.push({ guestId: guest.id, email: guest.email, status: "FAILED", error: message });
      }
    }));
    return results.sort((a, b) => a.email.localeCompare(b.email));
  }

  private static async sendInvitationEmails(event: any, guests: any[], onlyUnsent = false) {
    const results: Array<{ guestId: string; email: string; status: "SENT" | "FAILED"; error?: string }> = [];
    // Send independently so one provider failure cannot prevent the remaining recipients.
    await Promise.all(guests.map(async (guest) => {
      const claim = await prisma.eventGuest.updateMany({
        where: {
          id: guest.id,
          deliveryStatus: { not: "SENDING" },
          ...(onlyUnsent ? { invitationSentAt: null } : {}),
        },
        data: { deliveryStatus: "SENDING", deliveryError: null },
      });
      if (!claim.count) return;
      try {
        await EmailNotificationService.sendEventInvitationEmail({
          guestName: guest.name,
          guestSalutation: guest.salutation,
          guestEmail: guest.email,
          eventTitle: event.title,
          eventDate: event.startDate,
          eventLocation: event.location,
          invitationToken: guest.invitationToken,
          rsvpDeadline: event.rsvpDeadline,
        });
        await prisma.eventGuest.update({
          where: { id: guest.id },
          data: { invitationSentAt: new Date(), deliveryStatus: "ACCEPTED", deliveryError: null },
        });
        results.push({ guestId: guest.id, email: guest.email, status: "SENT" });
      } catch (emailError: any) {
        console.error(`Failed to send invitation to ${guest.email}:`, emailError);
        await prisma.eventGuest.update({
          where: { id: guest.id },
          data: { deliveryStatus: "FAILED", deliveryError: emailError?.message || "Email delivery failed" },
        }).catch((updateError) => console.error(`Failed to record delivery status for ${guest.email}:`, updateError));
        results.push({
          guestId: guest.id,
          email: guest.email,
          status: "FAILED",
          error: emailError?.message || "Email delivery failed",
        });
      }
    }));
    return results.sort((a, b) => a.email.localeCompare(b.email));
  }

  /**
   * Handle RSVP response
   */
  static async handleRSVP(invitationToken: string, rsvpStatus: 'ACCEPTED' | 'DECLINED' | 'MAYBE', notes?: string): Promise<any> {
    try {
      const guest = await prisma.eventGuest.findUnique({
        where: { invitationToken },
        include: {
          event: {
            include: {
              author: {
                select: {
                  firstName: true,
                  lastName: true,
                  email: true,
                },
              },
            },
          },
        },
      });

      if (!guest) {
        throw new Error('Invalid invitation token');
      }

      // Check if RSVP deadline has passed
      if (guest.event.rsvpDeadline && new Date() > guest.event.rsvpDeadline) {
        throw new Error('RSVP deadline has passed');
      }

      // Update guest RSVP status
      const updatedGuest = await prisma.eventGuest.update({
        where: { id: guest.id },
        data: {
          rsvpStatus,
          rsvpRespondedAt: new Date(),
          rsvpNotes: notes,
        },
        include: {
          event: true,
        },
      });

      // Notify event organizer
      try {
        await EmailNotificationService.sendRSVPNotificationEmail({
          organizerName: `${guest.event.author.firstName} ${guest.event.author.lastName}`,
          organizerEmail: guest.event.author.email,
          guestName: guest.name,
          eventTitle: guest.event.title,
          rsvpStatus,
          rsvpNotes: notes,
        });
      } catch (emailError) {
        console.error('Failed to send RSVP notification:', emailError);
      }

      // Sync RSVP to Google Calendar attendee (if linked)
      if (process.env.GOOGLE_CALENDAR_ENABLED === 'true' && guest.event.googleCalendarEventId) {
        try {
          console.log(
            `[GoogleCalendar] Sync RSVP (googleEventId=${guest.event.googleCalendarEventId}, email=${guest.email}, status=${rsvpStatus})`
          );
          const map: any = { ACCEPTED: 'accepted', DECLINED: 'declined', MAYBE: 'tentative' };
          await googleCalendarService.updateAttendeeResponse(
            guest.event.googleCalendarEventId,
            guest.email,
            map[rsvpStatus] || 'needsAction'
          );
          console.log(`[GoogleCalendar] RSVP sync OK`);
        } catch (e) {
          console.error("Failed to sync RSVP to Google Calendar:", e);
        }
      }

      return updatedGuest;
    } catch (error) {
      console.error('Error handling RSVP:', error);
      throw error;
    }
  }

  static async getPublicRSVPDetails(invitationToken: string): Promise<any> {
    const guest = await prisma.eventGuest.findUnique({
      where: { invitationToken },
      select: {
        id: true, name: true, salutation: true, email: true, phone: true, company: true,
        dietaryRequirements: true, accessibilityNeeds: true, rsvpStatus: true, anniversaryVideoUrl: true, videoConsentAt: true,
        event: { select: { title: true, startDate: true, endDate: true, location: true, rsvpDeadline: true } },
      },
    });
    if (!guest) throw new Error('Invalid invitation token');
    return guest;
  }

  static async submitPublicRegistration(invitationToken: string, data: any, video?: Express.Multer.File): Promise<any> {
    const existing = await prisma.eventGuest.findUnique({ where: { invitationToken }, select: { id: true, event: { select: { rsvpDeadline: true } } } });
    if (!existing) throw new Error('Invalid invitation token');
    if (existing.event.rsvpDeadline && new Date() > existing.event.rsvpDeadline) throw new Error('Registration deadline has passed');
    if (video && data.videoConsent !== true && data.videoConsent !== 'true') throw new Error('Video consent is required when uploading a video');
    if (!String(data.name || '').trim() || !String(data.company || '').trim() || !String(data.email || '').trim() || !String(data.phone || '').trim()) {
      throw new Error('Full name, organisation, email address and mobile number are required');
    }

    let videoUrl: string | undefined;
    if (video) {
      const { remoteUploadService } = await import('./RemoteUploadService');
      const uploaded = await remoteUploadService.uploadFiles(video, 'event-anniversary-videos');
      if (!uploaded.success || !uploaded.files?.[0]?.url) throw new Error(uploaded.error || 'Video upload failed');
      videoUrl = uploaded.files[0].url;
    }

    await this.handleRSVP(invitationToken, 'ACCEPTED', String(data.videoMessage || '').trim() || undefined);

    return prisma.eventGuest.update({
      where: { id: existing.id },
      data: {
        name: String(data.name || '').trim(), email: String(data.email || '').trim().toLowerCase(),
        phone: String(data.phone || '').trim() || null, company: String(data.company || '').trim() || null,
        dietaryRequirements: String(data.dietaryRequirements || '').trim() || null,
        accessibilityNeeds: String(data.accessibilityNeeds || '').trim() || null,
        ...(videoUrl ? { anniversaryVideoUrl: videoUrl, videoConsentAt: new Date() } : {}),
      },
      select: { id: true, rsvpStatus: true, rsvpRespondedAt: true, anniversaryVideoUrl: true },
    });
  }

  static async uploadPublicRegistrationVideo(invitationToken: string, data: any, video?: Express.Multer.File): Promise<any> {
    if (!video) throw new Error('Choose a video to upload');
    const guest = await prisma.eventGuest.findUnique({
      where: { invitationToken },
      select: { id: true, event: { select: { rsvpDeadline: true } } },
    });
    if (!guest) throw new Error('Invalid invitation token');
    if (guest.event.rsvpDeadline && new Date() > guest.event.rsvpDeadline) throw new Error('Registration deadline has passed');
    if (data.videoConsent !== true && data.videoConsent !== 'true') throw new Error('Video consent is required when uploading a video');

    const { remoteUploadService } = await import('./RemoteUploadService');
    const uploaded = await remoteUploadService.uploadFiles(video, 'event-anniversary-videos');
    const videoUrl = uploaded.files?.[0]?.url;
    if (!uploaded.success || !videoUrl) throw new Error(uploaded.error || 'Video upload failed');

    return prisma.eventGuest.update({
      where: { id: guest.id },
      data: { anniversaryVideoUrl: videoUrl, videoConsentAt: new Date() },
      select: { id: true, anniversaryVideoUrl: true, videoConsentAt: true },
    });
  }

  /**
   * One-way sync: pull RSVP responses from Google Calendar and update EventGuest.rsvpStatus.
   * This is what makes "clicked Yes/No in Google invite email" reflect in the Arcus event guest list.
   */
  static async syncRsvpsFromGoogle(eventId: string): Promise<{
    updated: number;
    skippedNoGoogleLink: boolean;
    unmatched: number;
  }> {
    const ev = await prisma.event.findUnique({
      where: { id: eventId },
      select: { id: true, googleCalendarEventId: true },
    });
    if (!ev) throw new Error("Event not found");

    if (!process.env.GOOGLE_CALENDAR_ENABLED || process.env.GOOGLE_CALENDAR_ENABLED !== "true") {
      return { updated: 0, skippedNoGoogleLink: true, unmatched: 0 };
    }
    if (!ev.googleCalendarEventId) {
      return { updated: 0, skippedNoGoogleLink: true, unmatched: 0 };
    }

    console.log(`[GoogleCalendar] Pull RSVP statuses (eventId=${eventId}, googleEventId=${ev.googleCalendarEventId})`);
    const rsvps = await googleCalendarService.getEventRSVPs(ev.googleCalendarEventId);
    if (!Array.isArray(rsvps) || rsvps.length === 0) {
      return { updated: 0, skippedNoGoogleLink: false, unmatched: 0 };
    }

    const mapToLocal: Record<string, 'ACCEPTED' | 'DECLINED' | 'MAYBE'> = {
      accepted: "ACCEPTED",
      declined: "DECLINED",
      tentative: "MAYBE",
      needsAction: "MAYBE",
    };

    let updated = 0;
    let unmatched = 0;

    for (const r of rsvps) {
      const email = String(r?.attendeeEmail || "").trim().toLowerCase();
      const status = mapToLocal[String(r?.responseStatus || "").trim()] || null;
      if (!email || !status) continue;

      const exists = await prisma.eventGuest.findFirst({
        where: { eventId, email },
        select: { id: true, rsvpStatus: true },
      });
      if (!exists) {
        unmatched += 1;
        continue;
      }
      if (exists.rsvpStatus === status) continue;

      await prisma.eventGuest.update({
        where: { id: exists.id },
        data: {
          rsvpStatus: status,
          rsvpRespondedAt: new Date(),
        },
      });
      updated += 1;
    }

    console.log(`[GoogleCalendar] Pull RSVP sync complete: updated=${updated} unmatched=${unmatched}`);
    return { updated, skippedNoGoogleLink: false, unmatched };
  }

  /**
   * Add budget items to an event
   */
  static async addBudgetItems(eventId: string, budgetItems: BudgetItemData[]): Promise<any> {
    try {
      const budgetItemRecords = await Promise.all(
        budgetItems.map((item) =>
          prisma.eventBudgetItem.create({
            data: {
              eventId,
              category: item.category,
              itemName: item.itemName,
              description: item.description,
              estimatedCost: new Decimal(item.estimatedCost),
              quantity: item.quantity || 1,
              unit: item.unit,
              vendor: item.vendor,
              vendorContact: item.vendorContact,
              notes: item.notes,
            },
          })
        )
      );

      // Update event budget status
      await prisma.event.update({
        where: { id: eventId },
        data: {
          budgetStatus: 'SUBMITTED',
          status: 'BUDGET_PENDING',
        },
      });

      return budgetItemRecords;
    } catch (error) {
      console.error('Error adding budget items:', error);
      throw error;
    }
  }

  /**
   * Approve event budget
   */
  static async approveBudget(eventId: string, approverId: string, approvedBudget: number, notes?: string): Promise<any> {
    try {
      // First check if event exists and budget is in SUBMITTED status
      const existingEvent = await prisma.event.findUnique({
        where: { id: eventId }
      });

      if (!existingEvent) {
        throw new Error('Event not found');
      }

      if (existingEvent.budgetStatus !== 'SUBMITTED') {
        throw new Error(`Budget cannot be approved. Current budget status: ${existingEvent.budgetStatus}. Budget must be in SUBMITTED status to be approved.`);
      }

      const event = await prisma.event.update({
        where: { id: eventId },
        data: {
          budgetStatus: 'APPROVED',
          status: 'BUDGET_APPROVED',
          approvedBudget: new Decimal(approvedBudget),
          budgetApprovedBy: approverId,
          budgetApprovedAt: new Date(),
        },
        include: {
          author: {
            select: {
              firstName: true,
              lastName: true,
              email: true,
            },
          },
        },
      });

      // Create journal entry for budget allocation
      try {
        await this.createBudgetAllocationJournalEntry(eventId, approvedBudget, approverId);
        console.log(`Budget allocation journal entry created for event: ${eventId}`);
      } catch (journalError) {
        console.error('Error creating budget allocation journal entry:', journalError);
        // Don't fail the budget approval if journal entry fails
      }

      // Notify event organizer
      try {
        await EmailNotificationService.sendBudgetApprovalEmail({
          organizerName: `${event.author.firstName} ${event.author.lastName}`,
          organizerEmail: event.author.email,
          eventTitle: event.title,
          approvedBudget,
          notes,
        });
      } catch (emailError) {
        console.error('Failed to send budget approval notification:', emailError);
      }

      return event;
    } catch (error) {
      console.error('Error approving budget:', error);
      throw error;
    }
  }

  /**
   * Record event expense with journal entry creation
   */
  static async recordExpense(eventId: string, expenseData: any, createdById: string): Promise<any> {
    try {
      // Get event details for context
      const event = await prisma.event.findUnique({
        where: { id: eventId },
        include: { author: true }
      });

      if (!event) {
        throw new Error('Event not found');
      }

      // Validate that budget is approved before recording expenses
      if (event.budgetStatus !== 'APPROVED') {
        throw new Error('Event budget must be approved before recording expenses. Current budget status: ' + event.budgetStatus);
      }

      // Calculate VAT if taxable
      const isTaxable = expenseData.isTaxable || false;
      const vatAmount = VATService.isVATEligible(Number(expenseData.amount), isTaxable)
        ? VATService.calculateVAT(Number(expenseData.amount))
        : 0;
      const totalAmount = Number(expenseData.amount) + vatAmount;

      // Create the event expense record
      const expense = await prisma.eventExpense.create({
        data: {
          eventId,
          budgetItemId: expenseData.budgetItemId,
          description: expenseData.description,
          amount: new Decimal(expenseData.amount),
          category: expenseData.category,
          vendor: expenseData.vendor || null, // Optional vendor name for display
          paymentMethod: expenseData.paymentMethod,
          paymentDate: expenseData.paymentDate ? new Date(expenseData.paymentDate) : null,
          isReimbursable: expenseData.isReimbursable || true,
          status: 'PENDING', // Will be updated after journal entry creation
        },
      });

      // Create journal entry for accounting integration
      try {
        // Validate vendorId is provided
        if (!expenseData.vendorId) {
          throw new Error('vendorId is required for expense recording');
        }

        // Map event expense category to expense category ID
        const expenseCategoryId = await this.getExpenseCategoryId(expenseData.category);
        
        // Get currency ID (default to USD if not specified)
        const currencyId = expenseData.currencyId || await this.getDefaultCurrencyId();

        // Get category name for journal entry (it expects categoryName, not categoryId)
        const expenseCategory = await prisma.expenseCategory.findUnique({
          where: { id: expenseCategoryId }
        });
        const categoryName = expenseCategory?.name || expenseData.category;

        // Normalize payment method: convert common variations to standard values
        let normalizedPaymentMethod = expenseData.paymentMethod || 'BANK';
        if (normalizedPaymentMethod === 'BANK_TRANSFER' || normalizedPaymentMethod === 'BANK_TRANSFER') {
          normalizedPaymentMethod = 'BANK';
        } else if (normalizedPaymentMethod === 'CASH_PAYMENT' || normalizedPaymentMethod === 'CASH') {
          normalizedPaymentMethod = 'CASH';
        } else if (normalizedPaymentMethod === 'CREDIT' || normalizedPaymentMethod === 'ON_CREDIT' || normalizedPaymentMethod === 'ACCOUNTS_PAYABLE') {
          normalizedPaymentMethod = 'CREDIT';
        }
        // Ensure it's one of the valid values
        if (!['BANK', 'CASH', 'CREDIT'].includes(normalizedPaymentMethod)) {
          normalizedPaymentMethod = 'BANK'; // Default to BANK if invalid
        }

        const journalEntryParams: CreateExpenseJournalEntryParams = {
          vendorId: expenseData.vendorId,
          categoryName: categoryName,
          amount: Number(expenseData.amount),
          vatAmount,
          totalAmount,
          currencyId,
          transactionDate: expenseData.paymentDate ? new Date(expenseData.paymentDate) : new Date(),
          description: `Event Expense: ${expenseData.description} (Event: ${event.title})`,
          receiptNumber: expenseData.receiptNumber,
          isTaxable,
          paymentMethod: normalizedPaymentMethod as "CASH" | "BANK" | "CREDIT",
          createdById
        };

        const journalEntryResult = await JournalEntryService.createExpenseJournalEntry(journalEntryParams);

        // Update expense with journal entry reference and status
        const updatedExpense = await prisma.eventExpense.update({
          where: { id: expense.id },
          data: {
            status: 'APPROVED', // Mark as approved since journal entry was created
          },
        });

        console.log(`Journal entry created for event expense: ${journalEntryResult.journalEntry.referenceNumber}`);
        
        return updatedExpense;
      } catch (journalError) {
        console.error('Error creating journal entry for event expense:', journalError);
        // Update expense status to indicate journal entry failed
        await prisma.eventExpense.update({
          where: { id: expense.id },
          data: { status: 'REJECTED' }
        });
        throw new Error(`Expense recorded but journal entry failed: ${journalError.message}`);
      }
    } catch (error) {
      console.error('Error recording expense:', error);
      throw error;
    }
  }

  /**
   * Check in guest to event
   */
  static async checkInGuest(eventId: string, guestId: string, checkedInBy: string, notes?: string): Promise<any> {
    try {
      const checkIn = await prisma.eventCheckIn.create({
        data: {
          eventId,
          guestId,
          checkedInBy,
          notes,
        },
      });

      // Update guest check-in status
      await prisma.eventGuest.update({
        where: { id: guestId },
        data: {
          checkedIn: true,
          checkedInAt: new Date(),
          checkedInBy,
        },
      });

      return checkIn;
    } catch (error) {
      console.error('Error checking in guest:', error);
      throw error;
    }
  }

  /**
   * Submit event feedback
   */
  static async submitFeedback(eventId: string, feedbackData: any, guestId?: string): Promise<any> {
    try {
      const feedback = await prisma.eventFeedback.create({
        data: {
          eventId,
          // guestId is not set - feedback is not linked to guests
          rating: feedbackData.rating,
          overallSatisfaction: feedbackData.overallSatisfaction,
          contentQuality: feedbackData.contentQuality,
          venueQuality: feedbackData.venueQuality,
          foodQuality: feedbackData.foodQuality,
          organization: feedbackData.organization,
          positiveAspects: feedbackData.positiveAspects,
          areasForImprovement: feedbackData.areasForImprovement,
          suggestions: feedbackData.suggestions,
          wouldAttendAgain: feedbackData.wouldAttendAgain,
          wouldRecommend: feedbackData.wouldRecommend,
          additionalComments: feedbackData.additionalComments,
          anonymous: feedbackData.anonymous || false,
        },
        select: {
          id: true,
          eventId: true,
          rating: true,
          overallSatisfaction: true,
          contentQuality: true,
          venueQuality: true,
          foodQuality: true,
          organization: true,
          positiveAspects: true,
          areasForImprovement: true,
          suggestions: true,
          wouldAttendAgain: true,
          wouldRecommend: true,
          additionalComments: true,
          anonymous: true,
          createdAt: true,
          updatedAt: true
          // guestId is excluded
        }
      });

      return feedback;
    } catch (error) {
      console.error('Error submitting feedback:', error);
      throw error;
    }
  }

  /**
   * Generate event report
   */
  static async generateEventReport(eventId: string, reportType: string, generatedBy: string): Promise<any> {
    try {
      const event = await prisma.event.findUnique({
        where: { id: eventId },
        include: {
          guests: true,
          feedback: true,
          expenses: true,
          budgetItems: true,
          checkIns: true,
        },
      });

      if (!event) {
        throw new Error('Event not found');
      }

      // Calculate metrics
      const totalAttendees = event.checkIns.length;
      const totalGuests = event.guests.length;
      const rsvpRate = totalGuests > 0 ? (event.guests.filter(g => g.rsvpStatus === 'ACCEPTED').length / totalGuests) * 100 : 0;
      const checkInRate = totalGuests > 0 ? (totalAttendees / totalGuests) * 100 : 0;
      
      const averageRating = event.feedback.length > 0 
        ? event.feedback.reduce((sum, f) => sum + f.overallSatisfaction, 0) / event.feedback.length 
        : 0;

      const totalBudget = event.approvedBudget || event.estimatedBudget || 0;
      const totalExpenses = event.expenses.reduce((sum, e) => sum + Number(e.amount), 0);
      const budgetVariance = Number(totalBudget) - totalExpenses;
      const costPerAttendee = totalAttendees > 0 ? totalExpenses / totalAttendees : 0;

      const report = await prisma.eventReport.create({
        data: {
          eventId,
          reportType,
          generatedBy,
          totalAttendees,
          rsvpRate: new Decimal(rsvpRate),
          checkInRate: new Decimal(checkInRate),
          averageRating: new Decimal(averageRating),
          totalBudget: new Decimal(totalBudget),
          totalExpenses: new Decimal(totalExpenses),
          budgetVariance: new Decimal(budgetVariance),
          costPerAttendee: new Decimal(costPerAttendee),
          summary: `Event report for ${event.title}`,
          keyMetrics: {
            totalGuests,
            totalAttendees,
            rsvpRate,
            checkInRate,
            averageRating,
            totalBudget,
            totalExpenses,
            budgetVariance,
            costPerAttendee,
          },
          recommendations: this.generateRecommendations(event, {
            rsvpRate,
            checkInRate,
            averageRating,
            budgetVariance,
          }),
        },
        select: {
          id: true,
          eventId: true,
          reportType: true,
          generatedBy: true,
          generatedAt: true,
          totalAttendees: true,
          rsvpRate: true,
          checkInRate: true,
          averageRating: true,
          totalBudget: true,
          totalExpenses: true,
          budgetVariance: true,
          costPerAttendee: true,
          summary: true,
          keyMetrics: true,
          recommendations: true,
          reportData: true,
          createdAt: true,
          updatedAt: true
          // pdfPath and excelPath are excluded
        }
      });

      return report;
    } catch (error) {
      console.error('Error generating event report:', error);
      throw error;
    }
  }

  /**
   * Get expense category ID by category name
   */
  private static async getExpenseCategoryId(categoryName: string): Promise<string> {
    try {
      // Map event categories to expense categories
      const categoryMapping: { [key: string]: string } = {
        'VENUE': 'Venue & Facilities',
        'CATERING': 'Food & Beverage',
        'DECORATIONS': 'Marketing & Promotions',
        'ENTERTAINMENT': 'Entertainment',
        'TRANSPORT': 'Travel & Transportation',
        'MARKETING': 'Marketing & Promotions',
        'TECHNOLOGY': 'Technology & Equipment',
        'STAFFING': 'Professional Services',
        'SECURITY': 'Security & Safety',
        'CLEANING': 'Maintenance & Cleaning',
        'INSURANCE': 'Insurance',
        'UTILITIES': 'Utilities',
        'OTHER': 'Other Expenses'
      };

      const mappedCategory = categoryMapping[categoryName] || 'Other Expenses';

      // Find or create expense category
      let category = await prisma.expenseCategory.findFirst({
        where: { name: mappedCategory }
      });

      if (!category) {
        category = await prisma.expenseCategory.create({
          data: {
            name: mappedCategory,
            description: `Event expense category for ${categoryName}`,
            isActive: true
          }
        });
      }

      return category.id;
    } catch (error) {
      console.error('Error getting expense category ID:', error);
      throw error;
    }
  }


  /**
   * Get default currency ID
   */
  private static async getDefaultCurrencyId(): Promise<string> {
    try {
      // Find USD currency or create it
      let currency = await prisma.currency.findFirst({
        where: { code: 'USD' }
      });

      if (!currency) {
        currency = await prisma.currency.create({
          data: {
            code: 'USD',
            name: 'US Dollar',
            symbol: '$',
            isActive: true
          }
        });
      }

      return currency.id;
    } catch (error) {
      console.error('Error getting default currency ID:', error);
      throw error;
    }
  }

  /**
   * Create journal entry for budget allocation
   */
  private static async createBudgetAllocationJournalEntry(eventId: string, approvedBudget: number, approverId: string): Promise<void> {
    try {
      // Get event details
      const event = await prisma.event.findUnique({
        where: { id: eventId },
        include: { author: true }
      });

      if (!event) {
        throw new Error('Event not found');
      }

      // Get currency ID
      const currencyId = await this.getDefaultCurrencyId();

      // Create journal entry for budget allocation
      const journalEntry = await createJournalEntryWithAuditSequence({
        transactionDate: new Date(),
        referenceNumber: `BUDGET-${eventId}-${Date.now()}`,
        description: `Event Budget Allocation: ${event.title}`,
        totalAmount: new Decimal(approvedBudget),
        currencyId,
        status: 'POSTED',
        createdById: approverId,
      });

      // Create journal entry lines for budget allocation
      // 1. Debit Event Budget Account (Asset)
      const eventBudgetAccount = await this.getOrCreateEventBudgetAccount();
      await prisma.journalEntryLine.create({
        data: {
          journalEntryId: journalEntry.id,
          chartOfAccountId: eventBudgetAccount,
          debitAmount: new Decimal(approvedBudget),
          creditAmount: new Decimal(0),
          description: `Event Budget Allocation: ${event.title}`,
          vatAmount: new Decimal(0)
        }
      });

      // 2. Credit Cash/Bank Account (Asset)
      const cashAccount = await this.getOrCreateCashAccount();
      await prisma.journalEntryLine.create({
        data: {
          journalEntryId: journalEntry.id,
          chartOfAccountId: cashAccount,
          debitAmount: new Decimal(0),
          creditAmount: new Decimal(approvedBudget),
          description: `Budget allocation from cash/bank for event: ${event.title}`,
          vatAmount: new Decimal(0)
        }
      });

      console.log(`Budget allocation journal entry created: ${journalEntry.referenceNumber}`);
    } catch (error) {
      console.error('Error creating budget allocation journal entry:', error);
      throw error;
    }
  }

  /**
   * Get or create Event Budget Account
   */
  private static async getOrCreateEventBudgetAccount(): Promise<string> {
    try {
      let account = await prisma.chartOfAccounts.findFirst({
        where: { 
          accountName: 'Event Budget Allocation',
          accountType: 'ASSET'
        }
      });

      if (!account) {
        account = await prisma.chartOfAccounts.create({
          data: {
            accountNo: 'EBA-001',
            accountName: 'Event Budget Allocation',
            accountType: 'ASSET',
            financialStatement: 'BALANCE_SHEET',
            notes: 'Allocated budget for events',
            isActive: true
          }
        });
      }

      return account.id;
    } catch (error) {
      console.error('Error getting or creating event budget account:', error);
      throw error;
    }
  }

  /**
   * Get or create Cash Account
   */
  private static async getOrCreateCashAccount(): Promise<string> {
    try {
      let account = await prisma.chartOfAccounts.findFirst({
        where: { 
          accountName: 'Cash',
          accountType: 'ASSET'
        }
      });

      if (!account) {
        account = await prisma.chartOfAccounts.create({
          data: {
            accountNo: 'CASH-001',
            accountName: 'Cash',
            accountType: 'ASSET',
            financialStatement: 'BALANCE_SHEET',
            notes: 'Cash on hand',
            isActive: true
          }
        });
      }

      return account.id;
    } catch (error) {
      console.error('Error getting or creating cash account:', error);
      throw error;
    }
  }

  /**
   * Generate recommendations based on event metrics
   */
  private static generateRecommendations(event: any, metrics: any): string {
    const recommendations = [];

    if (metrics.rsvpRate < 70) {
      recommendations.push('Consider sending reminder emails to improve RSVP response rate');
    }

    if (metrics.checkInRate < 80) {
      recommendations.push('Implement better check-in process or send event reminders');
    }

    if (metrics.averageRating < 3.5) {
      recommendations.push('Review feedback for areas of improvement in content, venue, or organization');
    }

    if (metrics.budgetVariance < 0) {
      recommendations.push('Review budget planning to avoid overspending in future events');
    }

    if (metrics.costPerAttendee > Number(event.approvedBudget) / event.maxAttendees) {
      recommendations.push('Consider optimizing costs per attendee for better value');
    }

    return recommendations.join('. ') || 'Event performed well across all metrics.';
  }

  /**
   * Get event analytics
   */
  static async getEventAnalytics(eventId: string): Promise<any> {
    try {
      const event = await prisma.event.findUnique({
        where: { id: eventId },
        include: {
          guests: true,
          feedback: true,
          expenses: true,
          budgetItems: true,
          checkIns: true,
        },
      });

      if (!event) {
        throw new Error('Event not found');
      }

      const totalGuests = event.guests.length;
      const acceptedGuests = event.guests.filter(g => g.rsvpStatus === 'ACCEPTED').length;
      const checkedInGuests = event.checkIns.length;
      const feedbackCount = event.feedback.length;

      const rsvpRate = totalGuests > 0 ? (acceptedGuests / totalGuests) * 100 : 0;
      const checkInRate = totalGuests > 0 ? (checkedInGuests / totalGuests) * 100 : 0;
      const feedbackRate = totalGuests > 0 ? (feedbackCount / totalGuests) * 100 : 0;

      const averageRating = event.feedback.length > 0 
        ? event.feedback.reduce((sum, f) => sum + f.overallSatisfaction, 0) / event.feedback.length 
        : 0;

      const totalBudget = Number(event.approvedBudget || event.estimatedBudget || 0);
      const totalExpenses = event.expenses.reduce((sum, e) => sum + Number(e.amount), 0);
      const budgetUtilization = totalBudget > 0 ? (totalExpenses / totalBudget) * 100 : 0;

      return {
        eventId,
        title: event.title,
        totalGuests,
        acceptedGuests,
        checkedInGuests,
        feedbackCount,
        rsvpRate,
        checkInRate,
        feedbackRate,
        averageRating,
        totalBudget,
        totalExpenses,
        budgetUtilization,
        budgetVariance: totalBudget - totalExpenses,
        costPerAttendee: checkedInGuests > 0 ? totalExpenses / checkedInGuests : 0,
      };
    } catch (error) {
      console.error('Error getting event analytics:', error);
      throw error;
    }
  }
}
