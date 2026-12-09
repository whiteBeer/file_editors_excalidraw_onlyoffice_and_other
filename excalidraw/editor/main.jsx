import { CaptureUpdateAction, Excalidraw, getSceneVersion, reconcileElements } from '@excalidraw/excalidraw';
import { createRoot } from 'react-dom/client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import '@excalidraw/excalidraw/index.css';

import {
  pendingElements,
  pendingFiles,
  rememberAppliedScene,
  rememberElementVersions,
  rememberFileSizes,
} from './boardSync.js';

const COLLAB_COLORS = ['#846358', '#1e88e5', '#43a047', '#e53935', '#8e24aa', '#fb8c00', '#00897b', '#6d4c41'];
const FLUSH_MS = 50;
const APP_STATE_KEYS = ['viewBackgroundColor', 'gridSize', 'gridStep', 'gridModeEnabled'];

function colorFor(userId) {
  const hex = COLLAB_COLORS[Math.abs(userId) % COLLAB_COLORS.length];
  return { background: hex, stroke: hex };
}

function asFiles(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) return {};
  return files;
}

function pickAppState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return {};
  const clean = {};
  for (const key of APP_STATE_KEYS) {
    if (state[key] !== undefined) clean[key] = state[key];
  }
  return clean;
}

function filesSignature(files) {
  const keys = Object.keys(files).sort();
  let size = 0;
  for (const key of keys) size += files[key]?.dataURL?.length ?? 0;
  return `${keys.join(',')}:${size}`;
}

function appStateSignature(state) {
  return JSON.stringify(pickAppState(state));
}

function relaySocketUrl() {
  const url = new URL(location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const path = url.pathname.replace(/\/editor\/?$/, '').replace(/\/$/, '');
  url.pathname = path === '' ? '/' : `${path}/`;
  url.search = '';
  url.hash = '';
  return url.href;
}

function postParent(payload) {
  window.parent.postMessage(payload, '*');
}

function Canvas({ session, theme }) {
  const apiRef = useRef(null);
  const hydratedRef = useRef(false);
  const applyingCountRef = useRef(0);
  const lastVersionRef = useRef(0);
  const lastFilesRef = useRef('');
  const lastAppStateRef = useRef('');
  const sentAppStateRef = useRef('');
  const wsRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const flushTimerRef = useRef(null);
  const lastFlushAtRef = useRef(0);
  const sentVersionsRef = useRef(new Map());
  const sentFileSizesRef = useRef(new Map());
  const pointerAtRef = useRef(0);
  const closedRef = useRef(false);
  const deniedRef = useRef(false);
  const waitingTokenRef = useRef(false);
  const tokenRef = useRef(session.token);
  const dirtyRef = useRef(false);
  const localAppStateDirtyRef = useRef(false);
  const localEditedBeforeReadyRef = useRef(false);
  const pendingSaveRef = useRef(null);
  const collabRef = useRef(new Map());
  const [canWrite, setCanWrite] = useState(session.canWrite === true);
  const canWriteRef = useRef(canWrite);
  canWriteRef.current = canWrite;

  const initialData = useMemo(
    () => ({
      elements: Array.isArray(session.scene?.elements) ? session.scene.elements : [],
      appState: pickAppState(session.scene?.appState),
      files: asFiles(session.scene?.files),
    }),
    // Canvas перемонтируется по key={`${session.groupId}:${session.fileId}`}.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const beginApply = () => {
    applyingCountRef.current += 1;
  };

  const endApplyNextFrame = () => {
    window.requestAnimationFrame(() => {
      applyingCountRef.current = Math.max(0, applyingCountRef.current - 1);
    });
  };

  const setDirty = (next) => {
    if (dirtyRef.current === next) return;
    dirtyRef.current = next;
    postParent({ type: 'board-dirty', dirty: next });
  };

  const snapshotScene = () => {
    const api = apiRef.current;
    if (!api) return { elements: [], appState: {}, files: {} };
    return {
      elements: [...api.getSceneElementsIncludingDeleted()],
      appState: pickAppState(api.getAppState()),
      files: asFiles(api.getFiles()),
    };
  };

  const absorbFiles = (files) => {
    const api = apiRef.current;
    if (!api) return;
    const normalized = asFiles(files);
    const list = Object.values(normalized);
    if (list.length === 0) return;
    rememberFileSizes(normalized, sentFileSizesRef.current);
    const merged = { ...asFiles(api.getFiles()), ...normalized };
    lastFilesRef.current = filesSignature(merged);
    api.addFiles(list);
  };

  const flushCollab = (force = false) => {
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    if (!canWriteRef.current) return;
    if (applyingCountRef.current > 0 && !force) {
      flushTimerRef.current = window.setTimeout(flushCollab, FLUSH_MS);
      return;
    }
    const api = apiRef.current;
    if (!api) return;
    lastFlushAtRef.current = Date.now();
    const elements = api.getSceneElementsIncludingDeleted();
    const changed = pendingElements(elements, sentVersionsRef.current);
    const files = asFiles(api.getFiles());
    const filesDelta = pendingFiles(files, sentFileSizesRef.current);
    const appState = pickAppState(api.getAppState());
    const appStateSig = JSON.stringify(appState);
    const appStateChanged = sentAppStateRef.current !== '' && appStateSig !== sentAppStateRef.current;
    lastVersionRef.current = getSceneVersion(elements);
    lastFilesRef.current = filesSignature(files);
    lastAppStateRef.current = appStateSig;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (changed.length > 0) {
      ws.send(JSON.stringify({ type: 'elements', elements: changed }));
      rememberElementVersions(changed, sentVersionsRef.current);
    }
    if (Object.keys(filesDelta).length > 0) {
      ws.send(JSON.stringify({ type: 'files', files: filesDelta }));
      rememberFileSizes(filesDelta, sentFileSizesRef.current);
    }
    if (appStateChanged && Object.keys(appState).length > 0) {
      ws.send(JSON.stringify({ type: 'appState', appState }));
      sentAppStateRef.current = appStateSig;
    }
  };

  const publishScene = (_elements, appState, files) => {
    const api = apiRef.current;
    if (!api) return;
    const allElements = api.getSceneElementsIncludingDeleted();
    const normalizedFiles = asFiles(files ?? api.getFiles());
    const version = getSceneVersion(allElements);
    const signature = filesSignature(normalizedFiles);
    const stateSig = appStateSignature(appState ?? api.getAppState());

    // Первый onChange после монтирования — гидратация initialData и дефолтов appState Excalidraw.
    if (!hydratedRef.current) {
      hydratedRef.current = true;
      lastVersionRef.current = version;
      lastFilesRef.current = signature;
      lastAppStateRef.current = stateSig;
      sentAppStateRef.current = stateSig;
      rememberElementVersions(allElements, sentVersionsRef.current);
      rememberFileSizes(normalizedFiles, sentFileSizesRef.current);
      return;
    }

    if (applyingCountRef.current > 0) {
      lastVersionRef.current = version;
      lastFilesRef.current = signature;
      lastAppStateRef.current = stateSig;
      sentAppStateRef.current = stateSig;
      return;
    }

    if (!canWriteRef.current) return;

    if (
      version === lastVersionRef.current &&
      signature === lastFilesRef.current &&
      stateSig === lastAppStateRef.current
    ) {
      return;
    }

    if (stateSig !== lastAppStateRef.current) {
      localAppStateDirtyRef.current = true;
    }
    setDirty(true);
    const socket = wsRef.current;
    const live = socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING);
    if (!live) {
      localEditedBeforeReadyRef.current = true;
      lastVersionRef.current = version;
      lastFilesRef.current = signature;
      lastAppStateRef.current = stateSig;
      return;
    }
    if (socket.readyState === WebSocket.CONNECTING) {
      localEditedBeforeReadyRef.current = true;
    }
    const wait = FLUSH_MS - (Date.now() - lastFlushAtRef.current);
    if (wait <= 0) {
      flushCollab();
      return;
    }
    if (flushTimerRef.current !== null) return;
    flushTimerRef.current = window.setTimeout(flushCollab, wait);
  };

  const requestSave = (requestId) => {
    if (!canWriteRef.current) {
      postParent({ type: 'board-save-result', requestId, ok: false, error: 'access_denied' });
      return;
    }
    flushCollab(true);
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      postParent({
        type: 'board-save-result',
        requestId,
        fallback: true,
        scene: snapshotScene(),
      });
      return;
    }
    pendingSaveRef.current = requestId;
    ws.send(JSON.stringify({ type: 'save', requestId }));
  };

  const requestSaveRef = useRef(requestSave);
  requestSaveRef.current = requestSave;

  const connect = () => {
    if (deniedRef.current || closedRef.current) return;
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    const previous = wsRef.current;
    wsRef.current = null;
    previous?.close();
    const ws = new WebSocket(relaySocketUrl());
    wsRef.current = ws;
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: 'join',
          groupId: session.groupId,
          fileId: session.fileId,
          token: tokenRef.current,
        }),
      );
    };
    ws.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      const api = apiRef.current;
      if (!api) return;
      if ((message.type === 'ready' || message.type === 'elements') && message.elements) {
        beginApply();
        const isReady = message.type === 'ready';
        const currentElements = api.getSceneElementsIncludingDeleted();
        const before = currentElements.map((element) => ({
          id: element.id,
          version: element.version,
        }));
        const remoteAppState = isReady ? pickAppState(message.appState) : {};
        const reconciled = reconcileElements(currentElements, message.elements, api.getAppState());
        const currentAppState = pickAppState(api.getAppState());
        const nextAppState = { ...currentAppState, ...remoteAppState };
        const nextAppStateSig = JSON.stringify(nextAppState);
        const needSceneUpdate =
          getSceneVersion(reconciled) !== getSceneVersion(currentElements) ||
          reconciled.length !== currentElements.length ||
          nextAppStateSig !== JSON.stringify(currentAppState);
        if (needSceneUpdate) {
          api.updateScene({
            elements: reconciled,
            ...(Object.keys(remoteAppState).length > 0 ? { appState: remoteAppState } : {}),
            captureUpdate: CaptureUpdateAction.NEVER,
          });
        }
        let unsentLocal = false;
        if (isReady) {
          // Сверяемся с фактическим состоянием комнаты: после переподключения сервер мог перечитать старый файл из MinIO.
          sentVersionsRef.current.clear();
          rememberElementVersions(message.elements, sentVersionsRef.current);
          sentFileSizesRef.current.clear();
          const remoteFiles = asFiles(message.files);
          rememberFileSizes(remoteFiles, sentFileSizesRef.current);
          if (message.files) absorbFiles(message.files);
          const mergedFiles = { ...asFiles(api.getFiles()), ...remoteFiles };
          const hasPendingElements = pendingElements(reconciled, sentVersionsRef.current).length > 0;
          const hasPendingFiles = Object.keys(pendingFiles(mergedFiles, sentFileSizesRef.current)).length > 0;
          const remoteAppStateSig = JSON.stringify(remoteAppState);
          const hasPendingAppState = localAppStateDirtyRef.current && nextAppStateSig !== remoteAppStateSig;
          sentAppStateRef.current = hasPendingAppState ? remoteAppStateSig : nextAppStateSig;
          unsentLocal =
            localEditedBeforeReadyRef.current ||
            hasPendingElements ||
            hasPendingFiles ||
            hasPendingAppState;
        } else {
          rememberAppliedScene(before, reconciled, sentVersionsRef.current);
          sentAppStateRef.current = nextAppStateSig;
        }
        lastVersionRef.current = getSceneVersion(reconciled);
        lastAppStateRef.current = nextAppStateSig;
        if (isReady && typeof message.canWrite === 'boolean') {
          canWriteRef.current = message.canWrite;
          setCanWrite(message.canWrite);
        }
        hydratedRef.current = true;
        endApplyNextFrame();
        if (isReady) {
          waitingTokenRef.current = false;
          postParent({ type: 'board-live', live: true });
          const nextDirty = canWriteRef.current && (message.dirty === true || unsentLocal);
          dirtyRef.current = nextDirty;
          postParent({ type: 'board-dirty', dirty: nextDirty });
          if (canWriteRef.current && unsentLocal) {
            localEditedBeforeReadyRef.current = false;
            flushCollab(true);
          }
        } else if (canWriteRef.current) {
          setDirty(true);
        }
      }
      if (message.type === 'appState' && message.appState) {
        const clean = pickAppState(message.appState);
        if (Object.keys(clean).length > 0) {
          beginApply();
          const nextAppState = { ...pickAppState(api.getAppState()), ...clean };
          const nextAppStateSig = JSON.stringify(nextAppState);
          lastAppStateRef.current = nextAppStateSig;
          sentAppStateRef.current = nextAppStateSig;
          api.updateScene({
            appState: clean,
            captureUpdate: CaptureUpdateAction.NEVER,
          });
          endApplyNextFrame();
          if (canWriteRef.current) setDirty(true);
        }
      }
      if (message.type === 'files' && message.files) {
        beginApply();
        absorbFiles(message.files);
        endApplyNextFrame();
        if (canWriteRef.current) setDirty(true);
      }
      if (message.type === 'pointer' && message.userId && message.pointer) {
        collabRef.current.set(String(message.userId), {
          username: message.name,
          pointer: message.pointer,
          button: message.button,
          color: colorFor(message.userId),
        });
        api.updateScene({ collaborators: collabRef.current });
      }
      if (message.type === 'presence') {
        const ids = new Set((message.users ?? []).map((user) => String(user.userId)));
        for (const id of collabRef.current.keys()) {
          if (!ids.has(id)) collabRef.current.delete(id);
        }
        api.updateScene({ collaborators: collabRef.current });
      }
      if (message.type === 'save_ack') {
        if (pendingSaveRef.current === message.requestId) {
          pendingSaveRef.current = null;
        }
        if (message.ok === true) {
          localEditedBeforeReadyRef.current = false;
          if (message.dirty !== true) {
            localAppStateDirtyRef.current = false;
          }
          setDirty(message.dirty === true);
        } else if (message.error === 'token_expired') {
          postParent({ type: 'board-token-expired' });
          postParent({
            type: 'board-save-result',
            requestId: message.requestId || '',
            fallback: true,
            scene: snapshotScene(),
          });
          return;
        }
        postParent({
          type: 'board-save-result',
          requestId: message.requestId || '',
          ok: message.ok === true,
          error: message.error || undefined,
        });
      }
      if (message.type === 'saved') {
        localEditedBeforeReadyRef.current = false;
        localAppStateDirtyRef.current = false;
        setDirty(false);
      }
      if (message.type === 'error') {
        if (message.error === 'token_expired') {
          waitingTokenRef.current = true;
          postParent({ type: 'board-live', live: false });
          if (pendingSaveRef.current) {
            const requestId = pendingSaveRef.current;
            pendingSaveRef.current = null;
            postParent({
              type: 'board-save-result',
              requestId,
              fallback: true,
              scene: snapshotScene(),
            });
          }
          postParent({ type: 'board-token-expired' });
          ws.close();
          return;
        }
        const revoked =
          message.error === 'access_denied' ||
          message.error === 'write_revoked' ||
          message.error === 'room_closed';
        deniedRef.current = revoked;
        postParent({ type: 'board-live', live: false });
        if (pendingSaveRef.current) {
          const requestId = pendingSaveRef.current;
          pendingSaveRef.current = null;
          postParent({
            type: 'board-save-result',
            requestId,
            ok: false,
            error: revoked ? 'access_denied' : 'save_failed',
          });
        }
        if (revoked) postParent({ type: 'board-revoked', error: message.error });
        ws.close();
      }
    };
    ws.onclose = () => {
      if (wsRef.current !== ws) return;
      postParent({ type: 'board-live', live: false });
      if (pendingSaveRef.current) {
        const requestId = pendingSaveRef.current;
        pendingSaveRef.current = null;
        postParent({
          type: 'board-save-result',
          requestId,
          fallback: true,
          scene: snapshotScene(),
        });
      }
      if (!closedRef.current && !deniedRef.current) {
        const delay = waitingTokenRef.current ? 10_000 : 3000;
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null;
          connect();
        }, delay);
      }
    };
  };

  const connectRef = useRef(connect);
  connectRef.current = connect;

  const handleExcalidrawAPI = useCallback((api) => {
    if (apiRef.current === api) return;
    apiRef.current = api;
    const elements = api.getSceneElementsIncludingDeleted();
    const files = asFiles(api.getFiles());
    const appStateSig = appStateSignature(api.getAppState());
    lastVersionRef.current = getSceneVersion(elements);
    lastFilesRef.current = filesSignature(files);
    lastAppStateRef.current = appStateSig;
    sentAppStateRef.current = appStateSig;
    rememberElementVersions(elements, sentVersionsRef.current);
    rememberFileSizes(files, sentFileSizesRef.current);
    connectRef.current();
  }, []);

  useEffect(() => {
    closedRef.current = false;
    const onMessage = (event) => {
      if (event.source !== window.parent) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'board-request-save') {
        requestSaveRef.current(typeof data.requestId === 'string' ? data.requestId : '');
      }
      if (data.type === 'board-token' && typeof data.token === 'string' && data.token !== '') {
        tokenRef.current = data.token;
        waitingTokenRef.current = false;
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'auth', token: data.token }));
        } else if (!closedRef.current && !deniedRef.current) {
          connectRef.current();
        }
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      closedRef.current = true;
      window.removeEventListener('message', onMessage);
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      wsRef.current?.close();
    };
  }, []);

  return (
    <Excalidraw
      aiEnabled={false}
      excalidrawAPI={handleExcalidrawAPI}
      initialData={initialData}
      isCollaborating
      langCode="ru-RU"
      theme={theme}
      viewModeEnabled={!canWrite}
      onChange={publishScene}
      onPointerUpdate={(payload) => {
        if (!canWriteRef.current) return;
        const now = Date.now();
        if (now - pointerAtRef.current < 50) return;
        pointerAtRef.current = now;
        const ws = wsRef.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify({ type: 'pointer', pointer: payload.pointer, button: payload.button }));
      }}
    />
  );
}

function App() {
  const [session, setSession] = useState(null);
  const [theme, setTheme] = useState('light');

  useEffect(() => {
    const onMessage = (event) => {
      if (event.source !== window.parent) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'board-open' && data.config?.groupId && data.config?.fileId && data.config.token) {
        setSession(data.config);
        if (data.config.theme === 'dark' || data.config.theme === 'light') setTheme(data.config.theme);
      }
      if (data.type === 'board-theme' && (data.theme === 'dark' || data.theme === 'light')) setTheme(data.theme);
    };
    window.addEventListener('message', onMessage);
    postParent({ type: 'board-ready' });
    return () => window.removeEventListener('message', onMessage);
  }, []);

  if (!session) return null;
  return <Canvas key={`${session.groupId}:${session.fileId}`} session={session} theme={theme} />;
}

createRoot(document.getElementById('root')).render(<App />);
