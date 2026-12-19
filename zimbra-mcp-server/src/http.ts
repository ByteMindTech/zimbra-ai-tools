/**
 * Streamable HTTP transport for remote deployments (TRANSPORT=http).
 * Every /mcp request must carry `Authorization: Bearer <MCP_AUTH_TOKEN>`; anyone holding the token
 * controls the configured mailbox, so the server refuses to start without a strong token.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { hostHeaderValidation, localhostHostValidation, localhostOriginValidation } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";

export interface HttpOptions {
  port: number;
  host: string;
  authToken: string | undefined;
  /** Host header values to accept (DNS-rebinding protection), e.g. ["zimbra-mcp.example.com"]. */
  allowedHosts: string[];
}

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Constant-time bearer check (hashing first makes lengths equal). */
export function bearerMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!match) return false;
  return timingSafeEqual(digest(match[1].trim()), digest(token));
}

export function startHttp(createServer: () => McpServer, opts: HttpOptions): void {
  if (!opts.authToken || opts.authToken.length < 32) {
    console.error("TRANSPORT=http requires MCP_AUTH_TOKEN of at least 32 characters (e.g. `openssl rand -hex 32`). Refusing to start.");
    process.exit(1);
  }
  const token = opts.authToken;
  const handler = createMcpHandler(createServer);
  const nodeHandler = toNodeHandler(handler);
  const app = express();
  app.disable("x-powered-by");

  // Health check first: it reveals nothing and must answer the container healthcheck and the proxy by any Host.
  app.get("/healthz", (_req: Request, res: Response) => {
    res.json({ status: "ok" });
  });

  // DNS-rebinding protection for /mcp only (same rules as the SDK's createMcpExpressApp).
  const isLocal = ["127.0.0.1", "localhost", "::1"].includes(opts.host);
  const guards: RequestHandler[] = [];
  if (opts.allowedHosts.length) guards.push(hostHeaderValidation(opts.allowedHosts));
  else if (isLocal) guards.push(localhostHostValidation(), localhostOriginValidation());
  else console.error(`Warning: binding ${opts.host} without MCP_ALLOWED_HOSTS; set it to the public hostname.`);

  const requireToken = (req: Request, res: Response, next: NextFunction) => {
    if (bearerMatches(req.headers.authorization, token)) return next();
    res.status(401).set("WWW-Authenticate", 'Bearer realm="zimbra-mcp"').json({ error: "unauthorized" });
  };

  app.all("/mcp", ...guards, requireToken, express.json({ inflate: false, limit: "4mb" }), (req: Request, res: Response) =>
    void nodeHandler(req, res, req.body)
  );

  app.listen(opts.port, opts.host, () => {
    console.error(`zimbra-mcp-server listening on http://${opts.host}:${opts.port}/mcp (bearer auth required)`);
  });
}
