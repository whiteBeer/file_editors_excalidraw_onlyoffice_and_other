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

test('revoke is a board route with and without the nginx prefix', () => {
  assert.deepEqual(classify('/boards/4/revoke'), { type: 'revoke', boardId: 4 });
  assert.deepEqual(classify('/excalidraw/boards/4/revoke'), { type: 'revoke', boardId: 4 });
});

test('retired board-relay routes are missing', () => {
  for (const suffix of ['', '/api.js', '/editor', '/editor/assets/index.js', '/boards/15/revoke']) {
    assert.deepEqual(classify('/board-relay' + suffix), { type: 'missing' });
  }
});
