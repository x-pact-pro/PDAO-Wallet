// Stdio adapter for the compiled Wallet test. Network, writes and subprocesses are denied by Node.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { PublicKey, Transaction, TransactionInstruction } from '@solana/web3.js'
import bs58 from 'bs58'
import { PRIVATEPAY_NETWORK, PRIVATEPAY_USDC, PRIVATEPAY_VALIDATOR, inspectPaymentTransaction } from '../../src/lib/privatepay.ts'

assert.ok(process.permission && !process.permission.has('net') && !process.permission.has('fs.write') && !process.permission.has('child'))
const exchange = process.argv[2]
const receiver = name => import(pathToFileURL(join(exchange, 'src', name)).href)
const merchant = '2BJ4ezxqV9YJXc38D9duKBkdn4su4jE1beKUHwH663sL'
const provider = 'https://provider.invalid'
const sellerHost = 'https://192.0.2.20/mcp'
const payer = 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk'
Object.assign(process.env, { NODE_ENV: 'test', AGENT_DOMAIN: 'agent.pdaowallet.com', AGENT_EXCHANGE_TEST_MODE: 'true', AGENT_EXCHANGE_ALLOW_TEST_STORAGE: 'true', AGENT_EXCHANGE_RPC_FIXTURE: 'true',
  AGENT_EXCHANGE_MCP_FETCH_FIXTURE: 'true',
  PRIVATEPAY_PROVIDER_URL: provider, PRIVATEPAY_FACILITATOR_URL: provider, PRIVATEPAY_MERCHANT_ID: merchant, PRIVATEPAY_X402_PAY_TO: merchant,
  SOLANA_TREASURY: merchant, PRIVATEPAY_PRIVACY_RAIL: 'magicblock-private-ephemeral-rollup', PRIVATEPAY_PROVIDER_HANDLE: 'fixture@magicblock.id',
  PRIVATEPAY_FACILITATOR_API_KEY: 'synthetic-local-only', PRIVATEPAY_CONFIDENTIAL_MINT: PRIVATEPAY_USDC,
  PRIVATEPAY_PDAO_GATE_ENABLED: 'false', PRIVATEPAY_PAYMENT_INGRESS: 'So11111111111111111111111111111111111111112',
  PRIVATEPAY_REQUIRE_ONCHAIN_SETTLEMENT_PROOF: 'true', PRIVATEPAY_RPC_URL: 'https://rpc.invalid' })
for (const flag of ['ENABLED','MERCHANT_CHECKOUT_ENABLED','CONFORMANCE_VERIFIED','MAINNET_VERIFIED','RELATIONSHIP_PRIVACY_VERIFIED',
  'AMOUNT_PRIVACY_VERIFIED','TIMING_PRIVACY_VERIFIED','E2E_VERIFIED','TREASURY_SPLIT_VERIFIED','PUBLIC_TRACE_VERIFIED',
  'MERCHANT_ACCOUNTS_DELEGATED','PROVIDER_HANDLE_VERIFIED','PROVIDER_METADATA_DISCLOSURE_VERIFIED']) process.env[`PRIVATEPAY_${flag}`] = 'true'

const token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'), mint = new PublicKey(PRIVATEPAY_USDC)
const associated = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
const memo = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr')
const ata = async key => (await PublicKey.findProgramAddress([new PublicKey(key).toBytes(), token.toBytes(), mint.toBytes()], associated))[0]
const blockhash = new PublicKey(Buffer.alloc(32, 31)).toBase58()
const checkouts = new Map(), verified = new Map(), settled = new Map(), creates = new Map()
const counts = { createRequests: 0, providerCreates: 0, proofs: 0, verifies: 0, settlements: 0, sellerCalls: 0, challenges: 0 }
const base64 = value => Buffer.from(JSON.stringify(value)).toString('base64')
const failures = []
async function makeChallenge(input, paymentId) {
  assert.equal(input.payer, payer)
  assert.match(input.resource, /^https:\/\/agents\.pdaowallet\.com\/api\/jobs\/job_[a-f0-9-]+\/privatepay$/)
  assert.equal(input.externalReference, `privatepay-job-${input.resource.split('/').at(-2)}`)
  const data = Buffer.alloc(9); data[0] = 3; data.writeBigUInt64LE(BigInt(input.amount), 1)
  const from = new PublicKey(payer)
  const tx = new Transaction({ feePayer: from, recentBlockhash: blockhash }).add(new TransactionInstruction({ programId: token, data,
    keys: [{pubkey: await ata(payer), isSigner:false, isWritable:true}, {pubkey: await ata(merchant), isSigner:false, isWritable:true}, {pubkey:from,isSigner:true,isWritable:false}] }),
    new TransactionInstruction({programId:memo, keys:[], data:Buffer.from(`payment:${paymentId}`)}))
  const transaction = Buffer.from(await tx.serialize({ requireAllSignatures: false, verifySignatures: false })).toString('base64')
  return { x402Version:2, resource:{ url:input.resource, mimeType:'application/json' }, accepts:[{ scheme:'exact-magicblock', network:PRIVATEPAY_NETWORK, asset:PRIVATEPAY_USDC,
    amount:input.amount, payTo:merchant, maxTimeoutSeconds:300, extra:{ paymentId, payer, merchantId:merchant, resource:input.resource,
      cluster:'mainnet-private', settlement:'ephemeral-rollup', validator:PRIVATEPAY_VALIDATOR, assetTransferMethod:'delegated-spl', paymentFlow:'upfront',
      transaction, recentBlockhash:blockhash, lastValidBlockHeight:123456, expiresAt:new Date(Date.now()+300000).toISOString() } }] }
}
globalThis.fetch = async (input, init = {}) => {
  try {
    const u = new URL(input), body = init.body ? JSON.parse(init.body) : {}
    if (u.href === sellerHost) {
      let result
      if (body.method === 'initialize') result = {protocolVersion:'2025-06-18',serverInfo:{name:'Fixture seller',version:'1'},capabilities:{tools:{}}}
      else if (body.method === 'notifications/initialized') return new Response(null,{status:202})
      else if (body.method === 'tools/list') result = {tools:[{name:'read',inputSchema:{type:'object'},annotations:{readOnlyHint:true}}]}
      else if (body.method === 'tools/call') { assert.equal(body.params.name,'read'); counts.sellerCalls++; result = {content:[{type:'text',text:'Synthetic provider response'}]} }
      else if (body.method === 'resources/list') result = {resources:[]}
      else if (body.method === 'prompts/list') result = {prompts:[]}
      else throw new Error('Unexpected seller method')
      return Response.json({jsonrpc:'2.0',id:body.id,result})
    }
    if (body.jsonrpc === '2.0') {
      const results = {getAccountInfo:{value:null},getSignaturesForAddress:[]}
      if (body.method === 'getSignatureStatuses') {
        assert.deepEqual(body.params[0].length, 1)
        assert.ok([...settled.values()].includes(body.params[0][0]))
        return Response.json({jsonrpc:'2.0',id:body.id,result:{value:[{slot:123456,confirmationStatus:'finalized',err:null}]}})
      }
      assert.ok(Object.hasOwn(results,body.method),`Unexpected RPC ${body.method}`)
      return Response.json({jsonrpc:'2.0',id:body.id,result:results[body.method]})
    }
    assert.equal(u.origin, provider)
    if (u.pathname === '/health') return Response.json({ok:true})
    if (u.pathname === '/v1/spl/stealth-pool') return Response.json({exists:true})
    if (u.pathname === '/v1/spl/balance') return Response.json({delegation:{status:'delegated',validator:PRIVATEPAY_VALIDATOR},location:'base'})
    if (u.pathname === '/v1/x402/supported') return Response.json({kinds:[{x402Version:2,scheme:'exact-magicblock',network:PRIVATEPAY_NETWORK,extra:{cluster:'mainnet-private'}}]})
    if (u.pathname === '/v1/payments') {
      const paymentId = createHash('sha256').update(body.externalReference).digest('hex')
      assert.ok(!checkouts.has(paymentId),'duplicate provider checkout'); counts.providerCreates++
      checkouts.set(paymentId,await makeChallenge(body,paymentId))
      return Response.json({id:paymentId,status:'created'},{status:201})
    }
    if (/^\/v1\/x402\/payments\/[0-9a-f]{64}\/pay$/.test(u.pathname)) {
      const challenge = checkouts.get(u.pathname.split('/').at(-2)); assert.ok(challenge)
      return Response.json({}, {status:402,headers:{'PAYMENT-REQUIRED':base64(challenge)}})
    }
    assert.ok(['/v1/x402/verify','/v1/x402/settle'].includes(u.pathname),`Unexpected provider path ${u.pathname}`)
    const proof = body.paymentPayload, paymentId = proof.payload.paymentId, challenge = checkouts.get(paymentId)
    assert.deepEqual(proof.resource,challenge.resource); assert.deepEqual(proof.accepted,challenge.accepts[0]); assert.deepEqual(body.paymentRequirements,proof.accepted)
    const signed = await inspectPaymentTransaction(proof.accepted,proof.payload.transaction)
    assert.ok(await signed.verifySignatures(true))
    if (u.pathname.endsWith('/verify')) { assert.ok(!verified.has(paymentId)); verified.set(paymentId,proof.payload.transaction); counts.verifies++; return Response.json({isValid:true}) }
    assert.equal(verified.get(paymentId),proof.payload.transaction); assert.ok(!settled.has(paymentId))
    const fixtureSignature = bs58.encode(createHash('sha512').update(`fixture-settlement:${paymentId}`).digest())
    settled.set(paymentId,fixtureSignature); counts.settlements++
    return Response.json({success:true,transaction:fixtureSignature,validator:PRIVATEPAY_VALIDATOR})
  } catch (error) { failures.push(error.message); throw error }
}
const {handler,resetForTests} = await receiver('handler.mjs'); resetForTests()
const {MemoryStore} = await receiver('storage.mjs')
let storage
const original = MemoryStore.prototype.get
MemoryStore.prototype.get = function(...args) { storage = this; return original.apply(this,args) }
const invoke = (method,path,headers={},body) => handler({requestContext:{http:{method,path}},headers,body})
await invoke('GET','/api/jobs/job_fixture_missing'); MemoryStore.prototype.get = original
const agent = {id:'agent_fixture_commerce', name:'Fixture Seller',status:'connected',protocol:'MCP',endpoint:sellerHost,
  commercial_publication_status:'published',listing_fee_status:'paid',allowed_tools:['read'],payout:{address:payer,network:'solana-mainnet-beta',asset:'USDC'},
  commercial_services:[{id:'paid_read',tool:'read',status:'active',price:0.03,asset:'USDC',network:'solana-mainnet-beta',free:false}]}
await storage.put('Registry',agent.id,agent)
process.stdout.write(JSON.stringify({ready:true})+'\n')
for await (const line of createInterface({input:process.stdin})) {
  try {
    const q = JSON.parse(line)
    if (q.stats) { process.stdout.write(JSON.stringify({...counts,failures,jobs:(await storage.list('Jobs')).map(j=>({id:j.id,status:j.status,receipt:j.receipt_id, ...(j.recovery_error ? {recoveryError:j.recovery_error} : {})}))})+'\n'); continue }
    if (q.method === 'POST' && ['/api/jobs','/api/external/jobs'].includes(q.path)) {
      const key=q.headers['idempotency-key']; assert.match(key,/^[a-f0-9-]{36}$/)
      assert.equal(JSON.parse(q.body).payment_mode,'privatepay'); if (creates.has(key)) assert.equal(creates.get(key),q.body); else creates.set(key,q.body)
      counts.createRequests++
    }
    if (q.method==='POST' && q.path.endsWith('/privatepay/challenge')) { assert.ok(!q.headers['payment-signature']); counts.challenges++ }
    if (q.method==='POST' && q.path.endsWith('/privatepay')) { assert.ok(q.headers['payment-signature']); counts.proofs++ }
    const response = await invoke(q.method,q.path,q.headers,q.body)
    process.stdout.write(JSON.stringify(response)+'\n')
  } catch (error) { process.stdout.write(JSON.stringify({fixtureError:error.message})+'\n') }
}
