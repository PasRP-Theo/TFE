import { Router } from 'express';
import { existsSync, mkdirSync, renameSync, unlinkSync } from 'fs';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import multer from 'multer';
import { pool } from '../db/index.js';
import { startCamera, stopCamera, startHlsStream, stopHlsStream, getState, triggerMotionRecording, RECORDINGS_DIR } from '../camera/manager.js';
import { isSurveillanceArmed } from '../alerts/service.js';
import { raiseAlert } from '../alerts/engine.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { getHostFromStreamUrl, maskStreamUrl, isAllowedStreamUrl } from '../utils/streamUtils.js';
import { requireDevice, requireDeviceIfPaired, issueDeviceToken, revokeDeviceToken } from '../security/deviceAuth.js';
import { lanOnly } from '../security/networkZone.js';
import { logAudit } from '../audit/log.js';
import { buildChildEnv } from '../utils/childEnv.js';
import { publicCameraFields } from '../camera/credentials.js';
import { go2rtcSource } from '../go2rtc/manager.js';

const MAX_DEVICE_UPLOAD_BYTES = Number(process.env.MAX_DEVICE_UPLOAD_MB || 200) * 1024 * 1024;
const deviceFromParam = req => String(req.params.deviceId || '').trim();
const deviceFromBody  = req => String(req.body?.deviceId || req.body?.device_id || '').trim();

// flags réveil/sommeil Pi
const streamWakeRequests  = new Map();
const streamSleepRequests = new Map();

export function requestPiWake(deviceId) {
  streamWakeRequests.set(String(deviceId), true);
}

export function requestPiSleep(deviceId) {
  streamSleepRequests.set(String(deviceId), true);
}

// réveils transmis au Pi : le démarrage qui suit vient d'un clic sur START, pas d'un mouvement.
// Nécessaire pour les agents antérieurs, qui n'envoient pas `reason`.
const WAKE_START_WINDOW_MS = 45_000;
const wakeDeliveredAt = new Map();

function isWakeStart(deviceId, reason) {
  const deliveredAt = wakeDeliveredAt.get(deviceId);
  wakeDeliveredAt.delete(deviceId);
  if (reason) return reason === 'wake';
  return deliveredAt !== undefined && Date.now() - deliveredAt < WAKE_START_WINDOW_MS;
}

// dernier mouvement vu par noeud (Pi ou IA) : le Pi garde son flux ouvert tant qu'il est récent.
// En mémoire : les dates en base n'ont pas de fuseau horaire.
const lastMotionSeen = new Map();

export function recordNodeMotion(deviceId) {
  lastMotionSeen.set(String(deviceId), Date.now());
}

// mouvement analysé par l'IA sans rien reconnaître : historique et enregistrement, mais pas d'alerte
const ALERT_UNRECOGNIZED_MOTION = process.env.ALERT_UNRECOGNIZED_MOTION === 'true';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT_CN = path.resolve(__dirname, '..', '..', '..');
const AI_SCRIPT = path.join(PROJECT_ROOT_CN, 'server', 'motion_detector.py');
const VENV_PYTHON = path.join(PROJECT_ROOT_CN, 'venv', 'bin', 'python');
const OFFLINE_RECORDINGS_DIR = path.join(PROJECT_ROOT_CN, 'recordings', 'offline');
mkdirSync(OFFLINE_RECORDINGS_DIR, { recursive: true });

const offlineStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, OFFLINE_RECORDINGS_DIR),
  // l'extension est imposée : un nom envoyé par l'appareil ne doit pas produire une page .html
  filename: (_req, file, cb) => {
    const stem = path.parse(String(file.originalname || '')).name.replace(/[^\w-]/g, '_').slice(0, 80);
    cb(null, `offline_sync_${Date.now()}${stem ? `_${stem}` : ''}.mp4`);
  },
});
const uploadOffline = multer({
  storage: offlineStorage,
  limits: { fileSize: MAX_DEVICE_UPLOAD_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (['video/mp4', 'video/quicktime', 'application/octet-stream'].includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Seuls les fichiers MP4 sont acceptés'));
    }
  },
});

function classifyNodeMotion(rtspUrl) {
  return new Promise((resolve) => {
    const pythonBin = os.platform() === 'win32' ? 'python' : (existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3');
    const child = spawn(pythonBin, [AI_SCRIPT, '--analyze'], {
      env: buildChildEnv({ RTSP_URL: rtspUrl }),
    });

    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill();
      console.warn('[CLASSIFY] Timeout YOLO après 60s — fallback motion');
      resolve({ type: 'motion', label: 'Mouvement détecté', confidence: 0 });
    }, 60000);

    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('close', () => {
      clearTimeout(timeout);
      if (stderr) console.warn('[CLASSIFY] stderr:', stderr.slice(0, 300).replace(/\/\/[^/@\s:]+:[^/@\s]+@/g, '//***:***@'));
      try {
        const lastLine = stdout.trim().split('\n').findLast(l => l.startsWith('{'));
        resolve(lastLine ? JSON.parse(lastLine) : { type: 'motion', label: 'Mouvement détecté', confidence: 0 });
      } catch {
        resolve({ type: 'motion', label: 'Mouvement détecté', confidence: 0 });
      }
    });
    child.on('error', (err) => {
      clearTimeout(timeout);
      console.error('[CLASSIFY] Erreur spawn Python:', err.message);
      resolve({ type: 'motion', label: 'Mouvement détecté', confidence: 0 });
    });
  });
}

const router = Router();
const MOTION_ACTIVE_WINDOW_SECONDS = Number(process.env.CAMERA_NODE_MOTION_WINDOW_SECONDS || 20);

function normalizeNodePayload(body = {}) {
  const streamUrl = String(body.streamUrl || body.rtsp_url || '').trim();
  const host = String(body.host || getHostFromStreamUrl(streamUrl) || '').trim();
  const deviceId = String(body.deviceId || body.device_id || host || '').trim();
  const name = String(body.name || body.hostname || body.deviceName || deviceId || 'Noeud camera Pi').trim();
  const location = String(body.location || '').trim();
  const model = String(body.model || 'Raspberry Pi Camera Node').trim();
  const source = String(body.source || 'pi-node').trim() || 'pi-node';

  if (!deviceId || !host || !isAllowedStreamUrl(streamUrl, { localOnly: true })) {
    return null;
  }

  return { deviceId, name, host, streamUrl, location, model, source };
}

function computeMotionActive(lastMotionAt) {
  if (!lastMotionAt) return false;
  const timestamp = new Date(lastMotionAt).getTime();
  if (!Number.isFinite(timestamp)) return false;
  return Date.now() - timestamp <= MOTION_ACTIVE_WINDOW_SECONDS * 1000;
}

function serializeNode(row, connectedHosts = new Set()) {
  return {
    ...row,
    stream_url: maskStreamUrl(row.stream_url),
    motionActive: computeMotionActive(row.last_motion_at),
    connected: 'connected' in row ? Boolean(row.connected) : connectedHosts.has(row.host),
  };
}

function serializeCamera(camera) {
  return {
    ...publicCameraFields(camera),
    rtsp_url: maskStreamUrl(camera.rtsp_url),
    ...getState(camera.id),
  };
}

async function upsertNode(payload) {
  const normalized = normalizeNodePayload(payload);
  if (!normalized) return null;

  const { rows } = await pool.query(
    `INSERT INTO camera_nodes (device_id, name, host, stream_url, location, model, source, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT (device_id) DO UPDATE SET
       name = EXCLUDED.name,
       host = EXCLUDED.host,
       stream_url = EXCLUDED.stream_url,
       location = EXCLUDED.location,
       model = EXCLUDED.model,
       source = EXCLUDED.source,
       last_seen_at = NOW()
     RETURNING *`,
    [normalized.deviceId, normalized.name, normalized.host, normalized.streamUrl, normalized.location, normalized.model, normalized.source]
  );

  return rows[0] || null;
}

/**
 * L'adresse IP d'un Pi change (DHCP) : la caméra associée suit, sinon ses mouvements ne
 * déclenchent plus ni flux ni enregistrement. Réservé aux appareils authentifiés par jeton :
 * une annonce libre ne doit pas pouvoir détourner une caméra.
 */
async function followNodeAddress(app, previousUrl, node) {
  if (!previousUrl || previousUrl === node.stream_url) return;
  const { rows } = await pool.query(
    'UPDATE cameras SET rtsp_url = $1 WHERE rtsp_url = $2 RETURNING *',
    [node.stream_url, previousUrl]
  );
  for (const camera of rows) {
    console.log(`[CAM ${camera.id}] Nouvelle adresse du noeud ${node.device_id} : ${maskStreamUrl(node.stream_url)}`);
    stopCamera(camera.id);
    if (camera.active && await isSurveillanceArmed()) await startCamera(camera);
    await app.get('go2rtc:register')?.(camera.id, go2rtcSource(camera));
  }
}

async function getConnectedHosts() {
  const { rows } = await pool.query('SELECT rtsp_url FROM cameras');
  return new Set(rows.map(row => getHostFromStreamUrl(row.rtsp_url)).filter(Boolean));
}

// liste
router.get('/', requireAuth, async (_req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT cn.id, cn.device_id, cn.name, cn.host, cn.stream_url, cn.location, cn.model,
              cn.source, cn.motion_detected, cn.last_motion_at, cn.last_seen_at, cn.created_at,
              (c.id IS NOT NULL) AS connected,
              EXISTS (SELECT 1 FROM device_tokens dt WHERE dt.device_id = cn.device_id AND dt.revoked_at IS NULL) AS paired
       FROM camera_nodes cn
       LEFT JOIN cameras c ON c.rtsp_url = cn.stream_url
       ORDER BY cn.last_seen_at DESC, cn.created_at DESC`
    );

    res.json({
      motionActiveWindowSeconds: MOTION_ACTIVE_WINDOW_SECONDS,
      nodes: rows.map(row => serializeNode(row)),
    });
  } catch (err) {
    console.error('[CAM NODE LIST]', err);
    res.status(500).json({ error: 'Erreur serveur lors de la lecture des noeuds camera' });
  }
});

// réveil
router.get('/:deviceId/wake', lanOnly, requireDevice({ getDeviceId: deviceFromParam }), (req, res) => {
  const deviceId = String(req.params.deviceId || '').trim();
  const wake = streamWakeRequests.get(deviceId) || false;
  if (wake) {
    streamWakeRequests.delete(deviceId);
    wakeDeliveredAt.set(deviceId, Date.now());
  }
  res.json({ wake });
});

// sommeil
router.get('/:deviceId/sleep', lanOnly, requireDevice({ getDeviceId: deviceFromParam }), (req, res) => {
  const deviceId = String(req.params.deviceId || '').trim();
  const sleep = streamSleepRequests.get(deviceId) || false;
  if (sleep) streamSleepRequests.delete(deviceId);
  const seenAt = lastMotionSeen.get(deviceId);
  res.json({ sleep, motionAgeSeconds: seenAt === undefined ? null : (Date.now() - seenAt) / 1000 });
});

// annonce Pi
router.post('/announce', lanOnly, requireDeviceIfPaired(req => normalizeNodePayload(req.body)?.deviceId || ''), async (req, res) => {
  const payload = normalizeNodePayload(req.body);
  if (!payload) {
    return res.status(400).json({ error: 'deviceId, host et streamUrl (rtsp:// ou http:// sur le réseau local) sont requis' });
  }

  try {
    const authenticated = Boolean(req.device?.deviceId) && !req.device.unpaired && !req.device.legacy;
    const { rows: known } = authenticated
      ? await pool.query('SELECT stream_url FROM camera_nodes WHERE device_id = $1', [payload.deviceId])
      : { rows: [] };
    const node = await upsertNode(payload);
    await followNodeAddress(req.app, known[0]?.stream_url, node)
      .catch(err => console.error('[CAM NODE ADDRESS]', err.message));
    const connectedHosts = await getConnectedHosts();
    res.status(200).json({
      message: 'Noeud camera enregistre',
      node: serializeNode(node, connectedHosts),
    });
  } catch (err) {
    console.error('[CAM NODE ANNOUNCE]', err);
    res.status(500).json({ error: 'Erreur serveur lors de l\'annonce du noeud camera' });
  }
});

// mouvement Pi
router.post('/motion', lanOnly, requireDevice({ getDeviceId: deviceFromBody }), async (req, res) => {
  const deviceId = String(req.body.deviceId || req.body.device_id || '').trim();
  const motion = req.body.motion === true || req.body.motion === 'true';
  const detectedAtInput = String(req.body.detectedAt || req.body.detected_at || '').trim();
  if (!deviceId) {
    return res.status(400).json({ error: 'deviceId requis' });
  }

  let detectedAt = new Date();
  if (detectedAtInput) {
    const parsed = new Date(detectedAtInput);
    if (!Number.isNaN(parsed.getTime())) detectedAt = parsed;
  }

  // START : on affiche le flux (même désarmé), sans mouvement, enregistrement ni alerte
  if (motion && isWakeStart(deviceId, String(req.body.reason || ''))) {
    try {
      const { rows } = await pool.query(
        'UPDATE camera_nodes SET last_seen_at = NOW() WHERE device_id = $1 RETURNING *',
        [deviceId]
      );
      if (!rows[0]) return res.status(404).json({ error: 'Noeud camera introuvable' });
      const { rows: camRows } = await pool.query('SELECT * FROM cameras WHERE rtsp_url = $1 LIMIT 1', [rows[0].stream_url]);
      if (camRows[0]) startHlsStream(camRows[0]).catch(err => console.error('[WAKE STREAM START]', err.message));
      else console.warn(`[WAKE] Aucune caméra liée à stream_url=${maskStreamUrl(rows[0].stream_url)}`);
      return res.json({ message: 'Flux démarré à la demande', node: serializeNode(rows[0], await getConnectedHosts()) });
    } catch (err) {
      console.error('[CAM NODE WAKE]', err);
      return res.status(500).json({ error: 'Erreur serveur lors du démarrage du flux' });
    }
  }

  try {
    const { rows } = await pool.query(
      `UPDATE camera_nodes
       SET motion_detected = $2,
           last_motion_at = CASE WHEN $2 THEN $3 ELSE last_motion_at END,
           last_seen_at = NOW()
       WHERE device_id = $1
       RETURNING *`,
      [deviceId, motion, detectedAt.toISOString()]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Noeud camera introuvable' });

    // système désarmé : le badge est mis à jour, mais ni enregistrement, ni alerte, ni push
    if (motion && !(await isSurveillanceArmed())) {
      return res.json({
        message: 'Surveillance désarmée — mouvement ignoré',
        ignored: true,
        node: serializeNode(rows[0], await getConnectedHosts()),
      });
    }

    if (motion) {
      recordNodeMotion(deviceId);
      await pool.query(
        `INSERT INTO camera_node_motion_events (device_id, motion, detected_at)
         VALUES ($1, $2, $3)`,
        [deviceId, true, detectedAt.toISOString()]
      );

      // stream + enregistrement
      pool.query('SELECT * FROM cameras WHERE rtsp_url = $1 LIMIT 1', [rows[0].stream_url])
        .then(({ rows: camRows }) => {
          if (!camRows[0]) {
            console.warn(`[MOTION RECORDING] Aucune caméra liée à stream_url=${maskStreamUrl(rows[0].stream_url)} — enregistrement ignoré`);
            return;
          }
          startHlsStream(camRows[0]).catch(err => console.error('[MOTION STREAM START]', err.message));
          setTimeout(() => triggerMotionRecording(camRows[0].id, 30), 3000);
        })
        .catch(err => console.error('[MOTION CAM LOOKUP]', err.message));
    } else {
      // arrêt stream
      pool.query('SELECT id FROM cameras WHERE rtsp_url = $1 LIMIT 1', [rows[0].stream_url])
        .then(({ rows: camRows }) => { if (camRows[0]) stopHlsStream(String(camRows[0].id)); })
        .catch(() => {});
    }

    // réponse immédiate
    const connectedHosts = await getConnectedHosts();
    res.json({
      message: motion ? 'Mouvement enregistre' : 'Mouvement acquitte',
      node: serializeNode(rows[0], connectedHosts),
    });

    // fond : YOLO + alerte
    if (motion) {
      const node = rows[0];
      setImmediate(async () => {
        let linkedCamera = null;
        try {
          const { rows: camRows } = await pool.query(
            'SELECT id, name FROM cameras WHERE rtsp_url = $1 LIMIT 1',
            [node.stream_url]
          );
          linkedCamera = camRows[0] || null;
        } catch { /* fallback sans caméra liée */ }

        const camId    = linkedCamera ? String(linkedCamera.id) : null;
        const camLabel = linkedCamera ? `CAM ${linkedCamera.id} — ${linkedCamera.name}` : node.name;

        let classification = { type: 'motion', label: 'Mouvement détecté', confidence: 0 };
        try {
          classification = await classifyNodeMotion(node.stream_url);
        } catch { /* fallback */ }

        // `analyzed` absent (IA en panne, flux illisible) : on alerte, par prudence.
        // Le détecteur continue de regarder le flux et alertera si quelqu'un apparaît ensuite.
        if (classification.type === 'motion' && classification.analyzed && !ALERT_UNRECOGNIZED_MOTION) {
          console.log(`[CLASSIFY] ${camLabel} : rien de reconnu, pas d'alerte`);
          return;
        }

        const confSuffix = classification.confidence > 0 ? ` (${Math.round(classification.confidence * 100)}%)` : '';
        const alertTitle   = `${classification.label}${confSuffix} — ${camLabel}`;
        const alertMessage = node.location
          ? `${classification.label} sur le flux de la caméra (Hôte: ${node.host}). Zone : ${node.location}.`
          : `${classification.label} sur le flux de la caméra (Hôte: ${node.host}).`;

        // même sujet que le détecteur IA (cam:N) : une seule alerte par caméra, quelle que soit la source
        await raiseAlert({
          type: 'motion_detected',
          subject: camId ? `cam:${camId}` : `node:${deviceId}`,
          sourceType: 'camera-node',
          sourceId: camId || deviceId,
          cameraId: camId ? Number(camId) : null,
          level: classification.type === 'person' ? 'critical' : 'warning',
          title: alertTitle,
          message: alertMessage,
          pushBody: node.location ? `Zone : ${node.location}` : classification.label,
          metadata: {
            deviceId,
            cameraId: camId,
            cameraName: linkedCamera?.name || null,
            host: node.host,
            location: node.location,
            detectedAt: detectedAt.toISOString(),
            detectionType: classification.type,
            confidence: classification.confidence,
          },
        }).catch(err => console.error('[ALERT MOTION]', err));
      });
    }
  } catch (err) {
    console.error('[CAM NODE MOTION]', err);
    res.status(500).json({ error: 'Erreur serveur lors de la mise a jour du mouvement' });
  }
});

// historique
router.get('/:deviceId/motion-history', requireAuth, async (req, res) => {
  const deviceId = String(req.params.deviceId || '').trim();
  if (!deviceId) return res.status(400).json({ error: 'deviceId requis' });

  try {
    const { rows } = await pool.query(
      `SELECT id, device_id, motion, detected_at, created_at, offline_recording, recording_path
       FROM camera_node_motion_events
       WHERE device_id = $1
       ORDER BY detected_at DESC
       LIMIT 50`,
      [deviceId]
    );
    res.json(rows);
  } catch (err) {
    console.error('[CAM NODE MOTION HISTORY]', err);
    res.status(500).json({ error: 'Erreur serveur lors de la lecture de l\'historique mouvement' });
  }
});

// connexion noeud→caméra
router.post('/:deviceId/connect', requireAuth, requireAdmin, async (req, res) => {
  const deviceId = String(req.params.deviceId || '').trim();
  if (!deviceId) return res.status(400).json({ error: 'deviceId requis' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: nodeRows } = await client.query('SELECT * FROM camera_nodes WHERE device_id = $1', [deviceId]);
    const node = nodeRows[0];
    if (!node) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Noeud camera introuvable' });
    }
    // noeud enregistré avant la validation des annonces
    if (!isAllowedStreamUrl(node.stream_url, { localOnly: true })) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Adresse de flux refusée pour ce noeud' });
    }

    const { rows: existingRows } = await client.query(
      'SELECT * FROM cameras WHERE rtsp_url = $1 LIMIT 1',
      [node.stream_url]
    );
    if (existingRows[0]) {
      await client.query('ROLLBACK');
      return res.json({ message: 'Camera deja connectee', alreadyConnected: true, camera: serializeCamera(existingRows[0]) });
    }

    const { rows } = await client.query(
      'INSERT INTO cameras (name, rtsp_url, location) VALUES ($1, $2, $3) RETURNING *',
      [node.name, node.stream_url, node.location || node.host]
    );
    await client.query('COMMIT');

    const camera = rows[0];
    await startCamera(camera).catch(err => console.error('[CAM NODE CONNECT START]', err));

    res.status(201).json({ message: 'Camera connectee', camera: serializeCamera(camera) });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[CAM NODE CONNECT]', err);
    res.status(500).json({ error: 'Erreur serveur lors de la connexion du noeud camera' });
  } finally {
    client.release();
  }
});

// upload hors ligne
router.post('/:deviceId/upload-recording', lanOnly, requireDevice({ getDeviceId: deviceFromParam }), uploadOffline.single('recording'), async (req, res) => {
  const deviceId = String(req.params.deviceId || '').trim();
  if (!deviceId || !req.file) return res.status(400).json({ error: 'deviceId et fichier requis' });
  if (req.file.size < 50 * 1024) {
    try { unlinkSync(req.file.path); } catch { /* ignore */ }
    return res.status(400).json({ error: 'Fichier trop petit — clip invalide' });
  }

  const detectedAtInput = String(req.body.detectedAt || '').trim();
  let detectedAt = new Date();
  if (detectedAtInput) {
    const parsed = new Date(detectedAtInput);
    if (!Number.isNaN(parsed.getTime())) detectedAt = parsed;
  }

  try {
    const { rows: nodeRows } = await pool.query('SELECT * FROM camera_nodes WHERE device_id = $1', [deviceId]);
    const node = nodeRows[0];
    if (!node) return res.status(404).json({ error: 'Noeud introuvable' });

    const { rows: camRows } = await pool.query('SELECT id, name FROM cameras WHERE rtsp_url = $1 LIMIT 1', [node.stream_url]);
    const linkedCam = camRows[0] || null;

    const offlineCamId    = linkedCam ? String(linkedCam.id) : null;
    const offlineCamLabel = linkedCam ? `CAM ${linkedCam.id} — ${linkedCam.name}` : node.name;

    // déplace → dossier caméra
    let finalFilename = req.file.filename;
    let recordingUrl  = `/recordings/offline/${req.file.filename}`;

    if (linkedCam) {
      const cameraId = linkedCam.id;
      const camDir   = path.join(RECORDINGS_DIR, String(cameraId));
      mkdirSync(camDir, { recursive: true });
      const newPath = path.join(camDir, req.file.filename);
      try {
        renameSync(req.file.path, newPath);
        recordingUrl = `/recordings/${cameraId}/${encodeURIComponent(req.file.filename)}`;
        console.log(`[UPLOAD RECORDING] Fichier déplacé vers ${newPath}`);
      } catch (err) {
        console.warn('[UPLOAD RECORDING] Rename échoué, fichier conservé dans offline:', err.message);
      }
    }

    // insertion
    await pool.query(
      `INSERT INTO camera_node_motion_events (device_id, motion, detected_at, offline_recording, recording_path)
       VALUES ($1, true, $2, true, $3)`,
      [deviceId, detectedAt.toISOString(), recordingUrl]
    );

    await raiseAlert({
      type: 'offline_recording',
      sourceType: 'camera-node',
      sourceId: offlineCamId || deviceId,
      cameraId: linkedCam ? Number(linkedCam.id) : null,
      title: `Enregistrement hors ligne — ${offlineCamLabel}`,
      message: node.location
        ? `Enregistrement local effectué pendant une déconnexion. Zone : ${node.location}. (${detectedAt.toLocaleString('fr-FR')})`
        : `Enregistrement local effectué pendant une déconnexion (${detectedAt.toLocaleString('fr-FR')}).`,
      metadata: {
        deviceId,
        cameraId: offlineCamId,
        cameraName: linkedCam?.name || null,
        host: node.host,
        location: node.location,
        detectedAt: detectedAt.toISOString(),
        recordingFile: finalFilename,
        recordingUrl,
      },
    }).catch(err => console.error('[ALERT OFFLINE RECORDING]', err));

    res.json({ message: 'Enregistrement reçu', filename: finalFilename, url: recordingUrl });
  } catch (err) {
    console.error('[UPLOAD RECORDING]', err);
    res.status(500).json({ error: 'Erreur serveur lors de la reception de l\'enregistrement' });
  }
});

// config lecture
router.get('/:deviceId/config', lanOnly, requireDevice({ getDeviceId: deviceFromParam }), async (req, res) => {
  const deviceId = String(req.params.deviceId || '').trim();
  if (!deviceId) return res.status(400).json({ error: 'deviceId requis' });
  try {
    const { rows } = await pool.query(
      `SELECT name, location, cfg_clip_duration, cfg_max_storage_mb, cfg_announce_interval, cfg_rtsp_port, cfg_rtsp_path
       FROM camera_nodes WHERE device_id = $1`,
      [deviceId]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Noeud introuvable' });
    const r = rows[0];
    res.json({
      name:             r.name,
      location:         r.location,
      clipDuration:     r.cfg_clip_duration,
      maxStorageMb:     r.cfg_max_storage_mb,
      announceInterval: r.cfg_announce_interval,
      rtspPort:         r.cfg_rtsp_port,
      rtspPath:         r.cfg_rtsp_path,
    });
  } catch (err) {
    console.error('[NODE CONFIG GET]', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// config modification
router.patch('/:deviceId/config', requireAuth, requireAdmin, async (req, res) => {
  const deviceId = String(req.params.deviceId || '').trim();
  if (!deviceId) return res.status(400).json({ error: 'deviceId requis' });

  const { name, location, clipDuration, maxStorageMb, announceInterval, rtspPort, rtspPath } = req.body;

  try {
    const { rows } = await pool.query(
      `UPDATE camera_nodes SET
         name                 = COALESCE($2, name),
         location             = COALESCE($3, location),
         cfg_clip_duration    = COALESCE($4, cfg_clip_duration),
         cfg_max_storage_mb   = COALESCE($5, cfg_max_storage_mb),
         cfg_announce_interval = COALESCE($6, cfg_announce_interval),
         cfg_rtsp_port        = COALESCE($7, cfg_rtsp_port),
         cfg_rtsp_path        = COALESCE($8, cfg_rtsp_path)
       WHERE device_id = $1
       RETURNING *`,
      [
        deviceId,
        name         != null ? String(name).trim()         : null,
        location     != null ? String(location).trim()     : null,
        clipDuration != null ? Number(clipDuration)         : null,
        maxStorageMb != null ? Number(maxStorageMb)         : null,
        announceInterval != null ? Number(announceInterval) : null,
        rtspPort     != null ? Number(rtspPort)             : null,
        rtspPath     != null ? String(rtspPath).trim()      : null,
      ]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Noeud introuvable' });
    res.json({ message: 'Configuration mise à jour', node: { ...rows[0], stream_url: maskStreamUrl(rows[0].stream_url) } });
  } catch (err) {
    console.error('[NODE CONFIG PATCH]', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// jeton d'appareil : affiché une seule fois, à copier dans device.conf (DEVICE_TOKEN=…)
router.post('/:deviceId/token', requireAuth, requireAdmin, async (req, res) => {
  const deviceId = deviceFromParam(req);
  if (!deviceId) return res.status(400).json({ error: 'deviceId requis' });
  try {
    const token = await issueDeviceToken(deviceId, String(req.body?.label || '').slice(0, 120));
    await logAudit(req.user.username, 'DEVICE_TOKEN_ISSUED', `Appareil ${deviceId}`, req.ip);
    res.status(201).json({ deviceId, token });
  } catch (err) {
    console.error('[DEVICE TOKEN]', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.delete('/:deviceId/token', requireAuth, requireAdmin, async (req, res) => {
  const deviceId = deviceFromParam(req);
  try {
    const revoked = await revokeDeviceToken(deviceId);
    if (revoked) await logAudit(req.user.username, 'DEVICE_TOKEN_REVOKED', `Appareil ${deviceId}`, req.ip);
    res.json({ revoked });
  } catch (err) {
    console.error('[DEVICE TOKEN REVOKE]', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// suppression
router.delete('/:deviceId', requireAuth, requireAdmin, async (req, res) => {
  const deviceId = String(req.params.deviceId || '').trim();
  if (!deviceId) return res.status(400).json({ error: 'deviceId requis' });
  try {
    await pool.query('DELETE FROM camera_nodes WHERE device_id = $1', [deviceId]);
    res.json({ message: 'Noeud supprimé' });
  } catch (err) {
    console.error('[NODE DELETE]', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

export default router;
