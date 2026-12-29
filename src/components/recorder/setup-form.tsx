import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Mic, MonitorUp } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { LANGUAGES, OTHER_LANGUAGE } from "@/lib/domain";
import type { RecorderController, RecorderState, SessionDetails } from "@/lib/recorder/controller";
import { LevelMeter } from "./level-meter";

const PREFERENCES_KEY = "snag-recorder";
/** Roughly an hour of recording, twice: the pieces and the finished file. */
const COMFORTABLE_SPACE = 2.6e9;

const SURFACES: Record<string, string> = {
  browser: "Browser tab",
  window: "App window",
  monitor: "Full screen",
};

function readPreferences(): { language: string; spoken: boolean; voice: string } {
  const fallback = { language: "en", spoken: false, voice: "" };
  try {
    return { ...fallback, ...JSON.parse(localStorage.getItem(PREFERENCES_KEY) ?? "{}") };
  } catch {
    return fallback;
  }
}

async function listInputs(): Promise<MediaDeviceInfo[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((device) => device.kind === "audioinput" && device.deviceId);
}

async function freeSpace(): Promise<number | null> {
  await navigator.storage?.persist?.();
  const { quota, usage } = (await navigator.storage?.estimate?.()) ?? {};
  return quota === undefined ? null : quota - (usage ?? 0);
}

export function SetupForm({
  controller,
  state,
  onStart,
  aiNotice,
  picture,
}: {
  controller: RecorderController;
  state: RecorderState;
  onStart: (details: SessionDetails) => Promise<void>;
  aiNotice: string | null;
  picture: ReactNode;
}) {
  const queryClient = useQueryClient();
  const [preferences] = useState(readPreferences);
  const [title, setTitle] = useState("");
  const [brief, setBrief] = useState("");
  const [language, setLanguage] = useState(preferences.language);
  const [spoken, setSpoken] = useState(preferences.spoken);
  const [voiceId, setVoiceId] = useState("");
  const [extras, setExtras] = useState<string[]>([]);
  const [starting, setStarting] = useState(false);
  const { data: inputs = [] } = useQuery({ queryKey: ["audio-inputs"], queryFn: listInputs });
  const { data: space } = useQuery({ queryKey: ["free-space"], queryFn: freeSpace });

  const voice = state.sources.find((source) => source.role === "voice");
  const app = state.sources.find((source) => source.role === "app");
  const canSpeak = LANGUAGES.some((item) => item.code === language && item.speaks);

  useEffect(() => {
    const update = () => void queryClient.invalidateQueries({ queryKey: ["audio-inputs"] });
    navigator.mediaDevices.addEventListener("devicechange", update);
    return () => navigator.mediaDevices.removeEventListener("devicechange", update);
  }, [queryClient]);

  async function pickMicrophone(deviceId: string) {
    try {
      // The microphone used last time may be unplugged, so fall back to the computer's default.
      const used = await controller.addInput(deviceId, "voice").then(
        () => deviceId,
        () => controller.addInput("", "voice").then(() => ""),
      );
      setVoiceId(used);
      await queryClient.invalidateQueries({ queryKey: ["audio-inputs"] });
    } catch (error) {
      console.error(error);
      toast.error("The microphone could not be used. Allow it in your browser and try again.");
    }
  }

  async function toggleExtra(device: MediaDeviceInfo, on: boolean) {
    try {
      if (on) await controller.addInput(device.deviceId, "input");
      else controller.removeInput(`input-${device.deviceId.slice(0, 12)}`);
      setExtras((current) =>
        on ? [...current, device.deviceId] : current.filter((id) => id !== device.deviceId),
      );
    } catch (error) {
      console.error(error);
      toast.error(`${device.label || "That input"} could not be used.`);
    }
  }

  async function chooseScreen() {
    try {
      await controller.chooseScreen();
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotAllowedError") return;
      console.error(error);
      toast.error("That couldn't be shared. Please choose something else.");
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setStarting(true);
    localStorage.setItem(PREFERENCES_KEY, JSON.stringify({ language, spoken, voice: voiceId }));
    await onStart({
      title: title.trim(),
      brief: brief.trim(),
      language,
      spokenQuestions: spoken && canSpeak,
    });
    setStarting(false);
  }

  const missing = [
    ...(state.screen ? [] : ["what to record"]),
    ...(title.trim() ? [] : ["a name"]),
  ];

  return (
    <form onSubmit={submit} className="space-y-10">
      <h1 className="text-3xl font-semibold tracking-tight">New recording</h1>
      <div className="grid gap-10 lg:grid-cols-2">
        <div className="space-y-6">
          <div className="space-y-2">
            <Label htmlFor="title">What are you testing?</Label>
            <Input
              id="title"
              value={title}
              maxLength={120}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="Checkout on the new web shop"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="brief">What should happen? (optional)</Label>
            <Textarea
              id="brief"
              rows={4}
              maxLength={2000}
              value={brief}
              onChange={(event) => setBrief(event.target.value)}
              placeholder="A guest can pay without an account. The banner is a placeholder, ignore it."
            />
            <p className="text-sm text-muted-foreground">
              Helps the AI tell a defect from something intended.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="language">You speak</Label>
            <Select value={language} onValueChange={setLanguage}>
              <SelectTrigger id="language">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {LANGUAGES.map((item) => (
                  <SelectItem key={item.code} value={item.code}>
                    {item.name}
                  </SelectItem>
                ))}
                <SelectItem value={OTHER_LANGUAGE}>Dutch or another language</SelectItem>
              </SelectContent>
            </Select>
            {language === OTHER_LANGUAGE && (
              <p className="text-sm">
                DeepSeek can't transcribe this language. Your voice is recorded, but what you say
                won't become issues. The picture is still checked.
              </p>
            )}
          </div>
          <div className="flex items-start justify-between gap-6">
            <div>
              <Label htmlFor="spoken">Read questions aloud</Label>
              <p className="mt-1 text-sm text-muted-foreground">
                {canSpeak
                  ? "Otherwise they appear as silent cards."
                  : "Not available in this language. Questions appear as silent cards."}
              </p>
            </div>
            <Switch
              id="spoken"
              checked={spoken && canSpeak}
              disabled={!canSpeak}
              onCheckedChange={setSpoken}
            />
          </div>
        </div>

        <div className="space-y-6">
          <section className="space-y-3" aria-label="Picture">
            {state.screen ? (
              picture
            ) : (
              <button
                type="button"
                onClick={chooseScreen}
                className="flex aspect-video w-full cursor-pointer flex-col items-center justify-center gap-3 rounded-lg bg-stage text-stage-foreground transition-colors hover:bg-stage/90 focus-visible:ring-3 focus-visible:ring-ring"
              >
                <MonitorUp className="size-8" />
                <span className="text-lg font-medium">Choose what to record</span>
                <span className="text-sm text-stage-foreground/70">
                  A browser tab, an app window or your full screen
                </span>
              </button>
            )}
            {state.screen && (
              <div className="flex items-center justify-between gap-4 text-sm">
                <span>{SURFACES[state.screen.surface] ?? "Shared picture"}</span>
                <Button type="button" variant="outline" size="sm" onClick={chooseScreen}>
                  Choose something else
                </Button>
              </div>
            )}
          </section>

          <section className="space-y-3" aria-label="Sound">
            {state.screen && !app && (
              <p className="rounded-md bg-secondary px-3 py-2 text-sm">
                The sound of what you test isn't included. To add it, choose again and switch on the
                sound option in your browser's window.
              </p>
            )}
            {app && (
              <SourceRow
                label="App sound"
                read={() => controller.level(app.id)}
                on={app.on}
                onChange={(on) => controller.toggleSource(app.id, on)}
              />
            )}
            {voice ? (
              <>
                <SourceRow
                  label="Your voice"
                  read={() => controller.level(voice.id)}
                  on={voice.on}
                  onChange={(on) => controller.toggleSource(voice.id, on)}
                />
                {inputs.length > 1 && (
                  <Select
                    value={
                      voiceId ||
                      (inputs.find((input) => input.label === voice.label)?.deviceId ?? "")
                    }
                    onValueChange={pickMicrophone}
                  >
                    <SelectTrigger aria-label="Microphone">
                      <SelectValue placeholder={voice.label} />
                    </SelectTrigger>
                    <SelectContent>
                      {inputs.map((input) => (
                        <SelectItem key={input.deviceId} value={input.deviceId}>
                          {input.label || "Microphone"}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </>
            ) : (
              <Button
                type="button"
                variant="outline"
                className="w-full"
                onClick={() => pickMicrophone(preferences.voice)}
              >
                <Mic /> Turn on your microphone
              </Button>
            )}
            {voice && inputs.length > 1 && (
              <fieldset className="space-y-2 pt-2">
                <legend className="mb-2 text-sm font-medium">Also record</legend>
                {inputs
                  .filter((input) => input.deviceId !== voiceId && input.label !== voice.label)
                  .map((input) => (
                    <Label
                      key={input.deviceId}
                      className="flex items-center gap-2.5 font-normal leading-snug"
                    >
                      <Checkbox
                        checked={extras.includes(input.deviceId)}
                        onCheckedChange={(on) => toggleExtra(input, on === true)}
                      />
                      {input.label || "Audio input"}
                    </Label>
                  ))}
              </fieldset>
            )}
          </section>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-t pt-6">
        <Button
          type="submit"
          size="lg"
          disabled={missing.length > 0 || starting}
          className="bg-record text-record-foreground hover:bg-record/90"
        >
          {starting ? "Starting…" : "Start recording"}
        </Button>
        <div className="space-y-1 text-sm text-muted-foreground">
          {missing.length > 0 && <p>Still needed: {missing.join(" and ")}.</p>}
          {!voice && <p>Your microphone is off, so spoken feedback won't be recorded.</p>}
          {typeof space === "number" && space < COMFORTABLE_SPACE && (
            <p>
              This browser has room for about {Math.max(1, Math.floor(space / 4e7))} minutes of
              recording.
            </p>
          )}
          {aiNotice && <p>{aiNotice}</p>}
          <p>Screenshots and speech go to DeepSeek, so keep confidential data off screen.</p>
        </div>
      </div>
    </form>
  );
}

function SourceRow({
  label,
  read,
  on,
  onChange,
}: {
  label: string;
  read: () => number;
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <div className="grid grid-cols-[6rem_minmax(0,1fr)_auto] items-center gap-4 text-sm">
      <span className="font-medium">{label}</span>
      <LevelMeter label={label} read={read} />
      <Switch aria-label={`Record ${label}`} checked={on} onCheckedChange={onChange} />
    </div>
  );
}
