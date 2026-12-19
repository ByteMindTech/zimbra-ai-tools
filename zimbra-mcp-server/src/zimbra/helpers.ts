import { realpath } from "node:fs/promises";
import { sep } from "node:path";
import { ZimbraClient, ZimbraError } from "./client.js";
import { parseAddress, type RawFolder } from "./parse.js";

/** Well-known Zimbra system folder IDs. */
export const SYSTEM_FOLDERS: Record<string, string> = {
  inbox: "2",
  trash: "3",
  junk: "4",
  spam: "4",
  sent: "5",
  drafts: "6",
  contacts: "7",
  calendar: "10",
  tasks: "15",
  briefcase: "16"
};

/** Accepts a numeric ID, a well-known name ("inbox", "sent") or a path ("/Inbox/Clients"). */
export async function resolveFolderId(zimbra: ZimbraClient, input: string, signal?: AbortSignal): Promise<string> {
  const value = input.trim();
  if (/^\d+$/.test(value)) return value;
  const known = SYSTEM_FOLDERS[value.toLowerCase()];
  if (known) return known;
  const path = value.startsWith("/") ? value : `/${value}`;
  const res = await zimbra.request<{ folder?: RawFolder[] }>("GetFolderRequest", "urn:zimbraMail", { folder: { path } }, signal);
  const id = res.folder?.[0]?.id;
  if (!id) throw new ZimbraError("mail.NO_SUCH_FOLDER", `No folder at path ${path}. Use zimbra_list_folders to see folder paths.`);
  return id;
}

/** Zimbra search clause for a folder given as ID, well-known name or path. */
export function folderClause(input: string): string {
  const value = input.trim();
  if (/^\d+$/.test(value)) return `inid:${value}`;
  return `in:"${value.replace(/^\//, "").replace(/"/g, '\\"')}"`;
}

export type AddrType = "t" | "c" | "b" | "r" | "f";

export function addressList(type: AddrType, list: string[] | undefined): { t: AddrType; a: string; p?: string }[] {
  return (list ?? []).map(entry => ({ t: type, ...parseAddress(entry) }));
}

/** MIME body: text/plain, or multipart/alternative when an HTML version is given. */
export function mimeBody(textBody: string, htmlBody?: string): Record<string, unknown>[] {
  if (!htmlBody) return [{ ct: "text/plain", content: { _content: textBody } }];
  return [
    {
      ct: "multipart/alternative",
      mp: [
        { ct: "text/plain", content: { _content: textBody } },
        { ct: "text/html", content: { _content: htmlBody } }
      ]
    }
  ];
}

/** Resolves and checks that every path sits inside one of the allowed attachment directories. */
export async function checkAttachmentPaths(paths: string[], allowedDirs: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  if (allowedDirs.length === 0) {
    throw new Error(
      "Attaching local files is disabled. Set ZIMBRA_ATTACHMENT_DIRS (colon-separated directories) in the MCP server env to allow files from those folders."
    );
  }
  const roots = await Promise.all(allowedDirs.map(d => realpath(d).catch(() => d)));
  const out: string[] = [];
  for (const p of paths) {
    let real: string;
    try {
      real = await realpath(p);
    } catch {
      throw new Error(`Attachment not found: ${p}`);
    }
    if (!roots.some(root => real === root || real.startsWith(root.endsWith(sep) ? root : root + sep))) {
      throw new Error(`Attachment ${p} is outside the allowed directories (${allowedDirs.join(", ")}). Move it there first.`);
    }
    out.push(real);
  }
  return out;
}

/** Uploads local files and returns the comma-separated aid list Zimbra expects, or undefined. */
export async function uploadAttachments(
  zimbra: ZimbraClient,
  paths: string[] | undefined,
  allowedDirs: string[],
  signal?: AbortSignal
): Promise<string | undefined> {
  const checked = await checkAttachmentPaths(paths ?? [], allowedDirs);
  if (checked.length === 0) return undefined;
  const aids: string[] = [];
  for (const p of checked) aids.push(await zimbra.uploadFile(p, signal));
  return aids.join(",");
}

/** Quotes text for a reply: "> " before every line. */
export function quote(textBody: string, maxChars = 10_000): string {
  const t = textBody.length > maxChars ? `${textBody.slice(0, maxChars)}\n[…]` : textBody;
  return t
    .split("\n")
    .map(line => `> ${line}`)
    .join("\n");
}
