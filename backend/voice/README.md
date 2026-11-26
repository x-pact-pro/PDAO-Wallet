# PDAO voice service

One authenticated WebSocket streams microphone PCM to Amazon Nova 2 Sonic and streams spoken PCM back to the client. Nova can interrupt an answer in progress. Ask and Bot use the same audio transport and server-owned project context. The service offers no trade, signing, payment or external research tools.

```sh
# From the wallet repository, with Node.js 24.10.0 and installed locked dependencies:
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

Local startup needs Node.js 24.10.0, AWS credentials through the SDK default provider chain and an Auth0 API access token from the allowed local client. For a hosted service, omit `VOICE_LOCAL_DEV`, set `VOICE_QUOTA_TABLE` (DynamoDB string partition key `pk`, TTL on `expiresAt`), and configure exact allowed application origins. The process listens only on `127.0.0.1:8787` by default. An owned TLS reverse proxy must keep POST and WebSocket upgrades for each ticket on the same voice process. Exclude bearer and WebSocket subprotocol headers from proxy logs. The role needs `bedrock:InvokeModel` on the regional Nova 2 Sonic foundation model and `dynamodb:UpdateItem` on the quota table for conditional writes in the transaction. Deployment and Auth0 callback registration are independent release tasks.

The service verifies the JWT signature and its issuer, audience, subject and expiration before it reserves a quota or issues a ticket. In production, the same DynamoDB transaction enforces minute and daily limits per identity and across instances. Quota fails closed. Local development uses in-process counters with the same limits and still requires Auth0. Each process allows eight concurrent calls and one per identity. Calls end after 120 seconds, JWT expiration, or 15 seconds without valid input.

## Wire protocol

1. `POST /v1/voice/tickets` with the API access token in `Authorization: Bearer …`, a trusted `Origin`, and an empty body. HTTP 201 returns `{ "ticket": "…" }`.
2. Open `/v1/voice` with subprotocols `pdao.voice.v1` and `pdao.ticket.<ticket>` from the same origin. The opaque ticket expires within 30 seconds and is single-use. The server selects `pdao.voice.v1`.
3. Send `{"type":"start","role":"ask","language":"en-US"}`. The `bot` role can add a `policy` object with optional `maxOrderUsd` or `dailyBudgetUsd` (finite numbers from 0 to 1,000,000). These are discussion context only. Add `"captions":true` to receive only final model text events as `{type:"caption",role:"user"|"assistant",text}`. Captions are off by default.
4. Wait for `{ "type": "ready" }`, then send continuous binary PCM16 little-endian, 16 kHz, mono. Approximately 32 ms per frame is preferred. Incoming binary responses are raw PCM16 little-endian, 24 kHz, mono. On `{ "type": "interrupted" }`, stop playing and discard all queued audio from the interrupted response.
5. `{ "type": "stop" }` or socket close ends the conversation. The server sends `{ "type": "error", "code": "…" }` on stream or protocol failure. No service transcript, raw audio, or token logging is performed.

### Optional inspected quote discussion

For either role, the client may explicitly attach `quote` to the initial `start` event to discuss the snapshot the customer selected. The matching frontend type is `src/lib/reviewedVoiceQuote.ts`. The complete start event is limited to 4096 UTF-8 bytes when it contains a quote; starts without a quote retain the existing 1024-byte limit. The WebSocket's 8192-byte frame limit is unchanged.

All 14 quote fields below are required; extra fields are rejected. No wallet address, provider order ID, transaction payload, receipt, arbitrary description or model instruction is accepted in this object.

| Field | Accepted value |
| --- | --- |
| `reference` | UUIDv4 local review identifier, not proof of an order or receipt |
| `expiresAt` | Safe integer epoch milliseconds, strictly after server time and at most 30 seconds ahead |
| `network` | Exactly `solana-mainnet` |
| `provider` | Exactly `jupiter-metis` |
| `inputMint`, `outputMint` | Distinct canonical base58 encodings of 32 bytes; exactly one is wrapped SOL |
| `inputAmount`, `estimatedOutput`, `minimumOutput` | Positive normalized display decimal strings: 1–20 integer digits, no leading zeros except `0`, optional 1–255 fractional digits ending in a nonzero digit |
| `slippageBps`, `platformFeeBps` | Integers from 0 through 100 |
| `feeMint` | `null` when `platformFeeBps` is zero; otherwise exactly one of the two mints |
| `networkFeeCeilingSol`, `rentCeilingSol` | Normalized nonnegative display decimal strings in SOL, with at most 20 integer digits and 9 fractional digits; zero is `"0"` |

The minimum must not exceed the estimate, using exact decimal comparison. Exponents, numeric JSON amounts, whitespace, trailing fractional zeros and negative values are rejected. The time bound accommodates a 25-second inspected intent and at most 5 seconds of future clock skew. There is **no grace after the stated expiry**.

Validation establishes format and freshness only. It makes no provider or chain request and does not establish quote provenance, token legitimacy, sufficient funds, transaction safety or a confirmed fill. The model receives the bounded snapshot as data for this session, retaining the existing role and optional Bot planning policy. SOL and the exact canonical USDC mint are named; other mints remain selected SPL tokens. The prompt distinguishes estimated output from the quoted minimum and labels network fee and rent values as ceilings, not actual charges. A request to halve or otherwise resize requires the customer to change the desk input and obtain a fresh quote. There are no model quote, resize, signing, sending or receipt tools.

Malformed, injected, oversized or already expired start input returns the fixed `invalid_start` error before opening the model stream. Invalid JSON within the ordinary 1024-byte envelope retains `invalid_message`. A second start cannot replace the quote. To discuss a replacement, end the call and start a new session with a fresh ticket; no quote is carried into a later unquoted session.

At quote expiry, the gateway sends `{"type":"error","code":"quote_expired"}`, closes the socket with code 1008, stops and immediately aborts the upstream model, and drops late ready, audio, interruption and caption callbacks. Input and output paths also check expiry in case a timer is delayed. Earlier JWT, idle, stop and session limits still apply. The client must independently stop the call and clear **all queued playback** at its local quote expiry, account change or quote replacement: the server cannot retract PCM already delivered. Spoken consent never substitutes for approval in the signing wallet.

The focused `voice.test.mjs` coverage uses synthetic quote data, loopback sockets and an in-process model-stream fixture. It covers exact arithmetic, field and byte bounds, both roles, session isolation, expiry before and after readiness, upstream cancellation and late-output suppression. These tests are not a live Nova accuracy evaluation, a provider quote or a funded execution result.

Sources

- https://docs.aws.amazon.com/nova/latest/nova2-userguide/sonic-getting-started.html
- https://docs.aws.amazon.com/nova/latest/nova2-userguide/sonic-output-events.html
- https://docs.aws.amazon.com/nova/latest/nova2-userguide/sonic-barge-in.html
- https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_InvokeModelWithBidirectionalStream.html
- https://github.com/aws-samples/amazon-nova-samples/tree/main/speech-to-speech/amazon-nova-2-sonic/sample-codes/websocket-nodejs
