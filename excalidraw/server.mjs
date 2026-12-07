import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { WebSocketServer } from 'ws';

import { deltaOf, mergeElements } from './merge.mjs';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(rootDir, 'dist');
const apiFile = path.join(rootDir, 'public', 'api.js');

const boardPrefixes = ['/excalidraw'];

function stripBoardPrefix(pathname) {
  for (const prefix of boardPrefixes) {
    if (pathname === prefix || pathname === `${prefix}/`) return '/';
    if (pathname.startsWith(`${prefix}/`)) return pathname.slice(prefix.length) || '/';
  }
  return pathname;
}

export function classify(pathname) {
  const route = stripBoardPrefix(pathname);
  if (route === '/' || route === '') return { type: 'health' };
  if (route === '/api.js') return { type: 'api' };
  if (route === '/editor') return { type: 'redirect' };
  if (route === '/editor/' || route === '/editor/index.html') return { type: 'file', rel: 'index.html' };
  if (route.startsWith('/editor/')) {
    const rel = route.slice('/editor/'.length);
    if (rel === '' || rel.split('/').includes('..')) return { type: 'missing' };
    return { type: 'file', rel };
  }
  const revoke = route.match(/^\/boards\/(\d+)\/revoke$/);
  if (revoke) return { type: 'revoke', boardId: Number(revoke[1]) };
  return { type: 'missing' };
}

const fileTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
};

function sendFile(res, filePath, cache) {
  res.writeHead(200, {
    'Content-Type': fileTypes[path.extname(filePath)] || 'application/octet-stream',
    'Cache-Control': cache,
  });
  createReadStream(filePath).pipe(res);
}

function distFile(rel) {
  const root = path.resolve(distDir);
  const resolved = path.resolve(root, rel);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

const port = Number(process.env.EXCALIDRAW_PORT || 3010);
const apiUrl = (process.env.EXCALIDRAW_API_URL || 'http://localhost:8081').replace(/\/+$/, '');

/** ponytail: в эфир уходит дельта по id. Полная сцена — только в ready и в сохранении на API. */
const rooms = new Map();

async function loadBoard(boardId, token, accessOnly = false) {
  const query = accessOnly ? '?access=1' : '';
  const response = await fetch(`${apiUrl}/spa/api/documents-flow/boards/${boardId}${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 401 || response.status === 403) return { denied: true };
  if (!response.ok) return null;
  return response.json();
}

async function saveScene(boardId, token, scene) {
  const response = await fetch(`${apiUrl}/spa/api/documents-flow/boards/${boardId}/scene`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(scene),
  });
  return response.ok;
}

const SAVE_MS = Number(process.env.EXCALIDRAW_SAVE_MS) || 1500;
/** Повторная проверка права. Штрих её не ждёт: отзыв закрывает сокет сам. */
const ACCESS_MS = Number(process.env.EXCALIDRAW_ACCESS_MS) || 5000;

function roomOf(boardId) {
  let room = rooms.get(boardId);
  if (!room) {
    room = {
      elements: [],
      files: {},
      clients: new Set(),
      seeded: false,
      dirty: false,
      timer: null,
      revision: 0,
      writerToken: null,
      failures: 0,
      pins: 0,
      revoked: new Set(),
    };
    rooms.set(boardId, room);
  }
  return room;
}

function filesOf(scene) {
  const files = scene?.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return {};
  return files;
}

function enqueue(room, task) {
  const run = (room.queue || Promise.resolve()).then(task, task);
  room.queue = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function joinRoom(room, boardId, token) {
  return enqueue(room, async () => {
    // Комната уже со сценой: второй вход только проверяет право, без TEXT scene.
    const loaded = await loadBoard(boardId, token, room.seeded);
    const me = loaded?.board?.me;
    if (!me?.id) return null;
    if (room.revoked.has(me.id)) {
      const fresh = room.seeded ? loaded : await loadBoard(boardId, token, true);
      if (fresh?.board?.me?.id !== me.id) return null;
      room.revoked.delete(me.id);
    }
    if (!room.seeded) {
      room.elements = Array.isArray(loaded.board.scene?.elements) ? loaded.board.scene.elements : [];
      room.files = filesOf(loaded.board.scene);
      room.seeded = true;
    }
    return loaded;
  });
}

function presence(room) {
  return [...room.clients].map((client) => ({ userId: client.userId, name: client.name }));
}

function send(socket, payload) {
  if (socket.readyState === 1) socket.send(JSON.stringify(payload));
}

function broadcast(room, payload, except) {
  const raw = JSON.stringify(payload);
  for (const client of room.clients) {
    if (client.ws !== except && client.ws.readyState === 1) client.ws.send(raw);
  }
}

function tokenOf(room) {
  for (const client of room.clients) {
    if (client.token) return client.token;
  }
  return null;
}

function tokenExcept(room, skip) {
  for (const client of room.clients) {
    if (client !== skip && client.token) return client.token;
  }
  return null;
}

function admitted(room, client) {
  return Boolean(room && client) && room.clients.has(client) && !room.revoked.has(client.userId);
}

function revokeUsers(room, boardId, userIds, keeperToken) {
  const ids = new Set(userIds);
  for (const id of ids) room.revoked.add(id);
  const doomed = [...room.clients].filter((client) => ids.has(client.userId));
  if (doomed.length === 0) return;
  const emptying = room.clients.size === doomed.length;
  for (const client of doomed) {
    stopAccessWatch(client);
    if (room.writerToken === client.token) room.writerToken = null;
    room.clients.delete(client);
    client.token = '';
    client.ws.client = null;
    send(client.ws, { type: 'error', error: 'access_denied' });
    client.ws.close();
  }
  if (keeperToken) room.writerToken = keeperToken;
  broadcast(room, { type: 'presence', users: presence(room) });
  if (!emptying || !room.dirty) return;
  clearTimeout(room.timer);
  room.timer = null;
  void flush(room, boardId).then((result) => settle(room, boardId, result));
}

function stopAccessWatch(client) {
  if (!client?.accessTimer) return;
  clearTimeout(client.accessTimer);
  client.accessTimer = null;
}

function watchAccess(room, boardId, client) {
  stopAccessWatch(client);
  const timer = setTimeout(() => {
    client.accessTimer = null;
    void recheckAccess(room, boardId, client);
  }, ACCESS_MS);
  timer.unref?.();
  client.accessTimer = timer;
}

/** Сбой API сокет не рвёт. Отказ права — рвёт, уже принятый штрих не откатывает. */
async function recheckAccess(room, boardId, client) {
  if (!room.clients.has(client) || room.revoked.has(client.userId)) return;
  let loaded;
  try {
    loaded = await loadBoard(boardId, client.token, true);
  } catch (error) {
    console.error(error);
    if (room.clients.has(client)) watchAccess(room, boardId, client);
    return;
  }
  if (!room.clients.has(client) || room.revoked.has(client.userId)) return;
  if (loaded?.board?.me?.id === client.userId) {
    watchAccess(room, boardId, client);
    return;
  }
  if (loaded?.denied) {
    revokeUsers(room, boardId, [client.userId], tokenExcept(room, client));
    return;
  }
  watchAccess(room, boardId, client);
}

function captureWrite(room, fallbackToken) {
  const live = tokenOf(room);
  if (live) room.writerToken = live;
  else if (fallbackToken) room.writerToken = fallbackToken;
  return {
    token: room.writerToken,
    revision: room.revision,
    scene: { elements: room.elements.slice(), files: room.files },
  };
}

function arm(room, boardId, delay) {
  clearTimeout(room.timer);
  const timer = setTimeout(() => {
    room.timer = null;
    void flush(room, boardId).then((result) => settle(room, boardId, result));
  }, delay);
  timer.unref?.();
  room.timer = timer;
}

async function flush(room, boardId) {
  return enqueue(room, async () => {
    if (!room.dirty) return 'clean';
    const write = captureWrite(room);
    if (!write.token) {
      console.error(`board ${boardId}: save skipped, no token`);
      return 'blocked';
    }
    let ok = false;
    try {
      ok = await saveScene(boardId, write.token, write.scene);
    } catch (error) {
      console.error(error);
    }
    if (room.revision !== write.revision) return 'stale';
    if (!ok) {
      console.error(`board ${boardId}: save failed`);
      return 'error';
    }
    room.dirty = false;
    return 'saved';
  });
}

function dropIfIdle(room, boardId) {
  if (rooms.get(boardId) !== room || room.pins || room.clients.size || room.dirty) return;
  rooms.delete(boardId);
}

function settle(room, boardId, result) {
  if (result === 'stale') {
    if (!room.timer) arm(room, boardId, 0);
    return;
  }
  if (result === 'saved' || result === 'clean') {
    room.failures = 0;
    dropIfIdle(room, boardId);
    return;
  }
  // ponytail: retry is in-memory. Process exit drops it; persist the queue if a restart must keep the scene.
  room.failures += 1;
  arm(room, boardId, Math.min(30_000, 1000 * 2 ** Math.min(room.failures, 5)));
}

function scheduleSave(room, boardId) {
  room.revision += 1;
  room.dirty = true;
  captureWrite(room);
  arm(room, boardId, SAVE_MS);
}

export const httpServer = createServer((req, res) => {
  let pathname = '/';
  let search = '';
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    pathname = decodeURIComponent(url.pathname);
    search = url.search;
  } catch {
    res.writeHead(400);
    res.end();
    return;
  }
  const route = classify(pathname);
  if (route.type === 'revoke') {
    void handleRevoke(req, res, route.boardId).catch((error) => {
      console.error(error);
      if (!res.headersSent) res.writeHead(500, corsHeaders(req));
      res.end();
    });
    return;
  }
  if (route.type === 'health') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ok');
    return;
  }
  if (route.type === 'redirect') {
    res.writeHead(302, { Location: `${pathname}/${search}` });
    res.end();
    return;
  }
  if (route.type === 'api') {
    sendFile(res, apiFile, 'no-cache');
    return;
  }
  if (route.type === 'file') {
    const filePath = distFile(route.rel);
    if (!filePath || !existsSync(filePath) || !statSync(filePath).isFile()) {
      const missingBuild = route.rel === 'index.html';
      res.writeHead(missingBuild ? 503 : 404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(missingBuild ? 'editor is not built' : '');
      return;
    }
    sendFile(res, filePath, route.rel === 'index.html' ? 'no-cache' : 'public, max-age=31536000, immutable');
    return;
  }
  res.writeHead(404);
  res.end();
});

export const wss = new WebSocketServer({ server: httpServer, maxPayload: 8_000_000 });

wss.on('connection', (socket) => {
  socket.on('message', (raw) => {
    void onMessage(socket, raw.toString()).catch((error) => {
      console.error(error);
      send(socket, { type: 'error', error: 'relay_failed' });
      socket.close();
    });
  });
  socket.on('close', () => {
    const boardId = socket.boardId;
    const room = rooms.get(boardId);
    if (!room || !socket.client) return;
    const last = room.clients.size === 1;
    if (last) captureWrite(room, socket.client.token);
    stopAccessWatch(socket.client);
    room.clients.delete(socket.client);
    broadcast(room, { type: 'presence', users: presence(room) });
    if (!last) return;
    clearTimeout(room.timer);
    room.timer = null;
    void flush(room, boardId).then((result) => settle(room, boardId, result));
  });
});

async function onMessage(socket, raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (!message || typeof message !== 'object') return;

  if (message.type === 'join') {
    const boardId = Number(message.boardId);
    const token = typeof message.token === 'string' ? message.token : '';
    if (!Number.isInteger(boardId) || boardId <= 0 || token === '') {
      send(socket, { type: 'error', error: 'invalid_json' });
      socket.close();
      return;
    }
    const room = roomOf(boardId);
    room.pins += 1;
    try {
      const loaded = await joinRoom(room, boardId, token);
      const me = loaded?.board?.me;
      if (!me?.id || room.revoked.has(me.id)) {
        send(socket, { type: 'error', error: 'access_denied' });
        socket.close();
        return;
      }
      const client = { ws: socket, token, userId: me.id, name: me.fullName || 'Участник' };
      socket.client = client;
      socket.boardId = boardId;
      room.clients.add(client);
      room.writerToken = token;
      watchAccess(room, boardId, client);
      send(socket, {
        type: 'ready',
        elements: room.elements,
        files: room.files,
        users: presence(room),
      });
      broadcast(room, { type: 'presence', users: presence(room) }, socket);
    } finally {
      room.pins -= 1;
      dropIfIdle(room, boardId);
    }
    return;
  }

  const room = rooms.get(socket.boardId);
  if (!admitted(room, socket.client)) return;
  const boardId = socket.boardId;

  if (message.type === 'elements' && Array.isArray(message.elements)) {
    room.elements = mergeElements(room.elements, message.elements);
    const delta = deltaOf(room.elements, message.elements);
    if (delta.length > 0) broadcast(room, { type: 'elements', elements: delta }, socket);
    scheduleSave(room, boardId);
    return;
  }

  if (message.type === 'files' && message.files && typeof message.files === 'object' && !Array.isArray(message.files)) {
    room.files = { ...room.files, ...message.files };
    broadcast(room, { type: 'files', files: message.files }, socket);
    scheduleSave(room, boardId);
    return;
  }

  if (message.type === 'pointer' && message.pointer) {
    broadcast(
      room,
      {
        type: 'pointer',
        userId: socket.client.userId,
        name: socket.client.name,
        pointer: message.pointer,
        button: message.button === 'down' ? 'down' : 'up',
      },
      socket,
    );
  }
}

function corsHeaders(req) {
  const requested = req.headers['access-control-request-headers'];
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': typeof requested === 'string' ? requested : 'authorization, content-type',
    'Access-Control-Max-Age': '600',
  };
}

function bearer(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return '';
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? '';
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 4096) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text === '' ? {} : JSON.parse(text));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function userIdsOf(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.userIds)) return null;
  const ids = [];
  for (const id of body.userIds) {
    if (!Number.isInteger(id) || id <= 0) return null;
    ids.push(id);
  }
  return ids;
}

async function handleRevoke(req, res, boardId) {
  const headers = corsHeaders(req);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, headers);
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, headers);
    res.end();
    return;
  }
  let body;
  try {
    body = await readJson(req);
  } catch {
    if (!res.headersSent) res.writeHead(400, headers);
    res.end();
    return;
  }
  const userIds = userIdsOf(body);
  if (!userIds) {
    res.writeHead(400, headers);
    res.end();
    return;
  }
  const token = bearer(req);
  let loaded;
  try {
    loaded = await loadBoard(boardId, token, true);
  } catch (error) {
    console.error(error);
    res.writeHead(503, headers);
    res.end();
    return;
  }
  const me = loaded?.board?.me;
  if (!loaded || loaded.denied || !loaded.board?.canManage || !me?.id) {
    res.writeHead(loaded ? 403 : 503, headers);
    res.end();
    return;
  }
  const room = rooms.get(boardId);
  if (room) revokeUsers(room, boardId, userIds.filter((id) => id !== me.id), token);
  res.writeHead(204, headers);
  res.end();
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  httpServer.listen(port, () => {
    console.log(`board relay on :${port}`);
  });
}
