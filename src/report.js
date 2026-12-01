import { CONDITIONS } from './game.js';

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
      observed.push(mean(left) - mean(right));
      permutations.push(differences([...left, ...right], left.length));
    }
  }
  return permutationTest(observed, permutations, twoSided);
}

export function buildReport(rows, pilot) {
  const sessions = new Map();
  for (const row of rows) {
    if (!row.session_id) continue;
    if (!sessions.has(row.session_id)) {
      sessions.set(row.session_id, { rehearsal: row.rehearsal, pairs: new Map() });
    }
    const session = sessions.get(row.session_id);
    if (!session.pairs.has(row.pair_id)) {
      session.pairs.set(row.pair_id, {
        budget: row.initial_budget, mode: row.mode, nextRound: row.next_round, moves: []
      });
    }
    if (row.gain !== null) session.pairs.get(row.pair_id).moves.push(row);
  }
  const main = [...sessions.values()].filter(session => !session.rehearsal);
  const allPairs = main.flatMap(session => [...session.pairs.values()]);
  const included = main.filter(session =>
    session.pairs.size === 5 && [...session.pairs.values()].every(pair => pair.nextRound > 1)
  );
  const includedPairs = included.flatMap(session => [...session.pairs.values()]);
  for (const pair of includedPairs) {
    const first = pair.moves.filter(move => move.round === 1);
    pair.y = mean(first.map(move => Number(move.action === 'breakthrough')));
    pair.roleDifference =
      Number(first.find(move => move.start_speed === 0).action === 'breakthrough') -
      Number(first.find(move => move.start_speed === 2).action === 'breakthrough');
  }
  const roleDifferences = includedPairs.filter(pair => pair.mode === 'tournament').map(pair => pair.roleDifference);
  const tests = holm({
    h1: permutationTest(roleDifferences, roleDifferences.map(value => [value, -value])),
    h2: stratifiedTest(included, 'budget', [8, 12], pair => pair.mode === 'tournament'),
    h3: stratifiedTest(included, 'mode', ['technical', 'tournament'], pair => pair.budget === 8, true)
  });
  const conditions = CONDITIONS.map(condition => {
    const pairs = includedPairs.filter(pair => pair.budget === condition.budget && pair.mode === condition.mode);
    return {
      ...condition,
      pairs: pairs.length,
      rounds: [1, 2, 3].map(round => {
        const moves = pairs.flatMap(pair => pair.moves).filter(move => move.round === round);
        return { round, players: moves.length, breakthroughs: moves.filter(move => move.action === 'breakthrough').length };
      })
    };
  });
  return {
    experiment: rows[0].experiment_name,
    pilot,
    assigned: allPairs.length * 2,
    firstRoundsCompleted: allPairs.filter(pair => pair.nextRound > 1).length,
    includedSessions: included.length,
    excludedSessions: main.length - included.length,
    rehearsals: sessions.size - main.length,
    participants: includedPairs.length * 2,
    pairs: includedPairs.length,
    conditions,
    tests
  };
}
