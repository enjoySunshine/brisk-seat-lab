/**
 * Deterministic seat-map constants and the contiguous delta journal used when a
 * client reconnects.
 *
 * The journal deliberately knows nothing about Colyseus sockets. It stores the
 * exact schema frames (including their one-byte protocol prefix) emitted by a
 * room tick, so tests can exercise gap/checksum behaviour without a server.
 */

export const MAP_WIDTH = 800;
export const MAP_HEIGHT = 600;
export const SEAT_TICK_MS = 50;

export interface Point {
  x: number;
  y: number;
}

/** Spawn points in canonical seat order. */
export const SPAWN_POINTS: readonly Point[] = Object.freeze([
  Object.freeze({ x: 120, y: 80 }),
  Object.freeze({ x: 340, y: 220 }),
  Object.freeze({ x: 510, y: 400 }),
  Object.freeze({ x: 700, y: 150 }),
]);

/** Positions after the scripted disconnect scenario. */
export const RECOVERED_POINTS: readonly Point[] = Object.freeze([
  Object.freeze({ x: 120, y: 80 }),
  Object.freeze({ x: 395, y: 220 }),
  Object.freeze({ x: 490, y: 415 }),
  Object.freeze({ x: 700, y: 150 }),
]);

/** Nine-character keys keep the seeded snapshot the same size as real sids. */
export const SEAT_KEYS = Object.freeze([
  "seat-0000",
  "seat-0001",
  "seat-0002",
  "seat-0003",
] as const);

export type ReplayFailureReason =
  | "no-confirmation"
  | "invalid-tick"
  | "future-tick"
  | "gap"
  | "checksum"
  | "discontinuous-journal";

export interface JournalEntry {
  tick: number;
  frame: Uint8Array;
  checksum: number;
}

export type CatchUpResult =
  | {
      ok: true;
      fromTick: number;
      toTick: number;
      frames: Uint8Array[];
      entries: JournalEntry[];
    }
  | {
      ok: false;
      reason: ReplayFailureReason;
      fromTick?: number;
      toTick: number;
    };

/** Small deterministic 32-bit FNV-1a hash. */
export function hashBytes(bytes: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function hashPositions(points: readonly Point[]): number {
  const text = points.map((p) => `${p.x},${p.y}`).join("|");
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * A bounded, contiguous tick -> frame log.
 *
 * Reconnection is all-or-nothing: if any requested tick is absent, callers
 * must fall back to a full snapshot rather than concatenating a partial delta
 * stream.
 */
export class DeltaJournal {
  private readonly entries = new Map<number, JournalEntry>();
  private firstTick: number | null = null;
  private lastTickValue = 0;

  readonly capacity: number;

  constructor(capacity = 2048) {
    this.capacity = capacity;
  }

  get lastTick(): number {
    return this.lastTickValue;
  }

  get size(): number {
    return this.entries.size;
  }

  reset(lastTick = 0): void {
    this.entries.clear();
    this.firstTick = null;
    this.lastTickValue = lastTick;
  }

  has(tick: number): boolean {
    return this.entries.has(tick);
  }

  get(tick: number): JournalEntry | undefined {
    return this.entries.get(tick);
  }

  /** Commit one tick. Ticks normally increase by exactly one. */
  commit(tick: number, frame: Uint8Array, checksum?: number): JournalEntry {
    if (!Number.isInteger(tick) || tick <= 0) {
      throw new RangeError(`journal tick must be a positive integer, got ${tick}`);
    }
    if (this.firstTick === null) {
      this.firstTick = tick;
    } else if (tick !== this.lastTickValue + 1 && !this.entries.has(tick)) {
      // Recording an out-of-order tick would make catch-up ambiguous. Tests that
      // want a hole call remove() after committing a contiguous history.
      throw new Error(`journal tick ${tick} does not follow ${this.lastTickValue}`);
    }

    const copy = Uint8Array.from(frame);
    const entry: JournalEntry = {
      tick,
      frame: copy,
      checksum: checksum ?? hashBytes(copy),
    };
    this.entries.set(tick, entry);
    this.lastTickValue = Math.max(this.lastTickValue, tick);
    this.evict();
    return entry;
  }

  /** Create the "one tick is missing" condition exercised by reconnect tests. */
  remove(tick: number): boolean {
    return this.entries.delete(tick);
  }

  /** Alias for tests/domain language that call this a gap. */
  invalidateTick(tick: number): boolean {
    return this.remove(tick);
  }

  corrupt(tick: number): boolean {
    const entry = this.entries.get(tick);
    if (!entry) return false;
    entry.checksum = (entry.checksum + 1) >>> 0;
    return true;
  }

  catchUp(lastConfirmedTick: number | undefined | null, expectedChecksum?: number): CatchUpResult {
    return this.replaySince(lastConfirmedTick, expectedChecksum);
  }

  /** Domain-language alias for {@link DeltaJournal.catchUp}. */
  replaySince(lastConfirmedTick: number | undefined | null, expectedChecksum?: number): CatchUpResult {
    const toTick = this.lastTickValue;

    if (lastConfirmedTick === undefined || lastConfirmedTick === null) {
      return { ok: false, reason: "no-confirmation", toTick };
    }
    if (!Number.isInteger(lastConfirmedTick) || lastConfirmedTick < 0) {
      return { ok: false, reason: "invalid-tick", fromTick: lastConfirmedTick, toTick };
    }
    if (lastConfirmedTick > toTick) {
      return { ok: false, reason: "future-tick", fromTick: lastConfirmedTick, toTick };
    }

    if (expectedChecksum !== undefined) {
      const confirmed = lastConfirmedTick === 0 ? undefined : this.entries.get(lastConfirmedTick);
      // Tick zero is the baseline snapshot; callers may compare its state hash
      // separately. For positive ticks, a mismatch means the histories diverged.
      if (confirmed && confirmed.checksum !== expectedChecksum) {
        return { ok: false, reason: "checksum", fromTick: lastConfirmedTick, toTick };
      }
    }

    const entries: JournalEntry[] = [];
    for (let tick = lastConfirmedTick + 1; tick <= toTick; tick++) {
      const entry = this.entries.get(tick);
      if (!entry) {
        return { ok: false, reason: "gap", fromTick: lastConfirmedTick, toTick };
      }
      entries.push(entry);
    }

    return {
      ok: true,
      fromTick: lastConfirmedTick,
      toTick,
      entries,
      frames: entries.map((entry) => entry.frame),
    };
  }

  /** Alias used by some replay-buffer vocabulary. */
  since(lastConfirmedTick: number | undefined | null, expectedChecksum?: number): CatchUpResult {
    return this.replaySince(lastConfirmedTick, expectedChecksum);
  }

  /** Return frames or throw when a snapshot fallback is required. */
  framesSince(lastConfirmedTick: number, expectedChecksum?: number): Uint8Array[] {
    const result = this.replaySince(lastConfirmedTick, expectedChecksum);
    if (!result.ok) throw new Error(`delta replay unavailable: ${result.reason}`);
    return result.frames;
  }

  private evict(): void {
    if (!this.firstTick) return;
    const oldestNeeded = this.lastTickValue - this.capacity + 1;
    while (this.firstTick < oldestNeeded) {
      this.entries.delete(this.firstTick);
      this.firstTick++;
    }
    // If there was a deliberate hole, firstTick may have been deleted and never
    // incremented correctly. Walk forward to the oldest retained entry.
    while (this.firstTick <= this.lastTickValue && !this.entries.has(this.firstTick)) {
      this.firstTick++;
    }
    if (this.firstTick > this.lastTickValue) this.firstTick = null;
  }
}

/** Mutable seat map used by pure/deterministic tests. */
export function createPointMap(): Point[] {
  return SPAWN_POINTS.map((p) => ({ ...p }));
}

export function stepSinglePlayer(points: Point[], seat = 1, amount = 5): Point[] {
  points[seat] = { ...points[seat], x: points[seat].x + amount };
  return points;
}

export function stepPairedPlayers(
  points: Point[],
  options: { seatA?: number; dx?: number; seatB?: number; ddx?: number; dy?: number } = {},
): Point[] {
  const { seatA = 1, dx = 5, seatB = 2, ddx = -4, dy = 3 } = options;
  points[seatA] = { ...points[seatA], x: points[seatA].x + dx };
  points[seatB] = { x: points[seatB].x + ddx, y: points[seatB].y + dy };
  return points;
}

/** Naming aliases for tests/modules that call this concept a replay buffer. */
export class ReplayBuffer extends DeltaJournal {}
export class TickJournal extends DeltaJournal {}
export class DeltaBuffer extends DeltaJournal {}
