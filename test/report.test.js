import test from 'node:test';
import assert from 'node:assert/strict';
import { assignMatches, conditionsFor, resolveAction, score, TEAMS } from '../src/game.js';
import { buildReport } from '../src/report.js';

const CONDITIONS = conditionsFor(2);

test('randomization produces all four possible repetitions, unique teams and opposite roles', () => {
  for (const [duplicate, condition] of CONDITIONS.entries()) {
    let firstDraw = true;
    const pairs = assignMatches(TEAMS.map(team => ({ team })), () => {
      if (!firstDraw) return 0;
      firstDraw = false;
      return duplicate;
    });
    const players = pairs.flatMap(pair => pair.players);
    assert.deepEqual(players.map(player => player.team).sort(), [...TEAMS].sort());
    for (const pair of pairs) assert.deepEqual(pair.players.map(player => player.startSpeed).sort(), [0, 2]);
    for (const expected of CONDITIONS) {
      assert.equal(pairs.filter(pair => pair.budget === expected.budget && pair.mode === expected.mode).length,
        expected === condition ? 2 : 1);
    }
  }
});

test('six-player assignment can choose either technical budget', () => {
  for (const [index, budget] of [8, 10].entries()) {
    let firstDraw = true;
    const pairs = assignMatches(TEAMS.slice(0, 6).map(team => ({ team })), () => {
      if (!firstDraw) return 0;
      firstDraw = false;
      return index;
    });
    assert.deepEqual(pairs.filter(pair => pair.mode === 'technical').map(pair => pair.budget), [budget]);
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
      session_name: 'Пилот', session_id: sessionId, started_pairs: 5, pair_id: i, rehearsal, initial_budget, mode,
      next_round: resolved ? 2 : 1, start_speed: seat === 0 ? 2 : 0, round: 1,
      action: y ? 'breakthrough' : 'skip', gain: resolved ? 0 : null, budget_before: initial_budget
    };
  }));
}

function sampleReport(rows, { version = 1, pilot = false, rehearsalReport = false } = {}) {
  return buildReport({ rows, experiment: 'Пилот', version, pilot, rehearsalReport });
}

test('exact five-pair fixture with a two-against-one comparison and Holm correction', () => {
  const { tests, conditions, pilot } = sampleReport(fixture('a'), { pilot: true });
  assert.equal(pilot, true);
  assert.ok(Math.abs(tests.h1.effect - 200 / 3) < 1e-10);
  assert.equal(tests.h1.p, 2 / 8);
  assert.equal(tests.h2.effect, 50);
  assert.equal(tests.h2.p, 1 / 6);
  assert.equal(tests.h3.effect, -50);
  assert.equal(tests.h3.p, 1 / 6);
  assert.ok(Object.values(tests).every(result => result.adjustedP === 0.5));
  assert.deepEqual(conditions[1].rounds[0], { round: 1, players: 4, affordable: 4, breakthroughs: 2 });
});

test('combined sample retains round-one data, excludes rehearsals and incomplete sessions', () => {
  const rows = [...fixture('a'), ...fixture('b'), ...fixture('c', { rehearsal: true }),
    ...fixture('d', { incomplete: true })];
  const report = sampleReport(rows);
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
  const report = sampleReport(rows);
  assert.deepEqual(sampleReport(rows).tests, report.tests);
  for (const item of Object.values(report.tests)) {
    assert.equal(item.method, 'monte_carlo');
    assert.equal(item.permutations, 30000);
    assert.ok(item.p >= 1 / 30001);
  }
});

function nextFixture(sessionId, tournament8, tournament10, rehearsal = false) {
  return [
    ...tournament8.map(actions => [8, 'tournament', actions]),
    [10, 'tournament', tournament10],
    [8, 'technical', ['skip', 'refine']],
    [10, 'technical', ['skip', 'refine']]
  ].flatMap(([initial_budget, mode, actions], pair_id) => actions.map((action, seat) => ({
    session_id: sessionId, session_name: sessionId, started_pairs: tournament8.length + 3,
    pair_id, rehearsal, initial_budget, mode, next_round: 2,
    start_speed: seat === 0 ? 2 : 0, round: 1, action, gain: 0, budget_before: initial_budget
  })));
}

test('version 2 uses exact paired tests by budget and a separate test among leaders', () => {
  const rows = [
    ...nextFixture('a', [['refine', 'breakthrough'], ['skip', 'skip']], ['refine', 'breakthrough']),
    ...nextFixture('b', [['refine', 'breakthrough'], ['breakthrough', 'breakthrough']], ['breakthrough', 'refine'])
  ];
  const { tests } = sampleReport(rows, { version: 2 });
  assert.deepEqual(tests.h1, [
    { budget: 8, pairs: 4, discordant: 2, effect: 50, p: 0.25 },
    { budget: 10, pairs: 2, discordant: 2, effect: 0, p: 0.75 }
  ]);
  assert.equal(tests.h1Overall, 0.75);
  assert.deepEqual(tests.h2, {
    leaders: 4, actions: {
      skip: { count: 1, share: 0.25 },
      refine: { count: 2, share: 0.5 },
      breakthrough: { count: 1, share: 0.25 }
    }, testCount: 3, effect: 25, p: 0.5
  });
});

test('one rehearsal can report observed pairs with ties and missing comparisons', () => {
  const rows = nextFixture('a', [['breakthrough', 'breakthrough']], ['refine', 'skip'], true)
    .filter(row => row.mode === 'tournament' && row.initial_budget === 8);
  const scope = { version: 2, pilot: true, rehearsalReport: true };
  const report = sampleReport(rows, scope);
  assert.equal(report.rehearsalReport, true);
  assert.deepEqual(report.tests.h1, [
    { budget: 8, pairs: 1, discordant: 0, effect: 0, p: 1 },
    { budget: 10, pairs: 0, discordant: 0, effect: null, p: null }
  ]);
  assert.equal(report.tests.h1Overall, null);
  assert.equal(report.tests.h2.leaders, 1);
  assert.equal(report.tests.h2.actions.breakthrough.share, 1);
  assert.equal(report.tests.h2.effect, 0);
  assert.equal(report.tests.h2.p, null);
  assert.equal(sampleReport(rows, { ...scope, rehearsalReport: false }).pairs, 0);
});
