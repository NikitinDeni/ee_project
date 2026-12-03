import test from 'node:test';
import assert from 'node:assert/strict';
import { TEAMS } from '../src/game.js';
import { TEAM_STYLES, teamBadge, teamClass } from '../public/teams.js';

function components(hex) {
  return hex.slice(1).match(/../g).map(channel => Number.parseInt(channel, 16) / 255);
}

function luminance(rgb) {
  const values = rgb.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722;
}

function contrast(rgbA, rgbB) {
  const [a, b] = [luminance(rgbA) + 0.05, luminance(rgbB) + 0.05];
  return Math.max(a, b) / Math.min(a, b);
}

test('all ten teams have distinct fallback marks and readable card colors', () => {
  assert.deepEqual(TEAM_STYLES.map(team => team.name).sort(), [...TEAMS].sort());
  assert.equal(new Set(TEAM_STYLES.map(team => team.code)).size, 10);
  for (const team of TEAM_STYLES) {
    const shade = components(team.shade);
    const accent = components(team.accent);
    const stripe = shade.map((value, index) => value * 0.79 + accent[index] * 0.21);
    assert.ok(contrast(components('#e1dcdf'), stripe) >= 4.5, team.name + ' role');
    assert.ok(contrast(accent, shade) >= 4.5, team.name + ' budget');
    assert.ok(contrast(components('#181317'), accent) >= 4.5, team.name + ' badge');
    assert.equal(teamClass(team.name), 'team-' + team.key);
    assert.ok(teamBadge(team.name).includes('>' + team.code + '</span>'));
    assert.equal(team.icon, '/assets/team-icons/' + team.key + '.svg');
  }
});
