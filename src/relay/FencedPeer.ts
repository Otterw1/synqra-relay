import { isControlDoc } from "./RelayLogCodec";
import {
  currentEpoch,
  parseControlEntries,
  summaryToWire,
  type AckEntry,
} from "./ProtocolControl";
import type { RelayTransport } from "./RelayTransport";

/**
 * Peer side of the fenced clear (§7.4):
 * for each fresh, unexpired proposal at the current epoch, flush and repair,
 * refuse with `w` when this device still holds unshared history, otherwise
 * acknowledge its document summaries, then freeze data appends until the new
 * epoch arrives or the freeze deadline passes.
 */

export interface PeerAckContext {
  deviceId: string;
  sessionId: string;
  freezeMs: number;
  ackGraceMs?: number;
  now?: () => number;
}

export interface PeerAckResult {
  acked: string[];
  refused: string[];
}

export function acknowledgeProposals(
  transport: RelayTransport,
  context: PeerAckContext,
  answered: Set<string> = new Set(),
  firstSeen: Map<string, number> = new Map(),
  ackGraceMs = 10_000,
): PeerAckResult {
  const result: PeerAckResult = { acked: [], refused: [] };
  const now = context.now ?? (() => performance.now());
  const grace = context.ackGraceMs ?? ackGraceMs;

  const entries = parseControlEntries(transport.controlEntries()).entries;
  const info = currentEpoch(entries);

  for (const proposal of entries) {
    if (proposal.k !== "p") continue;
    if (proposal.d === context.deviceId) continue;
    if (proposal.e !== info.epoch) continue;
    if (answered.has(proposal.n)) continue;

    const alreadyWritten = entries.some(
      (entry) =>
        entry.k === "a" &&
        entry.d === context.deviceId &&
        entry.n === proposal.n,
    );
    if (alreadyWritten) {
      answered.add(proposal.n);
      continue;
    }

    let observed = firstSeen.get(proposal.n);
    if (observed === undefined) {
      observed = now();
      firstSeen.set(proposal.n, observed);
    }
    // A proposal older than lease + grace from first sight is ignored.
    if (now() - observed > proposal.l + grace) {
      answered.add(proposal.n);
      continue;
    }

    transport.flushNow();
    transport.repair({ force: true });

    const states = transport
      .documentStates()
      .filter((state) => !isControlDoc(state.docId));
    const unresolved = states.some((state) => state.unsent.unresolved);
    const unsent = states.some((state) => !state.unsent.empty);

    let ack: AckEntry;
    if (unresolved) {
      ack = {
        k: "a",
        v: 2,
        e: proposal.e,
        n: proposal.n,
        d: context.deviceId,
        s: context.sessionId,
        w: "unresolved",
        t: Date.now(),
      };
      result.refused.push(proposal.n);
    } else if (unsent) {
      ack = {
        k: "a",
        v: 2,
        e: proposal.e,
        n: proposal.n,
        d: context.deviceId,
        s: context.sessionId,
        w: "unsent",
        t: Date.now(),
      };
      result.refused.push(proposal.n);
    } else {
      ack = {
        k: "a",
        v: 2,
        e: proposal.e,
        n: proposal.n,
        d: context.deviceId,
        s: context.sessionId,
        x: states.map((state) => summaryToWire(state.docId, state.summary)),
        t: Date.now(),
      };
      result.acked.push(proposal.n);
    }

    transport.appendControl(ack);
    answered.add(proposal.n);
    // Only a successful ack freezes this device. A refusal means no clear is
    // allowed, so blocking data writes would be a needless outage.
    if (ack.w === undefined) {
      transport.setFrozen(now() + context.freezeMs, proposal.e);
    }
  }

  return result;
}
