import mongoose from 'mongoose';

const { Schema } = mongoose;

const UserSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 60 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
  },
  { timestamps: true }
);

// Element sub-document. Follows the assignment's { type, data, timestamp }
// shape plus a stable client-generated `id` used for OT paths.
const ElementSchema = new Schema(
  {
    id: { type: String, required: true },
    type: { type: String, required: true },
    data: { type: Object, default: {} },
    timestamp: { type: Date, default: Date.now },
  },
  // `id` is our own path, so disable Mongoose's default `id` virtual
  { _id: false, id: false }
);

// Sessions collection — one document per room, sharded by roomId.
//   sh.shardCollection("boardcollab.sessions", { roomId: "hashed" })
// A hashed shard key spreads rooms evenly; every hot-path query is targeted
// by roomId so it routes to exactly one shard.
const SessionSchema = new Schema({
  roomId: { type: String, required: true, unique: true },
  name: { type: String, required: true, trim: true, maxlength: 80 },
  owner: { type: Schema.Types.ObjectId, ref: 'User' },
  isPrivate: { type: Boolean, default: false },
  accessCode: { type: String, default: null },
  elements: { type: [ElementSchema], default: [] }, // strokes / shapes
  users: [{ userId: Schema.Types.ObjectId, joinedAt: Date, _id: false }],
  rev: { type: Number, default: 0 }, // OT revision persisted with the elements
  syncNonce: { type: String, default: null }, // marks writes made by the app (change streams)
  lastUpdated: { type: Date, default: Date.now },
});
SessionSchema.index({ isPrivate: 1, lastUpdated: -1 });
SessionSchema.index({ 'users.userId': 1 });

export const User = mongoose.models.User || mongoose.model('User', UserSchema);
export const Session = mongoose.models.Session || mongoose.model('Session', SessionSchema);
