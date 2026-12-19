/**
 * Thin wrapper around the official OVHcloud CLI (`ovhcloud`, https://github.com/ovh/ovhcloud-cli).
 * The CLI holds the API credentials (created with `ovhcloud login`); this server never sees them.
 */
import { execFile } from "node:child_process";

const TIMEOUT_MS = 60_000;

export class OvhCliError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = "OvhCliError";
  }
}

export interface OvhCliOptions {
  bin: string;
  profile?: string;
}

/** Turns a CLI failure into a message that says how to recover. */
export function ovhErrorMessage(raw: string): { message: string; status?: number } {
  const text = raw.replace(/^🛑\s*/u, "").trim();
  const statusMatch = /status code (\d{3})/.exec(text);
  const status = statusMatch ? Number(statusMatch[1]) : undefined;
  if (status === 401 || /invalid (application|credential)|credential.*(not exist|expired)|not logged/i.test(text)) {
    return {
      status,
      message: `The OVHcloud CLI is not authenticated (${text}). Run \`ovhcloud login\` in a terminal, then retry.`
    };
  }
  if (status === 403) {
    return {
      status,
      message: `OVHcloud denied this call (${text}). The CLI's API credentials lack the right; re-run \`ovhcloud login\` with broader access rules.`
    };
  }
  if (status === 404) {
    return {
      status,
      message: `Not found (${text}). Check the domain or ID with ovh_list_email_domains / ovh_list_redirections.`
    };
  }
  if (status === 409) return { status, message: `Conflict: ${text}. The object may already exist or a task is still running.` };
  return { status, message: `OVHcloud CLI error: ${text}` };
}

export class OvhCli {
  constructor(private readonly opts: OvhCliOptions) {}

  /** Runs `ovhcloud <args> -o json` and returns the parsed JSON (null for empty lists). */
  async run<T = unknown>(args: string[], signal?: AbortSignal): Promise<T> {
    const fullArgs = [...args, "-o", "json"];
    if (this.opts.profile) fullArgs.push("--profile", this.opts.profile);

    const { stdout, stderr, code } = await new Promise<{ stdout: string; stderr: string; code: number | string | null }>(
      (resolve, reject) => {
        execFile(
          this.opts.bin,
          fullArgs,
          { timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, signal, env: { ...process.env, NO_COLOR: "1" } },
          (error, stdout, stderr) => {
            if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
              reject(
                new OvhCliError(
                  `The OVHcloud CLI (\`${this.opts.bin}\`) was not found. Install it (https://github.com/ovh/ovhcloud-cli) or set OVHCLOUD_BIN to its full path.`
                )
              );
              return;
            }
            if (error && error.name === "AbortError") {
              reject(error);
              return;
            }
            if (error && (error as { killed?: boolean }).killed) {
              reject(new OvhCliError(`The OVHcloud CLI did not finish within ${TIMEOUT_MS / 1000} s. Try again.`));
              return;
            }
            resolve({ stdout, stderr, code: error ? ((error as { code?: number | string }).code ?? 1) : 0 });
          }
        );
      }
    );

    const trimmed = stdout.trim();
    let parsed: unknown = undefined;
    if (trimmed) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = undefined;
      }
    }

    if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as { error?: unknown }).error === true) {
      const { message, status } = ovhErrorMessage(String((parsed as { message?: unknown }).message ?? "unknown error"));
      throw new OvhCliError(message, status);
    }
    if (code !== 0) {
      const { message, status } = ovhErrorMessage((stderr || trimmed || `exit code ${code}`).trim());
      throw new OvhCliError(message, status);
    }
    if (parsed === undefined && trimmed) {
      // Some write commands print a plain confirmation line instead of JSON.
      return { message: trimmed.replace(/^[✅💡\s]+/u, "") } as T;
    }
    return (parsed ?? null) as T;
  }
}
