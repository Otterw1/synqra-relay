import { acknowledgeProposals, type PeerAckContext } from "../../src/relay/FencedPeer";
import { LOG_HEADER } from "../../src/relay/RelayLogCodec";
import {
  RelayTransport,
  type TransportSink,
} from "../../src/relay/RelayTransport";

/**
 * Two-client simulation harness: each client has a real RelayTransport and an
 * in-memory sink, and the network merges local appends into one shared text,
 * broadcasts replacements (compaction), and delivers the result to every
 * client. It models Relay's text view without Obsidian: line appends are
 * commutative, compaction replaces the shared text, and either direction can
 * be dropped by editing `network.text` and pumping again.
 */

export class MemorySink implements TransportSink {
  content = "";
  /** When true, appends are accepted but discarded, like a resyncing view. */
  dropAppends = false;
  private readonly open = true;

  append(line: string): void {
    if (this.dropAppends) return;
    this.content += `${line}\n`;
  }

  replace(text: string): boolean {
    this.content = text;
    return true;
  }

  isOpen(): boolean {
    return this.open;
  }

  text(): string {
    return this.content;
  }
}

export class SimClient {
  readonly transport: RelayTransport;
  readonly sink: MemorySink;
  readonly answered = new Set<string>();
  readonly firstSeen = new Map<string, number>();

  constructor(
    readonly deviceId: string,
    batchMs = 0,
    retryMs = 5,
    sink = new MemorySink(),
  ) {
    this.transport = new RelayTransport(batchMs, retryMs, 0);
    this.sink = sink;
    this.transport.setSink(sink);
    this.transport.ingest("", true);
    this.transport.sinkReady(sink);
  }

  peerContext(freezeMs: number, ackGraceMs: number): PeerAckContext {
    return {
      deviceId: this.deviceId,
      sessionId: `session-${this.deviceId}`,
      freezeMs,
      ackGraceMs,
    };
  }
}

export class SimNetwork {
  text = `${LOG_HEADER}\n`;
  private readonly lastSeen = new Map<SimClient, string>();

  constructor(readonly clients: SimClient[]) {
    for (const client of clients) {
      client.sink.content = this.text;
      client.transport.ingest(this.text, false);
      this.lastSeen.set(client, this.text);
    }
  }

  /** Merge local appends and replacements, then deliver to every client. */
  pump(): void {
    let shared = this.text;
    const appended: string[] = [];
    let replaced = false;

    for (const client of this.clients) {
      const current = client.sink.content;
      const previous = this.lastSeen.get(client) ?? "";
      if (!current.startsWith(previous)) {
        shared = current.endsWith("\n") ? current : `${current}\n`;
        replaced = true;
        continue;
      }
      for (const line of current.slice(previous.length).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed === LOG_HEADER) continue;
        if (!appended.includes(trimmed)) appended.push(trimmed);
      }
    }

    if (replaced) {
      // A snapshot is a full replacement. Appends that were already in it are
      // covered by the snapshot; concurrent local lines are re-published by
      // their owner through the repair pass, as the protocol specifies.
    } else {
      const existing = new Set(
        shared
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0),
      );
      for (const line of appended) {
        if (existing.has(line)) continue;
        shared += `${line}\n`;
        existing.add(line);
      }
    }

    this.text = shared.endsWith("\n") ? shared : `${shared}\n`;
    for (const client of this.clients) {
      const changed = this.lastSeen.get(client) !== this.text;
      client.sink.content = this.text;
      if (changed) client.transport.ingest(this.text, false);
      this.lastSeen.set(client, this.text);
    }
  }

  /** Force a specific shared text (drops, shuffles) onto every client. */
  deliver(text: string): void {
    this.text = text.endsWith("\n") ? text : `${text}\n`;
    for (const client of this.clients) {
      client.sink.content = this.text;
      client.transport.ingest(this.text, false);
      this.lastSeen.set(client, this.text);
    }
  }

  /** Let every client acknowledge fresh proposals. */
  deliverAcks(freezeMs: number, graceMs: number): void {
    for (const client of this.clients) {
      acknowledgeProposals(
        client.transport,
        client.peerContext(freezeMs, graceMs),
        client.answered,
        client.firstSeen,
        graceMs,
      );
    }
  }

  /** Append one hello per client and deliver it. */
  hello(): void {
    for (const client of this.clients) {
      client.transport.appendControl({
        k: "h",
        v: 2,
        d: client.deviceId,
        s: `session-${client.deviceId}`,
        t: 1_700_000_000_000,
      });
    }
    this.pump();
  }
}

export async function waitFor(
  check: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Run a fenced clear while a timer pumps the network and peer acks. */
export async function runClearWithPeers<T>(
  network: SimNetwork,
  run: () => Promise<T>,
  freezeMs: number,
  graceMs: number,
): Promise<T> {
  const timer = setInterval(() => {
    network.pump();
    network.deliverAcks(freezeMs, graceMs);
    network.pump();
  }, 2);
  try {
    return await run();
  } finally {
    clearInterval(timer);
    network.pump();
  }
}
