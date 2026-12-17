import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import express from 'express';

vi.mock('../db/index.js', async () => ({ pool: (await import('../../test/db.js')).testDb.pool }));

const { testDb } = await import('../../test/db.js');
const { default: authRouter } = await import('./auth.js');
const { hashPassword } = await import('../auth/passwords.js');
const { issueRefreshToken, rotateRefreshToken, revokeRefreshFamily, invalidateUserState } = await import('../auth/tokens.js');
const { generateTotpSecret } = await import('../auth/totp.js');
const { encryptString } = await import('../security/dataCrypto.js');
const { pool } = testDb;

// chaque connexion calcule un hachage volontairement lent
vi.setConfig({ testTimeout: 60_000 });

const PASSWORD = 'phrase-de-passe-solide-42';
let server;
let base;
let passwordHash;
let lastIp = 0;
// la limitation par IP (8 essais) n'est pas le sujet : une adresse neuve par requête
const freshIp = () => `10.9.${Math.floor(++lastIp / 250)}.${(lastIp % 250) + 1}`;

beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use(express.json());
  app.use('/auth', authRouter);
  await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(async () => {
  await testDb.reset();
  invalidateUserState(1);
  await pool.query(`INSERT INTO users (username, password, role) VALUES ('theo', $1, 'admin')`, [passwordHash]);
});

afterAll(async () => {
  server?.close();
  await testDb.close();
});

const post = (path, body, ip = freshIp()) => fetch(`${base}/auth${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
  body: JSON.stringify(body),
});
const login = (password, ip) => post('/login', { username: 'theo', password }, ip);
const failures = async () => (await pool.query('SELECT failed_login_count AS n FROM users WHERE id = 1')).rows[0].n;

describe('verrouillage du compte', () => {
  it('verrouille après 5 échecs, même depuis des adresses différentes', async () => {
    for (let i = 0; i < 5; i += 1) expect((await login('faux')).status).toBe(401);
    expect((await login(PASSWORD)).status).toBe(401);
  });

  it('ne bloque pas le propriétaire depuis une adresse où il s\'est déjà connecté', async () => {
    const home = '192.168.0.50';
    expect((await login(PASSWORD, home)).status).toBe(200);
    for (let i = 0; i < 6; i += 1) await login('faux');
    expect((await login(PASSWORD)).status).toBe(401);
    expect((await login(PASSWORD, home)).status).toBe(200);
    expect(await failures()).toBe(0);
  });
});

describe('second facteur', () => {
  beforeEach(async () => {
    await pool.query('UPDATE users SET totp_enabled = true, totp_secret_enc = $1 WHERE id = 1',
      [encryptString(generateTotpSecret(), 'totp:1')]);
  });

  it('un mot de passe correct ne remet pas le compteur à zéro, et /mfa respecte le verrouillage', async () => {
    const { mfaToken } = await (await login(PASSWORD)).json();
    expect(mfaToken).toBeTruthy();
    for (let i = 0; i < 4; i += 1) {
      expect((await post('/mfa', { mfaToken, code: 'abc' })).status).toBe(401);
      expect((await login(PASSWORD)).status).toBe(200);
    }
    expect(await failures()).toBe(4);
    await post('/mfa', { mfaToken, code: 'abc' });
    // verrouillé : le jeton intermédiaire encore valide ne permet plus d'essayer
    await post('/mfa', { mfaToken, code: 'abc' });
    expect(await failures()).toBe(5);
    expect((await login(PASSWORD)).status).toBe(401);
  });
});

describe('rotation du jeton de rafraîchissement', () => {
  it('deux onglets simultanés gardent leur session', async () => {
    const token = await issueRefreshToken(1);
    const results = await Promise.all([rotateRefreshToken(token), rotateRefreshToken(token)]);
    expect(results.map(r => r.status)).toEqual(['ok', 'ok']);
    expect((await rotateRefreshToken(results[0].token)).status).toBe('ok');
  });

  it('un ancien jeton réutilisé plus tard révoque toute la famille', async () => {
    const token = await issueRefreshToken(1);
    const next = await rotateRefreshToken(token);
    await pool.query(`UPDATE refresh_tokens SET revoked_at = NOW() - INTERVAL '1 minute' WHERE revoked_at IS NOT NULL`);
    expect((await rotateRefreshToken(token)).status).toBe('reused');
    expect((await rotateRefreshToken(next.token)).status).not.toBe('ok');
  });

  it('après une déconnexion, le délai de grâce ne rouvre pas la session', async () => {
    const token = await issueRefreshToken(1);
    await revokeRefreshFamily(token);
    expect((await rotateRefreshToken(token)).status).toBe('reused');
  });
});
