import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { assess, mainnetExamples, runCli } from './helius-spr-readiness.mjs';

// SHA-256 over sorted JSON [method, network, HTTP verb, origin, path, request, response].
// Pinned independently from each official OpenAPI `examples.mainnet.value` (2026-11-22).
const snapshots = {
  getEncryptedUtxosByTags: 'f0477206c9ea30c4c0d7c1cd13dd93e1246c587912fea8767c35ffc1184c2739',
  getShieldedTransactionsByTags: 'deba72c8fb5550bd6d7a2b22b4716a345dfb3749fb8969d443f9d31409773aca',
  getShieldedTransactionsBySignature: '3d72fba7556dbc99fd520cb7cf09ad17da6a50af0029cb687f075de5d4dcf67a',
  getShieldedTransactionsByNullifiers: 'c6a8879f1c05298da0c17f00bc6be99e3f270887dc8742b4342e79ba7f4b6e77',
  getMerkleProofs: '5bdc327e1031f45617d3abdc3b5eb8be996a688b3c91edcf6a601740c3303278',
  getNonInclusionProofs: '8ea9cabf2ed8b67f82711631959a0466be8ec6ff66c9de6259e45909655b6f74',
  getUserRecords: 'f51eb48e57e2a5a40b2aa1bd67bfeb892c50dc28d99c4bc62a0ca748190e5704',
};
const sortedKeys = (_, v) => v && typeof v === 'object' && !Array.isArray(v) ?
  Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v;
const examples = mainnetExamples();
const byMethod = Object.fromEntries(examples.map(e => [e.request.method, e]));
const statuses = ['matching_encrypted_outputs', 'matching_tag_events', 'matching_signature_events', 'matching_spend_events',
  'prepared_only', 'prepared_only', 'registered_owner'];

for (const { network, origin, path, httpMethod, request, response } of examples) {
  test(`exact documented Mainnet wire example for ${request.method}`, () => {
    const json = JSON.stringify([request.method, network, httpMethod, origin, path, request, response], sortedKeys);
    assert.equal(createHash('sha256').update(json).digest('hex'), snapshots[request.method]);
  });
}

test('dry run pins exactly seven reads, reports five positive doc responses and prepares two proofs offline', async () => {
  let calls = 0;
  const report = await runCli(['--dry-run'], () => { calls++; });
  assert.equal(calls, 0);
  assert.equal(report.mode, 'documentation-fixtures');
  assert.equal(report.network, 'mainnet');
  assert.equal(report.exitCode, 0);
  assert.deepEqual(report.results.map(r => r.method), Object.keys(snapshots));
  assert.deepEqual(report.results.map(r => r.status), statuses);
});

function changed(method, edit, expected = 'invalid_response') {
  const { request, response } = byMethod[method];
  const copy = structuredClone(response);
  edit(copy.result, copy);
  assert.equal(assess(request, copy), expected);
}

test('provider success envelopes require a matching ID, version, context and exactly one result or error', () => {
  const method = 'getUserRecords';
  changed(method, (_, body) => { body.id = 1; });
  changed(method, (_, body) => { body.jsonrpc = '1.0'; });
  changed(method, r => { delete r.context.blockTime; });
  changed(method, (_, body) => { body.error = { code: -32600, message: 'error' }; });
});

test('history reads require matching outputs, signature events, tags and spent nullifiers', () => {
  const [utxo, tags, signature, nullifiers] = Object.keys(snapshots);
  changed(utxo, r => { r.data[0].outputs = []; });
  changed(utxo, r => { r.data[0].outputs[0].outputSlot.payload = '$'; });
  changed(utxo, r => { delete r.data[0].outputs[0].outputSlot.outputContext.leafIndex; });
  changed(tags, r => { delete r.paginationToken; });
  changed(tags, r => { r.data[0].slot++; });
  changed(tags, r => { r.data[0].events[0].outputSlots = []; });
  changed(tags, r => { r.data[0].events[0].proofless = 'false'; });
  changed(signature, r => { r.transactions[0].transaction.txSignature = 'wrong'; });
  changed(signature, r => { r.transactions[0].eventIndex++; });
  changed(nullifiers, r => { r.data[0].events[0].nullifiers = []; });
  changed(tags, r => { r.data = []; }, 'no_match');
  changed(signature, r => { r.transactions = []; }, 'no_match');
  // Selection is by transaction: a matching message tag can select its other events, too.
  changed(tags, r => {
    const e = r.data[0].events[0];
    const { viewTag, payload } = e.outputSlots[0];
    e.outputSlots = [];
    r.data[0].events.push({ ...e, messages: [{ viewTag, payload }], eventIndex: 1 });
  }, 'matching_tag_events');
});

test('registry response binds the owner and tagged viewing key and distinguishes a missing record', () => {
  const method = 'getUserRecords';
  changed(method, r => { r.records = []; });
  changed(method, r => { r.records = [null]; }, 'no_match');
  changed(method, r => { r.records[0].owner = r.records[0].nullifierPubkey; });
  changed(method, r => { r.records[0].viewingPubkey = r.records[0].viewingPubkey.slice(4); });
  changed(method, r => { r.records[0].mergeEncryption = 2; });
});

for (const method of ['getMerkleProofs', 'getNonInclusionProofs']) {
  test(`${method} requires one request-bound witness with siblings, root metadata and method-specific fields`, () => {
    const { request, response } = byMethod[method];
    assert.equal(response, null);
    const { treeAccount, leaves: [leaf] } = request.params;
    const { context, data } = byMethod.getEncryptedUtxosByTags.response.result;
    const outputs = data[0].outputs.map(o => o.outputSlot.outputContext);
    // Artificial shape exercise reusing public doc values. Neither sibling hashes nor roots are observed proofs.
    const proof = { leaf, merkleContext: { tree: treeAccount, treeType: 0 }, path: [outputs[0].hash],
      root: outputs[1].hash, rootSeq: context.slot, rootIndex: 0 };
    if (method === 'getMerkleProofs') proof.leafIndex = outputs[0].leafIndex;
    else Object.assign(proof, { lowElement: byMethod.getMerkleProofs.request.params.leaves[0], highElement: outputs[0].hash,
      lowElementIndex: outputs[0].leafIndex, highElementIndex: outputs[1].leafIndex });
    const status = proofs => assess(request, { jsonrpc: '2.0', id: '1', result: { context, proofs } });
    assert.equal(status([proof]), 'proof_structure_returned');
    for (const proofs of [[], [proof, proof], [{ ...proof, leaf: proof.root }], [{ ...proof, merkleContext: { tree: leaf, treeType: 0 } }],
      [{ ...proof, path: [] }], [{ ...proof, path: ['bad'] }], [{ ...proof, root: '' }], [{ ...proof, rootIndex: 65536 }],
      [{ ...proof, rootSeq: -1 }], [{ ...proof, leafIndex: undefined, lowElementIndex: undefined }]]) {
      assert.equal(status(proofs), 'invalid_response');
    }
    if (method === 'getNonInclusionProofs') {
      assert.equal(status([{ ...proof, lowElement: leaf }]), 'invalid_response');
      assert.equal(status([{ ...proof, highElement: proof.lowElement }]), 'invalid_response');
    }
  });
}

test('missing key or any CLI override fails before transport without echoing arguments', async () => {
  delete process.env.HELIUS_API_KEY; // node --test isolates this file in a child process.
  let calls = 0;
  const value = randomUUID();
  for (const args of [['--probe'], [], ['--api-key', value], ['--probe', '--tags', value]]) {
    const report = await runCli(args, () => { calls++; });
    assert.equal(report.exitCode, 2);
    if (args.length === 1 && args[0] === '--probe') assert.equal(report.error, 'Missing server environment variable HELIUS_API_KEY.');
    assert.ok(!JSON.stringify(report).includes(value));
  }
  assert.equal(calls, 0);
});

test('mock probe sends only the seven Mainnet requests and suppresses credential-bearing failures', async () => {
  const credential = randomUUID();
  process.env.HELIUS_API_KEY = credential;
  const calls = [];
  try {
    const report = await runCli(['--probe'], async (url, init) => {
      const body = JSON.parse(init.body);
      const example = byMethod[body.method];
      calls.push({ origin: url.origin, path: url.pathname, httpMethod: init.method, body,
        authenticated: url.searchParams.size === 1 && url.searchParams.get('api-key') === credential,
        redirect: init.redirect, type: init.headers['Content-Type'] });
      if (body.method === 'getMerkleProofs') throw new Error(url.href);
      if (body.method === 'getNonInclusionProofs') return Response.json({ id: '1', jsonrpc: '2.0', error: { code: -32600, message: url.href } });
      if (body.method === 'getUserRecords') return new Response(url.href, { status: 403 });
      return Response.json(example.response);
    });
    assert.deepEqual(calls, examples.map(e => ({ origin: e.origin, path: e.path, httpMethod: 'POST', body: e.request,
      authenticated: true, redirect: 'error', type: 'application/json' })));
    assert.equal(report.exitCode, 1);
    assert.deepEqual(report.results.map(r => r.status), [...statuses.slice(0, 4), 'transport_error', 'rpc_error', 'http_403']);
    assert.doesNotMatch(JSON.stringify(report), new RegExp(`${credential}|api-key=|https://`));
  } finally { delete process.env.HELIUS_API_KEY; }
});
