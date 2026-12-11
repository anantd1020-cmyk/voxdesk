import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";

const MAX_BODY_BYTES = 1024 * 1024;
const PROTOCOL_VERSION = "2024-11-05";

function authorized(token, header) {
  const supplied = /^Bearer\s+(.+)$/i.exec(String(header || ""))?.[1] || "";
  const expectedBuffer = Buffer.from(token || "");
  const suppliedBuffer = Buffer.from(supplied);
  return expectedBuffer.length > 0 &&
    expectedBuffer.length === suppliedBuffer.length &&
    timingSafeEqual(expectedBuffer, suppliedBuffer);
}

function jsonResponse(response, status, body, sessionId) {
  response.writeHead(status, {
    "content-type": "application/json",
    ...(sessionId ? { "mcp-session-id": sessionId } : {})
  });
  response.end(JSON.stringify(body));
}

export function createVoxdeskMcpServer({ token, tools, callTool }) {
  const sessions = new Set();
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname !== "/mcp") {
      response.writeHead(404);
      response.end();
      return;
    }
    if (!authorized(token, request.headers.authorization)) {
      response.writeHead(401, { "www-authenticate": "Bearer" });
      response.end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" });
      response.end();
      return;
    }
    void (async () => {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          response.writeHead(413);
          response.end();
          return;
        }
        chunks.push(chunk);
      }
      let rpc;
      try {
        rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        jsonResponse(response, 400, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Invalid JSON request." }
        });
        return;
      }
      if (!rpc || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
        jsonResponse(response, 400, {
          jsonrpc: "2.0",
          id: rpc?.id ?? null,
          error: { code: -32600, message: "Invalid JSON-RPC request." }
        });
        return;
      }
      const notification = !Object.hasOwn(rpc, "id");
      if (notification && rpc.method === "notifications/initialized") {
        response.writeHead(202);
        response.end();
        return;
      }
      if (notification) {
        response.writeHead(202);
        response.end();
        return;
      }
      let sessionId = request.headers["mcp-session-id"];
      if (rpc.method === "initialize") {
        sessionId = randomUUID();
        sessions.add(sessionId);
      } else if (sessionId && !sessions.has(String(sessionId))) {
        jsonResponse(response, 404, {
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code: -32001, message: "MCP session not found; initialize again." }
        });
        return;
      }
      try {
        let result;
        if (rpc.method === "initialize") {
          result = {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "voxdesk", version: "1.0.0" }
          };
        } else if (rpc.method === "ping") {
          result = {};
        } else if (rpc.method === "tools/list") {
          result = { tools };
        } else if (rpc.method === "tools/call") {
          const name = String(rpc.params?.name || "");
          const tool = tools.find((entry) => entry.name === name);
          if (!tool) {
            jsonResponse(response, 200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: `Unknown VoxDesk tool: ${name}` }], isError: true }
            }, sessionId);
            return;
          }
          const args = rpc.params?.arguments ?? {};
          if (!args || typeof args !== "object" || Array.isArray(args)) {
            jsonResponse(response, 200, {
              jsonrpc: "2.0",
              id: rpc.id,
              result: { content: [{ type: "text", text: "Tool arguments must be a JSON object." }], isError: true }
            }, sessionId);
            return;
          }
          const output = await callTool(name, args);
          result = {
            content: [{ type: "text", text: JSON.stringify(output).slice(0, 100000) }],
            structuredContent: output,
            isError: false
          };
        } else {
          jsonResponse(response, 200, {
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: -32601, message: `Method not found: ${rpc.method}` }
          }, sessionId);
          return;
        }
        jsonResponse(response, 200, { jsonrpc: "2.0", id: rpc.id, result }, sessionId);
      } catch (error) {
        console.error(`VoxDesk MCP request failed: ${error.message}`);
        jsonResponse(response, 200, {
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code: -32603, message: "VoxDesk MCP request failed." }
        }, sessionId);
      }
    })().catch((error) => {
      console.error(`VoxDesk MCP transport failed: ${error.message}`);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  return { server, sessions };
}
