# Voice workspace and mobile-number calling

The local workspace includes agent creation and editing, browser conversation previews, conversation history, analytics, shareable agent demo links, and a browser-to-browser call room. Agent and session data are stored in JSON files in `data/`. Agent language selections are saved to the agent and applied to its replies, recognition, and speech.

Browser guest calls use microphone permissions. For phone access on the same Wi-Fi, run `.\scripts\setup-local-https.ps1` in PowerShell, then add the printed LocalSubnet-only firewall rule in an Administrator PowerShell if needed. Restart VoxDesk, open the printed certificate URL on the phone, and install the CA certificate in Android Settings under **Security > Encryption & credentials > Install a certificate > CA certificate**. Reopen Chrome and use the printed `https://<PC-LAN-IP>:3443` URL. The firewall rule only allows ports 3001 and 3443 from the local subnet; do not use it on an untrusted public Wi-Fi. On the guest page, click **Allow microphone & join**, then use **Record voice message** or type a message. The root certificate is local-only and is not committed.

## Local Hindi/English AI and voice

1. Install Ollama and download the compact Hindi-capable model: `ollama pull qwen2.5:3b`.
2. Create a Python virtual environment in the project and install the local speech dependencies: `python -m venv .venv`, then `.venv\Scripts\python -m pip install -r requirements-speech.txt -r requirements-voice-clone.txt`.
3. Copy `.env.example` to `.env` if needed. The speech worker starts automatically with the Node app and downloads the multilingual Whisper `base` model on first launch.
4. Start the app with `npm start`. Check **Settings** for Ollama and speech-service status. The first local female voice playback downloads the Hindi or English Piper voice once.

Voice recordings and speech synthesis run locally. Piper generates the default Hindi/English voices. The optional **Shraddha (local clone)** uses Chatterbox multilingual V2 with a cached 10-second prompt derived from `data/speech/voices/shraddha.mp3`; the recording is not sent to a voice service. Install the optional local model dependencies with the command above, restart VoxDesk, and select the voice in Agent Studio. Model weights download from Hugging Face on first use. CPU synthesis may still be slow; VoxDesk falls back to Piper after 8 seconds to avoid blocking a conversation or call. Play an Agent Studio preview before starting a live phone call so model loading does not delay the call. Chatterbox is archived research and is no longer maintained, so this is an optional local model. Only use voice recordings you own or are explicitly authorized to clone. Preview and browser-call microphone input use local Whisper; the microphone button records until you stop it and then sends the recognized message.

Public agent links use `BASE_URL`. Set it to the app's public HTTPS address before publishing links; `localhost` links only work on the server computer. Keep this local prototype behind appropriate authentication and access controls before exposing it publicly.

Real phone calls use Twilio Voice; Asterisk and a separate SIP carrier are not required. Create a Twilio account, complete its identity and billing requirements, enable outbound Voice for the destination country, and obtain a Twilio Voice number or caller ID approved for your account. Trial accounts may be restricted to verified destinations. Check Twilio's current country-specific calling and regulatory requirements before calling Indian numbers.

1. In Twilio Console, copy the Account SID and Auth Token, and set up an approved voice-enabled caller ID/number. Do not paste credentials into chat or commit them.
2. Copy `.env.example` to `.env` and set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`, and `TWILIO_PUBLIC_URL`. Keep credentials only in the local `.env`.
3. `TWILIO_PUBLIC_URL` must be a public HTTPS origin. Twilio needs HTTPS for status callbacks and WSS for its live audio stream. The callback listener binds only to `127.0.0.1:3105` by default.
4. Configure a TLS reverse proxy or tunnel that forwards only `/api/twilio/status` and `/api/twilio/media` (including WebSocket upgrades) to the callback listener. Do not expose the VoxDesk dashboard/API on port 3000 to the public internet; it is a local prototype without user authentication.
5. Start VoxDesk and check **Settings → Phone gateway**. Make a single operator-initiated test call only to a recipient who agreed to receive it.

The phone panel requires international E.164 format and explicit recipient-consent confirmation. It permits one active call, identifies itself as AI, limits call duration, enforces a retry cooldown, supports the on-screen hang-up button, and stores the transcript in local Call history. Twilio streams G.711 μ-law audio over a signature-validated WebSocket; local Whisper transcribes caller audio and the selected Piper or Shraddha local voice speaks the agent response. Calls are not live until Twilio credentials/caller ID are approved, the public callback route is reachable, and speech services are ready. Follow applicable Indian telecom rules and Twilio's destination-specific terms; do not make unsolicited calls or spoof caller ID. This is an original local voice implementation, not the reference website's proprietary voice or backend.

## Session analysis

Agents can define one evaluation criterion per line and optional extraction variables in Agent Studio. After a browser conversation is completed, open **Call history** and select **Analyze** to generate a rubric scorecard, feedback, and typed extracted values. Analysis uses the configured local Ollama model; it does not send transcripts to a hosted analysis service. The API endpoint is `POST /api/sessions/{session_id}/analyze`. It returns an explicit error if Ollama is unavailable or the model returns invalid results.

## Learner continuity

Enable **Remember returning learners** in Agent Studio to give the local model context from up to three completed sessions for the same agent. Enter the same optional learner reference before starting a session to resume continuity; references are normalized without case sensitivity. Use a short, non-sensitive alias. When the option is disabled or no reference is supplied, prior sessions are not included. Session transcripts and learner references remain in the local `data/` directory.

## Google Workspace

The Google Workspace settings support OAuth sign-in and export of up to 100 completed sessions to a spreadsheet. In Google Cloud, enable the Google Sheets API, create an OAuth web client, and add the callback shown in VoxDesk Settings as an authorized redirect URI. Add the client ID, secret, and callback URL to the local `.env`; create a base64-encoded 32-byte encryption key with the command in `.env.example`. Google refresh tokens are encrypted in `data/google-oauth.enc.json`. Create or choose a spreadsheet shared with the connected Google account, copy its ID from the URL, then use **Export completed sessions**. The first export creates column headers; later exports append rows. Configure these values locally—never paste tokens into chat or commit `.env`.

An agent can also display an existing Google Slides presentation during its browser session. Add a Slides presentation URL in Agent Studio; only HTTPS `docs.google.com/presentation/` links are accepted. For private decks, sign in to Google in the browser used to access VoxDesk; public/published presentations work without that step.

## Browserbase

The Settings panel can create a temporary Browserbase session, display screenshots, inspect page text, and perform user-triggered click/fill actions. Add `BROWSERBASE_API_KEY` and `BROWSERBASE_PROJECT_ID` to the local `.env`. Sessions are limited to the exact public HTTPS hostname entered at launch, have a 10-minute provider timeout, and disable Browserbase recordings and logs.

To let an agent use the active session, start it in Settings while that agent is selected, then enable Browserbase in the agent's **MCP tools** section. The agent can inspect page text or navigate on the same host; it cannot click, fill, or submit forms. Do not use the cloud browser for sensitive accounts or websites you are not authorized to operate. Browserbase credentials were not configured in this workspace, so live cloud sessions still need provider setup.

## Google Meet

The **Google Meet audio agent** in Settings opens a dedicated local Chrome profile at the meeting link. Sign in to Google in that Chrome window if needed, then click **Join** yourself. The bot uses local Whisper recognition and the selected Piper or Shraddha local voice, and only answers when a participant directly says the selected agent's name (or “assistant”). It does not auto-admit itself, turn on the camera, or store unrelated meeting speech; only addressed exchanges are saved in local Call history. Stop it in Settings or close its Chrome window to leave.

Before starting, confirm every participant was informed and agreed to an AI participant. The Google account remains in Chrome's local `data/meet-profile` folder; VoxDesk never asks for or stores its password. The Meet audio bridge injects a synthetic microphone track and captures remote audio tracks in the local browser, but has not been verified against a real Google Meet meeting in this environment. Google OAuth still only covers Sheets/Slides, not Meet APIs.

## MCP servers

VoxDesk can register Streamable HTTP MCP endpoints in Settings, discover their tools, and call only tools explicitly enabled by the workspace owner. For bearer authentication, put the token in `.env` and enter only its environment-variable name in the MCP form. HTTPS public endpoints are supported; HTTP is limited to loopback development servers. Private-network endpoints require `MCP_ALLOW_PRIVATE_NETWORK=true`.

To let an agent use MCP, test the server, enable the desired tools in Settings, and select that server in the agent's **MCP tools** section. Agents can automatically use enabled tools marked read-only. Other tools are withheld unless `MCP_ALLOW_WRITE_TOOLS=true`; tools marked destructive are always withheld from automatic calls. Agents with MCP servers attached cannot be published publicly. Keep endpoints and enabled tools trusted: they can expose or change data on that server. This local prototype is not a substitute for authentication and access controls.
