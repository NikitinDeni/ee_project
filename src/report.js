import { ACTIONS, conditionsFor, RULESETS } from './game.js';

const EXACT_LIMIT = 100_000;
const DRAWS = 30_000;
const SEED = 57391;

function seededRandom(seed) {
  let state = seed;
  return size => {
    state = (state + 0x6d2b79f5) >>> 0;
    let bits = Math.imul(state ^ (state >>> 15), state | 1);
    bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61);
    return Math.floor(((bits ^ (bits >>> 14)) >>> 0) / 0x100000000 * size);
  };
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function differences(values, treatedCount) {
  const total = values.reduce((sum, value) => sum + value, 0);
  const options = [];
  function choose(start, remaining, treatedSum) {
    if (!remaining) {
      options.push(treatedSum / treatedCount - (total - treatedSum) / (values.length - treatedCount));
      return;
    }
    for (let i = start; i <= values.length - remaining; i++) {
      choose(i + 1, remaining - 1, treatedSum + values[i]);
    }
  }
  choose(0, treatedCount, 0);
  return options;
}

function permutationTest(observed, strata, twoSided = false) {
  if (!strata.length) return { effect: null, p: null, method: null, permutations: 0 };
  const measure = value => twoSided ? Math.abs(value) : value;
  const threshold = measure(mean(observed)) - 1e-12;
  const assignments = strata.reduce((product, options) => product * options.length, 1);
  let extreme = 0;
  let p;
  if (assignments <= EXACT_LIMIT) {
    function visit(index, sum) {
      if (index === strata.length) {
        if (measure(sum / strata.length) >= threshold) extreme++;
        return;
      }
      for (const value of strata[index]) visit(index + 1, sum + value);
    }
    visit(0, 0);
    p = extreme / assignments;
  } else {
    const draw = seededRandom(SEED);
    for (let i = 0; i < DRAWS; i++) {
      let sum = 0;
      for (const choices of strata) sum += choices[draw(choices.length)];
      if (measure(sum / strata.length) >= threshold) extreme++;
    }
    p = (extreme + 1) / (DRAWS + 1);
  }
  return {
    effect: mean(observed) * 100,
    p,
    method: assignments <= EXACT_LIMIT ? 'exact' : 'monte_carlo',
    permutations: assignments <= EXACT_LIMIT ? assignments : DRAWS
  };
}

function holm(tests) {
  const sorted = Object.values(tests).filter(test => test.p !== null).sort((a, b) => a.p - b.p);
  let max = 0;
  for (const [index, test] of sorted.entries()) {
    max = Math.min(1, Math.max(max, (sorted.length - index) * test.p));
    test.adjustedP = max;
  }
  return tests;
}

function stratifiedTest(sessions, key, levels, treated, twoSided = false) {
  const observed = [];
  const permutations = [];
  for (const session of sessions) {
    for (const level of levels) {
      const pairs = [...session.pairs.values()].filter(pair => pair[key] === level);
      const left = pairs.filter(treated).map(pair => pair.y);
      const right = pairs.filter(pair => !treated(pair)).map(pair => pair.y);
      if (!left.length || !right.length) continue;
      observed.push(mean(left) - mean(right));
      permutations.push(differences([...left, ...right], left.length));
    }
  }
  return permutationTest(observed, permutations, twoSided);
}

function legacyTests(sessions, pairs) {
  for (const pair of pairs) pair.y = mean(pair.first.map(move => Number(move.action === 'breakthrough')));
  const roleDifferences = pairs.filter(pair => pair.mode === 'tournament').map(roleDifference);
  return holm({
    h1: permutationTest(roleDifferences, roleDifferences.map(value => [value, -value])),
    h2: stratifiedTest(sessions, 'budget', [8, 12], pair => pair.mode === 'tournament'),
    h3: stratifiedTest(sessions, 'mode', ['technical', 'tournament'], pair => pair.budget === 8, true)
  });
}

function roleDifference(pair) {
  const leader = pair.first.find(move => move.start_speed === 2);
  const trailer = pair.first.find(move => move.start_speed === 0);
  return Number(trailer.action === 'breakthrough') - Number(leader.action === 'breakthrough');
}

function binomialUpperTail(successes, trials) {
  if (!successes) return 1;
  // Normalize coefficients relative to the mode to avoid overflow in n choose k.
  const center = Math.floor(trials / 2);
  let total = 1;
  let tail = Number(center >= successes);
  let weight = 1;
  for (let k = center - 1; k >= 0; k--) {
    weight *= (k + 1) / (trials - k);
    total += weight;
    if (k >= successes) tail += weight;
  }
  weight = 1;
  for (let k = center + 1; k <= trials; k++) {
    weight *= (trials - k + 1) / k;
    total += weight;
    if (k >= successes) tail += weight;
  }
  return tail / total;
}

function pilotTests(pairs) {
  const tournament = pairs.filter(pair => pair.mode === 'tournament');
  const h1 = RULESETS[2].budgets.map(budget => {
    const differences = tournament.filter(pair => pair.budget === budget).map(roleDifference);
    const positive = differences.filter(value => value > 0).length;
    const discordant = differences.filter(value => value !== 0).length;
    return {
      budget, pairs: differences.length, discordant,
      effect: differences.length ? mean(differences) * 100 : null,
      p: differences.length ? binomialUpperTail(positive, discordant) : null
    };
  });

  const leaders = tournament.filter(pair => pair.budget === 8)
    .map(pair => pair.first.find(move => move.start_speed === 2).action);
  const actions = Object.fromEntries(Object.keys(ACTIONS).map(action => {
    const count = leaders.filter(choice => choice === action).length;
    return [action, { count, share: leaders.length ? count / leaders.length : null }];
  }));
  const testCount = actions.refine.count + actions.skip.count;
  return {
    h1,
    h1Overall: h1.every(result => result.p !== null) ? Math.max(...h1.map(result => result.p)) : null,
    h2: {
      leaders: leaders.length, actions, testCount,
      effect: leaders.length ? (actions.refine.count - actions.skip.count) * 100 / leaders.length : null,
      p: testCount ? binomialUpperTail(actions.refine.count, testCount) : null
    }
  };
}

function completedMatches(pairs, totalRounds) {
  const completed = pairs.filter(pair => pair.nextRound > totalRounds);
  const breakthroughs = completed.reduce((count, pair) =>
    count + pair.moves.filter(move => move.action === 'breakthrough').length, 0);
  return { matches: completed.length, average: completed.length ? breakthroughs / completed.length : null };
}

export function buildReport({ rows, experiment, version, pilot, rehearsalReport }) {
  const sessions = new Map();
  for (const row of rows) {
    if (!row.session_id) continue;
    if (!sessions.has(row.session_id)) {
      sessions.set(row.session_id, {
        name: row.session_name, rehearsal: row.rehearsal, started: row.started_pairs, pairs: new Map()
      });
    }
    const session = sessions.get(row.session_id);
    if (row.pair_id == null) continue;
    if (!session.pairs.has(row.pair_id)) {
      session.pairs.set(row.pair_id, {
        budget: row.initial_budget, mode: row.mode, nextRound: row.next_round, first: [], moves: []
      });
    }
    if (row.gain === null) continue;
    const pair = session.pairs.get(row.pair_id);
    pair.moves.push(row);
    if (row.round === 1) pair.first.push(row);
  }

  const totalRounds = RULESETS[version].rounds;
  const design = conditionsFor(version);
  const scope = [...sessions.values()].filter(session => session.rehearsal === rehearsalReport);
  const qualifies = session => session.started > 0 && session.pairs.size === session.started &&
    [...session.pairs.values()].every(pair => pair.first.length === 2);
  const included = scope.filter(qualifies);
  const observed = pilot ? scope : included;
  const observedPairs = observed.flatMap(session => [...session.pairs.values()]);
  const eligible = observed.map(session => ({
    pairs: new Map([...session.pairs].filter(([, pair]) => pair.first.length === 2))
  }));
  const testPairs = eligible.flatMap(session => [...session.pairs.values()]);
  const allPairs = scope.flatMap(session => [...session.pairs.values()]);
  const startedPairs = scope.reduce((sum, session) => sum + session.started, 0);
  const conditions = design.map(condition => {
    const pairs = observedPairs.filter(pair => pair.budget === condition.budget && pair.mode === condition.mode);
    return {
      ...condition,
      pairs: pairs.length,
      completed: completedMatches(pairs, totalRounds),
      rounds: Array.from({ length: totalRounds }, (_, index) => {
        const round = index + 1;
        const moves = pairs.flatMap(pair => pair.moves).filter(move => move.round === round);
        return {
          round, players: moves.length,
          affordable: moves.filter(move => move.budget_before >= ACTIONS.breakthrough).length,
          breakthroughs: moves.filter(move => move.action === 'breakthrough').length
        };
      })
    };
  });

  const sessionBreakdown = [...sessions.values()].map(session => {
    const pairs = [...session.pairs.values()];
    return {
      name: session.name, rehearsal: session.rehearsal, included: !session.rehearsal && qualifies(session),
      startedPairs: session.started, firstRoundsCompleted: pairs.filter(pair => pair.first.length === 2).length,
      completedPairs: pairs.filter(pair => pair.nextRound > totalRounds).length,
      conditions: design.map(condition => ({
        ...condition, pairs: pairs.filter(pair => pair.budget === condition.budget && pair.mode === condition.mode).length
      }))
    };
  });
  return {
    experiment, version, pilot, rehearsalReport, totalRounds, startedPairs, sessionBreakdown,
    assigned: startedPairs * 2,
    firstRoundsCompleted: allPairs.filter(pair => pair.first.length === 2).length,
    completedPairs: allPairs.filter(pair => pair.nextRound > totalRounds).length,
    includedSessions: rehearsalReport ? 0 : included.length,
    excludedSessions: rehearsalReport ? 0 : scope.length - included.length,
    rehearsals: rehearsalReport ? 0 : sessions.size - scope.length,
    participants: testPairs.length * 2,
    pairs: testPairs.length,
    conditions,
    completed: completedMatches(observedPairs, totalRounds),
    tests: version === 1 ? legacyTests(eligible, testPairs) : pilotTests(testPairs)
  };
}
