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

const MAX_CREDENTIAL_DEPTH = 12;
const KEY_TOKEN = /^[A-Za-z0-9_.-]{1,80}/;
const IDENTIFIER_CHAR = /[A-Za-z0-9_.-]/;
const SENSITIVE_KEY_PROBE =
  /(?:secret|token|password|passwd|pwd|passphrase|apikey|api[_-]?key|cookie|authorization|credential|access[_-]?key|secret[_-]?key|signing[_-]?key|encryption[_-]?key|private[_-]?key|client[_-]?secret|ingest[_-]?key|bearer|jwt|session[_-]?(?:id|key|token|cookie)?)/i;

interface QuotedToken {
  quote: string;
  inner: string;
  end: number;
}

function parseQuotedToken(text: string, start: number): QuotedToken {
  const quote = text[start] ?? '"';
  let i = start + 1;
  let inner = "";
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      inner += ch;
      if (i + 1 < text.length) inner += text[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === quote) return { quote, inner, end: i + 1 };
    inner += ch;
    i += 1;
  }
  return { quote, inner, end: text.length };
}

function isEscapedQuoteStart(text: string, index: number): string | null {
  if (text[index] !== "\\") return null;
  const quote = text[index + 1];
  return quote === '"' || quote === "'" ? quote : null;
}

function escapedStringLiteral(content: string, quote: string): string {
  return `\\${quote}${content}\\${quote}`;
}

/**
 * Parses a quote in a backslash-escaped layer (`\"...\"` or `\'...\'`). In one
 * escaped layer, a delimiter quote is a single backslash before the quote (or
 * 1 mod 4 backslashes when preceded by escaped backslashes), while an escaped
 * quote inside content has 3 mod 4 backslashes.
 */
function parseEscapedQuotedToken(text: string, start: number): QuotedToken {
  const quote = text[start + 1] === "'" ? "'" : '"';
  let i = start + 2;
  let contentEnd = text.length;
  let end = text.length;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      let runEnd = i;
      while (runEnd < text.length && text[runEnd] === "\\") runEnd += 1;
      const runLength = runEnd - i;
      if (text[runEnd] === quote) {
        if (runLength % 4 === 1) {
          contentEnd = runEnd - 1;
          end = runEnd + 1;
          break;
        }
        i = runEnd + 1;
        continue;
      }
      i = runEnd < text.length ? runEnd + 1 : runEnd;
      continue;
    }
    i += 1;
  }
  return { quote, inner: text.slice(start + 2, contentEnd), end };
}

function decodeEscapedContent(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) {
      out += "\\";
      break;
    }
    switch (next) {
      case '"':
      case "'":
      case "\\":
      case "/":
        out += next;
        i += 1;
        break;
      case "b":
        out += "\b";
        i += 1;
        break;
      case "f":
        out += "\f";
        i += 1;
        break;
      case "n":
        out += "\n";
        i += 1;
        break;
      case "r":
        out += "\r";
        i += 1;
        break;
      case "t":
        out += "\t";
        i += 1;
        break;
      case "u": {
        const hex = inner.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 5;
        } else {
          out += "\\u";
          i += 1;
        }
        break;
      }
      case "x": {
        const hex = inner.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 3;
        } else {
          out += "\\x";
          i += 1;
        }
        break;
      }
      default:
        out += `\\${next}`;
        i += 1;
        break;
    }
  }
  return out;
}

function encodeEscapedContent(content: string, quote: string): string {
  let out = "";
  for (const ch of content) {
    if (ch === "\\") out += "\\\\";
    else if (ch === quote) out += `\\${quote}`;
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch.charCodeAt(0) < 0x20) {
      out += `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
    } else out += ch;
  }
  return out;
}

/**
 * Returns the end index of a complete value starting at `start`: quoted
 * strings with escapes, balanced JSON objects/arrays, or an unquoted primitive.
 */
function parseValueTokenEnd(text: string, start: number): number {
  const first = text[start];
  if (first === undefined) return start;
  if (first === '"' || first === "'") return parseQuotedToken(text, start).end;
  if (isEscapedQuoteStart(text, start)) {
    return parseEscapedQuotedToken(text, start).end;
  }
  if (first === "{" || first === "[") {
    const stack: string[] = [];
    let i = start;
    while (i < text.length) {
      const ch = text[i]!;
      if (ch === '"' || ch === "'") {
        i = parseQuotedToken(text, i).end;
        continue;
      }
      if (isEscapedQuoteStart(text, i)) {
        i = parseEscapedQuotedToken(text, i).end;
        continue;
      }
      if (ch === "{") {
        stack.push("}");
        i += 1;
        continue;
      }
      if (ch === "[") {
        stack.push("]");
        i += 1;
        continue;
      }
      if (ch === "}" || ch === "]") {
        if (stack.length > 0 && stack[stack.length - 1] === ch) stack.pop();
        i += 1;
        if (stack.length === 0) return i;
        continue;
      }
      i += 1;
    }
    return text.length;
  }
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (
      ch === "\r" ||
      ch === "\n" ||
      ch === "," ||
      ch === ";" ||
      ch === "&" ||
      ch === "}" ||
      ch === "]"
    ) {
      break;
    }
    i += 1;
  }
  return i;
}

function keyValueStart(text: string, keyEnd: number): number | null {
  let i = keyEnd;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  const separator = text[i];
  if (separator !== ":" && separator !== "=") return null;
  i += 1;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  return i;
}

function cleanKey(raw: string): string {
  return decodeEscapedContent(raw);
}

function scrubCredentialReplacement(
  text: string,
  valueStart: number,
  valueEnd: number,
  keyQuoted: boolean,
  escapedQuote?: string,
): string {
  const rawValue = text.slice(valueStart, valueEnd);
  const first = text[valueStart];
  if (first === '"' || first === "'") {
    const inner = parseQuotedToken(text, valueStart).inner;
    return inner === REDACTED ? rawValue : `${first}${REDACTED}${first}`;
  }
  if (isEscapedQuoteStart(text, valueStart)) {
    const inner = parseEscapedQuotedToken(text, valueStart).inner;
    return decodeEscapedContent(inner) === REDACTED
      ? rawValue
      : escapedStringLiteral(REDACTED, first === "\\" ? (text[valueStart + 1] ?? '"') : '"');
  }
  if (rawValue === REDACTED) return rawValue;
  if (escapedQuote) return escapedStringLiteral(REDACTED, escapedQuote);
  if (first === "{" || first === "[") {
    return keyQuoted ? `"${REDACTED}"` : REDACTED;
  }
  return keyQuoted ? `"${REDACTED}"` : REDACTED;
}

function scrubCredentialSegment(text: string, depth: number): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    if (ch === '"' || ch === "'") {
      const token = parseQuotedToken(text, i);
      const valueStart = keyValueStart(text, token.end);
      if (valueStart !== null && isSensitiveAttrKey(cleanKey(token.inner))) {
        const valueEnd = parseValueTokenEnd(text, valueStart);
        if (valueEnd > valueStart) {
          const replacement = scrubCredentialReplacement(text, valueStart, valueEnd, true);
          out += text.slice(i, valueStart) + replacement;
          i = valueEnd;
          continue;
        }
      }
      // A quoted string may itself contain escaped JSON or assignments.
      const decoded = decodeEscapedContent(token.inner);
      let scrubbed = decoded;
      if (decoded !== "") {
        if (depth >= MAX_CREDENTIAL_DEPTH) {
          if (SENSITIVE_KEY_PROBE.test(decoded)) {
            out += `${token.quote}${REDACTED}${token.quote}`;
            i = token.end;
            continue;
          }
        } else {
          scrubbed = scrubCredentialSegment(decoded, depth + 1);
        }
      }
      if (scrubbed === decoded) {
        out += text.slice(i, token.end);
      } else {
        out += `${token.quote}${encodeEscapedContent(scrubbed, token.quote)}${token.quote}`;
      }
      i = token.end;
      continue;
    }

    if (isEscapedQuoteStart(text, i)) {
      const token = parseEscapedQuotedToken(text, i);
      const valueStart = keyValueStart(text, token.end);
      if (valueStart !== null && isSensitiveAttrKey(cleanKey(token.inner))) {
        const valueEnd = parseValueTokenEnd(text, valueStart);
        if (valueEnd > valueStart) {
          const replacement = scrubCredentialReplacement(
            text,
            valueStart,
            valueEnd,
            true,
            token.quote,
          );
          out += text.slice(i, valueStart) + replacement;
          i = valueEnd;
          continue;
        }
      }
      const decoded = decodeEscapedContent(token.inner);
      let scrubbed = decoded;
      if (decoded !== "") {
        if (depth >= MAX_CREDENTIAL_DEPTH) {
          if (SENSITIVE_KEY_PROBE.test(decoded)) {
            out += escapedStringLiteral(REDACTED, token.quote);
            i = token.end;
            continue;
          }
        } else {
          scrubbed = scrubCredentialSegment(decoded, depth + 1);
        }
      }
      if (scrubbed === decoded) {
        out += text.slice(i, token.end);
      } else {
        out += escapedStringLiteral(encodeEscapedContent(scrubbed, token.quote), token.quote);
      }
      i = token.end;
      continue;
    }

    if (IDENTIFIER_CHAR.test(ch) && (i === 0 || !IDENTIFIER_CHAR.test(text[i - 1]!))) {
      const match = KEY_TOKEN.exec(text.slice(i));
      if (match) {
        const key = match[0];
        const valueStart = keyValueStart(text, i + key.length);
        if (valueStart !== null && isSensitiveAttrKey(key)) {
          const valueEnd = parseValueTokenEnd(text, valueStart);
          if (valueEnd > valueStart) {
            const replacement = scrubCredentialReplacement(text, valueStart, valueEnd, false);
            out += text.slice(i, valueStart) + replacement;
            i = valueEnd;
            continue;
          }
        }
        out += key;
        i += key.length;
        continue;
      }
    }

    out += ch;
    i += 1;
  }
  if (out === text && depth < MAX_CREDENTIAL_DEPTH && text.includes("\\")) {
    // Non-canonical escaped layers (e.g. raw \\" fragments) can decode to a
    // layer the token scanner recognizes; try one whole-layer pass.
    const decoded = decodeEscapedContent(text);
    if (decoded !== text) {
      const scrubbedDecoded = scrubCredentialSegment(decoded, depth + 1);
      if (scrubbedDecoded !== decoded) {
        return encodeEscapedContent(scrubbedDecoded, '"');
      }
    }
  }
  return out;
}

/** Replaces the value of credential-looking key/value assignments, keeping JSON quotes. */
function scrubCredentialAssignments(text: string): string {
  return scrubCredentialSegment(text, 0);
}

/** Linear-time removal of URL userinfo (`scheme://user:pass@host` -> `scheme://[REDACTED]@host`). */
function scrubUrlUserinfo(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const idx = text.indexOf("://", i);
    if (idx === -1) {
      out += text.slice(i);
      break;
    }
    let schemeStart = idx;
    while (schemeStart > i && /[a-z0-9+.-]/i.test(text[schemeStart - 1]!)) schemeStart -= 1;
    const scheme = text.slice(schemeStart, idx);
    if (!/^[a-z][a-z0-9+.-]*$/i.test(scheme)) {
      out += text.slice(i, idx + 3);
      i = idx + 3;
      continue;
    }
    const authorityStart = idx + 3;
    let j = authorityStart;
    let at = -1;
    while (j < text.length) {
      const ch = text[j]!;
      if (ch === "/" || /\s/.test(ch)) break;
      if (ch === "@") {
        at = j;
        break;
      }
      j += 1;
    }
    if (at === -1) {
      out += text.slice(i, authorityStart);
      i = authorityStart;
      continue;
    }
    out += `${text.slice(i, authorityStart)}${REDACTED}`;
    i = at;
  }
  return out;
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
  text = scrubUrlUserinfo(text);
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
  text = text.replace(
    /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g,
    REDACTED_EMAIL,
  );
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
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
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
