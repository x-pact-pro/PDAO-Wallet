# PDAO voice service

One authenticated WebSocket streams microphone PCM to Amazon Nova 2 Sonic and streams spoken PCM back to the client. Nova can interrupt an answer in progress. Ask and Bot use the same audio transport and server-owned project context. The service offers no trade, signing, payment or external research tools.

```sh
# From the wallet repository, with Node.js 26+ and installed locked dependencies:
npm --prefix backend/voice ci
npm --prefix backend/voice test
node scripts/dev-voice.mjs
```

Open `http://localhost:5173`, sign in through the normal wallet Auth0 flow, then select Talk in Ask PDAO or Bots. The helper starts Vite on that exact origin and the existing gateway on `127.0.0.1:8787`. Ctrl-C stops both. It injects `PDAO_VOICE_LOCAL_DEV=1` into Vite's development process; only the served `/pdao-config.js` response receives the localhost voice overlay. The tracked file, production builds and previews retain their original configuration. Port conflicts fail rather than moving to a different Auth0 callback origin. Never use a LAN host, remote tunnel or a copied token for this setup.

The tracked `vite.config.js` now forwards to the owning `vite.config.ts`: Vite discovers the JavaScript entry first. Keeping independent configuration in both files previously caused normal CLI startup to miss TypeScript-configured plugins. The launcher also selects the owning TypeScript file explicitly.

The web client is `wUmHt00awnKbC9Z3DXED0Ws6TYTVBNoh`, issuer `https://dev-xojmajo443e15z7n.us.auth0.com/`, API audience `https://wallet.privatedao.org/api`. The actual callback is `http://localhost:5173/auth/callback` (not `/callback`). A noninteractive authorization request on 2026-11-22 returned `login_required` to that exact callback, confirming callback acceptance; it does not prove a human login or silent token acquisition. The Management API's current web-origin allowlist still needs a signed-in acceptance check. The release pin stays `https://voice.privatedao.org`; the public runtime config currently leaves voice disabled, and that hostname did not resolve in the 2026-11-22 probe.

For separate processes, run Vite with `PDAO_VOICE_LOCAL_DEV=1 npm run dev` and the gateway with `AUTH_ISSUER=https://dev-xojmajo443e15z7n.us.auth0.com/ AUTH_AUDIENCE=https://wallet.privatedao.org/api VOICE_ALLOWED_ORIGINS=http://localhost:5173 VOICE_LOCAL_DEV=1 AWS_REGION=us-east-1 npm --prefix backend/voice start`. No credentials are placed in frontend configuration.

For separately prepared Android USB QA only, `PDAO_VOICE_ANDROID_USB_QA=1 node scripts/dev-voice.mjs` additionally admits the exact native origin `https://localhost`. It still requires the real native Auth0 API token and quotas. This flag does not set up TLS, change device trust, edit release assets, or run `adb`; the device owner supplies the local TLS proxy and USB reverse path. The gateway remains bound to `127.0.0.1:8787`. Without the flag, the native origin is rejected.

## Optional hosted build activation

Once the owned service is available, `PDAO_VOICE_RELEASE_ORIGIN=https://voice.privatedao.org npm run build` enables that exact origin in the emitted `dist/pdao-config.js`; the same option works with `npm run build:chrome` and with the web build consumed by Android sync. It appends a narrow frozen voice overlay after Vite writes the copied config, preserves other fields, and never edits `public/pdao-config.js`. Missing configuration leaves the build unchanged. HTTP, loopback, alternate domains, path suffixes and trailing slashes are rejected before building. Dev and preview do not activate this build option.

Before opting in, verify the owned hostname's DNS and valid TLS; POST/upgrade routing to the same process; the real issuer/audience and exact web/native/extension origins; human JWT enforcement; shared DynamoDB quota behavior; and bounded ticket, audio and interruption acceptance. The emitter does not establish any of those properties. Enabling an artifact is not a deployment or proof of a functioning hosted service.

Local startup needs Node.js 26, AWS credentials through the SDK default provider chain and an Auth0 API access token from the allowed local client. For a hosted service, omit `VOICE_LOCAL_DEV`, set `VOICE_QUOTA_TABLE` (DynamoDB string partition key `pk`, TTL on `expiresAt`), and configure exact allowed application origins. The process listens only on `127.0.0.1:8787` by default. An owned TLS reverse proxy must keep POST and WebSocket upgrades for each ticket on the same voice process. Exclude bearer and WebSocket subprotocol headers from proxy logs. The role needs `bedrock:InvokeModel` on the regional Nova 2 Sonic foundation model and `dynamodb:UpdateItem` on the quota table for conditional writes in the transaction. Deployment and Auth0 callback registration are independent release tasks.

The service verifies the JWT signature and its issuer, audience, subject and expiration before it reserves a quota or issues a ticket. In production, the same DynamoDB transaction enforces minute and daily limits per identity and across instances. Quota fails closed. Local development uses in-process counters with the same limits and still requires Auth0. Each process allows eight concurrent calls and one per identity. Calls end after 120 seconds, JWT expiration, or 15 seconds without valid input.

## Wire protocol

1. `POST /v1/voice/tickets` with the API access token in `Authorization: Bearer …`, a trusted `Origin`, and an empty body. HTTP 201 returns `{ "ticket": "…" }`.
2. Open `/v1/voice` with subprotocols `pdao.voice.v1` and `pdao.ticket.<ticket>` from the same origin. The opaque ticket expires within 30 seconds and is single-use. The server selects `pdao.voice.v1`.
3. Send `{"type":"start","role":"ask","language":"en-US"}`. The `bot` role can add a `policy` object with optional `maxOrderUsd` or `dailyBudgetUsd` (finite numbers from 0 to 1,000,000). These are discussion context only. Add `"captions":true` to receive only final model text events as `{type:"caption",role:"user"|"assistant",text}`. Captions are off by default.
4. Wait for `{ "type": "ready" }`, then send continuous binary PCM16 little-endian, 16 kHz, mono. Approximately 32 ms per frame is preferred. Incoming binary responses are raw PCM16 little-endian, 24 kHz, mono. On `{ "type": "interrupted" }`, stop playing and discard all queued audio from the interrupted response.
5. `{ "type": "stop" }` or socket close ends the conversation. The server sends `{ "type": "error", "code": "…" }` on stream or protocol failure. No service transcript, raw audio, or token logging is performed.

Sources

- https://docs.aws.amazon.com/nova/latest/nova2-userguide/sonic-getting-started.html
- https://docs.aws.amazon.com/nova/latest/nova2-userguide/sonic-output-events.html
- https://docs.aws.amazon.com/nova/latest/nova2-userguide/sonic-barge-in.html
- https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_InvokeModelWithBidirectionalStream.html
- https://github.com/aws-samples/amazon-nova-samples/tree/main/speech-to-speech/amazon-nova-2-sonic/sample-codes/websocket-nodejs
