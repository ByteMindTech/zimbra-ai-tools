import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function flag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

function expandHome(p: string): string {
  return resolve(p.replace(/^~(?=$|\/)/, homedir()));
}

function pathList(env: NodeJS.ProcessEnv, name: string): string[] {
  return (env[name] ?? "")
    .split(":")
    .map(s => s.trim())
    .filter(Boolean)
    .map(expandHome);
}

export interface Config {
  /** Base URL of the Zimbra web/SOAP server, without trailing slash. */
  zimbraUrl: string;
  zimbraEmail: string | undefined;
  /** Hide every mailbox tool that changes or sends anything. */
  zimbraReadOnly: boolean;
  /** Where downloaded attachments are written. */
  downloadDir: string;
  /** Local directories from which files may be attached to outgoing mail. Empty = attaching disabled. */
  attachmentDirs: string[];
  /** Return downloaded attachments in the tool result instead of saving them (default in HTTP mode). */
  inlineAttachments: boolean;
  /** IANA timezone used for calendar input/output. */
  timezone: string;
  /** Register the ovh_* admin tools (they shell out to the ovhcloud CLI). */
  ovhEnabled: boolean;
  /** Hide ovh_* tools that change anything. */
  ovhReadOnly: boolean;
  ovhBin: string;
  ovhProfile: string | undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    zimbraUrl: (env.ZIMBRA_URL ?? "https://zimbra1.mail.ovh.net").replace(/\/+$/, ""),
    zimbraEmail: env.ZIMBRA_EMAIL?.trim() || undefined,
    zimbraReadOnly: flag(env, "ZIMBRA_READ_ONLY", false),
    downloadDir: expandHome(env.ZIMBRA_DOWNLOAD_DIR ?? join(homedir(), "Downloads", "zimbra-mcp")),
    attachmentDirs: pathList(env, "ZIMBRA_ATTACHMENT_DIRS"),
    inlineAttachments: flag(env, "ZIMBRA_INLINE_ATTACHMENTS", env.TRANSPORT === "http"),
    timezone: env.ZIMBRA_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Paris",
    ovhEnabled: flag(env, "OVH_TOOLS_ENABLED", true),
    ovhReadOnly: flag(env, "OVH_READ_ONLY", false),
    ovhBin: env.OVHCLOUD_BIN || "ovhcloud",
    ovhProfile: env.OVHCLOUD_PROFILE?.trim() || undefined
  };
}

let cachedPassword: string | undefined;

/**
 * Resolves the mailbox password, in order:
 *   1. ZIMBRA_PASSWORD_COMMAND (e.g. a macOS Keychain or Vault lookup), run once and cached in memory
 *   2. ZIMBRA_PASSWORD
 */
export async function getZimbraPassword(): Promise<string> {
  if (cachedPassword) return cachedPassword;
  const command = process.env.ZIMBRA_PASSWORD_COMMAND;
  if (command) {
    try {
      const { stdout } = await execFileAsync("/bin/sh", ["-c", command], { timeout: 30_000 });
      const pw = stdout.replace(/\r?\n$/, "");
      if (!pw) throw new Error("command printed nothing");
      return (cachedPassword = pw);
    } catch (error) {
      throw new Error(
        `ZIMBRA_PASSWORD_COMMAND failed (${(error as Error).message.split("\n")[0]}). ` +
          "Check that the command works in a terminal and prints only the password."
      );
    }
  }
  const direct = process.env.ZIMBRA_PASSWORD;
  if (direct) return (cachedPassword = direct);
  throw new Error(
    "No Zimbra password configured. Set ZIMBRA_PASSWORD_COMMAND (recommended, e.g. " +
      "`security find-generic-password -s zimbra-mcp -a you@example.com -w`) or ZIMBRA_PASSWORD in the MCP server env."
  );
}

/** Forget the cached password (after an auth failure, so a rotated secret is picked up next time). */
export function clearZimbraPassword(): void {
  cachedPassword = undefined;
}
