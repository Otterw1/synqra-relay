# Obsidian smoke test: log path, clearing, backups, restore and repair

Use a **copy** of a vault with Relay and Excalidraw enabled, and keep **Show
diagnostics** open.

## Setup

1. Create `SynqraSmoke/` and `SynqraSmoke/alt/` in a folder Relay shares.
2. Set **Settings → Synqra Relay → Transport log file** to
   `SynqraSmoke/synqra-relay-log.md`.
3. Leave **Clear log when no drawing is open** **off** (the default).
4. Run **Synqra Relay: Open transport view**; leave it open.
5. Open an `.excalidraw.md` drawing and draw a rectangle. Wait for `Data lines`
   to rise, then wait about 5 seconds so the last line is confirmed.

## 1. Path picker switches the open view

1. Click **Transport log file**, then pick `SynqraSmoke/alt` (clear the field
   and type `SynqraSmoke` if the folder list is empty). The file name stays
   `synqra-relay-log.md`.
2. Do not close or reopen the transport view. Expect a "switched" notice and
   `Log file: SynqraSmoke/alt/synqra-relay-log.md`.
3. Click the drawing tab, draw again, and confirm `Data lines` rises.

## 2. Clear log command, backup and refusal

1. Close every Excalidraw pane; leave the transport view open. Wait 5 seconds
   so the last line is confirmed.
2. Run **Synqra Relay: Clear transport log**. If it says the log is still
   settling, wait and run it again.
3. Expect "transport log compacted; the previous log is backed up locally";
   `Data lines` drops to one per drawing with state (normally `Drawings in
   log`, which can be higher for an empty document); `Pending batches` is 0;
   unreadable/dropped counts do not rise.
4. Reopen the drawing: the scene is intact.
5. In **Settings → Synqra Relay → Backups**, click **Choose backup...**. There
   must be at least one entry marked "before a clear", with a record count and
   size. Cancel the chooser.
6. Close the transport view and run the command again. It must refuse and
   change nothing.

## 3. Auto-clear when no drawing is open

1. Reopen the transport view. Turn on **Clear log when no drawing is open**:
   a confirmation modal must appear. Cancel it once and confirm the toggle
   stays off; turn it on again and confirm.
2. Open two drawings and edit both. Close one pane and wait 10 seconds;
   `Data lines` must not collapse while a drawing remains open.
3. Close the last Excalidraw pane and wait 10 seconds. `Data lines` must drop to
   one per drawing with state without running the command, and a new "before a
   clear" backup must appear in the chooser.
4. Reopen a drawing: the scene is intact.
5. Turn the setting off again after the test.

## 4. Merge-aware restore

1. Open the backup chooser and **Merge** the newest "before a clear" entry.
   Expect a "merged N record(s) from the backup into the log; the current log
   was kept" notice; `Data lines` rises by N, the scene is unchanged, and
   unreadable/dropped counts do not rise.
2. Merge the same backup again. Expect "the log already contains every usable
   record in that backup" and an unchanged `Data lines`.
3. Close the transport view, then run **Restore transport log from backup**.
   It must refuse because the view is not loaded.
4. Reopen the view and the drawing: the scene is still intact.

## 5. Unsent-history repair

These checks prove that a device republishes history its Yjs document still
holds when the shared log loses it. Each case removes log lines on purpose to
simulate a Relay resync that drops them. Use the copy vault only.

**Editing the log safely.** Close the transport view on both devices first and
wait 2 seconds so its last save is on disk. Use a plain text editor outside
Obsidian that keeps the file's UTF-8 encoding and line endings (for example,
VS Code or Notepad++), not Obsidian. Delete only the named line(s); do not
change the header, an earlier line or any other text. Save, then confirm in a
text editor that the log file on the other device has the same text before you
continue; Relay may need a few seconds to copy the edit. If the other file does
not change within about 10 seconds, make the same edit on that device too with
both transport views closed.

Start each case on a fresh log path in `SynqraSmoke/` (for example
`SynqraSmoke/synqra-repair-drop.md`) and a fresh drawing. Set **Transport log
file** on both devices, open the transport view on both, and wait for
`Data lines: 0` on both. Create and open the drawing on A, wait for it to
appear on B, open it on B, and click each drawing tab so it is active. Confirm
Relay's satellite button reads `<relay name> (connected)` on both. Keep the
drawing pane open on both devices unless a step says otherwise. After every
draw or delete, wait about 5 seconds for `Pending batches: 0` on both.

In all three cases `Drawings in log` stays at 1 for the drawing, and
`Unreadable lines` and `Dropped lines` stay at 0 on both devices.

### 5A. Dropped log line

1. On A, draw one rectangle. Wait until B shows it, both views report the same
   `Data lines`, and `Pending batches` is 0 on both. Record that line count as
   **N** and record B's `Applied updates`. On both devices, **Show
   diagnostics** must show `Unsent history: 0 documents, 0 tombstone ranges, 0
   unresolved`, `Repaired lines: 0` and `Stuck repairs: 0`.
2. Close the transport view on both devices; leave the drawing panes open.
   Wait 2 seconds. In a text editor on A, delete the **last line that starts
   with `<!--synqra-relay:`** from the repair log file. Leave the header and
   every earlier line. Save and confirm the line is gone from the log file on
   B as described above.
3. Reopen the transport view on A only. Wait about 5 seconds for the repair
   pass (it starts about 1.2 seconds after the full parse). On A expect
   `Data lines: N` again, `Repaired lines: 1`, `Pending batches: 0`,
   `Unsent history: 0 documents, 0 tombstone ranges, 0 unresolved`,
   `Stuck repairs: 0`, `Dropped lines: 0` and `Unreadable lines: 0`. The
   rectangle is still visible. A quick check before the repair runs shows
   `Unsent history: 1 documents` with `0 unresolved` and 0 or more tombstone
   ranges; a lost line that overwrote an earlier value of the same element
   adds a tombstone range.
4. Wait until B's log file shows N data lines again, then reopen B's transport
   view. On B expect `Data lines: N` (the same as A), `Repaired lines: 0`,
   `Pending batches: 0`,
   `Unsent history: 0 documents, 0 tombstone ranges, 0 unresolved`,
   `Stuck repairs: 0`, `Dropped lines: 0` and `Unreadable lines: 0`. B's
   `Applied updates` can stay the same or rise by 1: the repair can re-send the
   exact update B already applied. Use `Data lines`, `Repaired lines` and
   `Unsent history` as the pass signals. The rectangle is unchanged.

### 5B. Lost tombstone

The plugin stores an Excalidraw deletion as a tombstone value (a new log record
that overwrites the element), and Yjs also records a delete-set range for the
overwritten value. Both must survive.

1. On A, draw one rectangle. Wait until B shows it, both views report the same
   `Data lines`, and `Pending batches` is 0 on both. Record that line count as
   **N**. Diagnostics on both must show no unsent history and
   `Repaired lines: 0`.
2. Close only A's transport view. Leave B's transport view and both drawing
   panes open. On B, delete the rectangle. Wait until B no longer shows it,
   `Pending batches` is 0, and `Data lines` on B rises to **N + M** (normally
   M = 1; some strokes or redraws add more). Record M. B's diagnostics show
   `Repaired lines: 0`; the tombstone line is still in the log, so nothing is
   unsent yet.
3. Close B's transport view. Wait 2 seconds. In a text editor on B, delete
   the **last M lines that start with `<!--synqra-relay:`** (the lines added
   by the delete). Save and confirm both log files are back to N data lines.
   A's document still holds the rectangle; B's document holds the tombstone
   even though the text no longer does.
4. Reopen B's transport view only. Before the repair check, a quick look shows
   `Unsent history: 1 documents, 1 tombstone ranges, 0 unresolved`. After the
   repair pass (about 1.2 seconds plus a few seconds) expect on B:
   `Data lines: N + 1` (one tombstone repair line, even when M was greater
   than 1), `Repaired lines: 1`, `Pending batches: 0`,
   `Unsent history: 0 documents, 0 tombstone ranges, 0 unresolved`,
   `Stuck repairs: 0`, `Dropped lines: 0` and `Unreadable lines: 0`.
5. Wait until A's log file shows N + 1 data lines, then reopen A's transport
   view. On A expect `Data lines: N + 1`, `Repaired lines: 0`,
   `Unsent history: 0 documents, 0 tombstone ranges, 0 unresolved`,
   `Stuck repairs: 0`, `Dropped lines: 0`, `Unreadable lines: 0`, and
   `Applied updates` one higher than before (A had not applied the lost
   deletion line). The rectangle must not return on either device. Reopen the
   drawing on both to confirm it stays deleted.

### 5C. Unresolved pending struct

A later record from one device can depend on an earlier record that the text
lost. The device that loads the text alone holds a pending struct and cannot
resolve it; the device whose document still has the earlier record must
publish it.

1. On A, draw one rectangle and wait until B shows it and both views report
   the same `Data lines` and `Pending batches: 0`. Then draw a second
   rectangle on A and wait again. Record the final line count as **N** (at
   least 2). On both devices, diagnostics show no unsent history and
   `Repaired lines: 0`.
2. Close the transport view on both devices. Wait 2 seconds. On A (or B),
   delete the **first line that starts with `<!--synqra-relay:`** after the
   header (the earliest data line) from the repair log file. Leave the header
   and every later line. Save and confirm both log files have N − 1 data
   lines.
3. Close the drawing pane on B; leave B's Obsidian running. Quit and reopen
   Obsidian on B. Do not open the drawing on B yet. Open the transport view on
   B (it opens on startup when that setting is on). B now rebuilds its
   document from the truncated log. On B expect `Data lines: N - 1`,
   `Pending batches: 0`, `Applied updates: N - 1`, `Repaired lines: 0`,
   `Stuck repairs: 0`, `Dropped lines: 0`, `Unreadable lines: 0`, and
   `Unsent history: 1 documents, 0 tombstone ranges, 1 unresolved`. Wait
   5 seconds and check again: the values stay the same because B has nothing
   to publish; the dependency is missing.
   - Optional warning check: wait about 20 seconds before step 4. B reaches
     four failed repair attempts, shows the notice `Synqra Relay: history for
     "<drawing path>" is waiting for an update that has not arrived. If
     another device clears the log now, that history can be lost.`, and
     `Stuck repairs` becomes 1. Stop waiting sooner (under about 10 seconds)
     for the clean path where `Stuck repairs` stays 0.
4. On A, reopen the transport view only. A still has both rectangles in its
   document. Before its repair check (about 1.2 seconds), A's diagnostics
   show `Unsent history: 1 documents` with `0 unresolved` and 0 or more
   tombstone ranges. After the repair pass expect on A: `Data lines: N`,
   `Repaired lines: 1`, `Pending batches: 0`,
   `Unsent history: 0 documents, 0 tombstone ranges, 0 unresolved`,
   `Stuck repairs: 0`, `Dropped lines: 0`, `Unreadable lines: 0`. A's repair
   publishes the full document state from the missing clock.
5. Wait for Relay to deliver that line to B. On B expect `Data lines: N` (same
   as A), `Repaired lines: 0`, `Pending batches: 0`,
   `Unsent history: 0 documents, 0 tombstone ranges, 0 unresolved`,
   `Applied updates: N` (one more than the N - 1 recorded in step 3),
   `Dropped lines: 0` and `Unreadable lines: 0`. `Stuck repairs` is 0 on the
   clean path, or stays 1 if you took the optional warning check; it is a
   session total, not a current-document count. Open the drawing on B and
   confirm both rectangles appear.

### Repair values to expect

| Field | 5A dropped line | 5B lost tombstone | 5C pending struct |
|---|---|---|---|
| Device that repairs | A | B | A (the dependency holder) |
| `Data lines` before the loss edit | N | N + M | N |
| `Data lines` after the loss edit | N - 1 | N | N - 1 |
| `Data lines` after repair (both) | N | N + 1 | N |
| `Repaired lines` on repairing device | 1 | 1 | 1 |
| `Repaired lines` on other device | 0 | 0 | 0 |
| `Unsent history` right after the loss | `1 documents`, `0 unresolved`, 0 or more tombstone ranges (A) | `1 documents, 1 tombstone ranges, 0 unresolved` (B; the lost line overwrote the element value) | `1 documents`, `0 unresolved`, 0 or more tombstone ranges (A); B holds `1 documents, 0 tombstone ranges, 1 unresolved` |
| `Unsent history` after repair (both) | `0 documents, 0 tombstone ranges, 0 unresolved` | `0 documents, 0 tombstone ranges, 0 unresolved` | `0 documents, 0 tombstone ranges, 0 unresolved` |
| `Stuck repairs` | 0 | 0 | 0 clean path; 1 on B after the optional 20 s wait |
| `Pending batches` after repair | 0 | 0 | 0 |
| `Dropped lines` / `Unreadable lines` | 0 / 0 | 0 / 0 | 0 / 0 |
| Other-device `Applied updates` | may stay the same or rise by 1 | rises by 1 on A | rises by 1 on B |

## Diagnostics to record

| Field | Setup | Path switch | Clear log | Auto-clear | Restore |
|---|---|---|---|---|---|
| `Log file` | | | | | |
| `Log loaded` | | | | | |
| `Data lines` | | | | | |
| `Drawings in log` | | | | | |
| `Applied updates` | | | | | |
| `Pending batches` | | | | | |
| `Unreadable + dropped` | | | | | |
| `Auto-clear` | | | | | |
| `Backups` | | | | | |
| `Latest backup` | | | | | |

A pass means the path switched without reopening, every clear wrote a backup
before shrinking `Data lines` without losing the scene, auto-clear ran only
after the last drawing pane closed and after its confirmation, and a merge
restore added the backup's missing records without changing the current scene
or duplicating records on a second merge. For the repair checks, a pass means
each loss was republished by the device holding the state, `Repaired lines`
rose by 1 on that device only, `Unsent history` returned to `0 documents, 0
tombstone ranges, 0 unresolved` on both devices, both `Data lines` converged,
`Stuck repairs` stayed 0 unless the optional unresolved wait was taken, and a
deleted element did not return. Use **Copy diagnostics** if anything fails.
