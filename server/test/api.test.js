import request from 'supertest';
import { ops } from '@boardcollab/shared';
import { startServer, registerUser, createRoom } from './helpers.js';

let srv;
beforeAll(async () => {
  srv = await startServer();
});
afterAll(() => srv.close());

const auth = (t) => ({ Authorization: `Bearer ${t}` });

describe('auth', () => {
  test('register returns a JWT and the user', async () => {
    const res = await request(srv.app)
      .post('/api/auth/register')
      .send({ name: 'Ada', email: 'ada@example.com', password: 'longpassword' });
    expect(res.status).toBe(201);
    expect(res.body.token).toEqual(expect.any(String));
    expect(res.body.user).toMatchObject({ name: 'Ada', email: 'ada@example.com' });
    expect(res.body.user.passwordHash).toBeUndefined();
  });

  test('duplicate email is rejected', async () => {
    const body = { name: 'Bob', email: 'bob@example.com', password: 'longpassword' };
    await request(srv.app).post('/api/auth/register').send(body).expect(201);
    await request(srv.app).post('/api/auth/register').send(body).expect(409);
  });

  test('validation errors', async () => {
    const res = await request(srv.app).post('/api/auth/register').send({ name: '', email: 'nope', password: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.details.length).toBeGreaterThan(0);
    await request(srv.app).post('/api/auth/register').set('Content-Type', 'application/json').send('{bad').expect(400);
  });

  test('login with correct and wrong password', async () => {
    await request(srv.app).post('/api/auth/register').send({ name: 'Cy', email: 'cy@example.com', password: 'longpassword' });
    const ok = await request(srv.app).post('/api/auth/login').send({ email: 'CY@example.com', password: 'longpassword' });
    expect(ok.status).toBe(200);
    expect(ok.body.token).toBeTruthy();
    await request(srv.app).post('/api/auth/login').send({ email: 'cy@example.com', password: 'wrong-password' }).expect(401);
    await request(srv.app).post('/api/auth/login').send({ email: 'ghost@example.com', password: 'whatever1' }).expect(401);
  });

  test('me requires a valid token; logout revokes it', async () => {
    const { token } = await registerUser(srv.app);
    await request(srv.app).get('/api/auth/me').expect(401);
    await request(srv.app).get('/api/auth/me').set(auth('garbage')).expect(401);
    await request(srv.app).get('/api/auth/me').set(auth(token)).expect(200);
    await request(srv.app).post('/api/auth/logout').set(auth(token)).expect(204);
    await request(srv.app).get('/api/auth/me').set(auth(token)).expect(401);
  });
});

describe('rooms', () => {
  let owner;
  let other;
  beforeAll(async () => {
    owner = await registerUser(srv.app, 'owner');
    other = await registerUser(srv.app, 'other');
  });

  test('create + list public room', async () => {
    const room = await createRoom(srv.app, owner.token, { name: 'Sprint retro' });
    expect(room).toMatchObject({ name: 'Sprint retro', isPrivate: false, memberCount: 1 });
    expect(room.accessCode).toBeNull();
    const list = await request(srv.app).get('/api/rooms').set(auth(other.token)).expect(200);
    expect(list.body.rooms.map((r) => r.roomId)).toContain(room.roomId);
  });

  test('private rooms need the access code, which only the owner sees', async () => {
    const room = await createRoom(srv.app, owner.token, { name: 'Secret', isPrivate: true });
    expect(room.accessCode).toMatch(/^[0-9a-f]{8}$/);

    const list = await request(srv.app).get('/api/rooms').set(auth(other.token));
    expect(list.body.rooms.map((r) => r.roomId)).not.toContain(room.roomId);

    await request(srv.app).get(`/api/rooms/${room.roomId}`).set(auth(other.token)).expect(403);
    await request(srv.app).get(`/api/rooms/${room.roomId}?code=wrong`).set(auth(other.token)).expect(403);
    const joined = await request(srv.app)
      .get(`/api/rooms/${room.roomId}?code=${room.accessCode}`)
      .set(auth(other.token))
      .expect(200);
    expect(joined.body.room.accessCode).toBeUndefined();
    expect(joined.body.rev).toBe(0);
    expect(joined.body.elements).toEqual({});
    // now a member: no code needed, and the room is listed for them
    await request(srv.app).get(`/api/rooms/${room.roomId}`).set(auth(other.token)).expect(200);
    const list2 = await request(srv.app).get('/api/rooms').set(auth(other.token));
    expect(list2.body.rooms.map((r) => r.roomId)).toContain(room.roomId);
  });

  test('room validation and 404s', async () => {
    await request(srv.app).post('/api/rooms').set(auth(owner.token)).send({ name: '' }).expect(400);
    await request(srv.app).get('/api/rooms/doesnotexist').set(auth(owner.token)).expect(404);
    await request(srv.app).get('/api/rooms/bad%20id!').set(auth(owner.token)).expect(400);
    await request(srv.app).get('/api/nothing').expect(404);
  });

  test('export SVG and PNG of the live board', async () => {
    const room = await createRoom(srv.app, owner.token, { name: 'Export me' });
    await srv.roomService.ensureLoaded(room.roomId);
    await srv.roomService.submitOp({
      roomId: room.roomId,
      userId: owner.user.id,
      opId: 'x1',
      baseRev: 0,
      op: [
        ...ops.add({ id: 'r1', type: 'rect', x: 10, y: 10, width: 100, height: 50, stroke: '#ff0000', fill: '#00ff00', z: 1 }),
        ...ops.add({ id: 't1', type: 'text', x: 10, y: 80, text: 'Hi <there>', fontSize: 20, z: 2 }),
        ...ops.add({ id: 's1', type: 'stroke', x: 0, y: 0, points: [0, 0, 50, 50, 80, 20], z: 3 }),
        ...ops.add({ id: 'e1', type: 'ellipse', x: 150, y: 10, width: 60, height: 40, z: 4 }),
      ],
    });
    const svg = await request(srv.app)
      .post(`/api/rooms/${room.roomId}/export`)
      .set(auth(owner.token))
      .send({ format: 'svg' })
      .buffer(true)
      .parse((res, cb) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => cb(null, d));
      })
      .expect(200);
    expect(svg.headers['content-type']).toMatch(/svg/);
    expect(svg.body).toContain('<rect');
    expect(svg.body).toContain('Hi &lt;there&gt;');
    expect(svg.body).toContain('<ellipse');
    expect(svg.body).toContain('<path');

    const png = await request(srv.app)
      .post(`/api/rooms/${room.roomId}/export`)
      .set(auth(owner.token))
      .send({ format: 'png', scale: 2 })
      .buffer(true)
      .expect(200);
    expect(png.headers['content-type']).toBe('image/png');
    expect(png.body.subarray(1, 4).toString()).toBe('PNG');

    await request(srv.app).post(`/api/rooms/${room.roomId}/export`).set(auth(owner.token)).send({ format: 'gif' }).expect(400);
  });

  test('health endpoint', async () => {
    const res = await request(srv.app).get('/api/health').expect(200);
    expect(res.body).toMatchObject({ ok: true, store: 'memory', storeOk: true, persistence: 'memory' });
  });
});
