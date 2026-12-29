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
  "pass",
  "next",
  "next one",
  "next question",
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
  "pass this",
  "pass this one",
  "pass on this",
  "pass on this one",
  "never mind",
  "nevermind",
]);

const THING = "bug|defect|issue|problem|error";

const YES_PATTERNS = [
  // "yes", "yes it is", "yes it's a defect", "yes that is a bug"
  new RegExp(
    `^(?:yes|yeah|yep|yup)(?:\\s+(?:it|that|this)(?:s|\\s+(?:is|was)))?(?:\\s+(?:a|an)\\s+(?:${THING}))?$`,
  ),
  // "that's a bug", "it is a defect", "that's definitely a bug"
  new RegExp(
    `^(?:thats|that is|that was|it is|it was|its|this is|this was)(?:\\s+(?:definitely|clearly|obviously|really|actually|indeed))?\\s+(?:a|an)?\\s*(?:${THING})$`,
  ),
];

const NO_PATTERNS = [
  // "no", "nope", "no it's not", "no that is not a bug", "no not a defect"
  new RegExp(
    `^(?:no|nope|nah|nay)(?:\\s+(?:it|that|this)(?:s|\\s+(?:is|was)))?(?:\\s+not)?(?:\\s+(?:a|an)\\s+(?:${THING}))?$`,
  ),
  // "no it isn't", "no that wasn't"
  /^(?:no|nope|nah|nay)\s+(?:it|that|this)\s+(?:isnt|wasnt)$/,
  // "it's not a defect", "that is not a bug", "it isn't a bug"
  new RegExp(
    `^(?:its|it is|it was|thats|that is|that was|this is|this was)\\s+(?:not|isnt|wasnt)\\s+(?:a|an)?\\s*(?:${THING})$`,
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
  /^pass(?:\s+(?:on this|on this one|this|this one|for now|please))*$/,
];

/** Returns "yes", "no" or "skipped" only when the whole utterance is a clear answer. */
export function parseVoiceAnswer(text: string): VoiceVerdict | null {
  const phrase = normalize(text);
  if (!phrase) return null;
  if (YES_WORDS.has(phrase)) return "yes";
  if (NO_WORDS.has(phrase)) return "no";
  if (SKIP_WORDS.has(phrase)) return "skipped";
  if (YES_PATTERNS.some((pattern) => pattern.test(phrase))) return "yes";
  if (NO_PATTERNS.some((pattern) => pattern.test(phrase))) return "no";
  if (SKIP_PATTERNS.some((pattern) => pattern.test(phrase))) return "skipped";
  return null;
}
