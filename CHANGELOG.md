# Changelog

Notable changes to Synqra Relay. Releases follow semantic versioning; see
[GitHub Releases](https://github.com/Otterw1/synqra-relay/releases).

## [Unreleased]

### Added

- **Fenced multi-device clear (protocol on by default).** Clear now writes a
  proposal, freezes this device's data writes, waits for an ack from every
  device known to the log, and replaces the log only when this device's
  snapshot covers every ack's structs and delete sets. Peers repair missing history before they
  ack and refuse with a reason while a document is unresolved. A silent device
  blocks automatic clear; a manual clear can list it as skipped after a
  confirmation, recorded in the new epoch entry. Epoch entries, hello/retire
  roster entries (cap 16), pruning, rollback warning for an older log, a base
  audit and post-epoch thaw are included. Turning **Multi-device clear
  protocol** off pauses announcements and acknowledgements: automatic clear is
  blocked and a manual clear runs the old local-only compact with a notice.
- **Device roster and Forget.** Settings lists known devices with their last
  epoch and last-seen time. Forget appends a retire entry so the device leaves
  the roster for every device and can join again with a new hello.
- **Unsent update journal.** Each local update is stored in
  `<config>/plugins/synqra-relay/unsent/<hash>.json` until its record line is
  confirmed. After a reload or a repair, saved updates are applied and queued
  again; confirmed records are pruned and compaction clears the journal.
- **Optional log encryption.** A passphrase in settings encrypts new log lines
  with AES-256-GCM (`node:crypto`). Every device sharing the log must use the
  same passphrase. Lines this device cannot decrypt are counted as locked, and
  clear or restore is refused while locked lines exist. Older plaintext lines
  are rewritten encrypted on the next clear; backups are key-aware. The build
  marks `node:crypto` as external and `manifest.json` is now desktop-only.
- **Setup check.** New **Synqra Relay: Check setup** command and settings
  button check the Relay API and version, log file existence, transport view
  state and whether Relay's saved settings list the log folder as shared. It
  does not claim Relay attached; the satellite button stays the final check.
- **Log size warning and benchmark.** Notices appear at about 2,000 lines or
  1 MB, and a stronger notice at about 10,000 lines or 5 MB. `bun run bench`
  runs the 5,000-line benchmark (`scripts/bench-log.ts`).
- **Multi-pane drawing binding.** All open panes of the same drawing receive
  remote updates; the active pane is the local writer. Opening, closing or
  focusing a pane no longer drops the others.
- **Two in-memory client simulation tests** for fenced clear, refusals,
  override, frozen-peer repair, base audit, roster cap, reordered and dropped
  log lines, encrypted lines and journal restore.
- Diagnostics now include runtime versions, log size and size level, per-log
  document list, encryption state and locked line count, and a protocol section
  (epoch, roster, acks, clearing state, ignored entries, rollback flag).
- README now documents sharing a folder in Relay, desktop-only use, fenced
  clear, encryption, journal, setup check, multi-pane binding and the
  development benchmark. The two-device checklist has optional T10 and T11
  fenced-clear checks. A recorded demo GIF is still pending a live two-device
  run.

### Fixed

- A manual clear of a log older than this device remembers now proposes at the
  text's current epoch and jumps the new epoch above the remembered one, so
  peers can acknowledge it instead of refusing it as stale.
- A peer that refuses a proposal with `w` no longer freezes its data writes;
  only a successful ack starts the freeze.
- Restore now refuses an encrypted backup when the passphrase is missing or
  wrong, instead of silently dropping its lines and reporting it as already
  present.
- Setting or changing the passphrase re-parses a loaded log, so the view
  decrypts without a reload.
- A corrupt record no longer confirms its journal entry before the Yjs bytes
  are applied; the only local copy is kept.
- A fenced clear checks for locked encrypted lines before it proposes, so peers
  are not frozen for a clear that cannot run.
- The pre-proposal quiet wait is bounded by the settle window instead of the
  full lease plus grace period.
- Control-entry validation now accepts the full 32-bit range of Yjs client ids
  in ack and epoch summaries, so real Yjs documents are not rejected as
  malformed protocol entries.
- The log size notice now also runs when the protocol is paused or enabled
  later; it no longer depends on the protocol tick.

## [0.2.0] - 2026-12-15

### Added

- **Local backups before every compaction and restore.** The whole log is
  written to `<config>/plugins/synqra-relay/backups/`, read back byte for byte,
  and the five newest copies per source log are kept. A backup that cannot be
  verified cancels the operation, so the log is never rewritten unbacked.
- **Verified compaction and rollback.** Snapshot lines are replayed into fresh
  Yjs documents and compared by state vector against the live drawings before
  the log is touched. After the replacement the view must hold exactly the
  compacted text; otherwise the previous text is restored and checked again.
  A clear is cancelled if a local stroke or the view text changes while the
  backup is written. A remote update that arrives during the backup is kept
  even when a resync removes its line, because the snapshot is rebuilt from
  the drawings after the backup.
- **Merge-aware restore**, through the **Restore transport log from backup**
  command and the **Restore from backup** chooser in settings. Restore appends
  only the records the current log is missing, keeps the current text as a
  prefix so Relay sees an insertion, writes a pre-restore backup first, and
  applies the restored records to open drawings immediately. Records with
  unusable Yjs bytes are skipped rather than appended; a backup with none left
  is reported as unreadable. A second restore of the same backup is a no-op.
  The chosen copy is kept even when retention would trim it, so a failed
  restore can be retried; the folder can hold six copies until the next
  backup. Copies taken from a different log path are marked in the chooser,
  because merging them can bring back old drawing state.
- **Transport log file** accepts a typed vault path and now suggests vault
  folders; picking one keeps the current log file name and switches an
  already-open transport view immediately.
- **Clear transport log** command and settings button. Compaction replaces the
  append-only history with one full-state Yjs line per drawing, so the file
  stays small without dropping the current scene or touching drawing files.
- **Repair smoke tests.** [docs/smoke-test.md](docs/smoke-test.md) now has
  two-device steps for a dropped log line, a lost tombstone and an unresolved
  pending struct, with the diagnostics values to expect.
- **Unsent-history repair.** Every loaded drawing is summarised with its Yjs
  delete set and struct ranges rather than only a state vector. A line that a
  resync removes is republished from the drawing instead of being lost: a
  local edit, a tombstone (which used to resurrect a deleted element), a
  pending struct whose line was lost, or an earlier update whose later line
  survived (the state vector's maximum used to hide that hole). It cannot
  supply a dependency that never arrived; such a document stays unresolved and
  is reported. A repair that cannot be confirmed after four attempts is
  reported instead of retried forever.
  Epochs, peer acknowledgements and the coordinated clear are still
  design-only.
- **Multi-device compaction protocol (phase 1 shipped; clear protocol design
  only).** [docs/compaction-protocol.md](docs/compaction-protocol.md) specifies
  epochs, acknowledgements, the repair of a device's unsent history, and the
  decision rules for a clear when another device has not acknowledged it. The
  summaries, delete sets and repair pass are implemented; epochs,
  acknowledgements and the coordinated clear remain a design for a later
  release, so the plugin still clears with local backups and no peer
  knowledge. The protocol state rides in a reserved Yjs document inside the
  log, so the line format is unchanged.

### Changed

- **Auto-clear is now off by default.** It rewrites a shared log and cannot see
  other devices, so enabling it now asks for confirmation. When enabled it
  still runs three seconds after the last Excalidraw pane closes, and only on a
  device that opened a drawing this session. A configuration saved under the
  previous default is migrated to off once, with a notice; an explicit
  re-enable after the warning is kept.
- The clear notices now say that the previous log was backed up locally.
- A clear or restore attempted while another is running now says so, and a
  backup file that exists but cannot be read is reported in the restore
  chooser and in diagnostics instead of disappearing.
- The repository's main branch now carries Synqra Relay. The earlier
  non-Synqra `excalidraw-relay-sync` plugin lives on the `relay-sync` branch.
- The repository moved to `Otterw1/synqra-relay`; old links redirect. The
  README was rewritten around installation, features and the live test gate.
