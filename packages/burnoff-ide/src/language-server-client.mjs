/**
 * @file packages/burnoff-ide/src/language-server-client.mjs
 * Official local Language Server quota reader for Google Antigravity / VS Code.
 * Uses local loopback RPC endpoints exposed by the IDE host—zero external telemetry.
 */

import http from 'node:http';

/**
 * Fetches model quota groups and reset windows from a local Antigravity Language Server port.
 */
export function fetchLanguageServerQuota({ port, csrfToken = '', timeoutMs = 1500 } = {}) {
  if (!Number.isInteger(Number(port)) || Number(port) <= 0) {
    return Promise.resolve({ ok: false, reason: 'missing_port', groups: [] });
  }

  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: Number(port),
        path: '/exa.language_server_pb.LanguageServerService/GetUserStatus',
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          ...(csrfToken ? { 'X-Codeium-Csrf-Token': csrfToken } : {})
        }
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk.toString('utf8');
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const configs = parsed?.userStatus?.cascadeModelConfigData?.clientModelConfigs || [];
            const groups = configs.map((c) => ({
              label: c.label || c.modelOrAlias?.model || 'unknown',
              remainingFraction: c.quotaInfo?.remainingFraction ?? null,
              resetTime: c.quotaInfo?.resetTime ?? null
            }));
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, statusCode: res.statusCode, groups });
          } catch {
            resolve({ ok: false, reason: 'invalid_json', groups: [] }); // ignore: malformed LS JSON falls back cleanly
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, reason: 'timeout', groups: [] });
    });
    req.on('error', () => {
      resolve({ ok: false, reason: 'unreachable', groups: [] });
    });
    req.end('{}');
  });
}

export default { fetchLanguageServerQuota };
