import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { EventEmitter } from 'events';
import express from 'express';

// YOLO simulé : le processus Python « répond » une personne détectée à 91 %, sauf indication du test
const PERSON = { type: 'person', label: 'Personne', confidence: 0.91, analyzed: true };
const yolo = vi.hoisted(() => ({ answer: null }));
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal()),
  spawn: vi.fn(() => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = vi.fn();
    setImmediate(() => {
      proc.stdout.emit('data', `${JSON.stringify(yolo.answer)}\n`);
      proc.emit('close', 0);
    });
    return proc;
  }),
}));
vi.mock('../db/index.js', async () => ({ pool: (await import('../../test/db.js')).testDb.pool }));
vi.mock('./push.js', () => ({ broadcastPush: vi.fn(async () => ({ sent: 1, failed: 0 })) }));
vi.mock('../camera/manager.js', () => ({
  startCamera: vi.fn(), stopCamera: vi.fn(), startHlsStream: vi.fn(async () => {}), stopHlsStream: vi.fn(),
  getState: vi.fn(() => ({ status: 'stopped' })), triggerMotionRecording: vi.fn(), RECORDINGS_DIR: '.',
}));
vi.mock('../security/deviceAuth.js', () => ({
  requireDevice: () => (_req, _res, next) => next(),
  // en-tête de test : appareil authentifié par jeton, sinon annonce libre
  requireDeviceIfPaired: () => (req, _res, next) => {
    req.device = { deviceId: req.body.deviceId, unpaired: req.headers['x-test-paired'] !== '1' };
    next();
  },
  issueDeviceToken: vi.fn(), revokeDeviceToken: vi.fn(),
}));

const { testDb } = await import('../../test/db.js');
const { default: router, requestPiWake, recordNodeMotion } = await import('./cameraNodes.js');
const { broadcastPush } = await import('./push.js');
const { triggerMotionRecording, startHlsStream } = await import('../camera/manager.js');
const { pool } = testDb;

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/camera-nodes', router);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await testDb.reset();
  vi.clearAllMocks();
  yolo.answer = PERSON;
  await pool.query(
    `INSERT INTO camera_nodes (device_id, name, host, stream_url, location)
     VALUES ('pi-jardin', 'Pi jardin', '10.0.0.9', 'rtsp://10.0.0.9:8554/cam1', 'Jardin')`
  );
  await pool.query(`INSERT INTO cameras (id, name, rtsp_url) VALUES (3, 'Jardin', 'rtsp://10.0.0.9:8554/cam1')`);
});

afterAll(async () => {
  server?.close();
  await testDb.close();
});

const motion = (extra = {}) => fetch(`${base}/api/camera-nodes/motion`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ deviceId: 'pi-jardin', motion: true, ...extra }),
});
const poll = async (signal) => (await fetch(`${base}/api/camera-nodes/pi-jardin/${signal}`)).json();
const motionEvents = async () => (await pool.query('SELECT device_id FROM camera_node_motion_events')).rows;
const announce = (body, paired = false) => fetch(`${base}/api/camera-nodes/announce`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(paired ? { 'X-Test-Paired': '1' } : {}) },
  body: JSON.stringify({ deviceId: 'pi-jardin', name: 'Pi jardin', ...body }),
});
const moved = { host: '10.0.0.77', streamUrl: 'rtsp://10.0.0.77:8554/cam1' };
const cameraUrl = async () => (await pool.query('SELECT rtsp_url FROM cameras WHERE id = 3')).rows[0].rtsp_url;

describe('POST /api/camera-nodes/announce', () => {
  it('Pi authentifié qui change d\'adresse IP : sa caméra suit', async () => {
    expect((await announce(moved, true)).status).toBe(200);
    expect(await cameraUrl()).toBe(moved.streamUrl);
  });

  it('annonce sans jeton : la caméra n\'est pas détournée', async () => {
    expect((await announce(moved)).status).toBe(200);
    expect(await cameraUrl()).toBe('rtsp://10.0.0.9:8554/cam1');
  });

  it('refuse une adresse qui n\'est pas un flux du réseau local', async () => {
    for (const streamUrl of ['exec:sh', 'file:///etc/passwd', 'rtsp://example.com/x']) {
      expect((await announce({ host: '10.0.0.9', streamUrl })).status).toBe(400);
    }
  });
});

const alerts = async () => (await pool.query('SELECT alert_type, level, title, camera_id FROM alerts')).rows;

describe('POST /api/camera-nodes/motion (de bout en bout)', () => {
  it('armé : enregistrement, alerte critique « Personne » et UNE notification', async () => {
    expect((await motion()).status).toBe(200);
    await vi.waitFor(async () => expect(await alerts()).toHaveLength(1));
    expect((await alerts())[0]).toEqual({
      alert_type: 'motion_detected', level: 'critical', title: 'Personne (91%) — CAM 3 — Jardin', camera_id: 3,
    });
    await vi.waitFor(() => expect(broadcastPush).toHaveBeenCalledTimes(1));
    expect(broadcastPush).toHaveBeenCalledWith(expect.objectContaining({ body: 'Zone : Jardin' }));
    await vi.waitFor(() => expect(triggerMotionRecording).toHaveBeenCalledWith(3, 30), { timeout: 5000 });
  });

  it('mouvements répétés : une seule alerte et une seule notification (cooldown)', async () => {
    await motion();
    await vi.waitFor(async () => expect(await alerts()).toHaveLength(1));
    await motion();
    await motion();
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(await alerts()).toHaveLength(1);
    expect(broadcastPush).toHaveBeenCalledTimes(1);
  });

  it('désarmé : badge mis à jour, mais ni enregistrement, ni alerte, ni notification', async () => {
    await pool.query('UPDATE app_settings SET surveillance_mode = false WHERE id = 1');
    const res = await motion();
    expect(await res.json()).toMatchObject({ ignored: true });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(await alerts()).toEqual([]);
    expect(broadcastPush).not.toHaveBeenCalled();
    const { rows } = await pool.query(`SELECT motion_detected FROM camera_nodes WHERE device_id = 'pi-jardin'`);
    expect(rows[0].motion_detected).toBe(true);
  });

  it('« motion » en texte « false » n\'est pas un mouvement', async () => {
    await fetch(`${base}/api/camera-nodes/motion`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'pi-jardin', motion: 'false' }),
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(await alerts()).toEqual([]);
  });
});

// laisse partir les enregistrements différés (3 s) des tests précédents
const flushRecordings = () => new Promise(resolve => setTimeout(resolve, 3200));

describe('mouvement non reconnu par l\'IA', () => {
  beforeAll(flushRecordings);

  it('gardé dans l\'historique et enregistré, sans alerte ni notification', async () => {
    yolo.answer = { type: 'motion', label: 'Mouvement détecté', confidence: 0, analyzed: true };
    expect((await motion({ reason: 'motion' })).status).toBe(200);
    await vi.waitFor(() => expect(triggerMotionRecording).toHaveBeenCalledWith(3, 30), { timeout: 5000 });
    expect(await motionEvents()).toHaveLength(1);
    expect(await alerts()).toEqual([]);
    expect(broadcastPush).not.toHaveBeenCalled();
  });

  it('IA en panne ou flux illisible : alerte quand même', async () => {
    yolo.answer = { type: 'motion', label: 'Mouvement détecté', confidence: 0, analyzed: false };
    await motion({ reason: 'motion' });
    await vi.waitFor(async () => expect(await alerts()).toHaveLength(1));
  });
});

describe('START depuis le site', () => {
  beforeAll(flushRecordings);

  const expectOnlyStream = async () => {
    expect(startHlsStream).toHaveBeenCalledWith(expect.objectContaining({ id: 3 }));
    await new Promise(resolve => setTimeout(resolve, 3300)); // l'enregistrement partirait après 3 s
    expect(triggerMotionRecording).not.toHaveBeenCalled();
    expect(await motionEvents()).toEqual([]);
    expect(await alerts()).toEqual([]);
  };

  it('agent à jour : flux démarré, sans mouvement, enregistrement ni alerte', async () => {
    expect((await motion({ reason: 'wake' })).status).toBe(200);
    await expectOnlyStream();
  });

  it('ancien agent (sans reason) : le réveil transmis est reconnu, une seule fois', async () => {
    requestPiWake('pi-jardin');
    expect(await poll('wake')).toEqual({ wake: true });
    await motion();
    await expectOnlyStream();
    await motion();
    expect(await motionEvents()).toHaveLength(1);
  }, 10000);

  it('fonctionne aussi surveillance désarmée', async () => {
    await pool.query('UPDATE app_settings SET surveillance_mode = false WHERE id = 1');
    await motion({ reason: 'wake' });
    expect(startHlsStream).toHaveBeenCalledTimes(1);
  });

  it('un vrai mouvement juste après un réveil reste un mouvement', async () => {
    requestPiWake('pi-jardin');
    await poll('wake');
    await motion({ reason: 'motion' });
    expect(await motionEvents()).toHaveLength(1);
  });
});

describe('GET /api/camera-nodes/:deviceId/sleep', () => {
  it('indique l\'âge du dernier mouvement vu', async () => {
    recordNodeMotion('pi-jardin');
    const body = await poll('sleep');
    expect(body.sleep).toBe(false);
    expect(body.motionAgeSeconds).toBeGreaterThanOrEqual(0);
    expect(body.motionAgeSeconds).toBeLessThan(5);
    const other = await fetch(`${base}/api/camera-nodes/pi-inconnu/sleep`);
    expect(await other.json()).toEqual({ sleep: false, motionAgeSeconds: null });
  });
});
