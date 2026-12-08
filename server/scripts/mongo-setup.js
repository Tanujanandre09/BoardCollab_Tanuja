// mongosh script: indexes + sharding for a sharded cluster (mongos).
//   mongosh "mongodb://mongos:27017/boardcollab" server/scripts/mongo-setup.js
const db2 = db.getSiblingDB('boardcollab');
db2.sessions.createIndex({ roomId: 1 }, { unique: true });
db2.sessions.createIndex({ isPrivate: 1, lastUpdated: -1 });
db2.sessions.createIndex({ 'users.userId': 1 });
db2.users.createIndex({ email: 1 }, { unique: true });
if (db.adminCommand({ isdbgrid: 1 }).isdbgrid) {
  sh.enableSharding('boardcollab');
  // Hashed roomId: rooms spread evenly; every hot-path query is targeted by roomId.
  sh.shardCollection('boardcollab.sessions', { roomId: 'hashed' });
  print('sessions sharded on { roomId: hashed }');
} else {
  print('not connected to mongos: indexes created, sharding skipped');
}
