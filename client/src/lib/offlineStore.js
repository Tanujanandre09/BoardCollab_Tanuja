// Offline persistence (IndexedDB via idb-keyval). Stores the last confirmed
// document, its revision/epoch and the queue of unsent local ops per room, so
// a board survives a reload while offline and the queue is replayed through
// OT on reconnect. localStorage is used only as a fallback (5 MB limit).

import { get, set, del } from 'idb-keyval';

const key = (roomId) => `boardcollab.room.${roomId}`;

export async function saveRoomState(roomId, snapshot) {
  try {
    await set(key(roomId), snapshot);
  } catch {
    try {
      localStorage.setItem(key(roomId), JSON.stringify(snapshot));
    } catch {
      /* quota exceeded: best effort */
    }
  }
}

export async function loadRoomState(roomId) {
  try {
    const v = await get(key(roomId));
    if (v) return v;
  } catch {
    /* fall through */
  }
  try {
    const raw = localStorage.getItem(key(roomId));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function clearRoomState(roomId) {
  await del(key(roomId)).catch(() => {});
  try {
    localStorage.removeItem(key(roomId));
  } catch {
    /* ignore */
  }
}
