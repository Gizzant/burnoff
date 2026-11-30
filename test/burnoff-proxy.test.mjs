import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createBurnoffProxyServer, transformProxyRequestBody } from '../src/proxy/burnoff-proxy.mjs';

test('burnoff-proxy preserves system & cache_control prefixes bit-for-bit while filtering uncached tool_result blocks', async () => {
  const systemPrompt = [{ type: 'text', text: 'Immutable system prompt', cache_control: { type: 'ephemeral' } }];
  const cachedUserMsg = {
    role: 'user',
    content: [{ type: 'text', text: 'Cached prefix block', cache_control: { type: 'ephemeral' } }]
  };
  const noisyPytest = [
    'collected 50 items',
    ...Array.from({ length: 50 }, (_, i) => `tests/test_a_${i}.py::test_fn_${i} PASSED`),
    'FAILED tests/test_core.py::test_x - AssertionError: boom'
  ].join('\n');

  const payload = {
    model: 'claude-sonnet-5-5',
    system: systemPrompt,
    messages: [
      cachedUserMsg,
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: noisyPytest }
        ]
      }
    ]
  };

  // Direct unit check on transformProxyRequestBody
  const transformed = transformProxyRequestBody(payload);
  assert.equal(transformed.compressedBlocks, 1);
  assert.deepEqual(transformed.body.system, systemPrompt);
  assert.deepEqual(transformed.body.messages[0], cachedUserMsg);
  assert.match(transformed.body.messages[1].content[0].content, /FAILED tests\/test_core\.py::test_x/);
  assert.ok(transformed.body.messages[1].content[0].content.length < noisyPytest.length);

  // Live HTTP round-trip check
  let receivedBody = null;
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upPort = upstream.address().port;
  const proxy = createBurnoffProxyServer({ targetUrl: `http://127.0.0.1:${upPort}` });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxy.address().port;

  try {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    assert.equal(resp.status, 200);
    assert.deepEqual(receivedBody.system, systemPrompt);
    assert.deepEqual(receivedBody.messages[0], cachedUserMsg);
    assert.ok(receivedBody.messages[1].content[0].content.length < noisyPytest.length);
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('burnoff-proxy replays prior compressions across turns for bit-exact prefixes without altering unseen history', async () => {
  const noisyPytest = [
    'collected 50 items',
    ...Array.from({ length: 50 }, (_, i) => `tests/test_a_${i}.py::test_fn_${i} PASSED`),
    'FAILED tests/test_core.py::test_x - AssertionError: boom'
  ].join('\n');
  const unseenHistoryPytest = [
    'collected 40 items',
    ...Array.from({ length: 40 }, (_, i) => `tests/test_old_${i}.py::test_fn_${i} PASSED`),
    'FAILED tests/test_old.py::test_legacy - AssertionError: old'
  ].join('\n');

  const receivedBodies = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upPort = upstream.address().port;
  const proxy = createBurnoffProxyServer({ targetUrl: `http://127.0.0.1:${upPort}` });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxy.address().port;

  try {
    // Turn 1: pre-existing historical block (tu_preexisting) + fresh latest block (tu_1)
    const turn1 = {
      model: 'claude-sonnet-5-5',
      messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_preexisting', content: unseenHistoryPytest }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Running core suite.' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: noisyPytest }] }
      ]
    };
    const r1 = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(turn1)
    });
    assert.equal(r1.status, 200);

    // Turn 2: client resends raw history with cache_control added to tu_1
    const turn2 = {
      model: 'claude-sonnet-5-5',
      messages: [
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_preexisting', content: unseenHistoryPytest }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Running core suite.' }] },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: noisyPytest, cache_control: { type: 'ephemeral' } }]
        },
        { role: 'assistant', content: [{ type: 'text', text: 'Fixing test_x now.' }] },
        { role: 'user', content: [{ type: 'text', text: 'Re-run status check.' }] }
      ]
    };
    const r2 = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(turn2)
    });
    assert.equal(r2.status, 200);

    assert.equal(receivedBodies.length, 2);
    const t1Pre = receivedBodies[0].messages[0].content[0].content;
    const t2Pre = receivedBodies[1].messages[0].content[0].content;
    assert.equal(t1Pre, unseenHistoryPytest);
    assert.equal(t2Pre, unseenHistoryPytest);

    const t1Compressed = receivedBodies[0].messages[2].content[0].content;
    const t2Block = receivedBodies[1].messages[2].content[0];
    assert.ok(t1Compressed.length < noisyPytest.length);
    assert.equal(t2Block.content, t1Compressed);
    assert.deepEqual(t2Block.cache_control, { type: 'ephemeral' });
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('burnoff-proxy strips transfer-encoding and sets exact content-length on chunked POST requests', async () => {
  const noisyPytest = [
    'collected 45 items',
    ...Array.from({ length: 45 }, (_, i) => `tests/test_b_${i}.py::test_fn_${i} PASSED`),
    'FAILED tests/test_api.py::test_chunked - AssertionError: fail'
  ].join('\n');
  const payload = {
    model: 'claude-sonnet-5-5',
    messages: [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_chunk', content: noisyPytest }] }
    ]
  };
  const bodyJson = JSON.stringify(payload);

  let upstreamHeaders = null;
  let upstreamRawBody = null;
  const upstream = http.createServer((req, res) => {
    upstreamHeaders = req.headers;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      upstreamRawBody = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upPort = upstream.address().port;
  const proxy = createBurnoffProxyServer({ targetUrl: `http://127.0.0.1:${upPort}` });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxy.address().port;

  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: proxyPort,
          path: '/v1/messages',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Transfer-Encoding': 'chunked'
          }
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        }
      );
      req.on('error', reject);
      const mid = Math.floor(bodyJson.length / 2);
      req.write(bodyJson.slice(0, mid));
      req.end(bodyJson.slice(mid));
    });

    assert.equal(status, 200);
    assert.equal(upstreamHeaders['transfer-encoding'], undefined);
    assert.equal(Number(upstreamHeaders['content-length']), Buffer.byteLength(upstreamRawBody));
    const parsedUpstream = JSON.parse(upstreamRawBody.toString('utf8'));
    assert.ok(parsedUpstream.messages[0].content[0].content.length < noisyPytest.length);
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }
});
