import { answerQuestion, speakQuestion, summarise, type AiProblem } from "../ai.functions";
import { OTHER_LANGUAGE, type Issue, type Question } from "../domain";
import { saveSessionClock } from "../log.functions";
import { addMarker, createSession, getLiveState, setSessionStatus } from "../session.functions";
import { AiPipeline, finishWaitingJobs, type AiPipelineHooks } from "./ai-pipeline";
import { RecordingClock } from "./clock";
import { finaliseRecording, type FinaliseProgress } from "./finalise";
import type { FrameCommand, FrameMessage } from "./frame-worker";
import { savePiece, saveRecording, updateRecordingClock, type TrackInfo } from "./local-store";
import { SpeechDetector, toWav, type SpeechClip } from "./speech";
import { deviceTrackId } from "./track-id";
import type { VoiceVerdict } from "./voice-answer";

export const WARNING_AT_MS = 55 * 60_000;
export const LIMIT_MS = 60 * 60_000;
export const VOICE_CORRECTION_WINDOW_MS = 20_000;
const PIECE_MS = 5000;
const VIDEO_BITS_PER_SECOND = 2_500_000;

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

export type Phase = "setup" | "recording" | "paused" | "saving" | "saved" | "save-failed";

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
  private worker: Worker | null = null;
  private grabs = new Map<number, (full: Blob | null) => void>();
  private grabId = 0;
  private detector: SpeechDetector | null = null;
  private language: string | null = null;
  private watched: MediaStreamVideoTrack | null = null;
  private playingQuestion = false;
  private asking = false;
  private readonly asked = new Set<string>();
  private wakeLock: WakeLockSentinel | null = null;
  private pipeline: AiPipeline;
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
    this.pipeline = new AiPipeline(
      () => {
        if (this.state.answerCheck?.status === "checking") this.set({ answerCheck: null });
        void this.refresh();
      },
      (problem) => this.set({ problem, ...(problem ? { answerCheck: null } : {}) }),
      this.hooks,
    );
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
    const session = await createSession({
      data: {
        title: details.title,
        brief: details.brief,
        language: details.language,
        surface: screen.surface,
      },
    });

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
    await saveRecording({
      sessionId: session.id,
      title: details.title,
      startedAt: wallStart,
      ...(clock ? { clock, clockRevision: this.clock.clockRevision() } : {}),
      tracks: tracks.map((track) => track.info),
    });
    void this.persistClock(session.id);

    this.language = details.language;
    if (details.language === OTHER_LANGUAGE) this.detector = null;
    else this.detector = new SpeechDetector(audio.sampleRate);
    this.startWatching(picture);
    this.recorders = tracks.map((track) => this.record(session.id, track.info, track.stream));
    this.recorders.forEach((recorder) => recorder.start(PIECE_MS));
    this.set({
      phase: "recording",
      sessionId: session.id,
      spokenQuestions: details.spokenQuestions,
      voiceAnswers: this.voiceReady(),
      answerCheck: null,
      lastVoiceAnswer: null,
    });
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
  }

  resume(): void {
    if (this.state.phase !== "paused") return;
    this.recorders.forEach((recorder) => recorder.resume());
    this.clock.resume(performance.now(), Date.now());
    if (this.state.sessionId) void this.persistClock(this.state.sessionId);
    this.command({ type: "watch", on: true });
    this.set({ phase: "recording" });
  }

  async mark(): Promise<void> {
    const { sessionId } = this.state;
    if (!sessionId || !this.isActive()) return;
    this.set({ marks: this.state.marks + 1 });
    try {
      await addMarker({ data: { sessionId, atMs: Math.round(this.position()) } });
    } catch (error) {
      this.set({ marks: this.state.marks - 1 });
      throw error;
    }
  }

  async answer(questionId: string, verdict: "yes" | "no" | "skipped"): Promise<void> {
    await answerQuestion({ data: { questionId, verdict } });
    this.set({
      ...(this.state.answerCheck?.questionId === questionId ? { answerCheck: null } : {}),
      ...(this.state.lastVoiceAnswer?.questionId === questionId ? { lastVoiceAnswer: null } : {}),
    });
    await this.refresh();
  }

  async stop(): Promise<void> {
    const { sessionId } = this.state;
    if (!sessionId || !this.isActive()) return;
    const lastWords = this.state.phase === "recording" ? this.finishSpeech() : null;
    this.clock.stop(performance.now(), Date.now());
    const duration = this.position();
    this.command({ type: "watch", on: false });
    this.set({ phase: "saving", progress: { label: "Finishing the recording", fraction: 0 } });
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
    try {
      await setSessionStatus({
        data: { sessionId, status: "processing", durationMs: Math.round(duration) },
      });
    } catch (error) {
      console.error("Could not update the session", error);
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
  async save(): Promise<void> {
    const { sessionId } = this.state;
    if (!sessionId) return;
    this.set({ phase: "saving" });
    try {
      await this.backups;
      await finaliseRecording(sessionId, (progress) => this.set({ progress }));
    } catch (error) {
      console.error("Saving the recording failed", error);
      this.set({ phase: "save-failed", progress: null });
      return;
    }
    // From here on the recording is safe; the review offers whatever could not be finished.
    await this.finishChecks(sessionId).catch((error: unknown) =>
      console.error("The AI checks could not be finished", error),
    );
    this.set({ phase: "saved" });
  }

  private async finishChecks(sessionId: string) {
    this.set({ progress: { label: "Finishing the AI checks", fraction: 1 } });
    await this.pipeline.finish();
    const { left } = await finishWaitingJobs(sessionId, undefined, this.hooks);
    if (left > 0) return;
    this.set({ progress: { label: "Writing the summary", fraction: 1 } });
    await summarise({ data: { sessionId } });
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
    this.grabs.forEach((resolve) => resolve(null));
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
      this.writes = this.writes.then(() =>
        savePiece(piece).catch((error: unknown) => {
          console.error("Could not save a piece", error);
          if (this.writeFailed) return;
          this.writeFailed = true;
          this.onWriteProblem(
            "This browser is running out of space. Stop soon to keep what you have so far.",
          );
        }),
      );
      if (!video) return;
      if (this.position() >= LIMIT_MS) void this.stop();
      const path = `${sessionId}/parts/${String(piece.seq).padStart(6, "0")}.webm`;
      this.backups = this.backups.then(async () => {
        try {
          const response = await fetch(`/api/files/${path}`, {
            method: "PUT",
            credentials: "same-origin",
            body: data,
          });
          if (!response.ok) console.warn("Backup of a piece failed", response.status);
        } catch (error) {
          console.warn("Backup of a piece failed", error);
        }
      });
    });
    return recorder;
  }

  private command(command: FrameCommand, transfer: Transferable[] = []) {
    this.worker?.postMessage(command, transfer);
  }

  private startWatching(picture: MediaStreamVideoTrack) {
    this.worker = new Worker(new URL("./frame-worker.ts", import.meta.url), { type: "module" });
    this.worker.addEventListener("message", ({ data }: MessageEvent<FrameMessage>) => {
      if (data.type === "grabbed") {
        this.grabs.get(data.id)?.(data.full);
        this.grabs.delete(data.id);
        return;
      }
      const { sessionId } = this.state;
      if (!sessionId || this.state.phase !== "recording") return this.command({ type: "next" });
      void this.pipeline
        .add({
          sessionId,
          kind: "picture",
          atMs: this.position(),
          full: data.full,
          crop: data.crop,
          cropRegion: data.cropRegion,
        })
        .finally(() => this.command({ type: "next" }));
    });
    this.watched = picture.clone();
    const { readable } = new MediaStreamTrackProcessor({ track: this.watched });
    this.command({ type: "start", readable }, [readable]);
  }

  private grab(): Promise<Blob | null> {
    if (!this.worker) return Promise.resolve(null);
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
    const full = await this.grab();
    void this.pipeline.add({
      sessionId,
      kind: "speech",
      startMs: at(clip.startedAgoMs),
      endMs: at(clip.endedAgoMs),
      audio: toWav(clip.samples),
      full,
      transcribed: false,
      ...(answerQuestionId ? { answerQuestionId } : {}),
      ...(reviseQuestionId ? { reviseQuestionId } : {}),
    });
  }

  private async refresh() {
    const { sessionId } = this.state;
    if (!sessionId) return;
    try {
      const { issues, questions } = await getLiveState({ data: { sessionId } });
      const current = this.state.answerCheck;
      const answerCheck = current && current.questionId === questions[0]?.id ? current : null;
      const lastAnswer = this.state.lastVoiceAnswer;
      const lastVoiceAnswer =
        lastAnswer && questions.some((question) => question.id === lastAnswer.questionId)
          ? null
          : lastAnswer;
      this.set({ issues, questions, answerCheck, lastVoiceAnswer });
      void this.askAloud();
    } catch (error) {
      console.error("Could not refresh the live issues", error);
    }
  }

  private async askAloud() {
    const question = this.state.questions.find((item) => !this.asked.has(item.id));
    if (!question || this.asking || !this.state.spokenQuestions || !this.isActive()) return;
    this.asking = true;
    this.asked.add(question.id);
    try {
      const result = await speakQuestion({ data: { questionId: question.id } });
      if (!result.ok) return;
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
