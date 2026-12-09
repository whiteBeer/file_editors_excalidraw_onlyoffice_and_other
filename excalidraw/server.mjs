import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { WebSocketServer } from 'ws';

import { deltaOf, mergeElements } from './merge.mjs';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(rootDir, 'dist');
const apiFile = path.join(rootDir, 'public', 'api.js');

const BOARD_PREFIX = '/excalidraw';
const APP_STATE_KEYS = ['viewBackgroundColor', 'gridSize', 'gridStep', 'gridModeEnabled'];

function stripBoardPrefix(pathname) {
  if (pathname === BOARD_PREFIX || pathname === `${BOARD_PREFIX}/`) return '/';
  if (pathname.startsWith(`${BOARD_PREFIX}/`)) return pathname.slice(BOARD_PREFIX.length) || '/';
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
  const revoke = route.match(/^\/file-groups\/(\d+)\/files\/(\d+)\/revoke$/);
  if (revoke) {
    return { type: 'revoke', groupId: Number(revoke[1]), fileId: Number(revoke[2]) };
  }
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

/** ponytail: в эфир уходит дельта по id. Полная сцена — только в ready и по явной команде save. */
const rooms = new Map();

function roomKey(groupId, fileId) {
  return `${groupId}:${fileId}`;
}

function excalidrawApiPath(groupId, fileId) {
  return `${apiUrl}/spa/api/file-groups/${groupId}/files/${fileId}/excalidraw`;
}

async function loadFile(groupId, fileId, token, accessOnly = false) {
  const query = accessOnly ? '?access=1' : '';
  const response = await fetch(`${excalidrawApiPath(groupId, fileId)}${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response.status === 401) return { expired: true };
  if (response.status === 403 || response.status === 404) {
    return { denied: true };
  }
  if (!response.ok) return null;
  return response.json();
}

async function saveScene(groupId, fileId, token, scene) {
  const response = await fetch(excalidrawApiPath(groupId, fileId), {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(scene),
  });
  if (response.ok) return { ok: true };
  if (response.status === 401) {
    return { ok: false, error: 'token_expired' };
  }
  if (response.status === 403 || response.status === 404) {
    return { ok: false, error: 'access_denied' };
  }
  if (response.status === 413) {
    return { ok: false, error: 'file_group_file_too_large' };
  }
  if (response.status === 400) {
    try {
      const body = await response.json();
      if (body?.error === 'file_group_file_too_large') {
        return { ok: false, error: 'file_group_file_too_large' };
      }
    } catch {
      // ignore non-JSON body
    }
  }
  return { ok: false, error: 'save_failed' };
}

/** Повторная проверка права. Штрих её не ждёт: отзыв закрывает сокет сам. */
const ACCESS_MS = Number(process.env.EXCALIDRAW_ACCESS_MS) || 5000;

function roomOf(groupId, fileId) {
  const key = roomKey(groupId, fileId);
  let room = rooms.get(key);
  if (!room) {
    room = {
      key,
      groupId,
      fileId,
      elements: [],
      appState: {},
      files: {},
      clients: new Set(),
      seeded: false,
      dirty: false,
      revision: 0,
      pins: 0,
      revoked: new Set(),
    };
    rooms.set(key, room);
  }
  return room;
}

function filesOf(scene) {
  const files = scene?.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return {};
  return files;
}

function appStateOf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  for (const key of APP_STATE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) clean[key] = raw[key];
  }
  return clean;
}

function enqueue(room, task) {
  const run = (room.queue || Promise.resolve()).then(task, task);
  room.queue = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function joinRoom(room, token) {
  return enqueue(room, async () => {
    // Комната уже со сценой: второй вход только проверяет право, без чтения файла из MinIO.
    const loaded = await loadFile(room.groupId, room.fileId, token, room.seeded);
    if (loaded?.expired) return { expired: true };
    const me = loaded?.file?.me;
    if (!me?.id) return null;
    room.revoked.delete(me.id);
    if (!room.seeded) {
      room.elements = Array.isArray(loaded.file.scene?.elements) ? loaded.file.scene.elements : [];
      room.appState = appStateOf(loaded.file.scene?.appState);
      room.files = filesOf(loaded.file.scene);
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

function admitted(room, client) {
  return Boolean(room && client) && room.clients.has(client) && !room.revoked.has(client.userId);
}

function dropIfIdle(room) {
  if (rooms.get(room.key) !== room || room.pins || room.clients.size) return;
  rooms.delete(room.key);
}

function evictClient(room, client, errorCode) {
  stopAccessWatch(client);
  room.clients.delete(client);
  client.token = '';
  client.ws.client = null;
  send(client.ws, { type: 'error', error: errorCode });
  client.ws.close();
}

function closeEntireRoom(room) {
  for (const client of [...room.clients]) {
    evictClient(room, client, 'room_closed');
  }
  dropIfIdle(room);
}

function revokeUsers(room, userIds, errorCode = 'access_denied') {
  const ids = new Set(userIds);
  for (const id of ids) room.revoked.add(id);
  const doomed = [...room.clients].filter((client) => ids.has(client.userId));
  if (doomed.length === 0) return;
  for (const client of doomed) {
    evictClient(room, client, errorCode);
  }
  broadcast(room, { type: 'presence', users: presence(room) });
  dropIfIdle(room);
}

function stopAccessWatch(client) {
  if (!client?.accessTimer) return;
  clearTimeout(client.accessTimer);
  client.accessTimer = null;
}

function watchAccess(room, client) {
  stopAccessWatch(client);
  const timer = setTimeout(() => {
    client.accessTimer = null;
    void recheckAccess(room, client);
  }, ACCESS_MS);
  timer.unref?.();
  client.accessTimer = timer;
}

/** Сбой API сокет не рвёт. Отказ права или снятие записи — рвёт, уже принятый штрих не откатывает. */
async function recheckAccess(room, client) {
  if (!room.clients.has(client) || room.revoked.has(client.userId)) return;
  let loaded;
  try {
    loaded = await loadFile(room.groupId, room.fileId, client.token, true);
  } catch (error) {
    console.error(error);
    if (room.clients.has(client)) watchAccess(room, client);
    return;
  }
  if (!room.clients.has(client) || room.revoked.has(client.userId)) return;
  if (loaded?.expired) {
    evictClient(room, client, 'token_expired');
    broadcast(room, { type: 'presence', users: presence(room) });
    dropIfIdle(room);
    return;
  }
  if (loaded?.denied) {
    revokeUsers(room, [client.userId], 'access_denied');
    return;
  }
  if (loaded?.file?.me?.id === client.userId) {
    if (client.canWrite && loaded.file.canWrite !== true) {
      revokeUsers(room, [client.userId], 'write_revoked');
      return;
    }
    watchAccess(room, client);
    return;
  }
  watchAccess(room, client);
}

/** Явное сохранение по кнопке «Сохранить» — как forcesave в OnlyOffice. */
async function commitRoom(room, client) {
  room.pins += 1;
  try {
    return await enqueue(room, async () => {
      if (!admitted(room, client) || !client.canWrite) {
        return { ok: false, error: 'access_denied' };
      }
      const revision = room.revision;
      const scene = {
        elements: room.elements.slice(),
        appState: { ...room.appState },
        files: { ...room.files },
      };
      let result = { ok: false, error: 'save_failed' };
      try {
        result = await saveScene(room.groupId, room.fileId, client.token, scene);
      } catch (error) {
        console.error(error);
      }
      if (!result.ok) {
        console.error(`file ${room.key}: save failed (${result.error})`);
        return { ok: false, error: result.error || 'save_failed' };
      }
      if (room.revision === revision) {
        room.dirty = false;
        broadcast(room, { type: 'saved' }, client.ws);
      }
      return { ok: true, dirty: room.dirty };
    });
  } finally {
    room.pins -= 1;
    dropIfIdle(room);
  }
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
    void handleRevoke(req, res, route.groupId, route.fileId).catch((error) => {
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

// 10 МБ — потолок .excalidraw в FileGroups; небольшой запас под обёртку WS-сообщения.
export const wss = new WebSocketServer({ server: httpServer, maxPayload: 12_000_000 });

wss.on('connection', (socket) => {
  socket.on('message', (raw) => {
    void onMessage(socket, raw.toString()).catch((error) => {
      console.error(error);
      send(socket, { type: 'error', error: 'relay_failed' });
      socket.close();
    });
  });
  socket.on('close', () => {
    const room = rooms.get(socket.roomKey);
    if (!room || !socket.client) return;
    stopAccessWatch(socket.client);
    room.clients.delete(socket.client);
    broadcast(room, { type: 'presence', users: presence(room) });
    // Без «Сохранить» в MinIO не пишем: когда все вышли, комната очищается как в OnlyOffice.
    dropIfIdle(room);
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
    const groupId = Number(message.groupId);
    const fileId = Number(message.fileId);
    const token = typeof message.token === 'string' ? message.token : '';
    if (!Number.isInteger(groupId) || groupId <= 0 || !Number.isInteger(fileId) || fileId <= 0 || token === '') {
      send(socket, { type: 'error', error: 'invalid_json' });
      socket.close();
      return;
    }
    const room = roomOf(groupId, fileId);
    room.pins += 1;
    try {
      const loaded = await joinRoom(room, token);
      if (loaded?.expired) {
        send(socket, { type: 'error', error: 'token_expired' });
        socket.close();
        return;
      }
      const file = loaded?.file;
      const me = file?.me;
      if (!me?.id || room.revoked.has(me.id)) {
        send(socket, { type: 'error', error: 'access_denied' });
        socket.close();
        return;
      }
      const canWrite = file.canWrite === true;
      const client = {
        ws: socket,
        token,
        userId: me.id,
        name: me.fullName || 'Участник',
        canWrite,
      };
      socket.client = client;
      socket.roomKey = room.key;
      room.clients.add(client);
      watchAccess(room, client);
      send(socket, {
        type: 'ready',
        elements: room.elements,
        appState: room.appState,
        files: room.files,
        canWrite,
        dirty: room.dirty,
        users: presence(room),
      });
      broadcast(room, { type: 'presence', users: presence(room) }, socket);
    } finally {
      room.pins -= 1;
      dropIfIdle(room);
    }
    return;
  }

  const room = rooms.get(socket.roomKey);
  if (!admitted(room, socket.client)) return;

  if (message.type === 'auth' && typeof message.token === 'string' && message.token !== '') {
    socket.client.token = message.token;
    return;
  }

  if (message.type === 'save') {
    const requestId = typeof message.requestId === 'string' ? message.requestId : '';
    if (!socket.client.canWrite) {
      send(socket, { type: 'save_ack', requestId, ok: false, error: 'access_denied' });
      return;
    }
    const result = await commitRoom(room, socket.client);
    send(socket, {
      type: 'save_ack',
      requestId,
      ok: result.ok === true,
      ...(result.ok === true ? { dirty: result.dirty === true } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
    return;
  }

  // Зрители в режиме просмотра не могут менять сцену или слать курсоры.
  if (!socket.client.canWrite) return;

  if (message.type === 'elements' && Array.isArray(message.elements)) {
    room.elements = mergeElements(room.elements, message.elements);
    const delta = deltaOf(room.elements, message.elements);
    if (delta.length > 0) {
      room.revision += 1;
      room.dirty = true;
      broadcast(room, { type: 'elements', elements: delta }, socket);
    }
    return;
  }

  if (message.type === 'files' && message.files && typeof message.files === 'object' && !Array.isArray(message.files)) {
    if (Object.keys(message.files).length > 0) {
      room.revision += 1;
      room.dirty = true;
      room.files = { ...room.files, ...message.files };
      broadcast(room, { type: 'files', files: message.files }, socket);
    }
    return;
  }

  if (message.type === 'appState' && message.appState && typeof message.appState === 'object' && !Array.isArray(message.appState)) {
    const clean = appStateOf(message.appState);
    if (Object.keys(clean).length > 0) {
      room.revision += 1;
      room.dirty = true;
      room.appState = { ...room.appState, ...clean };
      broadcast(room, { type: 'appState', appState: clean }, socket);
    }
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

async function handleRevoke(req, res, groupId, fileId) {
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
  const closeRoom = body?.closeRoom === true;
  const userIds = closeRoom ? [] : userIdsOf(body);
  if (!closeRoom && !userIds) {
    res.writeHead(400, headers);
    res.end();
    return;
  }
  const token = bearer(req);
  let loaded;
  try {
    loaded = await loadFile(groupId, fileId, token, true);
  } catch (error) {
    console.error(error);
    res.writeHead(503, headers);
    res.end();
    return;
  }
  const me = loaded?.file?.me;
  if (!loaded || loaded.denied || loaded.expired || !loaded.file?.canManage || !me?.id) {
    res.writeHead(loaded ? 403 : 503, headers);
    res.end();
    return;
  }
  const room = rooms.get(roomKey(groupId, fileId));
  if (room) {
    if (closeRoom) {
      closeEntireRoom(room);
    } else {
      revokeUsers(
        room,
        userIds.filter((id) => id !== me.id),
        'access_denied',
      );
    }
  }
  res.writeHead(204, headers);
  res.end();
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  httpServer.listen(port, () => {
    console.log(`excalidraw relay on :${port}`);
  });
}
