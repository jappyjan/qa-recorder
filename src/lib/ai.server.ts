import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";
import {
  ANALYST_PROMPT,
  SAME_PROMPT,
  SUMMARY_PROMPT,
  momentText,
  sameText,
  summaryText,
} from "./ai-prompts";
import {
  analysisSchema,
  answerSchema,
  findingSchema,
  modelCost,
  parseEach,
  planFinding,
  sameSchema,
  summarySchema,
  type DeepSeekModel,
  type Finding,
  type KnownEntry,
} from "./ai-rules";
import { askForJson, DeepSeekError, type ContentPart } from "./deepseek.server";
import { BUCKET, type Issue, type Region } from "./domain";
import { addSightings, highestSeverity, mergeIssues } from "./session-actions";

type Client = SupabaseClient<Database>;

export async function addUsage(
  client: Client,
  sessionId: string,
  usage: { checks?: number; input?: number; output?: number; speechMs?: number; cost: number },
) {
  const { error } = await client.rpc("add_session_usage", {
    p_session_id: sessionId,
    p_checks: usage.checks ?? 0,
    p_input: usage.input ?? 0,
    p_output: usage.output ?? 0,
    p_speech_ms: Math.round(usage.speechMs ?? 0),
    p_cost: usage.cost,
  });
  if (error) console.error("Could not record AI usage", error.message);
}

async function askChecked<T>(
  client: Client,
  sessionId: string,
  model: DeepSeekModel,
  system: string,
  content: ContentPart[] | string,
  read: (value: unknown) => T | null,
): Promise<T> {
  // An invalid answer is asked for once more; after that the caller keeps it for later.
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await askForJson(model, system, content);
    await addUsage(client, sessionId, {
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

export interface Moment {
  sessionId: string;
  trigger: "picture" | "speech";
  atMs: number;
  full: Blob | null;
  crop: Blob | null;
  cropRegion: string | null;
}

type Candidate = Partial<Finding> & { source?: string; quote?: string };

interface SettleOptions {
  answer?: string;
  /** The issue this question turned out to be about, when that is already known. */
  issueId?: string;
}

/** Closes a question and returns the issue it belongs to, if it turned out to be a defect. */
export async function settleQuestion(
  client: Client,
  questionId: string,
  verdict: "yes" | "no" | "skipped",
  options: SettleOptions = {},
): Promise<string | null> {
  // Claiming the row first keeps a click and a spoken answer from both creating an issue.
  const { data: question, error } = await client
    .from("questions")
    .update({ status: verdict, answer: options.answer ?? "" })
    .eq("id", questionId)
    .in("status", ["open", "skipped"])
    .select()
    .maybeSingle();
  if (error) throw error;
  if (!question || verdict !== "yes") return null;

  try {
    const candidate = question.candidate as Candidate;
    const finding = findingSchema.parse(candidate);
    const place = {
      session_id: question.session_id,
      source: candidate.source === "speech" ? "speech" : "picture",
      quote: candidate.quote ?? "",
      at_ms: question.at_ms,
      region: question.region,
      screenshot_path: question.screenshot_path,
    };
    let issueId =
      options.issueId ?? (await findSameIssue(client, question.session_id, finding, place.at_ms));
    if (issueId) {
      await addSightings(client, [
        { ...place, issue_id: issueId, note: `${finding.title}\n${finding.description}`.trim() },
      ]);
    } else {
      const { data: created, error: insertError } = await client
        .from("issues")
        .insert({ ...place, ...issueFields(finding) })
        .select("id")
        .single();
      if (insertError) throw insertError;
      issueId = created.id;
    }
    const { error: linkError } = await client
      .from("questions")
      .update({ issue_id: issueId })
      .eq("id", questionId);
    if (linkError) console.error("Could not link the question", linkError.message);
    return issueId;
  } catch (failure) {
    await client.from("questions").update({ status: "open" }).eq("id", questionId);
    throw failure;
  }
}

function issueFields(finding: Finding) {
  const { title, description, steps, expected, actual, type, severity, confidence } = finding;
  return { title, description, steps, expected, actual, type, severity, confidence };
}

/** Looks for an issue about the same problem; without an answer from the AI there is none. */
async function findSameIssue(
  client: Client,
  sessionId: string,
  finding: Finding,
  atMs: number,
): Promise<string | null> {
  const { data: issues, error } = await client
    .from("issues")
    .select("id, title, description, type, severity, at_ms, source")
    .eq("session_id", sessionId)
    .eq("status", "open")
    .order("at_ms")
    .limit(200);
  if (error) throw error;
  if (issues.length === 0) return null;
  try {
    const { same_as } = await askChecked(
      client,
      sessionId,
      "deepseek-flash",
      SAME_PROMPT,
      sameText(finding, atMs, issues),
      (value) => sameSchema.safeParse(value).data ?? null,
    );
    return issues.find((_, index) => `I${index + 1}` === same_as)?.id ?? null;
  } catch (failure) {
    console.error("Could not compare with existing issues", failure);
    return null;
  }
}

async function loadKnown(client: Client, sessionId: string) {
  const [issues, sightings, questions] = await Promise.all([
    client
      .from("issues")
      .select("id, title, status, source, severity")
      .eq("session_id", sessionId)
      .neq("status", "merged")
      .order("created_at")
      .limit(300),
    client
      .from("issue_sightings")
      .select("issue_id, source")
      .eq("session_id", sessionId)
      .limit(1000),
    client
      .from("questions")
      .select("id, question, status, candidate")
      .eq("session_id", sessionId)
      // Questions answered with yes live on as issues.
      .neq("status", "yes")
      .order("created_at")
      .limit(200),
  ]);
  const failed = issues.error ?? sightings.error ?? questions.error;
  if (failed) throw failed;
  const known: KnownEntry[] = [
    ...(issues.data ?? []).map((issue, index) => ({
      ref: `I${index + 1}`,
      id: issue.id,
      kind: "issue" as const,
      title: issue.title,
      closed: issue.status === "dismissed",
      sources: [
        issue.source,
        ...(sightings.data ?? []).filter((s) => s.issue_id === issue.id).map((s) => s.source),
      ],
    })),
    ...(questions.data ?? []).map((question, index) => {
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
  return { known, questions: new Map((questions.data ?? []).map((q) => [q.id, q.question])) };
}

/** Rewrites an issue the AI wrote, so its text covers what was said as well as what was seen. */
async function combineText(client: Client, issueId: string, finding: Finding) {
  const { data: issue, error } = await client
    .from("issues")
    .select("source, severity, sessions!inner(status)")
    .eq("id", issueId)
    .single();
  if (error) throw error;
  // Once the review has started, the text may have been edited by hand and stays as it is.
  if (issue.source === "user" || issue.sessions.status === "ready") return;
  const { title, description, steps, expected, actual } = finding;
  const written = Object.fromEntries(
    Object.entries({ title, description, steps, expected, actual }).filter(([, text]) => text),
  );
  const { error: updateError } = await client
    .from("issues")
    .update({ ...written, severity: highestSeverity([issue.severity, finding.severity]) })
    .eq("id", issueId);
  if (updateError) throw updateError;
}

export async function analyseMoment(client: Client, moment: Moment) {
  const { sessionId, trigger, atMs } = moment;
  const [session, transcript, { known, questions }] = await Promise.all([
    client.from("sessions").select("brief, language").eq("id", sessionId).single(),
    client
      .from("transcript_segments")
      .select("start_ms, text")
      .eq("session_id", sessionId)
      .lte("start_ms", atMs)
      .order("start_ms", { ascending: false })
      .limit(8),
    loadKnown(client, sessionId),
  ]);
  if (session.error) throw session.error;
  if (transcript.error) throw transcript.error;
  const quote =
    trigger === "speech"
      ? (transcript.data.find((segment) => segment.start_ms === atMs)?.text ?? "")
      : "";

  const content: ContentPart[] = [
    {
      type: "text",
      text: momentText(
        {
          brief: session.data.brief,
          language: session.data.language,
          known,
          questions,
          transcript: [...transcript.data].reverse(),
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
    client,
    sessionId,
    "deepseek-flash",
    ANALYST_PROMPT,
    content,
    (value) => analysisSchema.safeParse(value).data ?? null,
  );

  let screenshot: Promise<string | null> | undefined;
  const place = async (region: Region | null) => ({
    session_id: sessionId,
    source: trigger,
    quote,
    at_ms: atMs,
    region: region as unknown as Json,
    screenshot_path: await (screenshot ??= storeScreenshot(client, moment)),
  });

  const settled = new Set<string>();
  const confirm = async (entry: KnownEntry, note: string, region: Region | null) => {
    settled.add(entry.ref);
    const issueId = await settleQuestion(client, entry.id, "yes", { answer: note });
    if (issueId) {
      await addSightings(client, [{ ...(await place(region)), issue_id: issueId, note }]);
    }
  };

  if (trigger === "speech") {
    for (const answer of parseEach(answerSchema, analysis.answers)) {
      const entry = known.find((item) => item.ref === answer.id);
      if (entry?.kind !== "question" || entry.closed || settled.has(entry.ref)) continue;
      if (answer.verdict === "yes") await confirm(entry, answer.note, null);
      else {
        settled.add(entry.ref);
        await settleQuestion(client, entry.id, "no", { answer: answer.note });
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
      await addSightings(client, [
        { ...(await place(finding.region)), issue_id: plan.entry.id, note },
      ]);
      plan.entry.sources.push(trigger);
      if (finding.same_as === plan.entry.ref) await combineText(client, plan.entry.id, finding);
      continue;
    }

    const where = await place(finding.region);
    const isIssue = plan.action === "issue";
    const { source, quote: words, ...position } = where;
    const { data: created, error } = isIssue
      ? await client
          .from("issues")
          .insert({ ...where, ...issueFields(finding) })
          .select("id")
          .single()
      : await client
          .from("questions")
          .insert({
            ...position,
            question: finding.question || `Is this a defect: ${finding.title}?`,
            candidate: { ...finding, source, quote: words } as unknown as NonNullable<Json>,
          })
          .select("id")
          .single();
    if (error) throw error;
    known.push({
      ref: `new-${created.id}`,
      id: created.id,
      kind: isIssue ? "issue" : "question",
      title: finding.title,
      closed: false,
      sources: [trigger],
    });
  }
}

async function storeScreenshot(client: Client, moment: Moment): Promise<string | null> {
  if (!moment.full) return null;
  const path = `${moment.sessionId}/shots/${crypto.randomUUID()}.jpg`;
  const { error } = await client.storage
    .from(BUCKET)
    .upload(path, moment.full, { contentType: "image/jpeg" });
  if (!error) return path;
  console.error("Could not store screenshot", error.message);
  return null;
}

export async function summariseSession(client: Client, sessionId: string): Promise<void> {
  const [session, issues, transcript, exported] = await Promise.all([
    client.from("sessions").select("title, brief, language").eq("id", sessionId).single(),
    client
      .from("issues")
      .select()
      .eq("session_id", sessionId)
      .eq("status", "open")
      .order("at_ms")
      .limit(500),
    client
      .from("transcript_segments")
      .select("start_ms, text")
      .eq("session_id", sessionId)
      .order("start_ms")
      .limit(1000),
    client
      .from("issue_exports")
      .select("issue_id, issues!inner(session_id)")
      .eq("issues.session_id", sessionId),
  ]);
  const failed = session.error ?? issues.error ?? transcript.error ?? exported.error;
  if (failed) throw failed;
  if (!session.data) throw new Error("Session not found");
  const open = issues.data ?? [];
  const said = transcript.data ?? [];
  if (open.length === 0 && said.length === 0) return;

  const result = await askChecked(
    client,
    sessionId,
    "deepseek-v4-pro",
    SUMMARY_PROMPT,
    summaryText(session.data.title, session.data.brief, session.data.language, open, said),
    (value) => {
      const parsed = summarySchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
  );

  const sent = new Set((exported.data ?? []).map((row) => row.issue_id));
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
    await mergeIssues(client, keep, dropped);
  }
  const { error } = await client
    .from("sessions")
    .update({ summary: result.summary })
    .eq("id", sessionId);
  if (error) throw error;
}
