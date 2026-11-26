import '@colyseus/sdk/debug';
import { Client, Callbacks, Room } from '@colyseus/sdk';

import type { server } from './server/vite.ts';
import type { MyRoom } from './MyRoom.ts';
import {
  MAP_HEIGHT,
  MAP_WIDTH,
  RECOVERED_POINTS,
  SPAWN_POINTS,
  hashPositions,
} from './seatReplay.ts';

const ROOM_NAME = 'my_room';

const logElement = document.querySelector<HTMLPreElement>('#log');
const button = document.querySelector<HTMLButtonElement>('#connect');
const statusEl = document.querySelector<HTMLSpanElement>('#status');
const canvas = document.querySelector<HTMLCanvasElement>('#game');
const ctx = canvas?.getContext('2d');

if (canvas) {
  canvas.width = MAP_WIDTH;
  canvas.height = MAP_HEIGHT;
}

type DrawnPlayer = { x: number; y: number; seat?: number; self?: boolean };
const players = new Map<string, DrawnPlayer>();
const packetLog: Array<{ at: number; direction: 'in' | 'out'; size: number; code?: number; url?: string }> = [];

let room: Room<MyRoom> | null = null;
let confirmedTick = 0;
let snapshotTick = 0;
let lastReplay: unknown = null;
let oldReconnectionCredential: string | null = null;

function log(message: string) {
  if (logElement) logElement.textContent = message;
}

function setStatus(state: 'idle' | 'connecting' | 'connected' | 'disconnected', text: string) {
  if (!statusEl) return;
  statusEl.className = state;
  statusEl.innerHTML = `<span class="dot"></span>${text}`;
}

/* -------------------------------------------------------------------------- */
/* WebSocket packet observation (size assertions use protocol byte 14/15).    */
/* -------------------------------------------------------------------------- */

const NativeWebSocket = window.WebSocket;
class ObservedWebSocket extends NativeWebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols);
    const urlText = String(url);
    this.addEventListener('message', (event: MessageEvent) => {
      const data = event.data;
      if (data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(data);
        packetLog.push({
          at: performance.now(),
          direction: 'in',
          size: data.byteLength,
          code: bytes[0],
          url: urlText,
        });
      } else if (data instanceof Blob) {
        packetLog.push({ at: performance.now(), direction: 'in', size: data.size, url: urlText });
        void data.arrayBuffer().then((buffer) => {
          const last = packetLog[packetLog.length - 1];
          if (last && last.url === urlText && last.size === buffer.byteLength) {
            last.code = new Uint8Array(buffer)[0];
          }
        });
      }
      if (packetLog.length > 1000) packetLog.splice(0, packetLog.length - 1000);
    });
  }
}
window.WebSocket = ObservedWebSocket as typeof WebSocket;

/* -------------------------------------------------------------------------- */
/* Canvas                                                                      */
/* -------------------------------------------------------------------------- */

function canvasPointData() {
  return Array.from(players.entries()).map(([id, p]) => ({
    id,
    x: Math.round(p.x),
    y: Math.round(p.y),
    seat: p.seat ?? null,
    self: id === room?.sessionId,
  }));
}

function stateChecksum(): number {
  return hashPositions(Array.from(players.values()).map((p) => ({ x: p.x, y: p.y })));
}

function acknowledge(tick: number) {
  room?.send('ack', { tick, checksum: stateChecksum() });
}

function draw() {
  if (!ctx || !canvas) return;

  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // Map frame and subtle 100px grid.
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
  ctx.lineWidth = 1;
  for (let x = 0; x <= MAP_WIDTH; x += 100) {
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, MAP_HEIGHT); ctx.stroke();
  }
  for (let y = 0; y <= MAP_HEIGHT; y += 100) {
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(MAP_WIDTH, y); ctx.stroke();
  }

  // Spawn crosshairs make the canonical coordinates readable even before move.
  ctx.strokeStyle = 'rgba(147, 197, 253, 0.35)';
  ctx.fillStyle = 'rgba(147, 197, 253, 0.55)';
  ctx.font = '12px monospace';
  ctx.textAlign = 'left';
  SPAWN_POINTS.forEach((p, i) => {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 18, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillText(`S${i + 1} ${p.x},${p.y}`, p.x + 22, p.y - 18);
  });

  const points = canvasPointData();
  for (const [sessionId, player] of players) {
    const isMe = sessionId === room?.sessionId || player.self;

    ctx.beginPath();
    ctx.arc(player.x, player.y, 10, 0, Math.PI * 2);
    ctx.fillStyle = isMe ? '#2563eb' : '#f97316';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#e0f2fe';
    ctx.stroke();

    ctx.fillStyle = '#f8fafc';
    ctx.font = '13px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`${Math.round(player.x)},${Math.round(player.y)}`, player.x, player.y - 18);
    ctx.fillStyle = '#9ca3af';
    ctx.font = '10px monospace';
    ctx.fillText(player.seat !== undefined ? `seat ${player.seat}` : sessionId.slice(0, 6), player.x, player.y + 25);
  }

  canvas.dataset.width = String(MAP_WIDTH);
  canvas.dataset.height = String(MAP_HEIGHT);
  canvas.dataset.tick = String(confirmedTick);
  canvas.dataset.snapshotTick = String(snapshotTick);
  canvas.dataset.points = JSON.stringify(points);
  canvas.dataset.expected = JSON.stringify(RECOVERED_POINTS);

  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

/* -------------------------------------------------------------------------- */
/* Test/automation surface                                                     */
/* -------------------------------------------------------------------------- */

function baseWsUrl() {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
}
function baseHttpUrl() {
  return `${location.protocol === 'https:' ? 'https' : 'http'}://${location.host}`;
}

const api = {
  roomName: ROOM_NAME,
  map: { width: MAP_WIDTH, height: MAP_HEIGHT },
  spawnPoints: SPAWN_POINTS,
  recoveredPoints: RECOVERED_POINTS,
  get room() { return room; },
  get confirmedTick() { return confirmedTick; },
  get snapshotTick() { return snapshotTick; },
  get lastReplay() { return lastReplay; },
  get oldReconnectionCredential() { return oldReconnectionCredential; },
  points: canvasPointData,
  packets: () => packetLog.slice(),
  stateFrames: () => packetLog.filter((p) => p.code === 14),
  patchFrames: () => packetLog.filter((p) => p.code === 15),
  send: (type: string, payload?: unknown) => room?.send(type, payload as never),
  reset: () => room?.send('scenario:reset'),
  stepSingle: (times = 1) => room?.send('scenario:step-single', { times }),
  stepPair: (times = 1) => room?.send('scenario:step-pair', { times }),
  tickOnce: (times = 1) => room?.send('tick_once', { times }),
  gap: (tick: number) => room?.send('replay:gap', { tick }),
  corrupt: (tick: number) => room?.send('replay:corrupt', { tick }),
  async connect() {
    if (!room) button?.click();
    return whenRoom();
  },
  async drop(holdMs = 900) {
    if (!room) throw new Error('not connected');
    oldReconnectionCredential = room.reconnectionToken;
    const reconnected = new Promise<void>((resolve) => room?.onReconnect(() => resolve()));
    await room.leave(false);
    await reconnected;
    await new Promise((r) => setTimeout(r, holdMs));
    return oldReconnectionCredential;
  },
  async rejectOldCredential(credential = oldReconnectionCredential) {
    if (!credential) throw new Error('no old credential');
    const testClient = new Client(baseWsUrl());
    try {
      const staleRoom = await testClient.reconnect(credential);
      await staleRoom.leave();
      return { accepted: true as const };
    } catch (error: any) {
      return {
        accepted: false as const,
        code: error?.code,
        message: error?.message ?? String(error),
      };
    }
  },
};

function whenRoom(timeoutMs = 15000): Promise<Room<MyRoom>> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (room) resolve(room);
      else if (Date.now() - start > timeoutMs) reject(new Error('room join timed out'));
      else setTimeout(check, 50);
    };
    check();
  });
}

for (const name of ['__seatLab', 'seatLab', '__game', 'game', '__briskSeat']) {
  (window as any)[name] = api;
}

/* -------------------------------------------------------------------------- */
/* HTTP demo buttons (unchanged endpoints)                                     */
/* -------------------------------------------------------------------------- */

const httpClient = new Client<typeof server>(baseWsUrl());

document.getElementById('btn-hello')?.addEventListener('click', async () => {
  const res = await httpClient.http.get('/hello');
  log(`/hello: ${JSON.stringify(res.data)}`);
});

document.getElementById('btn-time')?.addEventListener('click', async () => {
  const res = await httpClient.http.get('/time');
  log(`/time: ${JSON.stringify(res.data)}`);
});

document.getElementById('btn-express')?.addEventListener('click', async () => {
  const res = await fetch(`${baseHttpUrl()}/express-hello`);
  log(`/express-hello: ${JSON.stringify(await res.json())}`);
});

/* -------------------------------------------------------------------------- */
/* Optional manual controls                                                    */
/* -------------------------------------------------------------------------- */

function addControl(id: string, label: string, onClick: () => void) {
  const buttonEl = document.createElement('button');
  buttonEl.type = 'button';
  buttonEl.id = id;
  buttonEl.dataset.testid = id;
  buttonEl.textContent = label;
  buttonEl.style.margin = '8px 8px 0 0';
  buttonEl.addEventListener('click', onClick);
  canvas?.insertAdjacentElement('afterend', buttonEl);
}
addControl('reset-scene', '复位四点', () => api.reset());
addControl('step-single', '单人 +5', () => api.stepSingle(1));
addControl('step-pair', '双人一拍', () => api.stepPair(1));
addControl('drop-reconnect', '掉线 0.9 秒', () => { void api.drop(0).then(() => log('reconnected')); });

/* -------------------------------------------------------------------------- */
/* Join                                                                        */
/* -------------------------------------------------------------------------- */

button?.addEventListener('click', async () => {
  if (room) {
    await room.leave();
    return;
  }

  button.textContent = 'Connecting...';
  button.disabled = true;
  setStatus('connecting', 'Connecting...');

  try {
    const client = new Client<typeof server>(baseWsUrl());
    room = await client.joinOrCreate<MyRoom>(ROOM_NAME);

    // Immediate auto-reconnect for the ~0.9s drop scenario.
    room.reconnection.enabled = true;
    room.reconnection.minUptime = 0;
    room.reconnection.minDelay = 0;
    room.reconnection.maxDelay = 50;
    room.reconnection.backoff = () => 0;

    setStatus('connected', `Room ${room.roomId} | Session ${room.sessionId}`);
    button.textContent = 'Leave';
    button.disabled = false;

    const callbacks = Callbacks.get(room);

    callbacks.onAdd('players', (player, sessionId) => {
      players.set(sessionId, { x: player.x, y: player.y });
      callbacks.listen(player, 'x', (value) => {
        const p = players.get(sessionId);
        if (p) p.x = value;
      });
      callbacks.listen(player, 'y', (value) => {
        const p = players.get(sessionId);
        if (p) p.y = value;
      });
      log(`Player added: ${sessionId}`);
    });

    callbacks.onRemove('players', (_, sessionId) => {
      players.delete(sessionId);
      log(`Player removed: ${sessionId}`);
    });

    room.onMessage('seat_assigned', (payload: { seat: number | null }) => {
      const me = players.get(room!.sessionId);
      if (me) me.seat = payload.seat ?? undefined;
    });

    room.onMessage('snapshot', (payload: { tick: number; reason?: string }) => {
      snapshotTick = payload.tick;
      confirmedTick = payload.tick;
      acknowledge(payload.tick);
      log(`full snapshot @${payload.tick}${payload.reason ? ` (${payload.reason})` : ''}`);
    });

    room.onMessage('tick', (payload: { tick: number }) => {
      confirmedTick = payload.tick;
      acknowledge(payload.tick);
    });

    room.onMessage('replay', (payload: unknown) => {
      lastReplay = payload;
      const toTick = (payload as { toTick?: number })?.toTick;
      if (Number.isInteger(toTick)) confirmedTick = toTick as number;
      acknowledge(confirmedTick);
      log(`delta replay: ${JSON.stringify(payload)}`);
    });

    room.onDrop((code) => {
      setStatus('connecting', `Dropped (${code}), reconnecting...`);
      log(`Dropped (code: ${code}); keeping canvas and last confirmed tick`);
    });

    room.onReconnect(() => {
      setStatus('connected', `Room ${room?.roomId} | Session ${room?.sessionId}`);
      log('Reconnected; waiting for contiguous deltas or fallback snapshot');
    });

    room.onLeave((code) => {
      setStatus('disconnected', `Disconnected (code: ${code})`);
      log(`Left room (code: ${code})`);
      button.textContent = 'Join my_room';
      button.disabled = false;
      room = null;
      players.clear();
      confirmedTick = 0;
    });

    room.onError((code, message) => {
      log(`Error ${code}: ${message}`);
    });

    /* Keyboard movement: sends absolute position at the existing speed. */
    const speed = 5;
    const keys = new Set<string>();

    const onKeyDown = (e: KeyboardEvent) => {
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'w', 'a', 's', 'd'].includes(e.key)) {
        e.preventDefault();
        keys.add(e.key);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => keys.delete(e.key);

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);

    const moveLoop = setInterval(() => {
      if (keys.size === 0 || !room) return;
      let x = 0, y = 0;
      if (keys.has('ArrowLeft') || keys.has('a')) x -= speed;
      if (keys.has('ArrowRight') || keys.has('d')) x += speed;
      if (keys.has('ArrowUp') || keys.has('w')) y -= speed;
      if (keys.has('ArrowDown') || keys.has('s')) y += speed;
      if (x !== 0 || y !== 0) {
        const me = players.get(room.sessionId);
        room.send('move', { x: (me?.x ?? SPAWN_POINTS[0].x) + x, y: (me?.y ?? SPAWN_POINTS[0].y) + y });
      }
    }, 1000 / 30);

    room.onLeave(() => {
      clearInterval(moveLoop);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    });

  } catch (e) {
    setStatus('disconnected', 'Connection failed');
    log(`Connection failed: ${e instanceof Error ? e.message : String(e)}`);
    button.textContent = 'Join my_room';
    button.disabled = false;
    room = null;
  }
});
