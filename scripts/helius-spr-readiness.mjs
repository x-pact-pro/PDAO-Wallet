// Server-side only. Mainnet OpenAPI examples: https://www.helius.dev/docs/api-reference/privacy
import bs58 from 'bs58';

const origin = 'https://mainnet.helius-rpc.com';
const tag = '5Vt1Mnq2b9ynV1EMXS564i5ZDuNudxm8ZG7yCXfH55M';
const signature = '5QVkeFTWxaAiwo1MBrDVvsLuLHoAfsvzXWz9pYDTUyFUkWipfVQ73XaUT74qfLau3HLyxsaoMRKWZGSmF6pdsfJf';
const tree = '777pvSGe5LaBd9nCczvE2FXEauiwtfGJ5XRpjKyniGor';
const spent = '282dZeNR7hN6Lcj7oPFZok2qKuRZ5SHzzMzQr8AKwwXS';
const slot = 467025494;

export function mainnetExamples() {
  const tagged = { tags: [tag], filters: { slot: { gte: slot, lte: slot } }, limit: 1 };
  const header = { slot, txSignature: signature, txViewingPk: 'BOP9u/X3TGpU3rM+hv3T4WngCphDcowWQDKIC/ZqK3gH', salt: 'w1HG4IspgkY2JxMc4I94JA==' };
  const outputSlots = [
    ['3sXzAkn2sAfR5eGgjzFGbLyKuRm31QsG9wpguYwfKFcm', 3555, 'AVQAAAADBIs8UXWNMRXj0LYmli1ENBZyF5MaxY28XHJEj0+5z8Y2iCHFvZnXUY8xSxfga5e4QmD/NsPxsja5BbPBsI7tvH69q5E7NwC1p9JIVwbv/RfwioI='],
    ['3WZrxVTk1U5wne5vCFeCt4KiN2bxfFG6LPeAtHXGfWhC', 3556, 'AVQAAAADBIs8UXWNMRXj0LYmli1ENBZyF5MaxY28XHJEj0+5z8Y2VwE9H9nC7mpDibY6x5bL0kOhSYZpgEqk42MjV7t9kYiC6pl3A3JAmAJ4s6Ze2EuKQA4='],
  ].map(([hash, leafIndex, payload]) => ({ viewTag: tag, outputContext: { hash, tree, treeId: 0, leafIndex }, payload }));
  const event = { ...header, eventIndex: 0, outputSlots, messages: [], nullifiers: [spent], proofless: false };
  const context = { blockTime: 1794164634, slot: 467025624 };
  const nextContext = { ...context, slot: 467025625 };
  const group = { slot, signature, events: [event] };
  const page = { context, outputTreeId: 0, data: [group], paginationToken: null };
  const record = { owner: tag, nullifierPubkey: '3VqtxuS415jkwn6BFso44JsG2CVuXBr2V3rtieLLJrNy', viewingPubkey: 'BIs8UXWNMRXj0LYmli1ENBZyF5MaxY28XHJEj0+5z8Y2', mergeEncryption: 0 };
  return [
    ['getEncryptedUtxosByTags', tagged, { ...page, data: [{ slot, signature, outputs: outputSlots.map(outputSlot => ({ ...header, outputSlot })) }] }],
    ['getShieldedTransactionsByTags', tagged, { ...page, context: nextContext }],
    ['getShieldedTransactionsBySignature', { txSignature: signature }, { context, outputTreeId: 0, transactions: [{ eventIndex: 0, transaction: event }] }],
    ['getShieldedTransactionsByNullifiers', { nullifiers: [spent], limit: 1 }, page],
    // Helius supplies request examples and proof schemas, but no Mainnet proof response examples.
    ['getMerkleProofs', { treeAccount: tree, leaves: ['SkgpyqjEjyfg2J3H9xjAcnPmpvqjvTL5PkckJBFKhaY'] }],
    ['getNonInclusionProofs', { treeAccount: tree, leaves: ['cGfHiC6Kgg3FpFZvgwGcswsCRtp4aBP2fzuXRQPizuN'] }],
    ['getUserRecords', { owners: [tag] }, { context: nextContext, records: [record] }],
  ].map(([method, params, result]) => ({
    network: 'mainnet', origin, path: `/v1/spr/${method}`, httpMethod: 'POST',
    request: { jsonrpc: '2.0', id: '1', method, params },
    response: result ? { jsonrpc: '2.0', id: '1', result } : null,
  }));
}

const uint = (n, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= 0 && n <= max;
const uint16 = n => uint(n, 65535);
const hash = s => typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s) && bs58.decode(s).length === 32;
const base64 = s => typeof s === 'string' && s.length > 0 && Buffer.from(s, 'base64').toString('base64') === s;

function output(o) {
  const c = o?.outputContext;
  return hash(o?.viewTag) && base64(o.payload) && hash(c?.tree) && hash(c.hash) && uint16(c.treeId) && uint(c.leafIndex);
}

function header(row) {
  return row?.slot === slot && row.txSignature === signature &&
    (row.txViewingPk === null || base64(row.txViewingPk)) && (row.salt === null || base64(row.salt));
}

function event(row) {
  return header(row) && (row.eventIndex === undefined || uint16(row.eventIndex)) && typeof row.proofless === 'boolean' &&
    (row.ringConfig === undefined || hash(row.ringConfig)) && (row.ringProgramId === undefined || hash(row.ringProgramId)) &&
    Array.isArray(row.outputSlots) && row.outputSlots.every(output) && Array.isArray(row.nullifiers) && row.nullifiers.every(hash) &&
    Array.isArray(row.messages) && row.messages.every(m => hash(m?.viewTag) && base64(m.payload));
}

function registryRecord(row, owner) {
  if (row?.owner !== owner || !hash(row.nullifierPubkey) || !base64(row.viewingPubkey) || ![0, 1].includes(row.mergeEncryption)) return false;
  const key = Buffer.from(row.viewingPubkey, 'base64');
  if (key.length !== 33 || key[0] !== 4) return false;
  const u = BigInt(`0x${key.subarray(1).reverse().toString('hex')}`);
  return u < (1n << 255n) - 19n;
}

function proof(row, params, index, inclusion, contextSlot) {
  if (row?.leaf !== params.leaves[index] || row.merkleContext?.tree !== params.treeAccount ||
      !uint16(row.merkleContext.treeType) || !uint16(row.rootIndex) || !uint(row.rootSeq) || !hash(row.root) ||
      !Array.isArray(row.path) || !row.path.length || !row.path.every(hash)) return false;
  if (inclusion) return uint(row.leafIndex) && row.rootSeq <= contextSlot;
  if (!uint(row.lowElementIndex) || !uint(row.highElementIndex) || row.lowElementIndex === row.highElementIndex ||
      !hash(row.lowElement) || !hash(row.highElement)) return false;
  const leaf = bs58.decode(row.leaf);
  return Buffer.compare(bs58.decode(row.lowElement), leaf) < 0 && Buffer.compare(leaf, bs58.decode(row.highElement)) < 0;
}

// Only assesses responses to the fixed public examples above. A returned witness is structural evidence.
export function assess({ method, id, params }, body) {
  if (body?.jsonrpc !== '2.0' || body.id !== id) return 'invalid_response';
  if (Object.hasOwn(body, 'error')) return !Object.hasOwn(body, 'result') && Number.isInteger(body.error?.code) &&
    typeof body.error.message === 'string' ? 'rpc_error' : 'invalid_response';
  const r = body.result;
  if (!uint(r?.context?.slot) || !Number.isSafeInteger(r.context.blockTime) ||
      (r.outputTreeId !== undefined && !uint16(r.outputTreeId))) return 'invalid_response';
  if (params.leaves) {
    if (!Array.isArray(r.proofs) || r.proofs.length !== params.leaves.length) return 'invalid_response';
    return r.proofs.every((p, i) => proof(p, params, i, method === 'getMerkleProofs', r.context.slot)) ?
      'proof_structure_returned' : 'invalid_response';
  }
  if (params.owners) {
    if (!Array.isArray(r.records) || r.records.length !== params.owners.length) return 'invalid_response';
    if (r.records[0] === null) return 'no_match';
    return registryRecord(r.records[0], params.owners[0]) ? 'registered_owner' : 'invalid_response';
  }
  if (params.txSignature) {
    if (!Array.isArray(r.transactions)) return 'invalid_response';
    if (!r.transactions.length) return 'no_match';
    const valid = r.context.slot >= slot && r.transactions.every((t, i) => uint16(t?.eventIndex) && event(t.transaction) &&
      t.transaction.txSignature === params.txSignature && (i === 0 || r.transactions[i - 1].eventIndex < t.eventIndex) &&
      (t.transaction.eventIndex === undefined || t.transaction.eventIndex === t.eventIndex));
    return valid && r.transactions.some(t => t.transaction.nullifiers.includes(spent)) ? 'matching_signature_events' : 'invalid_response';
  }
  if (!Array.isArray(r.data) || r.data.length > params.limit ||
      !(r.paginationToken === null || typeof r.paginationToken === 'string')) return 'invalid_response';
  if (!r.data.length) return 'no_match';
  const group = r.data[0];
  if (group?.slot !== slot || group.signature !== signature || r.context.slot < group.slot) return 'invalid_response';
  if (method === 'getEncryptedUtxosByTags') {
    const valid = Array.isArray(group.outputs) && group.outputs.length > 0 &&
      group.outputs.every(o => header(o) && output(o.outputSlot) && params.tags.includes(o.outputSlot.viewTag));
    return valid ? 'matching_encrypted_outputs' : 'invalid_response';
  }
  if (!Array.isArray(group.events) || !group.events.length || !group.events.every(event)) return 'invalid_response';
  // Tags and nullifiers select a transaction. Other events within that transaction can be unrelated.
  if (params.tags) return group.events.some(e => [...e.outputSlots, ...e.messages].some(o => params.tags.includes(o.viewTag))) ?
    'matching_tag_events' : 'invalid_response';
  return group.events.some(e => e.nullifiers.some(n => params.nullifiers.includes(n))) ? 'matching_spend_events' : 'invalid_response';
}

async function read(example, key, fetchImpl) {
  const url = new URL(example.path, origin);
  url.searchParams.set('api-key', key);
  try {
    const reply = await fetchImpl(url, {
      method: example.httpMethod, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(example.request),
      redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    if (!reply.ok) return `http_${reply.status}`;
    try { return assess(example.request, await reply.json()); }
    catch { return 'invalid_response'; }
  } catch {
    // Transport errors and provider messages may contain the credential-bearing URL.
    return 'transport_error';
  }
}

export async function runCli(args, fetchImpl = fetch) {
  if (args.length !== 1 || !['--dry-run', '--probe'].includes(args[0])) {
    return { exitCode: 2, error: 'Choose --dry-run or --probe. Both use fixed public Mainnet examples.' };
  }
  const dry = args[0] === '--dry-run';
  const key = dry ? undefined : process.env.HELIUS_API_KEY?.trim();
  if (!dry && !key) return { exitCode: 2, error: 'Missing server environment variable HELIUS_API_KEY.' };
  const results = [];
  for (const example of mainnetExamples()) {
    const status = dry ? (example.response ? assess(example.request, example.response) : 'prepared_only') :
      await read(example, key, fetchImpl);
    results.push({ method: example.request.method, path: example.path, status });
  }
  const positive = ['matching_encrypted_outputs', 'matching_tag_events', 'matching_signature_events', 'matching_spend_events',
    'registered_owner', 'proof_structure_returned'];
  const passed = results.every(r => positive.includes(r.status) || (dry && r.status === 'prepared_only'));
  return { exitCode: passed ? 0 : 1, mode: dry ? 'documentation-fixtures' : 'provider-read', network: 'mainnet', results };
}

if (import.meta.main) {
  const report = await runCli(process.argv.slice(2));
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.exitCode;
}
