# Zimbra MCP server for OVHcloud mail: plan

**Goal:** an MCP server that lets an assistant work with a Zimbra mailbox hosted by OVHcloud, and administer OVHcloud email domains through the `ovhcloud` CLI. Runs locally (stdio) or remotely (Streamable HTTP).

## Findings
- OVHcloud runs Zimbra at `https://zimbra1.mail.ovh.net`; `/service/soap` speaks the JSON SOAP protocol (`service.AUTH_REQUIRED` fault without a token, `account.AUTH_FAILED` for bad logins).
- `ovhcloud` v0.17.2 exposes `email-domain` (list/get, redirection CRUD), `email-mxplan` (list/get/edit) and `email-pro`. It has no Zimbra-platform or mailbox-account commands. Errors are JSON on stdout (`{message, error: true}`, exit 1); empty lists print `null`.

## Design
- TypeScript, MCP SDK v2 (`@modelcontextprotocol/server`), zod 4; pinned versions.
- `ZimbraClient`: lazy `AuthRequest` with a shared, cancellation-isolated login; the token is cached, with one automatic re-login on expiry (SOAP, upload, download). Faults map to actionable messages.
- `OvhCli`: `execFile` (no shell), `-o json`, optional `--profile`; validated arguments.
- Safety: password via `ZIMBRA_PASSWORD_COMMAND` or a Docker secret; nonce-based untrusted-content markers; single-line sanitizing of sender-controlled fields; read-only switches; attachment directory allow-list; organizer-only event cancellation.
- Remote: `TRANSPORT=http` with a mandatory bearer token (constant-time check), a Host allow-list and inline attachments; hardened container (read-only, non-root, no capabilities).

## Verification
- `npm test`: 22 unit tests, including regressions from the code and security reviews.
- `npm run smoke`: 32 tools end-to-end over stdio against a mock Zimbra (asserts SOAP payloads) and a fake CLI; `SMOKE_OVH=live` runs the read-only `ovh_*` tools against a real account.
- `npm run smoke:http`: auth (401), Host check (403), health, and an MCP session over HTTP.

## Open items
- Legacy MX Plan mailboxes not yet migrated to Zimbra only offer IMAP on ssl0.ovh.net; check the target mailbox logs in on Zimbra.
- Mailbox account management needs the OVHcloud API; the CLI doesn't cover it yet.
- Write the 10-question evaluation once a real mailbox is connected.
