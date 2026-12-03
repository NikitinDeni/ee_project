import { randomBytes, randomUUID } from 'node:crypto';
import { assignMatches, CURRENT_RULES_VERSION, RULESETS, shuffle, TEAMS } from './game.js';
import { transact } from './db.js';
import { HttpError } from './errors.js';

export function requiredName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 120) {
    throw new HttpError(400, 'Название должно содержать от 1 до 120 символов.');
  }
  return value.trim();
}

export async function createSession(pool, experimentId, body) {
  const name = requiredName(body?.name);
  if (typeof body.rehearsal !== 'boolean') throw new HttpError(400, 'Укажите тип сессии.');
  const id = randomUUID();
  await transact(pool, async client => {
    const result = await client.query(
      `INSERT INTO sessions(id, experiment_id, name, rehearsal, rules_version, starts_manually, started_pairs)
       SELECT $1,id,$3,$4,$5,true,0 FROM experiments WHERE id=$2`,
      [id, experimentId, name, body.rehearsal, CURRENT_RULES_VERSION]
    );
    if (!result.rowCount) throw new HttpError(404, 'Эксперимент не найден.');
    for (const [index, team] of shuffle(TEAMS).entries()) {
      await client.query(
        'INSERT INTO players (id,session_id,team,token,link_order) VALUES ($1,$2,$3,$4,$5)',
        [randomUUID(), id, team, randomBytes(32).toString('base64url'), index + 1]
      );
    }
  });
  return { id };
}

export async function startSession(pool, id) {
  await transact(pool, async client => {
    // Registration and start share the same lock, so the roster cannot change while it is being paired.
    const { rows: [session] } = await client.query(
      'SELECT starts_manually, started_at, closed_at FROM sessions WHERE id=$1 FOR UPDATE', [id]
    );
    if (!session) throw new HttpError(404, 'Сессия не найдена.');
    if (!session.starts_manually || session.started_at) return;
    if (session.closed_at) throw new HttpError(409, 'Сессия завершена.');
    const { rows: players } = await client.query(
      'SELECT id FROM players WHERE session_id=$1 AND claimed_at IS NOT NULL ORDER BY link_order', [id]
    );
    if (players.length % 2 !== 0) throw new HttpError(409, 'Для старта нужно чётное число участников');
    if (!players.length) throw new HttpError(409, 'Для старта нужны хотя бы два участника');
    const matches = assignMatches(players);
    for (const [index, match] of matches.entries()) {
      const pairId = randomUUID();
      await client.query(
        'INSERT INTO pairs(id,session_id,number,initial_budget,mode) VALUES ($1,$2,$3,$4,$5)',
        [pairId, id, index + 1, match.budget, match.mode]
      );
      for (const player of match.players) {
        await client.query('UPDATE players SET pair_id=$2, start_speed=$3, speed=$3, budget=$4 WHERE id=$1',
          [player.id, pairId, player.startSpeed, match.budget]);
      }
    }
    await client.query(
      'UPDATE sessions SET recruiting=false, started_at=now(), started_pairs=$2 WHERE id=$1', [id, matches.length]
    );
  });
}

export async function sessionDetails(pool, id) {
  const { rows: [session] } = await pool.query(
    `SELECT s.*,
       COALESCE((SELECT jsonb_agg(jsonb_build_object(
         'number', p.number, 'initial_budget', p.initial_budget, 'mode', p.mode, 'round', p.round,
         'ready', (SELECT count(*) FROM players WHERE pair_id=p.id AND ready),
         'accepted', (SELECT count(*) FROM moves WHERE pair_id=p.id AND round=p.round),
         'players', (SELECT jsonb_agg(jsonb_build_object('team', team, 'start_speed', start_speed)
           ORDER BY start_speed DESC) FROM players WHERE pair_id=p.id)
       ) ORDER BY p.number) FROM pairs p WHERE p.session_id=s.id), '[]'::jsonb) AS pairs,
       (SELECT jsonb_agg('/play#' || token ORDER BY link_order) FROM players WHERE session_id=s.id) AS links,
       (SELECT jsonb_agg(jsonb_build_object('team', team, 'occupied', claimed_at IS NOT NULL)
         ORDER BY link_order) FROM players WHERE session_id=s.id) AS seats
     FROM sessions s WHERE s.id=$1`, [id]
  );
  if (!session) throw new HttpError(404, 'Сессия не найдена.');
  return { ...session, total_rounds: RULESETS[session.rules_version].rounds };
}

export async function reportRows(pool, experimentId, sessionIds, requestedVersion) {
  const { rows } = await pool.query(
    `SELECT e.name AS experiment_name, s.id AS session_id, s.name AS session_name, s.rehearsal, s.rules_version, s.started_pairs,
       p.id AS pair_id, p.initial_budget, p.mode, p.round AS next_round, u.team, u.start_speed,
       m.round, m.action, m.cost, m.gain, m.budget_after, m.speed_after,
       CASE WHEN m.round IS NOT NULL THEN COALESCE(m.budget_after + m.cost, u.budget) END AS budget_before
     FROM experiments e LEFT JOIN sessions s ON s.experiment_id=e.id AND
       CASE WHEN $2::uuid[] IS NOT NULL THEN s.id=ANY($2)
         ELSE s.rules_version=COALESCE($3::integer,
           (SELECT max(rules_version) FROM sessions WHERE experiment_id=e.id)) END
     LEFT JOIN pairs p ON p.session_id=s.id LEFT JOIN players u ON u.pair_id=p.id
     LEFT JOIN moves m ON m.pair_id=p.id AND m.player_id=u.id
     WHERE e.id=$1 ORDER BY s.id,p.number,u.start_speed DESC,m.round`, [experimentId, sessionIds, requestedVersion]
  );
  if (!rows.length) throw new HttpError(404, 'Эксперимент не найден.');
  const sessions = new Map(rows.filter(row => row.session_id).map(row => [row.session_id, row]));
  if (sessionIds && sessions.size !== sessionIds.length) {
    throw new HttpError(404, 'Одна из сессий не найдена в этом эксперименте.');
  }
  const versions = new Set([...sessions.values()].map(row => row.rules_version));
  if (versions.size > 1 || (versions.size && requestedVersion && !versions.has(requestedVersion))) {
    throw new HttpError(400, 'Выберите сессии одной версии правил.');
  }
  return {
    rows,
    experiment: rows[0].experiment_name,
    version: requestedVersion ?? rows[0].rules_version ?? CURRENT_RULES_VERSION,
    pilot: sessions.size === 1,
    rehearsalReport: sessionIds?.length === 1 && rows[0].rehearsal === true
  };
}

function csvCell(value) {
  if (value == null) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function exportCsv(rows) {
  const header = 'rules_version,session_id,pair_id,team,rehearsal,in_primary_analysis,initial_budget,mode,role,round,action,result,speed_gain,budget_before,budget_after,speed_after';
  const complete = new Map();
  for (const row of rows) {
    if (row.round !== 1 || row.gain === null) continue;
    complete.set(row.session_id, (complete.get(row.session_id) ?? 0) + 1);
  }
  const lines = rows.filter(row => row.round !== null).map(row => {
    const result = row.gain === null ? 'pending' : row.action === 'breakthrough'
      ? (row.gain === 5 ? 'success' : 'failure') : 'resolved';
    return [
      row.rules_version, row.session_id, row.pair_id, row.team, row.rehearsal,
      !row.rehearsal && complete.get(row.session_id) === row.started_pairs * 2, row.initial_budget,
      row.mode, row.start_speed === 2 ? 'leader' : 'trailer', row.round,
      row.action, result, row.gain, row.budget_before, row.budget_after, row.speed_after
    ].map(csvCell).join(',');
  });
  return [header, ...lines, ''].join('\r\n');
}
