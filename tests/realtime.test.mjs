import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { openStream, publish } from '../dist/services/realtime.js';

test('replays missed events and unsubscribes when the client closes', () => {
  const response = new EventEmitter();
  const writes = [];
  response.writable = true;
  response.setHeader = () => {};
  response.write = (value) => { writes.push(value); return true; };
  response.end = () => { response.writable = false; };
  publish('conversations', 'updated', { id: 'before-connect' });
  const cleanup = openStream(response);
  try {
    assert.ok(writes.some((value) => value.includes('before-connect')));
    publish('conversations', 'updated', { id: 'after-connect' });
    assert.ok(writes.some((value) => value.includes('after-connect')));
    response.emit('close');
    publish('conversations', 'updated', { id: 'after-close' });
    assert.ok(!writes.some((value) => value.includes('after-close')));
  } finally { cleanup(); }
});
