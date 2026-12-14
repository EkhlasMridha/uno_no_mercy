import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server as HttpServer,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { io as connect, type Socket } from 'socket.io-client';
import { playerNameSchema } from '@nomercy/shared';
import type {
  Ack,
  ChatMessage,
  ClientToServerEvents,
  GameStateView,
  RoomView,
  ServerToClientEvents,
  SessionInfo,
} from '@nomercy/shared';
import { createHttpApp } from '../src/http/app.js';
import { createRequestGuard } from '../src/http/request-guard.js';
import { createSocketServer } from '../src/net/socket-server.js';
import { seededRng } from '../src/engine/index.js';

type ClientSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

interface TestClient {
  socket: ClientSocket;
  room: RoomView | null;
  game: GameStateView | null;
  raw: string[];
}

let httpServer: HttpServer;
let url: string;
let closeServer: () => void;
const clients: TestClient[] = [];

beforeAll(async () => {
  httpServer = createServer(createHttpApp(null));
  const { io } = createSocketServer(httpServer, {
    rng: seededRng(99),
    reconnectGraceMs: 60_000,
    checkInvariants: true,
    computerMoveDelayMs: 5,
    turnHoldMs: 0,
    dealHold: false,
  });
  closeServer = () => io.close();
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  for (const c of clients) c.socket.disconnect();
  closeServer();
  httpServer.close();
});

async function newClient(): Promise<TestClient> {
  const socket: ClientSocket = connect(url, { transports: ['websocket'], forceNew: true });
  const client: TestClient = { socket, room: null, game: null, raw: [] };
  socket.on('room:state', (room) => {
    client.room = room;
    client.raw.push(JSON.stringify(room));
  });
  socket.on('game:state', (game) => {
    client.game = game;
    client.raw.push(JSON.stringify(game));
  });
  await new Promise<void>((resolve) => socket.on('connect', () => resolve()));
  clients.push(client);
  return client;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyEmit = (event: string, payload: unknown) => Promise<any>;
async function emit<T>(
  client: TestClient,
  event: keyof ClientToServerEvents,
  payload: unknown,
): Promise<Ack<T>> {
  return (client.socket.timeout(3000).emitWithAck as unknown as AnyEmit)(event, payload);
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(check()).toBe(true);
};

let commandSeq = 0;
const commandId = () => `cmd_test_${++commandSeq}_xxxxxx`;

describe('multiplayer over Socket.IO', () => {
  it('creates, joins, starts and keeps hands private', async () => {
    const host = await newClient();
    const guest = await newClient();

    const created = await emit<SessionInfo>(host, 'room:create', {
      name: 'Host',
      gender: 'male',
      maxPlayers: 4,
    });
    expect(created.ok).toBe(true);
    const session = (created as { data: SessionInfo }).data;

    const badJoin = await emit(guest, 'room:join', { code: '!!', name: 'Guest', gender: 'female' });
    expect(badJoin).toMatchObject({ ok: false, error: { code: 'INVALID_PAYLOAD' } });
    const noGender = await emit(guest, 'room:join', { code: session.roomCode, name: 'Guest' });
    expect(noGender).toMatchObject({ ok: false, error: { code: 'INVALID_PAYLOAD' } });
    const badGender = await emit(guest, 'room:join', {
      code: session.roomCode,
      name: 'Guest',
      gender: 'robot',
    });
    expect(badGender).toMatchObject({ ok: false, error: { code: 'INVALID_PAYLOAD' } });

    const joined = await emit<SessionInfo>(guest, 'room:join', {
      code: session.roomCode,
      name: 'Guest',
      gender: 'female',
    });
    expect(joined.ok).toBe(true);
    const guestSession = (joined as { data: SessionInfo }).data;

    const early = await emit(host, 'game:start', {});
    expect(early).toMatchObject({ ok: false, error: { code: 'PLAYERS_NOT_READY' } });
    const notHost = await emit(guest, 'game:start', {});
    expect(notHost).toMatchObject({ ok: false, error: { code: 'NOT_HOST' } });

    await emit(guest, 'room:ready', { ready: true });
    expect((await emit(host, 'game:start', {})).ok).toBe(true);
    await until(() => host.game !== null && guest.game !== null);

    // Privacy: no client ever receives the other player's card ids or token.
    const hostCards = host.game!.me.hand.map((c) => c.id);
    const guestCards = guest.game!.me.hand.map((c) => c.id);
    expect(hostCards).toHaveLength(7);
    for (const id of hostCards) expect(guest.raw.join('')).not.toContain(id);
    for (const id of guestCards) expect(host.raw.join('')).not.toContain(id);
    expect(host.raw.join('')).not.toContain(guestSession.reconnectToken);
    expect(guest.raw.join('')).not.toContain(session.reconnectToken);

    // Late joiners are rejected once the game started.
    const late = await newClient();
    const lateJoin = await emit(late, 'room:join', {
      code: session.roomCode,
      name: 'Late',
      gender: 'male',
    });
    expect(lateJoin).toMatchObject({ ok: false, error: { code: 'GAME_IN_PROGRESS' } });

    // Out-of-turn and stale commands are rejected.
    const view = host.game!;
    const currentId = view.public.currentPlayerId;
    const [mover, waiter] = currentId === session.playerId ? [host, guest] : [guest, host];
    const waiterCard = waiter.game!.me.hand[0]!.id;
    const outOfTurn = await emit(waiter, 'game:play-card', {
      commandId: commandId(),
      version: view.version,
      cardId: waiterCard,
    });
    expect(outOfTurn).toMatchObject({ ok: false, error: { code: 'NOT_YOUR_TURN' } });
    const stale = await emit(mover, 'game:draw', {
      commandId: commandId(),
      version: view.version - 1,
    });
    expect(stale).toMatchObject({ ok: false, error: { code: 'STALE_STATE' } });

    // A legal move, sent twice with the same command id, executes once.
    const actions = mover.game!.me.validActions;
    const id = commandId();
    let payload: Record<string, unknown>;
    let event: keyof ClientToServerEvents;
    if (actions.playableCardIds.length > 0) {
      const cardIdToPlay = actions.playableCardIds[0]!;
      const card = mover.game!.me.hand.find((c) => c.id === cardIdToPlay)!;
      event = 'game:play-card';
      payload = {
        commandId: id,
        version: view.version,
        cardId: cardIdToPlay,
        ...('color' in card ? {} : { color: 'red' }),
        ...(card.kind === 'number' && card.value === 7
          ? { swapTargetId: waiter === host ? session.playerId : guestSession.playerId }
          : {}),
      };
    } else {
      event = 'game:draw';
      payload = { commandId: id, version: view.version };
    }
    const first = await emit<{ version: number }>(mover, event, payload);
    expect(first.ok).toBe(true);
    const second = await emit<{ version: number }>(mover, event, payload);
    expect(second).toEqual(first);
    await until(() => host.game!.version === view.version + 1);
  });

  it('reconnects with the token without duplicating the player, and rejects bad tokens', async () => {
    const a = await newClient();
    const b = await newClient();
    const created = (await emit<SessionInfo>(a, 'room:create', {
      name: 'Alpha',
      gender: 'male',
      maxPlayers: 2,
    })) as {
      data: SessionInfo;
    };
    await emit(b, 'room:join', { code: created.data.roomCode, name: 'Beta', gender: 'female' });

    const bad = await newClient();
    const rejected = await emit(bad, 'room:reconnect', {
      code: created.data.roomCode,
      token: 'x'.repeat(43),
    });
    expect(rejected).toMatchObject({ ok: false, error: { code: 'INVALID_TOKEN' } });

    a.socket.disconnect();
    await until(() => b.room!.players.find((p) => p.name === 'Alpha')?.connected === false);

    const again = await newClient();
    const restored = await emit<SessionInfo>(again, 'room:reconnect', {
      code: created.data.roomCode,
      token: created.data.reconnectToken,
    });
    expect(restored.ok).toBe(true);
    await until(() => b.room!.players.find((p) => p.name === 'Alpha')?.connected === true);
    expect(b.room!.players).toHaveLength(2);

    // A socket holding one seat can't take another: its old seat would point at it forever.
    const hop = await emit(b, 'room:reconnect', {
      code: created.data.roomCode,
      token: (restored as { data: SessionInfo }).data.reconnectToken,
    });
    expect(hop).toMatchObject({ ok: false, error: { code: 'ALREADY_IN_ROOM' } });
    b.socket.disconnect();
    await until(() => again.room!.players.find((p) => p.name === 'Beta')?.connected === false);
    expect(again.room!.players.find((p) => p.name === 'Alpha')?.connected).toBe(true);
  });

  it('lets a dropped player rejoin by code once the next player agrees to wait', async () => {
    const [alpha, bravo, charlie] = [await newClient(), await newClient(), await newClient()];
    const created = (await emit<SessionInfo>(alpha, 'room:create', {
      name: 'Alpha',
      gender: 'male',
      maxPlayers: 3,
    })) as { data: SessionInfo };
    const code = created.data.roomCode;
    await emit(bravo, 'room:join', { code, name: 'Bravo', gender: 'female' });
    await emit(charlie, 'room:join', { code, name: 'Charlie', gender: 'male' });
    await emit(bravo, 'room:ready', { ready: true });
    await emit(charlie, 'room:ready', { ready: true });
    expect((await emit(alpha, 'game:start', {})).ok).toBe(true);
    await until(() => alpha.game !== null && bravo.game !== null && charlie.game !== null);
    const alphaHand = alpha.game!.me.hand.map((c) => c.id).sort();
    const alphaId = created.data.playerId;

    alpha.socket.disconnect();
    const seatOf = (client: TestClient) => client.room!.players.find((p) => p.id === alphaId)!;
    await until(() => seatOf(bravo).connected === false && seatOf(bravo).waitDeciderId !== null);
    const deciderId = seatOf(bravo).waitDeciderId!;
    const [decider, other] =
      bravo.room!.players.find((p) => p.id === deciderId)!.name === 'Bravo'
        ? [bravo, charlie]
        : [charlie, bravo];
    expect(seatOf(other).waitDeciderId).toBe(deciderId);

    // Only the decider answers, and nobody gets the seat back before they agree.
    const notYours = await emit(other, 'room:wait-for-player', { playerId: alphaId, wait: true });
    expect(notYours).toMatchObject({ ok: false, error: { code: 'NOT_YOUR_TURN' } });
    const returning = await newClient();
    const early = await emit(returning, 'room:join', { code, name: 'Alpha', gender: 'male' });
    expect(early).toMatchObject({ ok: false, error: { code: 'GAME_IN_PROGRESS' } });

    expect(
      (await emit(decider, 'room:wait-for-player', { playerId: alphaId, wait: true })).ok,
    ).toBe(true);
    await until(() => seatOf(other).seatHeld);

    // A held seat goes only to its own name.
    const stranger = await newClient();
    const stolen = await emit(stranger, 'room:join', { code, name: 'Mallory', gender: 'male' });
    expect(stolen).toMatchObject({ ok: false, error: { code: 'GAME_IN_PROGRESS' } });

    const rejoined = await emit<SessionInfo>(returning, 'room:join', {
      code,
      name: 'alpha',
      gender: 'male',
    });
    expect(rejoined.ok).toBe(true);
    const fresh = (rejoined as { data: SessionInfo }).data;
    expect(fresh.playerId).toBe(alphaId);
    expect(fresh.reconnectToken).not.toBe(created.data.reconnectToken);
    await until(() => returning.game !== null);
    expect(returning.game!.me.hand.map((c) => c.id).sort()).toEqual(alphaHand);
    await until(() => seatOf(other).connected && !seatOf(other).seatHeld);
    expect(other.room!.players).toHaveLength(3);

    // The lost session's token can no longer take the seat.
    const oldTab = await newClient();
    const stale = await emit(oldTab, 'room:reconnect', {
      code,
      token: created.data.reconnectToken,
    });
    expect(stale).toMatchObject({ ok: false, error: { code: 'INVALID_TOKEN' } });

    // Not waiting makes the dropped player forfeit at once.
    const otherId = other.room!.players.find((p) => p.id !== alphaId && p.id !== deciderId)!.id;
    other.socket.disconnect();
    const otherSeat = () => returning.room!.players.find((p) => p.id === otherId)!;
    await until(() => otherSeat().waitDeciderId !== null);
    const nextDecider = otherSeat().waitDeciderId === alphaId ? returning : decider;
    expect([alphaId, deciderId]).toContain(otherSeat().waitDeciderId);
    expect(
      (await emit(nextDecider, 'room:wait-for-player', { playerId: otherId, wait: false })).ok,
    ).toBe(true);
    await until(() => otherSeat().departed);
    await until(
      () => returning.game!.public.players.find((p) => p.id === otherId)?.status === 'eliminated',
    );
  });

  it('lets the host choose how many players the room seats', async () => {
    const host = await newClient();
    const badCreate = await emit(host, 'room:create', {
      name: 'Hosty',
      gender: 'male',
      maxPlayers: 1,
    });
    expect(badCreate).toMatchObject({ ok: false, error: { code: 'INVALID_PAYLOAD' } });
    const created = (await emit<SessionInfo>(host, 'room:create', {
      name: 'Hosty',
      gender: 'male',
      maxPlayers: 4,
    })) as { data: SessionInfo };
    const code = created.data.roomCode;
    await until(() => host.room?.maxPlayers === 4);

    const tooMany = await emit(host, 'room:settings', { maxPlayers: 21 });
    expect(tooMany).toMatchObject({ ok: false, error: { code: 'INVALID_PAYLOAD' } });
    expect((await emit(host, 'room:settings', { maxPlayers: 3 })).ok).toBe(true);
    await until(() => host.room?.maxPlayers === 3);
    expect(host.room!.settings.scoringEnabled).toBe(false);

    const second = await newClient();
    const third = await newClient();
    const fourth = await newClient();
    expect((await emit(second, 'room:join', { code, name: 'Two', gender: 'female' })).ok).toBe(
      true,
    );
    expect((await emit(third, 'room:join', { code, name: 'Three', gender: 'male' })).ok).toBe(true);
    const full = await emit(fourth, 'room:join', { code, name: 'Four', gender: 'female' });
    expect(full).toMatchObject({ ok: false, error: { code: 'ROOM_FULL' } });

    const shrink = await emit(host, 'room:settings', { maxPlayers: 2 });
    expect(shrink).toMatchObject({ ok: false, error: { code: 'ROOM_FULL' } });
    const notHost = await emit(second, 'room:settings', { maxPlayers: 6 });
    expect(notHost).toMatchObject({ ok: false, error: { code: 'NOT_HOST' } });
  });

  it('lets lobby players change their own name and avatar set, but not mid-game', async () => {
    const host = await newClient();
    const guest = await newClient();
    const created = (await emit<SessionInfo>(host, 'room:create', {
      name: 'Hana',
      gender: 'male',
      maxPlayers: 4,
    })) as { data: SessionInfo };
    const code = created.data.roomCode;
    const joined = (await emit<SessionInfo>(guest, 'room:join', {
      code,
      name: 'Lucky Otter',
      gender: 'male',
    })) as { data: SessionInfo };
    const guestId = joined.data.playerId;

    const empty = await emit(guest, 'room:profile', {});
    expect(empty).toMatchObject({ ok: false, error: { code: 'INVALID_PAYLOAD' } });
    const badName = await emit(guest, 'room:profile', { name: '<b>' });
    expect(badName).toMatchObject({ ok: false, error: { code: 'INVALID_PAYLOAD' } });
    const extra = await emit(guest, 'room:profile', {
      name: 'Gus',
      playerId: created.data.playerId,
    });
    expect(extra).toMatchObject({ ok: false, error: { code: 'INVALID_PAYLOAD' } });
    const taken = await emit(guest, 'room:profile', { name: 'HANA' });
    expect(taken).toMatchObject({ ok: false, error: { code: 'NAME_TAKEN' } });

    expect((await emit(guest, 'room:profile', { name: '  Gus ' })).ok).toBe(true);
    expect((await emit(guest, 'room:profile', { gender: 'female' })).ok).toBe(true);
    await until(() => {
      const me = host.room?.players.find((p) => p.id === guestId);
      return me?.name === 'Gus' && me.gender === 'female';
    });
    // Keeping your own name in another case is not a clash with yourself.
    expect((await emit(guest, 'room:profile', { name: 'GUS' })).ok).toBe(true);

    await emit(guest, 'room:ready', { ready: true });
    expect((await emit(host, 'game:start', {})).ok).toBe(true);
    const midGame = await emit(guest, 'room:profile', { name: 'Late Change' });
    expect(midGame).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });
    await until(() => guest.game !== null);
    expect(guest.game!.public.players.some((p) => p.name === 'GUS')).toBe(true);
  });

  it('lets the host remove a player from the lobby, and nobody else', async () => {
    const host = await newClient();
    const guest = await newClient();
    const other = await newClient();
    const created = (await emit<SessionInfo>(host, 'room:create', {
      name: 'Hosta',
      gender: 'male',
      maxPlayers: 4,
    })) as { data: SessionInfo };
    const code = created.data.roomCode;
    const guestId = (
      (await emit<SessionInfo>(guest, 'room:join', { code, name: 'Kicky', gender: 'male' })) as {
        data: SessionInfo;
      }
    ).data.playerId;
    const otherId = (
      (await emit<SessionInfo>(other, 'room:join', { code, name: 'Stays', gender: 'female' })) as {
        data: SessionInfo;
      }
    ).data.playerId;
    let closedReason: string | null = null;
    guest.socket.on('room:closed', ({ reason }) => (closedReason = reason));

    const notHost = await emit(other, 'room:kick', { playerId: guestId });
    expect(notHost).toMatchObject({ ok: false, error: { code: 'NOT_HOST' } });
    const self = await emit(host, 'room:kick', { playerId: created.data.playerId });
    expect(self).toMatchObject({ ok: false, error: { code: 'INVALID_TARGET' } });
    const bad = await emit(host, 'room:kick', { playerId: 'nobody' });
    expect(bad).toMatchObject({ ok: false, error: { code: 'INVALID_PAYLOAD' } });

    expect((await emit(host, 'room:kick', { playerId: guestId })).ok).toBe(true);
    await until(() => closedReason !== null && host.room?.players.length === 2);
    expect(host.room!.players.some((p) => p.id === guestId)).toBe(false);
    // The removed player is unbound: their seat commands fail and they may join a room again.
    const ready = await emit(guest, 'room:ready', { ready: true });
    expect(ready).toMatchObject({ ok: false, error: { code: 'NOT_IN_ROOM' } });
    const again = await emit(host, 'room:kick', { playerId: guestId });
    expect(again).toMatchObject({ ok: false, error: { code: 'INVALID_TARGET' } });

    await emit(other, 'room:ready', { ready: true });
    expect((await emit(host, 'game:start', {})).ok).toBe(true);
    const midGame = await emit(host, 'room:kick', { playerId: otherId });
    expect(midGame).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });
  });

  it('lets the host hand the room to another player and lose host powers', async () => {
    const host = await newClient();
    const guest = await newClient();
    const created = (await emit<SessionInfo>(host, 'room:create', {
      name: 'Owner',
      gender: 'male',
      maxPlayers: 4,
    })) as { data: SessionInfo };
    const code = created.data.roomCode;
    const hostId = created.data.playerId;
    const guestId = (
      (await emit<SessionInfo>(guest, 'room:join', { code, name: 'Heir', gender: 'female' })) as {
        data: SessionInfo;
      }
    ).data.playerId;

    const notHost = await emit(guest, 'room:transfer-host', { playerId: guestId });
    expect(notHost).toMatchObject({ ok: false, error: { code: 'NOT_HOST' } });
    const self = await emit(host, 'room:transfer-host', { playerId: hostId });
    expect(self).toMatchObject({ ok: false, error: { code: 'INVALID_TARGET' } });
    const extra = await emit(host, 'room:transfer-host', { playerId: guestId, force: true });
    expect(extra).toMatchObject({ ok: false, error: { code: 'INVALID_PAYLOAD' } });

    expect((await emit(host, 'room:transfer-host', { playerId: guestId })).ok).toBe(true);
    await until(() => host.room?.hostId === guestId && guest.room?.hostId === guestId);
    expect(guest.room!.players.find((p) => p.id === guestId)).toMatchObject({
      isHost: true,
      ready: true,
    });

    // The old host is now a guest: host-only actions are refused.
    for (const [event, payload] of [
      ['game:start', {}],
      ['room:settings', { maxPlayers: 3 }],
      ['room:kick', { playerId: guestId }],
      ['room:transfer-host', { playerId: guestId }],
    ] as const) {
      expect(await emit(host, event, payload)).toMatchObject({
        ok: false,
        error: { code: 'NOT_HOST' },
      });
    }
    expect((await emit(guest, 'room:transfer-host', { playerId: hostId })).ok).toBe(true);
    await until(() => host.room?.hostId === hostId);

    expect((await emit(host, 'game:start', {})).ok).toBe(true);
    const midGame = await emit(host, 'room:transfer-host', { playerId: guestId });
    expect(midGame).toMatchObject({ ok: false, error: { code: 'INVALID_PHASE' } });
  });

  it('deals a solo player in against named computer players who take their turns', async () => {
    const solo = await newClient();
    const tooMany = await emit(solo, 'room:create', {
      name: 'Solo',
      gender: 'female',
      maxPlayers: 20,
      computers: 10,
    });
    expect(tooMany).toMatchObject({ ok: false, error: { code: 'INVALID_PAYLOAD' } });

    const created = await emit<SessionInfo>(solo, 'room:create', {
      name: 'Solo',
      gender: 'female',
      maxPlayers: 4,
      computers: 3,
    });
    expect(created.ok).toBe(true);
    await until(() => solo.room?.status === 'inGame' && solo.game !== null);
    const computers = solo.room!.players.filter((p) => p.isComputer);
    expect(computers).toHaveLength(3);
    expect(new Set([...computers.map((p) => p.name), 'Solo']).size).toBe(4);
    expect(computers.every((p) => p.connected && p.ready)).toBe(true);
    expect(computers.every((p) => playerNameSchema.safeParse(p.name).success)).toBe(true);
    // Avatars: people keep the gender they chose; computers have none and are drawn as robots.
    expect(computers.every((p) => p.gender === null)).toBe(true);
    expect(solo.room!.players.find((p) => !p.isComputer)?.gender).toBe('female');
    expect(solo.game!.public.players.find((p) => !p.isComputer)?.gender).toBe('female');

    const computerIds = new Set(computers.map((p) => p.id));
    const computerMoved = () =>
      solo.game!.public.log.some((e) => 'playerId' in e.event && computerIds.has(e.event.playerId));
    // Take the solo player's turns until a computer has acted on its own.
    for (let i = 0; i < 50 && !computerMoved(); i++) {
      const { me, version, public: table } = solo.game!;
      const actions = me.validActions;
      const card = me.hand.find((c) => c.id === actions.playableCardIds[0]);
      if (card) {
        await emit(solo, 'game:play-card', {
          commandId: commandId(),
          version,
          cardId: card.id,
          ...('color' in card ? {} : { color: 'red' }),
          ...(card.kind === 'number' && card.value === 7
            ? { swapTargetId: actions.swapTargetIds[0] }
            : {}),
        });
      } else if (actions.canAcceptPenalty) {
        await emit(solo, 'game:accept-penalty', { commandId: commandId(), version });
      } else if (actions.canChooseRouletteColor) {
        await emit(solo, 'game:choose-roulette-color', {
          commandId: commandId(),
          version,
          color: 'red',
        });
      } else if (actions.canDraw && table.currentPlayerId === me.playerId) {
        await emit(solo, 'game:draw', { commandId: commandId(), version });
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(computerMoved()).toBe(true);
  });

  it('lets a lone host start by filling the open seats with computers', async () => {
    const host = await newClient();
    await emit(host, 'room:create', { name: 'Loner', gender: 'male', maxPlayers: 3 });
    const alone = await emit(host, 'game:start', {});
    expect(alone).toMatchObject({ ok: false, error: { code: 'NOT_ENOUGH_PLAYERS' } });
    const bad = await emit(host, 'game:start', { fillWithComputers: 'yes' });
    expect(bad).toMatchObject({ ok: false, error: { code: 'INVALID_PAYLOAD' } });
    expect((await emit(host, 'game:start', { fillWithComputers: true })).ok).toBe(true);
    await until(() => host.room?.status === 'inGame');
    expect(host.room!.players.filter((p) => p.isComputer)).toHaveLength(2);
  });
});

describe('connection churn', () => {
  it('frees every room, seat and connection once everyone is gone', async () => {
    const server = createServer(createHttpApp(null));
    const { io, manager } = createSocketServer(server, {
      rng: seededRng(7),
      reconnectGraceMs: 50,
      checkInvariants: true,
      computerMoveDelayMs: 5,
      turnHoldMs: 0,
      dealHold: false,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const churnUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const open = async () => {
      const socket: ClientSocket = connect(churnUrl, { transports: ['websocket'], forceNew: true });
      await new Promise<void>((resolve) => socket.on('connect', () => resolve()));
      return socket;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const send = (socket: ClientSocket, event: string, payload: unknown): Promise<any> =>
      (socket.timeout(3000).emitWithAck as unknown as AnyEmit)(event, payload);

    try {
      for (let round = 0; round < 6; round++) {
        const host = await open();
        const guest = await open();
        const created = await send(host, 'room:create', {
          name: `Host${round}`,
          gender: 'male',
          maxPlayers: 3,
        });
        const code = created.data.roomCode as string;
        await send(guest, 'room:join', { code, name: 'Guest', gender: 'female' });
        await send(guest, 'room:ready', { ready: true });
        await send(host, 'game:start', { fillWithComputers: round % 2 === 0 });
        // Leave, drop mid-game, refresh into the same seat, then drop again.
        if (round % 3 === 0) await send(guest, 'room:leave', {});
        guest.disconnect();
        const back = await open();
        await send(back, 'room:reconnect', { code, token: created.data.reconnectToken });
        host.disconnect();
        back.disconnect();
      }
      // Everyone's reconnect window runs out: nothing may be left behind.
      await new Promise((r) => setTimeout(r, 400));
      expect(manager.roomCount).toBe(0);
      expect(io.engine.clientsCount).toBe(0);
    } finally {
      io.close();
      server.close();
    }
  });
});

describe('network guard', () => {
  let guarded: HttpServer;
  let guardedUrl: string;
  let closeGuarded: () => void;
  let siteDir: string;

  beforeAll(async () => {
    siteDir = mkdtempSync(path.join(tmpdir(), 'nomercy-site-'));
    writeFileSync(
      path.join(siteDir, 'index.html'),
      '<!doctype html><html lang="en"><head><title>t</title>' +
        '<meta name="robots" content="index, follow" />' +
        '<link rel="canonical" href="https://game.example/" />' +
        '<meta property="og:image" content="/social-card.jpg" />' +
        '<meta property="og:url" content="/" /></head>' +
        '<body><div id="root"><div class="boot">Loading</div><main><h1>Game</h1></main></div>' +
        '</body></html>',
    );
    writeFileSync(path.join(siteDir, 'social-card.jpg'), 'jpeg');
    guarded = createServer(createHttpApp(siteDir));
    const { io } = createSocketServer(guarded, {
      rng: seededRng(7),
      reconnectGraceMs: 60_000,
      checkInvariants: true,
      maxConnectionsPerIp: 2,
    });
    closeGuarded = () => io.close();
    await new Promise<void>((resolve) => guarded.listen(0, '127.0.0.1', resolve));
    guardedUrl = `http://127.0.0.1:${(guarded.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    closeGuarded();
    guarded.close();
    rmSync(siteDir, { recursive: true, force: true });
  });

  const tryConnect = (headers: Record<string, string> = {}) => tryConnectTo(guardedUrl, headers);
  const get = (pathname: string, host: string, headers: Record<string, string> = {}) =>
    getFrom(guardedUrl, pathname, { ...headers, host });

  it('refuses game sockets opened from another website', async () => {
    const foreign = await tryConnect({ origin: 'http://evil.example' });
    expect(foreign.outcome).not.toBe('connected');
    foreign.socket.close();

    const sameOrigin = await tryConnect({ origin: guardedUrl });
    expect(sameOrigin.outcome).toBe('connected');
    sameOrigin.socket.close();
  });

  it('refuses requests addressed to an unknown hostname (DNS rebinding)', async () => {
    const host = new URL(guardedUrl).host;
    expect((await get('/api/health', host)).status).toBe(200);
    expect((await get('/api/health', 'localhost')).status).toBe(200);
    expect((await get('/api/health', 'rebind.evil.example')).status).toBe(421);
    expect((await get('/', 'rebind.evil.example')).body).not.toContain('<title>');
  });

  it('gives link previews absolute URLs on the host the page was opened from', async () => {
    const host = new URL(guardedUrl).host;
    for (const pathname of ['/', '/index.html', '/room/ABCD']) {
      const page = await get(pathname, host);
      expect(page.status).toBe(pathname === '/room/ABCD' ? 404 : 200);
      expect(page.body).toContain(`content="http://${host}/social-card.jpg"`);
      expect(page.body).toContain(`content="http://${host}/"`);
    }
  });

  it('gives search engines a robots file, a sitemap and a 404 page for unknown paths', async () => {
    const host = new URL(guardedUrl).host;
    const robots = await get('/robots.txt', host);
    expect(robots.status).toBe(200);
    expect(robots.headers['content-type']).toContain('text/plain');
    expect(robots.body).toContain(`Sitemap: http://${host}/sitemap.xml`);

    const sitemap = await get('/sitemap.xml', host);
    expect(sitemap.status).toBe(200);
    expect(sitemap.headers['content-type']).toContain('application/xml');
    expect(sitemap.body).toContain(`<loc>http://${host}/</loc>`);

    const home = await get('/', host);
    expect(home.headers['x-robots-tag']).toBeUndefined();
    expect(home.body).not.toContain('not-found');
    expect(home.body).toContain('rel="canonical"');

    const unknown = await get('/no-such-page', host);
    expect(unknown.status).toBe(404);
    expect(unknown.headers['x-robots-tag']).toBe('noindex');
    expect(unknown.body).toContain('<html lang="en" data-page="not-found">');
    expect(unknown.body).toContain('<title>Page not found - UNO No Mercy</title>');
    expect(unknown.body).toContain('<meta name="robots" content="noindex" />');
    expect(unknown.body).not.toContain('rel="canonical"');
    expect(unknown.body).toContain('<h1>Page not found</h1>');
    expect(unknown.body).not.toContain('<h1>Game</h1>');
    // the loading screen beside the summary still covers the page until the app draws
    expect(unknown.body).toContain('<div id="root"><div class="boot">Loading</div><main>');
  });

  it('lets other sites embed the share image but nothing else', async () => {
    const host = new URL(guardedUrl).host;
    const image = await get('/social-card.jpg', host);
    expect(image.status).toBe(200);
    expect(image.headers['cross-origin-resource-policy']).toBe('cross-origin');
    const page = await get('/', host);
    expect(page.headers['cross-origin-resource-policy']).toBe('same-origin');
  });

  it('answers malformed requests without stack traces or file paths', async () => {
    const res = await get('/%E0%A4%A', new URL(guardedUrl).host);
    expect(res.status).toBe(400);
    expect(res.body).toBe('Bad request');
  });

  it('caps open sockets per device and frees the slot on disconnect', async () => {
    const first = await tryConnect();
    const second = await tryConnect();
    expect([first.outcome, second.outcome]).toEqual(['connected', 'connected']);
    const third = await tryConnect();
    expect(third.outcome).not.toBe('connected');
    third.socket.close();

    first.socket.close();
    await new Promise((r) => setTimeout(r, 100));
    const retry = await tryConnect();
    expect(retry.outcome).toBe('connected');
    retry.socket.close();
    second.socket.close();
  });

  it('ignores forwarded headers unless it is told it sits behind a proxy', async () => {
    const forgedHost = await get('/api/health', 'rebind.evil.example', {
      'x-forwarded-host': 'localhost',
    });
    expect(forgedHost.status).toBe(421);

    await new Promise((r) => setTimeout(r, 100));
    const first = await tryConnect({ 'x-forwarded-for': '10.0.0.1' });
    const second = await tryConnect({ 'x-forwarded-for': '10.0.0.2' });
    const third = await tryConnect({ 'x-forwarded-for': '10.0.0.3' });
    expect(third.outcome).not.toBe('connected');
    for (const s of [first, second, third]) s.socket.close();
    await new Promise((r) => setTimeout(r, 100));
  });
});

describe('behind a reverse proxy', () => {
  let proxied: HttpServer;
  let proxiedUrl: string;
  let closeProxied: () => void;
  const refusals: string[] = [];

  beforeAll(async () => {
    const guard = {
      allowedHosts: ['game.example'],
      trustProxy: true,
      onRefused: (reason: string) => refusals.push(reason),
    };
    proxied = createServer(createHttpApp(null, guard));
    const { io } = createSocketServer(proxied, {
      rng: seededRng(8),
      reconnectGraceMs: 60_000,
      checkInvariants: true,
      maxConnectionsPerIp: 1,
      ...guard,
    });
    closeProxied = () => io.close();
    await new Promise<void>((resolve) => proxied.listen(0, '127.0.0.1', resolve));
    proxiedUrl = `http://127.0.0.1:${(proxied.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    closeProxied();
    proxied.close();
  });

  /** Headers nginx sends for a browser on https://game.example:8443 with the given address. */
  const viaProxy = (playerAddress: string) => ({
    origin: 'https://game.example:8443',
    'x-forwarded-host': 'game.example:8443',
    'x-forwarded-for': playerAddress,
  });

  it('accepts the public host the proxy forwards, not the upstream name', async () => {
    const page = await getFrom(proxiedUrl, '/api/health', {
      host: 'nomercy:3000',
      'x-forwarded-host': 'game.example:8443',
    });
    expect(page.status).toBe(200);

    const player = await tryConnectTo(proxiedUrl, viaProxy('192.168.1.20'));
    expect(player.outcome).toBe('connected');
    player.socket.close();
  });

  it('still refuses unknown hosts and foreign origins, and says why', async () => {
    const rebind = await getFrom(proxiedUrl, '/api/health', {
      'x-forwarded-host': 'rebind.evil.example',
    });
    expect(rebind.status).toBe(421);
    expect(refusals.some((r) => r.includes('"rebind.evil.example"'))).toBe(true);

    const foreign = await tryConnectTo(proxiedUrl, {
      ...viaProxy('192.168.1.21'),
      origin: 'https://evil.example',
    });
    expect(foreign.outcome).not.toBe('connected');
    foreign.socket.close();
    expect(refusals.some((r) => r.includes('"https://evil.example"'))).toBe(true);
  });

  it('builds the public origin from the forwarded host and scheme', () => {
    const behindProxy = createRequestGuard({ trustProxy: true });
    const headers = { host: 'nomercy:3000', 'x-forwarded-host': 'game.example:8443' };
    expect(
      behindProxy.publicOrigin({ headers: { ...headers, 'x-forwarded-proto': 'https' } }),
    ).toBe('https://game.example:8443');
    expect(behindProxy.publicOrigin({ headers })).toBe('http://game.example:8443');
    expect(
      createRequestGuard().publicOrigin({ headers: { ...headers, 'x-forwarded-proto': 'https' } }),
    ).toBe('http://nomercy:3000');
  });

  it('caps sockets per player address, counting only the entry the proxy added', async () => {
    const alice = await tryConnectTo(proxiedUrl, viaProxy('192.168.1.30'));
    const bob = await tryConnectTo(proxiedUrl, viaProxy('192.168.1.31'));
    expect([alice.outcome, bob.outcome]).toEqual(['connected', 'connected']);

    const aliceAgain = await tryConnectTo(proxiedUrl, viaProxy('1.2.3.4, 192.168.1.30'));
    expect(aliceAgain.outcome).not.toBe('connected');
    for (const s of [alice, bob, aliceAgain]) s.socket.close();
  });
});

describe('group chat', () => {
  it('reaches only the players in the same room, in the lobby and in a game', async () => {
    const [host, guest, outsider, stranger] = await Promise.all([
      newClient(),
      newClient(),
      newClient(),
      newClient(),
    ]);
    const heard = new Map<TestClient, string[]>();
    for (const c of [host, guest, outsider, stranger]) {
      heard.set(c, []);
      c.socket.on('chat:message', (m) => heard.get(c)!.push(m.text));
    }
    const room = (await emit<SessionInfo>(host, 'room:create', {
      name: 'ChatHost',
      gender: 'male',
      maxPlayers: 4,
    })) as { data: SessionInfo };
    await emit(guest, 'room:join', {
      code: room.data.roomCode,
      name: 'ChatGuest',
      gender: 'female',
    });
    await emit(outsider, 'room:create', { name: 'Elsewhere', gender: 'male', maxPlayers: 4 });

    // Not seated anywhere, a socket can't speak.
    expect(await emit(stranger, 'chat:send', { text: 'hi' })).toMatchObject({
      ok: false,
      error: { code: 'NOT_IN_ROOM' },
    });
    // Payloads are validated: blank, too long, control characters, unknown keys.
    for (const bad of [
      { text: '   ' },
      { text: 'x'.repeat(301) },
      { text: 'a\nb' },
      { text: 'a', x: 1 },
    ]) {
      expect(await emit(host, 'chat:send', bad)).toMatchObject({
        ok: false,
        error: { code: 'INVALID_PAYLOAD' },
      });
    }

    expect((await emit(host, 'chat:send', { text: 'hello lobby 👋' })).ok).toBe(true);
    await until(() => heard.get(guest)!.length === 1);
    expect(heard.get(host)).toEqual(['hello lobby 👋']);
    expect(heard.get(guest)).toEqual(['hello lobby 👋']);

    await emit(guest, 'room:ready', { ready: true });
    expect((await emit(host, 'game:start', {})).ok).toBe(true);
    expect((await emit(guest, 'chat:send', { text: 'gl hf' })).ok).toBe(true);
    await until(() => heard.get(host)!.length === 2);

    // Reactions toggle per player, reach only this room, and refuse unknown emoji or messages.
    const updates: ChatMessage[] = [];
    host.socket.on('chat:update', (m) => updates.push(m));
    outsider.socket.on('chat:update', (m) => heard.get(outsider)!.push(m.text));
    const firstId = 1;
    expect((await emit(guest, 'chat:react', { messageId: firstId, emoji: '🔥' })).ok).toBe(true);
    await until(() => updates.length === 1);
    expect(updates[0]!.reactions).toEqual({ '🔥': [expect.any(String)] });
    expect((await emit(guest, 'chat:react', { messageId: firstId, emoji: '🔥' })).ok).toBe(true);
    await until(() => updates.length === 2);
    expect(updates[1]!.reactions).toEqual({});
    expect(await emit(guest, 'chat:react', { messageId: firstId, emoji: '🙈' })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_PAYLOAD' },
    });
    expect(await emit(guest, 'chat:react', { messageId: 999, emoji: '🔥' })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_TARGET' },
    });
    expect(await emit(stranger, 'chat:react', { messageId: firstId, emoji: '🔥' })).toMatchObject({
      ok: false,
      error: { code: 'NOT_IN_ROOM' },
    });

    // Nothing leaked to the other room or the unseated socket.
    expect(heard.get(outsider)).toEqual([]);
    expect(heard.get(stranger)).toEqual([]);

    // A reconnecting player gets the history back, and only their own room's.
    const returning = await newClient();
    let history: string[] = [];
    returning.socket.on('chat:history', (ms) => (history = ms.map((m) => m.text)));
    await emit(returning, 'room:reconnect', {
      code: room.data.roomCode,
      token: room.data.reconnectToken,
    });
    await until(() => history.length === 2);
    expect(history).toEqual(['hello lobby 👋', 'gl hf']);
  });
});

/** Resolves 'connected' or the refusal message. */
function tryConnectTo(url: string, headers: Record<string, string> = {}) {
  return new Promise<{ outcome: string; socket: ClientSocket }>((resolve) => {
    const socket: ClientSocket = connect(url, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      extraHeaders: headers,
    });
    socket.on('connect', () => resolve({ outcome: 'connected', socket }));
    socket.on('connect_error', (error) => resolve({ outcome: error.message, socket }));
  });
}

function getFrom(url: string, pathname: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string; headers: IncomingHttpHeaders }>(
    (resolve, reject) => {
      const req = httpRequest(`${url}${pathname}`, { headers }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      });
      req.on('error', reject);
      req.end();
    },
  );
}
