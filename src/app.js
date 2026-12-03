import express from 'express';
import QRCode from 'qrcode';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEAM_STYLES } from '../public/teams.js';
import { RULESETS } from './game.js';
import { HttpError } from './errors.js';
import { createSession, exportCsv, reportRows, requiredName, sessionDetails, startSession } from './host.js';
import { participantState, setReady, submitMove } from './participant.js';
import { buildReport } from './report.js';
import {
  activatePersonalSeat, browserHash, claimSeat, ensureBrowser, joinPageState,
  publicOrigin, setRecruitment, sharedJoinUrl, verifyJoinCode
} from './recruitment.js';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const COOKIE = 'grid_host';
const TTL = 8 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const teamStyles = TEAM_STYLES.map(team => {
  const selector = '.team-' + team.key;
  const colors = `${selector}{--team-accent:${team.accent};--team-shade:${team.shade}}`;
  if (!existsSync(join(publicDir, team.icon.slice('/assets/'.length)))) return colors;
  return colors + `${selector} .team-badge{background:#161619 url("${team.icon}") center/75% auto no-repeat}`
    + `${selector} .team-badge span{visibility:hidden}`;
}).join('\n');

function verifyId(value) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new HttpError(400, 'Некорректный идентификатор.');
  return value.toLowerCase();
}

function selectedSessions(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string') throw new HttpError(400, 'Некорректный список сессий.');
  return [...new Set(value.split(',').map(verifyId))];
}

function selectedVersion(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !Object.hasOwn(RULESETS, value)) {
    throw new HttpError(400, 'Некорректная версия правил.');
  }
  return Number(value);
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

export function createApp(pool, { password, secure = false, publicBaseUrl, draw } = {}) {
  if (typeof password !== 'string' || password.trim().length < 16) {
    throw new Error('ADMIN_PASSWORD must be at least 16 characters');
  }
  const origin = publicOrigin(publicBaseUrl, secure);
  const joinUrl = (req, code) => sharedJoinUrl(code, origin ?? (req.protocol + '://' + req.get('host')));
  const key = digest(password);
  const sign = payload => createHmac('sha256', key).update(payload).digest('base64url');
  const app = express();
  if (secure) app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'"
    });
    next();
  });

  app.get('/healthz', async (req, res) => {
    try {
      await pool.query({ text: 'SELECT 1', query_timeout: 3000 });
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  app.get('/assets/team-styles.css', (req, res) => res.type('css').send(teamStyles));
  app.use('/assets', express.static(publicDir, { index: false }));
  app.get(['/', '/admin'], (req, res) => res.sendFile('admin.html', { root: publicDir }));
  app.get('/play', (req, res) => {
    ensureBrowser(req, res, secure);
    res.sendFile('play.html', { root: publicDir });
  });
  app.get('/join/:code', (req, res) => {
    verifyJoinCode(req.params.code);
    ensureBrowser(req, res, secure);
    res.sendFile('join.html', { root: publicDir });
  });
  app.use('/api', (req, res, next) => {
    if (req.method === 'POST' && !req.is('application/json')) {
      throw new HttpError(415, 'Ожидается запрос в формате JSON.');
    }
    next();
  }, express.json({ limit: '8kb' }));

  app.get('/api/join/:code', async (req, res) => {
    res.json(await joinPageState(pool, verifyJoinCode(req.params.code), browserHash(req)));
  });
  app.post('/api/join/:code', async (req, res) => {
    res.json(await claimSeat(pool, verifyJoinCode(req.params.code), browserHash(req)));
  });

  const cookieOptions = { httpOnly: true, secure, sameSite: 'strict', path: '/api/admin' };
  const failedLogins = new Map();
  app.post('/api/admin/login', (req, res) => {
    const now = Date.now();
    for (const [ip, entry] of failedLogins) {
      if (entry.expires <= now) failedLogins.delete(ip);
    }
    const attempt = failedLogins.get(req.ip);
    if (attempt?.count >= 8) throw new HttpError(429, 'Слишком много попыток. Попробуйте через минуту.');
    const input = req.body?.password;
    if (typeof input !== 'string' || !timingSafeEqual(digest(input), key)) {
      if (failedLogins.size < 10_000 || attempt) {
        failedLogins.set(req.ip, { count: (attempt?.count ?? 0) + 1, expires: attempt?.expires ?? now + 60_000 });
      }
      throw new HttpError(401, 'Неверный пароль.');
    }
    failedLogins.delete(req.ip);
    const payload = (now + TTL) + '.' + randomUUID();
    res.cookie(COOKIE, payload + '.' + sign(payload), { ...cookieOptions, maxAge: TTL });
    res.json({ ok: true });
  });

  const admin = express.Router();
  app.use('/api/admin', admin);
  admin.use((req, res, next) => {
    const cookies = (req.get('cookie') ?? '').split(';').map(part => part.trim());
    const cookie = cookies.find(part => part.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1) ?? '';
    const match = cookie.match(/^(\d+)\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/);
    if (!match || Number(match[1]) <= Date.now() ||
        !timingSafeEqual(Buffer.from(match[3]), Buffer.from(sign(match[1] + '.' + match[2])))) {
      throw new HttpError(401, 'Войдите в панель ведущего.');
    }
    next();
  });

  admin.post('/logout', (req, res) => {
    res.clearCookie(COOKIE, cookieOptions).json({ ok: true });
  });
  admin.get('/experiments', async (req, res) => {
    const { rows } = await pool.query(
      `SELECT e.*, COALESCE(
         (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.created_at DESC, s.id) FROM sessions s WHERE s.experiment_id=e.id),
         '[]'::jsonb) AS sessions
       FROM experiments e ORDER BY e.created_at DESC,e.id`
    );
    res.json(rows);
  });
  admin.post('/experiments', async (req, res) => {
    const { rows: [experiment] } = await pool.query(
      'INSERT INTO experiments(id,name) VALUES ($1,$2) RETURNING id,name',
      [randomUUID(), requiredName(req.body?.name)]
    );
    res.status(201).json(experiment);
  });
  admin.post('/experiments/:id/sessions', async (req, res) => {
    res.status(201).json(await createSession(pool, verifyId(req.params.id), req.body));
  });
  async function sendSession(req, res) {
    const { join_code, recruiting, ...session } = await sessionDetails(pool, verifyId(req.params.id));
    res.json({
      ...session,
      recruitment: {
        open: recruiting, occupied: session.seats.filter(seat => seat.occupied).length,
        total: session.seats.length, url: joinUrl(req, join_code)
      }
    });
  }

  admin.get('/sessions/:id', sendSession);
  admin.post('/sessions/:id/start', async (req, res) => {
    await startSession(pool, verifyId(req.params.id));
    await sendSession(req, res);
  });
  admin.post('/sessions/:id/recruitment', async (req, res) => {
    if (typeof req.body?.open !== 'boolean') throw new HttpError(400, 'Укажите действие для набора.');
    await setRecruitment(pool, verifyId(req.params.id), req.body.open);
    await sendSession(req, res);
  });
  admin.get('/sessions/:id/qr.png', async (req, res) => {
    const { rows: [session] } = await pool.query('SELECT join_code FROM sessions WHERE id=$1', [verifyId(req.params.id)]);
    if (!session?.join_code) throw new HttpError(404, 'Откройте набор, чтобы получить QR-код.');
    const qr = await QRCode.toBuffer(joinUrl(req, session.join_code), { width: 512, margin: 4 });
    res.type('png').send(qr);
  });
  admin.post('/sessions/:id/close', async (req, res) => {
    const { rows: [session] } = await pool.query(
      'UPDATE sessions SET closed_at=COALESCE(closed_at,now()), recruiting=false WHERE id=$1 RETURNING closed_at',
      [verifyId(req.params.id)]
    );
    if (!session) throw new HttpError(404, 'Сессия не найдена.');
    res.json(session);
  });
  admin.get('/experiments/:id/report', async (req, res) => {
    const scope = await reportRows(pool, verifyId(req.params.id),
      selectedSessions(req.query.sessions), selectedVersion(req.query.version));
    res.json(buildReport(scope));
  });
  admin.get('/experiments/:id/export.csv', async (req, res) => {
    const { rows } = await reportRows(pool, verifyId(req.params.id),
      selectedSessions(req.query.sessions), selectedVersion(req.query.version));
    res.attachment('innovation-grid.csv').type('text/csv; charset=utf-8').send(exportCsv(rows));
  });

  const play = express.Router();
  app.use('/api/play', play);
  play.use(async (req, res, next) => {
    const token = (req.get('authorization') ?? '').match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    if (!token) throw new HttpError(401, 'Откройте личную ссылку от ведущего.');
    req.player = await activatePersonalSeat(pool, token, browserHash(req));
    next();
  });
  play.get('/state', async (req, res) => res.json(await participantState(pool, req.player.id)));
  play.post('/ready', async (req, res) => {
    await setReady(pool, req.player, req.body);
    res.json(await participantState(pool, req.player.id));
  });
  play.post('/move', async (req, res) => {
    const accepted = await submitMove(pool, req.player, req.body, draw);
    res.json({ accepted, state: await participantState(pool, req.player.id) });
  });

  app.use((req, res) => res.status(404).json({ error: 'Страница не найдена.' }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof HttpError) return res.status(error.status).json({ error: error.message });
    if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Некорректный JSON.' });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Слишком большой запрос.' });
    console.error('Request error:', error.code ?? error.name);
    res.status(500).json({ error: 'Ошибка сервера. Попробуйте ещё раз.' });
  });

  return app;
}
