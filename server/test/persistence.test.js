import { jest } from '@jest/globals';
import { Flusher } from '../src/persistence/flusher.js';
import { isExternalChange } from '../src/persistence/changeStream.js';
import { MemoryStore } from '../src/store/memoryStore.js';
import { createMemoryRepos, buildFlushOps, toSubdoc, fromSubdoc } from '../src/db/repos.js';

async function setup({ batchSize = 3 } = {}) {
  const store = new MemoryStore();
  const repos = createMemoryRepos();
  await repos.sessions.create({ roomId: 'room1', name: 'r', owner: 'u', isPrivate: false });
  await store.loadRoom('room1', { rev: 0, elements: {} });
  const flusher = new Flusher({ store, repos, intervalMs: 20, batchSize });
  return { store, repos, flusher };
}

const commit = async (store, flusher, rev, upserts, deletes = []) => {
  const res = await store.commit('room1', { op: [] }, { upserts, deletes }, rev);
  flusher.notify('room1', res.dirtyCount);
  return res.rev;
};

describe('Flusher (batched Mongo writes)', () => {
  test('coalesces many updates of one element into one write', async () => {
    const { store, repos, flusher } = await setup({ batchSize: 100 });
    const spy = jest.spyOn(repos.sessions, 'applyElementChanges');
    let rev = 0;
    for (let i = 0; i < 50; i++) rev = await commit(store, flusher, rev, { sq: { id: 'sq', type: 'rect', x: i } });
    expect(spy).not.toHaveBeenCalled(); // below the batch size: wait for the timer
    await flusher.flushAll();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1].upserts).toEqual([{ id: 'sq', type: 'rect', x: 49 }]);
    expect((await repos.sessions.loadElements('room1')).rev).toBe(50);
  });

  test('flushes immediately when the batch size is reached', async () => {
    const { store, repos, flusher } = await setup({ batchSize: 3 });
    const spy = jest.spyOn(repos.sessions, 'applyElementChanges');
    let rev = 0;
    for (let i = 0; i < 3; i++) rev = await commit(store, flusher, rev, { [`e${i}`]: { id: `e${i}`, type: 'rect' } });
    await new Promise((r) => setTimeout(r, 20));
    expect(spy).toHaveBeenCalledTimes(1);
    rev = await commit(store, flusher, rev, {}, ['e0']);
    await flusher.flushAll();
    expect(spy.mock.calls[1][1]).toMatchObject({ upserts: [], deletes: ['e0'] });
    expect(Object.keys((await repos.sessions.loadElements('room1')).elements).sort()).toEqual(['e1', 'e2']);
  });

  test('interval timer flushes and a failed write is retried', async () => {
    const { store, repos, flusher } = await setup({ batchSize: 1000 });
    const orig = repos.sessions.applyElementChanges;
    let fail = true;
    repos.sessions.applyElementChanges = async (...a) => {
      if (fail) {
        fail = false;
        throw new Error('mongo down');
      }
      return orig(...a);
    };
    await commit(store, flusher, 0, { a: { id: 'a', type: 'rect' } });
    await expect(flusher.flushRoom('room1')).rejects.toThrow('mongo down');
    expect(flusher.stats.errors).toBe(1);
    flusher.start();
    await new Promise((r) => setTimeout(r, 80));
    await flusher.stop();
    expect((await repos.sessions.loadElements('room1')).elements).toHaveProperty('a');
  });
});

describe('Mongo flush batch', () => {
  test('pull changed ids, push new versions, stamp rev + syncNonce', () => {
    const batch = buildFlushOps('R', {
      upserts: [{ id: 'a', type: 'rect', x: 1 }],
      deletes: ['b'],
      rev: 7,
      syncNonce: 'n',
    });
    expect(batch).toHaveLength(3);
    expect(batch[0].updateOne.update.$pull.elements.id.$in).toEqual(['a', 'b']);
    expect(batch[1].updateOne.update.$push.elements.$each[0]).toMatchObject({ id: 'a', type: 'rect', data: { x: 1 } });
    expect(batch[2].updateOne.update.$set).toMatchObject({ rev: 7, syncNonce: 'n' });
    expect(buildFlushOps('R', { upserts: [], deletes: [], rev: 1, syncNonce: 'n' })).toHaveLength(1);
  });

  test('sub-document mapping round-trips', () => {
    const el = { id: 'x', type: 'stroke', x: 1, y: 2, points: [0, 0, 1, 1] };
    expect(fromSubdoc(toSubdoc(el))).toEqual(el);
  });
});

describe('change stream filter', () => {
  test('app writes (with syncNonce) are ignored, external edits are not', () => {
    expect(isExternalChange({ operationType: 'update', updateDescription: { updatedFields: { syncNonce: 'x', rev: 2 } } })).toBe(false);
    expect(isExternalChange({ operationType: 'update', updateDescription: { updatedFields: { name: 'renamed' } } })).toBe(true);
    expect(isExternalChange({ operationType: 'replace' })).toBe(true);
    expect(isExternalChange({ operationType: 'insert' })).toBe(false);
  });
});
