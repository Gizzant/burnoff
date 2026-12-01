# burnoff-proxy

Standalone MIT local cache-preserving HTTP proxy extracted from core `burnoff` (`v2.4.0`).

Forwards Anthropic API requests while keeping `system` and `cache_control` prefix blocks bit-exact and compressing oversized uncached `tool_result` outputs in the latest turn using Burnoff's deterministic inline CLI filters.

## Usage

```js
import { createBurnoffProxyServer } from './src/burnoff-proxy.mjs';

const server = createBurnoffProxyServer({ targetUrl: 'https://api.anthropic.com' });
server.listen(8787, '127.0.0.1');
```

## Testing

```bash
node --test test/burnoff-proxy.test.mjs
```

## Backlog

- Strip hop-by-hop HTTP headers (`connection`, `keep-alive`, `proxy-authenticate`, `proxy-authorization`, `te`, `trailers`, `transfer-encoding`, `upgrade`) before forwarding upstream.
- Add configurable upstream request timeout (`AbortSignal.timeout` / `req.setTimeout`).
