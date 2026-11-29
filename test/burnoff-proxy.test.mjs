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
