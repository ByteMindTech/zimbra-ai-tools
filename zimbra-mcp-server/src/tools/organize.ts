import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { resolveFolderId } from "../zimbra/helpers.js";
import { flattenFolders, type RawFolder } from "../zimbra/parse.js";
import { fitPage, formatBytes, readOnlyAnnotations, responseFormat, text, writeAnnotations, type Deps } from "../util.js";

const MESSAGE_OPS = {
  mark_read: "read",
  mark_unread: "!read",
  flag: "flag",
  unflag: "!flag",
  move: "move",
  trash: "trash",
  delete: "delete",
  spam: "spam",
  not_spam: "!spam",
  tag: "tag",
  untag: "!tag"
} as const;

const FOLDER_OPS = {
  rename: "rename",
  move: "move",
  mark_all_read: "read",
  trash: "trash",
  empty: "empty",
  delete: "delete"
} as const;

export function registerOrganizeTools(server: McpServer, deps: Deps): void {
  const { zimbra, config } = deps;

  server.registerTool(
    "zimbra_list_folders",
    {
      title: "List folders",
      description:
        "List mailbox folders with ID, path, unread and total counts. Filter by view to get only mail, contact or calendar folders. Use the IDs or paths with zimbra_search_emails, zimbra_message_action (move) and zimbra_list_events.",
      inputSchema: z.strictObject({
        view: z.enum(["message", "contact", "appointment", "task", "document", "all"]).default("message"),
        response_format: responseFormat
      }),
      annotations: readOnlyAnnotations()
    },
    async ({ view, response_format }, ctx) => {
      const res = await zimbra.request<{ folder?: RawFolder[] }>("GetFolderRequest", "urn:zimbraMail", {}, ctx.mcpReq.signal);
      const folders = flattenFolders(res.folder).filter(f => view === "all" || f.view === view);
      return fitPage(folders, response_format, 0, false, items => ({
        data: { folders: items },
        markdown: [
          `# Folders (${view})`,
          "",
          "| ID | Path | Unread | Total | Size |",
          "|---|---|---|---|---|",
          ...items.map(f => `| ${f.id} | ${f.path} | ${f.unread} | ${f.total} | ${formatBytes(f.size_bytes)} |`)
        ].join("\n")
      }));
    }
  );

  server.registerTool(
    "zimbra_list_tags",
    {
      title: "List tags",
      description: "List the mailbox's tags with unread/total counts. Search a tag with the query 'tag:NAME'.",
      inputSchema: z.strictObject({ response_format: responseFormat }),
      annotations: readOnlyAnnotations()
    },
    async ({ response_format }, ctx) => {
      const res = await zimbra.request<{ tag?: { id: string; name: string; color?: number; u?: number; n?: number }[] }>(
        "GetTagRequest",
        "urn:zimbraMail",
        {},
        ctx.mcpReq.signal
      );
      const tags = (res.tag ?? []).map(t => ({ id: t.id, name: t.name, color: t.color, unread: t.u ?? 0, total: t.n ?? 0 }));
      if (tags.length === 0 && response_format === "markdown") return text("No tags yet. Create one with zimbra_create_tag.");
      return fitPage(tags, response_format, 0, false, items => ({
        data: { tags: items },
        markdown: ["# Tags", "", ...items.map(t => `- ${t.name} (ID ${t.id}): ${t.unread} unread / ${t.total}`)].join("\n")
      }));
    }
  );

  if (config.zimbraReadOnly) return;

  server.registerTool(
    "zimbra_message_action",
    {
      title: "Act on messages or conversations",
      description: `Apply one action to one or more messages (or whole conversations):
mark_read, mark_unread, flag, unflag, move (needs folder), trash (to Trash, recoverable), delete (PERMANENT), spam, not_spam, tag / untag (needs tag).
Examples: archive a message -> op='move', folder='/Archives'; tidy newsletters -> op='tag', tag='newsletter'.
Confirm with the user before op='delete'.`,
      inputSchema: z.strictObject({
        ids: z.array(z.string().min(1)).min(1).max(500).describe("Message or conversation IDs"),
        target: z.enum(["message", "conversation"]).default("message").describe("Whether the IDs are message or conversation IDs"),
        op: z.enum(Object.keys(MESSAGE_OPS) as [keyof typeof MESSAGE_OPS, ...(keyof typeof MESSAGE_OPS)[]]),
        folder: z.string().optional().describe("Destination folder for op='move' (ID, name like 'inbox', or path)"),
        tag: z.string().optional().describe("Tag name for op='tag' / 'untag'")
      }),
      annotations: writeAnnotations({ destructive: true, idempotent: true })
    },
    async ({ ids, target, op, folder, tag }, ctx) => {
      const action: Record<string, unknown> = { op: MESSAGE_OPS[op], id: ids.join(",") };
      if (op === "move") {
        if (!folder) throw new Error("op='move' needs folder (ID, name or path). Use zimbra_list_folders to pick one.");
        action.l = await resolveFolderId(zimbra, folder, ctx.mcpReq.signal);
      }
      if (op === "tag" || op === "untag") {
        if (!tag) throw new Error(`op='${op}' needs tag. Use zimbra_list_tags to see tag names.`);
        action.tn = tag;
      }
      const request = target === "conversation" ? "ConvActionRequest" : "MsgActionRequest";
      const res = await zimbra.request<{ action?: { id?: string } }>(request, "urn:zimbraMail", { action }, ctx.mcpReq.signal);
      const done = res.action?.id ? res.action.id.split(",").length : ids.length;
      return text(`Applied ${op} to ${done} ${target}(s)${action.l ? ` (folder ${action.l})` : ""}${tag ? ` (tag ${tag})` : ""}.`);
    }
  );

  server.registerTool(
    "zimbra_create_folder",
    {
      title: "Create a folder",
      description: "Create a mail, contact or calendar folder, optionally under a parent folder (ID, name or path). Returns the new folder ID.",
      inputSchema: z.strictObject({
        name: z.string().min(1).max(128).regex(/^[^/:"]+$/, "Folder names cannot contain / : or \""),
        parent: z.string().default("1").describe("Parent folder ID, name or path. Default: top level"),
        view: z.enum(["message", "contact", "appointment"]).default("message")
      }),
      annotations: writeAnnotations({ destructive: false, idempotent: false })
    },
    async ({ name, parent, view }, ctx) => {
      const parentId = await resolveFolderId(zimbra, parent, ctx.mcpReq.signal);
      const res = await zimbra.request<{ folder?: RawFolder[] }>(
        "CreateFolderRequest",
        "urn:zimbraMail",
        { folder: { name, l: parentId, view } },
        ctx.mcpReq.signal
      );
      const f = res.folder?.[0];
      return text(`Created folder ${f?.absFolderPath ?? name} (ID ${f?.id ?? "unknown"}).`);
    }
  );

  server.registerTool(
    "zimbra_folder_action",
    {
      title: "Change a folder",
      description: `Rename, move, mark all read, trash, empty (PERMANENTLY deletes the folder's messages; with recursive=true also every subfolder's messages) or delete (PERMANENT) a folder.
System folders (Inbox, Sent, Drafts, Trash, Junk) cannot be renamed, moved or deleted, but Trash and Junk can be emptied.
Confirm with the user before op='empty' or 'delete'.`,
      inputSchema: z.strictObject({
        folder: z.string().min(1).describe("Folder ID, name or path"),
        op: z.enum(Object.keys(FOLDER_OPS) as [keyof typeof FOLDER_OPS, ...(keyof typeof FOLDER_OPS)[]]),
        new_name: z.string().max(128).optional().describe("New name for op='rename'"),
        new_parent: z.string().optional().describe("Destination parent folder for op='move'"),
        recursive: z.boolean().default(false).describe("For op='empty': also permanently delete the contents of all subfolders")
      }),
      annotations: writeAnnotations({ destructive: true, idempotent: false })
    },
    async ({ folder, op, new_name, new_parent, recursive }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const id = await resolveFolderId(zimbra, folder, signal);
      const action: Record<string, unknown> = { op: FOLDER_OPS[op], id };
      if (op === "rename") {
        if (!new_name) throw new Error("op='rename' needs new_name.");
        action.name = new_name;
      }
      if (op === "move") {
        if (!new_parent) throw new Error("op='move' needs new_parent.");
        action.l = await resolveFolderId(zimbra, new_parent, signal);
      }
      if (op === "empty") action.recursive = recursive;
      await zimbra.request("FolderActionRequest", "urn:zimbraMail", { action }, signal);
      return text(`Folder ${folder} (ID ${id}): ${op}${op === "empty" ? (recursive ? " (including subfolders)" : " (subfolders untouched)") : ""} done.`);
    }
  );

  server.registerTool(
    "zimbra_create_tag",
    {
      title: "Create a tag",
      description: "Create a tag that can be applied with zimbra_message_action (op='tag').",
      inputSchema: z.strictObject({
        name: z.string().min(1).max(128),
        color: z.number().int().min(0).max(9).optional().describe("Zimbra color index 0-9 (1 blue, 2 cyan, 3 green, 4 purple, 5 red, 6 yellow, 7 pink, 8 gray, 9 orange)")
      }),
      annotations: writeAnnotations({ destructive: false, idempotent: false })
    },
    async ({ name, color }, ctx) => {
      const res = await zimbra.request<{ tag?: { id: string; name: string }[] }>(
        "CreateTagRequest",
        "urn:zimbraMail",
        { tag: { name, ...(color !== undefined ? { color } : {}) } },
        ctx.mcpReq.signal
      );
      return text(`Created tag ${res.tag?.[0]?.name ?? name} (ID ${res.tag?.[0]?.id ?? "unknown"}).`);
    }
  );
}
