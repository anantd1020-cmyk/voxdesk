import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { decodeMuLaw, muLawWav, wavToMuLaw } from "./audio-codec.js";

const TERMINAL_STATES = new Set(["completed", "failed"]);
const MAX_UTTERANCE_BYTES = 15 * 8000;
const AUDIO_FRAME_BYTES = 160;
const IDLE_TIMEOUT_MS = 60 * 1000;
const MAX_CALL_DURATION_MS = 10 * 60 * 1000;

export function twilioRequestSignature(authToken, url, parameters = {}) {
  let data = url;
  for (const name of Object.keys(parameters).sort()) {
    const values = Array.isArray(parameters[name]) ? parameters[name] : [parameters[name]];
    for (const value of values) data += `${name}${value}`;
  }
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

export function isValidTwilioSignature(authToken, url, parameters, signature) {
  if (!authToken || typeof signature !== "string") return false;
  const expected = Buffer.from(twilioRequestSignature(authToken, url, parameters));
  const received = Buffer.from(signature);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function publicOrigin(value) {
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const localHostname = /^(localhost|.*\.local)$/i.test(hostname) ||
      hostname === "::1" ||
      (isIP(hostname) === 4 && (
        /^0\./.test(hostname) ||
        /^10\./.test(hostname) ||
        /^127\./.test(hostname) ||
        /^169\.254\./.test(hostname) ||
        /^192\.168\./.test(hostname) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(hostname) ||
        /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(hostname)
      )) ||
      (isIP(hostname) === 6 && /^(fc|fd|fe80:|::ffff:)/i.test(hostname));
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" ||
      url.search || url.hash || localHostname) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function xmlEscape(value) {
  return String(value).replace(/[<>&"']/g, (character) => ({
    "<": "&lt;",
    ">": "&gt;",
    "&": "&amp;",
    "\"": "&quot;",
    "'": "&apos;"
  })[character]);
}

function callStatus(status) {
  if (status === "in-progress") return "connected";
  if (status === "completed" || status === "canceled") return "completed";
  if (["busy", "failed", "no-answer"].includes(status)) return "failed";
  return status === "ringing" ? "ringing" : "dialing";
}

function openSocket(socket) {
  return socket?.readyState === WebSocket.OPEN;
}

export class TwilioPhoneBridge {
  constructor({ config = process.env, onGreeting, onUtterance, synthesize, onEnded, fetchImpl = fetch }) {
    this.config = config;
    this.onGreeting = onGreeting;
    this.onUtterance = onUtterance;
    this.synthesize = synthesize;
    this.onEnded = onEnded;
    this.fetch = fetchImpl;
    this.calls = new Map();
    this.callsBySid = new Map();
  }

  configured() {
    return Boolean(
      /^AC[0-9a-f]{32}$/i.test(this.config.TWILIO_ACCOUNT_SID || "") &&
      this.config.TWILIO_AUTH_TOKEN &&
      /^\+[1-9]\d{7,14}$/.test(this.config.TWILIO_FROM_NUMBER || "") &&
      publicOrigin(this.config.TWILIO_PUBLIC_URL)
    );
  }

  configurationStatus() {
    return {
      configured: this.configured(),
      accountConfigured: /^AC[0-9a-f]{32}$/i.test(this.config.TWILIO_ACCOUNT_SID || "") &&
        Boolean(this.config.TWILIO_AUTH_TOKEN),
      publicUrlConfigured: Boolean(publicOrigin(this.config.TWILIO_PUBLIC_URL)),
      callerIdConfigured: /^\+[1-9]\d{7,14}$/.test(this.config.TWILIO_FROM_NUMBER || "")
    };
  }

  getPublicUrl(pathAndQuery) {
    const origin = publicOrigin(this.config.TWILIO_PUBLIC_URL);
    if (!origin) throw new Error("Set TWILIO_PUBLIC_URL to a public HTTPS origin before enabling phone calls.");
    return new URL(pathAndQuery, `${origin}/`).toString();
  }

  validateWebhook(pathAndQuery, parameters, signature) {
    if (!this.config.TWILIO_AUTH_TOKEN) return false;
    return isValidTwilioSignature(
      this.config.TWILIO_AUTH_TOKEN,
      this.getPublicUrl(pathAndQuery),
      parameters,
      signature
    );
  }

  async twilioRequest(path, parameters, method = "POST") {
    const accountSid = this.config.TWILIO_ACCOUNT_SID;
    const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/${path}`;
    const response = await this.fetch(url, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${accountSid}:${this.config.TWILIO_AUTH_TOKEN}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams(parameters),
      signal: AbortSignal.timeout(15000)
    });
    const text = await response.text();
    let result = {};
    try {
      result = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`Twilio returned invalid JSON (HTTP ${response.status}).`);
    }
    if (!response.ok) {
      const code = result.code ? ` (${result.code})` : "";
      throw new Error(`Twilio rejected the request${code}. Check the account, caller ID, and destination permissions.`);
    }
    return result;
  }

  async originate({ number, agent, sessionId }) {
    if (!this.configured()) throw new Error("Twilio phone calling is not configured.");
    if (!/^\+[1-9]\d{7,14}$/.test(number)) throw new Error("The phone number must use international E.164 format.");
    if ([...this.calls.values()].some((call) => !TERMINAL_STATES.has(call.status))) {
      throw new Error("VoxDesk allows one active phone call at a time.");
    }
    const id = randomUUID();
    const call = {
      id,
      sessionId,
      number,
      agent,
      status: "dialing",
      startedAt: new Date().toISOString(),
      streamToken: randomBytes(32).toString("hex"),
      preRoll: [],
      speechFrames: [],
      speechActive: false,
      isSpeaking: false,
      isProcessing: false,
      ending: false
    };
    this.calls.set(id, call);
    const streamUrl = this.getPublicUrl("/api/twilio/media").replace(/^https:/, "wss:");
    const callbackUrl = this.getPublicUrl(`/api/twilio/status?callId=${encodeURIComponent(id)}`);
    const twiml = `<Response><Connect><Stream url="${xmlEscape(streamUrl)}"><Parameter name="callId" value="${id}"/><Parameter name="token" value="${call.streamToken}"/></Stream></Connect></Response>`;
    const parameters = new URLSearchParams({
      To: number,
      From: this.config.TWILIO_FROM_NUMBER,
      Twiml: twiml,
      StatusCallback: callbackUrl,
      StatusCallbackMethod: "POST"
    });
    for (const event of ["initiated", "ringing", "answered", "completed"]) {
      parameters.append("StatusCallbackEvent", event);
    }
    try {
      const response = await this.twilioRequest(
        `Calls.json`,
        parameters
      );
      if (!response.sid) throw new Error("Twilio did not return a call ID.");
      call.twilioSid = response.sid;
      this.callsBySid.set(response.sid, call);
    } catch (error) {
      this.calls.delete(id);
      throw error;
    }
    return this.publicStatus(call);
  }

  publicStatus(call) {
    return {
      id: call.id,
      number: call.number,
      sessionId: call.sessionId,
      status: call.status,
      startedAt: call.startedAt,
      error: call.error || null
    };
  }

  getStatus(id) {
    const call = this.calls.get(id);
    return call ? this.publicStatus(call) : null;
  }

  async updateCallStatus(callId, parameters) {
    const call = this.calls.get(callId);
    if (!call || !parameters.CallSid) return false;
    if (call.twilioSid && call.twilioSid !== parameters.CallSid) return false;
    call.twilioSid = parameters.CallSid;
    this.callsBySid.set(parameters.CallSid, call);
    const state = callStatus(parameters.CallStatus);
    if (state === "connected") {
      if (!TERMINAL_STATES.has(call.status)) {
        call.status = "connected";
        call.connectedAt ||= new Date().toISOString();
      }
    } else if (state === "ringing" && !["connected", ...TERMINAL_STATES].includes(call.status)) {
      call.status = "ringing";
    } else if (TERMINAL_STATES.has(state)) {
      await this.finish(call, state, parameters.ErrorCode ? `Twilio error ${parameters.ErrorCode}.` : null, false);
    }
    return true;
  }

  async attachMediaSocket(socket) {
    let call;
    let started = false;
    socket.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        socket.close(1007, "Invalid media message");
        return;
      }
      if (message.event === "start" && !started) {
        const start = message.start || {};
        const params = start.customParameters || {};
        const candidate = this.calls.get(params.callId);
        const token = Buffer.from(String(params.token || ""));
        const expectedToken = Buffer.from(candidate?.streamToken || "");
        if (!candidate || candidate.ending || TERMINAL_STATES.has(candidate.status) ||
          token.length !== expectedToken.length ||
          !timingSafeEqual(token, expectedToken) ||
          start.accountSid !== this.config.TWILIO_ACCOUNT_SID ||
          typeof start.callSid !== "string" ||
          typeof start.streamSid !== "string" ||
          (candidate.twilioSid && candidate.twilioSid !== start.callSid) ||
          start.mediaFormat?.encoding !== "audio/x-mulaw" ||
          start.mediaFormat?.sampleRate !== 8000 ||
          start.mediaFormat?.channels !== 1 ||
          !Array.isArray(start.tracks) || !start.tracks.includes("inbound")) {
          socket.close(1008, "Invalid Twilio call stream");
          return;
        }
        call = candidate;
        started = true;
        call.twilioSid = start.callSid;
        call.streamSid = start.streamSid;
        call.socket = socket;
        this.callsBySid.set(start.callSid, call);
        call.status = "connected";
        call.connectedAt = new Date().toISOString();
        call.maxTimer = setTimeout(() => this.finish(call, "completed", "Maximum call duration reached.", true), MAX_CALL_DURATION_MS);
        call.maxTimer.unref?.();
        this.resetIdleTimer(call);
        this.onGreeting(call)
          .then((greeting) => this.speak(call, greeting))
          .catch((error) => {
            console.error(`Twilio call greeting failed: ${error.message}`);
            this.finish(call, "failed", error.message, true).catch((finishError) => {
              console.error(`Twilio call cleanup failed: ${finishError.message}`);
            });
          });
        return;
      }
      if (message.event === "media" && started && call && message.streamSid === call.streamSid &&
        message.media?.track === "inbound" && !call.isSpeaking && !call.isProcessing) {
        const payload = Buffer.from(String(message.media.payload || ""), "base64");
        if (payload.length > 0 && payload.length <= 16000) this.acceptAudio(call, payload);
        return;
      }
      if (message.event === "dtmf" && started && call && message.streamSid === call.streamSid &&
        message.dtmf?.digit === "#") {
        this.finish(call, "completed", null, true)
          .catch((error) => console.error(`Twilio DTMF hang-up failed: ${error.message}`));
        return;
      }
      if (message.event === "stop" && started && call) {
        this.finish(call, call.status === "connected" ? "completed" : "failed", null, false)
          .catch((error) => console.error(`Twilio stream cleanup failed: ${error.message}`));
      }
    });
    socket.on("close", () => {
      if (call && !call.ending && !TERMINAL_STATES.has(call.status)) {
        this.finish(call, call.status === "connected" ? "completed" : "failed", null, false)
          .catch((error) => console.error(`Twilio stream cleanup failed: ${error.message}`));
      }
    });
    socket.on("error", (error) => {
      console.warn(`Twilio media stream error: ${error.message}`);
    });
  }

  acceptAudio(call, payload) {
    let energy = 0;
    for (const value of payload) energy += Math.abs(decodeMuLaw(value));
    const voiced = energy / payload.length > 520;
    if (!call.speechActive) {
      call.preRoll.push(payload);
      if (call.preRoll.length > 12) call.preRoll.shift();
      if (!voiced) return;
      call.speechActive = true;
      call.speechFrames = [...call.preRoll];
      call.preRoll = [];
    } else {
      call.speechFrames.push(payload);
    }
    if (voiced) {
      clearTimeout(call.silenceTimer);
      call.silenceTimer = setTimeout(() => this.flushUtterance(call), 900);
      call.silenceTimer.unref?.();
    }
    const utteranceBytes = call.speechFrames.reduce((total, frame) => total + frame.length, 0);
    if (utteranceBytes >= MAX_UTTERANCE_BYTES) this.flushUtterance(call);
  }

  flushUtterance(call) {
    clearTimeout(call.silenceTimer);
    if (!call.speechFrames.length || call.isProcessing || call.isSpeaking || call.ending) return;
    const audio = Buffer.concat(call.speechFrames);
    call.speechFrames = [];
    call.speechActive = false;
    call.isProcessing = true;
    this.resetIdleTimer(call);
    this.onUtterance(call, muLawWav(audio)).then(async (reply) => {
      if (reply?.answer) await this.speak(call, reply.answer);
      if (reply?.hangup) await this.finish(call, "completed", null, true);
      else this.resetIdleTimer(call);
    }).catch(async (error) => {
      console.error(`Twilio conversation processing failed: ${error.message}`);
      try {
        await this.speak(call, "I'm sorry, I'm having a technical problem. Please call back later.");
      } catch (speechError) {
        console.error(`Twilio error message speech failed: ${speechError.message}`);
      }
      await this.finish(call, "failed", error.message, true);
    }).finally(() => {
      call.isProcessing = false;
    });
  }

  async sendMedia(call, payload) {
    if (!openSocket(call.socket)) throw new Error("Twilio media stream is not connected.");
    const message = JSON.stringify({
      event: "media",
      streamSid: call.streamSid,
      media: { payload: payload.toString("base64") }
    });
    await new Promise((resolve, reject) => {
      call.socket.send(message, (error) => error ? reject(error) : resolve());
    });
  }

  async speak(call, text) {
    if (TERMINAL_STATES.has(call.status) || !openSocket(call.socket)) return;
    call.isSpeaking = true;
    call.preRoll = [];
    call.speechFrames = [];
    call.speechActive = false;
    try {
      const audio = wavToMuLaw(await this.synthesize(text, call.agent.language, call.agent.voice));
      for (let offset = 0; offset < audio.length; offset += AUDIO_FRAME_BYTES) {
        if (!openSocket(call.socket) || call.ending) break;
        const frame = Buffer.alloc(AUDIO_FRAME_BYTES, 0xff);
        audio.copy(frame, 0, offset, Math.min(offset + AUDIO_FRAME_BYTES, audio.length));
        await this.sendMedia(call, frame);
        await delay(20);
      }
    } finally {
      call.isSpeaking = false;
      call.preRoll = [];
      call.speechFrames = [];
      call.speechActive = false;
      this.resetIdleTimer(call);
    }
  }

  resetIdleTimer(call) {
    clearTimeout(call.idleTimer);
    if (call.ending || TERMINAL_STATES.has(call.status)) return;
    call.idleTimer = setTimeout(() => this.finish(call, "completed", "Call ended after a period of silence.", true), IDLE_TIMEOUT_MS);
    call.idleTimer.unref?.();
  }

  async hangup(id) {
    const call = this.calls.get(id);
    if (!call || TERMINAL_STATES.has(call.status)) return call ? this.publicStatus(call) : null;
    if (call.twilioSid) await this.twilioRequest(`Calls/${encodeURIComponent(call.twilioSid)}.json`, { Status: "completed" });
    await this.finish(call, "completed", null, false);
    return this.publicStatus(call);
  }

  async finish(call, status, error = null, hangupProvider = false) {
    if (call.ending) return;
    call.ending = true;
    call.status = status;
    call.error = error;
    call.endedAt = new Date().toISOString();
    clearTimeout(call.silenceTimer);
    clearTimeout(call.idleTimer);
    clearTimeout(call.maxTimer);
    if (hangupProvider && call.twilioSid) {
      try {
        await this.twilioRequest(`Calls/${encodeURIComponent(call.twilioSid)}.json`, { Status: "completed" });
      } catch (hangupError) {
        console.error(`Could not end Twilio call: ${hangupError.message}`);
      }
    }
    if (openSocket(call.socket)) call.socket.close(1000, "Call ended");
    await this.onEnded(call).catch((callbackError) => {
      console.error(`Twilio session cleanup failed: ${callbackError.message}`);
    });
  }

  async close() {
    await Promise.all([...this.calls.values()]
      .filter((call) => !call.ending && !TERMINAL_STATES.has(call.status))
      .map((call) => this.finish(call, "completed", "VoxDesk is shutting down.", true)));
  }
}

export function createTwilioWebhookServer(phoneBridge) {
  const websocketServer = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (request.method !== "POST" || url.pathname !== "/api/twilio/status") {
      response.writeHead(404);
      response.end();
      return;
    }
    void (async () => {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 65536) {
          response.writeHead(413);
          response.end();
          return;
        }
        chunks.push(chunk);
      }
      const parameters = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
      const requestUrl = `${url.pathname}${url.search}`;
      if (!phoneBridge.validateWebhook(requestUrl, parameters, request.headers["x-twilio-signature"])) {
        response.writeHead(403);
        response.end();
        return;
      }
      const callId = url.searchParams.get("callId");
      if (callId) await phoneBridge.updateCallStatus(callId, parameters);
      response.writeHead(204);
      response.end();
    })().catch((error) => {
      console.error(`Twilio status callback failed: ${error.message}`);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url, "http://localhost");
    const requestUrl = `${url.pathname}${url.search}`;
    if (url.pathname !== "/api/twilio/media" ||
      !phoneBridge.validateWebhook(requestUrl, {}, request.headers["x-twilio-signature"])) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    websocketServer.handleUpgrade(request, socket, head, (client) => {
      phoneBridge.attachMediaSocket(client);
    });
  });
  return { server, websocketServer };
}
