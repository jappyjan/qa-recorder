import { speakQuestion, summarise, type AiProblem } from "../ai.functions";
import { isUnauthorizedError, notifyAuthExpired } from "../auth-errors";
import { OTHER_LANGUAGE, type Issue, type Question } from "../domain";
import { saveSessionClock } from "../log.functions";
import { getLiveState, setSessionStatus } from "../session.functions";
import { readCachedViewer } from "../viewer-cache";
import { AiPipeline, finishWaitingJobs, type AiPipelineHooks } from "./ai-pipeline";
import { RecordingClock } from "./clock";
import { finaliseRecording, type FinaliseProgress } from "./finalise";
import type { HistoryFrame } from "./frame-history";
import type { FrameCommand, FrameMessage } from "./frame-worker";
import { newId } from "./id";
import {
  clearOutbox,
  clearRecording,
  enqueueOutbox,
  getOrCreateSummaryKey,
  clearSummaryKey,
  getRecording,
  pendingAnsweredQuestionIds,
  savePiece,
  saveRecording,
  updateRecording,
  updateRecordingClock,
  type LocalRecording,
  type LocalRecordingState,
  type TrackInfo,
} from "./local-store";
import { notifyTabs, takeSessionOwnership, type SessionOwnership } from "./locks";
import { ensureSessionCreated } from "./outbox";
import { ANSWER_FLUSHED_EVENT, requestOutboxFlush, scanPending } from "./recovery";
import { SpeechDetector, toWav, type SpeechClip } from "./speech";
import { TAB_ID } from "./tab-id";
import { deviceTrackId } from "./track-id";
import type { VoiceVerdict } from "./voice-answer";

export const WARNING_AT_MS = 55 * 60_000;
export const LIMIT_MS = 60 * 60_000;
export const VOICE_CORRECTION_WINDOW_MS = 20_000;
const PIECE_MS = 5000;
const VIDEO_BITS_PER_SECOND = 2_500_000;
const BACKUP_RETRY_DELAYS = [1500, 4000];

export interface SourceState {
  id: string;
  label: string;
  role: "app" | "voice" | "input";
  on: boolean;
}

export interface SessionDetails {
  title: string;
  brief: string;
  language: string;
  spokenQuestions: boolean;
}

export type Phase =
  "setup" | "recording" | "paused" | "saving" | "saved" | "save-failed" | "storage-full";

export interface VoiceAnswerCheck {
  questionId: string;
  status: "checking" | "unclear";
}

export interface LastVoiceAnswer {
  questionId: string;
  verdict: VoiceVerdict;
  at: number;
  revised?: boolean;
}

export interface RecorderState {
  phase: Phase;
  sessionId: string | null;
  screen: { stream: MediaStream; surface: string; hasAudio: boolean } | null;
  sources: SourceState[];
  issues: Issue[];
  questions: Question[];
  marks: number;
  spokenQuestions: boolean;
  problem: AiProblem | null;
  progress: FinaliseProgress | null;
  storageError: string | null;
  storageKind: "quota" | "storage" | null;
  backupWarning: string | null;
  /** A voice source is on, the language is English, and speech can be transcribed. */
  voiceAnswers: boolean;
  readingQuestion: boolean;
  answerCheck: VoiceAnswerCheck | null;
  lastVoiceAnswer: LastVoiceAnswer | null;
}

interface Source {
  info: SourceState;
  stream: MediaStream;
  gain: GainNode;
  analyser: AnalyserNode;
  output: MediaStreamAudioDestinationNode;
}

const INITIAL: RecorderState = {
  phase: "setup",
  sessionId: null,
  screen: null,
  sources: [],
  issues: [],
  questions: [],
  marks: 0,
  spokenQuestions: false,
  problem: null,
  progress: null,
  storageError: null,
  storageKind: null,
  backupWarning: null,
  voiceAnswers: false,
  readingQuestion: false,
  answerCheck: null,
  lastVoiceAnswer: null,
};

export function canRecord(): boolean {
  return (
    typeof MediaStreamTrackProcessor !== "undefined" &&
    typeof navigator.mediaDevices?.getDisplayMedia === "function"
  );
}

export function isQuotaExceededError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const name = "name" in error ? String((error as { name: unknown }).name) : "";
  const code = "code" in error ? (error as { code: unknown }).code : undefined;
  return (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      (error.name === "QuotaExceededError" || error.code === 22)) ||
    code === 22
  );
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === "string" ? error : "Saving failed";
}

/** Owns one recording session from choosing a screen to the stored file. */
export class RecorderController {
  private state = INITIAL;
  private readonly listeners = new Set<() => void>();
  private readonly clock = new RecordingClock();
  private readonly sources = new Map<string, Source>();
  private audio: AudioContext | null = null;
  private mix: MediaStreamAudioDestinationNode | null = null;
  private recorders: MediaRecorder[] = [];
  private writes: Promise<unknown> = Promise.resolve();
  private backups: Promise<unknown> = Promise.resolve();
  private clockWrites: Promise<void> = Promise.resolve();
  private writeFailed = false;
  private quotaFailed = false;
  private stopping = false;
  private saving = false;
  private stopTask: Promise<void> | null = null;
  private saveTask: Promise<void> | null = null;
  private backupUnavailable = false;
  private backupFailures = 0;
  private ownership: SessionOwnership | null = null;
  private disposed = false;
  private disposal: Promise<void> | null = null;
  private worker: Worker | null = null;
  private grabs = new Map<
    number,
    (frame: { full: Blob | null; history: HistoryFrame[] }) => void
  >();
  private grabId = 0;
  private detector: SpeechDetector | null = null;
  private language: string | null = null;
  private watched: MediaStreamVideoTrack | null = null;
  private playingQuestion = false;
  private asking = false;
  private readonly asked = new Set<string>();
  private readonly answeredLocally = new Set<string>();
  private wakeLock: WakeLockSentinel | null = null;
  private pipeline: AiPipeline | null = null;
  private answerFlushedListener: ((event: Event) => void) | null = null;
  private readonly hooks: AiPipelineHooks;

  constructor(private readonly onWriteProblem: (message: string) => void) {
    this.hooks = {
      onVoiceUnclear: (questionId) => this.setAnswerCheck(questionId, "unclear"),
      onVoiceAnswered: ({ questionId, verdict, revised }) => {
        if (!this.isActive()) return;
        this.set({
          answerCheck: null,
          lastVoiceAnswer: { questionId, verdict, at: Date.now(), revised },
        });
      },
      onVoiceAlreadyAnswered: (questionId) => {
        if (!this.isActive()) return;
        const change: Partial<RecorderState> = {};
        if (this.state.lastVoiceAnswer?.questionId === questionId) change.lastVoiceAnswer = null;
        if (this.state.answerCheck?.questionId === questionId) change.answerCheck = null;
        if (Object.keys(change).length > 0) this.set(change);
      },
    };
    // Create immediately so the hooks and listeners are registered; getPipeline recreates
    // a live pipeline after a StrictMode dispose or when the next recording starts.
    this.getPipeline();
  }

  /** Created lazily so a StrictMode dispose followed by a fresh start gets a live pipeline. */
  private getPipeline(): AiPipeline {
    if (!this.pipeline) {
      this.pipeline = new AiPipeline(
        () => {
          if (this.state.answerCheck?.status === "checking") this.set({ answerCheck: null });
          void this.refresh();
        },
        (problem) => this.set({ problem, ...(problem ? { answerCheck: null } : {}) }),
        this.hooks,
      );
    }
    return this.pipeline;
  }

  private voiceReady(): boolean {
    return this.language === "en" && this.detector !== null && !!this.sources.get("voice")?.info.on;
  }

  private setAnswerCheck(questionId: string, status: VoiceAnswerCheck["status"]) {
    if (this.state.phase !== "recording") return;
    if (this.state.questions[0]?.id !== questionId) return;
    this.set({ answerCheck: { questionId, status } });
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly getState = () => this.state;

  position(): number {
    return this.clock.position(performance.now());
  }

  level(id: string): number {
    const source = this.sources.get(id);
    if (!source || !source.info.on) return 0;
    const samples = new Float32Array(source.analyser.fftSize);
    source.analyser.getFloatTimeDomainData(samples);
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    return Math.min(1, Math.sqrt(peak));
  }

  async chooseScreen(): Promise<void> {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { max: 2560 }, height: { max: 1600 }, frameRate: { ideal: 24, max: 30 } },
      audio: {
        suppressLocalAudioPlayback: false,
        restrictOwnAudio: true,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      systemAudio: "include",
      windowAudio: "window",
      surfaceSwitching: "include",
      selfBrowserSurface: "exclude",
      monitorTypeSurfaces: "include",
    });
    this.releaseScreen();
    const video = stream.getVideoTracks()[0];
    if (!video) throw new Error("No picture was shared");
    video.contentHint = "detail";
    video.addEventListener("ended", () => {
      if (this.state.screen?.stream !== stream) return;
      if (this.isActive()) void this.stop();
      else this.releaseScreen();
    });
    const hasAudio = stream.getAudioTracks().length > 0;
    if (hasAudio) {
      await this.connect("app", "App sound", "app", new MediaStream(stream.getAudioTracks()));
    }
    this.set({
      screen: { stream, surface: video.getSettings().displaySurface ?? "window", hasAudio },
    });
  }

  releaseScreen(): void {
    const { screen } = this.state;
    this.disconnect("app");
    this.set({ screen: null });
    screen?.stream.getTracks().forEach((track) => track.stop());
  }

  async addInput(deviceId: string, role: "voice" | "input"): Promise<void> {
    const voice = role === "voice";
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        echoCancellation: voice,
        noiseSuppression: voice,
        autoGainControl: voice,
      },
    });
    const label = stream.getAudioTracks()[0]?.label || (voice ? "Microphone" : "Audio input");
    const id = voice ? "voice" : deviceTrackId(deviceId);
    if (voice) this.disconnect("voice");
    await this.connect(id, label, role, stream);
    if (voice) await this.listen();
  }

  removeInput(id: string): void {
    this.disconnect(id);
  }

  toggleSource(id: string, on: boolean): void {
    const source = this.sources.get(id);
    if (!source) return;
    source.info = { ...source.info, on };
    source.gain.gain.value = on ? 1 : 0;
    this.publishSources();
  }

  setSpokenQuestions(on: boolean): void {
    this.set({ spokenQuestions: on });
  }

  async start(details: SessionDetails): Promise<void> {
    const { screen } = this.state;
    const picture = screen?.stream.getVideoTracks()[0];
    if (!screen || !picture) throw new Error("Choose what to record first");
    const audio = await this.context();
    // The session id is generated here so recording can start without a connection.
    const sessionId = newId();

    const tracks: { info: TrackInfo; stream: MediaStream }[] = [
      {
        info: { id: "video", kind: "video", label: "Screen recording" },
        stream: new MediaStream([picture, ...(this.mix?.stream.getAudioTracks() ?? [])]),
      },
      ...[...this.sources.values()].map((source) => ({
        info: { id: source.info.id, kind: "audio" as const, label: source.info.label },
        stream: source.output.stream,
      })),
    ];
    const wallStart = Date.now();
    this.clock.start(performance.now(), wallStart);
    const clock = this.clock.snapshot();

    const ownership = await takeSessionOwnership(sessionId);
    if (!ownership) throw new Error("This recording is already being handled in another tab");
    this.ownership = ownership;
    this.disposed = false;
    this.disposal = null;
    this.pipeline?.dispose();
    this.pipeline = null;
    this.answeredLocally.clear();
    try {
      await saveRecording({
        sessionId,
        title: details.title,
        startedAt: wallStart,
        ...(clock ? { clock, clockRevision: this.clock.clockRevision() } : {}),
        tracks: tracks.map((track) => track.info),
        details: {
          title: details.title,
          brief: details.brief,
          language: details.language,
          surface: screen.surface,
          spokenQuestions: details.spokenQuestions,
        },
        state: "recording",
        durationMs: 0,
        updatedAt: Date.now(),
        activeTabId: TAB_ID,
        heartbeatAt: Date.now(),
        lastSeq: {},
        lastError: null,
        progress: null,
        backupFailures: 0,
        sessionCreated: false,
        ownerId: readCachedViewer()?.userId ?? null,
      } satisfies LocalRecording);
      // Durable before capture starts; session sync is attempted in the background.
      await enqueueOutbox({
        sessionId,
        kind: "session.create",
        idempotencyKey: sessionId,
        payload: {
          title: details.title,
          brief: details.brief,
          language: details.language,
          surface: screen.surface,
        },
      });
    } catch (error) {
      await clearOutbox(sessionId).catch(() => undefined);
      await clearRecording(sessionId).catch(() => undefined);
      await ownership.release().catch(() => undefined);
      this.ownership = null;
      throw error;
    }
    notifyTabs({ type: "changed", sessionId });
    void requestOutboxFlush();
    void this.persistClock(sessionId);

    try {
      this.language = details.language;
      if (details.language === OTHER_LANGUAGE) this.detector = null;
      else this.detector = new SpeechDetector(audio.sampleRate);
      this.startWatching(picture);
      this.recorders = tracks.map((track) => this.record(sessionId, track.info, track.stream));
      this.recorders.forEach((recorder) => recorder.start(PIECE_MS));
    } catch (error) {
      for (const recorder of this.recorders) {
        try {
          if (recorder.state !== "inactive") recorder.stop();
        } catch {
          // Already unusable.
        }
      }
      this.recorders = [];
      this.release();
      await this.releaseOwnership();
      await updateRecording(sessionId, (current) => ({
        ...current,
        state: "failed",
        lastError: messageOf(error),
      })).catch(() => undefined);
      notifyTabs({ type: "changed", sessionId });
      throw error;
    }
    this.set({
      phase: "recording",
      sessionId,
      spokenQuestions: details.spokenQuestions,
      storageError: null,
      storageKind: null,
      backupWarning: null,
      problem: null,
      voiceAnswers: this.voiceReady(),
      answerCheck: null,
      lastVoiceAnswer: null,
    });
    if (typeof window !== "undefined" && !this.answerFlushedListener) {
      this.answerFlushedListener = (event: Event) => {
        const detail = (event as CustomEvent<{ sessionId?: string }>).detail;
        if (detail?.sessionId === this.state.sessionId) this.getPipeline().resume();
      };
      window.addEventListener(ANSWER_FLUSHED_EVENT, this.answerFlushedListener);
    }
    this.command({ type: "watch", on: true });
    void this.keepAwake();
  }

  pause(): void {
    if (this.state.phase !== "recording") return;
    void this.finishSpeech();
    this.clock.pause(performance.now(), Date.now());
    if (this.state.sessionId) void this.persistClock(this.state.sessionId);
    this.recorders.forEach((recorder) => recorder.pause());
    this.command({ type: "watch", on: false });
    this.set({ phase: "paused", answerCheck: null });
    this.markRecordingState("paused");
  }

  resume(): void {
    if (this.state.phase !== "paused") return;
    this.recorders.forEach((recorder) => recorder.resume());
    this.clock.resume(performance.now(), Date.now());
    if (this.state.sessionId) void this.persistClock(this.state.sessionId);
    this.command({ type: "watch", on: true });
    this.set({ phase: "recording" });
    this.markRecordingState("recording");
  }

  async mark(): Promise<void> {
    const { sessionId } = this.state;
    if (!sessionId || !this.isActive()) return;
    const atMs = Math.round(this.position());
    this.set({ marks: this.state.marks + 1 });
    try {
      await enqueueOutbox({
        sessionId,
        kind: "marker.add",
        idempotencyKey: newId(),
        payload: { atMs },
      });
    } catch (error) {
      this.set({ marks: this.state.marks - 1 });
      throw error;
    }
    notifyTabs({ type: "changed", sessionId });
    void requestOutboxFlush();
  }

  async answer(questionId: string, verdict: "yes" | "no" | "skipped"): Promise<void> {
    const current = this.state.questions;
    const index = current.findIndex((question) => question.id === questionId);
    const questionSessionId =
      this.state.sessionId ?? (index >= 0 ? current[index]?.session_id : undefined);
    if (!questionSessionId) throw new Error("No recording is active");
    this.answeredLocally.add(questionId);
    this.set({
      questions: current.filter((question) => question.id !== questionId),
      ...(this.state.answerCheck?.questionId === questionId ? { answerCheck: null } : {}),
      ...(this.state.lastVoiceAnswer?.questionId === questionId ? { lastVoiceAnswer: null } : {}),
    });
    try {
      await enqueueOutbox({
        sessionId: questionSessionId,
        kind: "question.answer",
        idempotencyKey: newId(),
        payload: { questionId, verdict },
      });
    } catch (error) {
      this.answeredLocally.delete(questionId);
      if (index >= 0) {
        const restored = [...this.state.questions];
        restored.splice(Math.min(index, restored.length), 0, current[index]!);
        this.set({ questions: restored });
      }
      throw error;
    }
    notifyTabs({ type: "changed", sessionId: questionSessionId });
    void requestOutboxFlush()
      .then(() => this.getPipeline().resume())
      .catch((error: unknown) => console.error("Queued answer could not be flushed", error));
  }

  stop(reason?: "user" | "quota" | "storage"): Promise<void> {
    const { sessionId } = this.state;
    if (!sessionId || !this.isActive() || this.stopping) {
      return this.stopTask ?? Promise.resolve();
    }
    this.stopping = true;
    const task = this.performStop(sessionId, reason);
    this.stopTask = task;
    return task.finally(() => {
      if (this.stopTask === task) this.stopTask = null;
    });
  }

  private async performStop(
    sessionId: string,
    reason?: "user" | "quota" | "storage",
  ): Promise<void> {
    const initialStorageKind: "quota" | "storage" | null =
      this.quotaFailed || reason === "quota" ? "quota" : reason === "storage" ? "storage" : null;
    const storageFailure = initialStorageKind !== null;
    const lastWords = this.state.phase === "recording" ? this.finishSpeech() : null;
    this.clock.stop(performance.now(), Date.now());
    const duration = this.position();
    this.command({ type: "watch", on: false });
    if (!storageFailure) {
      this.set({ phase: "saving", progress: { label: "Finishing the recording", fraction: 0 } });
    } else {
      this.set({ progress: { label: "Stopping the recording", fraction: 0 } });
    }
    // Persist the stopped clock before slow recorder/finalise/status work so
    // events arriving around stop get the final clock boundaries.
    await this.persistClock(sessionId);
    await lastWords;
    await Promise.all(
      this.recorders.map(
        (recorder) =>
          new Promise<void>((resolve) => {
            if (recorder.state === "inactive") return resolve();
            recorder.addEventListener("stop", () => resolve(), { once: true });
            recorder.stop();
          }),
      ),
    );
    this.release();
    await this.writes;
    // A write may have failed while stopping; recompute the final kind instead of
    // trusting the kind captured before the final flush.
    const storageKind: "quota" | "storage" | null =
      this.quotaFailed || reason === "quota"
        ? "quota"
        : reason === "storage" || this.writeFailed
          ? "storage"
          : null;
    const failedStorage = storageKind !== null;
    await this.persistRecording(
      failedStorage ? (storageKind === "quota" ? "quota-error" : "failed") : "stopping",
      Math.round(duration),
      failedStorage ? this.state.storageError : null,
    );
    const local = await getRecording(sessionId).catch(() => undefined);
    if (local?.sessionCreated !== false) {
      try {
        await setSessionStatus({
          data: { sessionId, status: "processing", durationMs: Math.round(duration) },
        });
      } catch (error) {
        console.error("Could not update the session", error);
        if (isUnauthorizedError(error)) notifyAuthExpired();
      }
    }
    if (failedStorage) {
      const quota = storageKind === "quota";
      this.set({
        phase: "storage-full",
        storageKind: storageKind ?? "storage",
        progress: null,
        storageError:
          this.state.storageError ??
          (quota
            ? "This browser ran out of space. The recording was stopped and what was saved is kept."
            : "A piece of the recording could not be saved. The recording was stopped and what was saved is kept."),
      });
      notifyTabs({ type: "changed", sessionId });
      return;
    }
    await this.save();
  }

  /**
   * Best-effort persistence of the wall-clock alignment (local IndexedDB and
   * server), serialized in call order; each write carries its monotonic
   * revision so the server ignores any stale overwrite.
   */
  private persistClock(sessionId: string): Promise<void> {
    const clock = this.clock.snapshot();
    const revision = this.clock.clockRevision();
    if (!clock) return Promise.resolve();
    this.clockWrites = this.clockWrites.then(async () => {
      await Promise.all([
        updateRecordingClock(sessionId, clock, revision).catch((error: unknown) =>
          console.error("Could not store the recording clock locally", error),
        ),
        saveSessionClock({ data: { sessionId, clock, revision } }).catch((error: unknown) =>
          console.error("Could not save the recording clock", error),
        ),
      ]);
    });
    return this.clockWrites;
  }

  /** Stores the recording; can be called again when an earlier attempt failed. */
  save(): Promise<void> {
    const { sessionId } = this.state;
    if (!sessionId || this.saving) return this.saveTask ?? Promise.resolve();
    this.saving = true;
    this.set({
      phase: "saving",
      progress: { label: "Looking for the recording", fraction: 0 },
      storageError: null,
      storageKind: null,
    });
    const task = this.performSave(sessionId);
    this.saveTask = task;
    return task.finally(() => {
      if (this.saveTask === task) this.saveTask = null;
      this.saving = false;
    });
  }

  private async performSave(sessionId: string): Promise<void> {
    this.markRecordingState("uploading");
    notifyTabs({ type: "changed", sessionId });
    try {
      await this.backups;
      // Ordering: session.create must be acknowledged before finalise/TUS upload.
      const created = await ensureSessionCreated(sessionId, { force: true });
      if (created.status !== "created") {
        throw new Error(created.error ?? "The session could not be created yet");
      }
      await finaliseRecording(sessionId, (progress) => this.set({ progress }));
    } catch (error) {
      console.error("Saving the recording failed", error);
      const message = messageOf(error);
      const auth = isUnauthorizedError(error) || /^sign in again.*$/i.test(message.trim());
      if (auth) notifyAuthExpired();
      const local = await getRecording(sessionId).catch(() => undefined);
      // Preserve a quota stop across manual retries instead of turning it into a generic failure.
      const quota = !auth && (this.quotaFailed || local?.state === "quota-error");
      const quotaMessage =
        this.state.storageError ??
        "This browser ran out of space, so the recording stopped safely. Free up space, then try again.";
      if (quota) {
        await this.persistRecording("quota-error", undefined, quotaMessage);
        this.set({
          phase: "storage-full",
          storageKind: "quota",
          storageError: quotaMessage,
          progress: null,
        });
      } else {
        await this.persistRecording("failed", undefined, auth ? "Sign in again to sync." : message);
        this.set({
          phase: "save-failed",
          storageKind: null,
          storageError: auth ? "Sign in again to sync." : null,
          progress: null,
        });
      }
      notifyTabs({ type: "changed", sessionId });
      return;
    }
    // The server now has the finished recording; others may resume the remaining AI checks.
    await this.releaseOwnership();
    notifyTabs({ type: "changed", sessionId });
    // From here on the recording is safe; the review offers whatever could not be finished.
    await this.finishChecks(sessionId).catch((error: unknown) =>
      console.error("The AI checks could not be finished", error),
    );
    this.set({ phase: "saved", storageError: null, storageKind: null });
  }

  private async finishChecks(sessionId: string) {
    this.set({ progress: { label: "Finishing the AI checks", fraction: 1 } });
    const pipeline = this.pipeline;
    if (pipeline) await pipeline.finish();
    const outcome = await finishWaitingJobs(sessionId, undefined, this.hooks);
    const permanent = (outcome.permanent ?? 0) > 0;
    if (outcome.left > 0 && ((outcome.retryable ?? 0) > 0 || !permanent)) {
      if (outcome.problem) this.set({ problem: outcome.problem });
      return;
    }
    if (permanent) this.set({ problem: "permanent" });
    this.set({ progress: { label: "Writing the summary", fraction: 1 } });
    const clientKey = await getOrCreateSummaryKey(sessionId);
    let result: Awaited<ReturnType<typeof summarise>>;
    try {
      result = await summarise({ data: { sessionId, clientKey } });
    } catch (error) {
      if (isUnauthorizedError(error)) {
        notifyAuthExpired();
        this.set({ problem: "auth" });
        return;
      }
      throw error;
    }
    if (result.ok) await clearSummaryKey(sessionId).catch(() => undefined);
    else if (result.problem === "auth") {
      notifyAuthExpired();
      this.set({ problem: "auth" });
    } else if (result.problem === "permanent") {
      this.set({ problem: result.problem });
      console.error("The summary could not be written", result.detail ?? "");
    }
  }

  isActive(): boolean {
    return this.state.phase === "recording" || this.state.phase === "paused";
  }

  /** Lets go of the screen, microphones and background work. */
  release(): void {
    this.state.screen?.stream.getTracks().forEach((track) => track.stop());
    [...this.sources.keys()].forEach((id) => this.disconnect(id));
    this.detector = null;
    this.language = null;
    this.worker?.terminate();
    this.worker = null;
    this.watched?.stop();
    this.watched = null;
    this.grabs.forEach((resolve) => resolve({ full: null, history: [] }));
    this.grabs.clear();
    void this.audio?.close();
    this.audio = null;
    this.mix = null;
    void this.wakeLock?.release();
    this.wakeLock = null;
    this.set({
      screen: null,
      voiceAnswers: false,
      readingQuestion: false,
      answerCheck: null,
      lastVoiceAnswer: null,
    });
  }

  /**
   * Page unmount/close: stops recorders and waits for their final data/writes before
   * releasing devices and the session lease, so no piece is lost or left behind.
   * Local data is kept for automatic recovery.
   */
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    const sessionId = this.state.sessionId;
    const active = this.isActive();
    if (typeof window !== "undefined" && this.answerFlushedListener) {
      window.removeEventListener(ANSWER_FLUSHED_EVENT, this.answerFlushedListener);
      this.answerFlushedListener = null;
    }
    this.disposal = (async () => {
      this.pipeline?.dispose();
      this.pipeline = null;
      if (active && sessionId) {
        this.stopping = true;
        this.command({ type: "watch", on: false });
        this.clock.pause(performance.now());
        const duration = this.position();
        await Promise.all(
          this.recorders.map(
            (recorder) =>
              new Promise<void>((resolve) => {
                if (recorder.state === "inactive") return resolve();
                recorder.addEventListener("stop", () => resolve(), { once: true });
                try {
                  recorder.stop();
                } catch {
                  resolve();
                }
              }),
          ),
        );
        this.release();
        await this.writes.catch(() => undefined);
        await this.persistRecording(
          this.quotaFailed ? "quota-error" : this.writeFailed ? "failed" : "stopped",
          Math.round(duration),
          this.quotaFailed || this.writeFailed ? this.state.storageError : null,
        );
      } else {
        // Wait for an in-progress stop/save before releasing ownership or rescanning,
        // so TUS/finalise or a recovery scan never runs concurrently.
        const pending = this.stopTask ?? this.saveTask;
        if (pending) await pending.catch(() => undefined);
        this.release();
      }
      const saving = this.saveTask;
      if (saving) await saving.catch(() => undefined);
      await this.releaseOwnership();
      if (sessionId) {
        notifyTabs({ type: "changed", sessionId });
        await scanPending("visible").catch((error: unknown) =>
          console.error("Pending work could not be checked", error),
        );
      }
    })();
    return this.disposal;
  }

  private async releaseOwnership(): Promise<void> {
    const ownership = this.ownership;
    this.ownership = null;
    if (ownership) await ownership.release().catch(() => undefined);
  }

  private markRecordingState(state: LocalRecordingState) {
    const { sessionId } = this.state;
    if (!sessionId) return;
    void updateRecording(sessionId, (current) => ({ ...current, state })).catch(() => undefined);
  }

  private async persistRecording(
    state: LocalRecordingState,
    durationMs?: number,
    lastError?: string | null,
  ): Promise<void> {
    const { sessionId } = this.state;
    if (!sessionId) return;
    const duration = durationMs ?? Math.round(this.position());
    try {
      await updateRecording(sessionId, (current) => ({
        ...current,
        state,
        durationMs: duration,
        lastError: lastError ?? null,
        progress: state === "quota-error" || state === "failed" ? null : current.progress,
      }));
    } catch (error) {
      console.error("Could not store the recording state", error);
    }
  }

  private set(change: Partial<RecorderState>) {
    this.state = { ...this.state, ...change };
    this.listeners.forEach((listener) => listener());
  }

  private async context(): Promise<AudioContext> {
    if (!this.audio) {
      this.audio = new AudioContext({ sampleRate: 48_000 });
      this.mix = this.audio.createMediaStreamDestination();
    }
    if (this.audio.state === "suspended") await this.audio.resume();
    return this.audio;
  }

  private async connect(id: string, label: string, role: SourceState["role"], stream: MediaStream) {
    const audio = await this.context();
    this.disconnect(id);
    const gain = audio.createGain();
    const analyser = audio.createAnalyser();
    const output = audio.createMediaStreamDestination();
    audio.createMediaStreamSource(stream).connect(gain);
    gain.connect(analyser);
    gain.connect(output);
    if (this.mix) gain.connect(this.mix);
    this.sources.set(id, { info: { id, label, role, on: true }, stream, gain, analyser, output });
    this.publishSources();
  }

  private disconnect(id: string) {
    const source = this.sources.get(id);
    if (!source) return;
    source.gain.disconnect();
    source.stream.getTracks().forEach((track) => track.stop());
    this.sources.delete(id);
    this.publishSources();
  }

  private publishSources() {
    this.set({
      sources: [...this.sources.values()].map((source) => source.info),
      voiceAnswers: this.voiceReady(),
    });
  }

  private record(sessionId: string, info: TrackInfo, stream: MediaStream): MediaRecorder {
    const video = info.kind === "video";
    const mimeType = video
      ? (["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus"].find((type) =>
          MediaRecorder.isTypeSupported(type),
        ) ?? "video/webm")
      : "audio/webm;codecs=opus";
    const recorder = new MediaRecorder(stream, {
      mimeType,
      ...(video
        ? { videoBitsPerSecond: VIDEO_BITS_PER_SECOND, videoKeyFrameIntervalDuration: 3000 }
        : { audioBitsPerSecond: 96_000 }),
    });
    let seq = 0;
    recorder.addEventListener("dataavailable", ({ data }) => {
      if (data.size === 0) return;
      const piece = { sessionId, track: info.id, seq: seq++, data };
      this.writes = this.writes.then(async () => {
        try {
          await savePiece(piece);
          await updateRecording(sessionId, (current) => ({
            ...current,
            lastSeq: {
              ...current.lastSeq,
              [info.id]: Math.max(current.lastSeq[info.id] ?? -1, piece.seq),
            },
          })).catch(() => undefined);
        } catch (error) {
          console.error("Could not save a piece", error);
          this.onPieceFailure(error);
        }
      });
      if (!video) return;
      if (this.position() >= LIMIT_MS && !this.stopping && !this.writeFailed) {
        void this.stop();
      }
      const path = `${sessionId}/parts/${String(piece.seq).padStart(6, "0")}.webm`;
      this.backups = this.backups.then(() => this.backupPart(sessionId, path, data));
    });
    return recorder;
  }

  private onPieceFailure(error: unknown) {
    if (this.writeFailed) return;
    this.writeFailed = true;
    const quota = isQuotaExceededError(error);
    this.quotaFailed = quota;
    const message = quota
      ? "This browser is out of storage space. The recording was stopped and what was saved is kept in this browser."
      : "A piece of the recording could not be saved. The recording was stopped and what was saved is kept in this browser.";
    this.set({ storageError: message });
    this.onWriteProblem(message);
    if (this.isActive()) void this.stop(quota ? "quota" : "storage");
  }

  private reportBackupFailure() {
    this.backupFailures++;
    const { sessionId } = this.state;
    if (!sessionId) return;
    void updateRecording(sessionId, (current) => ({
      ...current,
      backupFailures: this.backupFailures,
    })).catch(() => undefined);
    if (this.state.backupWarning) return;
    const warning =
      "A backup copy of part of the recording could not be sent. The recording stays safe in this browser.";
    this.set({ backupWarning: warning });
  }

  private async backupPart(sessionId: string, path: string, data: Blob): Promise<void> {
    // Quietly wait for session.create: the local pieces stay the source of truth.
    const local = await getRecording(sessionId).catch(() => undefined);
    if (local?.sessionCreated === false) return;
    const attempts = this.backupUnavailable ? 1 : BACKUP_RETRY_DELAYS.length + 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const response = await fetch(`/api/files/${path}`, {
          method: "PUT",
          credentials: "same-origin",
          body: data,
        });
        if (response.ok) {
          this.backupUnavailable = false;
          return;
        }
        console.warn("Backup of a piece failed", response.status);
        if (response.status === 401 || response.status === 403) {
          notifyAuthExpired();
          this.backupUnavailable = true;
          this.set({
            backupWarning:
              "Sign in again to sync the backup copy. The recording stays safe in this browser.",
          });
          return;
        }
        const permanent =
          response.status >= 400 &&
          response.status < 500 &&
          response.status !== 408 &&
          response.status !== 429;
        if (permanent) {
          this.reportBackupFailure();
          return;
        }
      } catch (error) {
        console.warn("Backup of a piece failed", error);
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
          this.reportBackupFailure();
          return;
        }
      }
      if (attempt < attempts - 1 && !this.backupUnavailable) {
        await delay(BACKUP_RETRY_DELAYS[Math.min(attempt, BACKUP_RETRY_DELAYS.length - 1)]!);
      }
    }
    this.backupUnavailable = true;
    this.reportBackupFailure();
  }

  private command(command: FrameCommand, transfer: Transferable[] = []) {
    this.worker?.postMessage(command, transfer);
  }

  private startWatching(picture: MediaStreamVideoTrack) {
    this.worker = new Worker(new URL("./frame-worker.ts", import.meta.url), { type: "module" });
    this.worker.addEventListener("message", ({ data }: MessageEvent<FrameMessage>) => {
      if (data.type === "grabbed") {
        this.grabs.get(data.id)?.({ full: data.full, history: data.history });
        this.grabs.delete(data.id);
        return;
      }
      const { sessionId } = this.state;
      if (!sessionId || this.state.phase !== "recording") return this.command({ type: "next" });
      void this.getPipeline()
        .add({
          sessionId,
          kind: "picture",
          atMs: this.position(),
          full: data.full,
          crop: data.crop,
          cropRegion: data.cropRegion,
          history: data.history,
        })
        .finally(() => this.command({ type: "next" }));
    });
    this.watched = picture.clone();
    const { readable } = new MediaStreamTrackProcessor({ track: this.watched });
    this.command({ type: "start", readable }, [readable]);
  }

  private grab(): Promise<{ full: Blob | null; history: HistoryFrame[] }> {
    if (!this.worker) return Promise.resolve({ full: null, history: [] });
    const id = ++this.grabId;
    return new Promise((resolve) => {
      this.grabs.set(id, resolve);
      this.command({ type: "grab", id });
    });
  }

  private async listen() {
    const voice = this.sources.get("voice");
    const audio = await this.context();
    if (!voice) return;
    await audio.audioWorklet.addModule("/pcm-tap.js");
    const tap = new AudioWorkletNode(audio, "pcm-tap", { numberOfOutputs: 0 });
    voice.gain.connect(tap);
    tap.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
      if (this.state.phase !== "recording" || this.playingQuestion) return;
      const clip = this.detector?.push(data);
      if (clip) void this.heard(clip);
    };
  }

  private async finishSpeech() {
    const clip = this.detector?.flush();
    if (clip) await this.heard(clip);
  }

  /** Resolves once the clip is handed over, not when it has been checked. */
  private async heard(clip: SpeechClip) {
    const { sessionId } = this.state;
    if (!sessionId) return;
    const now = this.position();
    const at = (ago: number) => Math.max(0, Math.round(now - ago));
    const answerQuestionId = this.state.voiceAnswers ? this.state.questions[0]?.id : undefined;
    const last = this.state.lastVoiceAnswer;
    const reviseQuestionId =
      this.state.voiceAnswers &&
      last &&
      last.questionId !== answerQuestionId &&
      Date.now() - last.at <= VOICE_CORRECTION_WINDOW_MS
        ? last.questionId
        : undefined;
    if (answerQuestionId) this.setAnswerCheck(answerQuestionId, "checking");
    const { full, history } = await this.grab();
    void this.getPipeline().add({
      sessionId,
      kind: "speech",
      startMs: at(clip.startedAgoMs),
      endMs: at(clip.endedAgoMs),
      audio: toWav(clip.samples),
      full,
      history,
      transcribed: false,
      ...(answerQuestionId ? { answerQuestionId } : {}),
      ...(reviseQuestionId ? { reviseQuestionId } : {}),
    });
  }

  private async refresh() {
    const { sessionId } = this.state;
    if (!sessionId) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    try {
      const { issues, questions } = await getLiveState({ data: { sessionId } });
      const pending = await pendingAnsweredQuestionIds(sessionId).catch(() => new Set<string>());
      const visible = questions.filter(
        (question) => !pending.has(question.id) && !this.answeredLocally.has(question.id),
      );
      const current = this.state.answerCheck;
      const answerCheck = current && current.questionId === visible[0]?.id ? current : null;
      const lastAnswer = this.state.lastVoiceAnswer;
      const lastVoiceAnswer =
        lastAnswer && visible.some((question) => question.id === lastAnswer.questionId)
          ? null
          : lastAnswer;
      this.set({ issues, questions: visible, answerCheck, lastVoiceAnswer });
      void this.askAloud();
    } catch (error) {
      console.error("Could not refresh the live issues", error);
      if (isUnauthorizedError(error)) notifyAuthExpired();
    }
  }

  private async askAloud() {
    const question = this.state.questions.find((item) => !this.asked.has(item.id));
    if (!question || this.asking || !this.state.spokenQuestions || !this.isActive()) return;
    this.asking = true;
    this.asked.add(question.id);
    try {
      const result = await speakQuestion({ data: { questionId: question.id } });
      if (!result.ok) {
        if (result.problem === "auth") notifyAuthExpired();
        return;
      }
      await this.quietMoment();
      const stillOpen = this.state.questions.some((item) => item.id === question.id);
      if (!stillOpen || !this.isActive()) return;
      const player = new Audio(`data:audio/wav;base64,${result.audio}`);
      this.playingQuestion = true;
      this.set({ readingQuestion: true });
      await player.play();
      await new Promise((resolve) => {
        player.onended = player.onerror = resolve;
      });
    } catch (error) {
      console.error("Could not read the question aloud", error);
      if (isUnauthorizedError(error)) notifyAuthExpired();
    } finally {
      this.playingQuestion = false;
      this.asking = false;
      this.set({ readingQuestion: false });
    }
  }

  /** Waits until the tester stops talking, for at most 15 seconds. */
  private async quietMoment() {
    const deadline = performance.now() + 15_000;
    while (this.detector?.hearing && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  private async keepAwake() {
    try {
      this.wakeLock = await navigator.wakeLock.request("screen");
    } catch {
      this.wakeLock = null;
    }
  }
}
