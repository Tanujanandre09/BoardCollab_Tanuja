// MongoDB change stream: notices edits to a session that did NOT come from
// BoardCollab's own flusher (admin scripts, migrations, a restore) and pushes
// them to connected clients. App writes always set a fresh `syncNonce`, so any
// update without one is external.

import { Session } from '../db/models.js';

export function isExternalChange(change) {
  if (!['update', 'replace'].includes(change.operationType)) return false;
  if (change.operationType === 'replace') return true;
  const fields = change.updateDescription?.updatedFields || {};
  return !Object.prototype.hasOwnProperty.call(fields, 'syncNonce');
}

export function watchExternalChanges({ roomService, io, logger }) {
  let stream;
  try {
    stream = Session.watch([{ $match: { operationType: { $in: ['update', 'replace'] } } }], {
      fullDocument: 'updateLookup',
    });
  } catch (e) {
    logger?.warn('change streams unavailable', { error: e.message });
    return null;
  }
  stream.on('change', async (change) => {
    if (!isExternalChange(change)) return;
    const roomId = change.fullDocument?.roomId;
    if (!roomId) return;
    try {
      const meta = await roomService.reloadFromDatabase(roomId);
      if (meta) {
        logger?.info('external change applied', { roomId });
        io.to(roomId).emit('resync', { reason: 'external-update' });
      }
    } catch (e) {
      logger?.error('change stream reload failed', { roomId, error: e.message });
    }
  });
  stream.on('error', (e) => logger?.warn('change stream error', { error: e.message }));
  return stream;
}
