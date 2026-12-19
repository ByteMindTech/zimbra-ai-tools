/**
 * Minimal Zimbra SOAP client using the JSON flavour of the protocol (POST {base}/service/soap).
 * Docs: https://files.zimbra.com/docs/soap_api/ (Zimbra GitHub org: zm-mailbox / zm-soap).
 */
import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";

export type Namespace = "urn:zimbraMail" | "urn:zimbraAccount";

export const USER_AGENT = { name: "zimbra-mcp-server", version: "0.1.0" };
const TIMEOUT_MS = 30_000;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export class ZimbraError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = "ZimbraError";
  }
}

interface SoapFault {
  Reason?: { Text?: string };
  Detail?: { Error?: { Code?: string } };
}

export interface ZimbraClientOptions {
  baseUrl: string;
  email: string | undefined;
  getPassword: () => Promise<string>;
  onAuthFailure?: () => void;
  fetchImpl?: typeof fetch;
}

/** Turns a Zimbra fault code into a message that tells the model (and the user) how to recover. */
export function faultMessage(code: string, reason: string, email?: string): string {
  switch (code) {
    case "account.AUTH_FAILED":
      return (
        `Zimbra rejected the login for ${email ?? "the configured account"}. Check ZIMBRA_EMAIL and the password. ` +
        "If two-factor authentication is on, use an application password. " +
        "OVHcloud resets the password from the Control Panel (Web Cloud > Emails)."
      );
    case "account.TWO_FACTOR_AUTH_REQUIRED":
    case "account.TWO_FACTOR_SETUP_REQUIRED":
      return "This account requires two-factor authentication. Create an application password in Zimbra webmail (Preferences > Accounts) and use it as the MCP password.";
    case "account.CHANGE_PASSWORD":
      return "Zimbra requires a password change for this account. Log in to webmail once, change it, then update the MCP secret.";
    case "account.MAINTENANCE_MODE":
    case "service.UNAVAILABLE":
      return "The Zimbra mailbox is in maintenance or temporarily unavailable. Try again in a few minutes.";
    case "mail.NO_SUCH_MSG":
      return "No message with that ID. Use zimbra_search_emails to find valid message IDs.";
    case "mail.NO_SUCH_CONV":
      return "No conversation with that ID. Use zimbra_search_emails with type='conversation' to find conversation IDs.";
    case "mail.NO_SUCH_FOLDER":
      return "No folder with that ID or path. Use zimbra_list_folders to see valid folder IDs.";
    case "mail.NO_SUCH_TAG":
      return "No tag with that name. Use zimbra_list_tags, or zimbra_create_tag first.";
    case "mail.NO_SUCH_CONTACT":
      return "No contact with that ID. Use zimbra_search_contacts to find contact IDs.";
    case "mail.NO_SUCH_APPT":
    case "mail.NO_SUCH_CALITEM":
      return "No appointment with that ID. Use zimbra_list_events to find appointment IDs.";
    case "mail.ALREADY_EXISTS":
      return `An item with that name already exists (${reason}). Pick another name.`;
    case "mail.QUERY_PARSE_ERROR":
      return `Zimbra could not parse the search query (${reason}). Use Zimbra syntax, e.g. 'from:alice subject:"invoice" after:2026-01-01 in:inbox is:unread has:attachment'.`;
    case "mail.SEND_ABORTED_ADDRESS_FAILURE":
    case "mail.SEND_PARTIAL_ADDRESS_FAILURE":
      return `Sending failed because of an invalid recipient address (${reason}). Check the addresses and retry.`;
    case "mail.MESSAGE_TOO_BIG":
    case "mail.UPLOAD_REJECTED":
      return `The message or attachment is too large for the server (${reason}).`;
    case "mail.QUOTA_EXCEEDED":
    case "mail.TOO_MANY_ITEMS":
      return "The mailbox is over quota. Empty Trash/Junk (zimbra_folder_action op='empty') or ask an admin to raise the quota.";
    case "service.PERM_DENIED":
      return `Permission denied (${reason}).`;
    case "service.INVALID_REQUEST":
      return `Zimbra rejected the request as invalid: ${reason}`;
    default:
      return `Zimbra error ${code}: ${reason}`;
  }
}

const RETRY_AUTH_CODES = new Set(["service.AUTH_EXPIRED", "service.AUTH_REQUIRED"]);

export class ZimbraClient {
  private token: string | undefined;
  private loginInFlight: Promise<string> | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: ZimbraClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get email(): string | undefined {
    return this.opts.email;
  }

  get baseUrl(): string {
    return this.opts.baseUrl;
  }

  /** Sends one SOAP request and returns the `{Name}Response` body. Logs in on first use and once more if the token expired. */
  async request<T = Record<string, unknown>>(
    name: string,
    ns: Namespace,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<T> {
    const token = await this.ensureToken(signal);
    try {
      return await this.rawRequest<T>(name, ns, body, token, signal);
    } catch (error) {
      if (error instanceof ZimbraError && RETRY_AUTH_CODES.has(error.code)) {
        this.invalidate(token);
        const fresh = await this.ensureToken(signal);
        return this.rawRequest<T>(name, ns, body, fresh, signal);
      }
      throw error;
    }
  }

  /**
   * Returns the cached token or logs in. Concurrent callers share one login, which runs with only the
   * client timeout: one caller cancelling stops waiting for it without aborting the others.
   */
  private async ensureToken(signal?: AbortSignal): Promise<string> {
    if (this.token) return this.token;
    this.loginInFlight ??= this.login().finally(() => {
      this.loginInFlight = undefined;
    });
    return raceAbort(this.loginInFlight, signal);
  }

  /** Forgets `token` if it is still the cached one (another call may already have refreshed it). */
  private invalidate(token: string): void {
    if (this.token === token) this.token = undefined;
  }

  private async login(): Promise<string> {
    if (!this.opts.email) {
      throw new ZimbraError(
        "config.MISSING_EMAIL",
        "ZIMBRA_EMAIL is not set. Add it (and ZIMBRA_PASSWORD_COMMAND or ZIMBRA_PASSWORD) to this MCP server's env."
      );
    }
    const password = await this.opts.getPassword();
    try {
      const res = await this.rawRequest<{ authToken?: unknown }>(
        "AuthRequest",
        "urn:zimbraAccount",
        { account: { by: "name", _content: this.opts.email }, password: { _content: password } },
        undefined
      );
      const token = contentOf(res.authToken);
      if (!token) throw new ZimbraError("auth.NO_TOKEN", "Zimbra login succeeded but returned no auth token.");
      this.token = token;
      return token;
    } catch (error) {
      if (error instanceof ZimbraError && error.code.startsWith("account.")) this.opts.onAuthFailure?.();
      throw error;
    }
  }

  private async rawRequest<T>(
    name: string,
    ns: Namespace,
    body: Record<string, unknown>,
    token: string | undefined,
    signal?: AbortSignal
  ): Promise<T> {
    const context: Record<string, unknown> = { _jsns: "urn:zimbra", userAgent: USER_AGENT, format: { type: "js" } };
    if (token) context.authToken = { _content: token };
    const envelope = { Header: { context }, Body: { [name]: { _jsns: ns, ...body } } };

    const response = await this.fetchWithTimeout(`${this.opts.baseUrl}/service/soap/${name}`, signal, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8", Accept: "application/json" },
      body: JSON.stringify(envelope)
    });
    const text = await response.text();
    let json: { Body?: Record<string, unknown> };
    try {
      json = JSON.parse(text);
    } catch {
      throw new ZimbraError(
        "http.BAD_RESPONSE",
        `Zimbra returned HTTP ${response.status} with a non-JSON body. Check ZIMBRA_URL (currently ${this.opts.baseUrl}) points at the Zimbra webmail host.`
      );
    }
    const fault = json.Body?.Fault as SoapFault | undefined;
    if (fault) {
      const code = fault.Detail?.Error?.Code ?? "unknown";
      const reason = fault.Reason?.Text ?? "no reason given";
      throw new ZimbraError(code, faultMessage(code, reason, this.opts.email));
    }
    const responseName = name.replace(/Request$/, "Response");
    const result = json.Body?.[responseName];
    if (result === undefined) {
      throw new ZimbraError("http.BAD_RESPONSE", `Zimbra response had no ${responseName} (HTTP ${response.status}).`);
    }
    return result as T;
  }

  private async fetchWithTimeout(url: string, signal: AbortSignal | undefined, init: RequestInit): Promise<Response> {
    const signals = [AbortSignal.timeout(TIMEOUT_MS)];
    if (signal) signals.push(signal);
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.any(signals) });
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") {
        throw new ZimbraError("http.TIMEOUT", `Zimbra (${this.opts.baseUrl}) did not answer within 30 s. Try again, or narrow the request.`);
      }
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      throw new ZimbraError(
        "http.NETWORK",
        `Could not reach Zimbra at ${this.opts.baseUrl}: ${(error as Error).message}. Check ZIMBRA_URL and your network.`
      );
    }
  }

  /** Downloads one MIME part of a message through the REST interface. */
  async downloadPart(
    messageId: string,
    part: string,
    signal?: AbortSignal,
    maxBytes = 50 * 1024 * 1024
  ): Promise<{ data: Buffer; contentType: string; filename: string | undefined }> {
    const url = new URL(`${this.opts.baseUrl}/service/home/~/`);
    url.searchParams.set("auth", "co");
    url.searchParams.set("id", messageId);
    url.searchParams.set("part", part);
    let response: Response | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.ensureToken(signal);
      response = await this.fetchWithTimeout(url.toString(), signal, { headers: { Cookie: `ZM_AUTH_TOKEN=${token}` } });
      if (response.status !== 401 && response.status !== 403) break;
      this.invalidate(token); // expired session: log in again and retry once
    }
    if (!response || response.status === 401 || response.status === 403) {
      throw new ZimbraError("service.PERM_DENIED", "Zimbra refused the download even after logging in again. Check the message ID.");
    }
    if (!response.ok) {
      throw new ZimbraError(
        "http.DOWNLOAD",
        `Download failed with HTTP ${response.status}. Check the message ID and part number from zimbra_get_email.`
      );
    }
    const disposition = response.headers.get("content-disposition") ?? "";
    const match = /filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i.exec(disposition);
    let filename = match ? (match[2] ?? match[1]) : undefined;
    if (match?.[1]) {
      try {
        filename = decodeURIComponent(match[1]); // RFC 5987 value: percent-encoded
      } catch {
        filename = match[1];
      }
    }
    return {
      data: await readCapped(response, maxBytes),
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
      filename
    };
  }

  /** Uploads a local file to the Zimbra upload servlet and returns its attachment ID (aid). */
  async uploadFile(path: string, signal?: AbortSignal): Promise<string> {
    const info = await stat(path);
    if (!info.isFile()) throw new ZimbraError("upload.NOT_A_FILE", `${path} is not a regular file.`);
    if (info.size > MAX_UPLOAD_BYTES) {
      throw new ZimbraError("upload.TOO_BIG", `${basename(path)} is ${(info.size / 1048576).toFixed(1)} MB; the limit is 25 MB.`);
    }
    const name = basename(path);
    const asciiName = name.replace(/[^\x20-\x7e]|"/g, "_");
    const body = new Uint8Array(await readFile(path));
    let status = 0;
    let text = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.ensureToken(signal);
      const response = await this.fetchWithTimeout(`${this.opts.baseUrl}/service/upload?fmt=raw,extended`, signal, {
        method: "POST",
        headers: {
          Cookie: `ZM_AUTH_TOKEN=${token}`,
          "Content-Type": mimeFromExtension(path),
          "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`
        },
        body
      });
      status = response.status;
      text = (await response.text()).trim();
      // The servlet reports an expired session either as HTTP 401/403 or as a "401,…" body.
      const expired = status === 401 || status === 403 || /^40[13],/.test(text);
      if (!expired) break;
      this.invalidate(token);
    }
    const aid = parseUploadResponse(text);
    if (!aid) {
      throw new ZimbraError("upload.FAILED", `Uploading ${name} failed (HTTP ${status}): ${text.slice(0, 200)}`);
    }
    return aid;
  }
}

/** Reads a response body, refusing (before or while streaming) anything larger than maxBytes. */
async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const tooBig = () =>
    new ZimbraError("http.TOO_BIG", `The attachment is larger than the ${Math.round(maxBytes / 1048576)} MB limit; open it in webmail instead.`);
  const declared = Number(response.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw tooBig();
  }
  if (!response.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw tooBig();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Resolves with `promise`, or rejects as soon as `signal` aborts (without cancelling the shared promise). */
function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      v => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      e => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      }
    );
  });
}

/** Parses `200,'null',[{"aid":"…",…}]` returned by /service/upload?fmt=raw,extended. */
export function parseUploadResponse(text: string): string | undefined {
  const match = /^(\d+),'[^']*',(.*)$/s.exec(text);
  if (!match || match[1] !== "200") return undefined;
  try {
    const items = JSON.parse(match[2]) as { aid?: string }[];
    return items[0]?.aid;
  } catch {
    return undefined;
  }
}

/** Zimbra JSON renders text elements either as a string or as `[{_content}]` / `{_content}`. */
export function contentOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return contentOf(value[0]);
  if (typeof value === "object" && "_content" in value) return contentOf((value as { _content: unknown })._content);
  return undefined;
}

const MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".md": "text/markdown",
  ".html": "text/html",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ics": "text/calendar"
};

function mimeFromExtension(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}
