import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { exportJWK, generateKeyPair, createLocalJWKSet, SignJWT } from 'jose'
import { WebSocket } from 'ws'
import { createAuthenticator, createQuota, quotaCounters } from './access.mjs'
import { forwardOutput, systemPrompt, openNovaConversation } from './nova.mjs'
import { createVoiceServer } from './server.mjs'

const origin = 'http://127.0.0.1:5173'
const other = 'http://127.0.0.1:4173'
const start = { type: 'start', role: 'ask', language: 'en-US' }

async function fixture(t, overrides = {}) {
  const calls = []
  const server = createVoiceServer({
    origins: new Set([origin, other]),
    authenticate: async token => {
      if (token !== 'fixture') throw Error('signature rejected')
      return { subject: 'example-user', expiry: Date.now() + 60_000 }
    },
    reserveQuota: createQuota({ local: true }),
    openConversation(options, hooks) {
      const { promise, resolve } = Promise.withResolvers()
      const input = Promise.withResolvers()
      const call = { options, hooks, stopped: false, sent: [], input: input.promise }
      calls.push(call)
      queueMicrotask(hooks.ready)
      return {
        done: promise,
        sendAudio(bytes) { call.sent.push(bytes); input.resolve(); return true },
        stop() { call.stopped = true; resolve() },
      }
    },
    ...overrides,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  const sockets = []
  t.after(async () => {
    for (const socket of sockets) socket.terminate()
    await new Promise(resolve => server.close(resolve))
  })
  const ticket = async (token = 'fixture', site = origin) => fetch(`${base}/v1/voice/tickets`, {
    method: 'POST', headers: { origin: site, ...(token && { Authorization: `Bearer ${token}` }) },
  })
  const connect = (ticket, site = origin) => {
    const ws = new WebSocket(base.replace('http', 'ws') + '/v1/voice', [ 'pdao.voice.v1', `pdao.ticket.${ticket}` ], { origin: site })
    ws.on('error', () => {})
    sockets.push(ws)
    return ws
  }
  return { ticket, connect, calls }
}

async function statusOnUpgrade(ws) {
  return new Promise(resolve => ws.on('unexpected-response', (_, reply) => {
    resolve(reply.statusCode)
    reply.destroy()
  }))
}

function nextMessage(ws) {
  return once(ws, 'message').then(([data, binary]) => binary ? data : JSON.parse(data))
}

async function ticketValue(response) {
  const reply = await response
  assert.equal(reply.status, 201)
  return (await reply.json()).ticket
}

test('requires verified identity, exact origin and one-time origin-bound WS ticket', async t => {
  const { ticket, connect, calls } = await fixture(t)
  assert.equal((await ticket(null)).status, 401)
  assert.equal((await ticket('bad')).status, 401)
  assert.equal((await ticket('fixture', 'https://untrusted.invalid')).status, 403)
  const key = await ticketValue(ticket())
  assert.match(key, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(await statusOnUpgrade(connect(key, other)), 401)
  const ws = connect(key)
  await once(ws, 'open')
  assert.equal(ws.protocol, 'pdao.voice.v1')
  assert.equal(await statusOnUpgrade(connect(key)), 401)
  assert.equal(calls.length, 0)
})

test('streams PCM, signals interruption, omits captions by default, closes on stop', async t => {
  const { ticket, connect, calls } = await fixture(t)
  const ws = connect(await ticketValue(ticket()))
  await once(ws, 'open')
  ws.send(JSON.stringify(start))
  assert.deepEqual(await nextMessage(ws), { type: 'ready' })
  const [call] = calls
  assert.equal(call.hooks.caption, undefined)
  const pcm = Buffer.from([1, 0, 2, 0])
  ws.send(pcm)
  await call.input
  const received = nextMessage(ws)
  call.hooks.audio(pcm)
  assert.deepEqual(await received, pcm)
  assert.deepEqual(call.sent, [pcm])
  const interrupted = nextMessage(ws)
  call.hooks.interrupted()
  assert.deepEqual(await interrupted, { type: 'interrupted' })
  const closed = once(ws, 'close')
  ws.send(JSON.stringify({ type: 'stop' }))
  await closed
  assert.ok(call.stopped)
})

test('restricts policy and caption opt-in and refuses pre-start binary audio', async t => {
  const { ticket, connect, calls } = await fixture(t)
  const ws = connect(await ticketValue(ticket()))
  await once(ws, 'open')
  ws.send(Buffer.from([0, 1]))
  assert.deepEqual(await nextMessage(ws), { type: 'error', code: 'invalid_audio' })
  await once(ws, 'close')
  const second = connect(await ticketValue(ticket()))
  await once(second, 'open')
  second.send(JSON.stringify({ ...start, role: 'bot', captions: true, policy: { maxOrderUsd: 15 } }))
  await nextMessage(second)
  const [call] = calls
  assert.deepEqual(call.options.policy, { maxOrderUsd: 15 })
  const caption = nextMessage(second)
  call.hooks.caption('user', 'example')
  assert.deepEqual(await caption, { type: 'caption', role: 'user', text: 'example' })
})

test('rejects invalid bot policy and fails closed on quota outage', async t => {
  const { ticket, connect, calls } = await fixture(t)
  const ws = connect(await ticketValue(ticket()))
  await once(ws, 'open')
  ws.send(JSON.stringify({ ...start, role: 'bot', policy: { maxOrderUsd: -1 } }))
  assert.deepEqual(await nextMessage(ws), { type: 'error', code: 'invalid_start' })
  assert.equal(calls.length, 0)
  const unavailable = await fixture(t, { reserveQuota: async () => { throw Error('database offline') } })
  assert.equal((await unavailable.ticket()).status, 503)
  assert.equal(unavailable.calls.length, 0)
})

test('applies per-user limits with subject-hashed counters', async () => {
  const quota = createQuota({ local: true })
  assert.equal(await quota('example-user'), true)
  assert.equal(await quota('example-user'), true)
  assert.equal(await quota('example-user'), false)
  assert.equal(await quota('second-user'), true)
  assert.ok(quotaCounters('example-user').every(([key]) => !key.includes('example-user')))
  assert.throws(() => createQuota({ local: false }), /VOICE_QUOTA_TABLE/)
})

test('authenticator validates signed JWT audience, issuer, expiry and human subject', async () => {
  const issuer = 'https://auth.example.invalid/'
  const audience = 'https://wallet.example.invalid/api'
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  const authenticator = createAuthenticator(issuer, audience, createLocalJWKSet({ keys: [await exportJWK(publicKey)] }))
  const sign = ({ sub = 'auth0|fixture', aud = audience, exp = '1m', iss = issuer, gty } = {}) =>
    new SignJWT(gty ? { gty } : {}).setProtectedHeader({ alg: 'RS256' }).setSubject(sub)
      .setIssuer(iss).setAudience(aud).setExpirationTime(exp).sign(privateKey)
  assert.equal((await authenticator(await sign())).subject, 'auth0|fixture')
  for (const token of [
    await sign({ aud: 'wrong' }), await sign({ iss: 'https://wrong.example.invalid/' }),
    await sign({ exp: 1 }), await sign({ sub: 'service@clients', gty: 'client-credentials' }),
  ]) await assert.rejects(authenticator(token))
})

test('discards interrupted audio and resumes on a new block in the same completion', async () => {
  const output = []
  const textStart = (contentId, role, generationStage) => ({ contentStart: { contentId, role, type: 'TEXT', additionalModelFields: JSON.stringify({ generationStage }) } })
  const text = (contentId, content) => ({ textOutput: { contentId, content } })
  const audioStart = contentId => ({ contentStart: { contentId, role: 'ASSISTANT', type: 'AUDIO' } })
  const audio = contentId => ({ audioOutput: { completionId: 'first', contentId, content: 'AQACAA==' } })
  const end = (contentId, stopReason) => ({ contentEnd: { contentId, stopReason } })
  const events = [{ completionStart: { completionId: 'first' } }, textStart('s', 'ASSISTANT', 'SPECULATIVE'),
    text('s', 'unspoken speculation'), end('s'), audioStart('a'), audio('a'), end('interruption', 'INTERRUPTED'),
    end('second-notice', 'INTERRUPTED'), audio('a'), textStart('u', 'USER', 'FINAL'), text('u', 'next question'),
    end('u'), audioStart('b'), audio('a'), audio('b')]
  const incoming = events.map(event => ({ chunk: { bytes: Buffer.from(JSON.stringify({ event })) } }))
  await forwardOutput(incoming, {
    audio: pcm => output.push(pcm), interrupted: () => output.push('barge-in'),
    caption: (role, text) => output.push([role, text]),
  })
  const pcm = Buffer.from([1, 0, 2, 0])
  assert.deepEqual(output, [pcm, 'barge-in', ['user', 'next question'], pcm])
})

test('loads project context for voice without asking the model to execute actions', () => {
  const context = readFileSync(new URL('./trusted-project-context.txt', import.meta.url), 'utf8').trim()
  const ask = { role: 'ask', language: 'en-US' }
  const bot = { role: 'bot', language: 'en-US', policy: { maxOrderUsd: 10 } }
  for (const options of [ask, bot]) {
    const prompt = systemPrompt(options)
    assert.equal(systemPrompt(options), prompt)
    assert.ok(prompt.includes(context))
    assert.match(prompt, /no live tools/)
  }
  assert.match(systemPrompt(bot), /"maxOrderUsd":10/)
  assert.doesNotMatch(systemPrompt(ask), /"maxOrderUsd"/)
  assert.match(context, /PDAO Wallet is a consumer wallet and also a client for organizational use cases/)
  assert.match(context, /Nine are configured; Stellar is planned at the ecosystem level/)
  assert.match(context, /27 entries: 26 capabilities plus privatepay\.x402/)
  assert.match(context, /x402 is its HTTP 402 challenge\/payment-proof protocol/)
  assert.match(context, /EXACT quoted USDC transfer on Solana, with the NETWORK FEE SEPARATE/)
  assert.match(context, /eligible first-party ecosystem fees\/access, service credits and discounts/)
  assert.match(context, /Eligibility excludes third-party seller services/)
  assert.match(context, /PROPOSED economics convert only EARNED PLATFORM REVENUE to PDAO for treasury/)
  assert.match(context, /Customer principal, seller proceeds and network fees are excluded/)
  assert.match(context, /Conversion has NOT BEEN VERIFIED RUNNING/)
  assert.match(context, /Founder COMMERCIAL DESIGN ONLY for assistant\/bot access, including independent interactive Ask PDAO/)
  for (const option of ['Individual prepaid:', 'Bundled prepaid:', 'Pay per use:', 'Trial quota:']) {
    assert.ok(context.includes(option), option)
  }
  assert.match(context, /NEVER an automatic charge/)
  assert.match(context, /No current launch price, payment currency, checkout, billing vendor or active entitlement is established/)
  assert.match(context, /Fahd Kotb as founder and owner/)
})

test('both audio roles actually send address-privacy and mobile-trading boundaries without execution tools', async () => {
  for (const role of ['ask', 'bot']) {
    const events = []
    const controller = new AbortController()
    let complete
    const conversation = openNovaConversation({
      async send(command) {
        const consume = (async () => {
          for await (const chunk of command.input.body) {
            const event = JSON.parse(Buffer.from(chunk.chunk.bytes).toString()).event
            events.push(event)
            if (event.contentStart?.type === 'AUDIO') break
          }
        })()
        complete = consume
        return { body: (async function* () { await consume; yield* [] })() }
      },
    }, { role, language: 'en-US' }, {
      signal: controller.signal, ready() {}, audio() { assert.fail('No audio input or output in this fixture') },
      interrupted() {},
    })
    await conversation.done
    await complete
    controller.abort()
    const prompt = events.find(event => event.textInput)?.textInput.content
    assert.equal(prompt, systemPrompt({ role, language: 'en-US' }))
    assert.match(prompt, /Only for public wallet address, address-sharing or address-privacy questions and their follow-ups/)
    assert.match(prompt, /A public address can receive assets; sharing it does not itself authorize spending/)
    assert.match(prompt, /anyone can inspect and correlate public on-chain activity and balances linked to that address/)
    assert.match(prompt, /never describe address sharing as without risk, anonymous or private/)
    assert.match(prompt, /Keep private keys, recovery phrases and credentials private; never ask for them/)
    assert.match(prompt, /Correct any earlier blanket public-address privacy claim/)
    assert.match(prompt, /Do not introduce this topic into unrelated answers/)
    assert.match(prompt, /Only for questions about trading through mobile platforms/)
    assert.match(prompt, /external signing wallet, an authorized provider account, and token discovery/)
    assert.match(prompt, /no delegated FOMO, Moonshot or GMGN account execution is established/)
    assert.match(prompt, /Read-only account\/statement imports and watch addresses cannot sign or trade/)
    assert.match(prompt, /user independently verifies and enters the exact mint, side and size/)
    assert.match(prompt, /actual available quote/)
    assert.match(prompt, /explicitly approves in their wallet/)
    assert.match(prompt, /candidate implementation, not proof of live or funded execution/)
    assert.match(prompt, /never select or inject mints, size, funding, recipients, routes or transaction payloads/)
    assert.match(prompt, /Spoken consent is not wallet approval/)
    assert.match(prompt, /Do not introduce this topic into unrelated conversation/)
    assert.ok(!events.find(event => event.promptStart).promptStart.toolUseOutputConfiguration)
  }
})
