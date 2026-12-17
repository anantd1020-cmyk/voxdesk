let agents = [];
let sessions = [];
let selectedAgent = null;
let sessionId = null;
let previewSessionId = null;
let recognition = null;
let recorder = null;
let recorderStream = null;
let recorderChunks = [];
let previewRecorder = null;
let previewRecorderStream = null;
let previewRecorderChunks = [];
let callRecorder = null;
let callRecordingChunks = [];
let callRecordingContext = null;
let callRecordingDestination = null;
let callRecordingMicStream = null;
const callRecordingSources = new WeakSet();
let transcriptionAvailable = false;
let roomSocket = null;
let peerConnection = null;
let localStream = null;
let roomId = null;
let pendingIceCandidates = [];
let guestJoinStarted = false;
let speechPlaybackActive = false;
let speechPlaybackGeneration = 0;
let localSpeechAudio = null;
let speechRecognitionError = null;
let browserbaseSessionId = null;
let mcpServers = [];
let aiModels = [];
let agentKnowledge = [];
let pstnCallId = null;
let pstnPollTimer = null;
let pstnMessageCount = 0;
let pstnPollInProgress = false;
let meetBotPollTimer = null;
let speechRate = Number(localStorage.getItem("speechRate") || "0.95");

const $ = (id) => document.getElementById(id);
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[char]);

async function request(url, options = {}) {
  const response = await fetch(url, options);
  if (response.status === 204) return null;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || body.hint || "The request could not be completed.");
  return body;
}

function showView(name) {
  document.querySelectorAll(".view").forEach((view) => view.classList.toggle("active", view.id === `${name}View`));
  document.body.classList.toggle("studio-mode", name === "builder");
  document.querySelector(".app").classList.toggle("studio-open", name === "builder");
  document.querySelectorAll(".nav-item[data-view]").forEach((item) => item.classList.toggle("active", item.dataset.view === name));
  $("pageCrumb").textContent = ({
    dashboard: "Overview", agents: "My agents", builder: "Agent Studio", sessions: "Call history",
    analytics: "Analytics", settings: "Settings", call: "Browser call"
  })[name] || "Overview";
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function displayError(message, target = "saveMessage") {
  const element = $(target);
  if (element) element.textContent = message;
}

async function pollPstnCall() {
  if (!pstnCallId || pstnPollInProgress) return;
  pstnPollInProgress = true;
  try {
    const status = await request(`/api/phone/calls/${encodeURIComponent(pstnCallId)}`);
    const session = await request(`/api/sessions/${encodeURIComponent(status.sessionId)}`);
    for (const message of session.messages.slice(pstnMessageCount)) {
      addBubble(message.text, message.role === "assistant" ? "agent" : "caller");
    }
    pstnMessageCount = session.messages.length;
    $("callState").textContent = ({
      dialing: "Dialing",
      connected: "Live phone call",
      completed: "Phone call ended",
      failed: "Phone call failed"
    })[status.status] || status.status;
    if (status.status === "connected") {
      $("dialMessage").textContent = "The call is connected. You can follow the conversation here; press # on the phone or End phone call to stop.";
    } else if (status.status === "failed") {
      $("dialMessage").textContent = status.error || "The phone call failed. Check Twilio account and callback status.";
    }
    if (["completed", "failed"].includes(status.status)) {
      clearInterval(pstnPollTimer);
      pstnPollTimer = null;
      pstnCallId = null;
      $("hangupPstn").hidden = true;
      $("dialPstn").disabled = false;
    }
  } catch (error) {
    $("dialMessage").textContent = error.message;
  } finally {
    pstnPollInProgress = false;
  }
}

function updateAgentMcpServerOptions(selectedIds = []) {
  const select = $("agentMcpServers");
  if (!select) return;
  const selected = new Set(selectedIds);
  select.innerHTML = mcpServers.map((server) =>
    `<option value="${escapeHtml(server.id)}" ${selected.has(server.id) ? "selected" : ""}>${escapeHtml(server.name)}</option>`
  ).join("");
}

function updateStudioPublishControls(agent = selectedAgent) {
  const saved = Boolean(agent?.id);
  const published = agent?.published === true;
  $("studioPublishAgent").disabled = !saved;
  $("studioPublishAgent").textContent = published ? "Unpublish agent" : "Publish agent";
  $("studioCopyEmbed").disabled = !saved;
  $("studioPublishStatus").textContent = !saved
    ? "Save the agent before publishing."
    : published
      ? "Published. Your share link is ready."
      : "This agent is private until you publish it.";
  $("studioPublicLink").replaceChildren();
  if (published) {
    const link = document.createElement("a");
    link.href = new URL(`/?agent=${encodeURIComponent(agent.id)}`, location.origin).toString();
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = link.href;
    $("studioPublicLink").appendChild(link);
  }
}

async function refreshAgentModels() {
  const select = $("agentAiModel");
  try {
    const result = await request("/api/ai/models");
    aiModels = result.models || [];
    const selected = select.value;
    select.replaceChildren(new Option(`Workspace default (${result.defaultModel})`, ""));
    for (const model of aiModels) select.add(new Option(model, model));
    if (selected && !aiModels.includes(selected)) select.add(new Option(`${selected} (not currently installed)`, selected));
    select.value = selected;
  } catch {
    select.replaceChildren(new Option("Workspace default", ""));
  }
}

function setForm(agent = {}) {
  $("agentId").value = agent.id || "";
  $("agentName").value = agent.name || "";
  $("agentType").value = agent.type || "default";
  if (agent.aiModel && ![...$("agentAiModel").options].some((option) => option.value === agent.aiModel)) {
    $("agentAiModel").add(new Option(agent.aiModel, agent.aiModel));
  }
  $("agentAiModel").value = agent.aiModel || "";
  $("agentDescription").value = agent.description || "";
  $("agentUserInstructions").value = agent.userInstructions || "";
  $("agentLanguage").value = agent.language || "en-US";
  $("agentTranscriptionLanguage").value = agent.transcriptionLanguage || "default";
  $("agentVoice").value = agent.voice === "Default system voice"
    ? "Natural female voice (local)"
    : agent.voice || "Natural female voice (local)";
  $("agentOpening").value = agent.opening || "";
  $("agentDetails").value = agent.details || "";
  $("agentClosing").value = agent.closing || "";
  $("agentInstructions").value = agent.instructions || "";
  $("agentScenarioFlow").value = agent.scenarioFlow || "";
  $("agentMemoryEnabled").checked = agent.memoryEnabled === true;
  $("agentBrowserbaseEnabled").checked = agent.browserbaseEnabled === true;
  $("agentSlidesUrl").value = agent.slidesUrl || "";
  updateAgentMcpServerOptions(agent.mcpServerIds || []);
  $("agentRubric").value = agent.sessionAnalysis?.rubric || "";
  $("agentExtractionVars").value = (agent.sessionAnalysis?.extractionVars || [])
    .map((variable) => `${variable.name} | ${variable.description} | ${variable.type}`)
    .join("\n");
  $("builderTitle").textContent = agent.id ? "Edit your agent" : "Create an agent";
  updateStudioPublishControls(agent.id ? agent : null);
  $("saveMessage").textContent = "";
  $("previewTranscript").innerHTML = '<div class="bubble agent">Save an agent, then start a conversation here.</div>';
  previewSessionId = null;
  $("agentKnowledgeFile").disabled = !agent.id;
  $("knowledgeStatus").textContent = agent.id ? "" : "Save the agent before adding documents.";
  if (agent.id) {
    refreshAgentKnowledge(agent.id).catch((error) => {
      $("knowledgeStatus").textContent = error.message;
    });
  } else {
    agentKnowledge = [];
    $("agentKnowledgeList").replaceChildren();
  }
}

function readForm() {
  const extractionVars = $("agentExtractionVars").value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const [name = "", description = "", type = ""] = line.split("|").map((part) => part.trim());
    return { name, description, type };
  });
  return {
    name: $("agentName").value.trim(),
    type: $("agentType").value,
    aiModel: $("agentAiModel").value,
    description: $("agentDescription").value.trim(),
    userInstructions: $("agentUserInstructions").value.trim(),
    language: $("agentLanguage").value,
    transcriptionLanguage: $("agentTranscriptionLanguage").value,
    voice: $("agentVoice").value,
    opening: $("agentOpening").value.trim(),
    details: $("agentDetails").value.trim(),
    closing: $("agentClosing").value.trim(),
    instructions: $("agentInstructions").value.trim(),
    scenarioFlow: $("agentScenarioFlow").value.trim(),
    memoryEnabled: $("agentMemoryEnabled").checked,
    browserbaseEnabled: $("agentBrowserbaseEnabled").checked,
    slidesUrl: $("agentSlidesUrl").value.trim(),
    mcpServerIds: [...$("agentMcpServers").selectedOptions].map((option) => option.value),
    sessionAnalysis: {
      rubric: $("agentRubric").value.trim(),
      extractionVars
    }
  };
}

async function refreshAgentKnowledge(agentId = $("agentId").value) {
  if (!agentId) return;
  const documents = await request(`/api/agents/${encodeURIComponent(agentId)}/knowledge`);
  if ($("agentId").value !== agentId) return;
  agentKnowledge = documents;
  $("agentKnowledgeList").innerHTML = documents.length
    ? documents.map((document) => `<div class="knowledge-document"><span><strong>${escapeHtml(document.name)}</strong><small>${escapeHtml(document.characterCount)} characters</small></span><button class="button button-light" data-knowledge-action="delete" data-id="${escapeHtml(document.id)}" type="button">Remove</button></div>`).join("")
    : '<p class="muted">No documents uploaded for this agent yet.</p>';
}

function agentCard(agent) {
  const voiceLabel = agent.voice === "Default system voice" ? "Natural female voice" : agent.voice || "Natural female voice";
  return `<article class="agent-card">
    <div class="agent-card-top"><span class="agent-card-icon">${escapeHtml(agent.name.slice(0, 1).toUpperCase())}</span><span class="agent-badge ${agent.published ? "published" : ""}">${agent.published ? "Shared" : "Private"}</span></div>
    <h3>${escapeHtml(agent.name)}</h3><p>${escapeHtml(agent.description || "A voice agent ready for your instructions.")}</p>
    <div class="agent-card-meta"><span>${agent.language === "hi-IN" ? "Hindi" : "English"}</span><span>·</span><span>${escapeHtml(voiceLabel)}</span></div>
    <div class="agent-card-actions"><button class="button button-dark" data-agent-action="test" data-id="${escapeHtml(agent.id)}">Test agent</button><button class="button button-light" data-agent-action="edit" data-id="${escapeHtml(agent.id)}" aria-label="Edit ${escapeHtml(agent.name)}">Edit</button><button class="more-button" data-agent-action="more" data-id="${escapeHtml(agent.id)}" aria-label="More actions">•••</button></div>
  </article>`;
}

function bindAgentGrid(container) {
  container.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-agent-action]");
    if (!button) return;
    const agent = agents.find((item) => item.id === button.dataset.id);
    if (!agent) return;
    if (button.dataset.agentAction === "edit") {
      setForm(agent);
      showView("builder");
      return;
    }
    if (button.dataset.agentAction === "test") {
      await chooseAgent(agent, "call");
      return;
    }
    if (button.dataset.agentAction === "more") {
      const currentMenu = button.closest(".agent-card").querySelector(".agent-menu");
      document.querySelectorAll(".agent-menu").forEach((menu) => menu.remove());
      if (!currentMenu) {
        const menu = document.createElement("div");
        menu.className = "agent-menu";
        menu.innerHTML = `<button data-agent-action="share" data-id="${escapeHtml(agent.id)}">${agent.published ? "Unshare demo link" : "Create share link"}</button><button data-agent-action="embed" data-id="${escapeHtml(agent.id)}">Copy website embed code</button><button class="delete-action" data-agent-action="delete" data-id="${escapeHtml(agent.id)}">Delete agent</button>`;
        button.closest(".agent-card").appendChild(menu);
      }
      return;
    }
    if (button.dataset.agentAction === "embed") {
      try {
        let publicAgent = agent;
        if (!agent.published) {
          if (!window.confirm(`Publish "${agent.name}" before copying website embed code? Anyone with its link can try this agent.`)) return;
          const result = await request(`/api/agents/${encodeURIComponent(agent.id)}/publish`, { method: "POST" });
          publicAgent = result.agent;
        }
        const embedUrl = new URL("/", location.origin);
        embedUrl.searchParams.set("agent", agent.id);
        embedUrl.searchParams.set("embed", "1");
        const code = `<iframe src="${escapeHtml(embedUrl.toString())}" title="${escapeHtml(agent.name)}" allow="microphone; autoplay" loading="lazy" style="width:100%;height:640px;border:0;border-radius:12px"></iframe>`;
        await navigator.clipboard.writeText(code);
        alert(publicAgent.published ? "Website embed code copied. Anyone who can access the page can try this published agent." : "Website embed code copied.");
        await refreshWorkspace();
      } catch (error) {
        alert(error.message);
      }
      return;
    }
    if (button.dataset.agentAction === "share") {
      const publish = window.confirm(agent.published
        ? `Unshare "${agent.name}"? Its public link will stop working.`
        : `Create a shareable demo link for "${agent.name}"?`);
      if (!publish) return;
      try {
        const result = await request(`/api/agents/${encodeURIComponent(agent.id)}/publish`, { method: "POST" });
        if (result.publicUrl) {
          await navigator.clipboard.writeText(result.publicUrl);
          alert("Demo link copied. Anyone with the link can open it.");
        } else {
          alert("This agent is now private.");
        }
        await refreshWorkspace();
      } catch (error) {
        alert(error.message);
      }
      return;
    }
    if (button.dataset.agentAction === "delete") {
      if (!window.confirm(`Permanently delete "${agent.name}"? Past conversation records will remain in history.`)) return;
      try {
        await request(`/api/agents/${encodeURIComponent(agent.id)}`, { method: "DELETE" });
        if (selectedAgent?.id === agent.id) selectedAgent = null;
        await refreshWorkspace();
      } catch (error) {
        alert(error.message);
      }
    }
  });
}

async function refreshWorkspace() {
  const [agentList, activity, analytics] = await Promise.all([
    request("/api/agents"), request("/api/sessions"), request("/api/analytics")
  ]);
  agents = agentList;
  sessions = activity;
  if (!selectedAgent || !agents.some((item) => item.id === selectedAgent.id)) selectedAgent = agents[0] || null;
  renderAgents();
  renderSessions();
  renderAnalytics(analytics);
  renderDashboard(analytics);
}

function renderAgents() {
  const featured = agents.slice(0, 3);
  $("agentGrid").innerHTML = featured.length ? featured.map(agentCard).join("") : emptyAgents();
  const query = $("agentSearch").value.trim().toLowerCase();
  const filtered = agents.filter((agent) => `${agent.name} ${agent.description}`.toLowerCase().includes(query));
  $("agentGridAll").innerHTML = filtered.length ? filtered.map(agentCard).join("") : emptyAgents();
  $("agentCount").textContent = `${agents.length} ${agents.length === 1 ? "agent" : "agents"}`;
}

function emptyAgents() {
  return '<div class="empty-state"><span class="empty-icon">✦</span><h2>No agents match</h2><p>Create a new voice agent or adjust your search.</p><button class="button button-light" data-empty-create>Create an agent</button></div>';
}

function renderDashboard(metrics) {
  $("totalAgents").textContent = metrics.totalAgents;
  $("totalSessions").textContent = metrics.totalSessions;
  $("completedSessions").textContent = `${metrics.completedSessions} completed`;
  $("averageDuration").textContent = Number(metrics.averageDurationMinutes).toFixed(1);
  $("totalMessages").textContent = metrics.totalMessages;
}

function durationLabel(session) {
  const elapsed = Math.max(0, new Date(session.updatedAt) - new Date(session.startedAt));
  if (elapsed < 60000) return `${Math.round(elapsed / 1000)} sec`;
  return `${Math.floor(elapsed / 60000)} min`;
}

function renderSessions() {
  const query = $("sessionSearch").value.trim().toLowerCase();
  const filtered = sessions.filter((session) => session.agentName.toLowerCase().includes(query));
  $("sessionsBody").innerHTML = filtered.map((session) => {
    const detailsId = `session-details-${session.id}`;
    const analysis = session.analysis;
    const actionLabel = analysis ? "View results" : session.analysisStatus === "processing" ? "Analyzing…" :
      session.analysisStatus === "failed" ? "Retry analysis" : "Analyze";
    const scorecard = analysis
      ? `<div class="analysis-score"><strong>${escapeHtml(analysis.overallScore)}/10</strong><span>${escapeHtml(analysis.overallFeedback)}</span></div>
        <div class="analysis-columns"><div><strong>Strengths</strong><ul>${analysis.strengths.map((item) => `<li>${escapeHtml(item)}</li>`).join("") || "<li>None recorded</li>"}</ul>
        <strong>Improvement areas</strong><ul>${analysis.improvementAreas.map((item) => `<li>${escapeHtml(item)}</li>`).join("") || "<li>None recorded</li>"}</ul></div>
        <div><strong>Rubric</strong>${analysis.reportCard.map((item) => `<p><b>${escapeHtml(item.criterion)} · ${escapeHtml(item.score)}/10</b><br>${escapeHtml(item.note)}</p>`).join("")}
        <strong>Extracted variables</strong>${Object.entries(analysis.extractionResults).map(([name, value]) => `<p><b>${escapeHtml(name)}</b>: ${escapeHtml(value === null ? "Not found" : Array.isArray(value) ? value.join(", ") : value)}</p>`).join("") || "<p>None configured</p>"}</div></div>`
      : session.analysisError
        ? `<p class="analysis-error">${escapeHtml(session.analysisError)}</p>`
        : `<p class="muted">${session.analysisStatus === "processing" ? "Analysis is running…" : "No analysis yet. Run local AI analysis after the session is complete."}</p>`;
    const transcript = `<section class="session-transcript"><strong>Transcript</strong>${session.messages.length
      ? session.messages.map((message) => `<p><b>${message.role === "assistant" ? "Agent" : "Caller"}:</b> ${escapeHtml(message.text)}</p>`).join("")
      : '<p class="muted">No transcript messages were recorded.</p>'}
      ${session.recording ? `<strong>Consented audio recording</strong><audio controls preload="none" src="/api/sessions/${encodeURIComponent(session.id)}/recording"></audio>` : ""}
      </section>`;
    return `<tr>
      <td><strong>${escapeHtml(session.agentName)}</strong><small class="table-sub">${escapeHtml(session.agentId)}</small></td>
      <td>${escapeHtml(new Date(session.startedAt).toLocaleString())}</td>
      <td>${durationLabel(session)}</td><td>${session.messages.length}</td>
      <td><span class="table-status ${session.status}">${escapeHtml(session.status)}</span></td>
      <td><button class="button button-light session-action" data-session-action="${analysis ? "toggle" : "analyze"}" data-id="${escapeHtml(session.id)}" ${session.status !== "completed" || session.analysisStatus === "processing" ? "disabled" : ""}>${actionLabel}</button></td>
    </tr><tr id="${escapeHtml(detailsId)}" class="session-details-row" hidden>    <td colspan="6">${transcript}${scorecard}</td></tr>`;
  }).join("");
  $("emptySessions").hidden = filtered.length !== 0;
  document.querySelector(".table-scroll").hidden = filtered.length === 0;
}

function renderAnalytics(metrics) {
  $("analyticsAgents").textContent = metrics.totalAgents;
  $("analyticsPublished").textContent = metrics.publishedAgents;
  $("analyticsSessions").textContent = metrics.totalSessions;
  $("analyticsCompleted").textContent = `${metrics.completedSessions} completed`;
  $("analyticsMessages").textContent = metrics.totalMessages;
  const counts = agents.map((agent) => ({
    agent,
    count: sessions.filter((session) => session.agentId === agent.id).length
  }));
  const max = Math.max(1, ...counts.map((item) => item.count));
  $("agentPerformance").innerHTML = counts.length ? counts.map(({ agent, count }) => `<div class="performance-row"><div class="performance-label"><span>${escapeHtml(agent.name)}</span><strong>${count}</strong></div><div class="bar-track"><span style="width:${Math.max(3, count / max * 100)}%"></span></div></div>`).join("") : '<p class="muted">Create an agent to start tracking activity.</p>';
}

function googleSlidesEmbedUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== "docs.google.com" ||
      !url.pathname.startsWith("/presentation/d/")) return "";
    if (url.pathname.endsWith("/edit")) url.pathname = `${url.pathname.slice(0, -5)}embed`;
    url.searchParams.set("start", "false");
    url.searchParams.set("loop", "false");
    url.searchParams.set("delayms", "3000");
    return url.toString();
  } catch {
    return "";
  }
}

async function chooseAgent(agent, destination) {
  selectedAgent = agent;
  $("campaignName").value = agent.name;
  $("language").value = agent.language;
  $("opening").value = agent.opening;
  $("details").value = agent.details;
  $("closing").value = agent.closing;
  $("callAgentName").textContent = agent.name;
  const slidesEmbedUrl = googleSlidesEmbedUrl(agent.slidesUrl || "");
  $("slidesPanel").hidden = !slidesEmbedUrl;
  if (slidesEmbedUrl) $("slidesFrame").src = slidesEmbedUrl;
  else $("slidesFrame").removeAttribute("src");
  showView(destination);
}

async function loadAgentFromQuery() {
  const id = new URLSearchParams(location.search).get("agent");
  if (!id) return;
  const agent = agents.find((item) => item.id === id);
  const params = new URLSearchParams(location.search);
  const isGuest = params.get("role") === "guest";
  if (agent && (agent.published || isGuest)) {
    await chooseAgent(agent, "call");
    if (params.get("embed") === "1" && agent.published) {
      document.body.classList.add("embed-mode");
      $("dialMessage").textContent = "Shared agent demo. Start a conversation to try it.";
    } else {
      $("dialMessage").textContent = "Shared agent demo. Start a conversation to try it.";
    }
  }
}

function addBubble(text, who, target = "transcript") {
  const bubble = document.createElement("div");
  bubble.className = `bubble ${who}`;
  bubble.textContent = text;
  $(target).appendChild(bubble);
  $(target).scrollTop = $(target).scrollHeight;
}

function resumeListening(generation) {
  if (generation !== speechPlaybackGeneration) return;
  speechPlaybackActive = false;
  if (recognition && $("liveDot").classList.contains("on")) {
    $("callState").textContent = "Listening";
    try { recognition.start(); } catch {}
  }
}

function speakWithBrowser(text, language, voiceLabel, generation) {
  if (generation !== speechPlaybackGeneration) return;
  if (!("speechSynthesis" in window)) {
    resumeListening(generation);
    displayError("Speech playback is not supported in this browser.", "dialMessage");
    return;
  }
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = language;
  utterance.rate = speechRate;
  utterance.pitch = voiceLabel.toLowerCase().includes("lower") ? 0.9 : 1;
  const prefix = language.split("-")[0].toLowerCase();
  const availableVoices = speechSynthesis.getVoices().filter((item) => item.lang?.toLowerCase().startsWith(prefix));
  const femaleNames = /zira|female|amy|samantha|victoria|aria|jenny|susan|priyam|swara|heera/i;
  const voice = availableVoices.find((item) => femaleNames.test(item.name)) || availableVoices[0];
  if (voice) utterance.voice = voice;
  utterance.onend = () => resumeListening(generation);
  utterance.onerror = () => resumeListening(generation);
  speechSynthesis.speak(utterance);
}

function stopLocalAudio() {
  if (!localSpeechAudio) return;
  localSpeechAudio.onended = null;
  localSpeechAudio.onerror = null;
  localSpeechAudio.pause();
  URL.revokeObjectURL(localSpeechAudio.src);
  localSpeechAudio = null;
}

function speak(text, language = $("language").value, voiceLabel = $("agentVoice").value) {
  const generation = ++speechPlaybackGeneration;
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  stopLocalAudio();
  speechPlaybackActive = true;
  if (recognition) {
    try { recognition.stop(); } catch {}
  }
  if (voiceLabel.toLowerCase().includes("browser")) {
    speakWithBrowser(text, language, voiceLabel, generation);
    return true;
  }
  fetch("/api/speech/synthesize", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, language, rate: speechRate, voice: voiceLabel })
  }).then(async (response) => {
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error || "Local voice synthesis is unavailable.");
    }
    if (generation !== speechPlaybackGeneration) return;
    if (response.headers.get("x-voxdesk-voice-fallback") === "piper") {
      $("saveMessage").textContent = "Shraddha voice was slow on this computer; played the faster local voice instead.";
      displayError("Shraddha voice was slow on this computer; played the faster local voice instead.", "dialMessage");
    }
    const audio = new Audio(URL.createObjectURL(await response.blob()));
    if (callRecordingContext && callRecordingDestination) {
      try {
        const source = callRecordingContext.createMediaElementSource(audio);
        source.connect(callRecordingContext.destination);
        source.connect(callRecordingDestination);
      } catch (error) {
        console.warn(`Could not include local synthesized speech in the recording: ${error.message}`);
      }
    }
    localSpeechAudio = audio;
    audio.onended = () => {
      URL.revokeObjectURL(audio.src);
      if (localSpeechAudio === audio) localSpeechAudio = null;
      resumeListening(generation);
    };
    audio.onerror = () => {
      URL.revokeObjectURL(audio.src);
      if (localSpeechAudio === audio) localSpeechAudio = null;
      displayError("Local voice playback failed; using an installed browser voice.", "dialMessage");
      speakWithBrowser(text, language, voiceLabel, generation);
    };
    audio.play().catch((error) => {
      URL.revokeObjectURL(audio.src);
      if (localSpeechAudio === audio) localSpeechAudio = null;
      displayError(`Local voice playback failed: ${error.message}`, "dialMessage");
      speakWithBrowser(text, language, voiceLabel, generation);
    });
  }).catch((error) => {
    if (generation !== speechPlaybackGeneration) return;
    displayError(`${error.message} Using an installed browser voice instead.`, "dialMessage");
    speakWithBrowser(text, language, voiceLabel, generation);
  });
  return true;
}

function connectAudioToCallRecording(stream) {
  if (!callRecordingContext || !callRecordingDestination || !stream?.getAudioTracks().length) return;
  for (const track of stream.getAudioTracks()) {
    if (callRecordingSources.has(track)) continue;
    callRecordingSources.add(track);
    const source = callRecordingContext.createMediaStreamSource(new MediaStream([track]));
    source.connect(callRecordingDestination);
  }
}

async function startCallRecording(stream = null) {
  if (!$("recordingConsent").checked || callRecorder) return;
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    throw new Error("Local audio recording is not supported in this browser.");
  }
  const microphone = stream || await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  if (!stream) callRecordingMicStream = microphone;
  const context = new AudioContext();
  await context.resume();
  const destination = context.createMediaStreamDestination();
  callRecordingContext = context;
  callRecordingDestination = destination;
  connectAudioToCallRecording(microphone);
  connectAudioToCallRecording($("remoteAudio").srcObject);
  const options = {};
  if (MediaRecorder.isTypeSupported("audio/webm;codecs=opus")) options.mimeType = "audio/webm;codecs=opus";
  else if (MediaRecorder.isTypeSupported("audio/mp4")) options.mimeType = "audio/mp4";
  try {
    callRecorder = new MediaRecorder(destination.stream, options);
  } catch (error) {
    await context.close();
    callRecordingContext = null;
    callRecordingDestination = null;
    throw new Error(`Could not start local audio recording: ${error.message}`);
  }
  callRecordingChunks = [];
  callRecorder.ondataavailable = (event) => {
    if (!event.data.size) return;
    callRecordingChunks.push(event.data);
    const total = callRecordingChunks.reduce((size, chunk) => size + chunk.size, 0);
    if (total > 24 * 1024 * 1024) {
      displayError("Recording reached its 24 MB limit and has stopped.", "dialMessage");
      if (callRecorder?.state === "recording") callRecorder.stop();
    }
  };
  callRecorder.start(1000);
  $("dialMessage").textContent = "Recording is on. The audio will be saved locally after you end the conversation.";
}

async function finishCallRecording(recordingSessionId = sessionId) {
  const activeRecorder = callRecorder;
  const context = callRecordingContext;
  const destination = callRecordingDestination;
  const microphone = callRecordingMicStream;
  if (!activeRecorder) return;
  const blob = await new Promise((resolve) => {
    activeRecorder.addEventListener("stop", () => {
      resolve(new Blob(callRecordingChunks, { type: activeRecorder.mimeType || "audio/webm" }));
    }, { once: true });
    if (activeRecorder.state === "recording") activeRecorder.stop();
    else resolve(new Blob(callRecordingChunks, { type: activeRecorder.mimeType || "audio/webm" }));
  });
  callRecorder = null;
  callRecordingChunks = [];
  if (context?.state !== "closed") await context.close();
  callRecordingContext = null;
  callRecordingDestination = null;
  destination?.stream.getTracks().forEach((track) => track.stop());
  microphone?.getTracks().forEach((track) => track.stop());
  callRecordingMicStream = null;
  if (!recordingSessionId || !blob.size) return;
  const contentType = blob.type.startsWith("audio/mp4") ? "audio/mp4" : "audio/webm";
  await request(`/api/sessions/${encodeURIComponent(recordingSessionId)}/recording`, {
    method: "POST",
    headers: { "content-type": contentType },
    body: blob
  });
  $("dialMessage").textContent = "Consented audio recording saved locally in call history.";
}

async function handleCallerMessage(message) {
  const isGuest = new URLSearchParams(location.search).get("role") === "guest";
  if (isGuest) {
    if (roomSocket?.readyState !== WebSocket.OPEN) {
      throw new Error("The agent connection is unavailable. Rejoin the call and try again.");
    }
    addBubble(message, "user");
    roomSocket.send(JSON.stringify({ type: "transcript", who: "user", text: message }));
    return;
  }
  if (!sessionId) {
    await createSession();
    $("liveDot").classList.add("on");
    $("endCall").hidden = false;
  }
  await askAgent(message);
  $("callState").textContent = "Connected";
}

async function createSession(
  agent = selectedAgent,
  participantKey = $("callLearnerKey").value.trim(),
  recordingConsent = false
) {
  if (!agent) throw new Error("Create or select an agent first.");
  const session = await request("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agentId: agent.id, participantKey, recordingConsent })
  });
  sessionId = session.id;
  return session;
}

async function askAgent(message, options = {}) {
  const agent = selectedAgent;
  if (!agent) throw new Error("Select an agent before starting a conversation.");
  addBubble(message, "user");
  if (options.broadcastUser !== false && roomSocket?.readyState === WebSocket.OPEN) {
    roomSocket.send(JSON.stringify({ type: "transcript", who: "user", text: message }));
  }
  const response = await request("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, agentId: agent.id, sessionId })
  });
  if (response.notice) $("dialMessage").textContent = response.notice;
  addBubble(response.answer, "agent");
  if (!options.noBroadcast && roomSocket?.readyState === WebSocket.OPEN) {
    roomSocket.send(JSON.stringify({ type: "transcript", who: "agent", text: response.answer }));
  }
  speak(response.answer, agent.language, agent.voice);
  return response.answer;
}

async function answerFromFriend(message) {
  addBubble(message, "user");
  const response = await request("/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message, agentId: selectedAgent?.id, sessionId })
  });
  if (response.notice) $("dialMessage").textContent = response.notice;
  addBubble(response.answer, "agent");
  if (roomSocket?.readyState === WebSocket.OPEN) {
    roomSocket.send(JSON.stringify({ type: "transcript", who: "agent", text: response.answer }));
  }
  speak(response.answer, selectedAgent?.language, selectedAgent?.voice);
}

function setupRecognition() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    displayError("Speech recognition requires a supported browser such as Chrome or Edge.", "dialMessage");
    return null;
  }
  const recognizer = new SpeechRecognition();
  recognizer.lang = selectedAgent?.transcriptionLanguage && selectedAgent.transcriptionLanguage !== "default"
    ? selectedAgent.transcriptionLanguage
    : selectedAgent?.language || $("language").value;
  recognizer.continuous = true;
  recognizer.interimResults = false;
  recognizer.onstart = () => {
    speechRecognitionError = null;
    $("callState").textContent = "Listening";
  };
  recognizer.onresult = (event) => {
    const text = event.results[event.results.length - 1][0].transcript.trim();
    if (!text) return;
    $("callState").textContent = "Processing your message…";
    handleCallerMessage(text).catch((error) => displayError(error.message, "dialMessage"));
  };
  recognizer.onerror = (event) => {
    speechRecognitionError = event.error;
    if (event.error !== "aborted") {
      $("callState").textContent = `Microphone: ${event.error}`;
      displayError(
        event.error === "network"
          ? "Browser speech recognition cannot reach its service. Use Record voice message for local Whisper recognition, or type your message."
          : `Microphone error: ${event.error}`,
        "dialMessage"
      );
      if (event.error === "network" || event.error === "not-allowed" || event.error === "service-not-allowed") {
        $("micButton").textContent = "🎙 Browser speech unavailable";
      }
    }
  };
  recognizer.onend = () => {
    const fatalErrors = ["network", "not-allowed", "service-not-allowed", "audio-capture", "language-not-supported"];
    if ($("liveDot").classList.contains("on") && !fatalErrors.includes(speechRecognitionError) &&
      !speechPlaybackActive && !("speechSynthesis" in window && speechSynthesis.speaking)) {
      try { recognizer.start(); } catch {}
    }
  };
  return recognizer;
}

async function createPeer() {
  peerConnection = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
  if (localStream) localStream.getTracks().forEach((track) => peerConnection.addTrack(track, localStream));
  peerConnection.ontrack = (event) => {
    $("remoteAudio").srcObject = event.streams[0];
    connectAudioToCallRecording(event.streams[0]);
  };
  peerConnection.onicecandidate = (event) => {
    if (event.candidate && roomSocket?.readyState === WebSocket.OPEN) {
      roomSocket.send(JSON.stringify({ type: "ice", candidate: event.candidate }));
    }
  };
  peerConnection.onconnectionstatechange = () => {
    if (peerConnection.connectionState === "connected") $("callState").textContent = "Connected";
    if (peerConnection.connectionState === "failed") {
      $("callState").textContent = "Connection failed";
      displayError("The live audio link could not connect. Try both devices on the same Wi-Fi network.", "dialMessage");
    }
  };
  return peerConnection;
}

async function applyPendingIceCandidates() {
  if (!peerConnection?.remoteDescription || !pendingIceCandidates.length) return;
  const candidates = pendingIceCandidates.splice(0);
  await Promise.all(candidates.map((candidate) => peerConnection.addIceCandidate(candidate)));
}

async function connectRoom(id) {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  roomSocket = new WebSocket(`${protocol}//${location.host}/ws?room=${encodeURIComponent(id)}`);
  roomSocket.onmessage = async (event) => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === "transcript") {
        const isGuest = new URLSearchParams(location.search).get("role") === "guest";
        if (!isGuest && message.who === "user") {
          await answerFromFriend(message.text);
          return;
        }
        if (isGuest && message.who === "agent") speak(message.text, selectedAgent?.language, selectedAgent?.voice);
        addBubble(message.text, message.who);
        return;
      }
      if (message.type === "peer-left") {
        $("callState").textContent = "Guest disconnected";
        $("liveDot").classList.remove("on");
      }
      if (message.type === "offer") {
        await createPeer();
        await peerConnection.setRemoteDescription(message.offer);
        await applyPendingIceCandidates();
        const answer = await peerConnection.createAnswer();
        await peerConnection.setLocalDescription(answer);
        roomSocket.send(JSON.stringify({ type: "answer", answer }));
        const opening = selectedAgent?.opening || $("opening").value;
        addBubble(opening, "agent");
        speak(opening, selectedAgent?.language, selectedAgent?.voice);
        roomSocket.send(JSON.stringify({ type: "transcript", who: "agent", text: opening }));
      }
      if (message.type === "answer" && peerConnection) {
        await peerConnection.setRemoteDescription(message.answer);
        await applyPendingIceCandidates();
        $("callState").textContent = "Connected";
      }
      if (message.type === "ice" && message.candidate) {
        if (peerConnection?.remoteDescription) await peerConnection.addIceCandidate(message.candidate);
        else pendingIceCandidates.push(message.candidate);
      }
    } catch (error) {
      displayError(`Call connection error: ${error.message}`, "dialMessage");
    }
  };
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out connecting to the call room.")), 10000);
    roomSocket.onopen = () => { clearTimeout(timeout); resolve(); };
    roomSocket.onerror = () => { clearTimeout(timeout); reject(new Error("Could not connect to the call room.")); };
  });
}

async function startBrowserCall() {
  if (!selectedAgent) throw new Error("Select an agent first.");
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("Your browser blocks microphone access on this address. Open VoxDesk at http://localhost:3000 on this computer; joining from another device requires HTTPS.");
  }
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    await createSession(selectedAgent, $("callLearnerKey").value.trim(), $("recordingConsent").checked);
    if ($("recordingConsent").checked) await startCallRecording(localStream);
  } catch (error) {
    if (callRecorder) await finishCallRecording(null);
    localStream?.getTracks().forEach((track) => track.stop());
    localStream = null;
    throw new Error(`Could not start the browser call: ${error.message}`);
  }
  roomId = crypto.randomUUID().slice(0, 8);
  const guestUrl = new URL(location.pathname, location.origin);
  guestUrl.searchParams.set("room", roomId);
  guestUrl.searchParams.set("role", "guest");
  guestUrl.searchParams.set("agent", selectedAgent.id);
  $("roomLink").value = guestUrl.toString();
  $("dialMessage").textContent = location.hostname === "localhost" || location.hostname === "127.0.0.1"
    ? "Open this guest link in another tab on this computer. Joining from another device requires HTTPS for microphone access."
    : "";
  $("roomLinkWrap").hidden = false;
  $("transcript").innerHTML = "";
  await connectRoom(roomId);
  $("callState").textContent = "Waiting for guest";
  $("liveDot").classList.add("on");
  $("endCall").hidden = false;
}

async function startSoloCall() {
  if (!selectedAgent) throw new Error("Select an agent first.");
  if ($("recordingConsent").checked) await startCallRecording();
  try {
    await createSession(selectedAgent, $("callLearnerKey").value.trim(), $("recordingConsent").checked);
  } catch (error) {
    if (callRecorder) await finishCallRecording(null);
    throw error;
  }
  $("transcript").innerHTML = "";
  $("liveDot").classList.add("on");
  $("endCall").hidden = false;
  $("callState").textContent = "Agent speaking";
  const opening = selectedAgent.opening;
  addBubble(opening, "agent");
  speak(opening, selectedAgent.language, selectedAgent.voice);
  $("micButton").textContent = "🎙 Record voice message";
  $("callState").textContent = "Use the microphone to speak";
}

async function endCall() {
  if (recognition) {
    recognition.onend = null;
    try { recognition.stop(); } catch {}
    recognition = null;
  }
  speechPlaybackGeneration += 1;
  speechPlaybackActive = false;
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  stopLocalAudio();
  try {
    await finishCallRecording();
  } catch (error) {
    displayError(`Could not save the consented recording: ${error.message}`, "dialMessage");
  }
  if (recorder?.state === "recording") recorder.stop();
  recorderStream?.getTracks().forEach((track) => track.stop());
  recorderStream = null;
  roomSocket?.close();
  roomSocket = null;
  pendingIceCandidates = [];
  if (peerConnection) {
    peerConnection.close();
    peerConnection = null;
  }
  if (localStream) {
    localStream.getTracks().forEach((track) => track.stop());
    localStream = null;
  }
  $("remoteAudio").srcObject = null;
  $("liveDot").classList.remove("on");
  $("callState").textContent = "Session ended";
  $("endCall").hidden = true;
  $("micButton").textContent = "🎙 Record voice message";
  if (sessionId) {
    await request(`/api/sessions/${encodeURIComponent(sessionId)}/complete`, { method: "POST" });
    sessionId = null;
    await refreshWorkspace();
  }
}

function setupNavigation() {
  document.querySelectorAll(".nav-item[data-view]").forEach((item) => item.addEventListener("click", () => showView(item.dataset.view)));
  document.querySelectorAll("[data-go]").forEach((item) => item.addEventListener("click", () => showView(item.dataset.go)));
  [ $("agentGrid"), $("agentGridAll") ].forEach(bindAgentGrid);
  document.addEventListener("click", (event) => {
    if (event.target.closest("[data-empty-create]")) {
      setForm();
      showView("builder");
    }
  });
}

function appendStudioMessage(role, text) {
  const message = document.createElement("div");
  message.className = `studio-message ${role}`;
  message.textContent = text;
  $("agentEditConversation").appendChild(message);
  $("agentEditConversation").scrollTop = $("agentEditConversation").scrollHeight;
}

async function showStudioTab(tab) {
  const panels = {
    form: "studioFormTab",
    yaml: "studioYamlTab",
    preview: "studioPreviewTab",
    deploy: "studioDeployTab"
  };
  if (!panels[tab]) return;
  for (const [name, id] of Object.entries(panels)) $(id).hidden = name !== tab;
  document.querySelectorAll("[data-studio-tab]").forEach((button) => {
    button.classList.toggle("active", button.dataset.studioTab === tab);
  });
  if (tab === "yaml") {
    $("yamlStatus").textContent = "Loading current configuration…";
    try {
      const result = await request("/api/agents/yaml", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "encode", agent: readForm() })
      });
      $("agentYamlEditor").value = result.yaml;
      $("yamlStatus").textContent = "Edit the YAML, then apply it to the form. Nothing is saved until Save Changes.";
    } catch (error) {
      $("yamlStatus").textContent = error.message;
    }
  }
  if (tab === "deploy") updateStudioPublishControls();
}

async function refreshAgentVersions() {
  const panel = $("studioVersionsPanel");
  panel.replaceChildren();
  if (!$("agentId").value) {
    const empty = document.createElement("p");
    empty.className = "studio-versions-heading";
    empty.textContent = "Save this agent to start its version history.";
    panel.appendChild(empty);
    return;
  }
  const heading = document.createElement("p");
  heading.className = "studio-versions-heading";
  heading.textContent = "Saved configurations";
  panel.appendChild(heading);
  const versions = await request(`/api/agents/${encodeURIComponent($("agentId").value)}/versions`);
  if (!versions.length) {
    const empty = document.createElement("p");
    empty.className = "studio-versions-heading";
    empty.textContent = "No previous versions yet. Saving changes creates a restore point.";
    panel.appendChild(empty);
    return;
  }
  for (const version of versions) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "studio-version-item";
    button.dataset.versionId = version.id;
    const name = document.createElement("span");
    name.textContent = version.name || "Untitled agent";
    const date = document.createElement("small");
    date.textContent = new Date(version.createdAt).toLocaleString();
    button.append(name, date);
    panel.appendChild(button);
  }
}

function setupBuilder() {
  const newAgent = () => {
    setForm();
    $("agentDraftPrompt").value = "";
    $("agentEditConversation").replaceChildren();
    appendStudioMessage("assistant", "Tell me what your agent should do, who it speaks with, and any important rules. I’ll draft the fields for you to review.");
    showView("builder");
  };
  $("createAgentBtn").addEventListener("click", newAgent);
  $("createAgentBtnAlt").addEventListener("click", newAgent);
  $("startFromIdea").addEventListener("click", newAgent);
  document.querySelectorAll("[data-studio-tab]").forEach((button) => {
    button.addEventListener("click", () => showStudioTab(button.dataset.studioTab));
  });
  $("studioVersionsToggle").addEventListener("click", async () => {
    const panel = $("studioVersionsPanel");
    panel.hidden = !panel.hidden;
    $("studioVersionsToggle").setAttribute("aria-expanded", String(!panel.hidden));
    if (!panel.hidden) {
      try {
        await refreshAgentVersions();
      } catch (error) {
        panel.replaceChildren();
        const message = document.createElement("p");
        message.className = "studio-versions-heading";
        message.textContent = error.message;
        panel.appendChild(message);
      }
    }
  });
  $("studioVersionsPanel").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-version-id]");
    if (!button) return;
    if (!window.confirm("Restore this saved configuration? Your current version will be kept in history.")) return;
    button.disabled = true;
    try {
      const restored = await request(`/api/agents/${encodeURIComponent($("agentId").value)}/versions/${encodeURIComponent(button.dataset.versionId)}/restore`, { method: "POST" });
      selectedAgent = restored;
      setForm(restored);
      $("saveMessage").textContent = "Version restored.";
      $("agentEditStatus").textContent = "Version restored. Your previous configuration is available in Versions.";
      $("studioVersionsPanel").hidden = true;
      $("studioVersionsToggle").setAttribute("aria-expanded", "false");
      await refreshWorkspace();
    } catch (error) {
      button.disabled = false;
      $("agentEditStatus").textContent = error.message;
    }
  });
  $("studioSaveAgent").addEventListener("click", () => $("agentForm").requestSubmit());
  $("agentEditForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const prompt = $("agentDraftPrompt").value.trim();
    if (!prompt) {
      $("agentEditStatus").textContent = "Describe what you’d like to create or change first.";
      return;
    }
    const button = $("generateAgentDraft");
    button.disabled = true;
    $("agentEditStatus").textContent = "Generating an editable draft with the local AI…";
    appendStudioMessage("user", prompt);
    try {
      const currentId = $("agentId").value;
      const result = await request("/api/agents/draft", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt,
          language: $("agentLanguage").value,
          current: currentId ? readForm() : undefined
        })
      });
      setForm({ ...result.draft, id: currentId });
      $("agentDraftPrompt").value = "";
      const warnings = Array.isArray(result.warnings) ? result.warnings : [];
      $("agentEditStatus").textContent = warnings.length
        ? `Draft ready. ${warnings.join(" ")}`
        : "Draft ready. Review the fields and save when you’re happy.";
      $("saveMessage").textContent = "AI draft applied to the form. Review changes before saving.";
      appendStudioMessage("assistant", `I drafted the ${result.draft.type.replace(/-/g, " ")} agent “${result.draft.name}”. The editable fields are ready on the right; review them before saving.${warnings.length ? ` Note: ${warnings.join(" ")}` : ""}`);
      await showStudioTab("form");
    } catch (error) {
      $("agentEditStatus").textContent = error.message;
      appendStudioMessage("assistant", `I couldn’t generate those changes: ${error.message}`);
    } finally {
      button.disabled = false;
    }
  });
  $("applyAgentYaml").addEventListener("click", async () => {
    $("yamlStatus").textContent = "Validating YAML…";
    try {
      const result = await request("/api/agents/yaml", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "decode", yaml: $("agentYamlEditor").value })
      });
      setForm({ ...result.agent, id: $("agentId").value });
      $("yamlStatus").textContent = "YAML applied to the form. Save Changes to persist it.";
      $("saveMessage").textContent = "YAML applied. Review changes before saving.";
      await showStudioTab("form");
    } catch (error) {
      $("yamlStatus").textContent = error.message;
    }
  });
  $("agentKnowledgeFile").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    const agentId = $("agentId").value;
    if (!file) return;
    if (!agentId) {
      $("knowledgeStatus").textContent = "Save the agent before adding documents.";
      event.target.value = "";
      return;
    }
    $("agentKnowledgeFile").disabled = true;
    $("knowledgeStatus").textContent = `Adding ${file.name}…`;
    try {
      const content = await file.text();
      await request(`/api/agents/${encodeURIComponent(agentId)}/knowledge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: file.name, content })
      });
      await refreshAgentKnowledge(agentId);
      $("knowledgeStatus").textContent = `${file.name} added to this agent's knowledge base.`;
    } catch (error) {
      $("knowledgeStatus").textContent = error.message;
    } finally {
      event.target.value = "";
      $("agentKnowledgeFile").disabled = false;
    }
  });
  $("agentKnowledgeList").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-knowledge-action='delete']");
    if (!button) return;
    button.disabled = true;
    try {
      await request(`/api/agents/${encodeURIComponent($("agentId").value)}/knowledge/${encodeURIComponent(button.dataset.id)}`, { method: "DELETE" });
      await refreshAgentKnowledge();
      $("knowledgeStatus").textContent = "Knowledge document removed.";
    } catch (error) {
      $("knowledgeStatus").textContent = error.message;
      button.disabled = false;
    }
  });
  $("agentForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const id = $("agentId").value;
    const button = $("agentForm").querySelector('[type="submit"]');
    button.disabled = true;
    $("studioSaveAgent").disabled = true;
    $("saveMessage").textContent = "Saving…";
    try {
      if (id) await request(`/api/agents/${encodeURIComponent(id)}/versions`, { method: "POST" });
      const saved = await request(id ? `/api/agents/${encodeURIComponent(id)}` : "/api/agents", {
        method: id ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(readForm())
      });
      selectedAgent = saved;
      setForm(saved);
      $("saveMessage").textContent = "Agent saved.";
      $("agentEditStatus").textContent = "Agent saved.";
      updateStudioPublishControls(saved);
      await refreshWorkspace();
    } catch (error) {
      $("saveMessage").textContent = error.message;
    } finally {
      button.disabled = false;
      $("studioSaveAgent").disabled = false;
    }
  });
  $("studioPublishAgent").addEventListener("click", async () => {
    const agentId = $("agentId").value;
    if (!agentId) return;
    $("studioPublishAgent").disabled = true;
    try {
      const result = await request(`/api/agents/${encodeURIComponent(agentId)}/publish`, { method: "POST" });
      selectedAgent = result.agent;
      updateStudioPublishControls(result.agent);
      await refreshWorkspace();
    } catch (error) {
      $("studioPublishStatus").textContent = error.message;
    } finally {
      $("studioPublishAgent").disabled = false;
    }
  });
  $("studioCopyEmbed").addEventListener("click", async () => {
    const agent = selectedAgent;
    if (!agent?.id) return;
    try {
      if (!agent.published) {
        const result = await request(`/api/agents/${encodeURIComponent(agent.id)}/publish`, { method: "POST" });
        selectedAgent = result.agent;
        updateStudioPublishControls(result.agent);
        await refreshWorkspace();
      }
      const url = new URL("/", location.origin);
      url.searchParams.set("agent", agent.id);
      url.searchParams.set("embed", "1");
      const code = `<iframe src="${url.toString()}" title="${escapeHtml(agent.name)}" allow="microphone; autoplay" loading="lazy" style="width:100%;height:640px;border:0;border-radius:12px"></iframe>`;
      await navigator.clipboard.writeText(code);
      $("studioPublishStatus").textContent = "Website embed code copied.";
    } catch (error) {
      $("studioPublishStatus").textContent = `Could not copy the embed code: ${error.message}`;
    }
  });
  $("previewForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const message = $("previewMessage").value.trim();
    const agent = readForm();
    if (!message) return;
    if (!$("agentId").value) {
      $("saveMessage").textContent = "Save this agent before testing a conversation.";
      return;
    }
    const send = event.submitter;
    if (send) send.disabled = true;
    $("saveMessage").textContent = "Thinking…";
    const bubble = document.createElement("div");
    bubble.className = "bubble user";
    bubble.textContent = message;
    $("previewTranscript").appendChild(bubble);
    $("previewMessage").value = "";
    try {
      if (!previewSessionId) {
        const saved = await request("/api/sessions", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({
            agentId: $("agentId").value,
            participantKey: $("agentMemoryEnabled").checked ? $("callLearnerKey").value.trim() : ""
          })
        });
        previewSessionId = saved.id;
      }
      const response = await request("/api/chat", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ message, agentId: $("agentId").value, sessionId: previewSessionId })
      });
      $("saveMessage").textContent = response.notice || "";
      const reply = document.createElement("div");
      reply.className = "bubble agent";
      reply.textContent = response.answer;
      $("previewTranscript").appendChild(reply);
      $("previewTranscript").scrollTop = $("previewTranscript").scrollHeight;
      speak(response.answer, agent.language, agent.voice);
    } catch (error) {
      const reply = document.createElement("div");
      reply.className = "bubble agent error-bubble";
      reply.textContent = error.message;
      $("previewTranscript").appendChild(reply);
    } finally {
      if (send) send.disabled = false;
    }
  });
  $("previewRecordVoice").addEventListener("click", async () => {
    const button = $("previewRecordVoice");
    if (previewRecorder?.state === "recording") {
      button.disabled = true;
      button.textContent = "…";
      previewRecorder.stop();
      return;
    }
    if (!transcriptionAvailable) {
      $("saveMessage").textContent = "Local voice recognition is still loading. Try again shortly or type your message.";
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      $("saveMessage").textContent = "Voice recording requires Chrome or Edge over localhost/HTTPS.";
      return;
    }
    try {
      previewRecorderStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const options = {};
      if (MediaRecorder.isTypeSupported("audio/webm;codecs=opus")) options.mimeType = "audio/webm;codecs=opus";
      else if (MediaRecorder.isTypeSupported("audio/mp4")) options.mimeType = "audio/mp4";
      previewRecorder = new MediaRecorder(previewRecorderStream, options);
      previewRecorderChunks = [];
      previewRecorder.ondataavailable = (event) => {
        if (event.data.size) previewRecorderChunks.push(event.data);
      };
      previewRecorder.onerror = (event) => {
        $("saveMessage").textContent = `Recording failed: ${event.error?.message || "unknown error"}`;
      };
      previewRecorder.onstop = async () => {
        const recording = new Blob(previewRecorderChunks, { type: previewRecorder.mimeType || "audio/webm" });
        previewRecorderStream?.getTracks().forEach((track) => track.stop());
        previewRecorderStream = null;
        previewRecorder = null;
        previewRecorderChunks = [];
        try {
          if (!recording.size) throw new Error("No audio was recorded. Try again.");
          const transcriptionLanguage = $("agentTranscriptionLanguage").value;
          const language = transcriptionLanguage === "default"
            ? $("agentLanguage").value
            : transcriptionLanguage;
          const result = await request(`/api/transcribe?language=${encodeURIComponent(language)}`, {
            method: "POST",
            headers: { "content-type": recording.type.split(";")[0] },
            body: recording
          });
          $("previewMessage").value = result.text;
          $("saveMessage").textContent = "Voice recognized; sending your message.";
          $("previewForm").requestSubmit();
        } catch (error) {
          $("saveMessage").textContent = error.message;
        } finally {
          button.disabled = false;
          button.textContent = "🎙";
        }
      };
      previewRecorder.start();
      button.textContent = "■";
      $("saveMessage").textContent = "Recording… select stop when you finish speaking.";
    } catch (error) {
      previewRecorderStream?.getTracks().forEach((track) => track.stop());
      previewRecorderStream = null;
      previewRecorder = null;
      button.disabled = false;
      button.textContent = "🎙";
      $("saveMessage").textContent = `Could not access your microphone: ${error.message}`;
    }
  });
  $("previewOpening").addEventListener("click", () => {
    const opening = $("agentOpening").value.trim();
    if (!opening) {
      $("saveMessage").textContent = "Add an opening line first.";
      return;
    }
    speak(opening, $("agentLanguage").value, $("agentVoice").value);
  });
}

function setupSessions() {
  $("agentSearch").addEventListener("input", renderAgents);
  $("sessionSearch").addEventListener("input", renderSessions);
  $("sessionsBody").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-session-action]");
    if (!button) return;
    const sessionId = button.dataset.id;
    const details = $(`session-details-${sessionId}`);
    $("sessionMessage").textContent = "";
    if (button.dataset.sessionAction === "toggle") {
      details.hidden = !details.hidden;
      return;
    }
    button.disabled = true;
    button.textContent = "Analyzing…";
    try {
      await request(`/api/sessions/${encodeURIComponent(sessionId)}/analyze`, { method: "POST" });
      await refreshWorkspace();
      $(`session-details-${sessionId}`).hidden = false;
    } catch (error) {
      $("sessionMessage").textContent = error.message;
      await refreshWorkspace();
    }
  });
  $("exportSessions").addEventListener("click", () => {
    const rows = [["Agent", "Started", "Duration", "Messages", "Status"]];
    sessions.forEach((session) => rows.push([
      session.agentName, session.startedAt, durationLabel(session), String(session.messages.length), session.status
    ]));
    const csv = rows.map((row) => row.map((field) => `"${String(field).replace(/"/g, '""')}"`).join(",")).join("\r\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    link.download = "voice-workspace-sessions.csv";
    link.click();
    URL.revokeObjectURL(link.href);
  });
}

function setupCallControls() {
  $("saveCampaign").addEventListener("click", async () => {
    const payload = {
      name: $("campaignName").value.trim(), language: $("language").value,
      opening: $("opening").value.trim(), details: $("details").value.trim(), closing: $("closing").value.trim()
    };
    try {
      await request("/api/campaign", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
      });
      if (selectedAgent) {
        selectedAgent = await request(`/api/agents/${encodeURIComponent(selectedAgent.id)}`, {
          method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...selectedAgent, ...payload })
        });
      }
      $("dialMessage").textContent = "Call settings saved.";
      await refreshWorkspace();
    } catch (error) {
      $("dialMessage").textContent = error.message;
    }
  });
  $("language").addEventListener("change", async () => {
    if (!selectedAgent) return;
    const language = $("language").value;
    try {
      const updatedAgent = await request(`/api/agents/${encodeURIComponent(selectedAgent.id)}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...selectedAgent, language })
      });
      selectedAgent = updatedAgent;
      agents = agents.map((agent) => agent.id === updatedAgent.id ? updatedAgent : agent);
      $("agentLanguage").value = language;
      await request("/api/campaign", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: $("campaignName").value,
          language,
          opening: $("opening").value,
          details: $("details").value,
          closing: $("closing").value
        })
      });
      if (recognition) {
        try { recognition.stop(); } catch {}
        recognition = setupRecognition();
      }
      $("dialMessage").textContent = language === "hi-IN"
        ? "Hindi saved for this agent. Replies and speech will use Hindi."
        : "English saved for this agent. Replies and speech will use English.";
      await refreshWorkspace();
    } catch (error) {
      displayError(error.message, "dialMessage");
    }
  });
  $("speakOpening").addEventListener("click", () => {
    const text = $("opening").value.trim();
    if (!text) return;
    addBubble(text, "agent");
    speak(text, selectedAgent?.language, selectedAgent?.voice);
  });
  $("startDemo").addEventListener("click", async () => {
    $("startDemo").disabled = true;
    try { await startSoloCall(); }
    catch (error) {
      if (sessionId) endCall().catch((cleanupError) => displayError(cleanupError.message, "dialMessage"));
      $("dialMessage").textContent = error.message;
    }
    finally { $("startDemo").disabled = false; }
  });
  $("startRoom").addEventListener("click", async () => {
    $("startRoom").disabled = true;
    try { await startBrowserCall(); }
    catch (error) {
      if (sessionId) endCall().catch((cleanupError) => displayError(cleanupError.message, "dialMessage"));
      $("dialMessage").textContent = error.message;
    }
    finally { $("startRoom").disabled = false; }
  });
  $("micButton").addEventListener("click", async () => {
    if (recorder?.state === "recording") {
      $("micButton").disabled = true;
      $("micButton").textContent = "Transcribing…";
      recorder.stop();
      return;
    }
    if (!transcriptionAvailable) {
      displayError("Local Whisper is not ready yet. Finish the local speech setup and restart the app, or type your message.", "dialMessage");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      displayError("Voice recording is not supported in this browser. Use Chrome or Edge over localhost/HTTPS, or type your message.", "dialMessage");
      return;
    }
    try {
      recorderStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const options = {};
      if (MediaRecorder.isTypeSupported("audio/webm;codecs=opus")) options.mimeType = "audio/webm;codecs=opus";
      else if (MediaRecorder.isTypeSupported("audio/mp4")) options.mimeType = "audio/mp4";
      recorder = new MediaRecorder(recorderStream, options);
      recorderChunks = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size) recorderChunks.push(event.data);
      };
      recorder.onerror = (event) => {
        displayError(`Recording failed: ${event.error?.message || "unknown error"}`, "dialMessage");
      };
      recorder.onstop = async () => {
        const recording = new Blob(recorderChunks, { type: recorder.mimeType || "audio/webm" });
        recorderStream?.getTracks().forEach((track) => track.stop());
        recorderStream = null;
        recorder = null;
        recorderChunks = [];
        try {
          if (!recording.size) throw new Error("No audio was recorded. Try again.");
          $("callState").textContent = "Transcribing locally…";
          const transcriptionLanguage = selectedAgent?.transcriptionLanguage || "default";
          const language = transcriptionLanguage === "default"
            ? selectedAgent?.language || "en-US"
            : transcriptionLanguage;
          const result = await request(`/api/transcribe?language=${encodeURIComponent(language)}`, {
            method: "POST",
            headers: { "content-type": recording.type.split(";")[0] },
            body: recording
          });
          $("callState").textContent = "Thinking…";
          await handleCallerMessage(result.text);
        } catch (error) {
          displayError(error.message, "dialMessage");
        } finally {
          $("micButton").disabled = false;
          $("micButton").textContent = "🎙 Record voice message";
        }
      };
      recorder.start();
      $("micButton").textContent = "■ Stop & send";
      $("callState").textContent = "Listening locally…";
      displayError("Recording… Click Stop & send when you've finished speaking.", "dialMessage");
    } catch (error) {
      recorderStream?.getTracks().forEach((track) => track.stop());
      recorderStream = null;
      recorder = null;
      $("micButton").disabled = false;
      $("micButton").textContent = "🎙 Record voice message";
      displayError(`Could not access your microphone: ${error.message}`, "dialMessage");
    }
  });
  $("endCall").addEventListener("click", () => endCall().catch((error) => displayError(error.message, "dialMessage")));
  $("callMessageForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = $("callMessage").value.trim();
    if (!text || !selectedAgent) return;
    $("callMessage").value = "";
    try {
      const isGuest = new URLSearchParams(location.search).get("role") === "guest";
      if (isGuest && roomSocket?.readyState === WebSocket.OPEN) {
        addBubble(text, "user");
        roomSocket.send(JSON.stringify({ type: "transcript", who: "user", text }));
        return;
      }
      if (!sessionId) {
        await createSession();
        $("liveDot").classList.add("on");
        $("endCall").hidden = false;
      }
      await askAgent(text, { broadcastUser: false });
      $("callState").textContent = "Connected";
    } catch (error) {
      $("dialMessage").textContent = error.message;
    }
  });
  $("copyLink").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText($("roomLink").value);
      $("copyLink").textContent = "Copied";
      setTimeout(() => { $("copyLink").textContent = "Copy"; }, 1600);
    } catch {
      $("roomLink").select();
      $("dialMessage").textContent = "Select and copy the link manually.";
    }
  });
  $("dialPstn").addEventListener("click", async () => {
    const number = $("phoneNumber").value.trim();
    if (!number) {
      $("dialMessage").textContent = "Enter a phone number first.";
      return;
    }
    if (!selectedAgent) {
      $("dialMessage").textContent = "Choose an agent before starting a phone call.";
      return;
    }
    if (!$("phoneConsent").checked) {
      $("dialMessage").textContent = "Confirm that the recipient agreed to receive an AI call.";
      return;
    }
    $("dialPstn").disabled = true;
    $("dialMessage").textContent = "Requesting a phone call…";
    try {
      const body = await request("/api/dial", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          number,
          agentId: selectedAgent.id,
          consentConfirmed: $("phoneConsent").checked
        })
      });
      pstnCallId = body.id;
      pstnMessageCount = 0;
      $("transcript").replaceChildren();
      $("hangupPstn").hidden = false;
      $("callState").textContent = "Dialing";
      $("dialMessage").textContent = `Calling ${body.number} with ${selectedAgent.name}.`;
      await pollPstnCall();
      if (pstnCallId) pstnPollTimer = setInterval(pollPstnCall, 1500);
    } catch (error) {
      $("dialMessage").textContent = error.message;
      $("dialPstn").disabled = false;
    } finally {
      if (!pstnCallId) $("dialPstn").disabled = false;
    }
  });
  $("hangupPstn").addEventListener("click", async () => {
    if (!pstnCallId) return;
    $("hangupPstn").disabled = true;
    try {
      await request(`/api/phone/calls/${encodeURIComponent(pstnCallId)}`, { method: "DELETE" });
      await pollPstnCall();
    } catch (error) {
      $("dialMessage").textContent = error.message;
    } finally {
      $("hangupPstn").disabled = false;
    }
  });
}

async function setupGuest() {
  const params = new URLSearchParams(location.search);
  if (params.get("role") !== "guest") return;
  const agent = agents.find((item) => item.id === params.get("agent"));
  if (agent) await chooseAgent(agent, "call");
  document.body.classList.add("guest-mode");
  $("startDemo").hidden = true;
  $("joinCall").hidden = false;
  $("micButton").hidden = true;
  $("callState").textContent = "Allow microphone to join";
  $("joinCall").addEventListener("click", async () => {
    const room = params.get("room");
    if (!room) {
      $("dialMessage").textContent = "This join link is missing its call room.";
      return;
    }
    $("joinCall").disabled = true;
    $("joinCall").textContent = "Connecting…";
    try {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
        throw new Error("This link does not allow microphone access over HTTP. Open the link on the same computer using localhost, or use an HTTPS address for another device.");
      }
      localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      await connectRoom(room);
      await createPeer();
      const offer = await peerConnection.createOffer();
      await peerConnection.setLocalDescription(offer);
      roomSocket.send(JSON.stringify({ type: "offer", offer }));
      $("callState").textContent = "Connected";
      $("liveDot").classList.add("on");
      $("joinCall").hidden = true;
      $("micButton").hidden = false;
      $("endCall").hidden = false;
      $("micButton").textContent = "🎙 Record voice message";
      $("callState").textContent = "Connected — record a message or type below";
      $("dialMessage").textContent = transcriptionAvailable
        ? "Your recorded message is transcribed locally with Whisper."
        : "Local speech recognition is unavailable. You can still type messages.";
    } catch (error) {
      if (localStream || roomSocket || peerConnection) await endCall();
      $("joinCall").disabled = false;
      $("joinCall").textContent = "Allow microphone & join";
      $("dialMessage").textContent = error.message;
      $("callState").textContent = "Could not join";
    }
  });
}

function setupSettings() {
  $("speechRate").value = String(speechRate);
  $("speechRateValue").textContent = `${speechRate.toFixed(2)}×`;
  $("speechRate").addEventListener("input", () => {
    speechRate = Number($("speechRate").value);
    localStorage.setItem("speechRate", String(speechRate));
    $("speechRateValue").textContent = `${speechRate.toFixed(2)}×`;
  });
  const applyTheme = (theme) => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("theme", theme);
    $("themeToggle").textContent = theme === "dark" ? "☀" : "☾";
    $("themeToggle").setAttribute("aria-label", `Switch to ${theme === "dark" ? "light" : "dark"} theme`);
    $("themeToggle").title = `Switch to ${theme === "dark" ? "light" : "dark"} theme`;
  };
  applyTheme(localStorage.getItem("theme") || "dark");
  $("themeToggle").addEventListener("click", () => {
    applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
  });
  $("connectGoogle").addEventListener("click", () => {
    window.open("/api/integrations/google/connect", "_blank", "noopener");
  });
  $("exportGoogleSessions").addEventListener("click", async () => {
    const button = $("exportGoogleSessions");
    button.disabled = true;
    $("googleStatus").textContent = "Exporting completed sessions…";
    try {
      const result = await request("/api/integrations/google/sheets/export", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ spreadsheetId: $("googleSpreadsheetId").value.trim() })
      });
      $("googleStatus").textContent = `Exported ${result.exported} completed session(s) to Google Sheets.`;
    } catch (error) {
      $("googleStatus").textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  $("browserbaseStart").addEventListener("click", async () => {
    const button = $("browserbaseStart");
    button.disabled = true;
    $("browserbaseStatus").textContent = "Starting a temporary Browserbase session…";
    try {
      const session = await request("/api/integrations/browserbase/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ startUrl: $("browserbaseStartUrl").value.trim(), agentId: selectedAgent?.id || null })
      });
      browserbaseSessionId = session.id;
      $("browserbaseControls").hidden = false;
      $("browserbaseClose").disabled = false;
      $("browserbaseOutput").textContent = `${session.title}\n${session.url}`;
      await refreshBrowserbaseScreenshot();
      await refreshBrowserbaseStatus();
    } catch (error) {
      $("browserbaseStatus").textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  $("browserbaseClose").addEventListener("click", async () => {
    if (!browserbaseSessionId) return;
    $("browserbaseClose").disabled = true;
    try {
      await request(`/api/integrations/browserbase/sessions/${encodeURIComponent(browserbaseSessionId)}`, { method: "DELETE" });
      browserbaseSessionId = null;
      $("browserbaseControls").hidden = true;
      $("browserbaseScreenshot").removeAttribute("src");
      $("browserbaseOutput").textContent = "";
      await refreshBrowserbaseStatus();
    } catch (error) {
      $("browserbaseOutput").textContent = error.message;
    } finally {
      $("browserbaseClose").disabled = !browserbaseSessionId;
    }
  });
  $("browserbaseObserve").addEventListener("click", () => runBrowserbaseAction("observe"));
  $("browserbaseClick").addEventListener("click", () => runBrowserbaseAction("click", {
    selector: $("browserbaseSelector").value.trim()
  }));
  $("browserbaseFill").addEventListener("click", () => runBrowserbaseAction("fill", {
    selector: $("browserbaseSelector").value.trim(),
    value: $("browserbaseValue").value
  }));
  $("meetBotStart").addEventListener("click", async () => {
    if (!selectedAgent) {
      $("meetBotStatus").textContent = "Choose an agent first.";
      return;
    }
    if (!$("meetParticipantsConsent").checked) {
      $("meetBotStatus").textContent = "Confirm that all participants agreed to an AI meeting participant.";
      return;
    }
    const button = $("meetBotStart");
    button.disabled = true;
    $("meetBotStatus").textContent = "Opening the dedicated Meet browser…";
    try {
      await request("/api/meet/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          meetingUrl: $("meetBotUrl").value.trim(),
          agentId: selectedAgent.id,
          participantsConsent: $("meetParticipantsConsent").checked
        })
      });
      await refreshMeetStatus();
    } catch (error) {
      $("meetBotStatus").textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  $("meetBotStop").addEventListener("click", async () => {
    $("meetBotStop").disabled = true;
    try {
      await request("/api/meet/session", { method: "DELETE" });
      await refreshMeetStatus();
    } catch (error) {
      $("meetBotStatus").textContent = error.message;
      $("meetBotStop").disabled = false;
    }
  });
  $("mcpServerForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const submit = form.querySelector('[type="submit"]');
    submit.disabled = true;
    $("mcpStatus").textContent = "Adding MCP server…";
    try {
      const server = await request("/api/mcp/servers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: $("mcpServerName").value.trim(),
          url: $("mcpServerUrl").value.trim(),
          tokenEnv: $("mcpTokenEnv").value.trim()
        })
      });
      mcpServers.push({ ...server, tools: [] });
      form.reset();
      renderMcpServers();
      $("mcpStatus").textContent = "MCP server added. Test it to discover available tools.";
    } catch (error) {
      $("mcpStatus").textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  $("mcpServerList").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-mcp-action]");
    if (!button) return;
    const server = mcpServers.find((item) => item.id === button.dataset.id);
    if (!server) return;
    const card = button.closest("[data-mcp-server]");
    const result = card.querySelector(".mcp-result");
    const action = button.dataset.mcpAction;
    button.disabled = true;
    try {
      if (action === "test") {
        const response = await request(`/api/mcp/servers/${encodeURIComponent(server.id)}/test`, { method: "POST" });
        server.tools = response.tools;
        result.textContent = `Connected · ${response.tools.length} tools found. Choose the tools this workspace should allow, then save.`;
        renderMcpServers();
      } else if (action === "save") {
        const enabledTools = [...card.querySelectorAll("[data-mcp-tool]:checked")].map((checkbox) => checkbox.dataset.mcpTool);
        const saved = await request(`/api/mcp/servers/${encodeURIComponent(server.id)}/tools`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabledTools })
        });
        Object.assign(server, saved);
        result.textContent = `Saved ${saved.enabledTools.length} enabled tool(s).`;
        renderMcpServers();
      } else if (action === "call") {
        const toolName = button.dataset.tool;
        const argsText = card.querySelector(`[data-mcp-args="${CSS.escape(toolName)}"]`).value;
        let args;
        try { args = JSON.parse(argsText || "{}"); } catch {
          throw new Error("Tool arguments must be valid JSON.");
        }
        const response = await request(`/api/mcp/servers/${encodeURIComponent(server.id)}/call`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: toolName, arguments: args })
        });
        result.textContent = response.result;
      } else if (action === "delete") {
        if (!window.confirm(`Remove MCP server "${server.name}" from this workspace?`)) return;
        await request(`/api/mcp/servers/${encodeURIComponent(server.id)}`, { method: "DELETE" });
        mcpServers = mcpServers.filter((item) => item.id !== server.id);
        renderMcpServers();
        $("mcpStatus").textContent = "MCP server removed.";
      }
    } catch (error) {
      result.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
}

function renderMcpServers() {
  $("mcpServerList").innerHTML = mcpServers.length ? mcpServers.map((server) => {
    const tools = server.tools || [];
    return `<article class="mcp-server-card" data-mcp-server="${escapeHtml(server.id)}">
      <div class="mcp-server-toolbar"><div><h3>${escapeHtml(server.name)}</h3><p class="mcp-server-url">${escapeHtml(server.url)}</p></div>
        <div class="browserbase-actions"><button class="button button-light" data-mcp-action="test" data-id="${escapeHtml(server.id)}">Test & discover</button><button class="button button-danger" data-mcp-action="delete" data-id="${escapeHtml(server.id)}">Remove</button></div></div>
      <div class="mcp-tools-list">${tools.map((tool) => `<div class="mcp-tool-row">
        <div><label><input type="checkbox" data-mcp-tool="${escapeHtml(tool.name)}" ${tool.enabled ? "checked" : ""}><span>${escapeHtml(tool.name)}</span></label><small class="mcp-tool-description">${escapeHtml(tool.description || "No description provided.")}</small></div>
        <div class="browserbase-actions"><textarea class="mcp-tool-args" data-mcp-args="${escapeHtml(tool.name)}" aria-label="Arguments for ${escapeHtml(tool.name)}" rows="2">{}</textarea><button class="button button-light" data-mcp-action="call" data-id="${escapeHtml(server.id)}" data-tool="${escapeHtml(tool.name)}" ${tool.enabled ? "" : "disabled"}>Run test</button></div>
      </div>`).join("")}</div>
      ${tools.length ? `<button class="button button-outline" data-mcp-action="save" data-id="${escapeHtml(server.id)}">Save enabled tools</button>` : ""}
      <pre class="mcp-result" aria-live="polite"></pre>
    </article>`;
  }).join("") : '<p class="muted">No MCP servers configured.</p>';
  $("mcpStatus").textContent = `${mcpServers.length} MCP server(s) configured.`;
}

async function refreshMcpServers() {
  const editingId = $("agentId").value;
  const editingAgent = agents.find((agent) => agent.id === editingId);
  const selectedIds = editingAgent?.mcpServerIds ||
    [...$("agentMcpServers").selectedOptions].map((option) => option.value);
  mcpServers = (await request("/api/mcp/servers")).map((server) => ({ ...server, tools: [] }));
  updateAgentMcpServerOptions(selectedIds);
  renderMcpServers();
}

async function refreshVoxdeskMcpStatus() {
  const status = await request("/api/integrations/voxdesk-mcp/status");
  $("platformMcpEndpoint").textContent = status.endpoint;
  $("platformMcpStatus").textContent = status.listening
    ? `Local MCP server ready at ${status.endpoint}. Authentication token is configured.`
    : status.configured
      ? "Token configured, but the MCP listener is unavailable. Check VOXDESK_MCP_PORT."
      : "Not configured. Set VOXDESK_MCP_TOKEN (32+ random characters) in local .env and restart VoxDesk.";
}

async function refreshBrowserbaseStatus() {
  const status = await request("/api/integrations/browserbase/status");
  $("browserbaseStatus").textContent = status.configured
    ? `Connected to Browserbase · ${status.activeSessions} active session(s)`
    : "Not configured. Set BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID in the local .env.";
}

async function refreshBrowserbaseScreenshot() {
  if (!browserbaseSessionId) return;
  $("browserbaseScreenshot").src =
    `/api/integrations/browserbase/sessions/${encodeURIComponent(browserbaseSessionId)}/screenshot?t=${Date.now()}`;
}

async function runBrowserbaseAction(action, details = {}) {
  if (!browserbaseSessionId) return;
  $("browserbaseOutput").textContent = "Working…";
  try {
    const result = await request(`/api/integrations/browserbase/sessions/${encodeURIComponent(browserbaseSessionId)}/actions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, ...details })
    });
    $("browserbaseOutput").textContent = action === "observe"
      ? `${result.title}\n${result.url}\n\n${result.text}`
      : `${result.title}\n${result.url}`;
    await refreshBrowserbaseScreenshot();
  } catch (error) {
    $("browserbaseOutput").textContent = error.message;
  }
}

async function refreshGoogleStatus() {
  const status = await request("/api/integrations/google/status");
  $("googleStatus").textContent = status.error
    ? status.error
    : status.connected
      ? "Google account connected. Completed session exports are available."
      : status.configured
        ? `Ready to connect · callback ${status.redirectUri}`
        : "Not configured. Set Google OAuth client values and a token-encryption key in .env.";
}

async function refreshTwilioStatus() {
  const status = await request("/api/integrations/twilio/status");
  $("twilioStatus").textContent = !status.configured
    ? "Not configured. Set the Twilio credentials, approved caller ID, and public HTTPS URL in local .env."
    : status.webhookListening
      ? "Twilio configured. Local media listener is ready; the public HTTPS/WSS route and caller ID must also be active."
      : "Twilio credentials are set, but the local media listener is unavailable. Check TWILIO_WEBHOOK_PORT.";
}

async function refreshMeetStatus() {
  const status = await request("/api/meet/status");
  if (status.status === "waiting-for-user") {
    $("meetBotStatus").textContent = "Chrome is open. Sign in if needed and click Join; the agent waits to be addressed by name.";
    $("meetBotStop").disabled = false;
  } else if (status.status === "in-meeting") {
    $("meetBotStatus").textContent = `Meet audio connected · ${status.remoteAudioTracks} remote audio track(s). Agent responds when addressed by name.`;
    $("meetBotStop").disabled = false;
  } else {
    $("meetBotStatus").textContent = status.error
      ? `Meet bot ${status.status}: ${status.error}`
      : status.status === "stopped"
        ? "No Meet bot is running. Uses a separate Chrome profile on this computer."
        : `Meet bot ${status.status}.`;
    $("meetBotStop").disabled = true;
  }
  if (["waiting-for-user", "in-meeting"].includes(status.status)) {
    if (!meetBotPollTimer) {
      meetBotPollTimer = setInterval(() => {
        refreshMeetStatus().catch((error) => { $("meetBotStatus").textContent = error.message; });
      }, 2000);
    }
  } else if (meetBotPollTimer) {
    clearInterval(meetBotPollTimer);
    meetBotPollTimer = null;
  }
}

async function refreshProviderStatus() {
  const [speechStatus, aiStatus] = await Promise.all([
    request("/api/speech/status"), request("/api/ai/status")
  ]);
  transcriptionAvailable = speechStatus.transcriptionAvailable;
  $("speechHelp").textContent = transcriptionAvailable
    ? "Voice messages are transcribed locally with Whisper. Audio stays on this computer; the compact base model is used for faster recognition."
    : "Local Whisper is starting or unavailable. Recorded audio stays on this computer; typed messages still work.";
  $("localSpeechStatus").textContent = speechStatus.synthesisAvailable
    ? speechStatus.voiceCloneConfigured
      ? speechStatus.voiceCloneDependencyAvailable
        ? `Shraddha reference audio is local; ${speechStatus.voiceCloneReady ? "the clone model is loaded." : "the multilingual clone model loads on first use."}`
        : "Shraddha reference audio is local. Install requirements-voice-clone.txt in .venv to enable it."
      : transcriptionAvailable
        ? "Whisper is ready; English/Hindi Piper voices run locally and download on first use."
        : "Local Piper voices are ready; Whisper is still loading its local model."
    : "Local speech service is starting or unavailable.";
  $("localAiStatus").textContent = aiStatus.available
    ? `Ollama ready · ${aiStatus.model}`
    : aiStatus.serviceOnline
      ? `Ollama is running, but ${aiStatus.model} is not installed yet.`
      : "Ollama is not ready. Install/start Ollama and download the selected model.";
  if (!transcriptionAvailable || !aiStatus.available || !speechStatus.synthesisAvailable) {
    setTimeout(() => refreshProviderStatus().catch((error) => console.error(`Could not refresh local AI status: ${error.message}`)), 5000);
  }
}

async function initialize() {
  setupNavigation();
  setupBuilder();
  setupSessions();
  setupCallControls();
  setupSettings();
  await refreshAgentModels();
  try {
    await request("/api/health");
    $("gatewayStatus").textContent = "Services online";
    await request("/api/campaign").then((campaign) => {
      $("campaignName").value = campaign.name || "";
      $("language").value = campaign.language || "hi-IN";
      $("opening").value = campaign.opening || "";
      $("details").value = campaign.details || "";
      $("closing").value = campaign.closing || "";
    });
    await refreshProviderStatus();
    await refreshGoogleStatus();
    await refreshTwilioStatus();
    await refreshMeetStatus();
    await refreshBrowserbaseStatus();
    await refreshMcpServers();
    await refreshVoxdeskMcpStatus();
    await refreshWorkspace();
    const params = new URLSearchParams(location.search);
    if (params.get("agent")) {
      await loadAgentFromQuery();
      if (!params.get("role") && !selectedAgent) showView("dashboard");
    } else if (params.get("role") === "guest") {
      const agent = agents.find((item) => item.id === params.get("agent"));
      if (agent) await chooseAgent(agent, "call");
    } else {
      if (selectedAgent) await chooseAgent(selectedAgent, "call");
      showView("dashboard");
    }
    await setupGuest();
  } catch (error) {
    $("gatewayStatus").textContent = "Service unavailable";
    displayError(error.message);
  }
}

initialize();
