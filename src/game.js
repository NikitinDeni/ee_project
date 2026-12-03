import { randomInt } from 'node:crypto';

export const TEAMS = [
  'Mercedes', 'Ferrari', 'Red Bull Racing', 'McLaren', 'Racing Bulls',
  'Alpine', 'Haas F1 Team', 'Audi', 'Williams', 'Aston Martin'
];

export const RULESETS = Object.freeze({
  1: { rounds: 3, budgets: [8, 12] },
  2: { rounds: 4, budgets: [8, 10] }
});

export const CURRENT_RULES_VERSION = 2;

export function conditionsFor(version) {
  return RULESETS[version].budgets.flatMap(budget =>
    ['technical', 'tournament'].map(mode => ({ budget, mode }))
  );
}

export const ACTIONS = Object.freeze({ skip: 0, refine: 2, breakthrough: 4 });

export function shuffle(items, draw = randomInt) {
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = draw(i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

export function assignMatches(players, draw = randomInt) {
  const conditions = conditionsFor(CURRENT_RULES_VERSION);
  const tournament = conditions.filter(condition => condition.mode === 'tournament');
  const technical = conditions.filter(condition => condition.mode === 'technical');
  const count = players.length / 2;
  let selected = tournament.slice(0, count);
  if (count === 3) selected.push(technical[draw(technical.length)]);
  if (count >= 4) selected = [...conditions];
  if (count === 5) selected.push(conditions[draw(conditions.length)]);

  const seats = shuffle(players, draw);
  return shuffle(selected, draw).map((condition, index) => {
    const leader = draw(2);
    return {
      ...condition,
      players: seats.slice(index * 2, index * 2 + 2).map((player, seat) => ({
        ...player, startSpeed: seat === leader ? 2 : 0
      }))
    };
  });
}

export function resolveAction(player, action, draw = randomInt) {
  const cost = ACTIONS[action];
  const gain = action === 'refine' ? 1 : action === 'breakthrough' && draw(10) < 3 ? 5 : 0;
  return { cost, gain, budget: player.budget - cost, speed: player.speed + gain };
}

export function score(mode, player, opponent) {
  if (mode === 'technical') return player.speed - player.start_speed;
  if (player.speed === opponent.speed) return 5;
  return player.speed > opponent.speed ? 10 : 0;
}
