import { ACTIONS, resolveAction, RULESETS, score } from './game.js';
import { transact } from './db.js';
import { HttpError } from './errors.js';

export async function participantState(pool, playerId) {
  const { rows: [state] } = await pool.query(
    `SELECT s.rehearsal, s.closed_at, s.rules_version, p.number, p.initial_budget, p.mode, p.round,
       jsonb_build_object('team', me.team, 'startSpeed', me.start_speed, 'speed', me.speed,
         'budget', me.budget, 'ready', me.ready, 'points', me.points) AS you,
       jsonb_build_object('team', rival.team, 'startSpeed', rival.start_speed,
         'speed', rival.speed, 'budget', rival.budget, 'ready', rival.ready) AS opponent,
       (SELECT action FROM moves WHERE pair_id=p.id AND player_id=me.id AND round=p.round) AS accepted,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('round', m.round,
           'side', CASE WHEN m.player_id=me.id THEN 'you' ELSE 'opponent' END,
           'action', m.action, 'cost', m.cost, 'gain', m.gain,
           'budgetBefore', m.budget_after + m.cost, 'budget', m.budget_after, 'speed', m.speed_after)
           ORDER BY m.round, (m.player_id=me.id) DESC)
         FROM moves m WHERE m.pair_id=p.id AND m.gain IS NOT NULL), '[]'::jsonb) AS history
     FROM players me JOIN sessions s ON s.id=me.session_id
     LEFT JOIN pairs p ON p.id=me.pair_id
     LEFT JOIN players rival ON rival.pair_id=p.id AND rival.id<>me.id WHERE me.id=$1`, [playerId]
  );
  if (state.number === null) {
    return { waiting: true, closed_at: state.closed_at, rehearsal: state.rehearsal, you: { team: state.you.team } };
  }
  return { ...state, total_rounds: RULESETS[state.rules_version].rounds };
}

async function lockMatch(client, player) {
  // A shared session lock allows parallel pairs but serializes moves with session closure.
  const { rows: [session] } = await client.query(
    'SELECT closed_at, rules_version FROM sessions WHERE id=$1 FOR SHARE', [player.session_id]
  );
  const { rows: [pair] } = await client.query(
    'SELECT p.* FROM players u JOIN pairs p ON p.id=u.pair_id WHERE u.id=$1 FOR UPDATE OF p', [player.id]
  );
  if (!pair) throw new HttpError(409, session.closed_at ? 'Сессия закрыта.' : 'Ведущий ещё не запустил матч.');
  return { session, pair };
}

export async function setReady(pool, player, answers) {
  await transact(pool, async client => {
    const { session, pair } = await lockMatch(client, player);
    const { rows: [current] } = await client.query('SELECT ready FROM players WHERE id=$1', [player.id]);
    if (current.ready) return;
    if (session.closed_at) throw new HttpError(409, 'Сессия закрыта.');
    const incorrect = [
      ['cost', 4, 'стоимость прорыва'],
      ['chance', 30, 'вероятность успеха'],
      ['scoring', pair.mode, 'правило начисления баллов']
    ].filter(([key, answer]) => answers?.[key] !== answer).map(([, , label]) => label);
    if (incorrect.length) {
      throw new HttpError(422, 'Проверьте ответы: ' + incorrect.join(', ') + '.');
    }
    await client.query('UPDATE players SET ready=true WHERE id=$1', [player.id]);
  });
}

export async function submitMove(pool, player, input, draw) {
  const { round, action } = input ?? {};
  if (!Number.isInteger(round) || round < 1 || typeof action !== 'string' || !Object.hasOwn(ACTIONS, action)) {
    throw new HttpError(400, 'Укажите раунд и допустимое действие.');
  }
  return transact(pool, async client => {
    const { session, pair } = await lockMatch(client, player);
    const totalRounds = RULESETS[session.rules_version].rounds;
    if (round > totalRounds) throw new HttpError(400, 'Такого раунда нет в этой версии правил.');
    const { rows: [existing] } = await client.query(
      'SELECT action FROM moves WHERE pair_id=$1 AND player_id=$2 AND round=$3',
      [pair.id, player.id, round]
    );
    // An identical retry is valid even when the response was lost after advancing the round.
    if (existing?.action === action) return { round, action };
    if (existing) throw new HttpError(409, 'Ход уже принят, изменить его нельзя.');
    if (session.closed_at) throw new HttpError(409, 'Сессия закрыта.');
    if (round !== pair.round) throw new HttpError(409, 'Этот раунд сейчас недоступен.');

    const { rows: players } = await client.query('SELECT * FROM players WHERE pair_id=$1', [pair.id]);
    if (players.some(seat => !seat.ready)) throw new HttpError(409, 'Дождитесь готовности обоих игроков.');
    const current = players.find(seat => seat.id === player.id);
    if (ACTIONS[action] > current.budget) throw new HttpError(422, 'На это действие не хватает бюджета.');

    await client.query('INSERT INTO moves (pair_id, player_id, round, action) VALUES ($1,$2,$3,$4)',
      [pair.id, player.id, round, action]);
    const { rows: moves } = await client.query(
      'SELECT player_id, action FROM moves WHERE pair_id=$1 AND round=$2 ORDER BY player_id',
      [pair.id, round]
    );
    if (moves.length === 2) await finishRound(client, pair, players, moves, totalRounds, draw);
    return { round, action };
  });
}

async function finishRound(client, pair, players, moves, totalRounds, draw) {
  const outcomes = players.map(player => {
    const { action } = moves.find(move => move.player_id === player.id);
    return { ...player, ...resolveAction(player, action, draw) };
  });
  for (const [index, player] of outcomes.entries()) {
    const { id, cost, gain, budget, speed } = player;
    const points = pair.round === totalRounds ? score(pair.mode, player, outcomes[1 - index]) : null;
    await client.query(
      `UPDATE moves SET cost=$4, gain=$5, budget_after=$6, speed_after=$7
       WHERE pair_id=$1 AND player_id=$2 AND round=$3`,
      [pair.id, id, pair.round, cost, gain, budget, speed]
    );
    await client.query('UPDATE players SET budget=$2, speed=$3, points=$4 WHERE id=$1',
      [id, budget, speed, points]);
  }
  await client.query('UPDATE pairs SET round=round+1 WHERE id=$1', [pair.id]);
}
