const STREAM_PROTOCOLS = new Set(['rtsp:', 'rtsps:', 'http:', 'https:']);
const PRIVATE_IPV4 = /^(10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2})$/;
const LOCAL_NAME = /^[a-z0-9-]+(\.(local|lan|home))?$/i;

/**
 * Seules de vraies adresses réseau sont transmises à ffmpeg et go2rtc, qui acceptent aussi
 * file:, concat:, exec:… Le « # » est refusé : go2rtc y lit des options (dont des arguments ffmpeg).
 * localOnly : hôte du réseau local exigé (annonces d'appareils, non authentifiées).
 */
export function isAllowedStreamUrl(streamUrl, { localOnly = false } = {}) {
  const value = String(streamUrl || '');
  if (!/^[a-z]+:\/\//i.test(value) || /[\s#\\]/.test(value)) return false;
  try {
    const { protocol, hostname } = new URL(value);
    if (!STREAM_PROTOCOLS.has(protocol) || !hostname) return false;
    return !localOnly || PRIVATE_IPV4.test(hostname) || (LOCAL_NAME.test(hostname) && hostname !== 'localhost' && !/^\d+$/.test(hostname));
  } catch {
    return false;
  }
}

export function getHostFromStreamUrl(streamUrl) {
  const value = String(streamUrl || '').trim();
  if (!value) return '';
  try {
    const parsed = /^[a-z]+:/i.test(value) ? new URL(value) : new URL(`http://${value}`);
    return parsed.hostname || parsed.host || '';
  } catch {
    return '';
  }
}

export function maskStreamUrl(streamUrl) {
  const value = String(streamUrl || '').trim();
  if (!value) return value;
  try {
    const parsed = /^[a-z]+:/i.test(value) ? new URL(value) : new URL(`http://${value}`);
    if (parsed.username) parsed.username = '***';
    if (parsed.password) parsed.password = '***';
    return parsed.toString();
  } catch {
    return value.replace(/\/\/([^:@/]+):([^@/]+)@/g, '//***:***@');
  }
}

// retire user:pass@ d'une URL de flux (identifiants jamais stockés hors table cameras)
export function stripStreamCredentials(streamUrl) {
  const value = String(streamUrl || '').trim();
  if (!value) return value;
  try {
    const parsed = /^[a-z]+:/i.test(value) ? new URL(value) : new URL(`http://${value}`);
    if (!parsed.username && !parsed.password) return value;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return value.replace(/\/\/[^/@\s]+@/g, '//');
  }
}
