import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import path from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { test, after } from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const dataDirectory = await mkdtemp(path.join(tmpdir(), "voxdesk-api-test-"));
await writeFile(path.join(dataDirectory, "sessions.json"), "\uFEFF[]", "utf8");
let receivedTranscription = false;
let sessionAnalysisRequests = 0;
let invalidSessionAnalysisResponse = false;
let mcpToolChatCalls = 0;
const ollamaPrompts = [];
const transcriptionServer = createHttpServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  if (req.url === "/mcp") {
    const rpc = JSON.parse(body.toString());
    if (rpc.method === "initialize") {
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "test-mcp-session"
      });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          protocolVersion: rpc.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "test-server", version: "1.0" }
        }
      }));
      return;
    }
    if (rpc.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (rpc.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "test-mcp-session" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { tools: [{ name: "echo", description: "Return the supplied value", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { text: { type: "string" } } } }] }
      }));
      return;
    }
    if (rpc.method === "tools/call") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { content: [{ type: "text", text: rpc.params.arguments.text }], isError: false }
      }));
      return;
    }
    res.writeHead(400);
    res.end();
    return;
  }
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ state: "ready", transcriptionAvailable: true, synthesisAvailable: true }));
    return;
  }
  if (req.url.startsWith("/transcribe")) {
    receivedTranscription = req.headers["content-type"] === "audio/webm" && body.toString() === "test audio";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ text: "The caller said hello." }));
    return;
  }
  if (req.url.startsWith("/synthesize")) {
    res.writeHead(200, { "content-type": "audio/wav" });
    res.end(Buffer.from("RIFF-test-audio"));
    return;
  }
  if (req.url === "/api/tags") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ models: [{ name: "qwen2.5:3b" }] }));
    return;
  }
  if (req.url === "/api/chat") {
    const request = JSON.parse(body.toString());
    mcpToolChatCalls += 1;
    const toolResult = request.messages.find((message) => message.role === "tool");
    const message = toolResult
      ? { role: "assistant", content: "Used MCP result: hello from model" }
      : {
          role: "assistant",
          content: "",
          tool_calls: [{
            function: {
              name: request.tools[0].function.name,
              arguments: { text: "hello from model" }
            }
          }]
        };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ message }));
    return;
  }
  if (req.url === "/api/generate") {
    const request = JSON.parse(body.toString());
    ollamaPrompts.push(request.prompt);
    const response = request.prompt.includes("Analyze this completed conversation")
      ? (() => {
          sessionAnalysisRequests += 1;
          if (invalidSessionAnalysisResponse) return "{invalid json";
          return JSON.stringify({
            overallScore: 8,
            overallFeedback: "The agent was clear and gave a useful next step.",
            strengths: ["Clear greeting"],
            improvementAreas: ["Ask one additional discovery question"],
            reportCard: [
              { criterion: "Caller empathy", score: 8, note: "Acknowledged the caller's concern." },
              { criterion: "Next step clarity", score: 8, note: "Offered a practical follow-up." }
            ],
            extractionResults: { interested: true }
          });
        })()
      : request.prompt.includes("voice-agent configuration")
        ? JSON.stringify({
            name: "Appointment Helper",
            type: "appointment-booking",
            description: "Helps callers book a time with the team.",
            userInstructions: "Share a preferred date and the team will confirm.",
            opening: "Hello, I'm an AI assistant. How can I help with an appointment?",
            details: "The team confirms all requested appointment times.",
            closing: "Thank you. The team will confirm your request.",
            instructions: "Be warm, ask one question at a time, and clearly identify as AI.",
            scenarioFlow: "1. Ask which service is needed. 2. Ask for a preferred date.",
            language: "en-US",
            voice: "Natural female voice (local)",
            transcriptionLanguage: "default",
            aiModel: "",
            sessionAnalysis: { rubric: "Clarity\nNext step", extractionVars: [] }
          })
        : request.prompt.includes("support-hours.md")
          ? "Support is available Monday through Friday from 9 AM to 5 PM."
          : "";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ response }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "Unexpected speech request." }));
});
await new Promise((resolve) => transcriptionServer.listen(0, "127.0.0.1", resolve));
const transcriptionUrl = `http://127.0.0.1:${transcriptionServer.address().port}`;

async function getFreePort() {
  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

const port = await getFreePort();
const voxdeskMcpPort = await getFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const serverProcess = spawn(process.execPath, ["server.js"], {
  cwd: projectRoot,
  env: {
    ...process.env,
    PORT: String(port),
    VOXDESK_MCP_PORT: String(voxdeskMcpPort),
    VOXDESK_MCP_TOKEN: "test-voxdesk-mcp-token-with-at-least-32-characters",
    DATA_DIR: dataDirectory,
    OLLAMA_URL: transcriptionUrl,
    LOCAL_SPEECH_ENABLED: "false",
    LOCAL_SPEECH_URL: transcriptionUrl,
    GOOGLE_OAUTH_CLIENT_ID: "",
    GOOGLE_OAUTH_CLIENT_SECRET: "",
    GOOGLE_TOKEN_ENCRYPTION_KEY: "",
    BROWSERBASE_API_KEY: "",
    BROWSERBASE_PROJECT_ID: "",
    MCP_ALLOW_PRIVATE_NETWORK: "false",
    MCP_ALLOW_WRITE_TOOLS: "false",
    TWILIO_ACCOUNT_SID: "",
    TWILIO_AUTH_TOKEN: "",
    TWILIO_FROM_NUMBER: "",
    TWILIO_PUBLIC_URL: "",
    BASE_URL: "https://voice.example.test"
  },
  stdio: "ignore"
});

after(async () => {
  if (serverProcess.exitCode === null) {
    const exited = once(serverProcess, "exit");
    serverProcess.kill();
    await exited;
  }
  await new Promise((resolve, reject) => transcriptionServer.close((error) => error ? reject(error) : resolve()));
  await rm(dataDirectory, { recursive: true, force: true });
});

async function waitForServer() {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (serverProcess.exitCode !== null) throw new Error(`Server exited with code ${serverProcess.exitCode}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Server did not become ready.");
}

async function jsonRequest(url, options) {
  const response = await fetch(`${baseUrl}${url}`, options);
  const body = response.status === 204 ? null : await response.json();
  return { response, body };
}

test("agent CRUD, chat, session history, publishing, and analytics", async () => {
  await waitForServer();
  const initialAgents = await jsonRequest("/api/agents");
  assert.equal(initialAgents.response.status, 200);
  assert.equal(initialAgents.body.length, 3);
  const twilioStatus = await jsonRequest("/api/integrations/twilio/status");
  assert.deepEqual(twilioStatus.body, {
    configured: false,
    accountConfigured: false,
    publicUrlConfigured: false,
    callerIdConfigured: false,
    webhookListening: false
  });
  const platformMcpStatus = await jsonRequest("/api/integrations/voxdesk-mcp/status");
  assert.equal(platformMcpStatus.body.configured, true);
  assert.equal(platformMcpStatus.body.listening, true);
  const unauthenticatedPlatformMcp = await fetch(platformMcpStatus.body.endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  });
  assert.equal(unauthenticatedPlatformMcp.status, 401);
  const platformMcpInitialize = await fetch(platformMcpStatus.body.endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer test-voxdesk-mcp-token-with-at-least-32-characters"
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } })
  });
  assert.equal(platformMcpInitialize.status, 200);
  const platformMcpSessionId = platformMcpInitialize.headers.get("mcp-session-id");
  assert.ok(platformMcpSessionId);
  const platformMcpTools = await fetch(platformMcpStatus.body.endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer test-voxdesk-mcp-token-with-at-least-32-characters",
      "mcp-session-id": platformMcpSessionId
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
  });
  assert.equal(platformMcpTools.status, 200);
  assert.ok(JSON.parse(await platformMcpTools.text()).result.tools.some((tool) => tool.name === "create_agent"));
  const platformMcpAnalytics = await fetch(platformMcpStatus.body.endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer test-voxdesk-mcp-token-with-at-least-32-characters",
      "mcp-session-id": platformMcpSessionId
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_analytics", arguments: {} } })
  });
  assert.equal(platformMcpAnalytics.status, 200);
  assert.equal(JSON.parse(await platformMcpAnalytics.text()).result.structuredContent.totalAgents, 3);
  const meetStatus = await jsonRequest("/api/meet/status");
  assert.equal(meetStatus.body.status, "stopped");
  const invalidMeetLink = await jsonRequest("/api/meet/join", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ meetingUrl: "https://example.com/abc-defg-hij", agentId: "lead-qualifier", participantsConsent: true })
  });
  assert.equal(invalidMeetLink.response.status, 400);
  const unconsentedMeetJoin = await jsonRequest("/api/meet/join", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ meetingUrl: "https://meet.google.com/abc-defg-hij", agentId: "lead-qualifier" })
  });
  assert.equal(unconsentedMeetJoin.response.status, 400);

  const invalidAgent = await jsonRequest("/api/agents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "", language: "en-US" })
  });
  assert.equal(invalidAgent.response.status, 400);
  const agentDraft = await jsonRequest("/api/agents/draft", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Create a scheduling agent that offers a human follow-up.", language: "en-US" })
  });
  assert.equal(agentDraft.response.status, 200);
  assert.equal(agentDraft.body.draft.name, "Appointment Helper");
  assert.equal(agentDraft.body.draft.type, "appointment-booking");
  assert.equal(agentDraft.body.draft.userInstructions, "Share a preferred date and the team will confirm.");
  assert.equal(agentDraft.body.draft.sessionAnalysis.rubric, "Clarity\nNext step");
  assert.match(agentDraft.body.draft.scenarioFlow, /preferred date/i);
  const editedAgentDraft = await jsonRequest("/api/agents/draft", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      prompt: "Improve the opening and keep the existing coaching settings.",
      language: "en-US",
      current: {
        name: "Existing Coach",
        type: "training",
        description: "An existing agent",
        userInstructions: "Keep it supportive.",
        instructions: "Be patient.",
        scenarioFlow: "Ask before offering advice.",
        memoryEnabled: true,
        browserbaseEnabled: false,
        mcpServerIds: [],
        slidesUrl: "",
        sessionAnalysis: { rubric: "Existing rubric", extractionVars: [] }
      }
    })
  });
  assert.equal(editedAgentDraft.response.status, 200);
  assert.equal(editedAgentDraft.body.draft.memoryEnabled, true);
  assert.equal(editedAgentDraft.body.draft.type, "appointment-booking");

  const yamlConfig = await jsonRequest("/api/agents/yaml", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "encode", agent: agentDraft.body.draft })
  });
  assert.equal(yamlConfig.response.status, 200);
  assert.match(yamlConfig.body.yaml, /userInstructions:/);
  const parsedYamlConfig = await jsonRequest("/api/agents/yaml", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "decode", yaml: yamlConfig.body.yaml })
  });
  assert.equal(parsedYamlConfig.response.status, 200);
  assert.equal(parsedYamlConfig.body.agent.name, "Appointment Helper");
  assert.equal(parsedYamlConfig.body.agent.userInstructions, agentDraft.body.draft.userInstructions);
  const invalidYamlConfig = await jsonRequest("/api/agents/yaml", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "decode", yaml: "name: [unterminated" })
  });
  assert.equal(invalidYamlConfig.response.status, 400);
  const invalidAgentDraft = await jsonRequest("/api/agents/draft", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "", language: "en-US" })
  });
  assert.equal(invalidAgentDraft.response.status, 400);
  const invalidExtractionConfig = await jsonRequest("/api/agents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Invalid extraction agent",
      sessionAnalysis: { extractionVars: [{ name: "bad name", description: "Invalid name", type: "text" }] }
    })
  });
  assert.equal(invalidExtractionConfig.response.status, 400);
  const invalidMemoryConfig = await jsonRequest("/api/agents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Invalid memory agent", memoryEnabled: "yes" })
  });
  assert.equal(invalidMemoryConfig.response.status, 400);
  const invalidSlidesUrl = await jsonRequest("/api/agents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Invalid Slides agent", slidesUrl: "https://example.com/presentation" })
  });
  assert.equal(invalidSlidesUrl.response.status, 400);
  const invalidPhoneNumber = await jsonRequest("/api/dial", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ number: "5551234", agentId: "lead-qualifier", consentConfirmed: true })
  });
  assert.equal(invalidPhoneNumber.response.status, 400);
  const unconsentedPhoneCall = await jsonRequest("/api/dial", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ number: "+14155550123", agentId: "lead-qualifier" })
  });
  assert.equal(unconsentedPhoneCall.response.status, 400);
  const unconfiguredPhoneCall = await jsonRequest("/api/dial", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ number: "+14155550123", agentId: "lead-qualifier", consentConfirmed: true })
  });
  assert.equal(unconfiguredPhoneCall.response.status, 503);
  const googleStatus = await jsonRequest("/api/integrations/google/status");
  assert.equal(googleStatus.response.status, 200);
  assert.equal(googleStatus.body.configured, false);
  const googleConnect = await jsonRequest("/api/integrations/google/connect");
  assert.equal(googleConnect.response.status, 503);
  const invalidSpreadsheet = await jsonRequest("/api/integrations/google/sheets/export", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ spreadsheetId: "invalid" })
  });
  assert.equal(invalidSpreadsheet.response.status, 400);
  const browserbaseStatus = await jsonRequest("/api/integrations/browserbase/status");
  assert.equal(browserbaseStatus.body.configured, false);
  const blockedBrowserUrl = await jsonRequest("/api/integrations/browserbase/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ startUrl: "http://127.0.0.1:3000/" })
  });
  assert.equal(blockedBrowserUrl.response.status, 400);
  const browserbaseUnconfigured = await jsonRequest("/api/integrations/browserbase/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ startUrl: "https://example.com/" })
  });
  assert.equal(browserbaseUnconfigured.response.status, 503);
  const mcpServerResult = await jsonRequest("/api/mcp/servers", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Test MCP", url: `${transcriptionUrl}/mcp` })
  });
  assert.equal(mcpServerResult.response.status, 201);
  const mcpTest = await jsonRequest(`/api/mcp/servers/${mcpServerResult.body.id}/test`, { method: "POST" });
  assert.equal(mcpTest.response.status, 200);
  assert.equal(mcpTest.body.tools[0].name, "echo");
  const disabledMcpTool = await jsonRequest(`/api/mcp/servers/${mcpServerResult.body.id}/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "echo", arguments: { text: "hello" } })
  });
  assert.equal(disabledMcpTool.response.status, 403);
  const enabledMcpTools = await jsonRequest(`/api/mcp/servers/${mcpServerResult.body.id}/tools`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabledTools: ["echo"] })
  });
  assert.deepEqual(enabledMcpTools.body.enabledTools, ["echo"]);
  const mcpCall = await jsonRequest(`/api/mcp/servers/${mcpServerResult.body.id}/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "echo", arguments: { text: "hello from MCP" } })
  });
  assert.equal(mcpCall.response.status, 200);
  assert.match(mcpCall.body.result, /hello from MCP/);
  const missingProductInfo = await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "इस प्रोडक्ट के बारे में बताइए।", agentId: "product-guide" })
  });
  assert.match(missingProductInfo.body.answer, /इस प्रोडक्ट के बारे में पक्की जानकारी अभी उपलब्ध नहीं है/);

  const created = await jsonRequest("/api/agents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Test scheduling agent",
      type: "appointment-booking",
      aiModel: "qwen2.5:3b",
      description: "Helps callers find a next step.",
      userInstructions: "Ask for one preferred date, then wait for the caller.",
      language: "en-US",
      transcriptionLanguage: "hi-IN",
      opening: "Hello, how can I help?",
      details: "I can explain the scheduling options and arrange a human follow-up.",
      slidesUrl: "https://docs.google.com/presentation/d/abcdefghijklmnopqrstuvwx/edit",
      closing: "Thank you.",
      instructions: "Be polite and never invent information.",
      scenarioFlow: "1. Ask the caller's goal. 2. Offer a human follow-up.",
      sessionAnalysis: {
        rubric: "Caller empathy\nNext step clarity",
        extractionVars: [{ name: "interested", description: "Did the caller express interest?", type: "boolean" }]
      },
      memoryEnabled: true
    })
  });
  assert.equal(created.response.status, 201);
  assert.ok(created.body.id);
  assert.equal(created.body.type, "appointment-booking");
  assert.equal(created.body.aiModel, "qwen2.5:3b");
  assert.equal(created.body.userInstructions, "Ask for one preferred date, then wait for the caller.");
  assert.equal(created.body.transcriptionLanguage, "hi-IN");
  assert.equal(created.body.scenarioFlow, "1. Ask the caller's goal. 2. Offer a human follow-up.");
  assert.equal(created.body.slidesUrl, "https://docs.google.com/presentation/d/abcdefghijklmnopqrstuvwx/edit");
  const savedVersion = await jsonRequest(`/api/agents/${created.body.id}/versions`, { method: "POST" });
  assert.equal(savedVersion.response.status, 201);
  const versionList = await jsonRequest(`/api/agents/${created.body.id}/versions`);
  assert.equal(versionList.body.length, 1);
  assert.equal(versionList.body[0].name, created.body.name);
  const knowledgeUpload = await jsonRequest(`/api/agents/${created.body.id}/knowledge`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "support-hours.md",
      content: "Support hours are Monday through Friday from 9 AM to 5 PM, India Standard Time."
    })
  });
  assert.equal(knowledgeUpload.response.status, 201);
  const knowledgeList = await jsonRequest(`/api/agents/${created.body.id}/knowledge`);
  assert.equal(knowledgeList.body[0].name, "support-hours.md");
  const invalidKnowledgeUpload = await jsonRequest(`/api/agents/${created.body.id}/knowledge`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "empty.txt", content: "" })
  });
  assert.equal(invalidKnowledgeUpload.response.status, 400);

  const sessionResult = await jsonRequest("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentId: created.body.id, participantKey: "learner-014" })
  });
  assert.equal(sessionResult.response.status, 201);
  assert.equal(sessionResult.body.analysisConfig.rubric, "Caller empathy\nNext step clarity");
  assert.equal(sessionResult.body.participantKey, "learner-014");
  assert.equal(sessionResult.body.analysisStatus, "pending");
  const noConsentRecording = await fetch(`${baseUrl}/api/sessions/${sessionResult.body.id}/recording`, {
    method: "POST",
    headers: { "content-type": "audio/webm" },
    body: Buffer.from("audio without consent")
  });
  assert.equal(noConsentRecording.status, 403);
  const consentedRecordingSession = await jsonRequest("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentId: created.body.id, recordingConsent: true })
  });
  assert.equal(consentedRecordingSession.response.status, 201);
  assert.equal(consentedRecordingSession.body.recordingConsent, true);
  const recordingUpload = await fetch(`${baseUrl}/api/sessions/${consentedRecordingSession.body.id}/recording`, {
    method: "POST",
    headers: { "content-type": "audio/webm" },
    body: Buffer.from("mock local webm audio")
  });
  assert.equal(recordingUpload.status, 201);
  const savedRecording = await fetch(`${baseUrl}/api/sessions/${consentedRecordingSession.body.id}/recording`);
  assert.equal(savedRecording.status, 200);
  assert.equal(savedRecording.headers.get("content-type"), "audio/webm");
  assert.equal(await savedRecording.text(), "mock local webm audio");
  const duplicateRecording = await fetch(`${baseUrl}/api/sessions/${consentedRecordingSession.body.id}/recording`, {
    method: "POST",
    headers: { "content-type": "audio/webm" },
    body: Buffer.from("duplicate recording")
  });
  assert.equal(duplicateRecording.status, 409);
  const activeAnalysis = await jsonRequest(`/api/sessions/${sessionResult.body.id}/analyze`, { method: "POST" });
  assert.equal(activeAnalysis.response.status, 409);

  const chat = await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "Who are you?",
      agentId: created.body.id,
      sessionId: sessionResult.body.id
    })
  });
  assert.equal(chat.response.status, 200);
  assert.match(chat.body.answer, /AI assistant/i);
  assert.match(chat.body.notice, /built-in.*replies/i);
  const knowledgeChat = await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "What are our support hours?",
      agentId: created.body.id,
      sessionId: sessionResult.body.id
    })
  });
  assert.equal(knowledgeChat.response.status, 200);
  assert.ok(ollamaPrompts.some((prompt) =>
    prompt.includes("support-hours.md") && prompt.includes("Monday through Friday from 9 AM to 5 PM")
  ));

  const whyCall = await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "Why you call me?", agentId: created.body.id, sessionId: sessionResult.body.id })
  });
  assert.match(whyCall.body.answer, /calling to introduce this service/i);
  assert.notEqual(whyCall.body.answer, chat.body.answer);

  const details = await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "Tell me more.", agentId: created.body.id, sessionId: sessionResult.body.id })
  });
  assert.match(details.body.answer, /scheduling options/i);

  const repeatedDetails = await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "Tell me more.", agentId: created.body.id, sessionId: sessionResult.body.id })
  });
  assert.notEqual(repeatedDetails.body.answer, details.body.answer);
  assert.match(repeatedDetails.body.answer, /what would you like to know first/i);

  const pricing = await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "How much does it cost?", agentId: created.body.id, sessionId: sessionResult.body.id })
  });
  assert.match(pricing.body.answer, /don't have confirmed pricing/i);

  const stop = await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "Please stop calling me.", agentId: created.body.id, sessionId: sessionResult.body.id })
  });
  assert.match(stop.body.answer, /won't push further/i);

  const history = await jsonRequest("/api/sessions");
  assert.equal(history.body.length, 2);
  assert.equal(history.body.find((session) => session.id === sessionResult.body.id).messages.length, 14);
  const updatedLanguage = await jsonRequest(`/api/agents/${created.body.id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...created.body, language: "hi-IN" })
  });
  assert.equal(updatedLanguage.body.language, "hi-IN");
  const restoredVersion = await jsonRequest(`/api/agents/${created.body.id}/versions/${versionList.body[0].id}/restore`, { method: "POST" });
  assert.equal(restoredVersion.response.status, 200);
  assert.equal(restoredVersion.body.language, "en-US");
  await jsonRequest(`/api/agents/${created.body.id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...created.body, language: "hi-IN" })
  });
  const hindiReply = await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "आप कौन हैं?",
      agentId: created.body.id,
      sessionId: sessionResult.body.id
    })
  });
  assert.match(hindiReply.body.answer, /मैं/);
  const persistedAgent = await jsonRequest(`/api/agents/${created.body.id}`);
  assert.equal(persistedAgent.body.language, "hi-IN");
  const hindiPriceReply = await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "इसकी कीमत कितनी है?",
      agentId: created.body.id,
      sessionId: sessionResult.body.id
    })
  });
  assert.match(hindiPriceReply.body.answer, /कीमत की पक्की जानकारी नहीं/);

  const speechStatus = await jsonRequest("/api/speech/status");
  assert.equal(speechStatus.body.transcriptionAvailable, true);
  assert.equal(speechStatus.body.synthesisAvailable, true);
  assert.equal(speechStatus.body.state, "ready");
  const transcription = await jsonRequest("/api/transcribe?language=en-US", {
    method: "POST",
    headers: { "content-type": "audio/webm" },
    body: Buffer.from("test audio")
  });
  assert.equal(transcription.response.status, 200);
  assert.equal(transcription.body.text, "The caller said hello.");
  assert.equal(receivedTranscription, true);
  const autoLanguageTranscription = await jsonRequest("/api/transcribe", {
    method: "POST",
    headers: { "content-type": "audio/wav" },
    body: Buffer.from("test audio")
  });
  assert.equal(autoLanguageTranscription.response.status, 200);
  assert.equal(autoLanguageTranscription.body.text, "The caller said hello.");
  const speech = await fetch(`${baseUrl}/api/speech/synthesize`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Hello.", language: "en-US" })
  });
  assert.equal(speech.status, 200);
  assert.equal(speech.headers.get("content-type"), "audio/wav");
  assert.equal(await speech.text(), "RIFF-test-audio");
  const invalidSpeechRate = await jsonRequest("/api/speech/synthesize", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "Hello.", language: "en-US", rate: 2 })
  });
  assert.equal(invalidSpeechRate.response.status, 400);

  const completed = await jsonRequest(`/api/sessions/${sessionResult.body.id}/complete`, { method: "POST" });
  assert.equal(completed.body.status, "completed");
  const analyzed = await jsonRequest(`/api/sessions/${sessionResult.body.id}/analyze`, { method: "POST" });
  assert.equal(analyzed.response.status, 200);
  assert.equal(analyzed.body.analysis.overallScore, 8);
  assert.deepEqual(analyzed.body.analysis.reportCard.map((item) => item.criterion), ["Caller empathy", "Next step clarity"]);
  assert.equal(analyzed.body.analysis.extractionResults.interested, true);
  assert.equal(analyzed.body.session.analysisStatus, "completed");
  const fetchedSession = await jsonRequest(`/api/sessions/${sessionResult.body.id}`);
  assert.deepEqual(fetchedSession.body.analysis, analyzed.body.analysis);
  const repeatedAnalysis = await jsonRequest(`/api/sessions/${sessionResult.body.id}/analyze`, { method: "POST" });
  assert.deepEqual(repeatedAnalysis.body.analysis, analyzed.body.analysis);
  assert.equal(sessionAnalysisRequests, 1);
  const published = await jsonRequest(`/api/agents/${created.body.id}/publish`, { method: "POST" });
  assert.match(published.body.publicUrl, /^https:\/\/voice\.example\.test\/\?agent=/);

  const analytics = await jsonRequest("/api/analytics");
  assert.equal(analytics.body.totalAgents, 4);
  assert.equal(analytics.body.publishedAgents, 1);
  assert.equal(analytics.body.totalSessions, 2);
  assert.equal(analytics.body.completedSessions, 1);
  assert.equal(analytics.body.totalMessages, 18);

  const mcpAgent = await jsonRequest("/api/agents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "MCP-enabled coach",
      language: "en-US",
      description: "Answers with a read-only MCP tool.",
      details: "I can look up configured demo information.",
      mcpServerIds: [mcpServerResult.body.id]
    })
  });
  assert.equal(mcpAgent.response.status, 201);
  const mcpAgentPublish = await jsonRequest(`/api/agents/${mcpAgent.body.id}/publish`, { method: "POST" });
  assert.equal(mcpAgentPublish.response.status, 409);
  const mcpSession = await jsonRequest("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentId: mcpAgent.body.id })
  });
  const mcpChat = await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "Use the connected tool to look that up.",
      agentId: mcpAgent.body.id,
      sessionId: mcpSession.body.id
    })
  });
  assert.equal(mcpChat.response.status, 200);
  assert.match(mcpChat.body.answer, /MCP result: hello from model/);
  assert.equal(mcpToolChatCalls, 2);
  const assignedMcpRemoval = await jsonRequest(`/api/mcp/servers/${mcpServerResult.body.id}`, { method: "DELETE" });
  assert.equal(assignedMcpRemoval.response.status, 409);

  const browserbaseAgent = await jsonRequest("/api/agents", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Browserbase coach",
      language: "en-US",
      description: "Inspects an explicitly assigned Browserbase session.",
      browserbaseEnabled: true
    })
  });
  assert.equal(browserbaseAgent.response.status, 201);
  const browserbasePublish = await jsonRequest(`/api/agents/${browserbaseAgent.body.id}/publish`, { method: "POST" });
  assert.equal(browserbasePublish.response.status, 409);
  const browserbaseSession = await jsonRequest("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentId: browserbaseAgent.body.id })
  });
  const browserbaseChat = await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "Read this page for me.",
      agentId: browserbaseAgent.body.id,
      sessionId: browserbaseSession.body.id
    })
  });
  assert.equal(browserbaseChat.response.status, 503);
  assert.match(browserbaseChat.body.error, /active Browserbase session/i);

  const returningLearnerSession = await jsonRequest("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentId: created.body.id, participantKey: "LEARNER-014" })
  });
  await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "What should I practice next?",
      agentId: created.body.id,
      sessionId: returningLearnerSession.body.id
    })
  });
  assert.match(ollamaPrompts.at(-1), /Returning learner context from completed sessions:[\s\S]*Learner: Please stop calling me\./i);

  const separateLearnerSession = await jsonRequest("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentId: created.body.id, participantKey: "learner-015" })
  });
  await jsonRequest("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: "What should I practice next?",
      agentId: created.body.id,
      sessionId: separateLearnerSession.body.id
    })
  });
  assert.doesNotMatch(ollamaPrompts.at(-1), /Returning learner context from completed sessions:[\s\S]*Learner: Please stop calling me\./i);

  const retrySession = await jsonRequest("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentId: created.body.id })
  });
  await jsonRequest(`/api/sessions/${retrySession.body.id}/complete`, { method: "POST" });
  invalidSessionAnalysisResponse = true;
  const failedAnalysis = await jsonRequest(`/api/sessions/${retrySession.body.id}/analyze`, { method: "POST" });
  invalidSessionAnalysisResponse = false;
  assert.equal(failedAnalysis.response.status, 502);
  assert.match(failedAnalysis.body.error, /invalid JSON/i);
  const failedSession = await jsonRequest(`/api/sessions/${retrySession.body.id}`);
  assert.equal(failedSession.body.analysisStatus, "failed");
  assert.match(failedSession.body.analysisError, /invalid JSON/i);
  const retriedAnalysis = await jsonRequest(`/api/sessions/${retrySession.body.id}/analyze`, { method: "POST" });
  assert.equal(retriedAnalysis.response.status, 200);

  const removed = await jsonRequest(`/api/agents/${created.body.id}`, { method: "DELETE" });
  assert.equal(removed.response.status, 204);
  await jsonRequest(`/api/agents/${mcpAgent.body.id}`, { method: "DELETE" });
  await jsonRequest(`/api/agents/${browserbaseAgent.body.id}`, { method: "DELETE" });
  const removedMcpServer = await jsonRequest(`/api/mcp/servers/${mcpServerResult.body.id}`, { method: "DELETE" });
  assert.equal(removedMcpServer.response.status, 204);
  const missing = await jsonRequest(`/api/agents/${created.body.id}`);
  assert.equal(missing.response.status, 404);
});
