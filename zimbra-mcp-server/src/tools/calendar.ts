import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { formatInTz, isoInTz, parseDateTime, zimbraDate, zimbraLocal } from "../time.js";
import { resolveFolderId } from "../zimbra/helpers.js";
import { bareEmail, flattenFolders, oneLine, parseAddress, type RawFolder } from "../zimbra/parse.js";
import { emailList, fitPage, readOnlyAnnotations, responseFormat, text, writeAnnotations, type Deps } from "../util.js";

interface RawAppt {
  id: string;
  invId?: string;
  name?: string;
  loc?: string;
  l?: string;
  dur?: number;
  allDay?: boolean;
  fb?: string;
  ptst?: string;
  fr?: string;
  isOrg?: boolean;
  recur?: boolean;
  or?: { a?: string; d?: string };
  inst?: { s?: number; dur?: number; allDay?: boolean; ridZ?: string; invId?: string }[];
}

const PTST: Record<string, string> = {
  AC: "accepted",
  DE: "declined",
  TE: "tentative",
  NE: "needs response",
  DG: "delegated",
  CO: "completed",
  IN: "in process"
};

const DAY_MS = 86_400_000;

const instanceId = z
  .string()
  .regex(/^\d{8}(T\d{6}Z?)?$/, "instance_id looks like 20261221T090000Z (from zimbra_list_events)")
  .optional();

export function registerCalendarTools(server: McpServer, deps: Deps): void {
  const { zimbra, config } = deps;
  const tz = config.timezone;

  server.registerTool(
    "zimbra_list_events",
    {
      title: "List calendar events",
      description: `List calendar events (recurring ones expanded) between two dates, across all calendars or one.
Dates are ISO 8601; without an offset they are read in ${tz}. Defaults: from today 00:00 for 7 days.
Example: "what's on my agenda next week" -> start='2026-12-21', end='2026-12-28'.`,
      inputSchema: z.strictObject({
        start: z.string().optional().describe("Range start, e.g. '2026-12-21' or '2026-12-21T08:00'"),
        end: z.string().optional().describe("Range end (exclusive). Default: start + 7 days"),
        calendar: z.string().optional().describe("Calendar folder ID, name or path. Default: every calendar"),
        query: z.string().max(500).optional().describe("Optional text filter, e.g. 'standup' or 'loc:Paris'"),
        limit: z.number().int().min(1).max(200).default(50),
        response_format: responseFormat
      }),
      annotations: readOnlyAnnotations()
    },
    async ({ start, end, calendar, query, limit, response_format }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const today = formatInTz(Date.now(), tz, false);
      const startMs = parseDateTime(start ?? today, tz).ms;
      const endMs = end ? parseDateTime(end, tz).ms : startMs + 7 * DAY_MS;
      if (endMs <= startMs) throw new Error("end must be after start.");

      let folderIds: string[];
      if (calendar) {
        folderIds = [await resolveFolderId(zimbra, calendar, signal)];
      } else {
        const res = await zimbra.request<{ folder?: RawFolder[] }>("GetFolderRequest", "urn:zimbraMail", {}, signal);
        folderIds = flattenFolders(res.folder)
          .filter(f => f.view === "appointment")
          .map(f => f.id);
        if (folderIds.length === 0) folderIds = ["10"];
      }
      const scope = folderIds.map(id => `inid:${id}`).join(" OR ");
      const fullQuery = query ? `(${scope}) (${query})` : scope;

      const res = await zimbra.request<{ appt?: RawAppt[] }>(
        "SearchRequest",
        "urn:zimbraMail",
        { types: "appointment", query: fullQuery, calExpandInstStart: startMs, calExpandInstEnd: endMs, limit: 1000, sortBy: "none" },
        signal
      );

      const events = (res.appt ?? [])
        .flatMap(a =>
          (a.inst?.length ? a.inst : [{}]).map(inst => {
            const s = inst.s;
            const allDay = inst.allDay ?? a.allDay ?? false;
            const dur = inst.dur ?? a.dur ?? 0;
            return {
              appointment_id: a.id,
              invite_id: inst.invId ?? a.invId,
              instance_id: a.recur || inst.ridZ ? inst.ridZ : undefined,
              subject: oneLine(a.name) || "(no title)",
              start: s !== undefined ? isoInTz(s, tz) : undefined,
              end: s !== undefined ? isoInTz(s + dur, tz) : undefined,
              start_ms: s,
              all_day: allDay,
              location: oneLine(a.loc) || undefined,
              organizer: a.or?.a ? oneLine(a.or.d ? `${a.or.d} <${a.or.a}>` : a.or.a) : undefined,
              i_am_organizer: a.isOrg ?? false,
              my_status: a.ptst ? (PTST[a.ptst] ?? a.ptst) : undefined,
              free_busy: a.fb,
              calendar_id: a.l,
              notes_preview: oneLine(a.fr, 300) || undefined
            };
          })
        )
        .filter(e => e.start_ms === undefined || e.start_ms < endMs)
        .sort((x, y) => (x.start_ms ?? 0) - (y.start_ms ?? 0));

      const truncated = events.length > limit;
      const page = events.slice(0, limit).map(({ start_ms: _s, ...rest }) => rest);
      if (page.length === 0 && response_format === "markdown") {
        return text(`No events between ${formatInTz(startMs, tz)} and ${formatInTz(endMs, tz)} (${tz}).`);
      }
      return fitPage(page, response_format, 0, truncated, (items, p) => ({
        data: { range: { start: isoInTz(startMs, tz), end: isoInTz(endMs, tz), timezone: tz }, events: items },
        markdown: [
          `# Events ${formatInTz(startMs, tz)} → ${formatInTz(endMs, tz)} (${tz})`,
          "",
          ...items.map(e => {
            const when = e.all_day
              ? `${e.start?.slice(0, 10)} (all day)`
              : `${e.start?.slice(0, 16).replace("T", " ")} – ${e.end?.slice(11, 16)}`;
            return [
              `- **${when}** ${e.subject}`,
              e.location ? ` · 📍 ${e.location}` : "",
              e.organizer && !e.i_am_organizer ? ` · organizer ${e.organizer}` : "",
              e.my_status && !e.i_am_organizer ? ` · ${e.my_status}` : "",
              ` · invite ${e.invite_id ?? "?"}`,
              e.instance_id ? ` · recurring, instance ${e.instance_id}` : ""
            ].join("");
          }),
          p.has_more ? `\nMore events exist: raise limit or narrow the range.` : ""
        ].join("\n")
      }));
    }
  );

  if (config.zimbraReadOnly) return;

  server.registerTool(
    "zimbra_create_event",
    {
      title: "Create a calendar event",
      description: `Create an event in a calendar. When attendees are given, Zimbra emails them an invitation, so confirm with the user first.
Times are ISO 8601; without an offset they are read in ${tz}. For all-day events give dates only (end = last day, inclusive).`,
      inputSchema: z.strictObject({
        subject: z.string().min(1).max(500),
        start: z.string().describe("e.g. '2026-12-22T14:00' or '2026-12-22' for all-day"),
        end: z.string().optional().describe("End time (or last day for all-day). Default: start + duration_minutes"),
        duration_minutes: z.number().int().min(5).max(24 * 60 * 14).default(60),
        all_day: z.boolean().default(false),
        location: z.string().max(500).optional(),
        description: z.string().max(20_000).optional(),
        attendees: emailList.optional().describe("Invitees; they receive an invitation email"),
        calendar: z.string().default("calendar").describe("Calendar folder ID, name or path"),
        show_as: z.enum(["busy", "free", "tentative", "out_of_office"]).default("busy")
      }),
      annotations: writeAnnotations({ destructive: false, idempotent: false })
    },
    async (args, ctx) => {
      const signal = ctx.mcpReq.signal;
      const s = parseDateTime(args.start, tz);
      const allDay = args.all_day || (s.dateOnly && !args.end?.includes("T"));
      let startSpec: Record<string, unknown>;
      let endSpec: Record<string, unknown>;
      let endMs: number;
      if (allDay) {
        const e = args.end ? parseDateTime(args.end, tz) : s;
        if (e.ms < s.ms) throw new Error("end must be on or after start.");
        startSpec = { d: zimbraDate(s.local) };
        endSpec = { d: zimbraDate(e.local) };
        endMs = e.ms;
      } else {
        const e = args.end ? parseDateTime(args.end, tz) : parseDateTime(isoInTz(s.ms + args.duration_minutes * 60_000, tz), tz);
        if (e.ms <= s.ms) throw new Error("end must be after start.");
        startSpec = { d: zimbraLocal(s.local), tz };
        endSpec = { d: zimbraLocal(e.local), tz };
        endMs = e.ms;
      }
      const fb = { busy: "B", free: "F", tentative: "T", out_of_office: "O" }[args.show_as];
      const attendees = (args.attendees ?? []).map(parseAddress);
      const comp: Record<string, unknown> = {
        name: args.subject,
        loc: args.location ?? "",
        allDay: allDay ? 1 : 0,
        fb,
        transp: fb === "F" ? "T" : "O",
        status: "CONF",
        class: "PUB",
        s: startSpec,
        e: endSpec
      };
      if (attendees.length) {
        comp.or = { a: zimbra.email };
        comp.at = attendees.map(a => ({ a: a.a, ...(a.p ? { d: a.p } : {}), role: "REQ", ptst: "NE", rsvp: 1 }));
      }
      const l = await resolveFolderId(zimbra, args.calendar, signal);
      const m: Record<string, unknown> = {
        l,
        su: { _content: args.subject },
        inv: { comp: [comp] },
        e: attendees.map(a => ({ t: "t", a: a.a, ...(a.p ? { p: a.p } : {}) })),
        mp: { ct: "text/plain", content: { _content: args.description ?? "" } }
      };
      const res = await zimbra.request<{ calItemId?: string; invId?: string }>("CreateAppointmentRequest", "urn:zimbraMail", { m }, signal);
      return text(
        `Created "${args.subject}" ${allDay ? `on ${formatInTz(s.ms, tz, false)} (all day)` : `${formatInTz(s.ms, tz)} – ${formatInTz(endMs, tz)} (${tz})`}` +
          `${attendees.length ? `, invitations sent to ${attendees.map(a => a.a).join(", ")}` : ""}. Appointment ID ${res.calItemId ?? "?"}, invite ID ${res.invId ?? "?"}.`
      );
    }
  );

  server.registerTool(
    "zimbra_respond_to_invite",
    {
      title: "Respond to a meeting invitation",
      description:
        "Accept, tentatively accept or decline a meeting invitation, optionally notifying the organizer. Get invite_id (and instance_id for one occurrence of a recurring meeting) from zimbra_list_events. Without instance_id the answer applies to the whole series.",
      inputSchema: z.strictObject({
        invite_id: z.string().min(1),
        instance_id: instanceId.describe("Answer only this occurrence of a recurring meeting (instance_id from zimbra_list_events)"),
        response: z.enum(["accept", "tentative", "decline"]),
        notify_organizer: z.boolean().default(true)
      }),
      annotations: writeAnnotations({ destructive: false, idempotent: true })
    },
    async ({ invite_id, instance_id, response, notify_organizer }, ctx) => {
      const verb = { accept: "ACCEPT", tentative: "TENTATIVE", decline: "DECLINE" }[response];
      const body: Record<string, unknown> = { id: invite_id, compNum: 0, verb, updateOrganizer: notify_organizer ? 1 : 0 };
      if (instance_id) body.exceptId = { d: instance_id };
      await zimbra.request("SendInviteReplyRequest", "urn:zimbraMail", body, ctx.mcpReq.signal);
      return text(
        `Invitation ${invite_id}${instance_id ? ` (occurrence ${instance_id} only)` : ""}: ${response}${notify_organizer ? " (organizer notified)" : ""}.`
      );
    }
  );

  server.registerTool(
    "zimbra_cancel_event",
    {
      title: "Cancel / delete a calendar event",
      description:
        "Delete an event you organize; attendees receive a cancellation email. Use invite_id from zimbra_list_events; for a recurring meeting pass instance_id to cancel one occurrence, or omit it to cancel the WHOLE series. Confirm with the user first.",
      inputSchema: z.strictObject({
        invite_id: z.string().min(1),
        instance_id: instanceId.describe("Cancel only this occurrence of a recurring meeting (instance_id from zimbra_list_events)"),
        message: z.string().max(5000).optional().describe("Optional note included in the cancellation email")
      }),
      annotations: writeAnnotations({ destructive: true, idempotent: false })
    },
    async ({ invite_id, instance_id, message }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const body: Record<string, unknown> = { id: invite_id, comp: 0 };
      if (instance_id) body.inst = { d: instance_id };
      // Load the invite first: only the organizer may cancel, and the attendee list must come from an
      // event the user organizes (never from an invitation someone else controls).
      const invite = await zimbra.request<{
        m?: { inv?: { comp?: { name?: string; isOrg?: boolean; or?: { a?: string }; at?: { a?: string }[] }[] }[] }[];
      }>("GetMsgRequest", "urn:zimbraMail", { m: { id: invite_id } }, signal);
      const comp = invite.m?.[0]?.inv?.[0]?.comp?.[0];
      if (!comp) throw new Error(`${invite_id} is not a calendar invite. Use the invite_id from zimbra_list_events.`);
      const me = bareEmail(zimbra.email);
      const iAmOrganizer = comp.isOrg === true || (me !== undefined && bareEmail(comp.or?.a) === me);
      if (!iAmOrganizer) {
        throw new Error(
          `You are not the organizer of "${oneLine(comp.name) || "this event"}" (organizer: ${oneLine(comp.or?.a) || "unknown"}). ` +
            "Only the organizer can cancel it; use zimbra_respond_to_invite with response='decline' instead."
        );
      }
      let notified: string[] = [];
      if (message) {
        // With a custom message Zimbra mails only the addresses listed in it, so list the attendees explicitly.
        notified = (comp.at ?? []).map(a => a.a).filter((a): a is string => Boolean(a));
        if (notified.length) {
          body.m = {
            e: notified.map(a => ({ t: "t", a })),
            su: { _content: `Cancelled: ${oneLine(comp.name) || "event"}` },
            mp: { ct: "text/plain", content: { _content: message } }
          };
        }
      }
      await zimbra.request("CancelAppointmentRequest", "urn:zimbraMail", body, signal);
      return text(
        `Event ${invite_id}${instance_id ? ` (occurrence ${instance_id} only)` : " (whole series if recurring)"} cancelled` +
          `${notified.length ? `; cancellation with your note sent to ${notified.join(", ")}` : message ? "; it had no attendees, so the note was not sent" : ""}.`
      );
    }
  );
}
