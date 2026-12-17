import { describe, it, expect } from 'vitest';
import { getHostFromStreamUrl, maskStreamUrl, stripStreamCredentials, isAllowedStreamUrl } from './streamUtils.js';

describe('getHostFromStreamUrl', () => {
  it('extrait le hostname d\'une URL RTSP', () => {
    expect(getHostFromStreamUrl('rtsp://192.168.1.10:8554/cam1')).toBe('192.168.1.10');
  });

  it('extrait le hostname d\'une URL HTTP', () => {
    expect(getHostFromStreamUrl('http://monserveur.local/stream')).toBe('monserveur.local');
  });

  it('gère une adresse IP sans protocole', () => {
    expect(getHostFromStreamUrl('192.168.1.5')).toBe('192.168.1.5');
  });

  it('retourne une chaîne vide si l\'URL est vide', () => {
    expect(getHostFromStreamUrl('')).toBe('');
  });

  it('retourne une chaîne vide si l\'URL est null', () => {
    expect(getHostFromStreamUrl(null)).toBe('');
  });

  it('retourne une chaîne vide si l\'URL est undefined', () => {
    expect(getHostFromStreamUrl(undefined)).toBe('');
  });

  it('extrait le hostname d\'une URL avec credentials', () => {
    expect(getHostFromStreamUrl('rtsp://admin:pass@192.168.1.20:8554/live')).toBe('192.168.1.20');
  });
});

describe('maskStreamUrl', () => {
  it('masque login et mot de passe dans une URL RTSP', () => {
    const result = maskStreamUrl('rtsp://admin:secret@192.168.1.10:8554/cam1');
    expect(result).not.toContain('secret');
    expect(result).not.toContain('admin');
    expect(result).toContain('***');
    expect(result).toContain('192.168.1.10');
  });

  it('laisse une URL sans credentials inchangée', () => {
    const url = 'rtsp://192.168.1.10:8554/cam1';
    expect(maskStreamUrl(url)).toBe(url);
  });

  it('masque uniquement le mot de passe si seul le password est présent', () => {
    const result = maskStreamUrl('rtsp://user:monmotdepasse@192.168.1.1/stream');
    expect(result).not.toContain('monmotdepasse');
  });

  it('retourne une chaîne vide si l\'entrée est vide', () => {
    expect(maskStreamUrl('')).toBe('');
  });

  it('retourne la valeur brute si l\'URL est non parsable', () => {
    const malformed = 'not-a-url://admin:pass@somewhere';
    const result = maskStreamUrl(malformed);
    expect(typeof result).toBe('string');
  });
});

describe('stripStreamCredentials', () => {
  it('retire les identifiants d\'une URL RTSP', () => {
    expect(stripStreamCredentials('rtsp://admin:secret@192.168.1.10:554/h264')).toBe('rtsp://192.168.1.10:554/h264');
  });

  it('laisse intacte une URL sans identifiants', () => {
    expect(stripStreamCredentials('rtsp://192.168.1.10:8554/cam1')).toBe('rtsp://192.168.1.10:8554/cam1');
  });

  it('gère un mot de passe contenant des caractères spéciaux', () => {
    expect(stripStreamCredentials('rtsp://admin:p%40ss@cam.local/live')).toBe('rtsp://cam.local/live');
  });
});

describe('isAllowedStreamUrl', () => {
  it('accepte les adresses de flux', () => {
    for (const url of ['rtsp://192.168.0.21:8554/cam', 'rtsp://u:p%23@10.0.0.2/live?a=1&b=2', 'http://192.168.0.30/stream']) {
      expect(isAllowedStreamUrl(url)).toBe(true);
    }
  });

  it('refuse fichiers, commandes et options go2rtc', () => {
    for (const url of ['', 'file:///etc/passwd', 'exec:sh', 'exec://sh', 'concat:a|b', 'rtsp://h/x#raw=-f', 'rtsp://h/a b', '192.168.0.2']) {
      expect(isAllowedStreamUrl(url)).toBe(false);
    }
  });

  it('localOnly : uniquement le réseau local', () => {
    const local = url => isAllowedStreamUrl(url, { localOnly: true });
    expect(local('rtsp://192.168.0.21/cam')).toBe(true);
    expect(local('rtsp://pi-jardin.local:8554/cam')).toBe(true);
    expect(local('rtsp://example.com/cam')).toBe(false);
    expect(local('http://127.0.0.1:1984/api')).toBe(false);
    expect(local('http://localhost:1984/api')).toBe(false);
  });
});
