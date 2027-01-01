const REDACTED = '[REDACTED]';

const SENSITIVE_KEY_EXACT = new Set([
  'password',
  'passwd',
  'pwd',
  'newpassword',
  'oldpassword',
  'currentpassword',
  'confirmpassword',
  'token',
  'refreshtoken',
  'accesstoken',
  'idtoken',
  'resettoken',
  'relaytoken',
  'authtoken',
  'csrftoken',
  'fcmtoken',
  'pushtoken',
  'devicetoken',
  'secret',
  'clientsecret',
  'devicesecret',
  'webhooksecret',
  'jwtsecret',
  'totpsecret',
  'apikey',
  'xapikey',
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'pin',
  'securitypin',
  'cvv',
  'cvc',
  'cardnumber',
  'pan',
  'stripesignature',
  'signature',
  'rawbody',
  'privatekey',
  'encryptionkey',
  'otp',
  'totp',
  'backupcode',
  'recoverycode',
  'twofactorcode',
  'twofactorsecret',
  'passphrase',
  'bearer',
  'jwt',
  'sessionid',
  'signingsecret',
  'secretkey',
  'xauthtoken',
  'xauth',
]);

const SENSITIVE_KEY_PATTERN = /(password|passwd|secret|api[_-]?key|authorization|cookie|stripe[_-]?signature|private[_-]?key|encryption[_-]?key|card[_-]?number|security[_-]?pin|access[_-]?token|refresh[_-]?token|auth[_-]?token|reset[_-]?token|relay[_-]?token|id[_-]?token|session[_-]?id|backup[_-]?code|recovery[_-]?code|two[_-]?factor|passphrase)/i;

const URL_SENSITIVE_PARAM_PATTERN = /([?&](?:secret|client[_-]?secret|device[_-]?secret|webhook[_-]?secret|signing[_-]?secret|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|reset[_-]?token|relay[_-]?token|id[_-]?token|jwt|bearer|session[_-]?id|password|passwd|pwd|pin|otp|totp|cvv|cvc|api[_-]?key|apikey|authorization|cookie|sig|signature|stripe[_-]?signature|code)=)[^&#]*/gi;

const MAX_URL_LENGTH = 2048;

const INLINE_SECRET_PATTERNS = [
  [/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, `Bearer ${REDACTED}`],
  [/\bnx_live_[A-Za-z0-9._-]+/g, `nx_live_${REDACTED}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED],
];

function stripControlChars(str) {
  const input = String(str);
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      if (!prevSpace) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += input[i];
      prevSpace = false;
    }
  }
  return out;
}

function redactInlineSecrets(str, maxStringLength = 500) {
  let out = String(str);
  for (const [pattern, replacement] of INLINE_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  if (out.length > maxStringLength) {
    return `${out.slice(0, maxStringLength)}...[TRUNCATED]`;
  }
  return out;
}

function isSensitiveKey(key) {
  if (typeof key !== 'string') return false;
  const normalized = key.toLowerCase().replace(/[-_\s]/g, '');
  if (SENSITIVE_KEY_EXACT.has(normalized)) return true;
  if (SENSITIVE_KEY_PATTERN.test(key)) return true;
  // Catch *Token keys (e.g. sessionToken, inviteToken) without masking tokenVersion / tokenType
  if (/token$/i.test(normalized) && !['tokenversion', 'tokentype', 'tokenid'].includes(normalized)) {
    return true;
  }
  return false;
}

function redactUrl(url) {
  if (url === null || url === undefined) return '';
  const cleaned = stripControlChars(String(url));
  const queryRedacted = cleaned.replace(URL_SENSITIVE_PARAM_PATTERN, `$1${REDACTED}`);
  return redactInlineSecrets(queryRedacted, MAX_URL_LENGTH);
}

function sanitizeString(str, maxStringLength) {
  return redactInlineSecrets(str, maxStringLength);
}

function redactSensitiveData(value, options = {}) {
  const {
    maxDepth = 5,
    maxStringLength = 500,
    maxArrayLength = 50,
  } = options;

  const seen = new WeakSet();

  const walk = (val, depth, allowJsonStringParse) => {
    if (val === null || val === undefined) return val;

    const type = typeof val;
    if (type === 'boolean' || type === 'number') return val;
    if (type === 'bigint') return val.toString();
    if (type === 'function' || type === 'symbol') return `[${type}]`;

    if (type === 'string') {
      if (allowJsonStringParse) {
        const trimmed = val.trim();
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
          try {
            const parsed = JSON.parse(val);
            if (parsed && typeof parsed === 'object') {
              return JSON.stringify(walk(parsed, depth, false));
            }
          } catch {
            // Not valid JSON — fall through to normal string sanitization
          }
        }
      }
      return sanitizeString(val, maxStringLength);
    }

    if (val instanceof Date) return val.toISOString();
    if (Buffer.isBuffer(val)) return `[Buffer length=${val.length}]`;
    if (val instanceof Error) {
      return {
        name: val.name,
        message: sanitizeString(val.message || '', maxStringLength),
      };
    }

    if (depth >= maxDepth) {
      return '[MaxDepth]';
    }

    if (seen.has(val)) {
      return '[Circular]';
    }
    seen.add(val);

    try {
      if (Array.isArray(val)) {
        const slice = val.slice(0, maxArrayLength).map((item) => walk(item, depth + 1, false));
        if (val.length > maxArrayLength) {
          slice.push(`[+${val.length - maxArrayLength} more items]`);
        }
        return slice;
      }

      const result = {};
      for (const [key, entryValue] of Object.entries(val)) {
        if (isSensitiveKey(key)) {
          result[key] = REDACTED;
        } else {
          result[key] = walk(entryValue, depth + 1, false);
        }
      }
      return result;
    } finally {
      seen.delete(val);
    }
  };

  return walk(value, 0, true);
}

module.exports = {
  REDACTED,
  isSensitiveKey,
  redactUrl,
  redactInlineSecrets,
  stripControlChars,
  redactSensitiveData,
};
