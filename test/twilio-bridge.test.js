import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { pcmWav } from "../audio-codec.js";
import {
  createTwilioWebhookServer,
  isValidTwilioSignature,
  TwilioPhoneBridge,
  twilioRequestSignature
} from "../twilio-phone-bridge.js";

test("Twilio streams bridge phone audio to local speech and back, validating callbacks", async () => {
  let createdCall;
  let spokenUtterance;
  let endedCall;
  const apiServer = createServer(async (request, response) => {
    const body = new URLSearchParams(await new Promise((resolve) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    }));
    assert.match(request.headers.authorization, /^Basic /);
    if (request.url.endsWith("/Calls.json")) {
      createdCall = body;
      response.writeHead(201, { "content-type": "application/json" });
      response.end(JSON.stringify({ sid: "CA1234567890" }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "completed" }));
  });
  apiServer.listen(0, "127.0.0.1");
  await once(apiServer, "listening");
  const apiPort = apiServer.address().port;
  let spokenVoice;
  const bridge = new TwilioPhoneBridge({
    config: {
      TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
      TWILIO_AUTH_TOKEN: "test-auth-token",
      TWILIO_FROM_NUMBER: "+14155550100",
      TWILIO_PUBLIC_URL: "https://calls.example.test"
    },
    fetchImpl: (url, options) => fetch(`http://127.0.0.1:${apiPort}${new URL(url).pathname}`, options),
    onGreeting: async () => "Hello, this is a test AI call.",
    onUtterance: async (_call, wav) => {
      spokenUtterance = wav;
      return { answer: "I heard you." };
    },
    synthesize: async (_text, _language, voice) => {
      spokenVoice = voice;
      return pcmWav(Int16Array.from({ length: 1600 }, () => 1200), 8000);
    },
    onEnded: async (call) => { endedCall = call.status; }
  });
  const webhook = createTwilioWebhookServer(bridge);
  webhook.server.listen(0, "127.0.0.1");
  await once(webhook.server, "listening");
  const webhookPort = webhook.server.address().port;
  const socket = new WebSocket(`ws://127.0.0.1:${webhookPort}/api/twilio/media`, {
    headers: {
      "X-Twilio-Signature": twilioRequestSignature(
        "test-auth-token",
        "https://calls.example.test/api/twilio/media"
      )
    }
  });
  let outboundAudioPackets = 0;
  socket.on("message", (raw) => {
    if (JSON.parse(raw.toString()).event === "media") outboundAudioPackets += 1;
  });
  try {
    await once(socket, "open");
    const call = await bridge.originate({
      number: "+14155550123",
      agent: { id: "agent-1", name: "Test", language: "en-US", voice: "Shraddha (local clone)", opening: "Hello" },
      sessionId: "session-1"
    });
    assert.equal(call.status, "dialing");
    assert.equal(createdCall.get("To"), "+14155550123");
    assert.match(createdCall.get("Twiml"), /wss:\/\/calls\.example\.test\/api\/twilio\/media/);
    assert.equal(createdCall.getAll("StatusCallbackEvent").length, 4);
    const token = createdCall.get("Twiml").match(/<Parameter name="token" value="([^"]+)"/)?.[1];
    assert.ok(token);
    socket.send(JSON.stringify({
      event: "start",
      start: {
        accountSid: `AC${"a".repeat(32)}`,
        streamSid: "MZ1234567890",
        callSid: "CA1234567890",
        tracks: ["inbound"],
        mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
        customParameters: { callId: call.id, token }
      }
    }));
    const greetingDeadline = Date.now() + 3000;
    while (outboundAudioPackets < 10 && Date.now() < greetingDeadline) await delay(20);
    assert.ok(outboundAudioPackets >= 10, "greeting audio was sent to Twilio");
    assert.equal(spokenVoice, "Shraddha (local clone)");
    const payload = Buffer.alloc(160, 0x00).toString("base64");
    for (let frame = 0; frame < 35; frame += 1) {
      socket.send(JSON.stringify({
        event: "media",
        streamSid: "MZ1234567890",
        media: { track: "inbound", payload }
      }));
    }
    const utteranceDeadline = Date.now() + 4000;
    while (!spokenUtterance && Date.now() < utteranceDeadline) await delay(20);
    assert.ok(spokenUtterance, "inbound Twilio audio was transcribed");
    assert.equal(spokenUtterance.toString("ascii", 0, 4), "RIFF");
    assert.equal(spokenUtterance.readUInt32LE(24), 8000);
    const replyDeadline = Date.now() + 3000;
    while (outboundAudioPackets < 20 && Date.now() < replyDeadline) await delay(20);
    assert.ok(outboundAudioPackets >= 20, "agent reply audio was sent to Twilio");

    const requestUrl = `/api/twilio/status?callId=${encodeURIComponent(call.id)}`;
    const callbackBody = new URLSearchParams({ CallSid: "CA1234567890", CallStatus: "completed" });
    const invalidCallback = await fetch(`http://127.0.0.1:${webhookPort}${requestUrl}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": "invalid"
      },
      body: callbackBody
    });
    assert.equal(invalidCallback.status, 403);
    const signature = twilioRequestSignature(
      "test-auth-token",
      `https://calls.example.test${requestUrl}`,
      Object.fromEntries(callbackBody)
    );
    const callback = await fetch(`http://127.0.0.1:${webhookPort}${requestUrl}`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": signature
      },
      body: callbackBody
    });
    assert.equal(callback.status, 204);
    assert.equal(bridge.getStatus(call.id).status, "completed");
    assert.equal(endedCall, "completed");
  } finally {
    if (socket.readyState === WebSocket.OPEN) socket.close();
    await bridge.close();
    await new Promise((resolve) => webhook.server.close(resolve));
    webhook.websocketServer.close();
    await new Promise((resolve) => apiServer.close(resolve));
  }
});

test("Twilio signature rejects altered form data", () => {
  const signature = twilioRequestSignature("secret", "https://calls.example.test/api/twilio/status", { CallStatus: "completed" });
  assert.equal(isValidTwilioSignature(
    "secret",
    "https://calls.example.test/api/twilio/status",
    { CallStatus: "completed" },
    signature
  ), true);
  assert.equal(isValidTwilioSignature(
    "secret",
    "https://calls.example.test/api/twilio/status",
    { CallStatus: "failed" },
    signature
  ), false);
});
