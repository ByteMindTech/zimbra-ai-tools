/**
 * OVHcloud email administration through the official `ovhcloud` CLI.
 * Covers what the CLI exposes today: email domains (MX Plan legacy), redirections, and MX Plan service settings.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { fitPage, json, readOnlyAnnotations, respond, responseFormat, text, writeAnnotations, type Deps } from "../util.js";

const domain = z
  .string()
  .regex(/^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i, "Must be a domain name like example.com")
  .describe("Email domain, e.g. example.com");
const serviceName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, "Must be an OVHcloud service name")
  .describe("Service name from the matching list tool");
const redirectionId = z.string().regex(/^\d{1,20}$/, "Redirection IDs are numeric").describe("Redirection ID from ovh_list_redirections");
const address = z.string().regex(/^[^\s@"'-][^\s@"']*@[a-z0-9.-]+\.[a-z]{2,63}$/i, "Must be an email address");

interface EmailDomain {
  domain: string;
  offer?: string;
  status?: string;
  isMXValid?: string;
  isSPFValid?: string;
  creationDate?: string | null;
  linkTo?: string | null;
  migratedMXPlanServiceName?: string | null;
  allowedAccountSize?: number[];
}

interface Redirection {
  id: string;
  from: string;
  to: string;
  localCopy?: boolean;
}

export function registerOvhTools(server: McpServer, deps: Deps): void {
  const { ovh, config } = deps;

  server.registerTool(
    "ovh_list_email_domains",
    {
      title: "List OVHcloud email domains",
      description:
        "List every email domain on the OVHcloud account (via `ovhcloud email-domain list`): offer (redirect-only or MX Plan), status, and whether MX and SPF records are valid.",
      inputSchema: z.strictObject({ response_format: responseFormat }),
      annotations: readOnlyAnnotations()
    },
    async ({ response_format }, ctx) => {
      const domains = ((await ovh.run<EmailDomain[] | null>(["email-domain", "list"], ctx.mcpReq.signal)) ?? []).map(d => ({
        domain: d.domain,
        offer: d.offer,
        status: d.status,
        mx_valid: d.isMXValid,
        spf_valid: d.isSPFValid,
        created: d.creationDate ?? null,
        migrated_to: d.migratedMXPlanServiceName ?? null
      }));
      if (domains.length === 0 && response_format === "markdown") return text("No email domains on this OVHcloud account.");
      return fitPage(domains, response_format, 0, false, items => ({
        data: { domains: items },
        markdown: [
          "# OVHcloud email domains",
          "",
          "| Domain | Offer | Status | MX | SPF |",
          "|---|---|---|---|---|",
          ...items.map(d => `| ${d.domain} | ${d.offer ?? ""} | ${d.status ?? ""} | ${d.mx_valid ?? ""} | ${d.spf_valid ?? ""} |`)
        ].join("\n")
      }));
    }
  );

  server.registerTool(
    "ovh_get_email_domain",
    {
      title: "Get an OVHcloud email domain",
      description: "Full details of one email domain (`ovhcloud email-domain get`), including allowed mailbox sizes and DNS checks.",
      inputSchema: z.strictObject({ domain, response_format: responseFormat }),
      annotations: readOnlyAnnotations()
    },
    async ({ domain: d, response_format }, ctx) => {
      const info = await ovh.run<EmailDomain>(["email-domain", "get", d], ctx.mcpReq.signal);
      return respond(response_format, { ...info }, () =>
        [
          `# ${info.domain}`,
          `- Offer: ${info.offer ?? "?"} · status ${info.status ?? "?"}`,
          `- MX records: ${info.isMXValid ?? "?"} · SPF: ${info.isSPFValid ?? "?"}`,
          info.creationDate ? `- Created: ${info.creationDate}` : "",
          info.allowedAccountSize?.length
            ? `- Allowed mailbox sizes: ${info.allowedAccountSize.map(b => `${Math.round(b / 1e6)} MB`).join(", ")}`
            : "",
          info.migratedMXPlanServiceName ? `- Migrated to MX Plan service: ${info.migratedMXPlanServiceName}` : ""
        ]
          .filter(Boolean)
          .join("\n")
      );
    }
  );

  server.registerTool(
    "ovh_list_redirections",
    {
      title: "List email redirections",
      description:
        "List the email redirections (aliases/forwards) of a domain (`ovhcloud email-domain redirection list`). Optionally filter by source or destination address.",
      inputSchema: z.strictObject({
        domain,
        contains: z.string().max(320).optional().describe("Only keep redirections whose from/to contains this text"),
        response_format: responseFormat
      }),
      annotations: readOnlyAnnotations()
    },
    async ({ domain: d, contains, response_format }, ctx) => {
      let list = (await ovh.run<Redirection[] | null>(["email-domain", "redirection", "list", d], ctx.mcpReq.signal)) ?? [];
      if (contains) {
        const needle = contains.toLowerCase();
        list = list.filter(r => r.from.toLowerCase().includes(needle) || r.to.toLowerCase().includes(needle));
      }
      if (list.length === 0 && response_format === "markdown") return text(`No redirections on ${d}${contains ? ` matching "${contains}"` : ""}.`);
      return fitPage(list, response_format, 0, false, items => ({
        data: { domain: d, redirections: items },
        markdown: [`# Redirections on ${d}`, "", ...items.map(r => `- ${r.from} → ${r.to} (ID ${r.id})`)].join("\n")
      }));
    }
  );

  server.registerTool(
    "ovh_get_redirection",
    {
      title: "Get an email redirection",
      description: "Details of one redirection (`ovhcloud email-domain redirection get`).",
      inputSchema: z.strictObject({ domain, redirection_id: redirectionId }),
      annotations: readOnlyAnnotations()
    },
    async ({ domain: d, redirection_id }, ctx) => {
      const r = await ovh.run<Record<string, unknown>>(["email-domain", "redirection", "get", d, redirection_id], ctx.mcpReq.signal);
      return json({ ...r });
    }
  );

  server.registerTool(
    "ovh_list_mxplans",
    {
      title: "List MX Plan services",
      description: "List the account's new-generation MX Plan services (`ovhcloud email-mxplan list`). Legacy MX Plan domains appear in ovh_list_email_domains instead.",
      inputSchema: z.strictObject({}),
      annotations: readOnlyAnnotations()
    },
    async (_args, ctx) => {
      const list = (await ovh.run<unknown[] | null>(["email-mxplan", "list"], ctx.mcpReq.signal)) ?? [];
      if (list.length === 0) return text("No new-generation MX Plan services on this account (legacy MX Plan domains are listed by ovh_list_email_domains).");
      return json({ mxplans: list });
    }
  );

  server.registerTool(
    "ovh_get_mxplan",
    {
      title: "Get an MX Plan service",
      description: "Settings of one MX Plan service (`ovhcloud email-mxplan get`): password policy, spam/virus filtering, size limits.",
      inputSchema: z.strictObject({ service_name: serviceName }),
      annotations: readOnlyAnnotations()
    },
    async ({ service_name }, ctx) => {
      const info = await ovh.run<Record<string, unknown>>(["email-mxplan", "get", service_name], ctx.mcpReq.signal);
      return json({ ...info });
    }
  );

  if (config.ovhReadOnly) return;

  server.registerTool(
    "ovh_create_redirection",
    {
      title: "Create an email redirection",
      description:
        "Create a redirection on an OVHcloud email domain (`ovhcloud email-domain redirection create`): mail sent to `from` is forwarded to `to`. Set local_copy to keep a copy in the source mailbox. OVHcloud applies it within a few minutes.",
      inputSchema: z.strictObject({
        domain,
        from: address.describe("Source address on this domain, e.g. sales@example.com"),
        to: address.describe("Destination address (any domain)"),
        local_copy: z.boolean().default(false).describe("Keep a copy in the source mailbox (needs an existing mailbox)")
      }),
      annotations: writeAnnotations({ destructive: false, idempotent: false })
    },
    async ({ domain: d, from, to, local_copy }, ctx) => {
      if (!from.toLowerCase().endsWith(`@${d.toLowerCase()}`)) {
        throw new Error(`The source address must be on ${d} (got ${from}).`);
      }
      const args = ["email-domain", "redirection", "create", d, `--from=${from}`, `--to=${to}`];
      if (local_copy) args.push("--local-copy");
      const res = await ovh.run<Record<string, unknown> | null>(args, ctx.mcpReq.signal);
      return text(`Redirection ${from} → ${to} requested on ${d}${local_copy ? " (with local copy)" : ""}.${res ? `\n${JSON.stringify(res)}` : ""}`);
    }
  );

  server.registerTool(
    "ovh_delete_redirection",
    {
      title: "Delete an email redirection",
      description:
        "Delete one redirection (`ovhcloud email-domain redirection delete`). Mail to that address stops being forwarded. Confirm with the user first; look up the ID with ovh_list_redirections.",
      inputSchema: z.strictObject({ domain, redirection_id: redirectionId }),
      annotations: writeAnnotations({ destructive: true, idempotent: true })
    },
    async ({ domain: d, redirection_id }, ctx) => {
      const res = await ovh.run<Record<string, unknown> | null>(["email-domain", "redirection", "delete", d, redirection_id], ctx.mcpReq.signal);
      return text(`Redirection ${redirection_id} on ${d} deleted.${res ? `\n${JSON.stringify(res)}` : ""}`);
    }
  );

  server.registerTool(
    "ovh_edit_mxplan",
    {
      title: "Edit MX Plan settings",
      description:
        "Change settings of an MX Plan service (`ovhcloud email-mxplan edit`): display name, password policy, lockout, size limits and spam/virus handling. Only the fields you pass change.",
      inputSchema: z.strictObject({
        service_name: serviceName,
        display_name: z.string().max(200).optional(),
        complexity_enabled: z.boolean().optional().describe("Require strong passwords"),
        min_password_length: z.number().int().min(0).max(64).optional(),
        max_password_age: z.number().int().min(0).max(3650).optional().describe("Days before a password expires"),
        min_password_age: z.number().int().min(0).max(3650).optional(),
        lockout_threshold: z.number().int().min(0).max(100).optional().describe("Failed logins before lockout"),
        lockout_duration: z.number().int().min(0).max(10_000).optional().describe("Minutes"),
        lockout_observation_window: z.number().int().min(0).max(10_000).optional().describe("Minutes"),
        max_send_size: z.number().int().min(1).max(200).optional().describe("MB"),
        max_receive_size: z.number().int().min(1).max(200).optional().describe("MB"),
        spam_check_dkim: z.boolean().optional(),
        spam_check_spf: z.boolean().optional(),
        spam_delete_spam: z.boolean().optional(),
        spam_delete_virus: z.boolean().optional(),
        spam_put_in_junk: z.boolean().optional(),
        spam_tag_spam: z.boolean().optional(),
        spam_tag_virus: z.boolean().optional()
      }),
      annotations: writeAnnotations({ destructive: false, idempotent: true })
    },
    async ({ service_name, ...fields }, ctx) => {
      const args = ["email-mxplan", "edit", service_name];
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        args.push(`--${key.replace(/_/g, "-")}=${String(value)}`);
      }
      if (args.length === 3) throw new Error("Pass at least one setting to change.");
      const res = await ovh.run<Record<string, unknown> | null>(args, ctx.mcpReq.signal);
      return text(`MX Plan ${service_name} updated: ${args.slice(3).join(" ")}${res ? `\n${JSON.stringify(res)}` : ""}`);
    }
  );
}
