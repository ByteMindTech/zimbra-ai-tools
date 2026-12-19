/** Shapes of the Zimbra JSON we read, and helpers that turn them into compact tool output. */
import { contentOf } from "./client.js";

export interface RawAddr {
  a?: string;
  p?: string;
  d?: string;
  /** f=from, t=to, c=cc, b=bcc, r=reply-to, s=sender */
  t?: string;
}

export interface RawPart {
  part?: string;
  ct?: string;
  s?: number;
  cd?: string;
  filename?: string;
  body?: boolean;
  content?: unknown;
  ci?: string;
  mp?: RawPart[];
}

export interface RawMsg {
  id: string;
  cid?: string;
  d?: number;
  su?: string;
  fr?: string;
  e?: RawAddr[];
  f?: string;
  l?: string;
  sz?: number;
  tn?: string;
  mid?: string;
  mp?: RawPart[];
}

export interface RawConv {
  id: string;
  n?: number;
  u?: number;
  d?: number;
  su?: string;
  fr?: string;
  e?: RawAddr[];
  f?: string;
  tn?: string;
  m?: { id: string; l?: string }[];
}

export interface RawFolder {
  id: string;
  name?: string;
  absFolderPath?: string;
  l?: string;
  n?: number;
  u?: number;
  s?: number;
  view?: string;
  color?: number;
  folder?: RawFolder[];
  link?: RawFolder[];
}

export interface EmailSummary {
  id: string;
  conversation_id?: string;
  date?: string;
  from?: string;
  to: string[];
  subject: string;
  snippet?: string;
  folder_id?: string;
  unread: boolean;
  flagged: boolean;
  has_attachment: boolean;
  tags: string[];
}

export interface Attachment {
  part: string;
  filename: string;
  content_type: string;
  size?: number;
}

export interface EmailDetail extends EmailSummary {
  cc: string[];
  reply_to?: string;
  message_id_header?: string;
  body: string;
  body_truncated: boolean;
  attachments: Attachment[];
  replied: boolean;
  forwarded: boolean;
  draft: boolean;
}

export interface ConversationSummary {
  id: string;
  date?: string;
  subject: string;
  snippet?: string;
  participants: string[];
  message_count: number;
  unread_count: number;
  flagged: boolean;
  has_attachment: boolean;
  message_ids: string[];
  tags: string[];
}

export interface FolderInfo {
  id: string;
  name: string;
  path: string;
  parent_id?: string;
  view: string;
  total: number;
  unread: number;
  size_bytes?: number;
}

/** Flattens a sender-controlled field to one line: no newlines/control chars, so it cannot fake structure. */
export function oneLine(value: string, max?: number): string;
export function oneLine(value: string | undefined, max?: number): string | undefined;
export function oneLine(value: string | undefined, max = 500): string | undefined {
  if (value === undefined) return undefined;
  const flat = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s{2,}/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export function formatAddress(addr: RawAddr | undefined): string | undefined {
  const name = oneLine(addr?.p ?? addr?.d, 200);
  const email = oneLine(addr?.a, 320);
  if (!email) return name;
  return addr?.p ? `${name} <${email}>` : email;
}

function addressesOfType(e: RawAddr[] | undefined, type: string): string[] {
  return (e ?? []).filter(a => a.t === type).map(formatAddress).filter((s): s is string => Boolean(s));
}

export function isoDate(ms: number | undefined): string | undefined {
  return typeof ms === "number" ? new Date(ms).toISOString() : undefined;
}

function tags(tn: string | undefined): string[] {
  return tn ? tn.split(",").filter(Boolean) : [];
}

export function summarizeMessage(m: RawMsg): EmailSummary {
  const flags = m.f ?? "";
  return {
    id: m.id,
    conversation_id: m.cid,
    date: isoDate(m.d),
    from: addressesOfType(m.e, "f")[0],
    to: addressesOfType(m.e, "t"),
    subject: oneLine(m.su) || "(no subject)",
    snippet: oneLine(m.fr, 300),
    folder_id: m.l,
    unread: flags.includes("u"),
    flagged: flags.includes("f"),
    has_attachment: flags.includes("a"),
    tags: tags(m.tn)
  };
}

export function summarizeConversation(c: RawConv): ConversationSummary {
  const flags = c.f ?? "";
  return {
    id: c.id,
    date: isoDate(c.d),
    subject: oneLine(c.su) || "(no subject)",
    snippet: oneLine(c.fr, 300),
    participants: (c.e ?? []).map(formatAddress).filter((s): s is string => Boolean(s)),
    message_count: c.n ?? c.m?.length ?? 1,
    unread_count: c.u ?? 0,
    flagged: flags.includes("f"),
    has_attachment: flags.includes("a"),
    message_ids: (c.m ?? []).map(m => m.id),
    tags: tags(c.tn)
  };
}

function walkParts(parts: RawPart[] | undefined, visit: (p: RawPart) => void): void {
  for (const p of parts ?? []) {
    visit(p);
    walkParts(p.mp, visit);
  }
}

/** Picks the body Zimbra marked with body=true, falling back to the first text/plain, then text/html part. */
export function extractBody(parts: RawPart[] | undefined): { text: string; format: "text" | "html" | "none" } {
  let marked: RawPart | undefined;
  let plain: RawPart | undefined;
  let html: RawPart | undefined;
  walkParts(parts, p => {
    if (p.cd === "attachment") return;
    const content = contentOf(p.content);
    if (content === undefined) return;
    if (p.body && !marked) marked = p;
    if (p.ct === "text/plain" && !plain) plain = p;
    if (p.ct === "text/html" && !html) html = p;
  });
  const chosen = marked ?? plain ?? html;
  if (!chosen) return { text: "", format: "none" };
  const raw = contentOf(chosen.content) ?? "";
  return chosen.ct === "text/html" ? { text: htmlToText(raw), format: "html" } : { text: raw.trim(), format: "text" };
}

export function extractAttachments(parts: RawPart[] | undefined): Attachment[] {
  const out: Attachment[] = [];
  walkParts(parts, p => {
    if (!p.part || p.ct?.startsWith("multipart/")) return;
    const isAttachment = p.cd === "attachment" || (p.filename !== undefined && !p.body);
    if (!isAttachment) return;
    out.push({
      part: p.part,
      filename: oneLine(p.filename, 255) || `part-${p.part}`,
      content_type: p.ct ?? "application/octet-stream",
      size: p.s
    });
  });
  return out;
}

export function detailMessage(m: RawMsg, maxBodyChars: number): EmailDetail {
  const flags = m.f ?? "";
  const body = extractBody(m.mp);
  const truncated = body.text.length > maxBodyChars;
  return {
    ...summarizeMessage(m),
    cc: addressesOfType(m.e, "c"),
    reply_to: addressesOfType(m.e, "r")[0],
    message_id_header: m.mid,
    body: truncated ? `${body.text.slice(0, maxBodyChars)}\n[… body truncated at ${maxBodyChars} characters]` : body.text,
    body_truncated: truncated,
    attachments: extractAttachments(m.mp),
    replied: flags.includes("r"),
    forwarded: flags.includes("w"),
    draft: flags.includes("d")
  };
}

export function flattenFolders(root: RawFolder[] | undefined): FolderInfo[] {
  const out: FolderInfo[] = [];
  const visit = (f: RawFolder) => {
    // Skip the invisible USER_ROOT (id 1) but walk its children.
    if (f.id !== "1") {
      out.push({
        id: f.id,
        name: f.name ?? f.id,
        path: f.absFolderPath ?? `/${f.name ?? f.id}`,
        parent_id: f.l,
        view: f.view ?? "message",
        total: f.n ?? 0,
        unread: f.u ?? 0,
        size_bytes: f.s
      });
    }
    for (const child of [...(f.folder ?? []), ...(f.link ?? [])]) visit(child);
  };
  for (const f of root ?? []) visit(f);
  return out;
}

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|h[1-6]|li|blockquote)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) =>
      label.replace(/<[^>]+>/g, "").trim() === href ? href : `${label} (${href})`
    )
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isInteger(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Prefix used when replying/forwarding: avoids "Re: Re: Re:". */
export function prefixSubject(prefix: "Re" | "Fwd", subject: string | undefined): string {
  const s = subject ?? "";
  const re = prefix === "Re" ? /^(re|aw|sv|réf?)\s*:/i : /^(fwd?|tr|wg)\s*:/i;
  return re.test(s.trim()) ? s : `${prefix}: ${s}`;
}

/** Splits "Name <a@b>" or "a@b" into Zimbra's {a, p}. */
export function parseAddress(input: string): { a: string; p?: string } {
  const match = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(input);
  if (match) return match[1] ? { a: match[2].trim(), p: match[1].trim() } : { a: match[2].trim() };
  return { a: input.trim() };
}

export function bareEmail(input: string | undefined): string | undefined {
  return input ? parseAddress(input).a.toLowerCase() : undefined;
}
