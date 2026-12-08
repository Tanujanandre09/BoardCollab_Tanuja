// Contract tests run against both store implementations. The Redis variant
// runs when TEST_REDIS_URL is set (CI / docker-compose); otherwise it is skipped.
import { Redis } from 'ioredis';
import { MemoryStore } from '../src/store/memoryStore.js';
import { RedisStore } from '../src/store/redisStore.js';
import { REDIS_URL } from './helpers.js';

const variants = [['memory', () => ({ store: new MemoryStore({ opLogSize: 3, undoDepth: 2 }), close: () => {} })]];
if (REDIS_URL) {
  variants.push([
    'redis',
    () => {
      const r = new Redis(REDIS_URL);
      const store = new RedisStore(r, { opLogSize: 3, undoDepth: 2, prefix: `t${Date.now()}${Math.random()}` });
      return { store, close: () => r.quit() };
    },
  ]);
}

describe.each(variants)('%s store', (_name, make) => {
  let store;
  let close;
  beforeEach(() => {
    ({ store, close } = make());
  });
  afterEach(() => close());

  test('load, commit, op log window, dirty tracking', async () => {
    expect(await store.isLoaded('r1')).toBe(false);
    await store.loadRoom('r1', { rev: 10, elements: { a: { id: 'a', x: 1 } } });
    expect(await store.isLoaded('r1')).toBe(true);
    const meta = await store.getMeta('r1');
    expect(meta.rev).toBe(10);

    let rev = 10;
    for (let i = 0; i < 4; i++) {
      const res = await store.commit('r1', { opId: `o${i}`, op: [] }, { upserts: { [`e${i}`]: { id: `e${i}` } }, deletes: i === 0 ? ['a'] : [] }, rev);
      rev = res.rev;
      expect(res.dirtyCount).toBe(i + 2);
    }
    expect(rev).toBe(14);
    expect(await store.getOpsSince('r1', 14)).toEqual([]);
    expect((await store.getOpsSince('r1', 12)).map((e) => e.rev)).toEqual([13, 14]);
    expect(await store.getOpsSince('r1', 10)).toBeNull(); // beyond window (size 3)
    expect(await store.getOpsSince('r1', 99)).toBeNull();

    expect(await store.countElements('r1')).toBe(4);
    expect(await store.getElements('r1', ['e1', 'missing'])).toEqual({ e1: { id: 'e1' } });
    expect(Object.keys(await store.getAllElements('r1')).sort()).toEqual(['e0', 'e1', 'e2', 'e3']);

    expect(await store.dirtyRooms()).toContain('r1');
    expect((await store.popDirty('r1')).sort()).toEqual(['a', 'e0', 'e1', 'e2', 'e3']);
    expect(await store.popDirty('r1')).toEqual([]);
    await store.markDirty('r1', ['e1']);
    expect(await store.popDirty('r1')).toEqual(['e1']);
  });

  test('replaceRoom bumps rev and epoch and drops the log', async () => {
    await store.loadRoom('r2', { rev: 1, elements: {} });
    const before = await store.getMeta('r2');
    const after = await store.replaceRoom('r2', { elements: { z: { id: 'z' } } });
    expect(after.rev).toBe(2);
    expect(after.epoch).not.toBe(before.epoch);
    expect(await store.getAllElements('r2')).toEqual({ z: { id: 'z' } });
  });

  test('undo stacks are per user and bounded', async () => {
    await store.pushStack('undo', 'r', 'u1', { n: 1 });
    await store.pushStack('undo', 'r', 'u1', { n: 2 });
    await store.pushStack('undo', 'r', 'u1', { n: 3 });
    await store.pushStack('undo', 'r', 'u2', { n: 9 });
    expect(await store.popStack('undo', 'r', 'u1')).toEqual({ n: 3 });
    expect(await store.popStack('undo', 'r', 'u1')).toEqual({ n: 2 });
    expect(await store.popStack('undo', 'r', 'u1')).toBeNull(); // depth 2
    await store.clearStack('undo', 'r', 'u2');
    expect(await store.popStack('undo', 'r', 'u2')).toBeNull();
  });

  test('sessions with TTL and revocation', async () => {
    await store.setSession('j1', { userId: 'u' }, 60);
    expect(await store.getSession('j1')).toEqual({ userId: 'u' });
    await store.deleteSession('j1');
    expect(await store.getSession('j1')).toBeNull();
    await store.setSession('j2', { userId: 'u' }, 1);
    await new Promise((r) => setTimeout(r, 1100));
    expect(await store.getSession('j2')).toBeNull();
  });

  test('room lock serialises critical sections', async () => {
    const order = [];
    const task = (i) =>
      store.withRoomLock('L', async () => {
        order.push(`start${i}`);
        await new Promise((r) => setTimeout(r, 5));
        order.push(`end${i}`);
      });
    await Promise.all([task(1), task(2), task(3)]);
    for (let i = 0; i < order.length; i += 2) expect(order[i].replace('start', '')).toBe(order[i + 1].replace('end', ''));
    expect(await store.ping()).toBe(true);
  });
});
