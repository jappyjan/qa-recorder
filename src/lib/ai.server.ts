import {
  ANALYST_PROMPT,
  ANALYST_PROMPT_NO_LOGS,
  LINEAR_SUGGEST_PROMPT,
  SAME_PROMPT,
  SUMMARY_PROMPT,
  SUMMARY_PROMPT_NO_LOGS,
  linearSuggestionText,
  momentText,
  sameText,
  summaryText,
} from "./ai-prompts";
import { buildMomentLogContext, buildSummaryLogContext, type LogAiContext } from "./log-ai-context";
import { loadLogAiMomentEventsRecord, loadLogAiSummaryEventsRecord } from "./logs.server";
import {
  analysisSchema,
  answerSchema,
  findingSchema,
  linearSuggestionSchema,
  modelCost,
  parseEach,
  planFinding,
  sameSchema,
  summarySchema,
  type DeepSeekModel,
  type Finding,
  type KnownEntry,
} from "./ai-rules";
import {
  addSightingRecords,
  addUsageRecord,
  assertSessionOwned,
  claimQuestion,
  claimVoiceAnswer,
  createIssueRecord,
  getSessionBundle,
  linkQuestionToIssue,
  mergeIssueRecords,
  reopenQuestion,
  updateIssueRecord,
} from "./data.server";
import { getSql, toNumber } from "./db.server";
import { askForJson, DeepSeekError, type ContentPart } from "./deepseek.server";
import type { Issue, Json, Region } from "./domain";
import { validateLinearSuggestion, type LinearTeamMetadata } from "./linear-fields";
import { writeRecordingFile } from "./storage.server";

export async function addUsage(
  userId: string,
  sessionId: string,
  usage: { checks?: number; input?: number; output?: number; speechMs?: number; cost: number },
) {
  await addUsageRecord(userId, sessionId, usage);
}

export interface Moment {
  sessionId: string;
  trigger: "picture" | "speech";
  atMs: number;
  full: Blob | null;
  crop: Blob | null;
  cropRegion: string | null;
}

type Candidate = Partial<Finding> & { source?: string; quote?: string };

async function askChecked<T>(
  userId: string,
  sessionId: string,
  model: DeepSeekModel,
  system: string,
  content: ContentPart[] | string,
  read: (value: unknown) => T | null,
): Promise<T> {
  // An invalid answer is asked for once more; after that the caller keeps it for later.
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await askForJson(model, system, content);
    await addUsage(userId, sessionId, {
      checks: 1,
      input: reply.tokens.input + reply.tokens.cached,
      output: reply.tokens.output,
      cost: modelCost(model, reply.tokens, new Date()),
    });
    const parsed = read(reply.value);
    if (parsed) return parsed;
  }
  throw new DeepSeekError("failed", "DeepSeek gave no usable answer");
}

async function toDataUrl(image: Blob): Promise<string> {
  const base64 = Buffer.from(await image.arrayBuffer()).toString("base64");
  return `data:image/jpeg;base64,${base64}`;
}

interface MomentPlace {
  source: "speech" | "picture";
  atMs: number;
  quote: string;
  region: Region | null;
  screenshotPath: string | null;
}

interface ConfirmationMoment extends MomentPlace {
  note: string;
}

interface SettleOptions {
  answer?: string;
  /** The issue this question turned out to be about, when that is already known. */
  issueId?: string;
  /** The moment that confirmed the question (AI speech/picture check), if any. */
  confirmation?: ConfirmationMoment;
  answeredBy?: "user" | "voice" | "ai";
}

function sameMoment(a: MomentPlace, b: MomentPlace): boolean {
  return (
    a.source === b.source &&
    a.atMs === b.atMs &&
    a.quote === b.quote &&
    (a.screenshotPath ?? null) === (b.screenshotPath ?? null) &&
    JSON.stringify(a.region ?? null) === JSON.stringify(b.region ?? null)
  );
}

/** Applies a claimed question's issue side effects; reopens it if they fail. */
async function applySettledQuestion(
  userId: string,
  question: {
    id: string;
    candidate: Json;
    at_ms: number;
    session_id: string;
    region: Json | null;
    screenshot_path: string | null;
  },
  verdict: "yes" | "no" | "skipped",
  options: SettleOptions = {},
): Promise<string | null> {
  if (verdict !== "yes") return null;
  const questionId = question.id;
  try {
    const candidate = question.candidate as Candidate;
    const finding = findingSchema.parse(candidate);
    const source: "speech" | "picture" = candidate.source === "speech" ? "speech" : "picture";
    const questionMoment: MomentPlace = {
      source,
      atMs: question.at_ms,
      quote: candidate.quote ?? "",
      region: (question.region as Region | null) ?? null,
      screenshotPath: question.screenshot_path ?? null,
    };
    const confirmation = options.confirmation;
    const findingNote = `${finding.title}\n${finding.description}`.trim();
    const sessionId = question.session_id;
    let issueId =
      options.issueId ?? (await findSameIssue(userId, sessionId, finding, questionMoment.atMs));
    const createdIssue = !issueId;
    if (issueId) {
      const sightings: Parameters<typeof addSightingRecords>[1] = [];
      if (confirmation && sameMoment(questionMoment, confirmation)) {
        // The question and its confirmation are the same moment: record it once.
        sightings.push({
          sessionId,
          issueId,
          source: confirmation.source,
          atMs: confirmation.atMs,
          quote: confirmation.quote,
          note: confirmation.note || findingNote,
          region: confirmation.region as Json | null,
          screenshotPath: confirmation.screenshotPath,
          questionId,
        });
      } else {
        sightings.push({
          sessionId,
          issueId,
          source,
          atMs: questionMoment.atMs,
          quote: questionMoment.quote,
          note: findingNote,
          region: questionMoment.region as Json | null,
          screenshotPath: questionMoment.screenshotPath,
          questionId,
        });
        if (confirmation) {
          sightings.push({
            sessionId,
            issueId,
            source: confirmation.source,
            atMs: confirmation.atMs,
            quote: confirmation.quote,
            note: confirmation.note || findingNote,
            region: confirmation.region as Json | null,
            screenshotPath: confirmation.screenshotPath,
            questionId,
          });
        }
      }
      await addSightingRecords(userId, sightings);
    } else {
      const created = await createIssueRecord(userId, {
        sessionId,
        ...issueFields(finding),
        source,
        quote: questionMoment.quote,
        atMs: questionMoment.atMs,
        region: questionMoment.region as Json | null,
        screenshotPath: questionMoment.screenshotPath,
      });
      issueId = created.id;
      if (confirmation && !sameMoment(questionMoment, confirmation)) {
        await addSightingRecords(userId, [
          {
            sessionId,
            issueId,
            source: confirmation.source,
            atMs: confirmation.atMs,
            quote: confirmation.quote,
            note: confirmation.note || findingNote,
            region: confirmation.region as Json | null,
            screenshotPath: confirmation.screenshotPath,
            questionId,
          },
        ]);
      }
    }
    await linkQuestionToIssue(userId, questionId, issueId, createdIssue, true);
    return issueId;
  } catch (failure) {
    await reopenQuestion(userId, questionId);
    throw failure;
  }
}

/** Closes a question and returns the issue it belongs to, if it turned out to be a defect. */
export async function settleQuestion(
  userId: string,
  questionId: string,
  verdict: "yes" | "no" | "skipped",
  options: SettleOptions = {},
): Promise<string | null> {
  // Claiming the row first keeps a click and a spoken answer from both creating an issue.
  const question = await claimQuestion(
    userId,
    questionId,
    verdict,
    options.answer ?? "",
    options.answeredBy ?? "user",
  );
  if (!question) return null;
  return applySettledQuestion(userId, question, verdict, options);
}

export type VoiceAnswerOutcome = "answered" | "revised" | "unchanged" | "already-answered";

export interface VoiceAnswerResult {
  outcome: VoiceAnswerOutcome;
  verdict: "yes" | "no" | "skipped";
}

// One in-process lock per question so claim/reverse and issue side effects cannot interleave.
const questionAnswerLocks = new Map<string, Promise<unknown>>();

async function withQuestionAnswerLock<T>(questionId: string, work: () => Promise<T>): Promise<T> {
  const previous = questionAnswerLocks.get(questionId) ?? Promise.resolve();
  const run = previous.then(() => work());
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  questionAnswerLocks.set(questionId, tail);
  try {
    return await run;
  } finally {
    if (questionAnswerLocks.get(questionId) === tail) questionAnswerLocks.delete(questionId);
  }
}

/** Applies a spoken verdict, revising a previous voice answer when needed. */
export async function answerVoiceQuestion(
  userId: string,
  questionId: string,
  verdict: "yes" | "no" | "skipped",
): Promise<VoiceAnswerResult> {
  return withQuestionAnswerLock(questionId, async () => {
    const claim = await claimVoiceAnswer(userId, questionId, verdict);
    if (claim.outcome === "already-answered") {
      const current = claim.status && claim.status !== "open" ? claim.status : verdict;
      return { outcome: "already-answered", verdict: current };
    }
    if (claim.outcome === "unchanged") return { outcome: "unchanged", verdict };
    await applySettledQuestion(userId, claim.question, verdict, { answeredBy: "voice" });
    return { outcome: claim.outcome, verdict };
  });
}

function issueFields(finding: Finding) {
  const { title, description, steps, expected, actual, type, severity, confidence } = finding;
  return { title, description, steps, expected, actual, type, severity, confidence };
}

/** Looks for an issue about the same problem; without an answer from the AI there is none. */
async function findSameIssue(
  userId: string,
  sessionId: string,
  finding: Finding,
  atMs: number,
): Promise<string | null> {
  const sql = await getSql();
  const issues = await sql<
    {
      id: string;
      title: string;
      description: string;
      type: string;
      severity: string;
      at_ms: number;
      source: string;
    }[]
  >`
    SELECT i.id, i.title, i.description, i.type, i.severity, i.at_ms, i.source
    FROM issues i JOIN sessions s ON s.id = i.session_id
    WHERE i.session_id = ${sessionId}::uuid AND i.status = 'open' AND s.user_id = ${userId}
    ORDER BY i.at_ms LIMIT 200
  `;
  if (issues.length === 0) return null;
  try {
    const { same_as } = await askChecked(
      userId,
      sessionId,
      "deepseek-flash",
      SAME_PROMPT,
      sameText(
        finding,
        atMs,
        issues.map((issue) => ({
          ...issue,
          source: issue.source as Issue["source"],
          at_ms: toNumber(issue.at_ms),
        })),
      ),
      (value) => sameSchema.safeParse(value).data ?? null,
    );
    return issues.find((_, index) => `I${index + 1}` === same_as)?.id ?? null;
  } catch (failure) {
    console.error("Could not compare with existing issues", failure);
    return null;
  }
}

async function loadKnown(userId: string, sessionId: string) {
  const sql = await getSql();
  const [issues, sightings, questions] = await Promise.all([
    sql<{ id: string; title: string; status: string; source: string; severity: string }[]>`
      SELECT i.id, i.title, i.status, i.source, i.severity
      FROM issues i JOIN sessions s ON s.id = i.session_id
      WHERE i.session_id = ${sessionId}::uuid AND s.user_id = ${userId}
        AND i.status <> 'merged'
      ORDER BY i.created_at LIMIT 300
    `,
    sql<{ issue_id: string; source: string }[]>`
      SELECT si.issue_id, si.source
      FROM issue_sightings si JOIN sessions s ON s.id = si.session_id
      WHERE si.session_id = ${sessionId}::uuid AND s.user_id = ${userId}
      LIMIT 1000
    `,
    sql<{ id: string; question: string; status: string; candidate: Json }[]>`
      SELECT q.id, q.question, q.status, q.candidate
      FROM questions q JOIN sessions s ON s.id = q.session_id
      WHERE q.session_id = ${sessionId}::uuid AND s.user_id = ${userId}
        AND q.status <> 'yes'
      ORDER BY q.created_at LIMIT 200
    `,
  ]);
  const known: KnownEntry[] = [
    ...issues.map((issue, index) => ({
      ref: `I${index + 1}`,
      id: issue.id,
      kind: "issue" as const,
      title: issue.title,
      closed: issue.status === "dismissed",
      sources: [
        issue.source,
        ...sightings.filter((s) => s.issue_id === issue.id).map((s) => s.source),
      ],
    })),
    ...questions.map((question, index) => {
      const candidate = question.candidate as Candidate;
      return {
        ref: `Q${index + 1}`,
        id: question.id,
        kind: "question" as const,
        title: candidate.title ?? question.question,
        closed: question.status === "no",
        sources: [candidate.source ?? "picture"],
      };
    }),
  ];
  return { known, questions: new Map(questions.map((q) => [q.id, q.question])) };
}

/** Rewrites an issue the AI wrote, so its text covers what was said as well as what was seen. */
async function combineText(userId: string, issueId: string, finding: Finding) {
  const sql = await getSql();
  const rows = await sql<{ source: string; severity: string; status: string }[]>`
    SELECT i.source, i.severity, s.status
    FROM issues i JOIN sessions s ON s.id = i.session_id
    WHERE i.id = ${issueId}::uuid AND s.user_id = ${userId}
    LIMIT 1
  `;
  const issue = rows[0];
  if (!issue) throw new Error("Issue not found");
  // Once the review has started, the text may have been edited by hand and stays as it is.
  if (issue.source === "user" || issue.status === "ready") return;
  const { title, description, steps, expected, actual } = finding;
  const written = Object.fromEntries(
    Object.entries({ title, description, steps, expected, actual }).filter(([, text]) => text),
  );
  const { highestSeverity } = await import("./data.server");
  await updateIssueRecord(userId, issueId, {
    ...written,
    severity: highestSeverity([issue.severity, finding.severity]),
  });
}

export async function analyseMoment(userId: string, moment: Moment) {
  const { sessionId, trigger, atMs } = moment;
  await assertSessionOwned(userId, sessionId);
  const sql = await getSql();
  const [sessionRows, transcript, { known, questions }] = await Promise.all([
    sql<{ brief: string; language: string; logs_ai_enabled: boolean }[]>`
      SELECT brief, language, logs_ai_enabled FROM sessions
      WHERE id = ${sessionId}::uuid AND user_id = ${userId} LIMIT 1
    `,
    sql<{ start_ms: number; text: string }[]>`
      SELECT t.start_ms, t.text
      FROM transcript_segments t JOIN sessions s ON s.id = t.session_id
      WHERE t.session_id = ${sessionId}::uuid AND s.user_id = ${userId}
        AND t.start_ms <= ${atMs}
      ORDER BY t.start_ms DESC LIMIT 8
    `,
    loadKnown(userId, sessionId),
  ]);
  const session = sessionRows[0];
  if (!session) throw new Error("Session not found");
  const quote =
    trigger === "speech"
      ? (transcript.find((segment) => toNumber(segment.start_ms) === atMs)?.text ?? "")
      : "";

  // Logs are opt-in. Fail closed: if reading them fails, analyse without them.
  let logContext: LogAiContext | undefined;
  if (session.logs_ai_enabled === true) {
    try {
      const source = await loadLogAiMomentEventsRecord(userId, sessionId, atMs);
      const context = buildMomentLogContext(source.events, atMs, {
        totalEligible: source.totalEligible,
      });
      if (context.text) logContext = context;
    } catch (error) {
      console.error("Could not read session logs for the moment check", error);
    }
  }

  const content: ContentPart[] = [
    {
      type: "text",
      text: momentText(
        {
          brief: session.brief,
          language: session.language,
          known,
          questions,
          transcript: [...transcript]
            .reverse()
            .map((segment) => ({ start_ms: toNumber(segment.start_ms), text: segment.text })),
          logs: logContext ?? null,
        },
        trigger,
        atMs,
        moment.crop ? moment.cropRegion : null,
      ),
    },
  ];
  for (const image of [moment.full, moment.crop]) {
    if (image) content.push({ type: "image_url", image_url: { url: await toDataUrl(image) } });
  }

  const analysis = await askChecked(
    userId,
    sessionId,
    "deepseek-flash",
    logContext ? ANALYST_PROMPT : ANALYST_PROMPT_NO_LOGS,
    content,
    (value) => analysisSchema.safeParse(value).data ?? null,
  );

  let screenshot: Promise<string | null> | undefined;
  const place = async (region: Region | null) => ({
    sessionId,
    source: trigger,
    quote,
    atMs,
    region: region as unknown as Json,
    screenshotPath: await (screenshot ??= storeScreenshot(moment)),
  });

  const settled = new Set<string>();
  const confirm = async (entry: KnownEntry, note: string, region: Region | null) => {
    settled.add(entry.ref);
    const where = await place(region);
    await settleQuestion(userId, entry.id, "yes", {
      answer: note,
      answeredBy: "ai",
      confirmation: {
        source: where.source,
        atMs: where.atMs,
        quote: where.quote,
        region,
        screenshotPath: where.screenshotPath,
        note,
      },
    });
  };

  if (trigger === "speech") {
    for (const answer of parseEach(answerSchema, analysis.answers)) {
      const entry = known.find((item) => item.ref === answer.id);
      if (entry?.kind !== "question" || entry.closed || settled.has(entry.ref)) continue;
      if (answer.verdict === "yes") await confirm(entry, answer.note, null);
      else {
        settled.add(entry.ref);
        await settleQuestion(userId, entry.id, "no", {
          answer: answer.note,
          answeredBy: "ai",
        });
      }
    }
  }

  for (const finding of parseEach(findingSchema, analysis.findings)) {
    const plan = planFinding(finding, trigger, known);
    if (plan.action === "drop") continue;
    if (plan.action === "confirm" || plan.action === "attach") {
      if (settled.has(plan.entry.ref)) continue;
      const note = finding.description || finding.title;
      if (plan.action === "confirm") {
        await confirm(plan.entry, note, finding.region);
        continue;
      }
      const where = await place(finding.region);
      await addSightingRecords(userId, [
        {
          sessionId,
          issueId: plan.entry.id,
          source: where.source,
          atMs: where.atMs,
          quote: where.quote,
          note,
          region: where.region,
          screenshotPath: where.screenshotPath,
        },
      ]);
      plan.entry.sources.push(trigger);
      if (finding.same_as === plan.entry.ref) await combineText(userId, plan.entry.id, finding);
      continue;
    }

    const where = await place(finding.region);
    const isIssue = plan.action === "issue";
    let createdId: string;
    if (isIssue) {
      const created = await createIssueRecord(userId, {
        sessionId,
        ...issueFields(finding),
        source: trigger,
        quote,
        atMs,
        region: where.region,
        screenshotPath: where.screenshotPath,
      });
      createdId = created.id;
    } else {
      const rows = await sql<{ id: string }[]>`
        INSERT INTO questions (session_id, question, candidate, at_ms, region, screenshot_path)
        SELECT s.id, ${finding.question || `Is this a defect: ${finding.title}?`},
          ${sql.json({ ...finding, source: trigger, quote })}, ${atMs},
          ${finding.region != null ? sql.json(finding.region) : null}, ${where.screenshotPath}
        FROM sessions s WHERE s.id = ${sessionId}::uuid AND s.user_id = ${userId}
        RETURNING id
      `;
      const id = rows[0]?.id;
      if (!id) throw new Error("Session not found");
      createdId = id;
    }
    known.push({
      ref: `new-${createdId}`,
      id: createdId,
      kind: isIssue ? "issue" : "question",
      title: finding.title,
      closed: false,
      sources: [trigger],
    });
  }
}

async function storeScreenshot(moment: Moment): Promise<string | null> {
  if (!moment.full) return null;
  const path = `${moment.sessionId}/shots/${crypto.randomUUID()}.jpg`;
  try {
    await writeRecordingFile(path, moment.full);
    return path;
  } catch (error) {
    console.error(
      "Could not store screenshot",
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

export async function summariseSession(userId: string, sessionId: string): Promise<void> {
  await assertSessionOwned(userId, sessionId);
  const bundle = await getSessionBundle(userId, sessionId);
  if (!bundle) throw new Error("Session not found");
  const { session } = bundle;
  const open = bundle.issues.filter((issue) => issue.status === "open");
  const said = bundle.transcript;

  // Logs are opt-in. Fail closed: if reading them fails, summarise without them.
  let logContext: LogAiContext | undefined;
  if (session.logs_ai_enabled === true) {
    try {
      const source = await loadLogAiSummaryEventsRecord(userId, sessionId);
      const context = buildSummaryLogContext(source.events, {
        totalEligible: source.totalEligible,
      });
      if (context.text) logContext = context;
    } catch (error) {
      console.error("Could not read session logs for the summary", error);
    }
  }
  if (open.length === 0 && said.length === 0 && !logContext) return;

  const result = await askChecked(
    userId,
    sessionId,
    "deepseek-v4-pro",
    logContext ? SUMMARY_PROMPT : SUMMARY_PROMPT_NO_LOGS,
    summaryText(session.title, session.brief, session.language, open, said, logContext ?? null),
    (value) => {
      const parsed = summarySchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
  );

  const sent = new Set(bundle.exports.map((row) => row.issue_id));
  // What the owner wrote and what was already sent is never merged away.
  const available = new Map<string, Issue>(
    open.flatMap((issue, index) =>
      issue.source === "user" || sent.has(issue.id) ? [] : [[`I${index + 1}`, issue] as const],
    ),
  );
  for (const group of result.merge) {
    const keep = available.get(group.keep);
    if (!keep) continue;
    available.delete(group.keep);
    const dropped = group.drop.flatMap((ref) => {
      const issue = available.get(ref);
      available.delete(ref);
      return issue ? [issue] : [];
    });
    if (dropped.length === 0) continue;
    await mergeIssueRecords(
      userId,
      keep.id,
      dropped.map((issue) => issue.id),
    );
  }
  const sql = await getSql();
  await sql`
    UPDATE sessions SET summary = ${result.summary}
    WHERE id = ${sessionId}::uuid AND user_id = ${userId}
  `;
}

export interface LinearSuggestion {
  projectId: string | null;
  labelIds: string[];
  priority: number | null;
}

type SuggestIssue = Pick<
  Issue,
  | "session_id"
  | "title"
  | "description"
  | "steps"
  | "expected"
  | "actual"
  | "notes"
  | "type"
  | "severity"
>;

/** Asks DeepSeek for Linear fields and keeps only ids the team actually has. */
export async function suggestLinearIssueFields(
  userId: string,
  issue: SuggestIssue,
  sessionTitle: string,
  metadata: LinearTeamMetadata,
): Promise<LinearSuggestion> {
  const parsed = await askChecked(
    userId,
    issue.session_id,
    "deepseek-flash",
    LINEAR_SUGGEST_PROMPT,
    linearSuggestionText(issue, sessionTitle, metadata),
    (value) => linearSuggestionSchema.safeParse(value).data ?? null,
  );
  const valid = validateLinearSuggestion(parsed, metadata);
  return { projectId: valid.projectId, labelIds: valid.labelIds, priority: valid.priority };
}
