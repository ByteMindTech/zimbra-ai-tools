/**
 * Self-check of the HTTP transport: auth, host validation, health, and a real MCP client session.
 *   npm run build && npm run smoke:http
 */
import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const port = 38000 + Math.floor(Math.random() * 1000);
const token = randomBytes(32).toString("hex");
const base = `http://127.0.0.1:${port}`;

function start(env: Record<string, string>): ChildProcess {
  return spawn("node", ["dist/index.js"], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TRANSPORT: "http", PORT: String(port), OVH_TOOLS_ENABLED: "false", ...env },
    stdio: ["ignore", "ignore", "pipe"]
  });
}

// 1. Refuses to start without a strong token
const weak = start({ MCP_AUTH_TOKEN: "short" });
const code = await new Promise<number | null>(r => weak.on("exit", r));
assert.equal(code, 1, "must refuse to start with a weak token");

// 2. Real server
const server = start({ MCP_AUTH_TOKEN: token, ZIMBRA_EMAIL: "me@example.com", ZIMBRA_PASSWORD: "x" });
try {
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (i > 50) throw new Error("server did not start");
    await new Promise(r => setTimeout(r, 100));
  }

  const init = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  const post = (headers: Record<string, string>) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(init)
    });
  assert.equal((await post({})).status, 401, "no token → 401");
  assert.equal((await post({ authorization: "Bearer wrong" })).status, 401, "wrong token → 401");
  // fetch() cannot override Host, so use node:http for the DNS-rebinding check
  const hostStatus = await new Promise<number>((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { host: "evil.example", authorization: `Bearer ${token}`, "content-type": "application/json" } },
      res => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }
    );
    req.on("error", reject);
    req.end(JSON.stringify(init));
  });
  assert.equal(hostStatus, 403, "foreign Host → 403");
  const healthForeignHost = await new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/healthz", headers: { host: "zimbra-mcp:3000" } }, res => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(healthForeignHost, 200, "healthz answers any Host (container healthcheck, proxy)");

  const client = new Client({ name: "smoke-http", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } })
  );
  const { tools } = await client.listTools();
  assert.ok(tools.some(t => t.name === "zimbra_search_emails"));
  assert.ok(!tools.some(t => t.name.startsWith("ovh_")), "ovh tools disabled");
  const dl = tools.find(t => t.name === "zimbra_download_attachment");
  assert.match(dl?.description ?? "", /inline/, "HTTP mode returns attachments inline");
  await client.close();
  console.error(`✓ HTTP transport: auth, host check, health, ${tools.length} tools over Streamable HTTP`);
} finally {
  server.kill();
}
console.error("HTTP smoke test passed");
