import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { WebSocket } from 'ws';

process.env.EXCALIDRAW_SAVE_MS = '40';
process.env.EXCALIDRAW_ACCESS_MS = '80';
const { httpServer, wss } = await import('./server.mjs');

const recorded = [];
const gets = [];
const gates = new Map();
const failBoards = new Set();
const users = new Map();
const accessGates = new Map();
const accessEntered = new Map();
const releaseAccess = [];
const realFetch = globalThis.fetch;

globalThis.fetch = async (url, init) => {
  const href = String(url);
  if (!href.includes('/spa/api/documents-flow/boards/')) return realFetch(url, init);
  const boardId = Number(href.match(/boards\/(\d+)/)?.[1]);
  const rawAuth = new Headers(init?.headers).get('authorization') ?? '';
  const token = rawAuth.replace(/^Bearer\s+/i, '');
  if (init?.method !== 'PUT') gets.push(href);
  if (init?.method === 'PUT') {
    const scene = JSON.parse(init.body);
    recorded.push({ boardId, scene, token: rawAuth });
    const gate = gates.get(boardId);
    if (gate) await gate;
    const status = failBoards.has(boardId) ? 500 : 200;
    return new Response(null, { status });
  }
  const accessGate = accessGates.get(token);
  if (accessGate) {
    const wake = accessEntered.get(token);
    if (wake) {
      accessEntered.delete(token);
      wake();
    }
    await accessGate;
  }
  const spec = users.get(token);
  if (spec?.deny) return new Response(null, { status: 403 });
  const me = spec ?? { id: 7, fullName: 'Тест' };
  return Response.json({
    board: {
      me: { id: me.id, fullName: me.fullName },
      canManage: me.canManage === true,
      scene: { elements: [], files: {} },
    },
  });
};

let port;

before(async () => {
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  port = httpServer.address().port;
});

after(async () => {
  failBoards.clear();
  for (const gate of gates.values()) gate.resolve?.();
  for (const release of releaseAccess) release();
  accessGates.clear();
  await new Promise((resolve, reject) => wss.close((error) => (error ? reject(error) : resolve())));
  if (httpServer.listening) {
    await new Promise((resolve, reject) => httpServer.close((error) => (error ? reject(error) : resolve())));
  }
});

function puts(boardId) {
  return recorded.filter((item) => item.boardId === boardId);
}

function shape(version) {
  return { id: 'fig', version, versionNonce: version, index: 'a0' };
}

async function waitFor(predicate) {
  const start = Date.now();
  while (Date.now() - start < 1000) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out');
}

function join(boardId, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const ready = new Promise((resolve, reject) => {
    ws.once('error', reject);
    ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'ready') resolve(message);
    });
  });
  ws.once('open', () => {
    ws.send(JSON.stringify({ type: 'join', boardId, token }));
  });
  return { ws, ready };
}

function nextError(ws) {
  return new Promise((resolve) => {
    const onMessage = (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type !== 'error') return;
      ws.off('message', onMessage);
      resolve(message.error);
    };
    ws.on('message', onMessage);
  });
}

async function revoke(boardId, token, userIds) {
  const response = await realFetch(`http://127.0.0.1:${port}/boards/${boardId}/revoke`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ userIds }),
  });
  return response.status;
}

test('leaving before debounce still PUTs the scene with the writer token', async () => {
  const boardId = 9101;
  const token = 'tok-leave';
  const { ws, ready } = join(boardId, token);
  await ready;
  ws.send(JSON.stringify({ type: 'elements', elements: [shape(2)] }));
  ws.close();
  await waitFor(() => puts(boardId).length === 1);
  assert.equal(puts(boardId)[0].token, `Bearer ${token}`);
  assert.equal(puts(boardId)[0].scene.elements[0].version, 2);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(puts(boardId).length, 1);
});

test('a failed PUT keeps the scene for the next join', async () => {
  const boardId = 9102;
  failBoards.add(boardId);
  const first = join(boardId, 'tok-fail');
  await first.ready;
  first.ws.send(JSON.stringify({ type: 'elements', elements: [shape(4)] }));
  first.ws.close();
  await waitFor(() => puts(boardId).length === 1);
  const second = join(boardId, 'tok-fail');
  const ready = await second.ready;
  assert.equal(ready.elements[0].version, 4);
  second.ws.close();
});

test('an older PUT does not drop a newer scene', async () => {
  const boardId = 9103;
  let release;
  gates.set(
    boardId,
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const { ws, ready } = join(boardId, 'tok-race');
  await ready;
  ws.send(JSON.stringify({ type: 'elements', elements: [shape(2)] }));
  await waitFor(() => puts(boardId).length === 1);
  ws.send(JSON.stringify({ type: 'elements', elements: [shape(5)] }));
  release();
  await waitFor(() => puts(boardId).length === 2);
  assert.equal(puts(boardId)[0].scene.elements[0].version, 2);
  assert.equal(puts(boardId)[1].scene.elements[0].version, 5);
  ws.close();
});

test('debounce still saves once', async () => {
  const boardId = 9104;
  const { ws, ready } = join(boardId, 'tok-wait');
  await ready;
  ws.send(JSON.stringify({ type: 'elements', elements: [shape(3)] }));
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(puts(boardId).length, 0);
  await waitFor(() => puts(boardId).length === 1);
  assert.equal(puts(boardId)[0].scene.elements[0].version, 3);
  ws.close();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(puts(boardId).length, 1);
});

test('revoke closes every tab, blocks rejoin, and a later stroke is not stored', async () => {
  const boardId = 9201;
  const ownerToken = 'tok-owner-9201';
  const partToken = 'tok-part-9201';
  users.set(ownerToken, { id: 1, fullName: 'Владелец', canManage: true });
  users.set(partToken, { id: 2, fullName: 'Участник', canManage: false });
  const sockets = [];
  try {
    const owner = join(boardId, ownerToken);
    const tab1 = join(boardId, partToken);
    const tab2 = join(boardId, partToken);
    sockets.push(owner.ws, tab1.ws, tab2.ws);
    await owner.ready;
    await tab1.ready;
    await tab2.ready;

    const tab1Error = nextError(tab1.ws);
    const tab2Error = nextError(tab2.ws);
    assert.equal(await revoke(boardId, ownerToken, [2]), 204);
    assert.equal(await tab1Error, 'access_denied');
    assert.equal(await tab2Error, 'access_denied');
    try {
      tab1.ws.send(JSON.stringify({ type: 'elements', elements: [shape(9)] }));
    } catch {
      // сокет уже закрыт отзывом
    }

    users.get(partToken).deny = true;
    const again = join(boardId, partToken);
    sockets.push(again.ws);
    again.ready.catch(() => {});
    assert.equal(await nextError(again.ws), 'access_denied');

    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(
      puts(boardId).some((item) => item.scene.elements.some((element) => element.version === 9)),
      false,
    );

    owner.ws.send(JSON.stringify({ type: 'elements', elements: [shape(3)] }));
    await waitFor(() => puts(boardId).some((item) => item.scene.elements[0]?.version === 3));
    const saved = puts(boardId).at(-1);
    assert.equal(saved.token, `Bearer ${ownerToken}`);
    assert.equal(saved.scene.elements[0].version, 3);
  } finally {
    for (const ws of sockets) ws.close();
  }
});

test('a participant token cannot revoke, and a denied sender cannot write with the owner still connected', async () => {
  const boardId = 9202;
  const ownerToken = 'tok-owner-9202';
  const partToken = 'tok-part-9202';
  users.set(ownerToken, { id: 3, fullName: 'Владелец', canManage: true });
  users.set(partToken, { id: 4, fullName: 'Участник', canManage: false });
  const sockets = [];
  try {
    const owner = join(boardId, ownerToken);
    const part = join(boardId, partToken);
    sockets.push(owner.ws, part.ws);
    await owner.ready;
    await part.ready;

    assert.equal(await revoke(boardId, partToken, [3]), 403);
    users.get(partToken).deny = true;
    const denied = nextError(part.ws);
    assert.equal(await denied, 'access_denied');
    try {
      part.ws.send(JSON.stringify({ type: 'elements', elements: [shape(6)] }));
    } catch {
      // сокет уже закрыт проверкой права
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(
      puts(boardId).some((item) => item.scene.elements.some((element) => element.version === 6)),
      false,
    );

    owner.ws.send(JSON.stringify({ type: 'elements', elements: [shape(2)] }));
    await waitFor(() => puts(boardId).some((item) => item.scene.elements[0]?.version === 2));
    const saved = puts(boardId).at(-1);
    assert.equal(saved.token, `Bearer ${ownerToken}`);
    assert.equal(saved.scene.elements[0].version, 2);
  } finally {
    for (const ws of sockets) ws.close();
  }
});

test('a stroke reaches the peer while the scene PUT is still waiting', async () => {
  const boardId = 9401;
  let release;
  gates.set(
    boardId,
    new Promise((resolve) => {
      release = resolve;
    }),
  );
  const author = join(boardId, 'tok-live-a');
  const peer = join(boardId, 'tok-live-b');
  await author.ready;
  await peer.ready;
  const before = gets.filter((href) => href.includes(`/boards/${boardId}`)).length;
  const seen = new Promise((resolve) => {
    peer.ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'elements' && message.elements.some((element) => element.version === 4)) resolve('live');
    });
  });
  author.ws.send(JSON.stringify({ type: 'elements', elements: [shape(4)] }));
  const got = await Promise.race([
    seen,
    new Promise((resolve) => setTimeout(() => resolve('slow'), 200)),
  ]);
  assert.equal(got, 'live');
  assert.equal(gets.filter((href) => href.includes(`/boards/${boardId}`)).length, before);
  release();
  author.ws.close();
  peer.ws.close();
});

test('a second join checks access and does not reload the scene', async () => {
  const boardId = 9301;
  const first = join(boardId, 'tok-seed');
  await first.ready;
  const second = join(boardId, 'tok-seed');
  await second.ready;
  const mine = gets.filter((href) => href.includes(`/boards/${boardId}`));
  assert.deepEqual(
    mine.map((href) => href.includes('access=1')),
    [false, true],
  );
  first.ws.close();
  second.ws.close();
});
