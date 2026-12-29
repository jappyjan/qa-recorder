# QA recorder with live AI

A private website where you record an app, website or full desktop, talk through what you notice, and finish with a reviewed list of issues ready for GitHub or Linear.

## What you will be able to do

### 1. Start a session
- Name the session, and optionally describe what you are testing and what should happen. The AI uses this to judge what counts as a defect.
- Choose a microphone, plus any other audio input on your computer. Each has a level meter and an on/off switch.
- Choose a browser tab, app window or full desktop in the browser's own picker, and tick its sound option where offered.
- The app warns you before you start if the picture or sound you expected is missing.

### 2. Test while the AI follows along
- A small window stays on top with the timer, pause, stop, "mark this moment", the latest issues and any open question.
- What you say becomes a live transcript. Bugs, frustrations and suggestions become issues, each tied to its moment.
- The AI checks the picture for visual defects such as overlap, cut-off text, broken images, error messages and stuck loading.
- Sound problems become issues when you mention them. The AI does not listen to the app's sound itself.
- When unsure, it shows a silent card with a screenshot: "Is this a defect?" Answer by talking, or click Yes, No or Skip. Unanswered cards wait for the review.
- Spoken questions are off by default. When on, the AI reads the question aloud and you simply answer.

### 3. Review
- Video player with a timeline showing issue markers, your marked moments and a searchable transcript. Click any of them to jump there.
- Pause anywhere to add an issue the AI missed, draw a box on the picture and add notes.
- Edit, merge, dismiss or re-rate issues, and answer leftover questions.
- Each issue has a title, description, steps, expected and actual result, type, severity, screenshot, time, and whether you or the AI found it.

### 4. Export or send
- Download the report as PDF or Markdown, and the raw recording and separate audio tracks.
- Select issues and send them to a GitHub repository or Linear team. You see a preview first; nothing is sent without your click.
- Sent issues show a link and are protected against being sent twice.

## Limits to know about
- Record with Chrome or Edge on a computer. Other browsers lack app sound or the floating window. Phones cannot record other apps this way.
- The browser decides which sounds are offered. A tab's own sound is the most dependable; window and desktop sound vary by system. You cannot freely pick several separate apps' sound.
- The AI looks at still pictures every few seconds, so very brief flickers can be missed. "Mark this moment" and the review cover those.
- Screenshots and recordings stay private. GitHub issues therefore get the text, time and a link only you can open, not a publicly visible picture.
- DeepSeek receives the screenshots and speech it analyses. Its Chinese platform policy says it may train on de-identified API inputs unless agreed otherwise in writing, and its English terms do not promise otherwise. Avoid recording customer data, passwords or confidential work.

## AI: DeepSeek only
DeepSeek does the picture checks, issue writing, questions, final summary and speech to text. It also reads questions aloud when you switch that on. No built-in AI is used. You need a DeepSeek account with balance and enter its key once in a secure form.

What this leaves out:
- **Automatic sound defects:** no detection of crackle, dropouts, overlapping or wrong sounds. The app's sound is still recorded, so you can hear it back and add issues yourself.
- **Some spoken languages:** speech to text covers 21 languages, including English, German and French, but not Dutch. Speech in other languages is recorded but gives no reliable transcript or spoken issues.
- **Some spoken questions:** reading aloud works in 10 languages, including English, but not German, French or Dutch. Silent cards work regardless.
- **Word-by-word live text:** your words appear shortly after each pause, not while you are speaking.
- **A backup AI:** if DeepSeek is unavailable or out of balance, recording continues and the AI checks can be run later.

## Length and running cost
- Built around 10-20 minute sessions, with recordings up to an hour. You get a warning at 55 minutes and the recording is saved automatically at 60.
- An hour of recording takes roughly 1 GB of storage; 20 minutes takes under 400 MB.
- Picture checks: my rough estimate is $0.50 for an hour of constantly changing screen, so about $0.10-0.20 for a typical session. DeepSeek doubles its prices on weekdays 01:00-04:00 and 06:00-10:00 UTC; the second block is 07:00-11:00 Dutch winter time.
- Speech to text: $0.06 per hour of audio at the current discount, $0.12 at the normal price.
- The final summary comes on top. Step 3 measures the real cost, and each session shows its DeepSeek usage. The AI features use no Lovable credits; hosting and storage still do.

## Build order
1. **Recording first:** capture, sound sources, floating window, safe upload and a video that scrubs properly. Everything else depends on this.
2. **Private access:** sign-in limited to your account, and the session list.
3. **Live AI:** you add your DeepSeek key, then transcript, picture checks, questions and optional speech.
4. **Review:** timeline, transcript, manual issues, editing and merging.
5. **Export:** PDF, Markdown and raw files.
6. **GitHub and Linear:** you connect each account once when asked.

You will be asked for the email address you want to sign in with before step 2.

## Look
A calm, light workspace with ink-dark text, clear timecodes and one strong red reserved for recording. The floating window is compact and readable at a glance.

## Technical details

**Stack:** TanStack Start web app, Lovable Cloud for database, private file storage and sign-in. The project is currently empty.

**Capture**
- `getDisplayMedia` for picture and shared audio, `getUserMedia` per chosen input, Web Audio for levels and mixing.
- `MediaRecorder` for the mixed video plus one audio recording per source.
- Document Picture-in-Picture for the floating window, with a normal pop-up as fallback.
- Frame timing runs in a worker so a hidden tab does not slow it down.
- Must run in its own browser tab, not the embedded preview.

**Recording safety**
- Pieces are written to browser storage and uploaded during the session, so a crash loses only the last seconds.
- On stop, the browser builds one seekable file and uploads it with resumable upload; temporary pieces are removed after it is verified.
- An unfinished session can be recovered on the next visit.
- Designed for 10-20 minutes, supported up to 60. At about 2.5 Mbps that is roughly 375 MB for 20 minutes and 1.1 GB for an hour, so the storage file limit is set to 2 GB.
- Free browser storage is checked before recording starts.

**AI pipeline** (all calls on the server)

| Job | Model | Trigger |
| --- | --- | --- |
| Picture checks, issue writing, questions | DeepSeek `deepseek-flash`, thinking off | Changed frames, at most one every 4 seconds |
| Final merge and summary | DeepSeek `deepseek-v4-pro` (text only) | Once, on stop |
| Speech to text | DeepSeek `/v1/tools/asr` | Each pause in speech, clips under 120 seconds |
| Spoken questions | DeepSeek `/v1/tools/tts` | Only when switched on, in a supported language |

- DeepSeek is called directly with a server-only key. It has no ready-made connector, so the key is stored through a custom connection or secret. No Lovable AI models or packages are installed.
- DeepSeek shrinks every image to roughly 1300x1300 pixels in total. Each check therefore sends the full view plus a sharp crop of the changed area, so small text on large screens stays readable.
- Speech is sent as 16-bit mono WAV. DeepSeek returns no word timings, so transcript times come from the start of each clip.
- The fixed instructions and session brief come first in each request to benefit from DeepSeek's cheaper repeated input.
- DeepSeek returns JSON, which is checked against a fixed schema; an invalid answer is retried once, then left for later analysis.
- Structured output for every finding: type, severity, confidence, time and area of the picture. High confidence becomes an issue, medium becomes a question, low is dropped.
- Each check receives the session brief, recent transcript and known issues to avoid repeats. A final pass merges duplicates and writes the summary.
- Spoken questions use text-to-speech plus the running transcript, not a continuous voice call.
- If DeepSeek is busy, or its balance runs out, recording continues and the unchecked parts can be analysed later.

**Data:** `sessions`, `media_files`, `transcript_segments`, `issues`, `questions`, `markers`, `issue_exports`. Every table and the private storage bucket are limited to the owner. Server functions check the owner's account too, so nobody else can sign in and use your DeepSeek balance, GitHub or Linear.

**GitHub and Linear:** one linked connection each, called only from the server. No connection for either exists in the workspace yet. `issue_exports` records each send so retries do not create duplicates.

**Cost estimate basis:** 900 picture checks per hour, about 3,000 input and 150 output tokens each, at DeepSeek's [published off-peak prices](https://api-docs.deepseek.com/quick_start/pricing/) of $0.15 and $0.60 per million, without the repeated-input discount. Token counts are assumptions until measured.

**Checks:** tests for owner-only access, confidence rules, duplicate-send protection and time mapping after a pause. Real screen, microphone and app sound need a test on your computer, because the build environment has none.

## Optional ideas
- A simple non-AI meter that marks sudden silence or distorted, too-loud app sound for you to check.
- Screenshots visible inside GitHub issues through unlisted links.
- Automatic deletion of old recordings.
