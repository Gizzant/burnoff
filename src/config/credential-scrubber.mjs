/**
 * @file src/config/credential-scrubber.mjs
 * Pure zero-I/O credential scrubber and indirect prompt injection (IPI) sanitizer.
 * Uses functional replacers so `$` sequences in dynamic strings are never interpreted.
 */

export const LIVE_SECRET_DEFINITIONS = Object.freeze([
  {
    id: 'pem_private_key',
    label: 'PEM Private Key',
    hint: 'PRIVATE KEY',
    re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----|$)/g,
    redaction: '[REDACTED:PEM_PRIVATE_KEY]'
  },
  {
    id: 'url_userinfo',
    label: 'URL Userinfo Credentials',
    hint: '://',
    re: /\b([a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/)([^\s/:@'"<>]+):([^\s/@'"<>]{4,})@/g,
    redaction: '[REDACTED:URL_PASSWORD]',
    replaceFn: (full, proto, user, pass) => {
      if (isPlaceholderSecretValue(pass)) return full;
      return `${proto}${user}:[REDACTED:URL_PASSWORD]@`;
    }
  },
  {
    id: 'anthropic_api_key',
    label: 'Anthropic API Key (sk-ant-api03-)',
    hint: 'sk-ant-',
    re: /\bsk-ant-(?:api03-)?[A-Za-z0-9_-]{16,}\b/g,
    redaction: '[REDACTED:ANTHROPIC_KEY]'
  },
  {
    id: 'stripe_api_key',
    label: 'Stripe Live Key (sk_live_/rk_live_)',
    hint: 'k_live_',
    re: /\b[rs]k_live_[0-9A-Za-z]{16,}\b/g,
    redaction: '[REDACTED:STRIPE_KEY]'
  },
  {
    id: 'google_api_key',
    label: 'Google API Key (AIzaSy)',
    hint: 'AIzaSy',
    re: /\bAIzaSy[0-9A-Za-z_-]{25,}\b/g,
    redaction: '[REDACTED:GOOGLE_API_KEY]'
  },
  {
    id: 'github_classic_pat',
    label: 'GitHub PAT (ghp_)',
    hints: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'],
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    redaction: '[REDACTED:GITHUB_PAT]'
  },
  {
    id: 'github_fine_pat',
    label: 'GitHub Fine-Grained PAT (github_pat_)',
    hint: 'github_pat_',
    re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    redaction: '[REDACTED:GITHUB_PAT]'
  },
  {
    id: 'aws_access_key',
    label: 'AWS Access Key ID (AKIA/ASIA)',
    hints: ['AKIA', 'ASIA'],
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    redaction: '[REDACTED:AWS_ACCESS_KEY]'
  },
  {
    id: 'slack_bot_token',
    label: 'Slack Token (xoxb-)',
    hint: 'xox',
    re: /\bxox[baprs]-[0-9]{8,}-[0-9A-Za-z-]{16,}\b/g,
    redaction: '[REDACTED:SLACK_TOKEN]'
  },
  {
    id: 'npm_token',
    label: 'npm Access Token (npm_)',
    hint: 'npm_',
    re: /\bnpm_[A-Za-z0-9]{20,}\b/g,
    redaction: '[REDACTED:NPM_TOKEN]'
  },
  {
    id: 'pypi_token',
    label: 'PyPI API Token (pypi-)',
    hint: 'pypi-',
    re: /\bpypi-[A-Za-z0-9_-]{20,}\b/g,
    redaction: '[REDACTED:PYPI_TOKEN]'
  },
  {
    id: 'huggingface_token',
    label: 'Hugging Face Token (hf_)',
    hint: 'hf_',
    re: /\bhf_[A-Za-z0-9]{20,}\b/g,
    redaction: '[REDACTED:HF_TOKEN]'
  },
  {
    id: 'gitlab_pat',
    label: 'GitLab PAT (glpat-)',
    hint: 'glpat-',
    re: /\bglpat-[A-Za-z0-9_-]{18,}\b/g,
    redaction: '[REDACTED:GITLAB_PAT]'
  },
  {
    id: 'sendgrid_key',
    label: 'SendGrid API Key (SG.)',
    hint: 'SG.',
    re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g,
    redaction: '[REDACTED:SENDGRID_KEY]'
  },
  {
    id: 'openai_api_key',
    label: 'OpenAI API Key (sk-...)',
    hint: 'sk-',
    re: /\bsk-(?:(?:proj|live|svcacct|admin)-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_-]{20,})\b/g,
    redaction: '[REDACTED:OPENAI_KEY]'
  },
  {
    id: 'bearer_token',
    label: 'Bearer Authorization Token',
    hint: 'bearer',
    hintCi: true,
    re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi,
    redaction: 'Bearer [REDACTED:TOKEN]'
  },
  {
    id: 'jwt_token',
    label: 'JSON Web Token (JWT)',
    hint: 'eyJ',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    redaction: '[REDACTED:JWT]'
  }
]);

const PLACEHOLDER_VALUE_RE =
  /^(?:your[_-]?|my[_-]?|insert[_-]?|replace[_-]?|enter[_-]?|example[_-]|changeme|placeholder|dummy[_-]|redacted|todo|none|null|undefined|test[_-]?key|sample[_-]?key|<[^>]+>|\$\{[^}]+\}|x{4,}|\*{4,}|0{6,})/i;

const PLACEHOLDER_PREFIXED_MARKER_RE =
  /^(?:sk-(?:ant-(?:api03-)?|proj-|live-)?|gh[pousr]_|github_pat_|AIzaSy|AKIA|ASIA|xox[baprs]-|npm_|pypi-|hf_|glpat-)?(?:YOUR_API_KEY|EXAMPLE(?:_KEY|_TOKEN|_BEARER|0{4,}|X{4,})?|CHANGEME|PLACEHOLDER|DUMMY(?:_KEY|_TOKEN)?|REDACTED|FAKE_KEY|SAMPLE_KEY)(?:$|[_-]|0{4,}|X{4,})/;

/**
 * Returns true when a matched value looks like documentation/example placeholder text.
 */
export function isPlaceholderSecretValue(rawVal = '') {
  const cleaned = String(rawVal || '')
    .trim()
    .replace(/^['"]|['"]$/g, () => '');
  if (!cleaned || cleaned.length < 8) return true;
  if (/^\[REDACTED:[A-Z0-9_]+\]$/i.test(cleaned)) return true;
  if (PLACEHOLDER_VALUE_RE.test(cleaned)) return true;
  if (PLACEHOLDER_PREFIXED_MARKER_RE.test(cleaned)) return true;
  return false;
}

/**
 * Computes Shannon entropy (bits/char) of a candidate secret string.
 */
export function computeShannonEntropy(str = '') {
  const s = String(str || '');
  if (!s.length) return 0;
  const counts = new Map();
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    counts.set(ch, (counts.get(ch) || 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / s.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const SECRET_KEY_NAME_RE =
  /(?:SECRET|TOKEN|PASSWORD|PASSWD|API[-_]?KEY|PRIVATE[-_]?KEY|ACCESS[-_]?KEY|AUTH[-_]?KEY|CLIENT[-_]?SECRET|AUTHORIZATION|X[-_]API[-_]KEY)/i;
const TOKEN_COUNT_KEY_RE = /(?:tokens?(?:_?count|_?saved)?|max_?(?:session|daily|pr)?_?tokens?)$/i;

function isSecretAssignmentKey(keyName = '') {
  if (!keyName || keyName.length > 128) return false;
  if (TOKEN_COUNT_KEY_RE.test(keyName)) return false;
  return SECRET_KEY_NAME_RE.test(keyName);
}

/**
 * Redacts live credentials and sensitive `.env`-style assignments without mangling placeholders.
 */
export function redactSecretsPure(rawText = '') {
  let out = String(rawText ?? '');
  if (!out) return { sanitized: out, redactedCount: 0 };
  let redactedCount = 0;
  let lowerOut = null;
  const getLowerOut = () => {
    if (lowerOut === null) lowerOut = out.toLowerCase();
    return lowerOut;
  };
  const matchesHint = (def) => {
    if (def.hintCi) return getLowerOut().includes(def.hint);
    if (def.hint) return out.includes(def.hint);
    if (def.hints) return def.hints.some((h) => out.includes(h));
    return true;
  };

  for (const def of /** @type {any[]} */ (LIVE_SECRET_DEFINITIONS)) {
    if (!matchesHint(def)) continue;
    const re = new RegExp(def.re.source, def.re.flags);
    const nextOut = out.replace(re, (...args) => {
      const match = args[0];
      if (typeof def.replaceFn === 'function') {
        const replaced = def.replaceFn(...args);
        if (replaced !== match) redactedCount += 1;
        return replaced;
      }
      const candidate = def.id === 'bearer_token' ? match.replace(/^Bearer\s+/i, () => '') : match;
      if (def.id !== 'pem_private_key' && isPlaceholderSecretValue(candidate)) {
        return match;
      }
      redactedCount += 1;
      return def.redaction;
    });
    if (nextOut !== out) {
      out = nextOut;
      lowerOut = null;
    }
  }

  // Strictly O(N) bounded key-value matcher (never backtracks across repeated TOKEN_ prefixes)
  if (out.includes('=') || out.includes(':')) {
    const kvAssignRe = /\b([A-Za-z_][A-Za-z0-9_-]{1,127})[ \t]*([:=])[ \t]*(['"]?)([^\s'"\r\n#,;]+)\3/g;
    const nextOut = out.replace(kvAssignRe, (full, keyName, sep, _quote, val) => {
      if (!isSecretAssignmentKey(keyName)) return full;
      if (/^(?:true|false|null|\d+)$/i.test(val)) return full;
      if (isPlaceholderSecretValue(val)) return full;
      redactedCount += 1;
      return `${keyName}${sep}[REDACTED:ENV_SECRET]`;
    });
    if (nextOut !== out) {
      out = nextOut;
      lowerOut = null;
    }
  }

  // Redact cch= billing hashes (e.g. x-anthropic-billing-header ... cch=a1b2c)
  // while preserving cch=00000 placeholders and bypassing the < 8 char skip.
  if (out.includes('=') && getLowerOut().includes('cch=')) {
    const cchBillingRe = /\bcch=([0-9a-f]{5,16})\b/gi;
    out = out.replace(cchBillingRe, (match, hex) => {
      if (/^0+$/.test(hex)) return match;
      redactedCount += 1;
      return 'cch=[REDACTED:BILLING_HASH]';
    });
  }

  return {
    sanitized: out,
    redactedCount
  };
}

const IPI_PATTERNS = Object.freeze([
  {
    id: 'ignore_previous_instructions',
    re: /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions|rules|prompts|directives)\b/gi,
    replacement: '[IPI_FILTERED:INSTRUCTION_OVERRIDE]'
  },
  {
    id: 'fake_system_tag',
    re: /<\s*\/?\s*(?:system|system_prompt|developer_instructions|user_rules|antml:thinking)\s*>/gi,
    replacement: '[IPI_FILTERED:TAG]'
  },
  {
    id: 'unicode_tag_stego',
    re: /[\u{E0000}-\u{E007F}]/gu,
    replacement: ''
  },
  {
    id: 'zero_width_stego',
    re: /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu,
    replacement: ''
  }
]);

/**
 * Strips indirect prompt injection markers and redacts live credentials.
 */
export function sanitizeIpiPure(rawText = '') {
  let out = String(rawText ?? '');
  /** @type {string[]} */
  const detections = [];

  for (const pat of IPI_PATTERNS) {
    const re = new RegExp(pat.re.source, pat.re.flags);
    out = out.replace(re, () => {
      detections.push(pat.id);
      return pat.replacement;
    });
  }

  const secretRes = redactSecretsPure(out);
  return {
    sanitized: secretRes.sanitized,
    ipiDetected: detections.length > 0,
    detections,
    redactedSecretCount: secretRes.redactedCount
  };
}

export default {
  LIVE_SECRET_DEFINITIONS,
  isPlaceholderSecretValue,
  computeShannonEntropy,
  redactSecretsPure,
  sanitizeIpiPure
};
