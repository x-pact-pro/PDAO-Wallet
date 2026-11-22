# PDAO voice service

One authenticated WebSocket streams microphone PCM to Amazon Nova 2 Sonic and streams spoken PCM back to the client. Nova can interrupt an answer in progress. Ask and Bot use the same audio transport and server-owned project context. The service offers no trade, signing, payment or external research tools.

```sh
cd backend/voice
npm ci
npm test
AUTH_ISSUER=https://dev-xojmajo443e15z7n.us.auth0.com/ \
AUTH_AUDIENCE=https://wallet.privatedao.org/api \
VOICE_ALLOWED_ORIGINS=http://127.0.0.1:5173 \
VOICE_LOCAL_DEV=1 AWS_REGION=us-east-1 npm start
```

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
