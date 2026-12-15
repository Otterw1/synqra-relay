<div align="center">

# Synqra Relay

**Live Excalidraw collaboration inside Obsidian, carried by Relay.**

No extra server. No separate WebSocket transport. No room code. Your drawings stay in your vault.

[![Download latest release](https://img.shields.io/badge/Download-latest%20release-6C5CE7?style=for-the-badge&logo=github&logoColor=white)](https://github.com/Otterw1/synqra-relay/releases/latest)
[![Latest release](https://img.shields.io/github/v/release/Otterw1/synqra-relay?style=for-the-badge&label=release&color=22c55e)](https://github.com/Otterw1/synqra-relay/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-0ea5e9?style=for-the-badge)](LICENSE)
[![Obsidian 1.8.7+](https://img.shields.io/badge/Obsidian-1.8.7%2B-7c3aed?style=for-the-badge&logo=obsidian&logoColor=white)](https://obsidian.md)

[Install](#install) · [Quick start](#quick-start) · [Why Synqra Relay](#why-synqra-relay) · [Two-device checklist](docs/two-device-test.md) · [Smoke test](docs/smoke-test.md) · [Protocol design](docs/compaction-protocol.md)

</div>

> [!WARNING]
> **Test this release in a copy of your vault first.** The 322 unit tests and
> the build pass, but they use an in-memory Relay sink, two in-memory clients
> and a fake Obsidian API. A two-device run on an earlier build saw live updates
> work but arrive slowly. The latency fixes, unsent-history repair, fenced
> clear, encryption and journal have not been run in Obsidian on two real
> devices yet. The [two-device test checklist](docs/two-device-test.md) is the
> live gate. Use a copy of your vault and keep a ZIP backup.

Synqra Relay is an **Excalidraw-only** fork of
[Synqra](https://github.com/MaksVyte/Synqra-obsidian) (MIT, version 0.1.7,
commit `e6ae5f2`). It keeps Synqra's Yjs element model and replaces its
WebSocket transport with Relay's public text-view API. Markdown notes stay
with Relay's own collaboration; this plugin never binds them.

## Why Synqra Relay

- **Live Excalidraw elements, not just saved files.** Local changes become Yjs
  updates, travel through a Relay-synced log, and apply to the open drawing on
  the other device without a reopen. A completed stroke is sent immediately on
  pointer-up.
- **Nothing extra to host.** No Synqra server, room, password or second
  account. It uses the four public Relay plugin API methods
  (`registerTextView`, `unregisterTextView`, `getUsers`, `getCurrentUser`) and
  Relay's existing shared folder.
- **Self-healing log.** Each drawing is summarised with its delete set and
  struct ranges. If a Relay resync drops a line, a lost local edit, a lost
  tombstone or a pending struct is published again from the device that still
  holds the state. A repair that cannot succeed is reported once instead of
  retried forever.
- **Compaction with a safety net.** A clear first asks every device known to
  the log to publish its history and acknowledge. A silent device blocks an
  automatic clear; a manual clear can name it as skipped after a warning.
  Every clear writes and verifies a local backup first, checks the compacted
  text against the live documents, and rolls back if the view does not hold
  it.
- **Merge-aware restore.** Restore appends only the records the current log is
  missing, keeps the current text as a prefix, and applies the recovered
  records to open drawings immediately.
- **Safe defaults and honest diagnostics.** Auto-clear is off by default. The
  multi-device clear protocol is on by default, but it can only see devices
  that announced themselves in the log; an old build, a paused device or a
  device that never opened the log stays invisible. Diagnostics show applied,
  repaired, dropped, unreadable, unsent, locked, epoch and device values so you
  can tell what happened.
- **Optional log encryption and a local unsent journal.** A passphrase
  encrypts new log lines with AES-256-GCM; lines your device cannot read count
  as locked and block clear or restore. Local updates are saved in a journal
  until their line is confirmed, so a reload or a lost line can republish them.
- **Setup check.** One command checks Relay, the log file, the view and whether
  Relay's saved settings list the log folder as shared.

## Requirements

- **Obsidian desktop 1.8.7** or newer (the minimum declared by Excalidraw
  2.29.4; Relay 0.8.12 itself declares 1.6.6). `manifest.json` sets
  `isDesktopOnly: true` because optional encryption uses Node's `crypto`.
  Mobile is not tested.
- [Relay](https://github.com/No-Instructions/Relay) **0.8.12** or newer, with
  the transport log inside a **shared folder**. Relay's API cannot report
  which folders are shared; this is a manual requirement.
- [Excalidraw](https://github.com/zsviczian/obsidian-excalidraw-plugin)
  **2.29.4** (the version whose public `excalidrawAPI`, `save` and view type
  this fork targets).
- Both devices run this plugin for live element updates. A device running only
  Relay + Excalidraw still receives the drawing through Relay's file sync, with
  the usual save latency.
- Use `.excalidraw.md` drawings. A `.excalidraw` file is a Relay **attachment**,
  so its drawing-file sync also needs attachment storage; the transport log is
  still a Markdown document. Test `.excalidraw` separately.

## Install

### BRAT (recommended)

1. Install [BRAT](https://github.com/TfTHacker/obsidian42-brat) in Obsidian.
2. Run **BRAT: Add a beta plugin for testing** and enter
   `Otterw1/synqra-relay`.
3. Enable **Synqra Relay** in **Settings → Community plugins**.

### Manual

Download `main.js`, `manifest.json` and `styles.css` from the
[latest release](https://github.com/Otterw1/synqra-relay/releases/latest) and
place them in `<vault>/.obsidian/plugins/synqra-relay/`. Reload Obsidian and
enable **Synqra Relay** in **Settings → Community plugins**.

To build from source, see [Development](#development).

## Quick start

1. In **Settings → Synqra Relay**, set **Transport log file** to a Markdown
   file inside a folder Relay shares (for example
   `Shared/synqra-relay-log.md`). Type the path or pick a vault folder from the
   suggestion list.
2. Run **Synqra Relay: Open transport view** and keep it in the sidebar. Closing
   it stops live updates.
3. On both devices, open the same `.excalidraw.md` drawing. Hover Relay's
   satellite button in the transport view header; it must read
   `<relay name> (connected)`.
4. Draw. The other device receives the elements live. The drawing file itself
   is still written by Excalidraw and synced by Relay's normal file sync; the
   log is the low-latency channel.

Run **Synqra Relay: Check setup** after step 1. It checks the Relay API and
version, whether the log file exists, whether the transport view loaded, and
whether Relay's saved settings list the log folder as shared. Relay's public
API still cannot confirm attachment; Relay's satellite button remains the
final check.

> [!TIP]
> Open **Show diagnostics** or watch the transport view for `Data lines`,
> `Applied updates`, `Repaired lines`, `Unsent history` and `Locked encrypted
> lines`. Use **Copy diagnostics** in a bug report; it shows whether Relay
> attached and what the log carries.

### Share a folder in Relay

Relay has no plugin call that shares a folder. Set it up in Relay:

1. In Relay, create or pick a folder in your vault for the shared log, for
   example `Shared`.
2. Share `Shared` through Relay's normal folder share flow. On the other
   device, accept the share and wait until the folder and its log file appear.
3. Keep **Transport log file** inside that folder on every device, for example
   `Shared/synqra-relay-log.md`.
4. Do not share your vault configuration folder (`.obsidian`). It holds this
   plugin's settings and passphrase, local backups and the unsent journal.
5. Open the transport view on both devices and check Relay's satellite button.

A demo GIF is not recorded yet. The plugin needs a live two-device run first,
so a recording would show real behavior.

## What it deliberately does not do

| Synqra feature | In Synqra Relay | Why |
|---|---|---|
| Markdown live editing + multi-cursor | no | Relay already syncs notes; a second editor binding would compete with Relay's own view |
| Excalidraw live elements | **yes**, through the log | the log carries a `Y.Map("excalidraw_elements")` per drawing |
| Server URL / password / room / admin | no | no server exists |
| Manifest, file ops, background sync | no | Relay owns file sync |
| Awareness / remote cursors | no | no awareness channel in Relay's public API |
| Presence list | no | only a user directory is exposed, not who is where |

## How a change travels

```text
Excalidraw view
  └─ Y.Map("excalidraw_elements")        (Synqra's element model)
       └─ Yjs update (batched, at most 50 ms)
            └─ log line appended to the transport view
                 └─ Relay patches requestSave → one Y.Text("contents") in Relay
                      └─ Relay server → other device
                           └─ Relay calls setViewData with the merged text
                                └─ RelayTransport applies the Yjs updates
                                     └─ reconcileExcalidrawElements → updateScene
```

Relay's public plugin API is exactly four methods (`relay-plugin-api.d.ts`,
`src/PublicAPI.ts`):

```ts
getUsers(): User[];
getCurrentUser(): User | null;
registerTextView(pluginId: string, viewType: string): void;
unregisterTextView(pluginId: string, viewType: string): void;
```

There is no document, content, update or presence channel. The only public
**bidirectional** channel is `registerTextView`: Relay attaches to every open
`TextFileView` whose view type is registered and patches that instance's
`setViewData` and `requestSave` (`src/LiveViews.ts`, `src/TextViewPlugin.ts`,
`src/TextViewRegistry.ts`). This is the same path Relay uses for Kanban and
other non-Markdown text views. The plugin registers one custom `TextFileView`
(`synqra-relay-transport`) that shows the log file and never lets a human edit
it.

## Reliability

### Self-healing history

A Yjs state vector is not enough to detect lost history. A deletion moves no
clock, a pending struct sits outside the state vector, and a surviving later
record hides a lost earlier one. Each loaded drawing is therefore summarised
with its Yjs delete set and struct ranges. The transport compares that summary
with what the log's records carry and republishes whatever is missing from this
device's copy.

The repair pass runs after a full parse, after a dropped line's retries run
out, before this device acknowledges a proposal and when a fenced clear starts.
It backs off 5 seconds between attempts and reports a
document once after four failed attempts in a minute. Reopening the transport
view gives it a fresh chance. A document
with an unresolved pending struct cannot be summarised; it stays reported as
`unresolved` until the missing dependency arrives from the log or a peer's
repair. See [docs/compaction-protocol.md](docs/compaction-protocol.md) for the
full design.

### Multi-device fenced clear

The clear protocol is on by default. Its state lives in a reserved Yjs document
inside the same log, so the line format does not change and older builds still
apply data lines.

- Each session writes a hello entry. The roster keeps at most 16 devices and
  keeps the newest hello per device. **Forget** appends a retire entry.
- A clear writes a proposal, freezes its own data writes, and waits for an ack
  from every other known device. A peer publishes missing history before it
  acks; a peer with unresolved history refuses with a reason.
- The clear is allowed only when this device's snapshot covers every ack's
  structs and delete sets. An ack that the snapshot does not cover does not
  count. A base audit also checks that the new snapshot, which removes an
  earlier epoch's base, is covered by this device.
- A silent device blocks an automatic clear. A manual clear lists the silent
  devices and asks for confirmation; if you continue, the epoch entry records
  them as skipped (`o`). Automatic clear never overrides.
- A log whose epoch is older than one this device has seen triggers a rollback
  warning and blocks automatic clear. A manual clear asks first.
- Pausing **Multi-device clear protocol** stops this device's announcements and
  acknowledgements. Automatic clear is blocked while paused; a manual clear
  behaves like an old local clear and says so.

Limits remain: a device that never opened the log, runs an older build, or
paused the protocol is invisible to the roster. A manual override can still
lose that device's unsent edits.

### Log size, clearing and backups

Every batched update appends a line, so the text Relay diffs grows with the
session. Compaction replaces that history with the transport header plus one
full-state Yjs update per drawing. Yjs updates are idempotent, so a client that
already has the history applies the snapshot as a no-op; a client that starts
from the compacted text rebuilds the same elements. Drawing files are not
touched.

- **Clear log when no drawing is open** is **off by default**. When enabled, it
  runs three seconds after the last Excalidraw pane on this device closes, only
  after a drawing has been opened this session. It is skipped while a line is
  unconfirmed or the transport view is closed or still loading. Turning it on
  asks for confirmation. With the protocol on, it also needs an ack from every
  known device and never overrides a refusal or a rollback warning.
- **Synqra Relay: Clear transport log** and the **Clear log** button run the
  same sequence immediately. The transport view must be open and loaded. With
  the protocol on, a manual clear can override silent devices after
  confirmation; the epoch entry records them as skipped.
- The log shows a notice when it reaches about 2,000 lines or 1 MB, and a
  stronger notice at about 10,000 lines or 5 MB. The notice only suggests a
  clear; it never rewrites the log.
- Before anything is replaced, the whole log is written to a local backup under
  `<config>/plugins/synqra-relay/backups/` and read back byte for byte. If that
  verification fails, the clear does not happen. Five backups per source log
  are kept, newest first.
- The compacted text is verified against the live Yjs documents: each snapshot
  line is replayed into a fresh document and its state vector must equal the
  source. If the view does not hold exactly the compacted text after the
  replacement, the previous text is put back and checked. When even that
  rollback cannot be verified, the plugin says so and points to **Restore from
  backup**.
- A local stroke or any change to the view text while the backup is being
  written cancels the clear. A remote update whose line a resync removes is
  still kept, because the snapshot is rebuilt from the drawings after the
  backup rather than from the pre-backup text.

**Restore is merge-aware.** It never writes a backup over the current log. Run
**Synqra Relay: Restore transport log from backup** or use **Restore from
backup** in settings; the chooser lists the timestamp, reason, record count and
size, and marks a copy from a different log path. Restore appends only the
records the current log is missing, keeps the current text as a prefix so Relay
sees an insertion, writes a pre-restore backup first, and applies the appended
records to open drawings immediately. Records with unusable Yjs bytes are
skipped; a backup with none left is reported as unreadable. A second restore of
the same backup is a no-op. A restore is refused while a line is unconfirmed,
just like a clear.

Backups live in this plugin's configuration folder, which normally sits outside
every folder Relay shares; the plugin cannot verify which folders those are, so
do not share the configuration folder. They use the log's format: plaintext
unless encryption was on, and an encrypted backup needs the same passphrase.
Removing the plugin removes them. A clear and a restore are also refused while
the log has encrypted lines this device cannot read.

### Optional log encryption

When **Log passphrase** is set, new log lines are encrypted with AES-256-GCM.
Older plaintext lines stay as they are until a clear rewrites the log with the
current passphrase. Every device that opens the log needs the same passphrase.
A line your device cannot decrypt is counted as `Locked encrypted lines`; while
locked lines exist, clear and restore are refused so an empty snapshot cannot
overwrite a log you cannot read. The passphrase is stored in this plugin's
local settings file, not in the shared log. Backups taken before the first
encrypted clear, and lines from before encryption, are still plaintext.
Encryption does not replace a trusted shared folder and a strong passphrase.

### Unsent update journal

Every local drawing update is also written to
`<config>/plugins/synqra-relay/unsent/<hash>.json` until its line is confirmed
in the log. After a reload, or when a repair republishes a lost line, the
saved update is applied again and queued for sending. Confirmed records are
pruned and compaction clears the journal. The journal is local to this device,
is plaintext, contains scene updates, and is removed with the plugin.

### Multi-pane drawings

If the same drawing is open in more than one pane, this plugin drives every
open pane and applies remote updates to all of them. The active pane is the
local writer; click a pane before you draw in it so it becomes active.

### Setup check

**Synqra Relay: Check setup** (in settings or the command palette) checks that
the Relay API is available and its version, whether the configured log file
exists, whether the transport view is loaded, and prints a shared-folder hint
from Relay's saved data when it can read it. It does not claim that Relay
attached; the satellite button stays the external gate.

### Moving the log

The plugin stores only the path. When that path is missing or holds only a
stale header at startup, it looks for another Markdown file in the vault with
the same name that opens with the transport header
(`<!-- synqra-relay transport v1 ... -->`). If exactly one such file exists,
the plugin adopts it, updates **Transport log file**, and shows a notice. Among
same-name candidates, the one with actual records wins over header-only strays;
two record-bearing logs are ambiguous and the plugin refuses to guess. A
configured file that lacks the transport header is refused rather than
appended to, so a mistyped path cannot corrupt a note. A rename is not
detected; update **Transport log file** or use the settings picker, which
switches an already-open transport view immediately.

A view that has not loaded its file yet, or whose content was cleared for a
file switch, is never allowed to overwrite the log. An early close or a plugin
reload therefore cannot replace a full log with an empty one.

### Latency

The plugin's own path is bounded, not instant: the binding notices a scene
change within 40 ms, the transport batches for at most 50 ms, and a completed
stroke is flushed immediately on pointer-up. One incoming Relay text update is
applied to the scene once, not once per log line. After the initial load, only
the newly appended log suffix is parsed; a rewritten or interleaved text falls
back to a full parse. If Relay's resync replaces the text and loses a local
line, the transport re-appends it after 100 ms instead of waiting for the 1.5 s
confirmation timer.

Everything after the append belongs to Relay: its text-view CRDT, the server
round trip, and delivery to the other device. The public API exposes no timing
for that leg, so total latency cannot be promised from here. Use the counters
to see which leg is slow:

- **`Applied updates` rises promptly but the canvas changes late.** The log
  arrived; the wait is in Excalidraw or Relay's drawing-file sync. Make sure the
  other device has this plugin enabled: without it, only the drawing file
  carries changes, at Excalidraw's save cadence, not the log's.
- **`Applied updates` itself rises late.** The wait is Relay's text sync. Check
  that both transport views show `<relay name> (connected)` and that the log is
  inside a shared folder.
- **Local `Data lines` rises but the other side's `Applied updates` stays put.**
  Relay did not attach the view or is offline; see the
  [failure table](docs/two-device-test.md#if-something-fails).

## Settings and commands

| Setting | Default | Meaning |
|---|---|---|
| Transport log file | `synqra-relay-log.md` | Markdown file carrying the Yjs log. Type a path or pick a vault folder from the suggestions; it must be in a shared folder. |
| Open transport view on startup | on | Opens the sidebar view Relay drives. |
| Show status bar | on | Shows `Synqra Relay: log open/...`; it never claims that Relay attached. |
| Clear log when no drawing is open | **off** | Compacts the log three seconds after the last Excalidraw pane closes, once a drawing has been opened this session. Off for multi-device safety; enabling asks for confirmation. A verified local backup is written first. With the protocol on, all known devices must acknowledge. |
| Multi-device clear protocol | on | Announces this device, acknowledges proposals and fences clears. Pausing blocks automatic clear and makes manual clears local-only. |
| Log passphrase | empty | Optional AES-256-GCM encryption for new log lines. Use the same value on every device that opens the log. Stored in local plugin settings. |

Commands: **Synqra Relay: Open transport view**, **Show diagnostics**,
**Check setup**, **Clear transport log**, and **Restore transport log from
backup**. The settings tab has the same **Check setup** and **Clear log**
buttons, a **Restore from backup** chooser, the device roster with **Forget**,
the passphrase field and the protocol toggle.

## Limits and risks

- **Relay does not confirm attachment.** `registerTextView` only accepts the
  registration; it does not say whether a document was found or a view attached.
  The diagnostics say `requested`, never `attached`. If the log is outside a
  shared folder, it saves locally and syncs nothing. The checklist uses Relay's
  own satellite button as the external attachment gate.
- **The log grows until it is compacted.** Every batched update appends a line.
  Compaction replaces the history with one full-state line per drawing, keeping
  the current scene and its tombstones. It is available on demand and opt-in
  for idle auto-clear (**Clear log when no drawing is open** is off by
  default). With the multi-device protocol on, a clear requires an ack from
  every known device; a silent device blocks automatic clear, and a manual
  **Clear anyway** records skipped devices but can still lose their unsent
  edits. A device that never opened the log, runs an older build, or paused the
  protocol is not in the roster, so clear when other clients are idle. Every
  clear writes and verifies a local backup, verifies the compacted text against
  the live documents, and rolls back when the view does not hold it. See
  [docs/compaction-protocol.md](docs/compaction-protocol.md).
- **Backups are local to this device.** They protect against a bad clear or
  restore, not against losing the device: a change that existed only in the log
  and never reached a drawing file is still gone if the device is lost. Five
  per source log are kept, and removing the plugin removes them.
- **Restore validation runs on the main thread.** Every candidate backup record
  is applied to a scratch Yjs document, then the appended records are replayed
  into the live drawings. A very large backup can briefly freeze Obsidian, so
  restore when the vault is idle.
- **Every drawing in the log is materialized as a Y.Doc when the log loads,
  and stays for the session.** A log with many large drawings uses memory in
  proportion; reset the file and reload Obsidian to release it. Keeping the
  document is deliberate: releasing it on unbind would lose the log state when
  the drawing is reopened.
- **A read-only shared folder receives but cannot send live updates.** Relay
  can keep the document in reading mode; its `requestSave` then resyncs instead
  of sending. The transport retries the line three times, then counts it as
  dropped. The drawing file still syncs through Relay's normal file sync, and
  the status bar and diagnostics show dropped lines.
- **Lines are retried only when Relay discards them.** While Relay's internal
  `tracking` flag is false, its patched `requestSave` calls `resync()` instead
  of sending the diff. A rewriting `setViewData` that no longer contains a
  just-appended line triggers a re-append after 100 ms, and a periodic check
  covers the rest. Yjs updates are idempotent, so a duplicate line is harmless.
  This detects lines Relay overwrote after attaching. If Relay never attached
  (log outside a shared folder), the line stays in the local view, is confirmed
  locally, and `Dropped` stays 0; only the other client's missing `Applied
  updates` reveals it.
- **The log is plaintext base64 scene data by default.** It sits in a shared
  note. Anyone who can read the shared folder can decode the drawing. Set
  **Log passphrase** on every device to encrypt new lines with AES-256-GCM;
  older lines and earlier backups stay plaintext until the log is cleared with
  encryption on. The passphrase is stored in this plugin's local settings file.
  A device without the passphrase counts lines as locked and cannot clear or
  restore.
- **The journal and backups are local copies.** The unsent journal holds
  recent local scene updates until they are confirmed and is plaintext;
  backups hold full logs and follow the log's format, so they can be encrypted.
  Both live in the plugin configuration folder and are removed with the plugin.
  Do not share that folder.
- **Only the active pane writes local edits.** All open panes of a drawing are
  updated from remote changes, but the active pane is the local writer. Click a
  pane before you draw in it so it becomes active.
- **The binding follows the drawing pane, not the active file.** Switching to a
  note or to the transport view keeps remote elements arriving while the
  drawing pane stays open. Closing that pane unbinds it.
- **The view must stay open.** Closing it stops the sink. Local Yjs docs keep
  working, but updates queue until the view is reopened.
- **No note binding, no cursors, no presence.** Those are Relay's or nobody's.
- **Attachment and delivery are unverified by the plugin.** Relay's API does
  not confirm attachment, so the checklist uses Relay's own satellite button;
  if a future Relay version changes it, replace the gate with another external
  signal. Unit tests use an in-memory sink. A status bar that says `log open`
  proves only that the plugin's own view loaded, never that Relay attached.

## Two-device test checklist

A build and 322 unit tests do not prove live delivery. Before you trust this
plugin with a real drawing, run the live test on two devices with a **copy** of
your vault. Relay's satellite button must read `<relay name> (connected)` on
both devices; canvas changes alone can come from Relay's file sync.

- [Full two-device checklist](docs/two-device-test.md): setup and checks T1–T11.
- [Pass gate](docs/two-device-test.md#pass-gate): what counts as working.
- [Latency run template](docs/two-device-test.md#recording-a-t1t2-latency-run):
  record both timings and read what they mean.
- [Failure table](docs/two-device-test.md#if-something-fails): symptom, meaning
  and check.
- [What to report](docs/two-device-test.md#what-to-report-after-the-run):
  diagnostics to copy.
- [Smoke test](docs/smoke-test.md): path picker, clearing, backups, restore and
  repair.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit, strict, no any
bun test            # unit tests
npm run build       # typecheck + minified main.js (external: obsidian, node:crypto)
bun run bench       # 5,000-line log benchmark and size warning check
```

The 322 tests cover the log codec, encrypted lines, document summaries with
delete sets and
struct ranges, the unsent check and repair scheduling (including retry
exhaustion, a lost earlier update and reopening a closed view), transport
batching, full replay and suffix-only ingestion, document retention, source
switching, corrupt-update skipping, dropped-line retry/counting, close-mid-retry
pausing, reset, element reconciliation, remote-winner tracking, API inspection,
settings normalization and migration, diagnostics text, moved-log detection,
the moved-log vault lookup, full-state log compaction with tombstone
round-trips, compaction verification and rollback, merge-aware restore,
backup creation/verification/retention per source log, the restore and clear
guards for in-flight or newly arrived lines, and the idle clear scheduler. They
also cover AES-256-GCM log encryption, the unsent journal, the log benchmark
and size thresholds, the setup check, multi-pane binding, protocol entries,
roster, coverage, base audit, pruning, and two in-memory clients doing fenced
clears, refusals, overrides, frozen-peer repair, reordered/dropped-line
convergence and journal restore. The
binding and view suites use a fake Obsidian module and fake `TextFileView`; the
provisioning suite drives a fake vault. They still do not cover the real
Obsidian view lifecycle, the folder picker, Relay or mobile.

Tests live in `tests/` at the repository root; `bun test` runs the whole suite.
For a short manual check of the path picker, **Clear transport log**, the
opt-in idle auto-clear, backup restore and unsent-history repair, see
[docs/smoke-test.md](docs/smoke-test.md). The protocol design and rollout notes
are in [docs/compaction-protocol.md](docs/compaction-protocol.md). A recorded
demo GIF is still pending a live two-device run.

### Evidence

<details>
<summary>Version and source notes</summary>

Relay 0.8.12 / `main` (`4ac4c16`):

- `relay-plugin-api.d.ts`, `src/PublicAPI.ts`: the four `api.v0` methods.
- `src/LiveViews.ts`: `getViews()` creates a `LiveView` for a `TextFileView`
  whose file is in a shared folder and whose view type is registered;
  `LiveView.attach()` creates a `TextFileViewPlugin` for a non-Markdown view
  and `setConnectionDot()` mounts Relay's view action in that view's header.
- `src/components/ViewActions.svelte`: the satellite button's `aria-label` is
  `${relay name} (connected)` or `${relay name} (disconnected)`.
- `src/TextViewPlugin.ts`: `install()` patches `setViewData` and `requestSave`;
  `applyDataToView()` calls `setViewData`; `requestSave` sends `CM6_CHANGE` and
  falls back to `resync()` while not tracking.
- `src/TextViewRegistry.ts`: `iterateTextFileViews()` visits every open
  `TextFileView` whose view type is registered; `canvas` is excluded.

Synqra 0.1.7 (`e6ae5f2`):

- `src/editor/excalidrawBinding.ts`: `Y.Map("excalidraw_elements")`, 40 ms
  change detection, active-element protection.
- `src/editor/excalidrawReconcile.ts`: the version/nonce reconciliation ported
  to `src/excalidraw/Reconcile.ts` (MIT, attribution kept in the file).

Excalidraw 2.29.4 (`198b85d`):

- `src/view/ExcalidrawView.ts`: `excalidrawAPI`, `save`, `updateScene`, and the
  `setViewData` guard for an already loaded file.
- `src/core/managers/fileModifyRouting.ts`: external file changes use
  `incremental-sync` for `.md` drawings and `raw-reload` for `.excalidraw`.

</details>

## License

MIT. See [LICENSE](LICENSE). Synqra is MIT, copyright MaksVyte; the element
reconciler and the binding structure are derived from it. `relay-plugin-api.d.ts`
is copied from Relay (MIT). This project is not affiliated with Obsidian,
Relay, Excalidraw or Synqra.

The repository's `main` branch carries Synqra Relay. The earlier non-Synqra
`excalidraw-relay-sync` plugin is preserved on the `relay-sync` branch.
