import assert from 'node:assert/strict';
import test from 'node:test';

import { classify } from './server.mjs';

test('health and api.js, with and without the nginx prefix', () => {
  assert.deepEqual(classify('/'), { type: 'health' });
  assert.deepEqual(classify('/excalidraw'), { type: 'health' });
  assert.deepEqual(classify('/api.js'), { type: 'api' });
  assert.deepEqual(classify('/excalidraw/api.js'), { type: 'api' });
});

test('editor without a slash redirects, assets stay under the page', () => {
  assert.deepEqual(classify('/editor'), { type: 'redirect' });
  assert.deepEqual(classify('/excalidraw/editor'), { type: 'redirect' });
  assert.deepEqual(classify('/editor/'), { type: 'file', rel: 'index.html' });
  assert.deepEqual(classify('/editor/assets/index.js'), {
    type: 'file',
    rel: 'assets/index.js',
  });
  assert.deepEqual(classify('/excalidraw/editor/assets/index.js'), {
    type: 'file',
    rel: 'assets/index.js',
  });
});

test('paths that leave the editor directory are missing', () => {
  assert.deepEqual(classify('/editor/../server.mjs'), { type: 'missing' });
  assert.deepEqual(classify('/secret'), { type: 'missing' });
});

test('revoke is a file-group file route with and without the nginx prefix', () => {
  assert.deepEqual(classify('/file-groups/4/files/19/revoke'), {
    type: 'revoke',
    groupId: 4,
    fileId: 19,
  });
  assert.deepEqual(classify('/excalidraw/file-groups/4/files/19/revoke'), {
    type: 'revoke',
    groupId: 4,
    fileId: 19,
  });
});

test('retired board routes are missing', () => {
  for (const pathname of [
    '/boards/4/revoke',
    '/excalidraw/boards/4/revoke',
    '/board-relay',
    '/board-relay/api.js',
    '/board-relay/editor',
  ]) {
    assert.deepEqual(classify(pathname), { type: 'missing' });
  }
});
