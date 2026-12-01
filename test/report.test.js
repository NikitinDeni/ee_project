import test from 'node:test';
import assert from 'node:assert/strict';
import { assignSession, CONDITIONS, resolveAction, score, TEAMS } from '../src/game.js';
import { buildReport } from '../src/report.js';

test('randomization produces all four possible repetitions, unique teams and opposite roles', () => {
  for (const [duplicate, condition] of CONDITIONS.entries()) {
    const pairs = assignSession(size => size === 4 ? duplicate : 0);
    const players = pairs.flatMap(pair => pair.players);
    assert.deepEqual(players.map(player => player.team).sort(), [...TEAMS].sort());
    assert.equal(new Set(players.map(player => player.token)).size, 10);
    for (const pair of pairs) assert.deepEqual(pair.players.map(player => player.startSpeed).sort(), [0, 2]);
    for (const expected of CONDITIONS) {
      assert.equal(pairs.filter(pair => pair.budget === expected.budget && pair.mode === expected.mode).length,
        expected === condition ? 2 : 1);
    }
  }
});

test('each breakthrough draws independently, failures still cost 4, and final scores follow the mode', () => {
  const player = { budget: 8, speed: 2, start_speed: 2 };
  const rolls = [3, 2];
  const draw = size => { assert.equal(size, 10); return rolls.shift(); };
  const failure = resolveAction(player, 'breakthrough', draw);
  assert.deepEqual(failure, { cost: 4, gain: 0, budget: 4, speed: 2 });
  const success = resolveAction(failure, 'breakthrough', draw);
  assert.deepEqual(success, { cost: 4, gain: 5, budget: 0, speed: 7 });
  assert.equal(score('technical', { ...player, ...success }, player), 5);
  assert.equal(score('tournament', success, player), 10);
  assert.equal(score('tournament', player, success), 0);
  assert.equal(score('tournament', player, failure), 5);
});

function fixture(sessionId, { rehearsal = false, incomplete = false } = {}) {
  return [
    [8, 'tournament', 0, 1],
    [8, 'tournament', 0, 1],
    [8, 'technical', 0, 0],
    [12, 'tournament', 1, 1],
    [12, 'technical', 0, 1]
  ].flatMap(([initial_budget, mode, leader, trailer], i) => [leader, trailer].map((y, seat) => {
    const resolved = !(incomplete && i === 4);
    return {
      experiment_name: 'Пилот', session_id: sessionId, pair_id: i, rehearsal, initial_budget, mode,
      next_round: resolved ? 2 : 1, start_speed: seat === 0 ? 2 : 0, round: 1,
      action: y ? 'breakthrough' : 'skip', gain: resolved ? 0 : null
    };
  }));
}

test('exact five-pair fixture with a two-against-one comparison and Holm correction', () => {
  const { tests, conditions, pilot } = buildReport(fixture('a'), true);
  assert.equal(pilot, true);
  assert.ok(Math.abs(tests.h1.effect - 200 / 3) < 1e-10);
  assert.equal(tests.h1.p, 2 / 8);
  assert.equal(tests.h2.effect, 50);
  assert.equal(tests.h2.p, 1 / 6);
  assert.equal(tests.h3.effect, -50);
  assert.equal(tests.h3.p, 1 / 6);
  assert.ok(Object.values(tests).every(result => result.adjustedP === 0.5));
  assert.deepEqual(conditions[1].rounds[0], { round: 1, players: 4, breakthroughs: 2 });
});

test('combined sample retains round-one data, excludes rehearsals and incomplete sessions', () => {
  const rows = [...fixture('a'), ...fixture('b'), ...fixture('c', { rehearsal: true }),
    ...fixture('d', { incomplete: true })];
  const report = buildReport(rows, false);
  assert.equal(report.assigned, 30);
  assert.equal(report.firstRoundsCompleted, 14);
  assert.equal(report.includedSessions, 2);
  assert.equal(report.excludedSessions, 1);
  assert.equal(report.rehearsals, 1);
  assert.equal(report.participants, 20);
  assert.equal(report.pairs, 10);
  assert.equal(report.tests.h2.p, 1 / 36);
  assert.equal(report.tests.h3.p, 1 / 36);
  assert.equal(report.conditions[1].rounds[1].players, 0);
});

test('large samples use seeded Monte Carlo with the plus-one correction', () => {
  const rows = Array.from({ length: 10 }, (_, i) => fixture(String(i))).flat();
  const report = buildReport(rows, false);
  assert.deepEqual(buildReport(rows, false).tests, report.tests);
  for (const item of Object.values(report.tests)) {
    assert.equal(item.method, 'monte_carlo');
    assert.equal(item.permutations, 30000);
    assert.ok(item.p >= 1 / 30001);
  }
});
