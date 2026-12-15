<div align="center">

# Synqra Relay

**Live Excalidraw collaboration inside Obsidian, carried by Relay.**

No extra server. No separate WebSocket transport. No room code. Your drawings stay in your vault.

[![Download latest release](https://img.shields.io/badge/Download-latest%20release-6C5CE7?style=for-the-badge&logo=github&logoColor=white)](https://github.com/Otterw1/synqra-relay/releases/latest)
[![Latest release](https://img.shields.io/github/v/release/Otterw1/synqra-relay?style=for-the-badge&label=release&color=22c55e)](https://github.com/Otterw1/synqra-relay/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-0ea5e9?style=for-the-badge)](LICENSE)
[![Obsidian 1.8.7+](https://img.shields.io/badge/Obsidian-1.8.7%2B-7c3aed?style=for-the-badge&logo=obsidian&logoColor=white)](https://obsidian.md)

[Install](#install) · [Quick start](#quick-start) · [Why Synqra Relay](#why-synqra-relay) · [Two-device checklist](#two-device-test-checklist) · [Smoke test](docs/smoke-test.md) · [Protocol design](docs/compaction-protocol.md)

</div>

> [!WARNING]
> **Test this release in a copy of your vault first.** The 226 unit tests and
> the build pass, but they use an in-memory Relay sink and a fake Obsidian API.
> A two-device run on an earlier build saw live updates work but arrive slowly;
> the plugin-side latency fixes and the unsent-history repair have not been
> re-tested on two real devices since. The
> [two-device test checklist](#two-device-test-checklist) below is the live
> gate. Use a copy of your vault and keep a ZIP backup.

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
- **Compaction with a safety net.** Compact the log to one full-state line per
  drawing, manually or after the last drawing pane closes. Every clear writes
  and verifies a local backup first, checks the compacted text against the
  live documents, and rolls back if the view does not hold it.
- **Merge-aware restore.** Restore appends only the records the current log is
  missing, keeps the current text as a prefix, and applies the recovered
  records to open drawings immediately.
- **Safe defaults and honest diagnostics.** Auto-clear is off by default
  because a clear cannot see other devices. Diagnostics show applied,
  repaired, dropped, unreadable, unsent and stuck values so you can tell what
  happened.

## Requirements

- Obsidian **1.8.7** or newer (the minimum declared by Excalidraw 2.29.4;
  Relay 0.8.12 itself declares 1.6.6).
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

> [!TIP]
> Open **Show diagnostics** or watch the transport view for `Data lines`,
> `Applied updates`, `Repaired lines` and `Unsent history`. Use **Copy
> diagnostics** in a bug report; it shows whether Relay attached and what the
> log carries.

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

The repair pass runs after a full parse and after a dropped line's retries
run out. Later protocol phases, not shipped yet, will also run it before an
acknowledgement. It backs off 5 seconds between attempts and reports a
document once after four failed attempts in a minute. Reopening the transport
view gives it a fresh chance. A document
with an unresolved pending struct cannot be summarised; it stays reported as
`unresolved` until the missing dependency arrives from the log or a peer's
repair. See [docs/compaction-protocol.md](docs/compaction-protocol.md) for the
full design.

Epochs, peer acknowledgements and the coordinated fenced clear are **design
only**. Clears still use a local backup and no peer knowledge, and auto-clear
stays off by default. A clear on another device can replace the log before
the device holding the lost history repairs it.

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
  asks for confirmation.
- **Synqra Relay: Clear transport log** and the **Clear log** button run the
  same sequence immediately. The transport view must be open and loaded.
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
do not share the configuration folder. They are plain text, like the log
itself, and removing the plugin removes them.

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
  Relay did not attach the view or is offline; see the failure table in the
  checklist.

## Settings and commands

| Setting | Default | Meaning |
|---|---|---|
| Transport log file | `synqra-relay-log.md` | Markdown file carrying the Yjs log. Type a path or pick a vault folder from the suggestions; it must be in a shared folder. |
| Open transport view on startup | on | Opens the sidebar view Relay drives. |
| Show status bar | on | Shows `Synqra Relay: log open/...`; it never claims that Relay attached. |
| Clear log when no drawing is open | **off** | Compacts the log three seconds after the last Excalidraw pane closes, once a drawing has been opened this session. Off for multi-device safety; enabling asks for confirmation. A verified local backup is written first. |

Commands: **Synqra Relay: Open transport view**, **Show diagnostics**,
**Clear transport log**, and **Restore transport log from backup**. The
settings tab has the same **Clear log** button and a **Restore from backup**
chooser.

## Limits and risks

- **Relay does not confirm attachment.** `registerTextView` only accepts the
  registration; it does not say whether a document was found or a view attached.
  The diagnostics say `requested`, never `attached`. If the log is outside a
  shared folder, it saves locally and syncs nothing. The checklist uses Relay's
  own satellite button as the external attachment gate.
- **The log grows until it is compacted.** Every batched update appends a line.
  Compaction replaces the history with one full-state line per drawing, keeping
  the current scene and its tombstones. It is opt-in (**Clear log when no
  drawing is open** is off by default) and available on demand. It cannot see
  other devices: if another client is mid-session, its unsent history can be
  replaced by this device's snapshot, so clear when the other clients are idle.
  The summaries and the repair pass are shipped, so a lost line is published
  again; the fenced clear that would close this gap is designed, not shipped.
  See [docs/compaction-protocol.md](docs/compaction-protocol.md). Every clear
  writes and verifies a local backup, verifies the compacted text against the
  live documents, and rolls back when the view does not hold it.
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
- **The log is plaintext base64 scene data.** It sits in a shared note. Anyone
  who can read the shared folder can decode the drawing.
- **One view per drawing is driven.** If the same drawing is open in two panes,
  the active pane's view wins; the other pane is not updated by this plugin.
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

This is the gate. "Built and unit-tested" is not "working"; this checklist is
what turns one into the other. Run it on two devices. Two Obsidian windows on
one machine do not exercise Relay's transport. For the path picker, clearing,
backups, restore and unsent-history repair checks, use
[docs/smoke-test.md](docs/smoke-test.md).

### 0. Prepare the test vault

- [ ] **Copy the vault.** Test the copy, not the only copy, and keep a ZIP
  backup. The log carries base64 drawing data and a bad test can leave a
  confusing scene.
- [ ] Both devices run Obsidian 1.8.7+, Relay 0.8.12+, Excalidraw 2.29.4+ and
  the same `main.js`, `manifest.json` and `styles.css`.
- [ ] Both devices are signed in to Relay. Ideally use two Relay users: A owns
  the relay, B joins with its share key. The same account on two devices is a
  weaker smoke test.
- [ ] A folder named `SynqraRelayTest` is added to the relay on A and joined on
  B. Both devices show it as a shared, connected Relay folder.
- [ ] Turn off every other file sync for the test copy (Obsidian Sync, iCloud,
  Dropbox, Syncthing, ...). If another sync writes `SynqraRelayTest`, a
  "working" result may come from that sync instead of Relay.
- [ ] In **Settings → Synqra Relay**, set **Transport log file** to a
  **fresh** path such as `SynqraRelayTest/synqra-relay-log-run1.md` on both
  devices. Do not reuse a path from an earlier run: Relay may still hold a
  document for it. Leave **Open transport view on startup** on.
- [ ] Never open the log as a normal note and never type in it. It must stay in
  the custom transport view.
- [ ] Relay's own **satellite button** in the transport view header is the
  external attachment gate. Hover it and read the tooltip; it must say
  `<relay name> (connected)`. It is Relay's view action, not this plugin's UI.
  A missing or disconnected button means Relay did not attach the log, so the
  transport counters below prove nothing.

### 1. Establish a clean shared log

1. On B, disable **Synqra Relay** in **Settings → Community plugins**. Leave
   Relay enabled. On A, leave Synqra Relay enabled.
2. Close the transport view on both devices (close the sidebar tab), then
   **quit and reopen Obsidian on both.** The plugin keeps parsed documents for
   the session; without a restart, an old in-memory log can survive into the
   new run and `Drawings in log` will not return to 0.
3. Start A first. With **Open transport view on startup** on, its view opens by
   itself; otherwise run **Synqra Relay: Open transport view**. A creates the
   fresh log. Hover Relay's satellite button and wait for
   `<relay name> (connected)`.
4. Start B with Synqra Relay still disabled. Wait until
   `SynqraRelayTest/synqra-relay-log-run1.md` appears in B's file explorer.
5. Enable **Synqra Relay** on B. Its transport view opens and loads the synced
   file (or run **Open transport view**). Hover the satellite button and wait
   for `<relay name> (connected)`.
6. Expected on both: the view says `Log loaded: yes`, `Data lines: 0`; the
   status bar says `Synqra Relay: log open, 0 drawings`. Diagnostics show
   `API: available`, `Text-view registration: requested` and `View: open`.

### 2. Seed one drawing from A

1. On A only, create `SynqraRelayTest/Test.excalidraw.md`. Draw one rectangle,
   label it `A1`, and let Excalidraw save (wait for its save indicator, or
   press `Ctrl/Cmd+S`).
2. Wait until B sees the drawing file in the file explorer. Do **not** open it
   on B yet.
3. On B, open `Test.excalidraw.md`.
4. Expected on B: the rectangle is visible, and diagnostics show `Data lines`
   ≥ 1, `Drawings in log` ≥ 1 and `Applied updates` ≥ 1. The file alone could
   show the rectangle; the log counters are what show replay.

### 3. Core delivery checks

Record B's `Applied updates` before each check. Do not reopen or reload the
drawing during a check: the point is to watch an open view change. Keep the
drawing pane open on both devices; switching to a note or to the transport view
keeps it bound, but closing the pane unbinds it. Read the transport view's live
status block, or close and reopen **Show diagnostics** for each snapshot: the
modal does not update itself.

| # | Do this | Pass when |
|---|---|---|
| **T1** A → B | Both drawings and both transport views are open. Confirm Relay's satellite button reads `<relay name> (connected)` on both. On A, draw a new ellipse. Poll B for up to 10 s. A line that Relay rewrites before its save guard exits is re-appended within about 100 ms; the 1.5 s timer is only a fallback. | The satellite stays connected, B shows the ellipse **and** B's `Applied updates` increased; after the merge settles, `Data lines` also increased. If only the canvas changed, that was Relay's normal file sync, not this plugin. A counter increase while the satellite is missing or disconnected is not evidence either: Obsidian may have reloaded the log from disk. |
| **T2** B → A | Repeat T1 in the other direction with a new star on B, including the connected-satellite check on both. | A shows the star **and** A's `Applied updates` increased while the satellite stayed connected. |
| **T3** Concurrent different elements | Confirm both satellites are connected. Within about 1 s, draw a rectangle on A and an ellipse on B. Wait up to 10 s. | Both scenes contain both new elements, both `Applied updates` counts increased while the satellites stayed connected, and after another 10 s both transport views report the same `Data lines`. |
| **T4** Same element conflict | Confirm both satellites are connected. Both show the same rectangle. A moves it while B changes its color, as close together as possible. Wait up to 10 s. | Both devices show the same final rectangle, with the same position and color, and the satellites stayed connected. One edit may be lost; that is expected because one element is one Y.Map value. Divergence is a failure. |
| **T5** Deletion | On A, delete the rectangle. Confirm both satellites are connected, then poll B for up to 10 s. | B removes it without reopening, and B's `Applied updates` increased while the satellite stayed connected. Reopen B's drawing; the rectangle must not return. |
| **T6** Closed transport view | Close B's transport view; B's status must say `transport closed` and the satellite button disappears. Draw a star on A and wait 10 s. Reopen B's transport view and wait for the satellite; the drawing pane should still be open and bound. | While B's view is closed, B's `Applied updates` does **not** change. (B's canvas may still update from Relay's file sync; that is not the log path.) After reopening and clicking the drawing tab, the satellite reads connected, the log loads, `Applied updates` catches up and the scenes match. |
| **T7** Restart | Before quitting, confirm both diagnostics show no `Unreadable lines` or `Dropped lines`. Quit and reopen Obsidian on both; open both transport views and the drawing, then click each drawing tab so it is active. | Both report the same `Data lines`; the drawing is unchanged; the satellites read connected; one more edit on A still reaches B live. (Counters reset on restart, so the pre-quit check is the one that counts.) |
| **T8** Negative control (recommended) | On B only, change the transport log path to a folder **outside every Relay-shared folder**, e.g. `NotShared/synqra-relay-log-b.md`, and run **Open transport view**. Confirm in Relay settings that no shared folder contains `NotShared`. If the vault root is the only shared folder, skip T8 or use a separate test vault whose root is not shared. Draw on A and wait 10 s. Then revert B's path and reopen the shared log. | B's satellite button disappears, and B's `Applied updates` does **not** increase while pointed at the unshared file. Its `Data lines` may rise once because B's own drawing is seeded into that local file; ignore that. After reverting, the satellite returns and `Applied updates` catches up. If B receives A's lines from an unshared file, something else is syncing it and the test setup is invalid. |
| **T9** Read-only share (optional) | With the shared log already on B, make B a read-only member (if your Relay plan supports it) and draw on B. Wait about 10 s. | B's `Dropped lines` rises after retries and A receives no B element through the log. Relay may or may not render the satellite in reader mode depending on its version, so use `Dropped` here, not the satellite. The drawing file may still fail to save through Relay; that is a limitation, not a live-update pass. |

<details>
<summary><strong>Recording a T1/T2 latency run</strong> (click to open)</summary>

Use this when the question is whether the remaining delay is Relay's text leg
or the drawing file's own save/sync. Counters reset on reload; record them, do
not compare across a restart.

1. Install the same `main.js`, `manifest.json` and `styles.css` on both
   devices. Quit Obsidian completely before copying on Windows; a running app
   keeps `main.js` open.
2. In **Settings → Synqra Relay**, set both devices to the same **fresh** path
   inside a folder Relay shares, for example
   `SynqraRelayTest/synqra-relay-log-run2.md`. Do not rely on moved-log
   adoption for a timed run. For a fresh path, run section 1 first with B's
   plugin disabled until A's log appears on B; otherwise B can create an empty
   file before Relay delivers A's.
3. Quit and reopen Obsidian on both so the counters start at zero. Start A,
   then B. On both, open the drawing and the transport view, and click the
   drawing tab so it is active. Hover Relay's satellite button on the
   transport view; it must read `<relay name> (connected)`.
4. On the receiving device, run **Show diagnostics** and record the "before"
   row, then close it. The modal is a snapshot and does not update itself.
5. On the sending device, draw one ellipse. Start a stopwatch when the stroke
   ends.
6. On the receiver, reopen **Show diagnostics** for each reading (or watch the
   transport view's live status block) and note the seconds until
   **`Applied updates`** rises and the separate seconds until the canvas shows
   the ellipse.
7. Wait until both transport views report the same **`Data lines`** (up to
   10 s), then record the "after" reading and the sender's `Data lines`.
8. Repeat in the other direction with a star: T2.

| Reading | T1 before | T1 after | T2 before | T2 after |
|---|---|---|---|---|
| Receiver `Applied updates` | | | | |
| `Data lines` on sender / receiver | | | | |
| `Retried lines` | | | | |
| `Dropped lines` | | | | |
| `Unreadable lines` | | | | |
| `Pending batches` | | | | |
| satellite connected throughout? | | | | |
| seconds until `Applied updates` rose | | | | |
| seconds until the canvas changed | | | | |

What the two timings mean:

- **`Applied updates` rises within about a second and the canvas changes at the
  same moment.** The transport leg is healthy. Any visible delay after that is
  the drawing file's own save/sync, not the log.
- **`Applied updates` rises, but the canvas does not.** The log arrived; the
  wait is in reconciliation, `updateScene` or Excalidraw rendering. Record
  whether the drawing pane is open and active, and any console warnings.
- **`Applied updates` rises late (seconds).** Relay's text leg is the delay:
  its CRDT merge, server round trip and `setViewData` delivery. The plugin's
  own budget before the append is at most 40 ms detection + 50 ms batching.
- **The canvas changes, but `Applied updates` does not.** That was Relay's
  drawing-file sync, not this plugin. It is not a pass.
- **`Data lines` grows, but `Applied updates` stays flat.** The records were
  already seen or unreadable; check `Unreadable lines`.
- **`Retried lines` rises.** Relay rewrote the text before its tracking flag
  was set and a line was re-appended; that costs about 100 ms, not seconds.
- **`Pending batches` stays above 0.** The view is not accepting lines; it is
  closed or not loaded.

</details>

**Pass gate:** the live path is observed working only when T1–T7 pass (T8 and
T9 as available), each live check has Relay's satellite button reading
`<relay name> (connected)`, no check except T9 reports dropped or unreadable
lines (T9's drop is the expected read-only result), and both transport views
converge on the same `Data lines`. Two matching canvas screenshots are not
enough: Relay's file sync can produce that without this plugin.

### If something fails

| Symptom | What it means | Check |
|---|---|---|
| `Relay not found` | `api.v0` is not published | Relay is installed, enabled, version ≥ 0.8.12 and has fired `system3-relay:api-ready`; reload Obsidian. |
| `Relay registration missing` | `registerTextView` is missing or returned false | Relay version (≥ 0.8.12); reload Relay. |
| `transport closed` | The sidebar view is not open | Run **Open transport view** and keep it open. |
| No Relay satellite button, or it says disconnected | Relay did not attach the log | The log is outside a shared folder, Relay is logged out or offline, the folder is read-only, or registration is missing. Fix the folder/login first; local counters are not delivery evidence. |
| `loading log` never clears | The view did not load the file | Check the path, that it is a `.md` file and that the file exists; reopen the view. |
| No new `Data lines` on A while drawing | The drawing is not bound to the transport | Click the drawing tab to rebind it; reopen the pane if it was closed. Confirm Excalidraw 2.29.4 and check the console for binding warnings. |
| A's `Dropped lines` rises | Relay attached and then discarded lines after retries | The folder is read-only, or Relay's resync keeps overwriting the line. Check folder permissions and Relay's own status. |
| A's counters rise, B's `Applied updates` stays 0, A's `Dropped` stays 0 | Relay never attached; the line stayed in A's local view and looked confirmed | The log is probably outside a shared folder. Check the configured path and the folder's Relay membership; A's local `Data lines` is not proof of delivery. |
| B's `Applied updates` rises but the canvas does not | The log arrives; reconciliation or `updateScene` does not | Keep the drawing pane open (switching to a note is fine), use Excalidraw 2.29.4+, and check the console for `[Synqra Relay]` warnings. |
| The canvas changes but `Applied updates` does not | Relay's normal file sync, not this plugin | Do not count it. Repeat T1 and watch `Applied updates`. |
| `Unreadable lines` rises | A log line is malformed or its Yjs bytes are unusable | Do not edit the log. With all clients closed, delete and recreate it; saved drawings are unaffected, live session state is lost. |
| `Unsent history` does not fall to 0 | The view or Relay is dropping repaired lines, or an unresolved struct has no dependency | Check `Stuck repairs`, the notice, the satellite button and the console. Bring the device that holds the missing update back with its transport view open. |
| `Data lines` differ after 10 s | Relay is not merging the transport text | Check Relay login, folder connection and that B's view is on the same path. Stop until this converges. |
| The log grows quickly | Expected between compactions: one line per batched update | Run **Clear transport log** after closing the drawings, or enable **Clear log when no drawing is open** to compact after the last pane closes. |

### What to report after the run

Copy diagnostics from both devices (**Show diagnostics** → **Copy
diagnostics**) and include:

- Obsidian, Relay, Excalidraw and Synqra Relay versions plus platform;
- each test result and, for T1/T2, the `Applied updates` before and after;
- both final `Data lines` counts;
- whether B changed while nothing was reopened;
- console warnings or errors, if any.

Without these, a "works" report cannot be separated from Relay's file sync.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit, strict, no any
bun test            # unit tests
npm run build       # typecheck + minified main.js
```

The 226 tests cover the log codec, document summaries with delete sets and
struct ranges, the unsent check and repair scheduling (including retry
exhaustion, a lost earlier update and reopening a closed view), transport
batching, full replay and suffix-only ingestion, document retention, source
switching, corrupt-update skipping, dropped-line retry/counting, close-mid-retry
pausing, reset, element reconciliation, remote-winner tracking, API inspection,
settings normalization and migration, diagnostics text, moved-log detection,
the moved-log vault lookup, full-state log compaction with tombstone
round-trips, compaction verification and rollback, merge-aware restore,
backup creation/verification/retention per source log, the restore and clear
guards for in-flight or newly arrived lines, and the idle clear scheduler. The
binding and view suites use a fake Obsidian module and fake `TextFileView`; the
provisioning suite drives a fake vault. They still do not cover the real
Obsidian view lifecycle, the folder picker or Relay.

Tests live in `tests/` at the repository root; `bun test` runs the whole suite.
For a short manual check of the path picker, **Clear transport log**, the
opt-in idle auto-clear, backup restore and unsent-history repair, see
[docs/smoke-test.md](docs/smoke-test.md). The protocol design is in
[docs/compaction-protocol.md](docs/compaction-protocol.md).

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
