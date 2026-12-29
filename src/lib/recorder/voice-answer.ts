/** Turns a short spoken answer into a verdict, or null when it is not a clear answer. */

export type VoiceVerdict = "yes" | "no" | "skipped";

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/'/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const YES_WORDS = new Set([
  "yes",
  "yeah",
  "yep",
  "yup",
  "yah",
  "correct",
  "affirmative",
  "definitely",
  "absolutely",
  "certainly",
  "sure",
  "of course",
]);

const NO_WORDS = new Set(["no", "nope", "nah", "nay", "negative"]);

const SKIP_WORDS = new Set([
  "skip",
  "skip it",
  "skip this",
  "skip this one",
  "skip that",
  "skip that one",
  "skip the question",
  "skip this question",
  "skip for now",
  "skip please",
  "skip it please",
  "skip this one please",
  "never mind",
  "nevermind",
]);

const THING = "bug|defect|issue|problem|error";

const YES_PATTERNS = [
  // "yes", "yes it is", "yes it's a defect", "yes that is correct", "yes definitely"
  new RegExp(
    `^(?:yes|yeah|yep|yup)(?:\\s+(?:(?:it|that|this)(?:s|\\s+(?:is|was))|of course|definitely|absolutely|certainly|correct|right|true))*(?:\\s+(?:a|an)\\s+(?:${THING}))?$`,
  ),
  // "of course it is", "definitely a bug", "absolutely correct"
  new RegExp(
    `^(?:of course|absolutely|definitely|certainly|sure)(?:\\s+(?:it|that|this)(?:s|\\s+(?:is|was)))?(?:\\s+(?:a|an)\\s+(?:${THING}))?$`,
  ),
  // "that's a bug", "it is a defect", "that's definitely a bug", "that's correct"
  new RegExp(
    `^(?:thats|that is|that was|it is|it was|its|this is|this was)(?:\\s+(?:definitely|clearly|obviously|really|actually|indeed))?\\s+(?:(?:a|an)?\\s*(?:${THING})|correct|right|true)$`,
  ),
];

const NO_PATTERNS = [
  // "no", "nope", "no it's not", "no that is not a bug", "no not a defect"
  new RegExp(
    `^(?:no|nope|nah|nay)(?:\\s+(?:it|that|this)(?:s|\\s+(?:is|was)))?(?:\\s+not)?(?:\\s+(?:a|an)\\s+(?:${THING}))?$`,
  ),
  // "no that isn't a bug", "no it isn't", "no that wasn't a defect"
  new RegExp(
    `^(?:no|nope|nah|nay)\\s+(?:it|that|this)\\s+(?:isnt|wasnt)(?:\\s+(?:a|an)\\s+(?:${THING}))?$`,
  ),
  // "it's not a defect", "that is not a bug", "it isn't a bug", "that isn't a bug"
  new RegExp(
    `^(?:it|that|this|its|thats)(?:\\s+(?:is|was))?\\s+(?:not|isnt|wasnt)\\s+(?:a|an)?\\s*(?:${THING})$`,
  ),
  // "not a defect", "not an issue"
  new RegExp(`^not\\s+(?:a|an)?\\s*(?:${THING})$`),
  // "that's expected", "working as expected", "that's by design", "working as intended"
  /^(?:(?:thats|that is|it is|its|this is)\s+)?(?:(?:working\s+)?as\s+(?:expected|intended)|expected|intended|by\s+design|normal|fine|intended behavior|intended behaviour|correct behavior|correct behaviour)$/,
  // "no, that's expected", "nope, by design"
  /^(?:no|nope|nah|nay)\s+(?:(?:thats|that is|it is|its|this is)\s+)?(?:(?:working\s+)?as\s+(?:expected|intended)|expected|intended|by\s+design|normal|fine)$/,
];

const SKIP_PATTERNS = [
  /^skip(?:\s+(?:it|this|that|this one|that one|the question|this question|for now|please|it please|this one please))*$/,
];

const CORRECTION_CUE =
  /\b(?:let me correct that|scratch that|make that|change my last answer to|change my answer to|change that to|correction|i meant|i mean|change that|change my last answer|change my answer|actually|sorry|wait)\b/;
const CORRECTION_ALL = new RegExp(CORRECTION_CUE.source, "g");

const EXPLICIT_CORRECTION =
  /\b(?:i meant|i mean|scratch that|correction|change that|change my last answer|change my answer|let me correct that|make that)\b/;
const WEAK_CORRECTION_MARKER = /\b(?:wait|actually|sorry)\b/g;
const ANSWER_START =
  /^(?:yes|yeah|yep|yup|yah|correct|affirmative|definitely|absolutely|certainly|sure|of course|no|nope|nah|nay|negative|skip|never mind|nevermind)\b/;

function afterLastCorrectionCue(phrase: string): string | null {
  let end = -1;
  for (const match of phrase.matchAll(CORRECTION_ALL)) {
    end = match.index + match[0].length;
  }
  return end < 0 ? null : phrase.slice(end).trim();
}

/** Explicit correction phrases such as "I meant no" or "scratch that". */
export function isExplicitVoiceCorrection(text: string): boolean {
  const phrase = normalize(text);
  return !!phrase && EXPLICIT_CORRECTION.test(phrase);
}

/** Correction intent, including multi-attempt self-corrections like "no wait, no". */
export function isVoiceCorrection(text: string): boolean {
  const phrase = normalize(text);
  if (!phrase) return false;
  if (EXPLICIT_CORRECTION.test(phrase)) return true;
  for (const match of phrase.matchAll(WEAK_CORRECTION_MARKER)) {
    const before = phrase.slice(0, match.index).trim();
    const after = phrase.slice(match.index + match[0].length).trim();
    if (!before || !after) continue;
    if (ANSWER_START.test(before) && parseStrict(after) !== null) return true;
  }
  return false;
}

function parseStrict(phrase: string): VoiceVerdict | null {
  if (YES_WORDS.has(phrase)) return "yes";
  if (NO_WORDS.has(phrase)) return "no";
  if (SKIP_WORDS.has(phrase)) return "skipped";
  if (YES_PATTERNS.some((pattern) => pattern.test(phrase))) return "yes";
  if (NO_PATTERNS.some((pattern) => pattern.test(phrase))) return "no";
  if (SKIP_PATTERNS.some((pattern) => pattern.test(phrase))) return "skipped";
  return null;
}

/** Returns "yes", "no" or "skipped" only when the whole utterance is a clear answer. */
export function parseVoiceAnswer(text: string): VoiceVerdict | null {
  const phrase = normalize(text);
  if (!phrase) return null;
  const direct = parseStrict(phrase);
  if (direct) return direct;
  // Keep only what follows the last correction cue, then require a strict answer there.
  const rest = afterLastCorrectionCue(phrase);
  if (!rest) return null;
  return parseStrict(rest);
}
