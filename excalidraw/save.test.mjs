import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { WebSocket } from 'ws';

process.env.EXCALIDRAW_ACCESS_MS = '80';
const { httpServer, wss } = await import('./server.mjs');

const recorded = [];
const gets = [];
const failFiles = new Set();
const tooLargeFiles = new Set();
const putGates = new Map();
const users = new Map();
const realFetch = globalThis.fetch;

globalThis.fetch = async (url, init) => {
  const href = String(url);
  const match = href.match(/\/spa\/api\/file-groups\/(\d+)\/files\/(\d+)\/excalidraw/);
  if (!match) return realFetch(url, init);
  const groupId = Number(match[1]);
  const fileId = Number(match[2]);
  const key = `${groupId}:${fileId}`;
  const rawAuth = new Headers(init?.headers).get('authorization') ?? '';
  const token = rawAuth.replace(/^Bearer\s+/i, '');
  const spec = users.get(token);
  if (init?.method !== 'PUT') gets.push(href);
  if (init?.method === 'PUT') {
    const scene = JSON.parse(init.body);
    recorded.push({ key, groupId, fileId, scene, token: rawAuth });
    const gate = putGates.get(key);
    if (gate) {
      gate.entered?.();
      await gate.promise;
    }
    if (spec?.expired) return new Response(null, { status: 401 });
    if (tooLargeFiles.has(key)) {
      return Response.json({ error: 'file_group_file_too_large' }, { status: 400 });
    }
    const status = failFiles.has(key) ? 500 : 200;
    return new Response(null, { status });
  }
  if (spec?.expired) return new Response(null, { status: 401 });
  if (spec?.deny) return new Response(null, { status: 404 });
  const me = spec ?? { id: 7, fullName: 'Тест', canWrite: true, canManage: false };
  return Response.json({
    file: {
      id: fileId,
      groupId,
      name: 'Схема.excalidraw',
      me: { id: me.id, fullName: me.fullName },
      canWrite: me.canWrite !== false,
      canManage: me.canManage === true,
      scene: { elements: [], appState: {}, files: {} },
    },
  });
};

let port;

before(async () => {
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  port = httpServer.address().port;
});

after(async () => {
  failFiles.clear();
  tooLargeFiles.clear();
  for (const gate of putGates.values()) gate.release?.();
  putGates.clear();
  await new Promise((resolve, reject) => wss.close((error) => (error ? reject(error) : resolve())));
  if (httpServer.listening) {
    await new Promise((resolve, reject) => httpServer.close((error) => (error ? reject(error) : resolve())));
  }
});

function puts(groupId, fileId) {
  const key = `${groupId}:${fileId}`;
  return recorded.filter((item) => item.key === key);
}

function shape(version) {
  return { id: 'fig', version, versionNonce: version, index: 'a0' };
}

function join(groupId, fileId, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const ready = new Promise((resolve, reject) => {
    ws.once('error', reject);
    ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'ready') resolve(message);
    });
  });
  ws.once('open', () => {
    ws.send(JSON.stringify({ type: 'join', groupId, fileId, token }));
  });
  return { ws, ready };
}

function nextMessage(ws, type) {
  return new Promise((resolve) => {
    const onMessage = (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type !== type) return;
      ws.off('message', onMessage);
      resolve(message);
    };
    ws.on('message', onMessage);
  });
}

async function revoke(groupId, fileId, token, body) {
  const response = await realFetch(`http://127.0.0.1:${port}/file-groups/${groupId}/files/${fileId}/revoke`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return response.status;
}

test('drawing and leaving without explicit save does not PUT and drops unsaved room', async () => {
  const groupId = 10;
  const fileId = 9101;
  const token = 'tok-unsaved';
  const first = join(groupId, fileId, token);
  await first.ready;
  first.ws.send(JSON.stringify({ type: 'elements', elements: [shape(2)] }));
  await new Promise((resolve) => setTimeout(resolve, 60));
  first.ws.close();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(puts(groupId, fileId).length, 0);

  // Следующий вход загружает чистое состояние из API, несохранённое отброшено
  const second = join(groupId, fileId, token);
  const ready = await second.ready;
  assert.deepEqual(ready.elements, []);
  second.ws.close();
});

test('explicit save PUTs merged scene and notifies peers with saved', async () => {
  const groupId = 10;
  const fileId = 9102;
  const tokenA = 'tok-save-a';
  const tokenB = 'tok-save-b';
  users.set(tokenA, { id: 21, fullName: 'Автор А', canWrite: true, canManage: true });
  users.set(tokenB, { id: 22, fullName: 'Автор Б', canWrite: true, canManage: false });
  const a = join(groupId, fileId, tokenA);
  const b = join(groupId, fileId, tokenB);
  try {
    const aReady = await a.ready;
    const bReady = await b.ready;
    assert.equal(aReady.dirty, false);
    assert.equal(bReady.dirty, false);
    const bGot = nextMessage(b.ws, 'elements');
    a.ws.send(JSON.stringify({ type: 'elements', elements: [shape(3)] }));
    await bGot;
    assert.equal(puts(groupId, fileId).length, 0);

    // Новый участник видит, что в комнате уже есть несохранённые изменения
    const late = join(groupId, fileId, tokenB);
    const lateReady = await late.ready;
    assert.equal(lateReady.dirty, true);
    late.ws.close();

    const aAck = nextMessage(a.ws, 'save_ack');
    const bSaved = nextMessage(b.ws, 'saved');
    a.ws.send(JSON.stringify({ type: 'save', requestId: 'req-1' }));
    const ack = await aAck;
    await bSaved;
    assert.equal(ack.requestId, 'req-1');
    assert.equal(ack.ok, true);
    assert.equal(puts(groupId, fileId).length, 1);
    assert.equal(puts(groupId, fileId)[0].token, `Bearer ${tokenA}`);
    assert.equal(puts(groupId, fileId)[0].scene.elements[0].version, 3);

    // После сохранения dirty снова false
    const afterSave = join(groupId, fileId, tokenB);
    assert.equal((await afterSave.ready).dirty, false);
    afterSave.ws.close();
  } finally {
    a.ws.close();
    b.ws.close();
  }
});

test('read-only viewer receives live updates, cannot write or save', async () => {
  const groupId = 10;
  const fileId = 9150;
  const writerToken = 'tok-writer-9150';
  const viewerToken = 'tok-viewer-9150';
  users.set(writerToken, { id: 11, fullName: 'Редактор', canWrite: true, canManage: true });
  users.set(viewerToken, { id: 12, fullName: 'Зритель', canWrite: false, canManage: false });
  const writer = join(groupId, fileId, writerToken);
  const viewer = join(groupId, fileId, viewerToken);
  try {
    const wReady = await writer.ready;
    const vReady = await viewer.ready;
    assert.equal(wReady.canWrite, true);
    assert.equal(vReady.canWrite, false);

    // Зритель шлёт элемент и save — сервер отвергает
    viewer.ws.send(JSON.stringify({ type: 'elements', elements: [shape(99)] }));
    const vAck = nextMessage(viewer.ws, 'save_ack');
    viewer.ws.send(JSON.stringify({ type: 'save', requestId: 'req-v' }));
    const ack = await vAck;
    assert.equal(ack.ok, false);
    assert.equal(ack.error, 'access_denied');
    assert.equal(puts(groupId, fileId).length, 0);

    // Редактор рисует — зритель получает live-дельту
    const viewerGot = nextMessage(viewer.ws, 'elements');
    writer.ws.send(JSON.stringify({ type: 'elements', elements: [shape(7)] }));
    const delta = await viewerGot;
    assert.equal(delta.elements[0].version, 7);
  } finally {
    writer.ws.close();
    viewer.ws.close();
  }
});

test('revoking write access closes the writer socket with write_revoked', async () => {
  const groupId = 10;
  const fileId = 9160;
  const writerToken = 'tok-demote-9160';
  users.set(writerToken, { id: 15, fullName: 'Бывший редактор', canWrite: true, canManage: false });
  const writer = join(groupId, fileId, writerToken);
  try {
    await writer.ready;
    users.get(writerToken).canWrite = false;
    const err = await nextMessage(writer.ws, 'error');
    assert.equal(err.error, 'write_revoked');
  } finally {
    writer.ws.close();
  }
});

test('revoke closes every tab, blocks rejoin, and closeRoom disconnects everyone', async () => {
  const groupId = 10;
  const fileId = 9201;
  const ownerToken = 'tok-owner-9201';
  const partToken = 'tok-part-9201';
  users.set(ownerToken, { id: 1, fullName: 'Владелец', canWrite: true, canManage: true });
  users.set(partToken, { id: 2, fullName: 'Участник', canWrite: true, canManage: false });
  const sockets = [];
  try {
    const owner = join(groupId, fileId, ownerToken);
    const tab1 = join(groupId, fileId, partToken);
    const tab2 = join(groupId, fileId, partToken);
    sockets.push(owner.ws, tab1.ws, tab2.ws);
    await owner.ready;
    await tab1.ready;
    await tab2.ready;

    const tab1Error = nextMessage(tab1.ws, 'error');
    const tab2Error = nextMessage(tab2.ws, 'error');
    assert.equal(await revoke(groupId, fileId, ownerToken, { userIds: [2] }), 204);
    assert.equal((await tab1Error).error, 'access_denied');
    assert.equal((await tab2Error).error, 'access_denied');

    users.get(partToken).deny = true;
    const again = join(groupId, fileId, partToken);
    sockets.push(again.ws);
    again.ready.catch(() => {});
    assert.equal((await nextMessage(again.ws, 'error')).error, 'access_denied');

    const ownerErr = nextMessage(owner.ws, 'error');
    assert.equal(await revoke(groupId, fileId, ownerToken, { closeRoom: true }), 204);
    assert.equal((await ownerErr).error, 'room_closed');
    assert.equal(puts(groupId, fileId).length, 0);
  } finally {
    for (const ws of sockets) ws.close();
  }
});

test('oversized or failed save returns save_ack error', async () => {
  const groupId = 10;
  const fileId = 9250;
  tooLargeFiles.add(`${groupId}:${fileId}`);
  const { ws, ready } = join(groupId, fileId, 'tok-big');
  try {
    await ready;
    ws.send(JSON.stringify({ type: 'elements', elements: [shape(2)] }));
    const ackPromise = nextMessage(ws, 'save_ack');
    ws.send(JSON.stringify({ type: 'save', requestId: 'req-big' }));
    const ack = await ackPromise;
    assert.equal(ack.ok, false);
    assert.equal(ack.error, 'file_group_file_too_large');
  } finally {
    ws.close();
  }
});

test('a second join checks access and does not reload the scene', async () => {
  const groupId = 10;
  const fileId = 9301;
  const first = join(groupId, fileId, 'tok-seed');
  await first.ready;
  const second = join(groupId, fileId, 'tok-seed');
  await second.ready;
  const mine = gets.filter((href) => href.includes(`/file-groups/${groupId}/files/${fileId}/excalidraw`));
  assert.deepEqual(
    mine.map((href) => href.includes('access=1')),
    [false, true],
  );
  first.ws.close();
  second.ws.close();
});

test('edits arriving during in-flight save keep room dirty and skip saved broadcast', async () => {
  const groupId = 10;
  const fileId = 9350;
  const key = `${groupId}:${fileId}`;
  const tokenA = 'tok-race-a';
  const tokenB = 'tok-race-b';
  users.set(tokenA, { id: 31, fullName: 'А', canWrite: true, canManage: true });
  users.set(tokenB, { id: 32, fullName: 'Б', canWrite: true, canManage: false });

  let enteredResolve;
  let releasePut;
  const putEntered = new Promise((resolve) => {
    enteredResolve = resolve;
  });
  putGates.set(key, {
    entered: enteredResolve,
    promise: new Promise((resolve) => {
      releasePut = resolve;
    }),
    release: () => releasePut?.(),
  });

  const a = join(groupId, fileId, tokenA);
  const b = join(groupId, fileId, tokenB);
  try {
    await a.ready;
    await b.ready;

    let peerGotSaved = false;
    b.ws.on('message', (raw) => {
      if (JSON.parse(raw.toString()).type === 'saved') peerGotSaved = true;
    });

    const bGotFirst = nextMessage(b.ws, 'elements');
    a.ws.send(JSON.stringify({ type: 'elements', elements: [shape(2)] }));
    await bGotFirst;

    const aAck = nextMessage(a.ws, 'save_ack');
    a.ws.send(JSON.stringify({ type: 'save', requestId: 'req-race' }));
    await putEntered;

    // Пока PUT летит в API, второй участник вносит новую правку
    const aGotSecond = nextMessage(a.ws, 'elements');
    b.ws.send(JSON.stringify({ type: 'elements', elements: [shape(5)] }));
    await aGotSecond;

    releasePut();
    const ack = await aAck;
    assert.equal(ack.ok, true);
    assert.equal(ack.dirty, true);
    assert.equal(peerGotSaved, false);

    // Новый участник видит, что в комнате остались несохранённые правки
    const observer = join(groupId, fileId, tokenB);
    const obsReady = await observer.ready;
    assert.equal(obsReady.dirty, true);
    assert.equal(obsReady.elements[0].version, 5);
    observer.ws.close();
  } finally {
    putGates.delete(key);
    releasePut?.();
    a.ws.close();
    b.ws.close();
  }
});

test('expired JWT reports token_expired on save and recheck without permanently revoking user', async () => {
  const groupId = 10;
  const fileId = 9360;
  const oldToken = 'tok-exp-old';
  const freshToken = 'tok-exp-fresh';
  users.set(oldToken, { id: 41, fullName: 'Истекающий', canWrite: true, canManage: false });
  users.set(freshToken, { id: 41, fullName: 'Истекающий', canWrite: true, canManage: false });

  const first = join(groupId, fileId, oldToken);
  try {
    await first.ready;
    users.get(oldToken).expired = true;

    const ackPromise = nextMessage(first.ws, 'save_ack');
    first.ws.send(JSON.stringify({ type: 'save', requestId: 'req-exp' }));
    const ack = await ackPromise;
    assert.equal(ack.ok, false);
    assert.equal(ack.error, 'token_expired');

    const err = await nextMessage(first.ws, 'error');
    assert.equal(err.error, 'token_expired');

    // С обновлённым токеном пользователь спокойно переподключается (не попал в revoked)
    const second = join(groupId, fileId, freshToken);
    try {
      const ready = await second.ready;
      assert.equal(ready.canWrite, true);
    } finally {
      second.ws.close();
    }
  } finally {
    first.ws.close();
  }
});
