# Two-device test checklist

[Back to README](../README.md)

This is the gate. "Built and unit-tested" is not "working"; this checklist is
what turns one into the other. Run it on two devices. Two Obsidian windows on
one machine do not exercise Relay's transport. For the path picker, clearing,
backups, restore and unsent-history repair checks, use
[smoke-test.md](smoke-test.md).

## 0. Prepare the test vault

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

## 1. Establish a clean shared log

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

## 2. Seed one drawing from A

1. On A only, create `SynqraRelayTest/Test.excalidraw.md`. Draw one rectangle,
   label it `A1`, and let Excalidraw save (wait for its save indicator, or
   press `Ctrl/Cmd+S`).
2. Wait until B sees the drawing file in the file explorer. Do **not** open it
   on B yet.
3. On B, open `Test.excalidraw.md`.
4. Expected on B: the rectangle is visible, and diagnostics show `Data lines`
   ≥ 1, `Drawings in log` ≥ 1 and `Applied updates` ≥ 1. The file alone could
   show the rectangle; the log counters are what show replay.

## 3. Core delivery checks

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
| **T10** Fenced clear (optional) | Both transport views are open and connected; both drawings are open and idle. On A, run **Clear transport log**. Wait for B to update, then draw one new shape on B and check it reaches A live. | A reports the log was compacted and fenced at epoch 1. Both views show the same smaller `Data lines` without a reopen. Both **Show diagnostics** show the protocol section: epoch 1, devices 2 known (this device plus the other short id), clearing idle, no locked lines. B's new shape reaches A live and B's `Applied updates` rises. |
| **T11** Silent device refusal (optional) | Close B's transport view. On A, run **Clear transport log**. If a confirmation offers to clear without every device, choose **Cancel**. Then reopen B's transport view and wait for the satellite and loaded log, and clear on A again. | First attempt: A says the log was not cleared because B did not acknowledge, naming B's short id, and the data lines are unchanged (the proposal entry stays in the log). After B is back, the second attempt succeeds as in T10. (With B's view closed, B does not ack automatically; do not override unless you intend to test the skipped-device path.) |

## Pass gate

The live path is observed working only when T1–T7 pass (T8–T11 as
available), each live check has Relay's satellite button reading
`<relay name> (connected)`, no check except T9 reports dropped or unreadable
lines (T9's drop is the expected read-only result), and both transport views
converge on the same `Data lines`. Two matching canvas screenshots are not
enough: Relay's file sync can produce that without this plugin.

## Recording a T1/T2 latency run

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

## If something fails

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

## What to report after the run

Copy diagnostics from both devices (**Show diagnostics** → **Copy
diagnostics**) and include:

- Obsidian, Relay, Excalidraw and Synqra Relay versions plus platform;
- each test result and, for T1/T2, the `Applied updates` before and after;
- both final `Data lines` counts;
- whether B changed while nothing was reopened;
- console warnings or errors, if any.

Without these, a "works" report cannot be separated from Relay's file sync.
