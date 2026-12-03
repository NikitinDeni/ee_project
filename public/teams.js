export const TEAM_STYLES = [
  { name: 'Mercedes', key: 'mercedes', code: 'MER', accent: '#61e7d4', shade: '#15332d' },
  { name: 'Ferrari', key: 'ferrari', code: 'FER', accent: '#ff6268', shade: '#491b25' },
  { name: 'Red Bull Racing', key: 'red-bull', code: 'RBR', accent: '#879fff', shade: '#202b49' },
  { name: 'McLaren', key: 'mclaren', code: 'MCL', accent: '#ffad63', shade: '#462a19' },
  { name: 'Racing Bulls', key: 'racing-bulls', code: 'RCB', accent: '#afbaff', shade: '#2d3051' },
  { name: 'Alpine', key: 'alpine', code: 'ALP', accent: '#ff8cc1', shade: '#3b2443' },
  { name: 'Haas F1 Team', key: 'haas', code: 'HAS', accent: '#f5f3f5', shade: '#30313b' },
  { name: 'Audi', key: 'audi', code: 'AUD', accent: '#f4a1ac', shade: '#38242b' },
  { name: 'Williams', key: 'williams', code: 'WIL', accent: '#71baff', shade: '#203454' },
  { name: 'Aston Martin', key: 'aston-martin', code: 'AST', accent: '#6ee2ad', shade: '#143829' }
].map(team => ({ ...team, icon: '/assets/team-icons/' + team.key + '.svg' }));

const teams = new Map(TEAM_STYLES.map(team => [team.name, team]));

export function teamClass(name) {
  const team = teams.get(name);
  return team ? 'team-' + team.key : '';
}

export function teamBadge(name) {
  return `<span class="team-badge" aria-hidden="true"><span>${teams.get(name)?.code ?? '—'}</span></span>`;
}
