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
  "api_key",
  "apikey",
  "xapikey",
  "snaplogskey",
  "snagingestkey",
  "privatekey",
  "secretkey",
  "signingkey",
  "encryptionkey",
  "accesskey",
  "credential",
  "credentials",
  "auth",
  "bearer",
  "jwt",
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

/** Header/credential key suffixes that are always sensitive (e.g. x-auth-token, x-snag-ingest-key). */
const SENSITIVE_KEY_SUFFIX =
  /(?:token|secret|password|passwd|passphrase|apikey|privatekey|credential|credentials|authorization|cookie|setcookie|ingestkey|bearer|jwt|csrf|xsrf)$/;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isSensitiveAttrKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (!normalized) return false;
  if (SENSITIVE_KEY_SET.has(normalized)) return true;
  if (normalized.includes("authorization") || normalized.includes("cookie")) return true;
  return SENSITIVE_KEY_SUFFIX.test(normalized);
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
  { name: "stripe-key", pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g, replacement: REDACTED },
  { name: "snag-token", pattern: /\bsnag_ing_[A-Za-z0-9_-]{20,}\b/g, replacement: REDACTED },
];

const HEADER_NAMES =
  "authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-snag-ingest-key";

function scrubPhone(match: string): string {
  const digits = match.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return match;
  // Do not redact ISO dates or date-times such as 2026-12-29 10:00.
  if (/^\d{4}-\d{2}-\d{2}/.test(match.trim())) return match;
  const structured = match.trim().startsWith("+") || /[().\s-]/.test(match);
  return structured ? REDACTED_PHONE : match;
}

/** Scrubs credentials, URLs, emails and phone-number-like strings out of text. */
export function redactText(value: string): string {
  if (!value) return value;
  let text = value;

  // Authorization / Cookie header lines and inline key/value assignments.
  text = text.replace(
    new RegExp(`(^|[\\r\\n])([ \\t]*(?:${HEADER_NAMES})\\s*:\\s*)[^\\r\\n]*`, "gi"),
    (_match, lead: string, prefix: string) => `${lead}${prefix}${REDACTED}`,
  );
  text = text.replace(
    new RegExp(
      `(["']?(?:${HEADER_NAMES})["']?\\s*[:=]\\s*)("[^"]*"|'[^']*'|(?:(?:Bearer|Basic)\\s+)?[^\\s,;}]+)`,
      "gi",
    ),
    (_match, prefix: string) => `${prefix}${REDACTED}`,
  );
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, (_match, scheme: string) => {
    return `${scheme} ${REDACTED}`;
  });

  // URLs: drop userinfo and sensitive query parameter values.
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, (_match, scheme: string) => {
    return `${scheme}${REDACTED}@`;
  });
  text = text.replace(
    /([?&](?:access_token|refresh_token|id_token|token|api_key|apikey|key|secret|password|passwd|pwd|sig|signature|auth|code)=)[^&#\s]*/gi,
    (_match, prefix: string) => `${prefix}${REDACTED}`,
  );

  for (const rule of SECRET_PATTERNS) {
    text = text.replace(rule.pattern, rule.replacement);
  }

  // Email addresses and phone-number-like sequences.
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, REDACTED_EMAIL);
  text = text.replace(/(?:\+?\d[\d().\-\s]{7,}\d)/g, scrubPhone);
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
