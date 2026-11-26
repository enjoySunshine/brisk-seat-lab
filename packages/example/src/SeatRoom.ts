import { CloseCode, Room, type Client, Protocol } from "@colyseus/core";
import { schema, t, type SchemaType } from "@colyseus/schema";
import {
  DeltaJournal,
  MAP_HEIGHT,
  MAP_WIDTH,
  RECOVERED_POINTS,
  SEAT_KEYS,
  SEAT_TICK_MS,
  SPAWN_POINTS,
  hashPositions,
  type Point,
} from "./seatReplay.ts";

export const Player = schema({
  x: t.number(),
  y: t.number(),
  score: t.number(),
});
export type Player = SchemaType<typeof Player>;

export const SeatRoomState = schema({
  mapWidth: t.number(),
  mapHeight: t.number(),
  players: t.map(Player),
});
export type SeatRoomState = SchemaType<typeof SeatRoomState>;

type SeatClient = Client & {
  sessionId: string;
  send(type: string, message?: unknown): void;
  raw(data: Uint8Array | Buffer, options?: unknown, cb?: (err?: Error) => void): void;
  __seatRawWrapped?: boolean;
};

type SnapshotSender = (client: SeatClient, reason: string) => void;

function clampCoordinate(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function payloadTick(payload: any): number | undefined {
  if (typeof payload === "number") return payload;
  if (!payload || typeof payload !== "object") return undefined;
  for (const key of ["tick", "confirmedTick", "lastConfirmedTick", "ackedTick", "seq"]) {
    if (Number.isInteger(payload[key])) return payload[key] as number;
  }
  return undefined;
}

export class SeatRoom extends Room<{ state: SeatRoomState }> {
  state = new SeatRoomState();

  public readonly tickMs = SEAT_TICK_MS;
  public currentTick = 0;
  public readonly journal = new DeltaJournal(4096);

  public readonly confirmedTicks = new Map<string, number>();
  public readonly confirmedChecksums = new Map<string, number>();
  public readonly seatBySession = new Map<string, number>();
  public readonly sessionBySeat = new Map<number, string>();

  public lastReconnect: Record<string, unknown> | null = null;
  public reconnectHistory: Array<Record<string, unknown>> = [];

  private captureTick: number | null = null;
  private sendSnapshot: SnapshotSender | null = null;

  onCreate(options: any) {
    this.seatReservationTimeout = 31;
    this.maxClients = 16;

    // map dimensions
    this.state.mapWidth = MAP_WIDTH;
    this.state.mapHeight = MAP_HEIGHT;
    this.seedSeats();

    this.installReplayHooks();
    this.registerSeatMessages();

    this.onMessage("__move", (client, message) => {})
    this.onMessage("__dummy", (client, message) => { })

    this.onMessage("move_with_validation", (client: SeatClient, message: any) => {
      this.applyMoveMessage(client, message);
    });

    // One fixed 50ms simulation/patch beat. patchRate=0 stops the framework's
    // independent timer; tick() calls broadcastPatch() after mutating state.
    this.setSimulationInterval(() => this.tick(), this.tickMs);
    this.patchRate = 0;

    // Tests/boot scripts can ask for the scripted scene immediately.
    if (options?.scenario === "recovered" || options?.demo === "recovered") {
      this.setRecoveredPositions();
    }
  }

  /** Create the four canonical seats with score=0 (the 107-byte baseline). */
  seedSeats(): void {
    this.state.players.clear();
    this.seatBySession.clear();
    this.sessionBySeat.clear();
    this.confirmedTicks.clear();
    this.confirmedChecksums.clear();
    this.journal.reset(0);
    this.currentTick = 0;

    SPAWN_POINTS.forEach((point, index) => {
      const player = new Player();
      player.x = point.x;
      player.y = point.y;
      player.score = 0;
      this.state.players.set(SEAT_KEYS[index], player);
    });
  }

  setRecoveredPositions(): void {
    RECOVERED_POINTS.forEach((point, index) => {
      const key = this.sessionBySeat.get(index) ?? SEAT_KEYS[index];
      const player = this.state.players.get(key);
      if (player) {
        player.x = point.x;
        player.y = point.y;
      }
    });
  }

  private registerSeatMessages(): void {
    const ack = (client: SeatClient, payload: any) => {
      const tick = payloadTick(payload) ?? this.currentTick;
      this.acknowledgeTick(client.sessionId, tick, payload?.checksum ?? payload?.hash);
    };

    for (const type of ["ack", "tick_ack", "tick-ack", "confirm", "confirmed", "state:ack", "replay:ack"]) {
      this.onMessage(type, ack);
    }

    this.onMessage("move_by", (client: SeatClient, payload: any) => {
      const dx = Number(payload?.dx ?? payload?.x ?? 0);
      const dy = Number(payload?.dy ?? payload?.y ?? 0);
      this.applyMoveMessage(client, { dx, dy, delta: true });
    });

    this.onMessage("scenario:reset", () => this.seedSeats());
    this.onMessage("reset", () => this.seedSeats());

    this.onMessage("scenario:step-single", (_client: SeatClient, payload: any) => {
      const times = Math.max(1, Math.min(100, Number(payload?.times ?? 1)));
      for (let i = 0; i < times; i++) this.moveSeat(1, 5, 0);
    });
    this.onMessage("scenario:step-pair", (_client: SeatClient, payload: any) => {
      const times = Math.max(1, Math.min(100, Number(payload?.times ?? 1)));
      for (let i = 0; i < times; i++) {
        this.moveSeat(1, 5, 0);
        this.moveSeat(2, -4, 3);
      }
    });
    this.onMessage("scenario:recovered", () => this.setRecoveredPositions());

    // Deterministic/manual tests can advance exactly one or N beats.
    this.onMessage("tick_once", (_client: SeatClient, payload: any) => {
      const times = Math.max(1, Math.min(1000, Number(payload?.times ?? 1)));
      for (let i = 0; i < times; i++) this.tick();
    });

    this.onMessage("replay:gap", (_client: SeatClient, payload: any) => {
      this.journal.invalidateTick(Number(payload?.tick));
    });
    this.onMessage("replay:corrupt", (_client: SeatClient, payload: any) => {
      this.journal.corrupt(Number(payload?.tick));
    });
    this.onMessage("replay:status", (client: SeatClient) => {
      client.send("replay:status", {
        tick: this.currentTick,
        confirmedTick: this.confirmedTicks.get(client.sessionId) ?? null,
        lastReconnect: this.lastReconnect,
      });
    });
  }

  acknowledgeTick(
    sessionIdOrClient: string | { sessionId: string },
    tick: number = this.currentTick,
    checksum?: number,
  ): number {
    const sessionId = typeof sessionIdOrClient === "string"
      ? sessionIdOrClient
      : sessionIdOrClient.sessionId;
    const safeTick = Math.max(0, Math.min(this.currentTick, Math.floor(tick)));
    this.confirmedTicks.set(sessionId, safeTick);
    if (Number.isFinite(checksum)) {
      this.confirmedChecksums.set(sessionId, Number(checksum) >>> 0);
    } else {
      const entry = this.journal.get(safeTick);
      if (entry) this.confirmedChecksums.set(sessionId, entry.checksum);
    }
    return safeTick;
  }

  ackTick(sessionIdOrClient: string | { sessionId: string }, tick?: number, checksum?: number): number {
    return this.acknowledgeTick(sessionIdOrClient, tick, checksum);
  }

  confirmTick(sessionIdOrClient: string | { sessionId: string }, tick?: number, checksum?: number): number {
    return this.acknowledgeTick(sessionIdOrClient, tick, checksum);
  }

  setConfirmedTick(sessionIdOrClient: string | { sessionId: string }, tick?: number): number {
    return this.acknowledgeTick(sessionIdOrClient, tick);
  }

  ack(sessionIdOrClient: string | { sessionId: string }, tick?: number, checksum?: number): number {
    return this.acknowledgeTick(sessionIdOrClient, tick, checksum);
  }

  /** Mutate one canonical seat and keep x/y inside the 800x600 map. */
  moveSeat(seat: number, dx: number, dy: number): void {
    const key = this.sessionBySeat.get(seat) ?? SEAT_KEYS[seat];
    const player = key ? this.state.players.get(key) : undefined;
    if (!player) return;
    player.x = clampCoordinate(player.x + dx, 0, MAP_WIDTH);
    player.y = clampCoordinate(player.y + dy, 0, MAP_HEIGHT);
  }

  private applyMoveMessage(client: SeatClient, message: any): void {
    const seat = this.seatBySession.get(client.sessionId);
    const key = seat === undefined ? client.sessionId : (this.sessionBySeat.get(seat) ?? client.sessionId);
    const player = this.state.players.get(key);
    if (!player) return;

    if (message?.delta || message?.dx !== undefined || message?.dy !== undefined) {
      player.x = clampCoordinate(player.x + Number(message.dx ?? message.x ?? 0), 0, MAP_WIDTH);
      player.y = clampCoordinate(player.y + Number(message.dy ?? message.y ?? 0), 0, MAP_HEIGHT);
    } else {
      player.x = clampCoordinate(Number(message.x), 0, MAP_WIDTH);
      player.y = clampCoordinate(Number(message.y), 0, MAP_HEIGHT);
    }
  }

  private claimSeat(client: SeatClient, options: any): number | null {
    const existing = this.seatBySession.get(client.sessionId);
    if (existing !== undefined) {
      this.sessionBySeat.set(existing, client.sessionId);
      return existing;
    }

    let seat = Number(options?.seat ?? options?.spawn ?? options?.index);
    if (!Number.isInteger(seat) || seat < 0 || seat >= SPAWN_POINTS.length) {
      seat = SPAWN_POINTS.findIndex((_, index) => !this.sessionBySeat.has(index));
    }
    if (seat < 0) return null; // fifth+ connection is an observer

    const npcKey = SEAT_KEYS[seat];
    if (this.state.players.has(npcKey)) this.state.players.delete(npcKey);

    if (!this.state.players.has(client.sessionId)) {
      const player = new Player();
      player.x = SPAWN_POINTS[seat].x;
      player.y = SPAWN_POINTS[seat].y;
      player.score = 0;
      this.state.players.set(client.sessionId, player);
    }

    this.seatBySession.set(client.sessionId, seat);
    this.sessionBySeat.set(seat, client.sessionId);
    return seat;
  }

  /**
   * Intercept the framework's private sendFullState hook. A reconnecting client
   * with a contiguous confirmed history receives only missed patch frames.
   * Everyone else, including first-time clients, receives the 107-byte baseline.
   */
  private installReplayHooks(): void {
    const room = this as unknown as Record<string, unknown>;
    const baseSendFullState = (Room.prototype as unknown as {
      sendFullState?: (client: SeatClient) => void;
    }).sendFullState;

    this.sendSnapshot = (client, reason) => {
      this.recordReconnect(client, { mode: "snapshot", reason, tick: this.currentTick });
      baseSendFullState?.call(this, client);
      // Tell the stateful browser client which tick the full baseline represents.
      try { client.send("snapshot", { tick: this.currentTick, reason }); } catch { /* socket closing */ }
      // The baseline is not confirmed until the client acks its tick.
    };

    room.sendFullState = (client: SeatClient) => {
      this.installRawObserver(client);

      const confirmedTick = this.confirmedTicks.get(client.sessionId);
      if (confirmedTick === undefined || !this.seatBySession.has(client.sessionId)) {
        this.sendSnapshot?.(client, "no-confirmation");
        return;
      }

      const checksum = this.confirmedChecksums.get(client.sessionId);
      const result = this.journal.catchUp(confirmedTick, checksum);
      if (!result.ok) {
        this.sendSnapshot?.(client, result.reason);
        return;
      }

      this.recordReconnect(client, {
        mode: "delta",
        fromTick: result.fromTick,
        toTick: result.toTick,
        frames: result.frames.length,
        byteLengths: result.frames.map((frame) => frame.length),
      });

      for (const frame of result.frames) {
        client.raw(Uint8Array.from(frame));
      }
      try {
        client.send("replay", {
          fromTick: result.fromTick,
          toTick: result.toTick,
          frames: result.frames.length,
          byteLengths: result.frames.map((frame) => frame.length),
        });
      } catch { /* socket closing */ }
      // Confirmation is advanced only by the client's replay ack.
    };
  }

  private recordReconnect(client: SeatClient, details: Record<string, unknown>): void {
    const record = {
      at: Date.now(),
      sessionId: client.sessionId,
      ...details,
    };
    this.lastReconnect = record;
    this.reconnectHistory.push(record);
    if (this.reconnectHistory.length > 100) this.reconnectHistory.shift();
  }

  private installRawObserver(client: SeatClient): void {
    if (client.__seatRawWrapped) return;
    client.__seatRawWrapped = true;

    const originalRaw = client.raw.bind(client);
    client.raw = (data: Uint8Array | Buffer, options?: unknown, cb?: (err?: Error) => void) => {
      try {
        this.observeRawFrame(data);
      } catch (error) {
        console.warn("seat journal observer failed", error);
      }
      return cb ? originalRaw(data, options as never, cb) : originalRaw(data, options as never);
    };
  }

  private observeRawFrame(data: Uint8Array | Buffer): void {
    if (this.captureTick === null || !data || data.length === 0) return;
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes[0] !== Protocol.ROOM_STATE_PATCH) return;
    if (this.journal.has(this.captureTick)) return;

    const points: Point[] = [];
    this.state.players.forEach((player: Player) => points.push({ x: player.x, y: player.y }));
    this.journal.commit(this.captureTick, bytes, hashPositions(points));
  }

  onJoin(client: SeatClient, options: any) {
    this.installRawObserver(client);
    const seat = this.claimSeat(client, options);
    try { client.send("seat_assigned", { seat, seats: SPAWN_POINTS.length }); } catch { /* noop */ }
    console.log("ON JOIN", { sessionId: client.sessionId, seat });
  }

  public onReconnect(client: SeatClient): void | Promise<any> {
    this.installRawObserver(client);
    const seat = this.seatBySession.get(client.sessionId) ?? null;
    try { client.send("seat_assigned", { seat, seats: SPAWN_POINTS.length, reconnected: true }); } catch { /* noop */ }
    console.log(client.sessionId, "reconnected at seat", seat);
  }

  /** One authoritative 50ms beat. */
  tick(): void {
    this.update(this.currentTick + 1);
    this.broadcastPatch();
    this.broadcast("tick", { tick: this.currentTick, tickMs: this.tickMs });
  }

  /** Journal patches even when a test calls broadcastPatch() directly. */
  broadcastPatch(): boolean {
    this.currentTick++;
    this.captureTick = this.currentTick;
    try {
      const hasChanges = super.broadcastPatch();
      if (!this.journal.has(this.currentTick)) {
        const emptyPatch = Uint8Array.of(Protocol.ROOM_STATE_PATCH);
        const points: Point[] = [];
        this.state.players.forEach((player: Player) => points.push({ x: player.x, y: player.y }));
        this.journal.commit(this.currentTick, emptyPatch, hashPositions(points));
      }
      return hasChanges;
    } finally {
      this.captureTick = null;
    }
  }

  update(_tick?: number) {
    // Movement is input/scenario driven. Keeping this hook makes the room easy
    // to extend without changing the fixed tick/replay machinery.
  }

  async onLeave(client: SeatClient, code: number) {
    try {
      if (code === CloseCode.CONSENTED) { throw new Error("consented leave"); }

      console.log(client.sessionId, "waiting for reconnection...");
      await this.allowReconnection(client, 10);

      console.log(client.sessionId, "reconnected!");

    } catch (e) {
      const seat = this.seatBySession.get(client.sessionId);
      this.state.players.delete(client.sessionId);
      this.confirmedTicks.delete(client.sessionId);
      this.confirmedChecksums.delete(client.sessionId);
      this.seatBySession.delete(client.sessionId);
      if (seat !== undefined && this.sessionBySeat.get(seat) === client.sessionId) {
        this.sessionBySeat.delete(seat);
        // Preserve the four-seat map for the demo after reservation expiry.
        const player = new Player();
        player.x = SPAWN_POINTS[seat].x;
        player.y = SPAWN_POINTS[seat].y;
        player.score = 0;
        this.state.players.set(SEAT_KEYS[seat], player);
      }
      console.log(client.sessionId, "left!");
    }
  }

  onCacheRoom() {
    return { hello: true };
  }

  onRestoreRoom(cached: any): void {
    console.log("onRestoreRoom", cached);
  }

  onDispose() {
    console.log("room", this.roomId, "disposing...");
  }

  onBeforeShutdown() {
    //
    // Disconnect all clients after 5 seconds
    //
    this.clock.setTimeout(() => this.disconnect(), 5 * 1000);
  }

}
