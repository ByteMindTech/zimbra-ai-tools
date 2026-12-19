import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { contentOf } from "../zimbra/client.js";
import { resolveFolderId } from "../zimbra/helpers.js";
import { oneLine } from "../zimbra/parse.js";
import { fitPage, readOnlyAnnotations, responseFormat, text, untrusted, writeAnnotations, type Deps } from "../util.js";

interface RawContact {
  id: string;
  l?: string;
  fileAsStr?: string;
  _attrs?: Record<string, unknown>;
}

function summarizeContact(c: RawContact) {
  const a = c._attrs ?? {};
  const pick = (k: string) => oneLine(contentOf(a[k]), 300);
  const name = pick("fullName") ?? ([pick("firstName"), pick("lastName")].filter(Boolean).join(" ") || oneLine(c.fileAsStr) || pick("email"));
  return {
    id: c.id,
    folder_id: c.l,
    name: name ?? "(no name)",
    emails: ["email", "email2", "email3"].map(pick).filter((s): s is string => Boolean(s)),
    company: pick("company"),
    job_title: pick("jobTitle"),
    phones: ["mobilePhone", "workPhone", "homePhone"].map(pick).filter((s): s is string => Boolean(s)),
    notes: oneLine(contentOf(a.notes), 2000)
  };
}

export function registerContactTools(server: McpServer, deps: Deps): void {
  const { zimbra, config } = deps;

  server.registerTool(
    "zimbra_search_contacts",
    {
      title: "Search contacts",
      description:
        "Search the address book by name, email, company or any text (Zimbra query syntax; empty query lists everything). Returns names, emails, phones and IDs.",
      inputSchema: z.strictObject({
        query: z.string().max(500).default("").describe("Text to look for, e.g. 'dupont' or 'acme.fr'"),
        limit: z.number().int().min(1).max(100).default(25),
        offset: z.number().int().min(0).default(0),
        response_format: responseFormat
      }),
      annotations: readOnlyAnnotations()
    },
    async ({ query, limit, offset, response_format }, ctx) => {
      const res = await zimbra.request<{ cn?: RawContact[]; more?: boolean }>(
        "SearchRequest",
        "urn:zimbraMail",
        { query: query.trim() ? query : "in:contacts OR in:\"Emailed Contacts\"", types: "contact", sortBy: "nameAsc", limit, offset },
        ctx.mcpReq.signal
      );
      const contacts = (res.cn ?? []).map(summarizeContact);
      if (contacts.length === 0 && response_format === "markdown") {
        return text(`No contacts match "${query}". zimbra_autocomplete_address also searches the shared address book (GAL).`);
      }
      return fitPage(contacts, response_format, offset, Boolean(res.more), (items, page) => ({
        data: { query, contacts: items.map(c => (c.notes ? { ...c, notes: untrusted("contact notes", c.notes) } : c)) },
        markdown: [
          `# Contacts${query ? ` matching "${query}"` : ""}`,
          "",
          ...items.map(c =>
            [
              `- **${c.name}** (ID ${c.id})`,
              c.emails.length ? ` · ${c.emails.join(", ")}` : "",
              c.company ? ` · ${c.company}${c.job_title ? `, ${c.job_title}` : ""}` : "",
              c.phones.length ? ` · ☎ ${c.phones.join(", ")}` : ""
            ].join("")
          ),
          page.has_more ? `\nMore results: call again with offset=${page.next_offset}.` : ""
        ].join("\n")
      }));
    }
  );

  server.registerTool(
    "zimbra_autocomplete_address",
    {
      title: "Autocomplete an address",
      description:
        "Find email addresses that start with a name or address fragment, across personal contacts, recently emailed people and the shared address book (GAL). Use it to resolve 'send this to Marie' into an address.",
      inputSchema: z.strictObject({
        name: z.string().min(1).max(200).describe("Beginning of a name or address, e.g. 'mari'"),
        limit: z.number().int().min(1).max(50).default(10)
      }),
      annotations: readOnlyAnnotations()
    },
    async ({ name, limit }, ctx) => {
      const res = await zimbra.request<{ match?: { email?: string; type?: string; ranking?: number }[] }>(
        "AutoCompleteRequest",
        "urn:zimbraMail",
        { name, includeGal: 1, t: "all" },
        ctx.mcpReq.signal
      );
      const matches = (res.match ?? []).slice(0, limit).filter(m => m.email);
      if (matches.length === 0) return text(`No address matches "${name}".`);
      return text(matches.map(m => `- ${m.email} (${m.type ?? "contact"})`).join("\n"));
    }
  );

  if (config.zimbraReadOnly) return;

  server.registerTool(
    "zimbra_create_contact",
    {
      title: "Create a contact",
      description: "Add a contact to the address book (default folder: Contacts). Give at least a name or an email.",
      inputSchema: z.strictObject({
        first_name: z.string().max(200).optional(),
        last_name: z.string().max(200).optional(),
        email: z.string().max(320).optional(),
        email2: z.string().max(320).optional(),
        company: z.string().max(200).optional(),
        job_title: z.string().max(200).optional(),
        mobile_phone: z.string().max(50).optional(),
        work_phone: z.string().max(50).optional(),
        notes: z.string().max(5000).optional(),
        folder: z.string().default("contacts").describe("Contact folder ID, name or path")
      }),
      annotations: writeAnnotations({ destructive: false, idempotent: false })
    },
    async (args, ctx) => {
      const map: Record<string, string | undefined> = {
        firstName: args.first_name,
        lastName: args.last_name,
        email: args.email,
        email2: args.email2,
        company: args.company,
        jobTitle: args.job_title,
        mobilePhone: args.mobile_phone,
        workPhone: args.work_phone,
        notes: args.notes
      };
      const attrs = Object.entries(map)
        .filter((e): e is [string, string] => Boolean(e[1]))
        .map(([n, v]) => ({ n, _content: v }));
      if (!attrs.some(a => ["firstName", "lastName", "email", "company"].includes(a.n))) {
        throw new Error("Give at least first_name, last_name, email or company.");
      }
      const l = await resolveFolderId(zimbra, args.folder, ctx.mcpReq.signal);
      const res = await zimbra.request<{ cn?: RawContact[] }>("CreateContactRequest", "urn:zimbraMail", { cn: { l, a: attrs } }, ctx.mcpReq.signal);
      const c = res.cn?.[0];
      return text(`Created contact ${c ? summarizeContact(c).name : ""} (ID ${c?.id ?? "unknown"}).`);
    }
  );
}
