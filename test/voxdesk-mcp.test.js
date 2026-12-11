import assert from "node:assert/strict";
import { createVoxdeskMcpServer } from "../voxdesk-mcp.js";
import { once } from "node:events";
import { test } from "node:test";

test("VoxDesk MCP requires a bearer token and supports initialized tool calls", async () => {
  let calledTool;
  const mcp = createVoxdeskMcpServer({
    token: "test-token-with-at-least-thirty-two-characters",
    tools: [{
      name: "get_analytics",
      description: "Read workspace analytics.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false }
    }],
    callTool: async (name, args) => {
      calledTool = { name, args };
      return { totalAgents: 3 };
    }
  });
  mcp.server.listen(0, "127.0.0.1");
  await once(mcp.server, "listening");
  const endpoint = `http://127.0.0.1:${mcp.server.address().port}/mcp`;
  const headers = {
    "content-type": "application/json",
    authorization: "Bearer test-token-with-at-least-thirty-two-characters"
  };
  try {
    const unauthorized = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    });
    assert.equal(unauthorized.status, 401);

    const initialize = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    });
    assert.equal(initialize.status, 200);
    const sessionId = initialize.headers.get("mcp-session-id");
    assert.ok(sessionId);

    const list = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    });
    assert.equal(JSON.parse(await list.text()).result.tools[0].name, "get_analytics");

    const call = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, "mcp-session-id": sessionId },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_analytics", arguments: {} } })
    });
    const result = JSON.parse(await call.text());
    assert.equal(result.result.structuredContent.totalAgents, 3);
    assert.deepEqual(calledTool, { name: "get_analytics", args: {} });

    const unknownSession = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, "mcp-session-id": "unknown" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" })
    });
    assert.equal(unknownSession.status, 404);
  } finally {
    await new Promise((resolve) => mcp.server.close(resolve));
  }
});
