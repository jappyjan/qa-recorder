/**
 * Server-side log redaction. Pure and client-safe; Phase 3 reuses the same
 * rules before sending log excerpts to an AI model.
 *
 * Policy: deny whole keys that carry credentials or request/response bodies,
 * scrub token/secret patterns from message and attribute strings, and cap
 * sizes/depth so a single event cannot bloat storage or a prompt.
 */

export const REDACTED = "[REDACTED]";
export const REDACTED_EMAIL = "[REDACTED_EMAIL]";
export const REDACTED_PHONE = "[REDACTED_PHONE]";
export const REDACTED_JWT = "[REDACTED_JWT]";

export const MAX_MESSAGE_CHARS = 4000;
export const MAX_ATTR_STRING_CHARS = 1000;
export const MAX_ATTR_KEYS = 40;
export const MAX_ATTR_DEPTH = 4;
export const MAX_ATTR_ARRAY_ITEMS = 50;

/** Attribute keys whose entire value is dropped (normalized: lowercase alphanumeric only). */
export const SENSITIVE_ATTR_KEYS: readonly string[] = [
  "authorization",
  "proxyauthorization",
  "cookie",
  "setcookie",
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "secret",
  "secrets",
  "clientsecret",
  "token",
  "tokens",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "sessiontoken",
  "csrftoken",
  "xsrf",
  "xsrftoken",
  "csrf",
  "api_key",
  "apikey",
  "xapikey",
  "snaplogskey",
  "snagingestkey",
  "ingestkey",
  "privatekey",
  "secretkey",
  "signingkey",
  "encryptionkey",
  "accesskey",
  "accesskeyid",
  "secretaccesskey",
  "awssecretaccesskey",
  "credential",
  "credentials",
  "auth",
  "bearer",
  "jwt",
  "session",
  "sid",
  "sessionid",
  "sessionkey",
  "sessioncookie",
  "jsessionid",
  "phpsessid",
  "connectsid",
];

/** Request/response body and header-bag keys that are never stored. */
export const DROPPED_BODY_KEYS: readonly string[] = [
  "body",
  "requestbody",
  "responsebody",
  "requestpayload",
  "responsepayload",
  "payload",
  "rawbody",
  "form",
  "formdata",
  "postdata",
  "requestdata",
  "responsedata",
];

const SENSITIVE_KEY_SET = new Set(SENSITIVE_ATTR_KEYS.map(normalizeKey));
const DROPPED_BODY_KEY_SET = new Set(DROPPED_BODY_KEYS.map(normalizeKey));

/**
 * Credential words anywhere in a normalized key (covers prefixes/suffixes,
 * camelCase and separators: aws_secret_access_key, my_client_secret,
 * aws_signing_key, x-snag-ingest-key, ...). Plain "session" is kept only as an
 * exact key so benign names like session_title are not dropped.
 */
const SENSITIVE_KEY_PART =
  /(?:secret|token|password|passwd|pwd|passphrase|apikey|privatekey|cookie|authorization|credential|accesskey|secretkey|signingkey|encryptionkey|ingestkey|bearer|jwt|sessionid|sessionkey|sessioncookie|sessiontoken|jsessionid|phpsessid|csrftoken|xsrftoken)/;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isSensitiveAttrKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (!normalized) return false;
  if (SENSITIVE_KEY_SET.has(normalized)) return true;
  return SENSITIVE_KEY_PART.test(normalized);
}

export function isDroppedBodyKey(key: string): boolean {
  return DROPPED_BODY_KEY_SET.has(normalizeKey(key));
}

interface SecretPattern {
  name: string;
  pattern: RegExp;
  replacement: string;
}

/** Token/secret shapes scrubbed out of free text. Exported so tests and Phase 3 share one list. */
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    name: "jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g,
    replacement: REDACTED_JWT,
  },
  { name: "sk-token", pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: REDACTED },
  { name: "stripe-proj-key", pattern: /\bsk-proj-[A-Za-z0-9_-]{16,}\b/g, replacement: REDACTED },
  {
    name: "github-token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: REDACTED,
  },
  { name: "github-pat", pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: REDACTED },
  { name: "gitlab-token", pattern: /\bglpat-[A-Za-z0-9_-]{16,}\b/g, replacement: REDACTED },
  { name: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: REDACTED },
  { name: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: REDACTED },
  { name: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g, replacement: REDACTED },
  {
    name: "stripe-key",
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
    replacement: REDACTED,
  },
  {
    name: "stripe-webhook",
    pattern: /\bwhsec_[A-Za-z0-9+/=_-]{16,}\b/g,
    replacement: REDACTED,
  },
  { name: "snag-token", pattern: /\bsnag_ing_[A-Za-z0-9_-]{20,}\b/g, replacement: REDACTED },
];

const HEADER_NAMES =
  "authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-snag-ingest-key";

const SENSITIVE_QUERY_EXTRA = new Set([
  "key",
  "code",
  "sig",
  "signature",
  "auth",
  "session",
  "sid",
]);

function isSensitiveQueryName(name: string): boolean {
  const normalized = normalizeKey(name);
  if (!normalized) return false;
  if (SENSITIVE_QUERY_EXTRA.has(normalized)) return true;
  return isSensitiveAttrKey(name);
}

/** Replaces the value of credential-looking key/value assignments, keeping JSON quotes. */
function scrubCredentialAssignments(text: string): string {
  const pattern =
    /(["']?)([A-Za-z0-9_.-]{1,80})\1(\s*(?::|=)\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&}]+)/g;
  let output = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const keyQuote = match[1] ?? "";
    const key = match[2] ?? "";
    const separator = match[3] ?? "";
    const value = match[4] ?? "";
    if (!isSensitiveAttrKey(key)) {
      // Keep scanning inside non-sensitive values (e.g. payload={"password":"..."}).
      const keyEnd =
        match.index + keyQuote.length + key.length + keyQuote.length + separator.length;
      pattern.lastIndex = keyEnd > match.index ? keyEnd : match.index + 1;
      if (pattern.lastIndex >= text.length) break;
      continue;
    }
    let replacement: string;
    if (value.startsWith('"') && value.endsWith('"')) {
      replacement =
        value.slice(1, -1) === REDACTED
          ? match[0]
          : `${keyQuote}${key}${keyQuote}${separator}"${REDACTED}"`;
    } else if (value.startsWith("'") && value.endsWith("'")) {
      replacement =
        value.slice(1, -1) === REDACTED
          ? match[0]
          : `${keyQuote}${key}${keyQuote}${separator}'${REDACTED}'`;
    } else {
      replacement =
        value === REDACTED ? match[0] : `${keyQuote}${key}${keyQuote}${separator}${REDACTED}`;
    }
    output += text.slice(lastIndex, match.index) + replacement;
    lastIndex = pattern.lastIndex;
  }
  return lastIndex > 0 ? output + text.slice(lastIndex) : text;
}

function scrubPhone(match: string): string {
  const trimmed = match.trim();
  const digits = match.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return match;
  // Do not redact ISO dates or date-times such as 2026-12-29 10:00.
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return match;
  const structured = trimmed.startsWith("+") || /[(). \t-]/.test(trimmed);
  if (structured) return REDACTED_PHONE;
  // Plain contiguous 10 or 11 digit numbers (common local/US forms); longer
  // contiguous numbers are left alone so epoch timestamps/ids are not mangled.
  return (digits.length === 10 || digits.length === 11) && /^\d+$/.test(trimmed)
    ? REDACTED_PHONE
    : match;
}

/** Scrubs credentials, URLs, emails and phone-number-like strings out of text. */
export function redactText(value: string): string {
  if (!value) return value;
  let text = value;

  // Authorization / Cookie headers, both on their own line and inline. The
  // whole header value is redacted (including cookies after the first ';').
  text = text.replace(
    new RegExp(`(^|[\\s,;{[(])(${HEADER_NAMES})\\b\\s*:\\s*[^\\r\\n]*`, "gi"),
    (_match, lead: string, name: string) => `${lead}${name}: ${REDACTED}`,
  );
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, (_match, scheme: string) => {
    return `${scheme} ${REDACTED}`;
  });

  // URLs: drop userinfo and sensitive query parameter values.
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, (_match, scheme: string) => {
    return `${scheme}${REDACTED}@`;
  });
  text = text.replace(
    /([?&])([A-Za-z0-9_.-]{1,64})=([^&#\s]*)/g,
    (match: string, separator: string, name: string, rawValue: string) => {
      if (!isSensitiveQueryName(name)) return match;
      if (rawValue === REDACTED || rawValue === encodeURIComponent(REDACTED)) return match;
      return `${separator}${name}=${REDACTED}`;
    },
  );

  for (const rule of SECRET_PATTERNS) {
    text = text.replace(rule.pattern, rule.replacement);
  }

  // Generic credential assignments/JSON: password=..., "token":"...", etc.
  text = scrubCredentialAssignments(text);

  // Email addresses and phone-number-like sequences.
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, REDACTED_EMAIL);
  text = text.replace(
    /(?<![A-Za-z0-9_])(?:(?:\+?\d)|\(\d)[\d(). \t-]{7,}\d(?![A-Za-z0-9_])/g,
    scrubPhone,
  );
  return text;
}

export function truncateText(value: string, maxChars: number): string {
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

export type LogAttrValue =
  string | number | boolean | null | LogAttrValue[] | { [key: string]: LogAttrValue };

export type LogAttrs = Record<string, LogAttrValue>;

export interface RedactionOptions {
  maxStringChars?: number;
  maxKeys?: number;
  maxDepth?: number;
  maxArrayItems?: number;
}

function redactValue(
  value: unknown,
  depth: number,
  options: Required<RedactionOptions>,
  seen: WeakSet<object>,
): LogAttrValue | undefined {
  if (depth > options.maxDepth) return undefined;
  if (value === null) return null;
  if (typeof value === "string") {
    return truncateText(redactText(value), options.maxStringChars);
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return truncateText(String(value), options.maxStringChars);
  if (typeof value !== "object") return undefined;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (seen.has(value)) return undefined;
  seen.add(value);

  if (Array.isArray(value)) {
    if (depth >= options.maxDepth) return [];
    const items: LogAttrValue[] = [];
    for (const item of value.slice(0, options.maxArrayItems)) {
      const redacted = redactValue(item, depth + 1, options, seen);
      if (redacted !== undefined) items.push(redacted);
    }
    return items;
  }

  const output: Record<string, LogAttrValue> = {};
  let kept = 0;
  const keys = Object.keys(value as Record<string, unknown>);
  for (const key of keys.slice(0, options.maxKeys * 5)) {
    if (kept >= options.maxKeys) break;
    if (isSensitiveAttrKey(key) || isDroppedBodyKey(key)) continue;
    const redacted = redactValue((value as Record<string, unknown>)[key], depth + 1, options, seen);
    if (redacted === undefined) continue;
    output[key] = redacted;
    kept += 1;
  }
  return output;
}

/** Redacts a single arbitrary value using the default caps. */
export function redactValueForLog(
  value: unknown,
  options: RedactionOptions = {},
): LogAttrValue | undefined {
  return redactValue(
    value,
    0,
    {
      maxStringChars: options.maxStringChars ?? MAX_ATTR_STRING_CHARS,
      maxKeys: options.maxKeys ?? MAX_ATTR_KEYS,
      maxDepth: options.maxDepth ?? MAX_ATTR_DEPTH,
      maxArrayItems: options.maxArrayItems ?? MAX_ATTR_ARRAY_ITEMS,
    },
    new WeakSet<object>(),
  );
}

/** Redacts an event's `attrs` object, dropping sensitive/body keys and capping depth and size. */
export function redactAttrs(attrs: unknown): LogAttrs | undefined {
  if (!attrs || typeof attrs !== "object" || Array.isArray(attrs)) return undefined;
  const redacted = redactValue(
    attrs,
    0,
    {
      maxStringChars: MAX_ATTR_STRING_CHARS,
      maxKeys: MAX_ATTR_KEYS,
      maxDepth: MAX_ATTR_DEPTH,
      maxArrayItems: MAX_ATTR_ARRAY_ITEMS,
    },
    new WeakSet<object>(),
  );
  if (!redacted || typeof redacted !== "object" || Array.isArray(redacted)) return undefined;
  return Object.keys(redacted).length > 0 ? (redacted as LogAttrs) : undefined;
}
