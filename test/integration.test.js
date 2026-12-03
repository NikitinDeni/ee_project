import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';
import { createPool, transact } from '../src/db.js';
import { conditionsFor, TEAMS } from '../src/game.js';

const testUrl = process.env.TEST_DATABASE_URL;
const password = randomBytes(24).toString('base64url');

function scopedDatabase() {
  const url = new URL(testUrl);
  const schema = 'grid_test_' + randomBytes(8).toString('hex');
  url.searchParams.set('options', '-csearch_path=' + schema);
  return { schema, url: url.href };
}

async function startServer(databaseUrl, settings = {}) {
  const child = spawn(process.execPath, ['src/server.js'], {
    env: {
      ...process.env, DATABASE_URL: databaseUrl, ADMIN_PASSWORD: password, PORT: '0',
      NODE_ENV: 'test', PUBLIC_BASE_URL: '', RENDER_EXTERNAL_URL: '', ...settings
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  let port;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  try {
    port = await new Promise((resolve, reject) => {
      const completed = setTimeout(() => reject(new Error('Server startup timed out: ' + stderr)), 15000);
      child.once('error', error => { clearTimeout(completed); reject(error); });
      child.once('exit', code => { clearTimeout(completed); reject(new Error('Server exited ' + code + ': ' + stderr)); });
      child.stdout.setEncoding('utf8').on('data', chunk => {
        stdout += chunk;
        const match = stdout.match(/Listening on 0\.0\.0\.0:(\d+)/);
        if (match) { clearTimeout(completed); resolve(match[1]); }
      });
    });
  } catch (error) {
    child.kill();
    throw error;
  }
  return {
    origin: 'http://127.0.0.1:' + port,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
  };
}

async function seedOldDatabase(url) {
  const pool = createPool(url);
  const oldSchema = await readFile(new URL('../migrations/001_initial.sql', import.meta.url), 'utf8');
  const experiment = randomUUID();
  const session = randomUUID();
  let activeLeader;
  let activeTrailer;
  let finishedLeader;
  try {
    await transact(pool, async client => {
      await client.query(oldSchema);
      await client.query('CREATE TABLE schema_migrations (name text PRIMARY KEY)');
      await client.query("INSERT INTO schema_migrations VALUES ('001_initial.sql')");
      await client.query("INSERT INTO experiments(id,name) VALUES ($1,'Проверка')", [experiment]);
      await client.query("INSERT INTO sessions(id,experiment_id,name,rehearsal) VALUES ($1,$2,'Старая сессия',false)",
        [session, experiment]);
      const oldConditions = [[12, 'technical'], [8, 'tournament'], [8, 'technical'],
        [8, 'tournament'], [12, 'tournament']];
      for (const [index, [budget, mode]] of oldConditions.entries()) {
        const pair = randomUUID();
        const completedRounds = index === 4 ? 3 : 2;
        await client.query('INSERT INTO pairs(id,session_id,number,initial_budget,mode,round) VALUES ($1,$2,$3,$4,$5,$6)',
          [pair, session, index + 1, budget, mode, completedRounds + 1]);
        for (const seat of [0, 1]) {
          const start = seat === 0 ? 2 : 0;
          const player = randomUUID();
          const token = randomBytes(32).toString('base64url');
          await client.query(
            `INSERT INTO players (id,pair_id,session_id,team,token,link_order,start_speed,speed,budget,ready,points)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,true,$9)`,
            [player, pair, session, TEAMS[index * 2 + seat], token, index * 2 + seat + 1, start, budget,
              completedRounds === 3 ? (start === 2 ? 10 : 0) : null]);
          for (let round = 1; round <= completedRounds; round++) {
            await client.query(`INSERT INTO moves (pair_id,player_id,round,action,cost,gain,budget_after,speed_after)
              VALUES ($1,$2,$3,'skip',0,0,$4,$5)`, [pair, player, round, budget, start]);
          }
          if (index === 0 && seat === 0) {
            activeLeader = { token };
            await client.query("INSERT INTO moves (pair_id,player_id,round,action) VALUES ($1,$2,3,'refine')",
              [pair, player]);
          }
          if (index === 0 && seat === 1) activeTrailer = { token };
          if (index === 4 && seat === 0) finishedLeader = { token };
        }
      }
    });
  } finally {
    await pool.end();
  }
  return { experiment, session, activeLeader, activeTrailer, finishedLeader };
}

test('migration from a populated version 1 database and version 2 HTTP acceptance flow', {
  skip: testUrl ? false : 'Set TEST_DATABASE_URL to run the PostgreSQL acceptance flow',
  timeout: 90000
}, async t => {
  const { schema, url } = scopedDatabase();
  const base = createPool(testUrl);
  await base.query('CREATE SCHEMA ' + schema);
  let server;
  t.after(async () => {
    await server?.stop();
    await base.query('DROP SCHEMA ' + schema + ' CASCADE');
    await base.end();
  });
  const old = await seedOldDatabase(url);
  server = await startServer(url);
  let cookie;
  async function send(path, { status = 200, auth, body } = {}) {
    const headers = {};
    if (auth === 'admin') headers.Cookie = cookie;
    else if (auth) headers.Authorization = 'Bearer ' + auth;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(server.origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10000)
    });
    const text = await response.text();
    assert.equal(response.status, status, path + ' → ' + text);
    if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
    return response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
  }

  const admin = (route, options) => send('/api/admin' + route, { auth: 'admin', ...options });
  const play = (player, route = '/state', options) => send('/api/play' + route, { auth: player.token, ...options });
  const move = (player, round, action, status) => play(player, '/move', { body: { round, action }, status });
  const ready = (player, options = {}) => play(player, '/ready', {
    body: { cost: 4, chance: 30, scoring: player.state.mode, ...options.body },
    status: options.status
  });
  const byPair = (session, number) => session.players.filter(player => player.state.number === number);
  const twoMoves = (players, round, action) => Promise.all(players.map(player => move(player, round, action)));

  assert.deepEqual(await send('/healthz'), { ok: true });
  assert.match(await send('/admin'), /Панель ведущего/);
  assert.match(await send('/play'), /Загрузка матча/);
  assert.match(await send('/assets/play.js'), /Подготовка к матчу/);
  await send('/api/admin/experiments', { status: 401 });
  await send('/api/admin/experiments', { body: { name: 'Запрещено' }, status: 401 });
  await send('/api/play/state', { status: 401 });
  await send('/api/play/state', { auth: 'x'.repeat(43), status: 404 });
  await send('/api/admin/login', { body: { password: 'wrong' }, status: 401 });
  await send('/api/admin/login', { body: { password } });
  const root = '/experiments/' + old.experiment;
  const oldDetails = await admin('/sessions/' + old.session);
  assert.equal(oldDetails.rules_version, 1);
  assert.equal(oldDetails.total_rounds, 3);
  assert.equal(oldDetails.recruitment.occupied, 10);
  assert.equal(oldDetails.links[0], '/play#' + old.activeLeader.token);
  const active = await play(old.activeLeader);
  assert.equal(active.round, 3);
  assert.equal(active.rules_version, 1);
  assert.equal(active.initial_budget, 12);
  assert.equal(active.history.length, 4);
  assert.equal(active.accepted, 'refine');
  assert.equal(active.you.points, null);
  const finished = await play(old.finishedLeader);
  assert.equal(finished.round, 4);
  assert.equal(finished.you.points, 10);
  assert.equal(finished.history.length, 6);
  await move(old.activeLeader, 4, 'skip', 400);
  await move(old.activeTrailer, 3, 'skip');
  const oldFinal = await play(old.activeLeader);
  assert.equal(oldFinal.round, 4);
  assert.equal(oldFinal.you.points, 1);
  assert.equal(oldFinal.you.budget, 10);
  assert.equal(oldFinal.history.find(item => item.round === 3 && item.side === 'you').budgetBefore, 12);
  assert.deepEqual(await play(old.finishedLeader), finished);
  const oldReport = await admin(root + '/report');
  assert.equal(oldReport.version, 1);
  assert.equal(oldReport.tests.h1.p, 1);
  assert.equal(oldReport.conditions.at(-1).budget, 12);
  const oldCsv = await admin(root + '/export.csv?version=1');
  assert.ok(oldCsv.split('\r\n').slice(1, -1).every(line => line.startsWith('1,' + old.session + ',')));

  async function newSession(name, rehearsal = false) {
    const { id } = await admin(root + '/sessions', { body: { name, rehearsal }, status: 201 });
    const path = '/sessions/' + id;
    const registration = await admin(path + '/recruitment', { body: { open: true } });
    assert.deepEqual(registration.pairs, []);
    const seats = registration.links.map(link => {
      assert.match(link, /^\/play#[A-Za-z0-9_-]{43}$/);
      return { token: link.split('#')[1] };
    });
    const queued = await Promise.all(seats.map(player => play(player)));
    assert.ok(queued.every(player => player.waiting && !player.opponent));
    const details = await admin(path + '/start', { body: {} });
    const players = await Promise.all(seats.map(async player => ({ ...player, state: await play(player) })));
    return { id, path, details, players };
  }

  const first = await newSession('Четыре раунда');
  assert.equal(first.details.rules_version, 2);
  assert.equal(first.details.total_rounds, 4);
  assert.equal(first.details.pairs.length, 5);
  assert.equal(new Set(first.details.links).size, 10);
  assert.deepEqual(first.players.map(player => player.state.you.team).sort(), [...TEAMS].sort());
  assert.deepEqual(conditionsFor(2).map(({ budget, mode }) => first.details.pairs.filter(pair =>
    pair.initial_budget === budget && pair.mode === mode).length).sort(), [1, 1, 1, 2]);
  for (const pair of first.details.pairs) {
    const players = byPair(first, pair.number);
    assert.deepEqual(players.map(player => player.state.you.startSpeed).sort(), [0, 2]);
    assert.ok(players.every(player => player.state.you.budget === pair.initial_budget &&
      player.state.rules_version === 2 && player.state.total_rounds === 4));
  }

  const special = first.details.pairs.find(pair => pair.initial_budget === 8);
  const [a, b] = byPair(first, special.number);
  await ready(a, { body: { chance: 10 }, status: 422 });
  assert.equal((await play(a)).you.ready, false);
  await ready(a);
  await move(a, 1, 'breakthrough', 409);
  await Promise.all(first.players.map(player => ready(player)));
  await move(a, 2, 'breakthrough', 409);
  await move(a, 1, 'breakthrough');
  const waiting = await play(a);
  assert.equal(waiting.accepted, 'breakthrough');
  assert.equal(waiting.you.budget, 8);
  const rivalWaiting = await play(b);
  assert.equal(rivalWaiting.accepted, null);
  assert.equal(rivalWaiting.opponent.budget, 8);
  assert.deepEqual(rivalWaiting.history, []);
  await move(a, 1, 'refine', 409);

  await server.stop();
  server = await startServer(url);
  assert.deepEqual(await play(a), waiting);
  assert.deepEqual((await admin(first.path)).links, first.details.links);
  await Promise.all([move(b, 1, 'breakthrough'), move(a, 1, 'breakthrough'), move(b, 1, 'breakthrough')]);
  const resolved = await play(a);
  assert.equal(resolved.round, 2);
  assert.equal(resolved.you.budget, 4);
  assert.equal(resolved.opponent.budget, 4);
  assert.equal(resolved.history.length, 2);
  assert.deepEqual((await move(a, 1, 'breakthrough')).accepted, { round: 1, action: 'breakthrough' });
  assert.deepEqual(await play(a), resolved);
  await move(a, 1, 'refine', 409);

  const otherPlayers = first.players.filter(player => player.state.number !== special.number);
  await twoMoves(otherPlayers, 1, 'breakthrough');
  await twoMoves(first.players, 2, 'breakthrough');
  await move(a, 3, 'refine', 422);
  assert.equal((await play(a)).accepted, null);
  await twoMoves(first.players, 3, 'skip');
  const beforeFinal = await Promise.all(first.players.map(player => play(player)));
  assert.ok(beforeFinal.every(state => state.round === 4 && state.you.points === null));
  await twoMoves(first.players, 4, 'skip');
  await move(a, 5, 'skip', 400);
  const completed = await Promise.all(first.players.map(player => play(player)));
  for (const state of completed) {
    assert.equal(state.round, 5);
    assert.equal(state.history.length, 8);
    assert.equal(state.you.budget, state.initial_budget - 8);
    const expected = state.mode === 'technical' ? state.you.speed - state.you.startSpeed :
      state.you.speed === state.opponent.speed ? 5 : state.you.speed > state.opponent.speed ? 10 : 0;
    assert.equal(state.you.points, expected);
  }
  assert.deepEqual((await move(a, 4, 'skip')).accepted, { round: 4, action: 'skip' });
  assert.deepEqual(await play(a), completed[first.players.indexOf(a)]);
  assert.ok((await admin(first.path)).pairs.every(pair => pair.round === 5));

  const second = await newSession('Выбывание после первого раунда');
  const rehearsal = await newSession('Репетиция', true);
  const incomplete = await newSession('Неполная');
  for (const session of [second, rehearsal, incomplete]) await Promise.all(session.players.map(player => ready(player)));
  await twoMoves(second.players, 1, 'refine');
  await twoMoves(rehearsal.players, 1, 'breakthrough');
  await twoMoves(byPair(incomplete, 1), 1, 'skip');
  const [pending, blocked] = byPair(incomplete, 2);
  await move(pending, 1, 'refine');
  await admin(incomplete.path + '/close', { body: {} });
  await move(blocked, 1, 'skip', 409);
  assert.equal((await move(pending, 1, 'refine')).accepted.action, 'refine');

  const pilot = await admin(root + '/report?sessions=' + first.id);
  assert.equal(pilot.pilot, true);
  assert.equal(pilot.version, 2);
  assert.equal(pilot.assigned, 10);
  const combined = await admin(root + '/report');
  assert.equal(combined.pilot, false);
  assert.equal(combined.version, 2);
  assert.equal(combined.assigned, 30);
  assert.equal(combined.firstRoundsCompleted, 11);
  assert.equal(combined.pairs, 10);
  assert.equal(combined.participants, 20);
  assert.equal(combined.includedSessions, 2);
  assert.equal(combined.excludedSessions, 1);
  assert.equal(combined.rehearsals, 1);
  const rounds = [0, 1, 2, 3].map(index => combined.conditions.reduce((total, condition) =>
    total + condition.rounds[index].players, 0));
  assert.deepEqual(rounds, [20, 10, 10, 10]);
  assert.deepEqual(combined.completed, { matches: 5, average: 4 });
  assert.equal(combined.tests.h1Overall, 1);
  assert.ok(combined.conditions.every(condition => condition.rounds[1].players === condition.rounds[1].affordable));
  assert.ok(combined.conditions.every(condition => condition.rounds[2].affordable === 0));
  const legacyView = await admin(root + '/report?version=1');
  assert.deepEqual(legacyView, oldReport);
  await admin(root + '/report?sessions=' + [first.id, old.session].join(','), { status: 400 });
  const selected = await admin(root + '/report?sessions=' + [second.id, rehearsal.id].join(','));
  assert.equal(selected.includedSessions, 1);
  assert.equal(selected.rehearsals, 1);
  const rehearsalReport = await admin(root + '/report?sessions=' + rehearsal.id);
  assert.equal(rehearsalReport.pilot, true);
  assert.equal(rehearsalReport.rehearsalReport, true);
  assert.equal(rehearsalReport.pairs, 5);
  assert.equal(rehearsalReport.tests.h2.p, null);
  assert.equal(rehearsalReport.tests.h2.actions.breakthrough.share, 1);

  const csv = await admin(root + '/export.csv');
  const [header, ...lines] = csv.trimEnd().split('\r\n');
  assert.equal(lines.length, 63);
  assert.match(header, /^rules_version,session_id,pair_id,team,/);
  assert.match(header, /budget_before,budget_after/);
  assert.ok(!header.includes('token') && !header.includes('player_id'));
  assert.ok(!first.details.links.some(link => csv.includes(link.split('#')[1])));
  const records = lines.map(line => Object.fromEntries(header.split(',').map((column, i) => [column, line.split(',')[i]])));
  assert.ok(records.every(row => row.rules_version === '2' && TEAMS.includes(row.team)));
  const pendingExport = records.find(row => row.result === 'pending');
  assert.equal(pendingExport.session_id, incomplete.id);
  assert.equal(pendingExport.action, 'refine');
  assert.equal(pendingExport.budget_before, pendingExport.initial_budget);
  assert.equal(pendingExport.budget_after, '');
  assert.equal(records.filter(row => row.session_id === rehearsal.id && row.in_primary_analysis === 'false').length, 10);
  assert.equal(records.filter(row => row.in_primary_analysis === 'true').length, 50);
  assert.ok(records.filter(row => row.action === 'breakthrough').every(row =>
    Number(row.budget_before) - Number(row.budget_after) === 4));
  const oneCsv = await admin(root + '/export.csv?sessions=' + first.id);
  assert.equal(oneCsv.trimEnd().split('\r\n').length, 41);
  const other = await admin('/experiments', { body: { name: 'Второй эксперимент' }, status: 201 });
  await admin('/experiments/' + other.id + '/report?sessions=' + first.id, { status: 404 });
});

test('QR registration is session-scoped, concurrent, and recoverable', {
  skip: testUrl ? false : 'Set TEST_DATABASE_URL to run the PostgreSQL acceptance flow',
  timeout: 90000
}, async t => {
  const { schema, url } = scopedDatabase();
  const base = createPool(testUrl);
  await base.query('CREATE SCHEMA ' + schema);
  let server;
  t.after(async () => {
    await server?.stop();
    await base.query('DROP SCHEMA ' + schema + ' CASCADE');
    await base.end();
  });
  const renderOrigin = 'https://innovation-qr-check.onrender.com';
  const production = { NODE_ENV: 'production', RENDER_EXTERNAL_URL: renderOrigin };
  server = await startServer(url, production);

  async function send(path, { cookie, token, body, status = 200 } = {}) {
    const headers = { 'X-Forwarded-Proto': 'https' };
    if (cookie) headers.Cookie = cookie;
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(server.origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10000)
    });
    if (status !== null) assert.equal(response.status, status);
    return response;
  }

  const login = await send('/api/admin/login', { body: { password } });
  const adminCookie = login.headers.get('set-cookie').split(';')[0];
  const adminRequest = (path, options) => send('/api/admin' + path, { cookie: adminCookie, ...options });
  const experiment = await (await adminRequest('/experiments', { body: { name: 'Проверка QR' }, status: 201 })).json();
  async function create(name, rehearsal = true) {
    const { id } = await (await adminRequest('/experiments/' + experiment.id + '/sessions', {
      body: { name, rehearsal }, status: 201
    })).json();
    return '/sessions/' + id;
  }
  const details = async path => (await adminRequest(path)).json();
  const recruit = async (path, open) => (await adminRequest(path + '/recruitment', { body: { open } })).json();
  const first = await create('Первая сессия');
  const second = await create('Вторая сессия');
  assert.deepEqual((await details(first)).recruitment, { open: false, occupied: 0, total: 10, url: null });
  await send('/api/admin' + first + '/recruitment', { body: { open: true }, status: 401 });
  const opened = await recruit(first, true);
  const alsoOpened = await recruit(second, true);
  assert.deepEqual(opened.recruitment, { open: true, occupied: 0, total: 10, url: opened.recruitment.url });
  assert.equal(new URL(opened.recruitment.url).origin, renderOrigin);
  assert.notEqual(opened.recruitment.url, alsoOpened.recruitment.url);
  await send('/api/admin' + first + '/qr.png', { status: 401 });
  const qr = await adminRequest(first + '/qr.png');
  assert.match(qr.headers.get('content-type'), /image\/png/);
  const png = PNG.sync.read(Buffer.from(await qr.arrayBuffer()));
  assert.equal(jsQR(new Uint8ClampedArray(png.data), png.width, png.height)?.data, opened.recruitment.url);

  const firstPage = new URL(opened.recruitment.url).pathname;
  const secondPage = new URL(alsoOpened.recruitment.url).pathname;
  const api = page => '/api' + page;
  const readState = async (page, cookie) => (await send(api(page), { cookie })).json();
  async function visit(page) {
    const response = await send(page);
    const cookies = response.headers.get('set-cookie');
    assert.match(cookies, /; HttpOnly; Secure; SameSite=Lax/i);
    assert.match(cookies, /Max-Age=31536000/i);
    if (page.startsWith('/join/')) assert.match(await response.text(), /Войти в игру/);
    return cookies.split(';')[0];
  }

  const browsers = await Promise.all(Array.from({ length: 11 }, () => visit(firstPage)));
  assert.equal(new Set(browsers).size, 11);
  assert.deepEqual(await readState(firstPage, browsers[0]), { name: 'Первая сессия', status: 'open' });
  assert.equal((await details(first)).recruitment.occupied, 0);
  await send(api(firstPage), { body: {}, status: 409 });

  const replies = await Promise.all(browsers.map(async cookie => {
    const response = await send(api(firstPage), { cookie, body: {}, status: null });
    return { cookie, status: response.status, body: await response.json() };
  }));
  const accepted = replies.filter(reply => reply.status === 200);
  assert.equal(accepted.length, 10);
  assert.equal(new Set(accepted.map(({ body }) => body.playPath)).size, 10);
  assert.deepEqual(accepted.map(({ body }) => body.team).sort(), [...TEAMS].sort());
  const rejected = replies.find(reply => reply.status !== 200);
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.error, 'Все 10 мест заняты');
  assert.equal((await readState(firstPage, rejected.cookie)).status, 'full');
  assert.deepEqual((await details(first)).recruitment, { ...opened.recruitment, open: false, occupied: 10 });
  assert.equal((await details(first)).started_at, null);
  await adminRequest(first + '/recruitment', { body: { open: true }, status: 409 });

  const { cookie, body: assigned } = accepted[0];
  const rescanned = await send(firstPage, { cookie });
  assert.equal(rescanned.headers.get('set-cookie'), null);
  assert.deepEqual(await readState(firstPage, cookie), assigned);
  assert.deepEqual(await (await send(api(firstPage), { cookie, body: {} })).json(), assigned);
  assert.equal((await readState(firstPage, null)).status, 'full');
  assert.deepEqual(await readState(secondPage, cookie), { name: 'Вторая сессия', status: 'open' });
  assert.equal((await details(second)).recruitment.occupied, 0);

  const attempts = await Promise.all(Array.from({ length: 4 }, async () =>
    (await send(api(secondPage), { cookie, body: {} })).json()));
  assert.ok(attempts.every(reply => reply.playPath === attempts[0].playPath));
  assert.notEqual(attempts[0].playPath, assigned.playPath);
  const current = attempts[0];
  const token = current.playPath.split('#')[1];
  assert.equal((await details(second)).recruitment.occupied, 1);

  const personal = alsoOpened.links.find(path => path !== current.playPath);
  const personalCookie = await visit('/play');
  await send('/api/play/state', { cookie: personalCookie, token: personal.split('#')[1] });
  assert.equal((await readState(secondPage, personalCookie)).playPath, personal);
  assert.equal((await details(second)).recruitment.occupied, 2);

  const closed = await recruit(second, false);
  assert.deepEqual(closed.recruitment, { ...alsoOpened.recruitment, open: false, occupied: 2 });
  await send(api(secondPage), { cookie: rejected.cookie, body: {}, status: 409 });
  assert.equal((await readState(secondPage, rejected.cookie)).status, 'closed');
  assert.deepEqual(await readState(secondPage, cookie), current);
  assert.equal((await (await send('/api/play/state', { cookie, token })).json()).waiting, true);
  const start = await (await adminRequest(second + '/start', { body: {} })).json();
  assert.equal(start.started_pairs, 1);

  const restored = await (await send('/api/play/state', { cookie, token })).json();
  assert.equal(restored.you.team, current.team);
  assert.equal(restored.total_rounds, 4);
  await send('/api/play/ready', { token, cookie, body: { cost: 4, chance: 30, scoring: restored.mode } });
  const rival = alsoOpened.seats.findIndex(seat => seat.team === restored.opponent.team);
  const rivalToken = alsoOpened.links[rival].split('#')[1];
  await send('/api/play/ready', { token: rivalToken, body: { cost: 4, chance: 30, scoring: restored.mode } });
  await send('/api/play/move', { token, cookie, body: { round: 1, action: 'refine' } });
  await send('/api/play/move', { token: rivalToken, body: { round: 1, action: 'skip' } });

  const replacement = await visit('/play');
  const recovered = await (await send('/api/play/state', { cookie: replacement, token })).json();
  assert.equal(recovered.you.team, current.team);
  assert.equal(recovered.history.find(move => move.side === 'you').action, 'refine');
  assert.deepEqual(await readState(secondPage, replacement), current);
  assert.equal(alsoOpened.links[rival], personal);
  assert.equal((await details(second)).recruitment.occupied, 2);

  await server.stop();
  const customOrigin = 'https://formula.example.org';
  server = await startServer(url, { ...production, PUBLIC_BASE_URL: customOrigin });
  assert.deepEqual(await readState(firstPage, cookie), assigned);
  assert.equal((await details(first)).recruitment.url, customOrigin + firstPage);
  const customQr = PNG.sync.read(Buffer.from(await (await adminRequest(first + '/qr.png')).arrayBuffer()));
  assert.equal(jsQR(new Uint8ClampedArray(customQr.data), customQr.width, customQr.height)?.data, customOrigin + firstPage);

  const sessionId = path => path.split('/').at(-1);
  const reportPath = '/experiments/' + experiment.id + '/report?sessions=';
  const reportFor = async (...paths) => (await adminRequest(reportPath + paths.map(sessionId).join(','))).json();
  const launch = async path => (await adminRequest(path + '/start', { body: {} })).json();
  const register = async (page, browser) => (await send(api(page), { cookie: browser, body: {} })).json();
  const gameState = async player => (await send('/api/play/state', player)).json();
  async function prepare(size, name = 'Участников ' + size) {
    const path = await create(name, false);
    const session = await recruit(path, true);
    const page = new URL(session.recruitment.url).pathname;
    const firstCookie = await visit(page);
    const firstPlayer = await register(page, firstCookie);
    const token = firstPlayer.playPath.split('#')[1];
    const waitingPlayer = await gameState({ token, cookie: firstCookie });
    assert.deepEqual(waitingPlayer, { waiting: true, closed_at: null, rehearsal: false, you: { team: firstPlayer.team } });
    await send('/api/play/ready', { token, cookie: firstCookie, body: { cost: 4, chance: 30, scoring: 'tournament' }, status: 409 });
    const odd = await adminRequest(path + '/start', { body: {}, status: 409 });
    assert.equal((await odd.json()).error, 'Для старта нужно чётное число участников');
    const others = await Promise.all(Array.from({ length: size - 1 }, () => visit(page)));
    const registered = await Promise.all([Promise.resolve(firstPlayer), ...others.map(browser => register(page, browser))]);
    const [started, retried] = await Promise.all([launch(path), launch(path)]);
    assert.deepEqual(retried.pairs, started.pairs);
    assert.equal(retried.started_at, started.started_at);
    assert.equal(started.started_pairs, size / 2);
    assert.equal(started.recruitment.open, false);
    const tokens = registered.map((player, index) => ({
      token: player.playPath.split('#')[1], cookie: [firstCookie, ...others][index]
    }));
    const roster = await Promise.all(tokens.map(async player => ({ ...player, state: await gameState(player) })));
    assert.deepEqual(roster.map(player => player.state.you.team).sort(), registered.map(player => player.team).sort());
    assert.ok(roster.every(player => player.state.total_rounds === 4));
    for (const pair of started.pairs) {
      assert.deepEqual(roster.filter(player => player.state.number === pair.number)
        .map(player => player.state.you.startSpeed).sort(), [0, 2]);
    }
    await Promise.all(roster.map(player => send('/api/play/ready', {
      token: player.token, cookie: player.cookie, body: { cost: 4, chance: 30, scoring: player.state.mode }
    })));
    return { path, page, started, roster };
  }

  async function playRound(players, round) {
    await Promise.all(players.map(player => send('/api/play/move', {
      token: player.token, cookie: player.cookie,
      body: { round, action: round === 1 ? (player.state.you.startSpeed === 2 ? 'refine' : 'breakthrough') : 'skip' }
    })));
  }

  await t.test('start at each even size, preserve partial reports, and freeze the roster', async () => {
    const pilots = new Map();
    for (const size of [2, 4, 6, 8, 10]) {
      const pilot = await prepare(size);
      pilots.set(size, pilot);
      const conditions = pilot.started.pairs.map(pair => pair.initial_budget + ':' + pair.mode);
      const tournament = conditions.filter(value => value.endsWith('tournament')).sort();
      assert.deepEqual([...new Set(tournament)], size === 2 ? ['8:tournament'] : ['10:tournament', '8:tournament']);
      const technical = conditions.filter(value => value.endsWith('technical')).sort();
      assert.equal(technical.length, size < 6 ? 0 : size === 6 ? 1 : size === 8 ? 2 : conditions.length - tournament.length);
      if (size === 6) assert.ok(['8:technical','10:technical'].includes(technical[0]));
      if (size >= 8) assert.deepEqual([...new Set(technical)], ['10:technical', '8:technical']);
      await playRound(pilot.roster, 1);
      if (size === 6) {
        await playRound(pilot.roster.filter(player => player.state.number === 1), 2);
      } else {
        for (const round of [2, 3, 4]) await playRound(pilot.roster, round);
        const final = await Promise.all(pilot.roster.map(gameState));
        assert.ok(final.every(state => state.round === 5 && state.history.length === 8 && state.you.points !== null));
      }
    }

    const two = await reportFor(pilots.get(2).path);
    assert.equal(two.startedPairs, 1);
    assert.equal(two.includedSessions, 1);
    assert.equal(two.tests.h1[0].p, 0.5);
    assert.equal(two.tests.h1[1].p, null);
    assert.equal(two.tests.h1Overall, null);
    const four = pilots.get(4);
    const fourReport = await reportFor(four.path);
    assert.equal(fourReport.startedPairs, 2);
    assert.equal(fourReport.firstRoundsCompleted, 2);
    assert.equal(fourReport.completedPairs, 2);
    assert.equal(fourReport.includedSessions, 1);
    assert.equal(fourReport.tests.h1Overall, 0.5);
    assert.equal(fourReport.tests.h2.p, 0.5);
    const csv = await (await adminRequest('/experiments/' + experiment.id + '/export.csv?sessions=' + sessionId(four.path))).text();
    const [, ...records] = csv.trimEnd().split('\r\n');
    assert.equal(records.length, 16);
    assert.ok(records.every(row => row.includes(',false,true,')));
    const unused = four.started.links.find(link => !four.roster.some(player => link.endsWith(player.token)));
    await send('/api/play/state', { token: unused.split('#')[1], status: 409 });
    assert.equal((await details(four.path)).recruitment.occupied, 4);

    const six = await reportFor(pilots.get(6).path);
    assert.equal(six.includedSessions, 1);
    assert.equal(six.firstRoundsCompleted, 3);
    assert.equal(six.completedPairs, 0);
    assert.deepEqual([0, 1, 2, 3].map(round => six.conditions.reduce((sum, item) => sum + item.rounds[round].players, 0)), [6, 2, 0, 0]);

    const partial = await prepare(4, 'Неполный первый раунд');
    await playRound(partial.roster.filter(player => player.state.number === 1), 1);
    const observed = await reportFor(partial.path);
    assert.equal(observed.startedPairs, 2);
    assert.equal(observed.excludedSessions, 1);
    assert.equal(observed.firstRoundsCompleted, 1);
    assert.equal(observed.conditions.reduce((sum, item) => sum + item.rounds[0].players, 0), 2);
    const combined = await reportFor(pilots.get(2).path, four.path, pilots.get(6).path, partial.path);
    assert.equal(combined.includedSessions, 3);
    assert.equal(combined.excludedSessions, 1);
    assert.equal(combined.startedPairs, 8);
    assert.equal(combined.pairs, 6);
    await server.stop();
    server = await startServer(url, { ...production, PUBLIC_BASE_URL: customOrigin });
    assert.deepEqual((await launch(four.path)).pairs.map(pair => pair.players), four.started.pairs.map(pair => pair.players));
    assert.deepEqual(await reportFor(four.path), fourReport);
  });

  await t.test('registration competing with start never leaves an accepted team outside the roster', async () => {
    const path = await create('Одновременный запрос', false);
    const opened = await recruit(path, true);
    const page = new URL(opened.recruitment.url).pathname;
    const browsers = await Promise.all(Array.from({ length: 4 }, () => visit(page)));
    await Promise.all(browsers.slice(0, 2).map(browser => register(page, browser)));
    const [start, entry] = await Promise.all([
      adminRequest(path + '/start', { body: {}, status: null }),
      send(api(page), { cookie: browsers[2], body: {}, status: null })
    ]);
    if (start.ok) {
      assert.equal((await start.json()).started_pairs, 1);
      assert.equal(entry.status, 409);
      assert.equal((await entry.json()).error, 'Набор закрыт');
    } else {
      assert.equal(start.status, 409);
      assert.equal(entry.status, 200);
      const third = await entry.json();
      await register(page, browsers[3]);
      const final = await launch(path);
      assert.equal(final.started_pairs, 2);
      assert.ok(final.pairs.some(pair => pair.players.some(player => player.team === third.team)));
    }
  });
});
