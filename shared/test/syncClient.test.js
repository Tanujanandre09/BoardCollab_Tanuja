import { jest } from '@jest/globals';
import { SyncClient, ops } from '../src/index.js';

function make(opts = {}) {
  const sent = [];
  const events = [];
  const resets = [];
  const applied = [];
  const c = new SyncClient({
    roomId: 'r',
    clientId: 'c',
    emit: (ev, payload, ack) => sent.push({ ev, payload, ack }),
    onApply: (op, meta) => applied.push({ op, meta }),
    onReset: (doc) => resets.push(doc),
    onEvent: (e) => events.push(e),
    gapTimeoutMs: 20,
    ackTimeoutMs: 20,
    ...opts,
  });
  return { c, sent, events, resets, applied };
}
const rect = (id) => ({ id, type: 'rect', x: 0, y: 0, width: 1, height: 1, z: 1 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('restore + join snapshot replays pending ops on top of the server state', () => {
  const { c, sent, resets } = make({ joinExtra: { code: 'abc' } });
  c.restore({ rev: 4, epoch: 'old', confirmed: { a: rect('a') }, pending: [{ kind: 'op', opId: 'p1', op: ops.add(rect('b')) }] });
  expect(Object.keys(resets[0])).toEqual(['a', 'b']);
  c.setConnected(true);
  c.join();
  expect(sent[0].payload).toMatchObject({ roomId: 'r', knownRev: 4, epoch: 'old', code: 'abc' });
  sent[0].ack({ mode: 'snapshot', rev: 10, epoch: 'new', elements: { z: rect('z') } });
  expect(Object.keys(resets.at(-1)).sort()).toEqual(['b', 'z']);
  expect(sent[1]).toMatchObject({ ev: 'op', payload: { baseRev: 10, opId: 'p1' } });
  expect(c.snapshot()).toMatchObject({ rev: 10, epoch: 'new', pending: [{ opId: 'p1' }] });
});

test('join error, rejected op rollback, noop undo, resync request', () => {
  const { c, sent, events, resets } = make();
  c.setConnected(true);
  c.join();
  sent[0].ack({ error: 'forbidden' });
  expect(events.at(-1)).toEqual({ type: 'join-error', error: 'forbidden' });
  c.join();
  sent[1].ack({ mode: 'snapshot', rev: 0, epoch: 'e', elements: {} });

  c.submit(ops.add(rect('x')));
  sent[2].ack({ error: 'invalid-op' });
  expect(events).toContainEqual(expect.objectContaining({ type: 'rejected', error: 'invalid-op' }));
  expect(resets.at(-1)).toEqual({});

  c.undo();
  expect(sent[3].ev).toBe('undo');
  sent[3].ack({ noop: true, reason: 'empty' });
  expect(events).toContainEqual(expect.objectContaining({ type: 'noop', reason: 'empty' }));

  c.submit(ops.add(rect('y')));
  sent[4].ack({ error: 'resync' });
  expect(sent[5].ev).toBe('join-room');
  expect(c.submit([])).toBeNull();
  c.dispose();
});

test('stale acks are ignored; disconnect resets in-flight state', () => {
  const { c, sent } = make();
  c.setConnected(true);
  c.join();
  sent[0].ack({ mode: 'snapshot', rev: 0, epoch: 'e', elements: {} });
  c.submit(ops.add(rect('a')));
  const staleAck = sent[1].ack;
  c.setConnected(false);
  expect(c.inflight).toBeNull();
  staleAck({ rev: 1, op: ops.add(rect('a')) });
  expect(c.rev).toBe(0);
  c.dispose();
});

test('missing revisions trigger a resync after the gap timeout', async () => {
  const { c, sent, events } = make();
  c.setConnected(true);
  c.join();
  sent[0].ack({ mode: 'snapshot', rev: 0, epoch: 'e', elements: {} });
  c.receive({ rev: 2, op: ops.add(rect('b')) }); // rev 1 never arrives
  c.receive({ rev: 2, op: ops.add(rect('b')) }); // duplicate is harmless
  await sleep(40);
  expect(events).toContainEqual({ type: 'gap', expected: 1 });
  expect(sent.at(-1).ev).toBe('join-room');
  c.dispose();
});

test('an unacknowledged op reports a stalled connection', async () => {
  const { c, sent, events } = make();
  c.setConnected(true);
  c.join();
  sent[0].ack({ mode: 'snapshot', rev: 0, epoch: 'e', elements: {} });
  c.submit(ops.add(rect('a')));
  await sleep(40);
  expect(events).toContainEqual(expect.objectContaining({ type: 'stalled' }));
  c.dispose();
});

test('catch-up ops after reconnect recognise our lost in-flight op', () => {
  const { c, sent, applied } = make();
  c.setConnected(true);
  c.join();
  sent[0].ack({ mode: 'snapshot', rev: 0, epoch: 'e', elements: {} });
  const opId = c.submit(ops.add(rect('mine')));
  c.setConnected(false); // ack lost
  c.setConnected(true);
  c.join();
  const joinMsg = sent.at(-1);
  expect(joinMsg.payload).toMatchObject({ knownRev: 0, epoch: 'e' });
  joinMsg.ack({ mode: 'ops', rev: 2, epoch: 'e', ops: [{ rev: 1, op: ops.add(rect('mine')), opId }, { rev: 2, op: ops.add(rect('theirs')), opId: 'x' }] });
  expect(c.pending).toHaveLength(0);
  expect(c.rev).toBe(2);
  expect(Object.keys(c.confirmed).sort()).toEqual(['mine', 'theirs']);
  expect(applied.filter((a) => a.meta.remote)).toHaveLength(1);
  c.dispose();
});

test('flush is a no-op when not connected', () => {
  const emit = jest.fn();
  const c = new SyncClient({ roomId: 'r', clientId: 'c', emit, onApply() {}, onReset() {} });
  c.submit(ops.add(rect('a')));
  expect(emit).not.toHaveBeenCalled();
  expect(c.pendingCount).toBe(1);
  c.dispose();
});
