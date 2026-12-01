import { randomUUID } from 'node:crypto';
import { assignSession, shuffle } from './game.js';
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
  const assignment = assignSession();
  const linkOrder = shuffle(assignment.flatMap(pair => pair.players.map(player => player.token)));
  await transact(pool, async client => {
    const result = await client.query(
      `INSERT INTO sessions(id, experiment_id, name, rehearsal)
       SELECT $1,id,$3,$4 FROM experiments WHERE id=$2`,
      [id, experimentId, name, body.rehearsal]
    );
    if (!result.rowCount) throw new HttpError(404, 'Эксперимент не найден.');
    for (const [index, pair] of assignment.entries()) {
      const pairId = randomUUID();
      await client.query('INSERT INTO pairs(id,session_id,number,initial_budget,mode) VALUES ($1,$2,$3,$4,$5)',
        [pairId, id, index + 1, pair.budget, pair.mode]);
      for (const player of pair.players) {
        await client.query(
          `INSERT INTO players(id,pair_id,session_id,team,token,start_speed,speed,budget,link_order)
           VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8)`,
          [randomUUID(), pairId, id, player.team, player.token, player.startSpeed, pair.budget,
            linkOrder.indexOf(player.token) + 1]
        );
      }
    }
  });
  return { id };
}

export async function sessionDetails(pool, id) {
  const { rows: [session] } = await pool.query(
    `SELECT s.*,
       (SELECT jsonb_agg(jsonb_build_object(
         'number', p.number, 'initial_budget', p.initial_budget, 'mode', p.mode, 'round', p.round,
         'ready', (SELECT count(*) FROM players WHERE pair_id=p.id AND ready),
         'accepted', (SELECT count(*) FROM moves WHERE pair_id=p.id AND round=p.round)
       ) ORDER BY p.number) FROM pairs p WHERE p.session_id=s.id) AS pairs,
       (SELECT jsonb_agg('/play#' || token ORDER BY link_order) FROM players WHERE session_id=s.id) AS links
     FROM sessions s WHERE s.id=$1`, [id]
  );
  if (!session) throw new HttpError(404, 'Сессия не найдена.');
  return session;
}

export async function reportRows(pool, experimentId, sessionIds) {
  const { rows } = await pool.query(
    `SELECT e.id AS experiment_id, e.name AS experiment_name,
       s.id AS session_id, s.rehearsal, p.id AS pair_id, p.initial_budget, p.mode,
       p.round AS next_round, u.id AS player_id, u.start_speed,
       m.round, m.action, m.cost, m.gain, m.budget_after, m.speed_after
     FROM experiments e LEFT JOIN sessions s ON s.experiment_id=e.id AND ($2::uuid[] IS NULL OR s.id=ANY($2))
     LEFT JOIN pairs p ON p.session_id=s.id LEFT JOIN players u ON u.pair_id=p.id
     LEFT JOIN moves m ON m.pair_id=p.id AND m.player_id=u.id
     WHERE e.id=$1 ORDER BY s.id,p.number,u.start_speed DESC,m.round`, [experimentId, sessionIds]
  );
  if (!rows.length) throw new HttpError(404, 'Эксперимент не найден.');
  if (sessionIds && new Set(rows.filter(row => row.session_id).map(row => row.session_id)).size !== sessionIds.length) {
    throw new HttpError(404, 'Одна из сессий не найдена в этом эксперименте.');
  }
  return rows;
}

export function exportCsv(rows) {
  const header = 'session_id,pair_id,rehearsal,in_primary_analysis,initial_budget,mode,role,round,action,result,speed_gain,budget_remaining,speed_after';
  const complete = new Map();
  for (const row of rows) {
    if (row.round !== 1 || row.gain === null) continue;
    complete.set(row.session_id, (complete.get(row.session_id) ?? 0) + 1);
  }
  const lines = rows.filter(row => row.round !== null).map(row => {
    const result = row.gain === null ? 'pending' : row.action === 'breakthrough'
      ? (row.gain === 5 ? 'success' : 'failure') : 'resolved';
    return [
      row.session_id, row.pair_id, row.rehearsal, !row.rehearsal && complete.get(row.session_id) === 10,
      row.initial_budget, row.mode, row.start_speed === 2 ? 'leader' : 'trailer', row.round,
      row.action, result, row.gain, row.budget_after, row.speed_after
    ].join(',');
  });
  return [header, ...lines, ''].join('\r\n');
}
