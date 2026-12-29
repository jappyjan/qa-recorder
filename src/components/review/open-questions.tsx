import { useState } from "react";
import { ShotImage } from "@/components/shot-image";
import { Button } from "@/components/ui/button";
import { formatTime, parseRegion, type Question } from "@/lib/domain";

export function OpenQuestions({
  questions,
  onSeek,
  onAnswer,
}: {
  questions: Question[];
  onSeek: (ms: number) => void;
  onAnswer: (question: Question, verdict: "yes" | "no") => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const question = questions[0];
  if (!question) return null;
  const answer = async (verdict: "yes" | "no") => {
    setBusy(true);
    await onAnswer(question, verdict).finally(() => setBusy(false));
  };
  return (
    <section aria-label="Unanswered questions" className="space-y-3 rounded-lg bg-accent p-4">
      <p className="text-sm text-muted-foreground">
        {questions.length} unanswered {questions.length === 1 ? "question" : "questions"}
      </p>
      <p className="font-medium leading-snug">{question.question}</p>
      {question.screenshot_path && (
        <ShotImage path={question.screenshot_path} region={parseRegion(question.region)} />
      )}
      <div className="flex gap-2">
        <Button size="sm" disabled={busy} onClick={() => answer("yes")}>
          Yes, it's a defect
        </Button>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => answer("no")}>
          No
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto font-mono"
          onClick={() => onSeek(question.at_ms)}
        >
          {formatTime(question.at_ms)}
        </Button>
      </div>
    </section>
  );
}
