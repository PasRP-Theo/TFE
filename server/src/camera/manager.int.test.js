import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sentys-test-'));
process.env.HLS_DIR = path.join(tmp, 'hls');
process.env.RECORDINGS_DIR = path.join(tmp, 'recordings');

const spawned = [];
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal()),
  spawn: vi.fn((bin, args) => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.killed = false;
    proc.kill = vi.fn(() => { proc.killed = true; setImmediate(() => { proc.emit('exit', null); proc.emit('close', null); }); });
    proc.kind = String(args[0]).endsWith('motion_detector.py') ? 'ia' : 'ffmpeg';
    spawned.push(proc);
    return proc;
  }),
}));
vi.mock('../db/index.js', async () => ({ pool: (await import('../../test/db.js')).testDb.pool }));

const { testDb } = await import('../../test/db.js');
const { startCamera, startLiveStream, stopHlsStream, stopCamera, stopAllCameras, getState } = await import('./manager.js');

const camera = { id: 7, name: 'Entrée', rtsp_url: 'rtsp://192.168.0.21:554/stream1' };
const alive = kind => spawned.filter(p => p.kind === kind && !p.killed).length;

beforeEach(async () => { await testDb.reset(); spawned.length = 0; });
afterEach(() => stopAllCameras());
afterAll(async () => { await testDb.close(); rmSync(tmp, { recursive: true, force: true }); });

describe('détection permanente', () => {
  it('caméra IP : le détecteur tourne en veille, pendant et après le live, en un seul exemplaire', async () => {
    await startCamera(camera);
    expect(alive('ia')).toBe(1);
    expect(await startLiveStream(camera)).toBe(true);
    expect([alive('ia'), alive('ffmpeg')]).toEqual([1, 1]);
    stopHlsStream(7); // plus de spectateur
    expect([alive('ia'), alive('ffmpeg')]).toEqual([1, 0]);
  });

  it('caméra d\'un Pi : détecteur seulement pendant le live', async () => {
    await testDb.pool.query(
      `INSERT INTO camera_nodes (device_id, name, host, stream_url) VALUES ('pi', 'Pi', '192.168.0.21', $1)`, [camera.rtsp_url]);
    await startCamera(camera);
    expect(alive('ia')).toBe(0);
    await startLiveStream(camera);
    expect(alive('ia')).toBe(1);
    stopHlsStream(7);
    expect(alive('ia')).toBe(0);
  });
});

describe('STOP / START', () => {
  it('STOP coupe tout, START relance le flux', async () => {
    await startCamera(camera);
    await startLiveStream(camera);
    stopCamera(7);
    expect([alive('ia'), alive('ffmpeg')]).toEqual([0, 0]);
    expect(await startLiveStream(camera)).toBe(true);
    expect(getState(7).status).toBe('running');
  });

  it('refuse une adresse qui n\'est pas un flux réseau', async () => {
    expect(await startLiveStream({ ...camera, rtsp_url: 'file:///etc/passwd' })).toBe(false);
    expect(spawned).toHaveLength(0);
  });
});
