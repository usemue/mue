# mue-phone

The Mue phone app uses native Kotlin on Android.

This folder holds:
- **Probe**: the Android build pipeline, and a throwaway **measurement APK** (`android/probe`). It measures, on a phone and earbuds, the audio timings used by the walk app. The probe has no network permission (the manifest removes `INTERNET`, and the build checks it). Nothing leaves the phone except the CSV that the user shares by hand.
- **Walk**: the **walk app** (`android/walk`, logic in `android/walk-core`). It holds a slow voice conversation with one project lead you pick, on one of the Mue servers you paired: it reads the lead's messages aloud and sends your spoken (or typed) replies. On the screen only, it also lists what needs you and opens Mue threads, to answer asks and take exits. See [The walk app](#the-walk-app).

## Install it

> [!IMPORTANT]
> **Until Mue is on Google Play, the app is a self-signed build that you install by hand (sideload).** Mue signs it with its own key. Google has not reviewed it, and it does not update itself. Get it only from [this repository's releases](https://github.com/usemue/mue/releases).

1. On a phone with Android 12 or later, open the latest release and tap `mue-walk-….apk`. Android asks once to allow installs from your browser, and Play Protect may warn that it does not know the app.
2. To check the download first, use the `.sha256` file and the certificate fingerprint in the release notes: they say how.
3. To update, install a later release over it. A build from the APK step (see [Build](#build)) has another signature: Android refuses to install one over the other, so uninstall first, then pair again.

## Try it on a walk

1. [Install the app](#install-it), or, to try a commit, open the Mue thread the APK step posted for it (see [Build](#build)) and tap `mue-walk-….apk`. Then allow the microphone, nearby devices and notifications.
2. On a computer, for each Mue server, run `mue ticket cli-login <your handle>`. Open the app: with nothing paired, it opens on **Servers & pairing** (later, the gear at the top right of **Chats**). Either paste the server's `https://` URL and the ticket into **Pair a server**, or make a QR code with `qrencode -t ansiutf8 "muewalk://pair?server=https://mue.example.com&ticket=<ticket>"` and open it with the phone's camera. The ticket works once, within 15 minutes. A link or QR code only fills the form. Pairing under a name that is already paired asks **Replace** or **Cancel** before the ticket is used, because a ticket someone else made would sign the phone in as them.
3. Check that each server shows under **Paired servers**, under the short name the app will say aloud. You can change the name before you pair. Once paired, the app goes to **Chats**.
4. Pick the lead to talk to. **Chats** lists the leads of every paired server at once (they are read in parallel): each project with a lead thread whose lead isn't you, with its slug under it, or its server's name when several are paired (chips at the top narrow the list to one server). The lead you talked to last is on top ("Last chat"). Tap one: its chat opens and the walk starts. While the walk talks to a lead, its row shows what the walk is doing, in colour, and tapping it opens the chat without reconnecting.
5. Connect the earbuds, close other media apps and lock the phone. You hear the lead's latest message, or "Connected to <project>. Press play to talk." when it hasn't said anything yet.
6. The earbud keys:

   | Key | While a message is read | With nothing playing | While you speak |
   |---|---|---|---|
   | **Play/pause** | Stops it and starts your reply | Starts your reply | Sends it |
   | **Next** | Skips the rest of it | Nothing | Cancels it ("Cancelled.", nothing sent) |
   | **Previous** | Reads it again from the start | Reads the last message again | Nothing |

   While the app says anything else ("Connected to …", "Sent.", a notice), play/pause starts your reply and previous reads the last message again.

   A reply starts with a beep. Pauses don't end it: talk, think, and talk again for up to 5 minutes (at 5 minutes, what you said is sent). Press play/pause to send it: you hear "Sent." There is no read-back. If nothing was heard, you hear "Nothing heard." and nothing is sent. If the phone's speech recognizer breaks off after hearing something, what it heard is sent and you hear "The mic stopped early, so I sent what I heard so far."
7. The conversation is slow: the app reads the lead thread every 8 s. A new message plays a short chime and is then read. Several are read oldest first, each after its own chime. Your own posts and the thread's digests are never read. A key pressed during the chime counts: play/pause answers that message at once, next skips it, previous reads the last message again before it.
8. The screen is optional: everything above works with it off. When you look at it, the chat looks like a messenger's, in the phone's light or dark mode. It shows the whole conversation with the lead, as written: Markdown's bold, italics, `code` and `https://` links are styled, and links open (an `http://` address stays plain text). Your messages are on the right in blue, everyone else's on the left. The thread's digests are left out. Messages from one sender a few minutes apart are grouped. A time shows above the first message, at each new day, and after 15 minutes or more. The lead's messages carry the project's avatar; someone else's carry their name and avatar. The chat scrolls freely. It follows the newest message when you are at the bottom or just sent a reply, and otherwise stays where you scrolled (the round ↓ button jumps back to the latest). It opens on the latest messages. Scroll to the top and earlier ones load above them ("Loading earlier messages…"), page by page, back to "Start of the conversation", while the message you were reading stays in place. Earlier messages are only shown, never read aloud. If a load fails, tap "Couldn't load earlier messages" to try again. While a message is read aloud, its bubble is outlined, with "Now reading" under it, and a strip under the header says "Reading aloud…" with **Skip**. Your last message says **Sent** under it, or **Queued · will send when online** (a lighter, dashed bubble) while it waits for signal.

   The header shows the lead, with a coloured dot on its avatar, and under its name what the walk is doing: **Connecting…** (grey), **Reading…** (blue), **Listening…** (red), **Sending…** (purple), **Waiting for reply** (green), or, in amber, **Offline — retrying** (with how many replies are queued) or the trouble the app said. The notification says the same, in full. On the right: the **speaker** switches read aloud on (blue, the default) or off (red, struck through), **↺** reads the last message again, and the hang-up button ends the walk. **←** (or Back) goes to **Chats** and the walk goes on.

   At the bottom is the composer. Type a reply when speaking aloud won't do: the round button becomes **Send**. A typed reply goes like a spoken one (it queues out of signal, and is sent once), but nothing is said aloud: not "Sent.", not when it goes later. It is posted as you typed it, without the "spoken by phone" note. If the server refuses it, a red note above the composer says why (✕ hides it). You can type while a message is read: the reading goes on. With the box empty, the round button is the **mic**: it starts a spoken reply, like play/pause. While you speak, the composer becomes the recording bar: **✕** cancels (like next), **● Listening…** in red, and **Send** sends (like play/pause). What you had typed is kept. Each lead's chat keeps its own draft. While the walk is still connecting to the lead you opened (or moving to it from another), the chat shows only **Connecting…**: the round button is dimmed and does nothing, so nothing you type or say reaches the lead you left.
   **Read aloud off** is for where you can't listen or talk. Whatever is being said or chimed stops at once, and nothing is said by itself any more: new messages still show in the chat, without a chime, and the newest is the one ↺ (or previous) reads. Notices (out of signal, back, queued replies sent) only show in the header. You asked for ↺, the earbud keys and a spoken reply, so they still speak. Typed replies work as ever. Switched back on, the next new messages are chimed and read (not the ones that came while it was off). The phone keeps the switch for every lead, across restarts.
9. **Needs me and threads, on the screen only** (never read aloud, whether read aloud is on or off; no earbud keys). Under the leads, **Needs me** lists the asks waiting on you on every paired server, newest first, as on the web's Needs me page: a **Question**, **Review** or **Update** badge, the thread's title, the server (when several are paired) and the channel, and how long ago ("5m"). With nothing waiting, it says "Nothing needs you right now." The chips narrow it to one server, as they do the leads. Tap one to open its **thread** in the app. A configuration draft to approve has no thread: it opens alone, at its top, with the draft's files and every change in each, as a diff (nothing is left out before you approve). In a lead's chat, a thread ID (`th_…`) and a thread page on a paired server (`https://<server>/t/th_…`) are links that open the thread in the app; any other link opens in the browser, as before.

   The thread screen is the web's thread page on a phone: a header (back, the title, the channel, the state, ↻), the messages (the thread's events and exits centred, yours on the right), then each open ask and the exits you may take, and a reply bar at the bottom. An ask shows its text and its options: tapping one sends it at once (approving a configuration draft asks first, since it merges). A question or an ask without options also takes a written answer (**Submit**), and an update a **Dismiss**. An ask for someone else shows read-only. **Take an exit**: pick one, fill what it asks for (a summary, its fields, a body for each next step, the question a next step starts waiting on, a reason to give up, the question it asks, or a learning), and tap **Take …**. What is missing or wrong is said before anything is sent; then you confirm, and a refusal from the server shows under the form. A thread link inside a thread opens on top of it: Back goes back through them, then to where you came from (Chats, or the lead's chat with the walk going on). What you typed stays while you move between threads.

   **Previews** shows above Needs me while an agent has an app running that you may open (a [live preview](../mue/docs/previews.md)): its name, whose it is, and how soon it ends if nobody uses it. Tap it to open it in your browser. The first time, that browser asks you to sign in to Mue: the app hands it no session.
10. Walk out of signal: you hear "I can't reach <server>. I'll keep trying." once, and your replies queue. The app reads less often while the server can't be reached (up to once a minute). When it's back, you hear "<server> is back.", the queued replies are sent, and the new messages are read. A queued reply only ever goes to the pairing it was made for: **Forget** discards that pairing's queued replies (the dialog says how many), and so does pairing its name again as someone else.
11. Lost the phone? Revoke its `phone walk (…)` session on each server's **Sessions** page. Stop the walk from the notification.

## Build

Build the APKs with `scripts/build-apks.sh`, on a machine with the [toolchain](#toolchain-on-the-build-host). The maintainers' build host runs it from a Mue code step, the **APK step**, for each pull request of theirs. GitHub Actions does not build them.

| | |
|---|---|
| APK step | Exports one commit's `apps/mue-phone`, runs that commit's `scripts/build-apks.sh`, and attaches the APKs to the commit's Mue thread. |
| `scripts/build-apks.sh <outdir>` | `fetch-deps.sh` → JVM unit tests (probe and `walk-core`) → the walk app's release build and the probe's debug build, both signed with the [debug key](#signing) → the checks: the probe (signature, no `INTERNET`, exact-alarm permissions) and the walk app (signature, not debuggable, `INTERNET`, cleartext off, HTTPS-only config). It leaves `mue-phone-probe-<sha8>.apk`, `mue-walk-<sha8>.apk` and `checks.txt`. It fails at once if the toolchain or the key is missing. |
| `scripts/build-apks.sh --release <outdir>` | The walk app alone, built clean and signed with the release key: see [Release](#release). |
| Size | Mue takes files up to 25 MB. The walk APK (about 7 MB) is attached. The probe (about 41 MB: sherpa-onnx's native libraries) is built and checked, but not attached. |
| Versions | Gradle 9.9.2, AGP 9.5.2 (built-in Kotlin, KGP pinned to 2.4.21), JDK 21. compileSdk/targetSdk 37, minSdk 31 (Android 12). Core-Telecom 1.1.0, sherpa-onnx 2.0.2. |
| Not in git | `scripts/fetch-deps.sh` downloads the sherpa-onnx AAR (not published on Maven) and `silero_vad.onnx`, and checks both against pinned sha256 sums. |
| ABI | `arm64-v8a` only. |

### Toolchain on the build host

`scripts/install-toolchain.sh` installs everything without sudo, in `~/.local/share/mue-phone-toolchain/`. Set `MUE_PHONE_TOOLCHAIN` to use another folder.

| Folder | Holds |
|---|---|
| `jdk/` | Temurin JDK 21.0.13.1+2, sha256-pinned. |
| `android-sdk/` | cmdline-tools 21.0 (sha256-pinned), `platforms;android-37.0` and `build-tools;36.0.0`. Nothing else: no emulator, no system images. |
| `deps/` | The `fetch-deps.sh` downloads, named by sha256, so each build copies them instead of downloading them again. Files unused for 30 days are removed. |
| `tmp/` | Each build's temp folder, removed when the build ends. |
| `env.sh` | `JAVA_HOME`, `ANDROID_HOME` and the build-tools path, read by `build-apks.sh`. |

The script is idempotent: run it again to check or repair the install. To move to new versions, change the pins at its top. It then removes the versions it replaced. It uses cmdline-tools 21.0 on purpose: from 23.0, `sdkmanager` wraps the "Android CLI", which unpacks a 340 MB bundle and collects metrics.

**Disk.** The toolchain is about 830 MB. Builds share the Gradle cache (`~/.gradle`) and add nothing per build: each run removes its folder (sources, build outputs, APKs), success or failure. Builds run without a Gradle daemon and compile Kotlin in-process, so nothing outlives a build. Nothing goes to `/tmp`. Gradle removes cache entries and old Gradle versions it hasn't used for 30 days.

### Signing

There are two keys, both outside any repo (folder mode 0700, files 0600).

| Key | Signs | Whose | Folder |
|---|---|---|---|
| Debug | What the APK step builds, for any commit | The build host's user | `~/.config/mue-phone/debug-key/`, or `MUE_PHONE_KEY_DIR` |
| Release | What a GitHub Release carries (`--release`) | A user that never runs the APK step | `MUE_PHONE_RELEASE_KEY_DIR`, with no default |

> [!WARNING]
> **Keep the release key, and run every `--release` build, away from any machine or account that runs the APK step.** That step runs the code of commits nobody has reviewed yet, as its user. Such code can read any file that user can, the release key and its password included. It can also leave something behind that runs in that user's next build, such as a script in `~/.gradle/init.d/`. Nothing in the scripts can detect or prevent this.
>
> Another machine is best. A separate Unix user on the build host is enough, if it has its own `HOME` (mode 0700), Gradle home (`~/.gradle`), toolchain (run `install-toolchain.sh` as that user) and clone of the repository, and the APK step's user cannot act as it (no `sudo`). Below, this is the **release user**.

Each key is fixed, so each new build installs over the last one signed with it, without uninstalling. The debug key's folder holds:

| File | Holds |
|---|---|
| `mue-phone-debug.p12` | A PKCS12 keystore. Alias `mue-phone-debug`, subject `CN=Mue phone debug, O=Mue`. |
| `password` | Its store and key password, which are the same. |


To rotate the debug key, move its folder away and make a new one, as below. The phone then needs one uninstall, because the signature changes.

```sh
(
  set -eu; umask 077
  K=~/.config/mue-phone/debug-key; PATH="$PATH:$HOME/.local/share/mue-phone-toolchain/jdk/bin"
  if [ -e "$K/password" ] || [ -e "$K/mue-phone-debug.p12" ]; then echo "$K already holds a key: nothing changed" >&2; exit 1; fi
  mkdir -p "$K"
  P=$(head -c 24 /dev/urandom | base64 | tr -d '/+='); export P
  keytool -genkeypair -keystore "$K/mue-phone-debug.p12" -storetype PKCS12 -alias mue-phone-debug -keyalg RSA -keysize 2048 \
    -validity 10000 -dname "CN=Mue phone debug, O=Mue" -storepass:env P -keypass:env P
  echo "$P" > "$K/password"
)
```

The release key is the same pair of files, `mue-phone-release.p12` (alias `mue-phone-release`) and `password`. Make it once, as the release user:

```sh
(
  set -eu; umask 077
  K=~/.config/mue-phone/release-key; PATH="$PATH:$HOME/.local/share/mue-phone-toolchain/jdk/bin"
  if [ -e "$K/password" ] || [ -e "$K/mue-phone-release.p12" ]; then echo "$K already holds a key: nothing changed" >&2; exit 1; fi
  mkdir -p "$K"
  P=$(head -c 24 /dev/urandom | base64 | tr -d '/+='); export P
  keytool -genkeypair -keystore "$K/mue-phone-release.p12" -storetype PKCS12 -alias mue-phone-release -keyalg RSA -keysize 4096 \
    -validity 10000 -dname "CN=Mue, O=Mue" -storepass:env P -keypass:env P
  echo "$P" > "$K/password"
)
```

**Back that folder up somewhere safe, offline.** Without this key no update installs over a release: everyone must uninstall and pair again. Whoever has it can sign an update that phones accept.

### Release

1. Raise `versionCode` and `versionName` in `android/walk/build.gradle.kts`, and merge that. Android refuses to install a lower `versionCode` over a higher one.
2. As the release user (see [Signing](#signing)), from a clean checkout of the release's tag in its own clone:

   ```sh
   MUE_PHONE_RELEASE_KEY_DIR=~/.config/mue-phone/release-key \
     apps/mue-phone/scripts/build-apks.sh --release ~/mue-walk-release/$(git rev-parse --short=8 HEAD)
   ```

   Each release gets its own folder, named for its commit. It leaves `mue-walk-<sha8>.apk`, `mue-walk-<sha8>.apk.sha256`, `release-notes.md` (the self-signed notice, how to install, the certificate's fingerprint) and `checks.txt`. It refuses to run without `MUE_PHONE_RELEASE_KEY_DIR` or the release key in it, with a debug key in its place, into a folder that is not empty, or with uncommitted changes in `apps/mue-phone`. The same commit and key make the same APK, byte for byte, with the same toolchain.
3. Check that the fingerprint in `release-notes.md` is the last release's, then publish, still as the release user:

   ```sh
   cd ~/mue-walk-release/<sha8>
   gh release create <tag> --repo usemue/mue --verify-tag --title "Mue walk <version>" --notes-file release-notes.md mue-walk-*.apk mue-walk-*.apk.sha256
   ```

   If the tag already has a release, attach the files with `gh release upload <tag> --repo usemue/mue mue-walk-*.apk mue-walk-*.apk.sha256`, and add `release-notes.md` to its notes with `gh release edit`.

### Building by hand

On any Linux x86_64 machine after `install-toolchain.sh` and with a key in `MUE_PHONE_KEY_DIR`:

```sh
apps/mue-phone/scripts/build-apks.sh /var/tmp/apks   # → mue-phone-probe-<sha8>.apk, mue-walk-<sha8>.apk, checks.txt
```

For local development, with your own Android SDK and no key of ours, debug builds use Android's default debug key (`:walk:assembleRelease` then leaves an unsigned APK):

```sh
cd apps/mue-phone/android
./scripts/fetch-deps.sh
./gradlew testDebugUnitTest :walk-core:test assembleDebug   # → probe/…/probe-debug.apk and walk/…/walk-debug.apk
../e2e/run.sh                                                # the walk app's end-to-end run (two throwaway Mue servers)
```

## What the probe measures

| # | Question | How |
|---|---|---|
| 1 | Which earbud taps reach the app, in each state | A `MediaSession` logs every raw `KeyEvent` and every session callback, in three states. **Playing**: a quiet looping tone over Bluetooth (A2DP). **Idle**: paused, with the service still running. **Earbud mic open**: `MODE_IN_COMMUNICATION` plus `setCommunicationDevice`, with the mic being read. Bluetooth events are logged alongside, so a tap that hangs up the earbud mic shows as `sco_disconnected`. |
| 2 | How long the switch from A2DP to hands-free and back takes | 10 rounds. Each one times the request to the first non-silent earbud-mic frame, then the release to A2DP playing again. A summary row gives min, median and max. |
| 3 | End of speech and false triggers, earbud mic vs phone mic, in wind | Silero VAD through sherpa-onnx, with a threshold you set on the screen. The minimum silence is 0.3 s and the minimum speech 0.25 s. |
| 4 | Whether the mic works after answering from the earbuds with the screen off | An exact alarm stands in for the push: like a high-priority FCM message, it lets the app start a foreground service from the background, but it gives no mic. The test call rings through Core-Telecom `addCall` or a self-managed `ConnectionService`. Once the member answers, the app tries to add the `microphone` service type, then records for 3 s. |

## Probe test script (about 45 min, part of it outside)

**Before you start (5 min, at home)**
1. Get `mue-phone-probe-….apk` onto your phone. It is too large to attach to a Mue thread (see [Build](#build)), so copy it from the build host: build it with `build-apks.sh`. Tap it and allow installs from this source once.
2. Open **Mue probe** and allow the microphone, nearby devices (Bluetooth) and notifications.
3. Connect your earbuds. Close Spotify, YouTube and other media apps, so they don't take the taps.
4. Type your earbud model into the note box and tap **Add note to log**. Then tap **Start test service**.

On every test, wait about 5 s between gesture groups so the log can tell them apart. When something odd happens (the tone stops, a tap ends "a call", the assistant starts), unlock the phone and add a note.

**A. Keys (10 min, indoors).** Tap a state, lock the screen, then on the earbuds do, in order:
- **single tap ×3**;
- **double tap ×3**;
- **triple tap ×3**;
- **long press ×2** (about 2 s each).

Do this for each state:
1. **Playing (tone over Bluetooth).** You hear a soft beep tone.
2. **Idle (paused, service running).** The tone stops.
3. **Earbud mic open.** The tone may sound flatter (call quality). Note if a tap seems to "hang up".

Then tap **Keys off**.

**B. Route switch (2 min, indoors).** Tap **Route switch ×10** and keep the earbuds in. The tone drops out and comes back 10 times. Wait for the `summary_a2dp_resumed` line at the bottom of the log.

**C. Earbud answer (6 min, indoors).**
1. Tap **Ring in 10 s: Core-Telecom**, then **lock the screen at once** and put the phone down.
2. When the earbuds ring, **answer with the earbuds**, then say "one, two, three".
3. After about 5 s, **hang up from the earbuds**. If that doesn't work, it ends by itself after 15 s.
4. Unlock. The log shows `ring/mic_check result=LIVE` or `result=SILENT`.
5. Do it again with **Ring in 10 s: ConnectionService**.
6. If you have a minute, do the Core-Telecom one once more, but answer from the **notification** on the lock screen, for comparison.

The ring test stops the test service. Tap **Start test service** again afterwards.

On Android 12/12L, if the app opens **Alarms & reminders** instead of ringing, allow it, come back and tap the Ring button again (the log shows `ring/exact_alarm_denied`).

**D. Voice detection, indoors (5 min).** Leave the threshold at `0.5`. Each test beeps 3 s after the tap. "Sentence" means: wait for the beep, say one normal sentence, then stay quiet until the double beep (10 s in all).
1. **Earbud mic**: **Sentence test** ×3, then **Silence / walking test** ×1 (30 s, quiet room, don't speak).
2. **Phone mic**: tap, then put the phone in your pocket before the beep. **Sentence test** ×3, then **Silence** ×1.

**E. Outside, walking, in wind if you can (20 min).** First add a note, e.g. "outside, light wind, some traffic".
1. Threshold **0.5**, while walking:
   - earbud mic: Sentence ×3 and Silence ×1;
   - phone mic (in your pocket): Sentence ×3 and Silence ×1.
2. Change the threshold to **0.3**, add a note "threshold 0.3", then repeat step 1.
3. If there's a windy spot, stand still there: earbud mic, Sentence ×2. Note the wind.

**F. Send the log (1 min).** Tap **Share log (CSV)** and send it somewhere you can reach from your computer, for example email or Drive. Then attach `mue-probe-log.csv` to a test-results thread in Mue. Don't use **Clear log** until it's sent.

## CSV columns

The file is `mue-probe-log.csv` in the app's private storage. It has one row per event, and a header row.

| Column | Meaning |
|---|---|
| `wall_time` | Local time to the millisecond with its UTC offset, always `yyyy-MM-ddTHH:mm:ss.SSS±hh:mm` (`Z` instead of the offset at UTC), e.g. `2026-11-22T10:15:30.000-05:00`. |
| `uptime_ms` | Time since boot (`elapsedRealtime`). Use it for durations across rows. |
| `test` | One of: `app`, `keys`, `bt` (Bluetooth/audio-route events), `route`, `vad`, `ring`, `note`. |
| `state` | **keys**: `playing`, `idle`, `mic_open` or `off`. **vad**: `earbud\|phone` + `/sentence\|silence`. **ring**: `core_telecom` or `connection_service`. |
| `round` | Route-switch round, 1–10. |
| `event` | What happened, e.g. `key`, `callback`, `mic_ready`, `a2dp_resumed`, `clock`, `speech_start`, `speech_end`, `summary`, `answered`, `mic_check`, `busy`, `error`. |
| `keycode` | Raw Android keycode, e.g. 126 PLAY, 127 PAUSE, 85 PLAY_PAUSE, 87 NEXT, 88 PREVIOUS, 79 HEADSETHOOK. |
| `key_name` | `KeyEvent.keyCodeToString`, e.g. `KEYCODE_MEDIA_NEXT`. |
| `action` | Keys: `down` or `up`. Callbacks: the callback name (`onPlay`, `onSkipToNext`…). Permissions: the permission name. |
| `repeat` | `KeyEvent.getRepeatCount()`. Above 0 means the key was held and auto-repeated. |
| `ms` | The measured time. **keys**: how long the key was held (on `up`). **route**: `mic_ready` is the request to the first non-silent frame, `a2dp_resumed` the release to A2DP playing. **vad**: on `clock`, the recorder backlog applied to the audio clock (see below); on `speech_start`, the time into the run; on `speech_end`, the detection delay after the speech ended; on `summary`, the total speech. **ring**: on `mic_check`, the answer to the first non-silent frame, empty if silent. |
| `value` | **vad**: the threshold. **route** and **ring**: the peak sample level, 0–32768. **ring** `fgs_mic_upgrade`: 1 or 0. **keys** `audio_focus`: the focus change code. |
| `detail` | Free text: the device and route, the key's event time, long-press flag and source, `segments=` (false triggers, in silence runs), `client_silenced=`, `answered_by=`, `screen_on=`/`locked=`, the summaries, and the notes. |

**VAD timings.** A run's times are ms since its start (t0). Just before t0 the probe throws away the audio the recorder buffered during the beep, so the first sample it counts was captured after t0 and the audio and wall clocks share one origin. The `clock` row logs this: `ms` is the backlog still applied to the audio clock (0 after the drop) and `detail` has how much was dropped (`dropped_before_t0_ms=`). A `speech_end` delay is then the detection time minus where the speech ended in the audio. Audio still inside the Android audio pipeline at t0 (typically a few tens of ms) is not visible to the app, so delays can read low by about that much.

A "non-silent frame" is a 20 ms frame (32 ms for the VAD) with a peak above 2 LSB. A route that isn't up yet delivers digital zeros.

The `a2dp_resumed` measurement uses the Bluetooth stack's "A2DP playing" state. That is close to, but not exactly, when you hear the sound again. It stays empty when the earbuds use LE Audio and have no A2DP.

## The walk app

The app talks to each Mue server itself, with existing routes only: `GET /v1/projects`, `GET /v1/threads/<lead thread>` (paged with `before`, so the web's unread marks stay as they are) and `POST /v1/projects/<slug>/lead` for the walk. The screens add `GET /v1/needs-me`, `GET /v1/previews`, `GET /v1/threads/<id>` (its messages, open asks, exits and what you may do; opening a thread marks it read, as on the web), `GET /v1/config/drafts/<id>`, `POST /v1/asks/<id>/answer` (an approved draft merges, as on the web), `POST /v1/threads/<id>/exit` and `POST /v1/threads/<id>/messages`, each write with an `Idempotency-Key`. The walk itself never reads Needs me, asks or exits, and nothing on those screens is spoken.

| | |
|---|---|
| Pairing | Per server: a `cli-login` ticket, traded at `POST /v1/auth/exchange` for the phone's own CLI session (device `phone walk (<model>)`, 90 days). Only `https://` URLs are accepted. The token is sealed with an AES-GCM key kept in the Android Keystore. A 401 later means that server signed the phone out: the app says so once. No Mue server change. |
| Identity | Each pairing gets its own ID when it is made. Queued replies and the remembered lead belong to that ID, never to the short name, which Forget frees for another server. Pairing a name again keeps the ID only for the same URL and the same member (`/v1/me`), so a reply queued before a sign-out still goes; any other pairing is new, and the replaced pairing's replies are discarded, with a count. A state file from before IDs is not matched by name: its replies are discarded and the app says how many. An unreadable state file is set aside as `walk-state.json.bad-<time>`. |
| The lead | The walk is pinned to one `(pairing, project, lead thread)`, the last one picked, kept in `walk-state.json`. Only that lead thread is read, and only that pairing's queued replies are sent. |
| Reading | On connect, the latest post by anyone but you (looking back up to 10 pages, past digests). Then, every 8 s, every post by anyone but you since the last read, oldest first. Posts by someone other than the lead start with "From <handle>". Markdown is cleaned for the ear, as a person would read it: code and tables are left out; a link is said for where it goes ("a Mue thread", "PR 281", "a playground preview", "a link"); a Mue ID is a noun ("a Mue thread", "an attached file", "a question"), and a parenthetical made only of IDs, hashes or `mue file …` commands is dropped; commit hashes, colours and revisions go; builds and files are said plainly ("version 0.1.0", "the Mue walk APK", "the swarm mode doc", "markdown.ts"); paths, `snake_case`, `@handles` and symbols (`→`, `~18 min`, `5/5`, `PR/APK`) read as words; and every heading and list item ends a sentence, so a list is read with pauses. A failed read is said once, and the wait doubles up to 60 s; the network coming back reads at once. |
| Reply | Earbud mic (SCO), then a beep once the route is up, then the on-device `SpeechRecognizer` (the regular one, set to prefer offline, if the phone has no on-device model). On Android 13+ it runs as one segmented session for the time left, so pauses don't close the mic (when the recognizer supports it). Whenever the recognizer stops anyway (a pause, silence, or a transient error: busy, client, audio, network, server), it is started again and what it heard is kept (`dictate` and `stretch` in walk-core), after a short pause, or a growing one (0.3, 0.6, then 1 s) while errors come in a row; after 3 errors in a row on the on-device recognizer, the regular one takes over for the rest of the walk, if the phone has one. None of these ends a reply: only play/pause (send), next (cancel), 5 minutes (send), or a recognizer that can't go on (no microphone permission, no recognizer for the language), which sends what was heard so far. Then back to A2DP. The reply is posted to the lead with the spoken tag and an `Idempotency-Key` made from its clip. It is saved first, so it survives being offline or a restart, and a retry still makes one post. |
| Keys | A `MediaSession`, with a silent track looping so the earbud keys keep coming to the app. Play, pause, play/pause and headset hook = tap; next = skip or cancel; previous = read again. |
| Privacy | Transcripts, tokens and tickets never go to logcat. `allowBackup` is off, and `dataExtractionRules` excludes everything from cloud backup and device-to-device transfer. |

### Audio defaults

| Setting | Value | Why |
|---|---|---|
| Wait after the earbud mic route is up | 250 ms (the route itself takes up to 1.5 s) | Mic ready: median ~590 ms, max 680 ms. |
| Wait after closing the mic, before speaking | 850 ms | Back to A2DP: median ~560 ms, max 836 ms. |
| Pause the recognizer is asked to allow | 4 s | Many recognizers ignore it; the reply carries on across pauses anyway. |
| Longest reply | 5 min | Then what was said is sent. |
| Lead thread read | every 8 s, up to 60 s while it fails | |
| Hands-free start | off | Voice detection was measured only indoors, on the earbud mic: no wind, no phone mic. |

### Tests

- `./gradlew :walk-core:test`: JVM tests against an in-memory Mue (`FakeMue`) and scripted earbuds. They cover:
  - the chat list (every server's leads, the last lead on top, before its server's leads are read too) and the remembered last lead (`WalkCoreTest`);
  - how the chat is laid out (`ChatLayoutTest`): time dividers (first message, 15 minutes, a new day), grouping by sender within 5 minutes, the avatar and the sender's name, Sent and Queued; and the inline Markdown (`MarkdownTest`): bold, italic, code, links, and markers left open shown as typed;
  - the conversation (`LeadTalkTest`): the latest lead message on connect, or the ready line; next and previous during and after a message; play/pause interrupting a message to record; a reply made of several stretches; sending at once with an `Idempotency-Key`; next cancelling; nothing heard sending nothing; new replies read after a chime, oldest first, skipping your own echo, digests and other projects; offline queueing, back-off and the flush when the server is back; a sign-out or an unreadable lead thread said once; the chat as written (posts only, mine marked, queued replies, no duplicate once sent); earlier pages loading back to the thread's start over many pages with digests mixed in, shown but never read aloud, and a failed load shown, not said, then retried; and that the voice side never reads Needs me, asks or exits, and the screens that do never reach the voice;
  - read aloud off (`LeadTalkTest`, `ReadAloudTest`): on by default and kept across restarts; switched off, what is read or chimed stops at once and the waiting messages and notices are dropped (the newest made current), new messages are shown but neither chimed nor read, a recording goes on, Re-read and typed replies still work; switched back on, the next ones are read;
  - idempotent offline retries, a redirect, a refused reply, the outbox across a restart;
  - text for the ear (`SpeechTest`): links, every Mue ID prefix, parentheticals of IDs and commands, builds, hashes, paths, names, symbols and pauses, checked on whole posts like a lead's (invented ones); and that a long or hostile post is cleaned at once;
  - Needs me and threads (`ThreadViewTest`): needs-me read once per ask across its lists (an approval is in two) and merged across servers newest first; badges, titles and "5m" times; a thread's open asks (answered ones and timer waits left out) and exits; each exit checked as the server checks it (required summary, reason, fields by type, successor bodies, a waiting successor's ask, the exit's own ask, a learning) and its request body as the web sends it; an answer checked against its options; the client's posts with their keys and a refusal's missing and invalid inputs; the draft's diff (every change, two far apart included, and quick on a large file). Thread links (`LinksTest`, `MarkdownTest`): bare `th_…` IDs as the web finds them (not in code or a link's label), and which paired server a thread page belongs to;
  - pairing identity (`PairingIdentityTest`): after Forget, or pairing a name again as another member, an old reply is never sent to the new pairing and the old remembered lead isn't used, across restarts; an older state file.
- `e2e/run.sh`: the end-to-end run. It starts two real throwaway Mue servers in one process (`e2e/servers.ts`, using `apps/mue`'s testkit and its own Postgres), then drives `walk-core` against them. The run pairs both with real tickets, lists both servers' leads, picks one, hears its latest message, replies, hears the lead's two answers after their chimes, takes the server down mid-walk (the reply waits, then goes), connects again to a lead thread longer than a page (260 more posts) and loads every earlier post back to its start without reading any aloud, and revokes the phone. It needs bun, the Postgres binaries, a JDK and an Android SDK. Speech is given as text. The audio, keys and Keystore are only tested on a real phone.
