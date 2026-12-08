// Write-behind persistence. Ops are committed to the realtime store (memory or
// Redis) immediately; MongoDB receives coalesced batches every
// `intervalMs` or as soon as a room accumulates `batchSize` dirty elements.
// Coalescing means 50 drags of the same square cost one sub-document write,
// which is what removes write contention on hot rooms.

export class Flusher {
  constructor({ store, repos, logger, intervalMs = 5000, batchSize = 100 }) {
    this.store = store;
    this.repos = repos;
    this.logger = logger;
    this.intervalMs = intervalMs;
    this.batchSize = batchSize;
    this.timer = null;
    this.inProgress = new Map();
    this.stats = { flushes: 0, elementsWritten: 0, errors: 0 };
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.flushAll().catch((e) => this.logger?.error('flush failed', { error: e.message }));
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = null;
    await this.flushAll();
  }

  /** Called after every commit with the room's current dirty-set size. */
  notify(roomId, dirtyCount) {
    if (dirtyCount >= this.batchSize && !this.inProgress.has(roomId)) {
      this.flushRoom(roomId).catch((e) => this.logger?.error('flush failed', { roomId, error: e.message }));
    }
  }

  async flushAll() {
    const rooms = await this.store.dirtyRooms();
    await Promise.all(rooms.map((r) => this.flushRoom(r)));
  }

  flushRoom(roomId) {
    if (this.inProgress.has(roomId)) return this.inProgress.get(roomId);
    const p = this.store
      .withFlushLock(roomId, async () => {
        const ids = await this.store.popDirty(roomId);
        if (!ids.length) return 0;
        // Read rev before elements: the persisted rev never claims more than
        // the elements contain (anything newer is re-marked dirty by commit).
        const { rev } = await this.store.getMeta(roomId);
        const current = await this.store.getElements(roomId, ids);
        const upserts = ids.filter((id) => current[id]).map((id) => current[id]);
        const deletes = ids.filter((id) => !current[id]);
        try {
          await this.repos.sessions.applyElementChanges(roomId, { upserts, deletes, rev });
          this.stats.flushes++;
          this.stats.elementsWritten += ids.length;
          return ids.length;
        } catch (e) {
          this.stats.errors++;
          await this.store.markDirty(roomId, ids); // retry on next tick
          throw e;
        }
      })
      .finally(() => this.inProgress.delete(roomId));
    this.inProgress.set(roomId, p);
    return p;
  }
}
