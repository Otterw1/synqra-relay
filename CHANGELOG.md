# Changelog

Notable changes to Synqra Relay. Releases follow semantic versioning; see
[GitHub Releases](https://github.com/Otterw1/synqra-relay/releases).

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
