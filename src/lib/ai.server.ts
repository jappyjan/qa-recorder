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
  SPEECH_TO_TEXT_USD_PER_HOUR,
  type DeepSeekModel,
  type Finding,
  type KnownEntry,
} from "./ai-rules";
import {
  addSightingRecords,
  addUsageRecord,
  assertSessionOwned,
  claimAiRequest,
  claimQuestion,
  claimVoiceAnswer,
  completeAiRequest,
  createIssueRecord,
  getQuestionRecordForUser,
  getSessionBundle,
  insertTranscriptSegment,
  linkQuestionToIssue,
  mergeIssueRecords,
  reopenQuestion,
  releaseAiRequest,
  updateIssueRecord,
  type DbExecutor,
} from "./data.server";
import { getSql, toNumber } from "./db.server";
import { askForJson, DeepSeekError, transcribe, type ContentPart } from "./deepseek.server";
import {
  classifyAiError,
  isDeterministicDbError,
  permanentAiError,
  type AiFailure,
  type AiProblem,
} from "./ai-problems";
import type { Issue, Json, Region } from "./domain";
import { validateLinearSuggestion, type LinearTeamMetadata } from "./linear-fields";
import type { HistoryFrame } from "./recorder/frame-history";
import { writeRecordingFile } from "./storage.server";

export type { AiProblem } from "./ai-problems";
export type AiOutcome<T extends object> = ({ ok: true } & T) | AiFailure;

async function guardAi<T extends object>(work: () => Promise<T>): Promise<AiOutcome<T>> {
  try {
    return { ok: true, ...(await work()) };
  } catch (error) {
    if (error instanceof DeepSeekError) {
      return {
        ok: false,
        problem: error.problem,
        ...(error.problem === "busy" ? { outage: true } : {}),
      };
    }
    const classified = classifyAiError(error);
    console.error("AI step failed", error);
    const outage = classified.outage === true || classified.transport;
    return {
      ok: false,
      problem: classified.problem,
      ...(classified.detail ? { detail: classified.detail } : {}),
      ...(outage ? { outage: true } : {}),
    };
  }
}

function isPermanentMutationError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    name?: unknown;
    issues?: unknown;
    statusCode?: unknown;
    permanent?: unknown;
    message?: unknown;
  };
  if (candidate.permanent === true) return true;
  if (candidate.name === "ZodError" || Array.isArray(candidate.issues)) return true;
  const status = candidate.statusCode;
  if (typeof status === "number" && status >= 400 && status < 500) return true;
  if (isDeterministicDbError(error)) return true;
  const message = typeof candidate.message === "string" ? candidate.message : "";
  return /session not found|issue not found|question not found|no longer running|different sessions/i.test(
    message,
  );
}

/** Post-DeepSeek mutation failures: deterministic data errors are permanent, transient ones retry. */
function mutationFailure(error: unknown, message: string): unknown {
  if (error instanceof DeepSeekError) return error;
  return isPermanentMutationError(error) ? permanentAiError(message, error) : error;
}

async function within<T>(
  exec: DbExecutor | undefined,
  work: (db: DbExecutor) => Promise<T>,
): Promise<T> {
  if (exec) return work(exec);
  const sql = await getSql();
  return (await sql.begin(async (tx) => work(tx))) as T;
}

function notFound(message = "Question not found"): Error {
  return Object.assign(new Error(message), { statusCode: 404 });
}

export async function addUsage(
  userId: string,
  sessionId: string,
  usage: { checks?: number; input?: number; output?: number; speechMs?: number; cost: number },
  exec?: DbExecutor,
) {
  await addUsageRecord(userId, sessionId, usage, exec);
}

export interface Moment {
  sessionId: string;
  trigger: "picture" | "speech";
  atMs: number;
  full: Blob | null;
  crop: Blob | null;
  cropRegion: string | null;
  /** Earlier whole-screen frames, oldest first, for motion context. */
  history?: HistoryFrame[];
}

type Candidate = Partial<Finding> & { source?: string; quote?: string };

async function askChecked<T>(
  userId: string,
  sessionId: string,
  model: DeepSeekModel,
  system: string,
  content: ContentPart[] | string,
  read: (value: unknown) => T | null,
  exec?: DbExecutor,
): Promise<T> {
  // An invalid answer is asked for once more; after that the caller keeps it for later.
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await askForJson(model, system, content);
    await addUsage(
      userId,
      sessionId,
      {
        checks: 1,
        input: reply.tokens.input + reply.tokens.cached,
        output: reply.tokens.output,
        cost: modelCost(model, reply.tokens, new Date()),
      },
      exec,
    );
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
  /** Existing transaction from a caller (analyseMoment); avoid starting a nested one. */
  tx?: DbExecutor;
}

export interface AnswerResult {
  questionId: string;
  status: "yes" | "no" | "skipped";
  issueId: string | null;
  replayed: boolean;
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

/** Applies a claimed question's issue side effects, linking sightings to the question. */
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
  exec?: DbExecutor,
): Promise<string | null> {
  if (verdict !== "yes") return null;
  const db = exec ?? (await getSql());
  const questionId = question.id;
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
    options.issueId ?? (await findSameIssue(userId, sessionId, finding, questionMoment.atMs, db));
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
    await addSightingRecords(userId, sightings, db);
  } else {
    const created = await createIssueRecord(
      userId,
      {
        sessionId,
        ...issueFields(finding),
        source,
        quote: questionMoment.quote,
        atMs: questionMoment.atMs,
        region: questionMoment.region as Json | null,
        screenshotPath: questionMoment.screenshotPath,
      },
      db,
    );
    issueId = created.id;
    if (confirmation && !sameMoment(questionMoment, confirmation)) {
      await addSightingRecords(
        userId,
        [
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
        ],
        db,
      );
    }
  }
  await linkQuestionToIssue(userId, questionId, issueId, createdIssue, true, db);
  return issueId;
}

/**
 * Closes a question inside one transaction and returns the canonical answer.
 * Claiming the row first means concurrent answers serialize: the winner creates the
 * issue and runs the same-issue check, later callers get the stored answer as a replay.
 * Any failure rolls the whole transaction back, leaving the question open for retry.
 */
export async function settleQuestionResult(
  userId: string,
  questionId: string,
  verdict: "yes" | "no" | "skipped",
  options: SettleOptions = {},
): Promise<AnswerResult> {
  return within(options.tx, async (db) => {
    const question = await claimQuestion(
      userId,
      questionId,
      verdict,
      options.answer ?? "",
      options.answeredBy ?? "user",
      db,
    );
    if (!question) {
      const existing = await getQuestionRecordForUser(userId, questionId, db);
      if (!existing) throw notFound();
      return {
        questionId,
        status: existing.status as AnswerResult["status"],
        issueId: existing.issue_id,
        replayed: true,
      };
    }
    const status = question.status as AnswerResult["status"];
    if (verdict !== "yes") {
      return { questionId, status, issueId: null, replayed: false };
    }
    const issueId = await applySettledQuestion(userId, question, verdict, options, db);
    return { questionId, status, issueId, replayed: false };
  });
}

/** Closes a question and returns the issue it belongs to, if it turned out to be a defect. */
export async function settleQuestion(
  userId: string,
  questionId: string,
  verdict: "yes" | "no" | "skipped",
  options: SettleOptions = {},
): Promise<string | null> {
  return (await settleQuestionResult(userId, questionId, verdict, options)).issueId;
}

export async function answerQuestionForUser(
  userId: string,
  questionId: string,
  verdict: "yes" | "no" | "skipped",
  _clientKey?: string,
): Promise<AnswerResult> {
  return settleQuestionResult(userId, questionId, verdict);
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
    try {
      await applySettledQuestion(userId, claim.question, verdict, { answeredBy: "voice" });
    } catch (failure) {
      await reopenQuestion(userId, questionId);
      throw failure;
    }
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
  exec?: DbExecutor,
): Promise<string | null> {
  const sql = exec ?? (await getSql());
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
      exec,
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
async function combineText(userId: string, issueId: string, finding: Finding, exec?: DbExecutor) {
  const sql = exec ?? (await getSql());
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
  await updateIssueRecord(
    userId,
    issueId,
    {
      ...written,
      severity: highestSeverity([issue.severity, finding.severity]),
    },
    sql,
  );
}

export async function analyseMoment(
  userId: string,
  moment: Moment,
  options: { clientKey?: string; claimToken?: string } = {},
) {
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
        moment.history ?? [],
      ),
    },
  ];
  for (const frame of moment.history ?? []) {
    content.push({ type: "image_url", image_url: { url: await toDataUrl(frame.full) } });
  }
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

  // The post-DeepSeek mutation phase is one transaction: a failure rolls back
  // every issue, sighting, question, answer and the request's done mark together.
  try {
    await sql.begin(async (tx) => {
      let screenshot: Promise<string | null> | undefined;
      const place = async (region: Region | null) => ({
        sessionId,
        source: trigger,
        quote,
        atMs,
        region: region as unknown as Json,
        screenshotPath: await (screenshot ??= storeScreenshot(moment, options.clientKey)),
      });

      const settled = new Set<string>();
      const confirm = async (entry: KnownEntry, note: string, region: Region | null) => {
        settled.add(entry.ref);
        const where = await place(region);
        await settleQuestion(userId, entry.id, "yes", {
          answer: note,
          answeredBy: "ai",
          tx,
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
              tx,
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
          await addSightingRecords(
            userId,
            [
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
            ],
            tx,
          );
          plan.entry.sources.push(trigger);
          if (finding.same_as === plan.entry.ref) {
            await combineText(userId, plan.entry.id, finding, tx);
          }
          continue;
        }

        const where = await place(finding.region);
        const isIssue = plan.action === "issue";
        let createdId: string;
        if (isIssue) {
          const created = await createIssueRecord(
            userId,
            {
              sessionId,
              ...issueFields(finding),
              source: trigger,
              quote,
              atMs,
              region: where.region,
              screenshotPath: where.screenshotPath,
            },
            tx,
          );
          createdId = created.id;
        } else {
          const rows = await tx<{ id: string }[]>`
          INSERT INTO questions (session_id, question, candidate, at_ms, region, screenshot_path)
          SELECT s.id, ${finding.question || `Is this a defect: ${finding.title}?`},
            ${tx.json({ ...finding, source: trigger, quote })}, ${atMs},
            ${finding.region != null ? tx.json(finding.region) : null}, ${where.screenshotPath}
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

      if (options.clientKey && options.claimToken) {
        await completeAiRequest(
          userId,
          sessionId,
          "check",
          options.clientKey,
          {},
          options.claimToken,
          tx,
        );
      }
    });
  } catch (error) {
    throw mutationFailure(error, "This check has invalid data and could not be saved.");
  }
}

async function storeScreenshot(moment: Moment, clientKey?: string): Promise<string | null> {
  if (!moment.full) return null;
  const name = clientKey ?? crypto.randomUUID();
  const path = `${moment.sessionId}/shots/${name}.jpg`;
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

export async function summariseSession(
  userId: string,
  sessionId: string,
  clientKey?: string,
  claimToken?: string,
): Promise<void> {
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
  if (open.length === 0 && said.length === 0 && !logContext) {
    // Nothing to summarise: release a claim so a later attempt can run.
    if (clientKey && claimToken)
      await releaseAiRequest(userId, sessionId, "summary", clientKey, claimToken).catch(
        () => undefined,
      );
    return;
  }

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
  const sql = await getSql();
  try {
    await sql.begin(async (tx) => {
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
          tx,
        );
      }
      await tx`
        UPDATE sessions SET summary = ${result.summary}
        WHERE id = ${sessionId}::uuid AND user_id = ${userId}
      `;
      if (clientKey && claimToken) {
        await completeAiRequest(userId, sessionId, "summary", clientKey, {}, claimToken, tx);
      }
    });
  } catch (error) {
    throw mutationFailure(error, "The summary could not be saved.");
  }
}

export async function transcribeSpeechForUser(
  userId: string,
  input: {
    sessionId: string;
    startMs: number;
    endMs: number;
    audio: Blob;
    clientKey?: string;
  },
): Promise<AiOutcome<{ text: string }>> {
  let claimed = false;
  let claimToken: string | null = null;
  if (input.clientKey) {
    const claim = await claimAiRequest(userId, input.sessionId, "transcribe", input.clientKey);
    if (claim.state === "done") {
      const stored =
        claim.result && typeof claim.result === "object"
          ? (claim.result as { text?: unknown })
          : {};
      return { ok: true, text: typeof stored.text === "string" ? stored.text : "" };
    }
    if (claim.state === "busy") return { ok: false, problem: "busy" };
    claimed = true;
    claimToken = claim.token;
  } else {
    await assertSessionOwned(userId, input.sessionId);
  }

  const outcome = await guardAi(async () => {
    const { text, durationMs } = await transcribe(input.audio);
    await addUsage(userId, input.sessionId, {
      speechMs: durationMs,
      cost: (durationMs / 3_600_000) * SPEECH_TO_TEXT_USD_PER_HOUR,
    });
    const sql = await getSql();
    try {
      await sql.begin(async (tx) => {
        if (text) {
          await insertTranscriptSegment(
            userId,
            input.sessionId,
            {
              startMs: input.startMs,
              endMs: input.endMs,
              text,
              clientKey: input.clientKey ?? null,
            },
            tx,
          );
        }
        if (claimed && input.clientKey && claimToken) {
          await completeAiRequest(
            userId,
            input.sessionId,
            "transcribe",
            input.clientKey,
            { text },
            claimToken,
            tx,
          );
        }
      });
    } catch (error) {
      throw mutationFailure(error, "The transcript could not be saved.");
    }
    return { text };
  });
  if (claimed && !outcome.ok && input.clientKey && claimToken) {
    await releaseAiRequest(
      userId,
      input.sessionId,
      "transcribe",
      input.clientKey,
      claimToken,
    ).catch((error: unknown) => console.error("Could not release the AI request", error));
  }
  return outcome;
}

export async function checkMomentForUser(
  userId: string,
  input: Moment & { clientKey?: string },
): Promise<AiOutcome<object>> {
  let claimed = false;
  let claimToken: string | null = null;
  if (input.clientKey) {
    const claim = await claimAiRequest(userId, input.sessionId, "check", input.clientKey);
    if (claim.state === "done") return { ok: true };
    if (claim.state === "busy") return { ok: false, problem: "busy" };
    claimed = true;
    claimToken = claim.token;
  } else {
    await assertSessionOwned(userId, input.sessionId);
  }

  const outcome = await guardAi(async () => {
    await analyseMoment(
      userId,
      {
        sessionId: input.sessionId,
        trigger: input.trigger,
        atMs: input.atMs,
        full: input.full,
        crop: input.crop,
        cropRegion: input.cropRegion,
        history: input.history ?? [],
      },
      claimed && input.clientKey && claimToken ? { clientKey: input.clientKey, claimToken } : {},
    );
    return {};
  });
  if (claimed && !outcome.ok && input.clientKey && claimToken) {
    await releaseAiRequest(userId, input.sessionId, "check", input.clientKey, claimToken).catch(
      (error: unknown) => console.error("Could not release the AI request", error),
    );
  }
  return outcome;
}

export async function summariseForUser(
  userId: string,
  sessionId: string,
  clientKey?: string,
): Promise<AiOutcome<object>> {
  let claimed = false;
  let claimToken: string | null = null;
  if (clientKey) {
    const claim = await claimAiRequest(userId, sessionId, "summary", clientKey);
    if (claim.state === "done") return { ok: true };
    if (claim.state === "busy") return { ok: false, problem: "busy" };
    claimed = true;
    claimToken = claim.token;
  } else {
    await assertSessionOwned(userId, sessionId);
  }

  const outcome = await guardAi(async () => {
    await summariseSession(userId, sessionId, clientKey, claimToken ?? undefined);
    return {};
  });
  if (claimed && !outcome.ok && clientKey && claimToken) {
    await releaseAiRequest(userId, sessionId, "summary", clientKey, claimToken).catch(
      (error: unknown) => console.error("Could not release the AI request", error),
    );
  }
  return outcome;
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
