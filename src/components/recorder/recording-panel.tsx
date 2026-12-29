import { Bookmark, Pause, Play, Square } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { SeverityBars } from "@/components/severity-bars";
import { ShotImage } from "@/components/shot-image";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { formatTime, parseRegion, type Question } from "@/lib/domain";
import { PROBLEM_TEXT } from "@/lib/recorder/ai-pipeline";
import { useRecovery } from "@/lib/recorder/use-recovery";
import {
  VOICE_CORRECTION_WINDOW_MS,
  WARNING_AT_MS,
  type LastVoiceAnswer,
  type RecorderController,
  type RecorderState,
} from "@/lib/recorder/controller";
import { cn } from "@/lib/utils";
import { LevelMeter } from "./level-meter";

function useRecordingTime(controller: RecorderController) {
  const [time, setTime] = useState(() => controller.position());
  useEffect(() => {
    const timer = setInterval(() => setTime(controller.position()), 250);
    return () => clearInterval(timer);
  }, [controller]);
  return time;
}

function lastVoiceAnswerText(answer: LastVoiceAnswer, anotherOpen: boolean): string {
  const word = answer.verdict === "skipped" ? "skip" : answer.verdict;
  const changeText = () => {
    if (answer.verdict === "skipped") {
      return anotherOpen
        ? "Say “I meant yes” or “I meant no” to change it."
        : "Say yes or no to change it.";
    }
    const other = answer.verdict === "yes" ? "no" : "yes";
    return anotherOpen ? `Say “I meant ${other}” to change it.` : `Say “${other}” to change it.`;
  };
  if (answer.revised) return `Answer changed to ${word}. ${changeText()}`;
  if (answer.verdict === "skipped") return `Skipped by voice. ${changeText()}`;
  return `Answered ${answer.verdict} by voice. ${changeText()}`;
}

/** Everything needed while testing; shown in the floating window and on the recording page. */
export function RecordingPanel({
  controller,
  state,
}: {
  controller: RecorderController;
  state: RecorderState;
}) {
  const time = useRecordingTime(controller);
  const [marked, setMarked] = useState(false);
  const { online, outbox, items } = useRecovery();
  const waiting = outbox.length + items.length;
  const lastAnswer = state.lastVoiceAnswer;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!lastAnswer) return;
    const remaining = lastAnswer.at + VOICE_CORRECTION_WINDOW_MS - Date.now();
    if (remaining < 0) return;
    const timer = setTimeout(() => setNow(Date.now()), remaining + 1);
    return () => clearTimeout(timer);
  }, [lastAnswer]);
  const paused = state.phase === "paused";
  const question = state.questions[0];
  const anotherOpen = lastAnswer
    ? state.questions.some((item) => item.id !== lastAnswer.questionId)
    : false;
  const lastAnswerNote =
    state.voiceAnswers &&
    state.phase === "recording" &&
    lastAnswer &&
    now - lastAnswer.at <= VOICE_CORRECTION_WINDOW_MS
      ? lastVoiceAnswerText(lastAnswer, anotherOpen)
      : null;

  async function mark() {
    try {
      await controller.mark();
      setMarked(true);
      setTimeout(() => setMarked(false), 1200);
    } catch {
      toast.error("The moment could not be marked. Please try again.");
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-card text-sm text-card-foreground">
      <div className="flex items-center gap-3 bg-stage px-4 py-3 text-stage-foreground">
        <span
          className={cn("size-3 shrink-0 rounded-full bg-record", !paused && "animate-record")}
          aria-hidden="true"
        />
        <span className="font-mono text-xl tabular-nums">{formatTime(time)}</span>
        <span className="text-xs text-stage-foreground/70">{paused ? "Paused" : "Recording"}</span>
        <div className="ml-auto flex gap-1.5">
          <Button
            size="icon-sm"
            variant="secondary"
            aria-label={paused ? "Resume" : "Pause"}
            onClick={() => (paused ? controller.resume() : controller.pause())}
          >
            {paused ? <Play /> : <Pause />}
          </Button>
          <Button
            size="sm"
            className="bg-record text-record-foreground hover:bg-record/90"
            onClick={() => void controller.stop()}
          >
            <Square className="fill-current" /> Stop
          </Button>
        </div>
      </div>

      <div className="border-b p-3">
        <Button variant="outline" className="w-full" onClick={mark} disabled={paused}>
          <Bookmark /> {marked ? "Moment marked" : "Mark this moment"}
        </Button>
      </div>

      {(!online || waiting > 0) && (
        <p role="status" className="border-b bg-secondary px-4 py-2 text-xs">
          {!online && waiting === 0
            ? "Offline — syncing resumes automatically when the connection returns."
            : `${!online ? "Offline — " : ""}${waiting} ${waiting === 1 ? "change is" : "changes are"} saved here and will sync automatically.`}
        </p>
      )}
      {time >= WARNING_AT_MS && (
        <p role="status" className="border-b bg-secondary px-4 py-2 font-medium">
          The recording stops and saves itself at 60 minutes.
        </p>
      )}
      {state.problem && (
        <p role="status" className="border-b bg-secondary px-4 py-2">
          {PROBLEM_TEXT[state.problem]}
        </p>
      )}
      {state.backupWarning && (
        <p role="status" className="border-b bg-secondary px-4 py-2">
          {state.backupWarning}
        </p>
      )}
      {lastAnswerNote && (
        <p role="status" className="border-b bg-secondary px-4 py-2 text-xs">
          {lastAnswerNote}
        </p>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {question && (
          <QuestionCard
            key={question.id}
            question={question}
            waiting={state.questions.length - 1}
            voiceAnswers={state.voiceAnswers}
            reading={state.readingQuestion}
            answerCheck={
              state.answerCheck?.questionId === question.id ? state.answerCheck.status : null
            }
            onAnswer={(verdict) => controller.answer(question.id, verdict)}
          />
        )}
        <h2 className="px-4 pb-1 pt-3 text-xs font-medium text-muted-foreground">
          {state.issues.length === 0
            ? "Issues appear here as you talk and test"
            : `${state.issues.length} ${state.issues.length === 1 ? "issue" : "issues"}`}
        </h2>
        <ul>
          {state.issues.slice(0, 20).map((issue) => (
            <li
              key={issue.id}
              className="flex items-start gap-3 border-b px-4 py-2.5 last:border-0"
            >
              <span className="pt-0.5">
                <SeverityBars severity={issue.severity} />
              </span>
              <span className="min-w-0 flex-1 leading-snug">{issue.title}</span>
              <span className="font-mono text-xs text-muted-foreground">
                {formatTime(issue.at_ms)}
              </span>
            </li>
          ))}
        </ul>
      </div>

      <div className="space-y-2 border-t px-4 py-3">
        {state.sources.map((source) => (
          <div
            key={source.id}
            className="grid grid-cols-[minmax(0,1fr)_5rem_auto] items-center gap-3"
          >
            <span className="truncate text-xs">
              {source.role === "voice" ? "Your voice" : source.label}
            </span>
            <LevelMeter label={source.label} read={() => controller.level(source.id)} />
            <Switch
              aria-label={`Record ${source.label}`}
              checked={source.on}
              onCheckedChange={(on) => controller.toggleSource(source.id, on)}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

function QuestionCard({
  question,
  waiting,
  voiceAnswers,
  reading,
  answerCheck,
  onAnswer,
}: {
  question: Question;
  waiting: number;
  voiceAnswers: boolean;
  reading: boolean;
  answerCheck: "checking" | "unclear" | null;
  onAnswer: (verdict: "yes" | "no" | "skipped") => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const voiceHint = reading
    ? "Reading the question aloud…"
    : !voiceAnswers
      ? "Use the buttons to answer."
      : answerCheck === "checking"
        ? "Checking your answer…"
        : answerCheck === "unclear"
          ? "Didn't catch a yes or no — tap Yes or No."
          : "Listening for your answer… Say yes, no, or skip.";
  async function answer(verdict: "yes" | "no" | "skipped") {
    setBusy(true);
    try {
      await onAnswer(verdict);
    } catch {
      toast.error("Your answer could not be saved. Please try again.");
      setBusy(false);
    }
  }
  return (
    <section aria-label="Question from the AI" className="space-y-3 border-b bg-accent p-4">
      <p className="font-medium leading-snug">{question.question}</p>
      {question.screenshot_path && (
        <ShotImage path={question.screenshot_path} region={parseRegion(question.region)} zoom />
      )}
      <div className="flex gap-2">
        <Button size="sm" className="flex-1" disabled={busy} onClick={() => answer("yes")}>
          Yes
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="flex-1"
          disabled={busy}
          onClick={() => answer("no")}
        >
          No
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => answer("skipped")}>
          Skip
        </Button>
      </div>
      <p role="status" className="text-xs text-muted-foreground">
        {voiceHint}
        {waiting > 0 && ` ${waiting} more after this.`}
      </p>
    </section>
  );
}
