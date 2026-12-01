import { randomBytes, randomInt } from 'node:crypto';

export const TEAMS = [
  'Mercedes', 'Ferrari', 'Red Bull Racing', 'McLaren', 'Racing Bulls',
  'Alpine', 'Haas F1 Team', 'Audi', 'Williams', 'Aston Martin'
];

export const CONDITIONS = [8, 12].flatMap(budget =>
  ['technical', 'tournament'].map(mode => ({ budget, mode }))
);

export const ACTIONS = Object.freeze({ skip: 0, refine: 2, breakthrough: 4 });

export function shuffle(items, draw = randomInt) {
  const shuffled = [...items];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = draw(i + 1);
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

export function assignSession(draw = randomInt) {
  const teams = shuffle(TEAMS, draw);
  const conditions = shuffle([...CONDITIONS, CONDITIONS[draw(CONDITIONS.length)]], draw);
  return conditions.map((condition, index) => {
    const leader = draw(2);
    return {
      ...condition,
      players: teams.slice(index * 2, index * 2 + 2).map((team, seat) => ({
        team,
        startSpeed: seat === leader ? 2 : 0,
        token: randomBytes(32).toString('base64url')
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
