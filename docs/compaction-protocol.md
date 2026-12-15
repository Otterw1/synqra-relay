# Multi-device compaction protocol

**Status: phases 1–4 implemented; the live two-device gate (phase 5) is not
run yet.** This document specifies how a clear behaves when more than one
device can hold unsent history. The plugin carries per-document summaries with
delete sets and struct ranges, the unsent-set check and the repair pass (§4.3,
§7.2), the reserved control document, epochs, the device roster, proposals,
acknowledgements, the freeze, coverage, the base audit and the fenced clear
(§4.4–§12). The protocol is on by default; auto-clear stays off by default.

Nothing here has been run in Obsidian or against Relay yet. Tests run against
Yjs, the fake sink and two in-memory clients in `tests/fenced-clear.test.ts`
and `tests/two-client-simulation.test.ts`. Encryption, the unsent journal, the
setup check, multi-pane binding and the benchmark live beside the protocol;
see the README. The live checklist is [docs/two-device-test.md](two-device-test.md).

The protocol is called *fenced compaction*: a clear is allowed only when every
device known to the log has said, in the log itself, what it holds; anything a
device says after that is published again instead of being lost.

## 1. The problem

Today's clear replaces the whole shared log with one full-state line per
drawing. It is verified locally and backed up locally, but it is blind in one
direction: another device can hold Yjs history that no line in the log carries.
Four cases exist, and they look identical from the clearing device:

| Case | Where the history is | What a local backup recovers |
|---|---|---|
| A peer's update is queued or batched but not yet appended | peer's Y.Doc and outbox | nothing |
| A peer appended a line that Relay overwrote before it was delivered | peer's Y.Doc and view | nothing |
| A peer applied a line that a resync later removed from the text | peer's Y.Doc only | nothing |
| A peer deleted an element and the line carrying the tombstone was lost | peer's Y.Doc delete set | nothing |

The fourth case is the least obvious and the most destructive. A Yjs state
vector does not move when something is deleted; the tombstone lives in the
document's *delete set*. A device that deleted a shape and a device that never
saw the deletion have the same state vector. A snapshot taken from the second
one brings the shape back, on every device, with no counter moving and no
warning. Any protocol built on state vectors alone would therefore certify a
clear as covered while it resurrects deleted elements. §4.3 makes the delete
set a first-class part of every message.

Deleting the text cannot delete a peer's Y.Doc. But a clear can delete the
*only other copy* of that history: the text. After the clear, the peer still
holds the structs and tombstones, yet nothing in the log references them, and a
restart of that peer rebuilds its documents from the log, so the history is
gone.

The current mitigations do not close this gap. A local backup restores the
clearing device's copy, not the peer's memory. Auto-clear off by default is a
promise that the user knows the fleet is idle, which is exactly the knowledge
the plugin lacks. The design goal is to replace that promise with evidence that
survives delivery failures.

## 2. Why the protocol has no message channel

Relay's public API is four methods and one shared text. There is no presence,
no direct message, no delivery receipt, and no server clock. Every protocol
message therefore has to be a change to the same text that carries the
drawings, merged by the same CRDT.

That imposes a discipline the rest of this document follows:

- **Decisions are pure functions of the text and the local documents.** There
  is no hidden coordinator: the epoch, the roster and the proposal state are
  recomputable from the log alone, and coverage is arithmetic on document
  summaries.
- **Safety never depends on a message arriving.** A delivered message can
  *permit* a clear; silence only ever *denies* one. A lost ack can delay a
  clear, never cause data loss.
- **No wall clock is authoritative.** Timestamps exist for display. Leases and
  windows are measured with local monotonic timers from the moment a message is
  first observed.
- **Epochs are fencing, not consensus.** They make a destructive rewrite
  identifiable and recoverable; they do not make two partitions agree.

Three primitives carry the whole design:

1. **Publish before you acknowledge.** A device may not say what it holds until
   everything it holds — updates and deletions — is in the text.
2. **Coverage, not trust.** The clearing device compares the acknowledged
   summaries against the snapshot it is about to write. It proceeds only when
   the snapshot contains every acknowledged struct and every acknowledged
   tombstone.
3. **Repair after an epoch change.** Any device that observes a new epoch
   publishes whatever the new text lacks, using its own documents as the
   source. This is what turns the remaining race into a delay instead of a
   loss.

## 3. Where the protocol state lives

The protocol state is a **reserved Yjs document inside the same log**, not a
new line grammar.

```
docId: "\u0000synqra-relay/control"
Y.Array("log"): [{...entry}, {...entry}, ...]
```

A NUL byte cannot occur in an Obsidian vault path, so this document can never
collide with a drawing. Its records use the existing line format unchanged:

```
<!--synqra-relay:AHN5bnFyYS1yZWxheS9jb250cm9s:u:<base64 Yjs update>-->
```

The control document is applied, snapshotted, backed up and restored by the
machinery that already exists for drawings. That is the reason for this shape:

| Alternative | Why it is rejected |
|---|---|
| New control-line grammar (`<!--synqra-relay/ctl:...-->`) | A second parser, a second escaping problem (paths can contain `-->`), and v1 clients count every control line as unreadable. A v1 clear deletes the lines, erasing the roster and the epoch. |
| A `Y.Map` of last-writer-wins registers | Yjs resolves LWW by internal client order, not by value, so a stale writer can install a lower epoch. The append-only array makes the epoch the maximum declared value, which cannot go backwards. |
| A separate sidecar file | Relay syncs files, not their contents atomically with the log; two files can diverge and there is no ordering between them. |
| Presence through Relay | Not exposed by the public API. |

Because the control document is an ordinary document, every local clear already
includes its full state in the snapshot, so a clear never erases the protocol's
own memory. Even a device running the old plugin, which knows nothing about the
protocol, copies the control document into its snapshot and keeps it; if it has
not received the control records yet, a v2 peer republishes them through the
repair pass.

The cost is one extra `Y.Doc` per session, and the implementation must filter
the reserved id out of every user-facing count (`Drawings`, status bar) while
keeping it in `documents()` so compaction and verification see it.

## 4. State model

### 4.1 Identity

- **Device id**: 12 base64url characters (72 random bits), generated once and
  stored in the plugin's `data.json`. It is a pseudonym, not an account: it
  says "a device", not "who".
- **Session id**: 8 base64url characters, new on every plugin load. It
  distinguishes two runs of the same device without changing its identity.

`data.json` lives in the plugin's configuration folder, which normally sits
outside every Relay-shared folder, so identity and epoch memory are local. The
device id does appear in the shared log. That is deliberate: peers must be able
to name each other, and a random id leaks nothing but "this log has N devices".

### 4.2 Epoch

An epoch is a monotone integer that names a base state of the log. It promises
that every device that acknowledged epoch `E` had its state included in a
snapshot declared at `E`. It does **not** promise that the text is byte-for-byte
that snapshot; the promise is the `c` field, a coverage claim (§4.5).

- Epoch `0` means "no declaration yet": a legacy log, or a log whose control
  document was lost.
- The current epoch is `max(e)` over all epoch entries, ties broken by the
  lexicographically smallest nonce. Every device computes it the same way from
  the same entries.
- Only a clear writes an epoch entry. A clear that finds nothing to compact
  does not bump it.

If a clear fails after writing the entry but before replacing the text, the
entry stays in the control document while the text still holds every line. That
is harmless: the entry's `c` was the state of the documents, the documents did
not change, so the claim that the text covers `c` remains true. What the entry
never claims is that the text equals the snapshot byte for byte, which is the
claim that a failed replace would falsify.

### 4.3 Document summaries and the unsent set

A state vector alone is not a description of a Yjs document, for three
reasons:

- A deletion does not change it. The tombstone lives in the document's delete
  set, so a device that deleted a shape and one that never saw the deletion
  have the same state vector.
- An out-of-order update does not change it either. Yjs holds a struct whose
  dependency is missing in `pendingStructs`, and a deletion of a struct it has
  not seen in `pendingDs`. Neither appears in the state vector.
- A hole does not change it either. Records from one client are contiguous in
  time, but the text can lose an early record while a later one survives. The
  survivor raises the maximum clock, so a state vector says the text covers
  state it does not contain. Coverage must compare struct *ranges*.

The summary of a document is the summary of what
`Y.encodeStateAsUpdate(doc)` would send:

```
full = Y.encodeStateAsUpdate(doc)
S(d) = {
  sv: Y.decodeStateVector(Y.encodeStateVector(doc)),   // materialised structs
  structs: [0, sv[client]) per client,                 // range form for coverage
  ds: Y.decodeUpdate(full).ds,                         // materialised + pending deletions
  unresolved: doc.store.pendingStructs !== null        // cannot be summarised
}
```

A resolved Yjs document's structs are contiguous from clock 0 per client, so
`structs` is exactly its state vector in range form. Pending structs are not in
it; `unresolved` carries that gap.

`Y.snapshot(doc)` is the cheap equivalent for a resolved document with no
`pendingDs`; the full encode is what makes the pending delete set visible, and
it is the reference definition. The summary is computed at ack and clear time,
not per stroke.

For the text, over every record for `d` that this device applied:

```
T(d).structs = union over the structs in
               Y.decodeUpdate(record.update).structs of
               [struct.id.clock, struct.id.clock + struct.length), per client
T(d).sv = max clock per client, derived from T(d).structs
T(d).ds = union of Y.decodeUpdate(record.update).ds

U(d) = (S(d).structs \ T(d).structs is non-empty)
    OR (S(d).ds \ T(d).ds is non-empty)
    OR S(d).unresolved
```

`U(d)` is the **unsent set**: everything this device holds that no line in the
text carries, of either kind, or state it cannot describe at all. `U(d) = ∅`
means this device's copy of `d` is fully represented in the text. That includes
the cases the state vector cannot see: a tombstone the text never received, a
pending delete, a struct still waiting for its dependency, and a hole below a
surviving record's clock.

The struct walk, not `encodeStateVectorFromUpdate`, is required. A dependent
update has an empty state vector even though its struct is in the record, so
the cheaper call would make a document that later resolved the struct look
permanently unsent and repair it forever. The walk also yields the ranges, so
an early record's absence is visible even when a later record has raised the
maximum.

An unresolved document cannot be summarised, so it never acks: it answers with
`w: "unresolved"` (§7.4). Its repair delta carries the pending struct only
when the text does not already carry the record that introduced it. When that
record is in the text, the delta is empty and this device has nothing to
publish: only the missing dependency can resolve the document. Either way it
resolves when the dependency arrives from the text or from a peer's repair,
and then `T(d)` already counts the struct, so `U` falls to empty and the
repair stops. An empty delta is not a failed repair; the attempt cap in §7.2
reports only a document that stays unresolved or unpublishable. A clear also
refuses while the clearing device's own documents are unresolved, because its
snapshot could not represent them.

The per-record cost is one `Y.decodeUpdate` per unique record, cached by
payload key because records are immutable. It is heavier than
`encodeStateVectorFromUpdate` because it allocates the struct list. A record
received from the text is decoded once on ingest; a local batch is decoded once
when it is appended, proportional to the batch and never to the whole log.
§18 asks for a measurement on a long log.

The repair delta targets the state vector derived from `T(d)`. For a client
with a hole, the target is the lowest missing clock, so the delta re-emits the
missing struct and everything after it; a client without a hole keeps its
normal maximum. Yjs updates are idempotent, so re-sending structs that are
already in the text is harmless. That call always emits the document's full
delete set, pending parts included, even when the struct part is already
covered, so a delete-only gap produces a small update that carries the
tombstone and no structs. The summary builder, not `Y.snapshotContainsUpdate`,
is the oracle for the tests: the latter returns false for a record whose struct
is still pending.

The control document has a `U` like any other document. If an ack or proposal
was written but its line is missing from the text, the repair primitive
publishes it again.

### 4.4 Roster

The roster is the set of devices that may hold history, derived by folding the
control entries in array order:

```
roster = ∅
for entry in control entries, in array order:
  if entry is hello, ack or epoch: add entry.d (and every id in epoch.r)
  if entry is retire:              remove entry.x
```

The fold is deterministic on every device because Y.Array order is part of the
merged document. A `retire` therefore removes a device, and a `hello` appended
after it adds the device back, which is what a reinstalled plugin with a
restored `data.json` looks like.

The roster is what this device has *seen*, not an authoritative membership
list. A device whose hello has not arrived yet is not waited for; the first
clear after it appears may run without it, and §7.5 covers the state it holds.
This is why the roster cannot be the only protection and why the repair rule
exists.

The roster is capped at 16 devices; a log with more refuses to clear until the
user retires some, because a 17-device drawing log is far more likely to be a
mistake than a fleet.

### 4.5 The control entries

All entries are plain JSON objects in `Y.Array("log")`, one entry per push. A
push is one Yjs update; the transport may merge several updates into one log
line, which is harmless because the entries are independent.

```jsonc
// hello: written once per session, after the log has loaded
{ "k": "h", "v": 2, "d": "<device>", "s": "<session>", "t": 1765116000000 }

// proposal: written by the device that intends to clear
{ "k": "p", "v": 2, "e": 3, "n": "<nonce>", "d": "<device>", "s": "<session>",
  "l": 15000, "t": 1765116000000 }

// ack: written by every other device that sees the proposal
{ "k": "a", "v": 2, "e": 3, "n": "<nonce>", "d": "<device>", "s": "<session>",
  "x": [["Drawings/a.excalidraw.md", [8123, 0, 4, 991, 0, 2], [8123, 4, 1, 991, 0, 2]]],
  "t": 1765116000000 }

// ack refusal: w names the reason, and x is absent
{ "k": "a", "v": 2, "e": 3, "n": "<nonce>", "d": "<device>", "s": "<session>",
  "w": "unsent", "t": 1765116000000 }

// epoch: written by the clearing device, in the same transaction as the snapshot
{ "k": "e", "v": 2, "e": 4, "p": 3, "n": "<nonce>", "d": "<device>",
  "r": ["<device>", "<device>"],
  "c": [["Drawings/a.excalidraw.md", [8123, 0, 7, 991, 0, 2], [8123, 4, 1, 991, 0, 2]]],
  "o": [], "t": 1765116000000 }

// retire: written from the settings panel
{ "k": "r", "v": 2, "e": 4, "d": "<device>", "x": "<device to forget>", "t": 1765116000000 }
```

Field notes:

- `x` and `c` are arrays of `[docId, sr, ds]`. `sr` is a **flat** array
  `[clientId, clock, len, clientId, clock, len, ...]` sorted by client id and
  then clock, with adjacent ranges merged. It is the struct coverage, not a
  state vector: a maximum clock cannot represent the hole left by a lost
  earlier record, and coverage must see the hole. The maximum `clock + len`
  per client is derivable but is not sent, because it is exactly the value
  that hides one. `ds` is a flat array `[clientId, clock, len, ...]` sorted the
  same way. Flat halves the punctuation compared with nested pairs, and both
  are small: one entry per contiguous struct range or deleted range.
- `x` lists every data document the device holds, with its `S(d)`. The control
  document is excluded: acks are entries in it, so requiring coverage of it
  would be circular.
- `c` is the snapshot's summary for every data document in it, and it is read,
  not just recorded: §11 uses it to refuse a clear that would delete a base
  this device does not hold, and §12 uses it to detect a device that fell
  behind its own epoch.
- An ack with `w` ("unsent" or "unresolved") and no `x` is a refusal, not a
  silence. The clearing device refuses for the same reason either way; the
  reason only improves the message.
- `o` lists devices the user chose to clear without. It is empty for every
  automatic clear. An epoch with a non-empty `o` is the log's record that the
  clear was not fully covered, so a later reader knows why.
- `r` is the roster the clearing device actually waited for (or listed in
  `o`). It is carried in the entry so the roster survives pruning of old hellos
  and acks.
- `p` is the parent epoch and is shown in diagnostics. No decision reads it.
- `t` is display-only. `l` is the lease the creator asked for; a peer clamps it
  to its own maximum.
- `v` is the protocol version. Entries with an unknown `v` are ignored, never
  interpreted. So is an entry that fails shape validation — a missing or
  wrongly typed field, an unknown kind, a nonce that is not a string. Invalid
  entries are counted in diagnostics (§12) and never reach the state machine.
- A clear always generates a nonce, even when it skips the proposal because the
  roster is only itself; the proposal merely publishes it.
- An ack that cannot summarise its own state uses `w`: `"unsent"` when a
  repair cannot be confirmed, `"unresolved"` when a document holds structs
  whose dependency is missing. Both omit `x` and block the clear.

Entries are pruned by a successful clear: keep the newest hello per device, the
acks and proposals of the last two epochs, and at most 64 epoch entries. The
prune happens in the same transaction that appends the new epoch entry, before
the snapshot is encoded, so the tombstones travel with the snapshot and every
peer converges on the compacted state. Deleting a control entry never deletes
drawing history.

## 5. Device state

Session state:

```
frozenUntil: number | null      // monotonic deadline; see §7.4
frozenBaseEpoch: number | null  // highest base epoch this device acked
ackedNonces: Set<string>
proposal: { nonce, epoch, startedAt, deadline } | null
```

`ackedNonces` is a set because two devices can propose at the same time; a peer
answers each valid proposal. The freeze is never shortened: an ack extends
`frozenUntil` to the later of the two deadlines and raises `frozenBaseEpoch`
to the later base, and the freeze ends when any epoch entry with an `e` above
`frozenBaseEpoch` appears or the deadline passes. Neither clear can then time
out because the peer was frozen on the other one.

The freeze flag is owned by `CompactionProtocol`; the transport asks
`isFrozen()` before every data append. One owner, one enforcement point, so
the flush, the outbox drain and the retry timer cannot each interpret I1
differently.

Persisted state, per log path hash:

```
{ epoch: number, devices: string[] }
```

`epoch` is the highest epoch this device has ever seen for that log; it exists
to detect a **rollback**. `devices` is the roster last used, kept so the
settings panel can still name a device after the control document lost it.

If the text's current epoch is lower than the remembered one, the file was
replaced by an older copy (a backup tool, a stale sync, or a clear from a
device that ignores the protocol). The plugin warns, blocks automatic clears,
and requires explicit confirmation before the next manual clear. The next clear
then writes `max(text, memory) + 1`, restoring monotonicity.

Without the persisted number, a stale copy would silently reset the generation
and every peer would accept it as current.

## 6. What each device guarantees

Every participating device maintains these invariants:

| # | Invariant | Enforced by |
|---|---|---|
| I1 | While frozen, no data-document append happens — including a flush, an outbox drain or a retry — until the clearing epoch's entry arrives or the freeze deadline passes. Control-document writes are exempt. | §7.4 |
| I2 | An ack is written only when `U(d) = ∅` for every data document — struct ranges, delete set, and no unresolved document | §7.4 |
| I3 | An ack is written only after pending updates were flushed to the view | §7.4 |
| I4 | After observing a higher epoch, a device publishes `U` for every document | §7.5 |
| I5 | A clear writes its epoch entry in the same Yjs transaction that produces the snapshot, never before it | §7.3 |
| I6 | A clear proceeds only when every ack for its nonce is covered by the snapshot, unless the missing devices are listed in `o` | §7.3 |
| I7 | A clear replaces the text only when its snapshot covers the `c` of every epoch entry still present in the text, and its own documents are resolved | §11 |

I4 is the backstop that makes the others safe to fail. I2 and I3 are what make
the coverage test meaningful. I7 is what keeps a concurrent clear from deleting
a base whose state only the other clear's snapshot carried.

## 7. Flows

### 7.1 Open

1. Load the log, apply every record, rebuild `T(d)` — struct ranges and delete
   set — per document.
2. Compute `roster` and the current epoch from the control document (creating
   it in memory if absent; it is only written when something is appended).
3. If the current epoch is lower than the persisted one, raise the rollback
   state (§5) and warn.
4. Append a `hello` entry if this session has not written one for this log.
5. Run the repair pass (§7.2) before the first ack. This is when a device that
   was away publishes what it accumulated.
6. If a proposal for the current epoch is present and unexpired, handle it as
   in §7.4.

A hello is not an ack. It puts the device in the roster so future proposals
wait for it; it makes no claim about its state. Writing an ack on every open
would be wasted lines, because a clear always asks again.

### 7.2 Repair

The repair pass is the only routine write that is not a stroke or a control
entry.

```
repair(doc):
  if U(doc) is empty (structs, ds and unresolved): return
  if now < nextRepairAt[doc]: return
  target = max clock per client without a hole in T(doc).structs;
           the lowest missing clock for a client with one
  delta = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(target))
  if delta is empty:
    record a failed attempt; nothing can be published until the missing
    dependency arrives
  else if appending the line and finding it in the view succeeds:
    clear attempts[doc]; nextRepairAt[doc] = now + 5s
  else:
    record a failed attempt; nextRepairAt[doc] = now + 5s
  if failed attempts[doc] > 3 in a minute: warn once, stop repairing that doc
    (the warning is the failure: a stuck repair must not be silent)
```

`encodeStateAsUpdate(doc, sv)` emits only structs the target state vector
lacks, plus the document's full delete set. Three consequences matter:

- A missing struct range is filled. For a client with a hole the target is the
  lowest missing clock, so the delta re-emits the missing struct and the
  structs after it; the duplicate tail is harmless.
- A missing tombstone gap is filled even though the struct part is already
  covered. The update can be a few bytes with no structs.
- A state-vector maximum would miss the hole entirely, which is why the target
  is derived from `T(doc).structs`.

Yjs updates are idempotent, so a duplicate line is harmless; the backoff only
keeps the log from growing while Relay is dropping lines.

The pass runs:

- after a full ingest (initial load, resync, a new epoch), deferred by
  `repairQuietMs` so a batch and Relay's echo settle first;
- after a local line is given up as dropped when its retry budget runs out;
- immediately before an ack is written.

It is not a perpetual timer: a check is scheduled only when a full parse or a
dropped line shows that the text may have lost something, so an idle view does
not re-encode every document twice a second. It does not run while the
transport view is closed (there is no text to append to).

This pass also fixes three existing, narrower losses: a line that Relay
overwrote after its confirmation window, structs received from a peer whose
line was later removed by a resync, and a tombstone whose line was lost. The
old code republished none of them, and the third one silently resurrected
deleted elements.

### 7.3 Clear

A clear is a small protocol with a local tail. The local tail (backup,
snapshot, verified replace, rollback) is the existing code.

**Preconditions**

- The view is open and loaded, and no **data-document** line is in flight.
  Control entries — the proposal and arriving acks — are not in flight for
  this purpose, or every coordinated clear would report itself busy.
- `U(d) = ∅` for every data document (flush, then one repair pass), and none
  of this device's documents is unresolved.
- The log's data records are stable for `settleMs` (750 ms).
- If the text's epoch is below the persisted epoch, the rollback state allows
  this clear (§5).
- The log is not already a single snapshot with a current epoch entry.

**Protocol**

*Announce.* Generate a nonce for this clear. When the roster contains another
device, append the proposal `{e: current, n, l: lease}` and set
`deadline = now + lease + grace`. Freeze this device's data appends (control
writes stay allowed). A single-device roster skips the proposal and the wait;
its nonce is used only in the epoch entry.

*Collect.* Observe acks for `(e, n)` as they arrive, on every ingest and on a
250 ms timer. A **usable ack** is one for this nonce with no `w` whose summary
the current documents cover; a `w` ack is a refusal, never usable. Stop early
when every **other** roster device has a usable ack.

*Decide.* Run the coverage test (§8).

- Pass: continue at *Audit*.
- Fail, deadline not reached: keep waiting for the missing structs or
  tombstones.
- Fail, deadline reached, manual clear: the user may **override**. Every
  **other** roster device without a usable ack goes into `o`, including devices
  with `w`, and the clear continues at *Audit*. The notice names them and what
  is at risk. An automatic clear never overrides.
- Fail, deadline reached, no override: abort and thaw, reporting which devices
  and which clock ranges are missing. The proposal entry stays in the log; the
  next successful clear prunes it.

*Audit.* (I7) Build the candidate snapshot's summary and check that it covers
`c` for every epoch entry still in the text. If an entry names state this
device does not hold, refuse: deleting those lines would drop the only copy of
that base. This is normally immediate, because a later epoch's `c` dominates
the earlier ones and the device applied them in order. On failure the notice
names the epoch and points at **Restore from backup**; the clear stays refused
until the missing base arrives through a repair.

*Backup.* Write the local backup of the current text and verify it (unchanged
from today).

*Replace.* Build the snapshot from the live documents **as they are now**,
appending the epoch entry `{e: max+1, p: current, n, r: roster, o, c}` inside
the same transaction, then `Y.encodeStateAsUpdate` each document into one line.
The control document is snapshotted like any other, so the epoch entry and the
pruned history travel with the snapshot. Verify the snapshot against the
documents, replace the text, verify the view holds exactly it, and record the
new epoch in memory. If any step fails, roll back as today and do not bump the
persisted epoch.

*Thaw.* The new epoch entry is the signal that the clear happened; peers do not
need a second message.

The phase order matters: the backup must be taken after the wait, because the
wait changes the text (acks arrive, and a peer that was flushing publishes its
data lines). The existing `compact()` captures the text before `beforeReplace`
and aborts when the text differs afterwards; the coordinated path must read the
text after the wait, back that text up, and use it as the comparison base. Data
lines that arrive after that final read are the only ones the replace can
delete; their owner republishes them through `U` (I4), which is why this is a
delay rather than a loss.

Between the announce and replace phases the creator's own `U` must stay empty. It rebuilds the
snapshot from the documents after the backup, so a stroke that arrived during
the backup is included; a data append that changes the text mid-window is
caught by the existing text comparison, and the clear aborts (`busy`) instead of
overwriting it.

**Why the epoch entry is written inside the snapshot transaction.** The entry
and the data lines must describe the same state. If the entry were appended
after the snapshot was encoded, an update could slip between them and the
entry's `c` would describe state that is not in the text. Appending it in the
transaction that is then encoded closes that gap. It does not make the text
replacement atomic with the entry: a failed replace can leave the entry behind
(§4.2), which is harmless because the documents still cover `c`.

### 7.4 Peer acknowledgement

A peer handles a proposal it has not answered:

1. Validate: `p.e` equals the current epoch, `p.v` is known, the nonce is not
   already in `ackedNonces`, and the proposal was first observed less than
   `lease + grace` ago. A proposal for an older epoch is ignored; it is a
   leftover, and answering it cannot help anyone. Two concurrent proposals at
   the same epoch are both answered: the set covers each nonce, and the freeze
   keeps the later deadline.
2. Flush pending updates and the outbox to the view. This is I3.
3. Run one repair pass with a 3 s bound. If any data document is unresolved,
   append an ack with `w: "unresolved"` and no `x`. If any still has `U ≠ ∅` in
   either part, append `w: "unsent"` and no `x`. Both are I2's refusal path:
   the device is saying "I hold history I cannot put in the text", which must
   block the clear.
4. Otherwise append the ack with `x` listing every data document's `S(d)`.
5. Freeze data appends until an epoch entry above `frozenBaseEpoch` arrives or
   `freezeMs` passes. The freeze starts in the same tick as the ack write, so
   no edit can slip between the acknowledged summary and the freeze.

Freezing does not stop the device from working. Local edits still go into the
Y.Doc, remote updates still apply, the canvas still changes; only the append
that would put those edits or deletions in the text is held, including the
flush, the outbox drain and the retry timer. On thaw those structs and
tombstones are one `U`, and the repair pass publishes them in a single line.

An ack is not a promise to stay idle. It is a promise that *at the moment of
the ack* everything the device held was in the text. The freeze is a courtesy
that keeps the clear from aborting when someone is actively drawing; the repair
rule is what makes the edits and deletions that do happen after the ack
recoverable.

### 7.5 Thaw and post-epoch repair

When a device observes an epoch higher than the one it knew:

1. Record the new epoch in memory.
2. Clear the freeze.
3. Run the repair pass for every data document. For a device that acked and
   then kept editing or deleting, this publishes exactly the post-ack structs
   and tombstones. For a device that was away, this publishes everything the
   new base lacks.

The order is I1: the repair writes data lines, so it must happen after the thaw,
not during the freeze.

This is the step that makes a destructive clear non-destructive for a live
peer. The snapshot deleted the peer's lines, but the peer's documents still
have the structs and tombstones, `U` notices, and the delta puts them back into
the shared text under the new epoch.

### 7.6 Retire

The settings panel lists the roster with the last epoch and time each device
was seen. **Forget** appends a `retire` entry. It is the only supported way to
stop waiting for a device that no longer exists.

Retire is global by design: the entry applies to every device's roster, not
just the writer's. There is no authentication in the channel, so any writer can
also shrink the wait set; that is not a security boundary, and the protocol
does not claim one. What limits the damage is that `r` in each epoch entry
records who was actually waited for, and `o` records who was knowingly skipped.

Retiring a device that is merely offline is safe for the log and risky for that
device's unsent history; the confirmation says so and names the last epoch the
device acknowledged.

A retired device that comes back writes a hello and re-enters the roster.

## 8. The coverage test

The clearing device holds, for its nonce `n`, a set of acks. Each ack carries
`x`: per-document summaries as the peer saw them when it acked.

```
covered(snapshot, acks):
  for each ack in acks with ack.n == n:
    if ack.w: return "device <d> cannot ack (" + ack.w + ")"
    for each [docId, sr, ds] in ack.x:
      if docId not in snapshot: return "device <d> has a document this device lacks"
      if not sr <= snapshot[docId].sr: return "waiting for <d>: <client> clocks <a>..<b>"
      if not ds <= snapshot[docId].ds: return "waiting for <d>: <client> deleted clocks <a>..<b>"
  return null
```

Both comparisons are containment. `sr <=` means every struct range the peer
holds is covered by the snapshot's ranges for that client, after merging
adjacent ranges. A missing range is the struct-hole case: the peer holds a
range the snapshot does not, even when both maxima agree. That is why the ack
carries ranges rather than a state vector. `ds <=` means every tombstone range
the peer holds is covered by the snapshot's ranges for that client. A missing
range is the resurrection case: the peer deleted something the snapshot still
shows.

A document the peer knows and this device does not is always a refusal: it
means the log is behind the peer, and a snapshot cannot contain what the
creator has never seen.

The test deliberately ignores the control document, for the circularity reason
in §4.5. It never looks at `t`: two devices with clocks a day apart make the
same decision.

## 9. What a clear does when another device has unsent history

This is the question the protocol exists to answer. A clear does not ask the
user to guess whether a peer is idle: it asks the peer, waits for the state it
reports, and repairs whatever arrives after the fact.

| Situation | What the clear does | What is lost |
|---|---|---|
| A peer has queued updates and is reachable | The proposal makes it flush before it acks; the snapshot includes them | nothing |
| A peer appended lines that Relay has not delivered yet | The peer's ack reports the resulting state; the creator waits for the missing clocks, then includes them | nothing |
| A peer applied a line that a resync removed | The ack's repair pass publishes the delta first | nothing |
| A peer deleted an element and the tombstone line is missing | The ack's summary carries the delete set; the repair pass publishes the tombstone before acking, and coverage refuses a snapshot without it | nothing; without this rule the element would come back |
| A peer holds an update whose dependency has not arrived | It reports `w: "unresolved"` and does not ack. If the text still carries the record, it has nothing to publish; if the line was lost, the repair publishes the pending struct. The clear waits for the dependency or refuses | nothing; a dependency that never arrives leaves the clear refused |
| A peer is drawing during the window | It acks, freezes, keeps the edits in memory; the new epoch makes it publish them as a delta | nothing, at the cost of up to one freeze of delay |
| A peer's transport view is closed but the app keeps running | No ack. The documents survive in memory; on reopening the view the hello and repair publish what they held | nothing, once that device is used again |
| A peer is unreachable, or its app is closed | No ack. Automatic clear refuses. Manual clear refuses unless the user chooses "Clear anyway", which lists the device in `o` | that device's unpublished edits, if it never returns; the epoch records the risk |
| A peer has a drawing this device has never received | Coverage fails on the missing document; the clear refuses until it arrives | nothing |
| A peer acknowledges a state it cannot publish | Ack carries `w`, the clear refuses | nothing |
| A peer runs the old plugin or another tool | It never appears in the roster. It is invisible, exactly as today | whatever it held; the UI says the protocol protects only participating devices |
| The device holding the only other copy crashes while frozen | Its edits and tombstones were never in the text; the drawing file or its Excalidraw save may still carry the scene | the same window a crash has today, unrelated to the clear |

The rule behind the table, in one sentence: **a clear may delete text only
after every participating device has moved its history — structs and
tombstones — into that text, and any history that arrives after the fact must
be republished by the device that holds it.**

Things a clear must never do, and the design forbids:

- proceed on a timeout when a roster device is silent;
- treat an ack as a claim about the future;
- write an epoch entry for a snapshot it did not verify;
- rewrite the text while a local data line is unconfirmed;
- use a peer's timestamp to decide whether the peer is alive;
- delete a control entry before its epoch's snapshot includes the state that
  replaces it;
- accept a state-vector maximum as proof that a struct range is covered;
- accept a state-vector match as proof that a deletion is covered.

## 10. Safety argument

Claim: **a clear cannot silently drop history that a participating device had
acknowledged, and cannot permanently drop history that a participating device
still holds in a live session.**

1. By I2 and I3, an ack exists only after everything that device held —
   updates, tombstones and pending parts it could describe — was appended and
   present in the local view, and only when no document is unresolved. Its `x`
   therefore describes the device's `S(d)` at a moment when `S(d) ⊆ T(d)` for
   every data document.
2. By §8, the snapshot contains every struct and every tombstone in every ack
   for the nonce. So every acknowledged change is in the new text, and no
   acknowledged deletion can be undone by it.
3. Anything a device produces after its ack was either held by the freeze (I1)
   or appended to the text. If the clear deleted an appended line, the device's
   documents still have the structs or tombstones, and I4 republishes them when
   the new epoch arrives. The snapshot did not contain them; the text does
   after the thaw.
4. Anything a device produces before its ack was, by step 1, in the text before
   the snapshot, and is therefore covered.
5. By I7, the clear also keeps every base whose `c` the snapshot does not
   cover, so it cannot delete a snapshot that is the only copy of an earlier
   generation's state.
6. A device that never acked is either listed in `o` (an explicit, recorded
   risk) or is not in the roster (it never announced itself).

The residual losses, stated plainly:

- **R1** A device that never announced itself, or that runs software without
  the protocol, is invisible. This is why auto-clear stays off by default and
  why the protocol cannot claim to protect a mixed fleet.
- **R2** A device that crashes between producing history and republishing it
  loses that history from the log. Its drawing file may still carry the scene,
  including the effect of a deletion. No local backup on any device can recover
  memory that was never written down.
- **R3** A user who chooses "Clear anyway" accepts R2 for the devices named in
  `o`. The choice is permanent and visible in the epoch entry; the protocol
  does not hide it.
- **R4** Relay is assumed to deliver each message eventually while both
  devices stay open. If it drops a message forever, the clear simply refuses;
  the failure is a stuck clear, not a loss. A repair that keeps failing raises
  the warning in §7.2 instead of failing silently.
- **R5** Two clears that merge badly can produce a text that no longer parses
  as records. The devices still hold the drawings, so the next clear rebuilds
  the log from them; a device with no copy must restore the clearing device's
  backup (§12). This is the one case where the design relies on a backup.

## 11. Two clears at once

Two devices can propose and clear without either seeing the other's proposal:
a partition, a long Relay lag, or two users clicking at the same moment.

The protocol does **not** try to prevent this with a leader. A leader would be
a single device that must be online for any automatic clear, and a stale leader
is indistinguishable from a dead one without a clock. Instead:

- **I7 before deleting.** Both clears are individually safe for the state they
  acked, and before either replaces the text it checks that its snapshot covers
  the `c` of every epoch entry still present. A competing epoch entry that
  arrived first therefore protects its base: a device that cannot cover it
  refuses instead of deleting it.
- **Deterministic current epoch.** Both epoch entries are appended, and while
  both devices are live both survive: a replacement can delete the loser's
  snapshot lines, but the loser's control-document repair republishes its
  entry. The current epoch is the maximum `(e, nonce)`, with ties resolved
  lexicographically, so every device agrees without any further message.
- **No second rewrite.** The losing device records the surviving epoch, clears
  its freeze, runs the repair pass, and its snapshot's unique state is
  published as ordinary lines. The text may briefly contain two snapshot
  blocks; the next clear removes the redundancy.
- **Damage is repairable.** If the merged text interleaved at the character
  level, `parseLog` reports skipped lines, the repair pass republishes from the
  documents, and the next clear rewrites the text from them. The pre-clear
  backup exists on the device that cleared.

The honest limit: the I7 guard only sees an epoch entry that has arrived. If
the competing clear's entry is still in flight when the other device replaces
the text, that snapshot's lines can be deleted before anyone checks `c`. The
device that acknowledged to it still holds its own state and republishes it; if
that device has crashed, R2 applies. Concurrent clears therefore narrow the
window to "both partitions clear and the holder of the losing base dies before
it reconnects", rather than removing it. The cost is one redundant snapshot and
possibly one extra compaction; acked state is never silently dropped while its
holder is live.

## 12. Backups, restore and diagnostics

- Backups are byte copies of the text, so they now contain the control
  document's records as well. Restoring one merges its control state back,
  which only adds entries: an old epoch entry cannot beat the current maximum,
  so a backup cannot roll the epoch back.
- The merge-aware restore appends only records the current text lacks, control
  records included. Duplicate acks are ignored and an old epoch entry loses the
  maximum, so re-appending old control state is harmless.
- The restore chooser's "skipped" count is unaffected, because control records
  are ordinary records. This is a direct benefit of §3 over a line grammar.
- The base audit runs inside a fenced clear, not on every load. Before
  replacing the log, the clearing device checks that its snapshot covers the
  current epoch's `c`; a device that is behind the promised state refuses the
  clear and points at the backup. A truncated delivery is therefore caught
  before the next clear, not on every parse.
- Diagnostics gain five lines, which are the protocol's observability:

  ```
  Epoch: 4 (parent 3; this device has seen 4)
  Devices: 3 known, 2 acknowledged the last proposal (this: kR3...)
  Unsent history: 0 documents, 0 tombstone ranges, 0 unresolved
  Clearing: idle | proposed at 12:04:11, 1 of 2 acknowledged
  Ignored control entries: 0
  ```

  `Unsent history` is the counter to watch: it is the direct measure of history
  the log does not carry, including deletions and struct holes. A non-zero value that does not
  fall after a repair attempt is the signal that the view or Relay is dropping
  lines.
- `Drawings in log` must exclude the reserved control document, or every log
  would appear to hold one more drawing than it does.
- `Ignored control entries` counts entries rejected by shape validation
  (§4.5). A non-zero value is a protocol bug or a hostile writer, not normal
  noise, so it belongs in the diagnostics and in the copied report.

## 13. What changes in the code

- **`src/relay/RelayLogCodec.ts`** — add `CONTROL_DOC_ID` and `isControlDoc()`.
  No grammar change.
- **`src/relay/LogCompaction.ts`** — `documents()` already includes every doc,
  and the epoch entry is appended to the control doc before the snapshot is
  built, so the snapshot encodes it without a new argument. It takes an
  optional encryption key for snapshot lines.
- **`src/relay/CompactionProtocol.ts`** — `S(d)`, `T(d)` with struct ranges,
  range arithmetic, the unsent set and the repair delta. The later phases are
  split into `src/relay/ProtocolControl.ts` (entry validation, roster and
  epoch fold, coverage, base audit, prune, device status),
  `src/relay/FencedClear.ts` (wait, propose, collect, audit, replacement,
  epoch entry) and `src/relay/FencedPeer.ts` (acknowledge proposals after
  repair). Keeping them out of `RelayTransport.ts` matters: that class is
  already over 1,200 lines and owns batching, replay and retries.
- **`src/relay/RelayTransport.ts`** — `documentStates()`, `repair()`, the
  per-record decode cache (struct extents and delete set) and the deferred
  repair checks. The cache holds one `decodeUpdate` per unique payload.
  `recordCompaction()` rebuilds `T` from the snapshot records so the first
  post-clear `U` is not spuriously non-empty. The transport also has the
  freeze (`setFrozen`, `hasDataInFlightForFence`), `appendControl()`, protocol
  callbacks, encrypted encode/parse (`setLogKey`) and journal callbacks
  (`onLocalQueued`, `onRecordConfirmed`, `onCompacted`).
- **`src/relay/CompactionBackup.ts`** — control records are ordinary records,
  so the backup's record count includes them; the chooser reports records, not
  drawings. `mergeLogText` takes the optional log key so encrypted backups are
  read with the same passphrase.
- **`src/main.ts`** — orchestration: open → hello → repair → ack; the clear
  command's wait, base audit and refusal notices; the rollback state; the
  settings panel's device list.
- **`src/settings/Settings.ts`, `data.json`** — settings:
  `multiDeviceProtocol` (default on), `clearLeaseMs` (15 s), `clearFreezeMs`
  (30 s), `ackGraceMs` (10 s). Plugin data: `{ epoch, devices }` per log hash.
  Migration adds them without touching existing values.
- **`src/status/Diagnostics.ts`** — the five lines above; the control doc
  excluded from `Drawings`.
- **`src/ui/`** — a "Devices and clearing" section; the "Clear anyway" modal
  that lists silent devices and what is at risk.
- **`tests/`** — §14. The fake sink and the fake Obsidian module are sufficient
  for everything except the manual checks.

The transport's existing retry machinery stays. `U` and the retry pass overlap
deliberately: retries cover a line Relay discarded within seconds, `U` covers
anything that is still missing later, including structs and tombstones that
arrived from a peer rather than from a local edit.

## 14. Test plan

The protocol is a pure function of the control entries plus local summaries, so
almost all of it runs in the existing harness. No Obsidian and no Relay are
needed for the first three groups.

**Summaries and coverage**

1. A delete-only update leaves the doc's state vector unchanged and its delete
   set non-empty; `U` is non-empty before repair and empty after.
2. Coverage passes when the snapshot's struct ranges and delete set dominate
   every ack.
3. Coverage fails naming the client and clock range when a peer has one more
   struct, or a hole below its highest clock.
4. Coverage fails naming the client and deleted range when a peer has a
   tombstone the snapshot lacks.
5. Coverage fails on a document the creator does not have.
6. An ack with `w` and no `x` blocks the clear.
7. An ack for an older nonce is ignored.
8. The current epoch is the maximum `(e, nonce)`, including a tie.
9. A retire removes a device; a later hello restores it.
10. A proposal for an older epoch is ignored; a duplicate proposal is answered
    once.

**Transport integration (fake sink, real Yjs)**

11. A local edit or deletion with the view closed leaves `U ≠ ∅`; reopening
    the view drains the outbox, the line is published and `U` becomes empty.
    If the line was lost instead (a resync removed it, or its retries were
    exhausted), the repair pass publishes the delta. For a deletion the repair
    delta carries no structs and still carries the tombstone.
12. Applying that repair delta to a third document that still has the element
    removes it there.
13. An ack is written only after the flush; an ack whose repair cannot confirm
    is written with `w` and no `x`.
14. A peer acked, froze, then deleted: after the new epoch arrives, exactly one
    repair line restores the tombstone, and both documents agree.
15. A clear whose ack set is complete replaces the text with header + epoch +
    one line per document, including the control document.
16. A failed replace rolls back, leaves the persisted epoch unchanged, and
    leaves the epoch entry in the control document without damaging the text.
17. A second clear of an already-compact log does not bump the epoch.
18. `recordCompaction()` leaves `T(d)` equal to the new snapshot's summaries;
    the first post-clear `U` is empty for every document.
19. The control document is excluded from `Drawings` and the chooser's
    drawing-facing text, and included in backups and the snapshot.
20. Merging an old backup cannot lower the current epoch.
21. Two clears applied to the same text in either order produce the same
    current epoch.
22. A clear refuses when an epoch entry in the text has a `c` the snapshot does
    not cover (I7).
23. A damaged text (skipped lines) still allows a clear that rebuilds from the
    documents.

**Two-device simulation**

24. A and B both clear with no prior acks: both entries survive, one wins the
    tie, and the union of the snapshots contains both devices' drawings.
25. A clears while B is frozen and editing: B's post-ack element is absent from
    A's snapshot and present after B's repair.
26. A clears while B's transport view is closed but the app keeps running: on
    reopening the view, B's hello and repair publish what its documents held.
27. B's app restarts through A's clear: nothing is repairable on B, because its
    documents were rebuilt from the log. This is R2 and the test asserts the
    diagnostic, not recovery.

**Manual, in Obsidian (needs the runtime)**

28. Two devices, same log: clear on A, confirm B's diagnostics show the new
    epoch and `Unsent history: 0 documents, 0 tombstone ranges, 0 unresolved`.
29. Delete an element on B, lose its line (Relay resync), then clear on A: the
    element stays deleted on both devices.
30. Clear on A while B's transport view is closed: A refuses; with "Clear
    anyway", the epoch lists B in `o`.
31. Pause the protocol on B after both devices announced: A's clear refuses and
    names B; "Clear anyway" lists B in `o`, and retiring B on A also unblocks
    the clear.

**Out-of-order, overlapping and malformed input**

32. A delete for a struct the document has not seen is held in `pendingDs`:
    `S(d).ds` from the full update contains it, the record's own decode
    contributes it to `T(d).ds`, and the repair delta applied where the struct
    exists removes the element.
33. A dependent update applied before its dependency sets `unresolved`; the
    device refuses to ack with `w: "unresolved"`. When the record is in the
    text the repair delta is empty, because the pending struct is already
    there; when the line was lost the delta carries it again. Applying the
    dependency resolves the document, `U` becomes empty, the next ack
    succeeds, and the repair loop stops.
34. An unresolved document on the clearing device refuses the clear.
35. Two proposals at the same epoch: the peer acks both, the freeze lasts to
    the later deadline, a single epoch entry thaws it, and neither clear loses
    state.
36. A control entry with a missing field, a wrong type, an unknown kind or an
    unknown `v` is ignored and counted, and changes neither epoch, roster nor
    freeze.
37. Two records from one client, the earlier line lost: `T` covers only the
    later range, `U` names the missing clocks, the repair delta starts at the
    lowest missing clock, and a peer that saw only the later line resolves
    instead of holding a pending struct.

## 15. Parameters

| Name | Default | Why |
|---|---|---|
| `clearLeaseMs` | 15 s | Long enough for a Relay round trip on a slow link, short enough that a clear still feels immediate. Measured locally from first sight of the proposal. |
| `ackGraceMs` | 10 s | Extra wait after the lease while acks are still arriving with missing clocks. Expired acks do not count. |
| `clearFreezeMs` | 30 s | Peer-side cap, above lease + grace (25 s) so a freeze never expires before the creator decides. |
| `settleMs` | 750 ms | The log must be quiet before a proposal; it only avoids proposing in the middle of a local batch, and is unrelated to the 1.5 s confirmation timer. |
| `publishTimeoutMs` | 3 s | Bound on waiting for a repair line to appear in the local view before refusing to ack. The local view is synchronous, so this only covers a closed or overloaded view. |
| `repairQuietMs` | 1.2 s | Avoids publishing a delta for an update that is still in the 50 ms batching window. |
| `rosterCap` | 16 | Keeps the epoch entry bounded; more devices than this on one drawing log is an operational mistake. |
| `epochCap` | 2^31−1 | Refuses a corrupted or malicious epoch rather than overflowing. |

All durations are local and never compared across devices.

## 16. Rollout

1. **Summaries and repair — implemented.** `CONTROL_DOC_ID`, `S(d)`/`T(d)`
   with delete sets and the repair pass, in `CompactionProtocol.ts` and
   `RelayTransport.ts`.
2. **Epoch and roster — implemented.** Hello, epoch entries, persisted memory,
   rollback warning, pruning, diagnostics and the device list.
3. **Fenced clear — implemented.** Proposal, ack, freeze, coverage, base
   audit, refusal notices, manual override recorded in `o`, stale-epoch
   warning and post-epoch thaw with repair.
4. **Settings — implemented.** Device list with forget, protocol pause, lease
   and grace values, plus encryption passphrase and setup check.
5. **Default on — done in Unreleased; live two-device gate not run yet.** The
   protocol is on by default, but before calling it live-verified, run
   [docs/two-device-test.md](two-device-test.md) with both devices on the new
   build, including optional T10 and T11. Auto-clear stays off by default
   regardless.

A paused protocol is not a silent fallback: the clear command says that other
devices cannot be checked, and the diagnostics say `Clearing: paused`. Auto
clear refuses to run while paused.

## 17. Compatibility

| Peer | Data lines | Control document | Effect |
|---|---|---|---|
| v2, protocol on | applied | applied | fully fenced |
| v2, protocol paused | applied | applied, ignored | clearing on this device behaves as today; it stays in the roster from earlier entries, so other devices refuse until they clear anyway or retire it |
| v1 (current release) | applied | applied as an ordinary document, snapshotted by its clears | invisible to the protocol; the control state survives its clears, so the roster is not lost |
| Another editor or a human | may damage any line | may damage any line | outside the protocol; the backup and the skipped-line count are the only protections |

The control document surviving a v1 clear is the reason for the in-band
design. A v1 device cannot acknowledge anything, but it also cannot erase the
protocol's memory by compacting. If it clears before it has received the
control records, a v2 peer republishes them through the repair pass.

## 18. Open questions

- **Ack size.** A log with 50 drawings and 4 devices produces an ack of a few
  kilobytes per device per clear once delete sets are included. That is the
  estimate, not a measurement: the implementation should size it on a real
  vault before deciding whether acks should report only documents whose
  summary changed since the last epoch.
- **Decode cost.** One `Y.decodeUpdate` per unique record on first ingest is
  the price of describing the text, and it allocates the struct list rather
  than reading only headers. Measure it against a long log; if it hurts, the
  walk can be done lazily when a clear or a proposal starts, at the cost of
  repeating it after a reload.
- **Freeze UX.** Up to thirty seconds without outgoing strokes is invisible to
  a collaborator who is only watching, and noticeable to the one drawing. A
  status line during the freeze may be worth the noise; it is not in this
  design.
- **Roster hygiene.** Forget is manual. An automatic expiry would need a clock
  it can trust, which this design does not have. The settings panel should
  therefore show "last seen at epoch N" prominently enough that stale entries
  are obvious.
- **Control-document growth.** Pruning at clears bounds it, but a log that is
  never cleared accumulates one hello and a few acks per session. If that
  matters on real vaults, a hello can be skipped when the same session already
  wrote an ack in the current epoch.
