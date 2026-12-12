import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import * as vault from './walletVault'
import bs58 from 'bs58'
import { verifyAsync } from '@noble/ed25519'
import { bn254 } from '@noble/curves/bn254.js'
import { initializePoseidon, ShieldedKeypair, SigningKey, type ShieldedAddress } from '@heliuslabs/spr'
import { bytes32 } from '@heliuslabs/spr/keypair'
import { addressBytes, bytesToBigInt, internalUserRecordPda, poseidon } from '@heliuslabs/spr/internal'
import * as iface from '@heliuslabs/spr/interface'
import { proverRequestBody } from '@heliuslabs/spr/client'
import { createSolanaRpc, getCompiledTransactionMessageDecoder, getTransactionDecoder } from '@solana/kit'
import history from '../../scripts/fixtures/spr-indexed-history.json'
import { deriveLocalReadAuthority, type WalletRecord } from './walletVault'
import * as state from './sprHumanState'
import * as local from './sprLocalProver'
import { verifyLocalHumanProof } from './sprHumanProof'
import { getHumanSprTransferCapability, getHumanSprWithdrawalCapability, prepareHumanSprTransfer, prepareHumanSprWithdrawal,
  prepareWithLocalHumanProver, prepareSelfWithdrawalWithLocalHumanProver, parseHumanTransferLamports, observeHumanSprReceipt, recoverHumanSprSubmission, readHumanSprSubmission, observeHumanSprRecipientCredit, type LocalHumanProver } from './sprHumanTransfer'

const phrase = [...Array(11).fill('abandon'), 'about'].join(' ')
const password = 'public BIP39 test vector'
let record: WalletRecord, sender: ShieldedAddress, recipient: ShieldedAddress
const events = history.transactionGroups.data.flatMap(group => group.events)
const notes = events.flatMap(e => e.outputSlots.map(slot => slot.outputContext))
const nullifiers = [...new Set([0n, ...events.flatMap(e => e.nullifiers.map(n => bytesToBigInt(bs58.decode(n)))), bn254.fields.Fr.ORDER-1n])].sort((a,b) => a < b ? -1 : 1)
const field = (v: bigint) => bytes32(Buffer.from(v.toString(16).padStart(64,'0'), 'hex'))
function opening(leaves: Uint8Array[], index: number, depth: number) {
  let nodes = leaves, empty = field(0n), pos = index
  const path: string[] = []
  for (let level = 0; level < depth; level++) {
    path.push(bs58.encode(nodes[pos ^ 1] ?? empty))
    const next = []
    for (let j = 0; j < nodes.length; j += 2) next.push(poseidon([nodes[j], nodes[j+1] ?? empty]))
    nodes = next; pos = Math.floor(pos/2); empty = bytes32(poseidon([empty,empty]))
  }
  return { root: bytes32(nodes[0]), path }
}
beforeAll(async () => {
  await initializePoseidon()
  const salt = new Uint8Array(16).fill(1), iv = new Uint8Array(12).fill(2), encoder = new TextEncoder()
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey'])
  const key = await crypto.subtle.deriveKey({ name:'PBKDF2', salt, iterations:310000, hash:'SHA-256' }, material, { name:'AES-GCM',length:256 }, false, ['encrypt'])
  const ciphertext = await crypto.subtle.encrypt({name:'AES-GCM',iv}, key, encoder.encode(JSON.stringify({phrase})))
  record = { id: 'public-test-vector', format: 1, createdAt: 0, solanaAddress: history.owner, evmAddress: '', salt: Buffer.from(salt).toString('base64'), iv: Buffer.from(iv).toString('base64'), ciphertext: Buffer.from(ciphertext).toString('base64') }
  const shielded = (seed: Uint8Array) => { const pair = ShieldedKeypair.fromKeypair(SigningKey.fromEd25519Bytes(bytes32(seed))); try { return pair.shieldedAddress() } finally { pair.destroy() } }
  sender = await deriveLocalReadAuthority(record,password,new AbortController().signal,shielded)
  recipient = shielded(new Uint8Array(32).fill(6))
},90_000)
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

// Independent synthetic account state. The opt-in integration reads exact publisher ELFs from disk.
async function accountRows(bank: state.HumanBank, elfs: string | undefined) {
  const rows = new Map<string, unknown>()
  const add = (key: string, owner: string, executable: boolean, data: Uint8Array) => rows.set(key,{owner,executable,lamports:1_000_000,rentEpoch:0,space:data.length,data:[Buffer.from(data).toString('base64'),'base64']})
  const loader = 'BPFLoaderUpgradeab1e11111111111111111111111'
  for (const [id, data, file] of [[iface.SHIELDED_POOL_PROGRAM_ID,'CMV9fRyA66cwi1ce4bynyXR9zDU7f99gXZWCUNesp8xr','pool-shielded_pool_program.so'],[iface.USER_REGISTRY_PROGRAM_ID,'J6vMbnvEFvjgGzYPvgp5XdS7qpxng2ETjDLCmbyj1dHA','registry-spr_user_registry.so']]) {
    add(id,loader,true,Buffer.concat([Buffer.from([2,0,0,0]), bs58.decode(data)]))
    const header = Buffer.alloc(45); header[0] = 3
    add(data,loader,false,Buffer.concat([header, elfs ? readFileSync(join(elfs,file)) : Buffer.from('untrusted ELF')]))
  }
  const tree = Buffer.alloc(iface.TREE_ACCOUNT_SIZE); tree[0] = iface.StateDiscriminator.treeAccount; tree[1] = 1
  tree.writeBigUInt64LE(bank.perNullifier,iface.TREE_FEES_OFFSET); tree.writeUInt16LE(1,iface.UTXO_ROOT_HISTORY_LEN_OFFSET)
  tree.writeUInt16LE(iface.UTXO_ROOT_HISTORY_CAPACITY,iface.UTXO_ROOT_HISTORY_CAPACITY_OFFSET); tree[iface.UTXO_SUBTREES_LEN_OFFSET] = 32
  tree.set(bank.roots.stateRoot,iface.UTXO_ROOT_HISTORY_OFFSET); tree.writeBigUInt64LE(1n,iface.NULLIFIER_ROOT_HISTORY_CURSOR_OFFSET); tree.set(bank.roots.nullifierRoot,iface.NULLIFIER_ROOT_HISTORY_OFFSET)
  add(state.defaultTree,iface.SHIELDED_POOL_PROGRAM_ID,false,tree)
  for (const addr of [bank.owner,bank.to]) {
    const owner = addr.solanaAddress(), pda = await internalUserRecordPda(owner)
    add(pda.address,iface.USER_REGISTRY_PROGRAM_ID,false,Buffer.concat([Buffer.from([1]),addressBytes(owner),Buffer.from([pda.bump]),addr.nullifierPublicKey,addr.viewingPublicKey.toBytes(),Buffer.from([0])]))
  }
  return rows
}
function fixtureProver(action: string): LocalHumanProver {
  return async inputs => {
    const publicInput = String(inputs.payload.publicInputHash)
    const engine = process.env.SPR_SYNTHETIC_PROVER
    if (engine) {
      const request = process.env.SPR_SYNTHETIC_PROVER_FORMAT === 'sdk-inputs'
        ? JSON.stringify(inputs, (_key, v: unknown) => typeof v === 'bigint' ? { bigint: String(v) } : v instanceof Uint8Array ? { bytes: Array.from(v) } : v)
        : JSON.stringify(proverRequestBody(inputs))
      const proof = JSON.parse(execFileSync(engine,[],{input:request, maxBuffer:100000}).toString())
      writeFileSync(`/tmp/pdao-human-${action}-public.json`,JSON.stringify({publicInput,proof},null,2)+'\n')
      return proof
    }
    const fixture = JSON.parse(readFileSync(new URL(`./__fixtures__/spr-human-${action}.json`,import.meta.url),'utf8'))
    expect(publicInput).toBe(fixture.publicInput)
    return fixture.proof
  }
}
async function scenario(withdrawal = false, verifyBank = Boolean(process.env.SPR_FIXTURE_ELFS)) {
  const signal = new AbortController().signal, to = withdrawal ? sender : recipient
  const noteHashes = notes.map(n => bs58.decode(n.hash)), nfLeaves = nullifiers.slice(0,-1).map((low,i)=>poseidon([field(low),field(nullifiers[i+1])]))
  const bank: state.HumanBank = { slot:3n, owner:sender, to, perNullifier:12n, roots:{stateRoot:opening(noteHashes,0,32).root,stateRootIndex:0,nullifierRoot:opening(nfLeaves,0,40).root,nullifierRootIndex:0} }
  const rows = await accountRows(bank,process.env.SPR_FIXTURE_ELFS)
  vi.spyOn(vault,'listWallets').mockResolvedValue([record])
  const journal = new Map<string,string>()
  vi.stubGlobal('localStorage',{getItem:(k:string)=>journal.get(k)??null,setItem:(k:string,v:string)=>journal.set(k,v)})
  let busy = false
  vi.stubGlobal('navigator',{locks:{request:async (_key:string,_opts:unknown,callback:(lock:object|null)=>Promise<unknown>)=>{
    if(busy) return callback(null); busy=true; try {return await callback({})} finally {busy=false}
  }}})
  const liveBank = process.env.SPR_SYNTHETIC_BANK ? createRequire(import.meta.url)(process.env.SPR_SYNTHETIC_BANK)(rows,notes,poseidon,process.env.SPR_FIXTURE_ELFS) : undefined
  if (!verifyBank) vi.spyOn(state,'humanBank').mockResolvedValue(bank)
  // Repeat only the SDK's ephemeral salts/blindings in this public-key fixture, to replay a genuine public proof.
  let nonce = 0
  vi.spyOn(crypto,'getRandomValues').mockImplementation(array => { if (!(array instanceof Uint8Array)) throw Error('Unexpected entropy request'); for (let i=0;i<array.length;i++) array[i]=(i+1+(++nonce)*7)&255; return array })
  let spent = false, valid = true, badBalance = false, invalidPath = false, fee = 5000, simulations = 0
  const methods: string[] = []; let originalSignature = '', wire = '', lose = false, corruptWire = false, status: null | 'confirmed' | 'finalized' = null
  const blockhash = liveBank?.blockhash ?? bs58.encode(new Uint8Array(32).fill(55))
  const ctx = {slot:3}, withCtx = (value: unknown) => ({context:ctx,value})
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url,init) => {
    if (String(url) !== state.humanRpcUrl && String(url) !== state.humanRpcUrl+'/') return send(url,init)
    const {method,id,params} = JSON.parse(String(init?.body)); methods.push(method)
    let result: unknown
    switch(method) {
      case 'getGenesisHash': result = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'; break
      case 'getMultipleAccounts': result = withCtx(params[0].map((key: string)=>rows.get(key) ?? null)); break
      case 'getBlockTime': result = Math.floor(Date.now()/1000); break
      case 'getLatestBlockhash': result = withCtx({blockhash,lastValidBlockHeight:123}); break
      case 'getSlot': result = 3; break
      case 'getBlockHeight': result = 100; break
      case 'isBlockhashValid': result = withCtx(valid); break
      case 'getFeeForMessage': result = withCtx(fee); break
      case 'getBalance': result = withCtx(1000000); break
      case 'getAccountInfo': result = withCtx(spent ? {owner:iface.SHIELDED_POOL_PROGRAM_ID,lamports:1,data:['','base64'],executable:false,space:0,rentEpoch:0}:null); break
      case 'simulateTransaction': {
        simulations++; expect(params[1]).toMatchObject({sigVerify:true,replaceRecentBlockhash:false})
        const tx = getTransactionDecoder().decode(Buffer.from(params[0],'base64')), message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes)
        expect(message.version).toBe(1); expect(Object.keys(tx.signatures)).toEqual([history.owner]); const sig = tx.signatures[sender.solanaAddress()]!
        expect(await verifyAsync(new Uint8Array(sig),new Uint8Array(tx.messageBytes),bs58.decode(history.owner))).toBe(true)
        originalSignature=bs58.encode(new Uint8Array(sig)); wire = params[0]
        if (liveBank) { result = withCtx(liveBank.simulate(wire,message.staticAccounts,originalSignature)); break }
        const preBalances = message.staticAccounts.map(()=>1000000), postBalances = [...preBalances]; postBalances[0] += (withdrawal ? 25 : 0)-fee-12+(badBalance?1:0)
        if (withdrawal) postBalances[message.staticAccounts.indexOf(iface.SOL_INTERFACE)] -= 25
        result = withCtx({err:null,replacementBlockhash:null,fee,preBalances,postBalances,unitsConsumed:220000,logs:[`Program ${iface.SHIELDED_POOL_PROGRAM_ID} success`]}); break
      }
      case 'sendTransaction': {
        expect(params[0]).toBe(wire); expect(params[1]).toMatchObject({skipPreflight:false,maxRetries:0,minContextSlot:3})
        expect(readHumanSprSubmission(history.owner)?.signature).toBe(originalSignature)
        if(lose) throw Error('synthetic response loss'); result = originalSignature; break
      }
      case 'getTransaction': expect(params[0]).toBe(originalSignature); expect(params[1]).toMatchObject({encoding:'base64',maxSupportedTransactionVersion:1}); result = {slot:3,version:1,meta:{err:null},transaction:[corruptWire ? Buffer.from('invalid').toString('base64') : wire,'base64']}; break
      case 'getSignatureStatuses': expect(params[0]).toEqual([originalSignature]); result = withCtx([status ? {slot:3,confirmations:1,err:null,confirmationStatus:status}:null]); break
      default: throw new Error('Unapproved fixture RPC '+method)
    }
    return Response.json({jsonrpc:'2.0',id,result})
  }))
  const rpc = createSolanaRpc(state.humanRpcUrl)
  const send: typeof fetch = async (url,init) => {
    const method = String(url).split('/').at(-1)!, { params:p } = JSON.parse(String(init?.body)), context = {slot:3,blockTime:3}
    expect(init?.headers).toMatchObject({Authorization:'Bearer public-fixture.jwt'}); let result: unknown
    if (method === 'getMerkleProofs' || method === 'getNonInclusionProofs') {
      expect(Object.keys(p).sort()).toEqual(['leaves','treeAccount']); expect(p.treeAccount).toBe(state.defaultTree)
      const leaf = p.leaves[0], inclusion = method === 'getMerkleProofs', n = bytesToBigInt(bs58.decode(leaf))
      const index = inclusion ? notes.findIndex(note=>note.hash===leaf) : nullifiers.findIndex((low,i)=>low<n && n<nullifiers[i+1]); expect(index).toBeGreaterThanOrEqual(0)
      const o = opening(inclusion?noteHashes:nfLeaves,index,inclusion?32:40)
      const data = inclusion ? {leafIndex:index} : {lowElement:bs58.encode(field(nullifiers[index])),highElement:bs58.encode(field(nullifiers[index+1])),lowElementIndex:index,highElementIndex:index+1}
      if(invalidPath) o.path[0] = bs58.encode(field(123n))
      result = {context,proofs:[{leaf,...data,path:o.path,root:bs58.encode(o.root),rootSeq:3,rootIndex:0,merkleContext:{tree:state.defaultTree,treeType:inclusion?0:1}}]}
    } else {
      expect(['getEncryptedUtxosByTags','getShieldedTransactionsByTags','getShieldedTransactionsByNullifiers']).toContain(method)
      expect(p.minContextSlot).toBe(3); expect(p.filters.slot.lte).toBe(3)
      const data = history.transactionGroups.data.filter(group => group.events.some(e => method === 'getShieldedTransactionsByTags' ? e.outputSlots.some(o => p.tags.includes(o.viewTag)) : method === 'getShieldedTransactionsByNullifiers' && e.nullifiers.some(n=>p.nullifiers.includes(n))))
      result = {context,data,paginationToken:null}
    }
    return Response.json({network:'mainnet',method,result})
  }
  const action = withdrawal ? 'withdrawal' : 'transfer', fixture = fixtureProver(action)
  const localProve = vi.fn<LocalHumanProver>(async (inputs, signal) => {
    expect(methods).not.toContain('getLatestBlockhash')
    return fixture(inputs, signal)
  })
  const input = { record,passphrase:password,signal,amountLamports:'25',token:'public-fixture.jwt' }
  return { rpc, signal, bank, input, methods, localProve, send, journal, lose:()=>{lose=true}, corrupt:()=>{corruptWire=true}, finalize:()=>{status='finalized'}, prepare: () => withdrawal ? prepareSelfWithdrawalWithLocalHumanProver(input,localProve,rpc,send) : prepareWithLocalHumanProver({...input,recipient:recipient.solanaAddress()},localProve,rpc,send),
    count:()=>simulations, originalSignature:()=>originalSignature, spend:()=>{spent=true}, expire:()=>{valid=false}, changeFee:()=>{fee++}, breakBalance:()=>{badBalance=true}, breakPath:()=>{invalidPath=true}, confirm:()=>{status='confirmed'} }
}

describe('human Default Ring 1×2 SOL',()=>{
  it.each([false,true])('uses the real cold scan, public Groth16 proof and local signature with a fixture-only simulation (withdrawal=%s)',async withdrawal=>{
    const s = await scenario(withdrawal), close=vi.fn()
    vi.spyOn(local,withdrawal?'hasNativeSolWithdrawal1x2':'hasNativeSol1x2').mockReturnValue(true)
    vi.spyOn(local,withdrawal?'enableNativeSolWithdrawal1x2':'enableNativeSol1x2').mockResolvedValue({close,prove:s.localProve})
    const prepared = await (withdrawal ? prepareHumanSprWithdrawal(s.input, s.rpc) : prepareHumanSprTransfer({...s.input,recipient:recipient.solanaAddress()}, s.rpc))
    expect(close).toHaveBeenCalledOnce()
    expect(prepared.review).toMatchObject({owner:history.owner,amountLamports:'25',privateChangeLamports:'17',treeFeeLamports:'12',networkFeeLamports:'5000',totalFeeLamports:'5012'})
    if(withdrawal) { expect(prepared.review).toMatchObject({action:'default-ring-private-sol-self-withdrawal',publicRecipient:history.owner,publicAmountLamports:'25'}); expect(prepared.review).not.toHaveProperty('shieldedRecipient') }
    else { expect(prepared.review).toMatchObject({action:'default-ring-private-sol-transfer',recipient:recipient.solanaAddress(),shieldedRecipient:bs58.encode(recipient.toBytes())}); expect(prepared.review).not.toHaveProperty('publicAmountLamports') }
    const receipt=await prepared.approveAndSimulate(s.input)
    expect(receipt).toMatchObject({state:'simulated',submitted:false,messageSha256:prepared.review.messageSha256,signature:s.originalSignature(),simulatedSlot:'3'})
    expect(await observeHumanSprReceipt(receipt,s.signal,s.rpc)).toBe('unobserved'); s.confirm(); expect(await observeHumanSprReceipt(receipt,s.signal,s.rpc)).toBe('confirmed')
    await expect(prepared.approveAndSimulate(s.input)).rejects.toThrow(/already used/); expect(s.count()).toBe(1); expect(s.methods).not.toContain('sendTransaction')
  },process.env.SPR_SYNTHETIC_BANK ? 240000 : 90000)
  it.each(['ack','lost','different-wire'])('journals before a single exact-wire send and recovers the original signature (%s)',async mode=>{
    const s = await scenario(), prepared = await s.prepare()
    const simulated = await prepared.approveAndSimulate(s.input)
    await expect(prepared.submit(s.input,{...simulated})).rejects.toThrow(/exact signed/)
    if(mode==='lost') s.lose()
    const receipt = await prepared.submit(s.input,simulated)
    expect(receipt.state).toBe(mode==='lost'?'outcome-unknown':'submitted'); expect(readHumanSprSubmission(history.owner)).toEqual(receipt)
    expect(s.methods.filter(m=>m==='sendTransaction')).toHaveLength(1)
    expect(await recoverHumanSprSubmission(history.owner,s.signal,s.rpc)).toMatchObject({receipt,outerStatus:'unobserved'})
    await expect(prepared.submit(s.input,simulated)).rejects.toThrow()
    await expect(s.prepare()).rejects.toThrow(/original signature/)
    s.finalize()
    if(mode==='different-wire') { s.corrupt(); await expect(recoverHumanSprSubmission(history.owner,s.signal,s.rpc)).rejects.toThrow(); expect(readHumanSprSubmission(history.owner)?.state).toBe('submitted') }
    else { expect(await recoverHumanSprSubmission(history.owner,s.signal,s.rpc)).toMatchObject({receipt:{signature:simulated.signature,state:'finalized'},outerStatus:'finalized',slot:'3'})
      expect(await observeHumanSprRecipientCredit(history.owner,s.input,s.rpc,s.send)).toEqual({state:'unverified'}) }
    expect(s.count()).toBe(1); expect(s.methods.filter(m=>m==='sendTransaction')).toHaveLength(1)
  },120000)
  it('stops a simulated withdrawal when the nullifier became spent before submit',async()=>{
    const s=await scenario(true),p=await s.prepare(),sim=await p.approveAndSimulate(s.input)
    s.spend(); await expect(p.submit(s.input,sim)).rejects.toThrow(); expect(s.methods).not.toContain('sendTransaction'); expect(readHumanSprSubmission(history.owner)).toBeNull()
  },120000)
  it('rejects an overwritten proof root while accepting later heads with the same retained roots',async()=>{
    const s=await scenario()
    const row=(await accountRows(s.bank,undefined)).get(state.defaultTree) as {data:[string,string]}
    const tree=Buffer.from(row.data[0],'base64'), original=state.humanTreeRoots(tree)
    tree.writeUInt16LE(1,iface.UTXO_ROOT_HISTORY_CURSOR_OFFSET)
    tree.writeUInt16LE(2,iface.UTXO_ROOT_HISTORY_LEN_OFFSET); tree.set(field(4n),iface.UTXO_ROOT_HISTORY_OFFSET+32)
    tree.writeBigUInt64LE(2n,iface.NULLIFIER_ROOT_HISTORY_CURSOR_OFFSET); tree.set(field(5n),iface.NULLIFIER_ROOT_HISTORY_OFFSET+32)
    expect(state.humanTreeRoots(tree).stateRootIndex).toBe(1)
    expect(state.humanTreeRoots(tree,original)).toEqual(original)
    expect(()=>state.humanTreeRoots(tree,{...original,stateRootIndex:2})).toThrow(/retained/)
    tree.set(field(7n),iface.NULLIFIER_ROOT_HISTORY_OFFSET)
    expect(()=>state.humanTreeRoots(tree,original)).toThrow(/retained/)
  })
  it.each([false,true])('initializes only the selected packaged prover before reads and closes it on failure (withdrawal=%s)',async withdrawal=>{
    const s=await scenario(), close=vi.fn()
    vi.spyOn(local,withdrawal?'hasNativeSolWithdrawal1x2':'hasNativeSol1x2').mockReturnValue(true)
    const enable=vi.spyOn(local,withdrawal?'enableNativeSolWithdrawal1x2':'enableNativeSol1x2').mockResolvedValue({close,prove:s.localProve})
    vi.spyOn(state,'humanBank').mockImplementation(async()=>{ expect(enable).toHaveBeenCalledOnce(); throw Error('Synthetic bank unavailable') })
    expect(getHumanSprTransferCapability().canSimulateSigned).toBe(!withdrawal)
    expect(getHumanSprWithdrawalCapability().canSimulateSigned).toBe(withdrawal)
    const preparing = withdrawal ? prepareHumanSprWithdrawal(s.input) : prepareHumanSprTransfer({...s.input,recipient:recipient.solanaAddress()})
    await expect(preparing).rejects.toThrow(/bank unavailable/)
    expect(close).toHaveBeenCalledOnce(); expect(s.methods).toEqual([])
  },90000)
  it('requires verified program images and anchored Merkle paths',async()=>{
    const s = await scenario(false,true)
    if (!process.env.SPR_FIXTURE_ELFS) await expect(s.prepare()).rejects.toThrow(/reviewed release/)
    else { s.breakPath(); await expect(s.prepare()).rejects.toThrow() }
    expect(s.localProve).not.toHaveBeenCalled(); expect(s.count()).toBe(0)
  },90000)
  it.each(['spent','expired','fee','closed','account','simulation'])('rejects %s after exact review',async cause=>{
    const s=await scenario(true), p=await s.prepare()
    if(cause==='spent') s.spend(); if(cause==='expired') s.expire(); if(cause==='fee') s.changeFee(); if(cause==='closed') p.close(); if(cause==='simulation') s.breakBalance()
    const input = cause==='account'?{...s.input,record:{...record,id:'changed'}}:s.input
    await expect(p.approveAndSimulate(input)).rejects.toThrow(); expect(s.count()).toBe(cause==='simulation'?1:0)
  },90000)
  it('keeps both normal actions gated before unlock or RPC and accepts only exact positive u64',async()=>{
    const input={record,passphrase:'',amountLamports:'1',token:'',signal:new AbortController().signal}; const fetch=vi.fn(); vi.stubGlobal('fetch',fetch)
    expect(getHumanSprTransferCapability().canSimulateSigned).toBe(false); expect(getHumanSprWithdrawalCapability().canSimulateSigned).toBe(false)
    await expect(prepareHumanSprTransfer({...input,recipient:history.owner})).rejects.toMatchObject({code:'LOCAL_PROVER_UNAVAILABLE'}); await expect(prepareHumanSprWithdrawal(input)).rejects.toMatchObject({code:'LOCAL_PROVER_UNAVAILABLE'}); expect(fetch).not.toHaveBeenCalled()
    for (const n of ['','0','01','-1','1.2','1e3',' 1','18446744073709551616']) expect(()=>parseHumanTransferLamports(n)).toThrow(); expect(parseHumanTransferLamports('18446744073709551615')).toBe(18446744073709551615n)
  })
  it('rejects swapped statements and foreign proving keys',()=>{
    const fixture=JSON.parse(readFileSync(new URL('./__fixtures__/spr-human-withdrawal.json',import.meta.url),'utf8'))
    expect(()=>verifyLocalHumanProof(fixture.proof,BigInt(fixture.publicInput)+1n)).toThrow(); expect(()=>verifyLocalHumanProof({...fixture.proof,provingKeySha256:'f'.repeat(64)},BigInt(fixture.publicInput))).toThrow()
  })
  it.skipIf(!process.env.SPR_OBSERVED_TRANSFER)('recovers the original signed bank wire and independently opens the receiver note',async()=>{
    const dir=process.env.SPR_OBSERVED_TRANSFER!, s=await scenario(false,true)
    const group=JSON.parse(readFileSync(join(dir,'transfer-indexed.json'),'utf8')) as typeof history.transactionGroups.data[number]
    const commit=JSON.parse(readFileSync(join(dir,'transfer-commit.json'),'utf8'))
    const bytes=readFileSync(join(dir,'transfer.wire')), tx=getTransactionDecoder().decode(bytes)
    const leafHashes=[...notes,...group.events[0].outputSlots.map(o=>o.outputContext)].map(o=>bs58.decode(o.hash))
    const index=commit.receiverCredit.leafIndex, anchor=opening(leafHashes,index,32)
    expect(bs58.encode(anchor.root)).toBe(commit.postRoot)
    const recipientBank={...s.bank,slot:BigInt(group.slot),owner:recipient,to:recipient,roots:{...s.bank.roots,stateRoot:anchor.root}}
    const rows=await accountRows(recipientBank,process.env.SPR_FIXTURE_ELFS)
    s.journal.set('pdao.spr.human-spend.v1.'+record.solanaAddress,JSON.stringify({action:'default-ring-private-sol-transfer',state:'outcome-unknown',
      owner:record.solanaAddress,recipient:recipient.solanaAddress(),signature:commit.originalSignature,simulatedSlot:'3',
      messageSha256:await state.sha(new Uint8Array(tx.messageBytes)),recipientCommitment:commit.receiverCredit.commitment}))
    const context={slot:group.slot}, indexerContext={...context,blockTime:0}
    vi.stubGlobal('fetch',vi.fn<typeof fetch>(async (url,init)=>{
      expect(String(url)).toMatch(/^https:\/\/solana-rpc\.publicnode\.com\/?$/)
      const {method,id,params}=JSON.parse(String(init?.body))
      const original=()=>expect(params[0] instanceof Array?params[0]:[params[0]]).toEqual([commit.originalSignature])
      let result: unknown
      switch(method) {
        case 'getGenesisHash': result='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';break
        case 'getBlockTime': result=Math.floor(Date.now()/1000);break
        case 'getSlot': result=group.slot;break
        case 'getMultipleAccounts': result={context,value:params[0].map((k:string)=>rows.get(k))};break
        case 'getSignatureStatuses': original();result={context,value:[{slot:group.slot,confirmations:null,err:null,confirmationStatus:'finalized'}]};break
        case 'getTransaction': original();result={slot:group.slot,version:1,meta:{err:null},transaction:[bytes.toString('base64'),'base64']};break
        default: throw Error('Unexpected receiver RPC '+method)
      }
      return Response.json({jsonrpc:'2.0',id,result})
    }))
    let broken=false
    const read: typeof fetch=async(url,init)=>{
      const method=String(url).split('/').at(-1), p=JSON.parse(String(init?.body)).params
      expect(init?.headers).toMatchObject({Authorization:'Bearer public-fixture.jwt'})
      if(method==='getMerkleProofs') {
        const leaf=commit.receiverCredit.commitment
        expect(p.leaves).toEqual([leaf]); expect(p.treeAccount).toBe(state.defaultTree)
        const path=[...anchor.path]; if(broken) path[0]=bs58.encode(field(123n))
        return Response.json({network:'mainnet',method,result:{context:indexerContext,proofs:[{leaf,path,leafIndex:index,root:commit.postRoot,rootSeq:4,rootIndex:0,merkleContext:{tree:state.defaultTree,treeType:0}}]}})
      }
      expect(['getEncryptedUtxosByTags','getShieldedTransactionsByTags','getShieldedTransactionsByNullifiers']).toContain(method)
      return Response.json({network:'mainnet',method,result:{context:indexerContext,data:method==='getShieldedTransactionsByTags' && p.tags.includes(recipient.solanaAddress()) ? [group]:[],paginationToken:null}})
    }
    const receive={...s.input,record:{...record,solanaAddress:recipient.solanaAddress()}}
    // The independent bank receiver is a raw public test seed; its vault boundary is injected here.
    vi.spyOn(vault,'deriveLocalReadAuthority').mockImplementation(async <T>(r:WalletRecord,_pass:string,signal:AbortSignal,derive:(seed:Uint8Array)=>T)=>{
      expect(r.solanaAddress).toBe(recipient.solanaAddress());signal.throwIfAborted()
      const seed=new Uint8Array(32).fill(6)
      try{return derive(seed)}finally{seed.fill(0)}
    })
    expect(await observeHumanSprRecipientCredit(record.solanaAddress,receive,s.rpc,read)).toEqual({state:'verified',amountLamports:'25',signature:commit.originalSignature,slot:String(group.slot)})
    broken=true
    await expect(observeHumanSprRecipientCredit(record.solanaAddress,receive,s.rpc,read)).rejects.toThrow(/Merkle opening/)
  },240000)
})
