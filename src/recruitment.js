import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { transact } from './db.js';
import { HttpError } from './errors.js';

const BROWSER_COOKIE = 'grid_browser';
const ONE_YEAR = 365 * 24 * 60 * 60 * 1000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const FULL = 'Все 10 мест заняты';
const CLOSED = 'Набор закрыт';
const makeToken = () => randomBytes(32).toString('base64url');

export function publicOrigin(value, secure) {
  if (!value && !secure) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('PUBLIC_BASE_URL must be an absolute web origin');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('PUBLIC_BASE_URL must contain only the scheme, hostname and optional port');
  }
  // Production uses a public DNS name so a phone never receives a loopback or LAN address.
  const hostname = url.hostname.replace(/\.$/, '');
  if (secure && (url.protocol !== 'https:' || !hostname.includes('.') || isIP(hostname) ||
      /\.(localhost|local|internal|test|invalid)$/.test(hostname))) {
    throw new Error('PUBLIC_BASE_URL must be a public HTTPS origin in production');
  }
  return url.origin;
}

export function browserHash(req) {
  const match = (req.get('cookie') ?? '').match(/(?:^|;\s*)grid_browser=([A-Za-z0-9_-]{43})(?=;|$)/);
  return match ? createHash('sha256').update(match[1]).digest('hex') : null;
}

export function ensureBrowser(req, res, secure) {
  if (!browserHash(req)) {
    res.cookie(BROWSER_COOKIE, makeToken(), {
      httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: ONE_YEAR
    });
  }
}

export function verifyJoinCode(code) {
  if (!TOKEN.test(code)) throw new HttpError(404, 'Ссылка набора не найдена.');
  return code;
}

export function sharedJoinUrl(code, origin) {
  return code ? new URL('/join/' + code, origin).href : null;
}

export async function setRecruitment(pool, id, open) {
  await transact(pool, async client => {
    const { rows: [session] } = await client.query(
      'SELECT id, closed_at, started_at FROM sessions WHERE id=$1 FOR UPDATE', [id]
    );
    if (!session) throw new HttpError(404, 'Сессия не найдена.');
    if (open) {
      if (session.closed_at) throw new HttpError(409, 'Сессия завершена.');
      if (session.started_at) throw new HttpError(409, 'Матч уже запущен.');
      const { rowCount } = await client.query(
        'SELECT 1 FROM players WHERE session_id=$1 AND claimed_at IS NULL LIMIT 1', [id]
      );
      if (!rowCount) throw new HttpError(409, FULL);
      await client.query('UPDATE sessions SET join_code=COALESCE(join_code,$2), recruiting=true WHERE id=$1',
        [id, makeToken()]);
    } else {
      await client.query('UPDATE sessions SET recruiting=false WHERE id=$1', [id]);
    }
  });
}

function joined(player) {
  return { status: 'joined', team: player.team, playPath: '/play#' + player.token };
}

export async function joinPageState(pool, code, hash) {
  const { rows: [seat] } = await pool.query(
    `SELECT s.name, s.recruiting, p.team, p.token,
       EXISTS (SELECT 1 FROM players WHERE session_id=s.id AND claimed_at IS NULL) AS has_free_seat
     FROM sessions s LEFT JOIN browser_seats b ON b.session_id=s.id AND b.browser_hash=$2
     LEFT JOIN players p ON p.id=b.player_id
     WHERE s.join_code=$1`, [code, hash]
  );
  if (!seat) throw new HttpError(404, 'Ссылка набора не найдена.');
  if (seat.token) return joined(seat);
  const status = !seat.has_free_seat ? 'full' : seat.recruiting ? 'open' : 'closed';
  return { name: seat.name, status };
}

async function occupySeat(client, player, hash) {
  const { rowCount } = await client.query(
    'UPDATE players SET claimed_at=now() WHERE id=$1 AND claimed_at IS NULL', [player.id]
  );
  if (hash) {
    await client.query(
      `INSERT INTO browser_seats(session_id,browser_hash,player_id) VALUES ($1,$2,$3)
       ON CONFLICT (session_id,browser_hash) DO NOTHING`, [player.session_id, hash, player.id]
    );
  }
  if (rowCount) {
    await client.query(
      `UPDATE sessions SET recruiting=false WHERE id=$1 AND recruiting
       AND NOT EXISTS (SELECT 1 FROM players WHERE session_id=$1 AND claimed_at IS NULL)`, [player.session_id]
    );
  }
}

export async function claimSeat(pool, code, hash) {
  if (!hash) throw new HttpError(409, 'Разрешите cookies и снова откройте общую ссылку.');
  return transact(pool, async client => {
    // All registrations and manual uses take the same session lock before changing occupancy.
    const { rows: [session] } = await client.query(
      'SELECT id, recruiting FROM sessions WHERE join_code=$1 FOR UPDATE', [code]
    );
    if (!session) throw new HttpError(404, 'Ссылка набора не найдена.');
    const { rows: [existing] } = await client.query(
      `SELECT p.team, p.token FROM browser_seats b JOIN players p ON p.id=b.player_id
       WHERE b.session_id=$1 AND b.browser_hash=$2`, [session.id, hash]
    );
    if (existing) return joined(existing);

    const { rows: [player] } = await client.query(
      `SELECT id, session_id, team, token FROM players
       WHERE session_id=$1 AND claimed_at IS NULL ORDER BY link_order LIMIT 1`, [session.id]
    );
    if (!player) throw new HttpError(409, FULL);
    if (!session.recruiting) throw new HttpError(409, CLOSED);

    await occupySeat(client, player, hash);
    return joined(player);
  });
}

export async function activatePersonalSeat(pool, token, hash) {
  const { rows: [player] } = await pool.query(
    `SELECT p.id, p.session_id, p.claimed_at,
       EXISTS (SELECT 1 FROM browser_seats WHERE session_id=p.session_id AND browser_hash=$2) AS browser_known
     FROM players p WHERE p.token=$1`, [token, hash]
  );
  if (!player) throw new HttpError(404, 'Личная ссылка не найдена.');
  if (!player.claimed_at || (hash && !player.browser_known)) {
    await transact(pool, async client => {
      const { rows: [session] } = await client.query(
        'SELECT starts_manually, recruiting FROM sessions WHERE id=$1 FOR UPDATE', [player.session_id]
      );
      if (session.starts_manually && !session.recruiting && !player.claimed_at) {
        const { rows: [current] } = await client.query('SELECT claimed_at FROM players WHERE id=$1', [player.id]);
        if (!current.claimed_at) throw new HttpError(409, CLOSED);
      }
      await occupySeat(client, player, hash);
    });
  }
  return player;
}
