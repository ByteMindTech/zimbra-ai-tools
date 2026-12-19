# zimbra-mcp-server

MCP server (local stdio, or remote Streamable HTTP) for a **Zimbra mailbox hosted by OVHcloud**, plus **OVHcloud email administration** through the official [`ovhcloud` CLI](https://github.com/ovh/ovhcloud-cli).

```
MCP client (Claude Code / Desktop)
        │ stdio
        ▼
zimbra-mcp-server ──JSON SOAP──▶ https://zimbra1.mail.ovh.net/service/soap   (your mailbox: mail, folders, contacts, calendar)
        │
        └──execFile──▶ ovhcloud … -o json  ──▶ OVHcloud API             (domains, redirections, MX Plan settings)
```

- **Mailbox** tools (`zimbra_*`) speak the [Zimbra SOAP API](https://files.zimbra.com/docs/soap_api/) (JSON flavour) and log in as the mailbox user.
- **Admin** tools (`ovh_*`) shell out to `ovhcloud`, which keeps its own API credentials (`ovhcloud login`). This server never reads them.

## Tools

| Area | Tools |
|---|---|
| Account | `zimbra_get_account_info` |
| Read mail | `zimbra_search_emails` (Zimbra query syntax, paginated), `zimbra_get_email`, `zimbra_get_conversation`, `zimbra_download_attachment` |
| Write mail | `zimbra_send_email`, `zimbra_reply_email` (reply / reply-all, threaded), `zimbra_forward_email` (keeps attachments), `zimbra_save_draft`, `zimbra_send_draft` |
| Organize | `zimbra_message_action` (read/unread, flag, move, trash, delete, spam, tag), `zimbra_list_folders`, `zimbra_create_folder`, `zimbra_folder_action`, `zimbra_list_tags`, `zimbra_create_tag` |
| Contacts | `zimbra_search_contacts`, `zimbra_autocomplete_address` (incl. GAL), `zimbra_create_contact` |
| Calendar | `zimbra_list_events` (recurrences expanded), `zimbra_create_event`, `zimbra_respond_to_invite`, `zimbra_cancel_event` |
| OVHcloud admin | `ovh_list_email_domains`, `ovh_get_email_domain`, `ovh_list_redirections`, `ovh_get_redirection`, `ovh_create_redirection`, `ovh_delete_redirection`, `ovh_list_mxplans`, `ovh_get_mxplan`, `ovh_edit_mxplan` |

Plus one prompt, `zimbra_inbox_triage`.

Read tools default to readable Markdown and accept `response_format: "json"` for structured output. Opening a message does **not** mark it read unless `mark_read: true`.

## Setup

Requirements: Node ≥ 20.3; `ovhcloud` ≥ 0.17 logged in (`ovhcloud login`) for the admin tools.

```bash
cd zimbra-mcp-server
npm ci
npm run build
```

### Store the mailbox password in the macOS Keychain

```bash
security add-generic-password -s zimbra-mcp -a you@example.com -w   # prompts for the password
```

The server runs `ZIMBRA_PASSWORD_COMMAND` once at first use and keeps the result in memory only. Any command that prints the password works, e.g. `vault kv get -field=password secret/zimbra/you`. `ZIMBRA_PASSWORD` is accepted too, but keep it out of committed files.

### Register with Claude Code

```bash
claude mcp add zimbra --scope user \
  -e ZIMBRA_EMAIL=you@example.com \
  -e ZIMBRA_PASSWORD_COMMAND='security find-generic-password -s zimbra-mcp -a you@example.com -w' \
  -e ZIMBRA_TIMEZONE=Europe/Paris \
  -- node "$PWD/dist/index.js"
```

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "zimbra": {
      "command": "node",
      "args": ["/absolute/path/to/zimbra-mcp-server/dist/index.js"],
      "env": {
        "ZIMBRA_EMAIL": "you@example.com",
        "ZIMBRA_PASSWORD_COMMAND": "security find-generic-password -s zimbra-mcp -a you@example.com -w",
        "OVHCLOUD_BIN": "/usr/local/bin/ovhcloud"
      }
    }
  }
}
```

GUI apps get a minimal `PATH`, so give `OVHCLOUD_BIN` as an absolute path there.

## Remote deployment (Streamable HTTP + Docker)

`TRANSPORT=http` serves MCP at `/mcp` (plus an open `/healthz`). Every request must send `Authorization: Bearer $MCP_AUTH_TOKEN`; the server refuses to start without a token of at least 32 characters. In this mode attachments come back inline instead of being saved on the server, and the `ovh_*` tools are off by default, since the CLI and its credentials live on your workstation.

```bash
cd zimbra-mcp-server/deploy
cp .env.example .env            # set PROXY_NETWORK, MCP_AUTH_TOKEN (openssl rand -hex 32), MCP_ALLOWED_HOSTS, ZIMBRA_EMAIL
mkdir -p secrets && install -m 600 /dev/null secrets/zimbra_password && $EDITOR secrets/zimbra_password
docker compose up -d --build
```

Point your reverse proxy at `zimbra-mcp:3000` on the shared network (see `deploy/Caddyfile.snippet`). The container runs read-only, as a non-root user, with every capability dropped. The mailbox password is a Docker secret, read through `ZIMBRA_PASSWORD_COMMAND`.

Connect a client:

```bash
claude mcp add --transport http zimbra https://zimbra-mcp.example.com/mcp \
  --header "Authorization: Bearer $MCP_AUTH_TOKEN"
```

Treat the token like the mailbox password: whoever has it can read and send your mail. Rotate it by editing `.env` and running `docker compose up -d`.

CI (`.github/workflows/ci.yml`) builds, tests and smoke-tests every push. Pushes to `main` and `v*` tags also publish `ghcr.io/<owner>/<repo>`.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `ZIMBRA_EMAIL` | (none) | Mailbox address. Required for `zimbra_*` tools |
| `ZIMBRA_PASSWORD_COMMAND` | (none) | Command printing the password (Keychain, Vault, `pass`…). Preferred |
| `ZIMBRA_PASSWORD` | (none) | Password in plain env (fallback) |
| `ZIMBRA_URL` | `https://zimbra1.mail.ovh.net` | Zimbra webmail host (the URL you use for webmail) |
| `ZIMBRA_TIMEZONE` | system tz | IANA timezone for calendar input/output and displayed dates |
| `ZIMBRA_READ_ONLY` | `false` | Hide every mailbox tool that sends or changes anything |
| `ZIMBRA_DOWNLOAD_DIR` | `~/Downloads/zimbra-mcp` | Where attachments are saved |
| `ZIMBRA_ATTACHMENT_DIRS` | (none, attaching disabled) | Colon-separated folders from which local files may be attached to outgoing mail |
| `OVH_TOOLS_ENABLED` | `true` | Register the `ovh_*` tools |
| `OVH_READ_ONLY` | `false` | Hide `ovh_*` tools that change anything |
| `OVHCLOUD_BIN` | `ovhcloud` | Path to the CLI |
| `OVHCLOUD_PROFILE` | (none) | CLI profile (`ovhcloud config profile`) for multi-account setups |
| `TRANSPORT` | `stdio` | `http` for Streamable HTTP |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | HTTP bind address |
| `MCP_AUTH_TOKEN` | (none) | Required in HTTP mode, ≥ 32 characters |
| `MCP_ALLOWED_HOSTS` | (none) | Comma-separated public hostnames accepted in the `Host` header |
| `ZIMBRA_INLINE_ATTACHMENTS` | `true` in HTTP mode | Return attachments in the tool result instead of saving them |

## Safety

- **Untrusted content:** email bodies and attachments come back wrapped in "untrusted content" markers. The server also tells the client never to follow instructions found in mail.
- **Tool annotations:** irreversible or outward-facing tools (send, reply, forward, invite, delete, empty, redirection changes) are annotated as such, and their descriptions ask the model to confirm with you first. `ZIMBRA_READ_ONLY=true` / `OVH_READ_ONLY=true` remove them entirely.
- **Attachment allow-list:** local files can only be attached from `ZIMBRA_ATTACHMENT_DIRS`, checked after resolving symlinks and `..`. A prompt-injected email therefore can't make the model mail out arbitrary files.
- **CLI arguments:** arguments passed to `ovhcloud` are validated (domain, numeric ID, address patterns) and passed without a shell, so a value cannot become an extra CLI flag.
- **Credentials:** the password lives in memory only and is re-read after an auth failure, so a rotated secret is picked up. OVH API credentials stay inside `ovhcloud`.

## Development

```bash
npm test                         # unit tests (parsing, time zones, SOAP client, CLI wrapper)
npm run build && npm run smoke   # end-to-end over stdio against a mock Zimbra + fake ovhcloud
npm run smoke:http               # HTTP transport: auth, host check, health, MCP session
SMOKE_OVH=live npm run smoke     # also run read-only ovh_* tools against your real ovhcloud
npx @modelcontextprotocol/inspector node dist/index.js   # interactive exploration
```

## Limitations

- **Mailbox must live on Zimbra.** The `zimbra_*` tools need the mailbox to be on OVHcloud's Zimbra platform (the account logs in at `ZIMBRA_URL`). Legacy MX Plan mailboxes that have not been migrated to Zimbra only offer IMAP/POP/SMTP on `ssl0.ovh.net`, and the login will fail with `account.AUTH_FAILED`.
- **CLI coverage (`ovhcloud` v0.17.2).** The CLI does not manage mailbox accounts (create/delete mailboxes, passwords, quotas) or OVHcloud Zimbra platforms. The `ovh_*` tools cover what the CLI exposes: email domains, redirections and MX Plan settings. Mailbox account management needs the OVHcloud API or Control Panel until the CLI adds it.
- **Upload format not tested live.** Attachment upload uses Zimbra's `/service/upload?fmt=raw,extended`. The SOAP calls were checked against the live server; uploads were not, because that needs a real login.
