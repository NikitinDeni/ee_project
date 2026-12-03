import { $, ACTIONS, MODES, errorText, escape, message, request } from './shared.js';
import { teamBadge, teamClass } from './teams.js';

const token = location.hash.slice(1);
window.addEventListener('hashchange', () => location.reload());
const validToken = /^[A-Za-z0-9_-]{43}$/.test(token);
const game = $('game');
let rendered = '';
let saving = false;
let polling = false;
let version = 0;
let stopped = !validToken;

function scoring(mode) {
  return mode === 'technical'
    ? 'Ваши баллы равны конечной скорости минус начальная.'
    : 'Сравниваются конечные скорости. За победу — 10 баллов, за ничью — по 5, за поражение — 0.';
}

function teamCard(seat, title) {
  return `<article class="team-card panel team-surface ${teamClass(seat.team)}">
    <div class="team-heading">
      ${teamBadge(seat.team)}
      <div><p class="team-role">${title} · ${seat.startSpeed === 2 ? 'Лидер' : 'Отстающий'}</p>
        <h2>${escape(seat.team)}</h2></div>
    </div>
    <dl class="telemetry"><div><dt>Скорость</dt><dd>${seat.speed}</dd></div>
      <div><dt>Бюджет</dt><dd>${seat.budget}</dd></div></dl>
  </article>`;
}

function quiz(state) {
  return `<section class="panel stack">
    <h2>Правила матча</h2>
    <p>Вы играете с одним соперником. Раундов в матче — ${state.total_rounds}. В каждом раунде выберите одно действие в пределах бюджета.</p>
    <ul class="rules">${Object.values(ACTIONS).map(action =>
      `<li><strong>${action.name}</strong><span>Цена ${action.cost} · ${action.rule}</span></li>`).join('')}</ul>
    <p>Цена списывается даже при неудаче. Попытки прорыва независимы. Скорость и бюджет переходят в следующий раунд. В конце матча остаток бюджета не приносит баллов.</p>
    <p>Подтверждённый ход фиксируется. Сервер покажет оба хода и их исходы после выбора обоих участников.</p>
    <form id="quiz" class="stack section-divider">
      <h2>Контрольные вопросы</h2>
      <label>Сколько стоит неудачный прорыв?
        <select name="cost" required>
          <option value="">Выберите ответ</option><option>0</option><option>2</option><option>4</option>
        </select>
      </label>
      <label>Каков шанс успеха следующего прорыва после неудачи?
        <select name="chance" required>
          <option value="">Выберите ответ</option><option value="10">10%</option>
          <option value="30">30%</option><option value="60">60%</option>
        </select>
      </label>
      <label>Как в вашей паре рассчитываются баллы?
        <select name="scoring" required>
          <option value="">Выберите ответ</option>
          <option value="technical">Конечная скорость минус начальная</option>
          <option value="tournament">10 за победу, 5 за ничью, 0 за поражение</option>
          <option value="budget">Остаток бюджета</option>
        </select>
      </label>
      <button>Проверить и подтвердить готовность</button>
    </form>
  </section>`;
}

function roundForm(state) {
  return `<form id="move" class="panel stack">
    <fieldset><legend>Ваше действие</legend>
      <div class="actions">${Object.entries(ACTIONS).map(([id, action]) => {
        const disabled = action.cost > state.you.budget;
        return `<label class="action"><input type="radio" name="action" value="${id}" required ${disabled ? 'disabled' : ''}>
          <span><strong>${action.name}</strong><small>${action.rule}${disabled ? ' · Не хватает бюджета' : ''}</small></span>
          <span class="cost">${action.cost}<small>цена</small></span></label>`;
      }).join('')}</div>
    </fieldset>
    <button>Подтвердить ход</button>
  </form>`;
}

function history(state) {
  if (!state.history.length) return '';
  return `<section class="panel stack"><h2>История матча</h2><div class="table-wrap">
    <table><thead><tr><th>Раунд</th><th>Команда</th><th>Ход</th><th>Прирост</th><th>Скорость</th><th>Бюджет до и после</th></tr></thead>
    <tbody>${state.history.map(move => `<tr><td>${move.round}</td><td>${escape(state[move.side].team)}</td>
      <td>${ACTIONS[move.action].name}${move.action === 'breakthrough' ? (move.gain ? ' · успех' : ' · неудача') : ''}</td>
      <td>+${move.gain}</td><td>${move.speed}</td><td>${move.budgetBefore} → ${move.budget}</td></tr>`).join('')}</tbody></table>
  </div></section>`;
}

function render(state) {
  // Opponent readiness does not replace the quiz while the participant is answering it.
  const signature = JSON.stringify(state.waiting ? state :
    { ...state, opponent: { ...state.opponent, ready: state.you.ready && state.opponent.ready } });
  if (signature === rendered) return;
  rendered = signature;
  if (state.waiting) {
    game.innerHTML = `<section class="panel stack waiting-card team-surface ${teamClass(state.you.team)}">
      <div class="team-heading">${teamBadge(state.you.team)}
        <div><p class="team-role">Ваша команда</p><h1>${escape(state.you.team)}</h1></div>
      </div>
      <p role="status">${state.closed_at ? 'Ведущий завершил сессию.' : 'Ожидаем старта. Ведущий запустит матч, после чего здесь появятся условия и контрольные вопросы.'}</p>
    </section>`;
    if (state.closed_at) stopped = true;
    return true;
  }
  const complete = state.round > state.total_rounds;
  const ready = state.you.ready && state.opponent.ready;
  const title = complete ? 'Матч завершён' : state.closed_at ? 'Сессия закрыта' :
    ready ? 'Раунд ' + state.round + ' из ' + state.total_rounds : 'Подготовка к матчу';
  const waiting = state.accepted
    ? 'Ваш ход принят, ждём соперника. Ваш выбор — «' + ACTIONS[state.accepted].name + '».'
    : 'Вы готовы. Ждём, пока соперник ответит на контрольные вопросы.';
  let main = '';
  if (complete) {
    main = `<section class="panel result team-surface ${teamClass(state.you.team)}">
      <div class="team-heading">${teamBadge(state.you.team)}
        <div><p class="team-role">Ваш результат</p><h2>${escape(state.you.team)}</h2></div>
      </div>
      <div class="result-score"><strong>${state.you.points}</strong><span>итоговых баллов</span></div>
      <p class="muted">Сыграно раундов — ${state.total_rounds}.</p>
    </section>`;
  }
  else if (state.closed_at) main = '<p class="panel status">Ведущий завершил сессию.</p>';
  else if (!state.you.ready) main = quiz(state);
  else if (!ready || state.accepted) main = `<p class="panel status" role="status">${waiting}</p>`;
  else main = roundForm(state);

  const teams = `<section class="teams" aria-label="Состояние команд">
    ${teamCard(state.you, 'Ваша команда')}${teamCard(state.opponent, 'Соперник')}
  </section>`;
  const active = ready && !state.closed_at && !complete;
  const content = complete ? main + teams :
    active ? `<div class="race-grid">${teams}${main}</div>` : teams + main;
  const budget = active ? '' : ' · Стартовый бюджет ' + state.initial_budget;
  const scoreRule = active && state.mode === 'tournament'
    ? 'По конечной скорости · победа 10, ничья 5, поражение 0.'
    : scoring(state.mode);
  game.innerHTML = `<div class="stack">
    <header class="match-heading"><p class="meta">${state.rehearsal ? 'Репетиция · ' : ''}${MODES[state.mode]}${budget}</p>
      <h1>${title}</h1><p class="muted">${scoreRule}</p></header>
    ${content}${history(state)}
  </div>`;
  $('quiz')?.addEventListener('submit', event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void update('ready', { cost: Number(data.get('cost')), chance: Number(data.get('chance')), scoring: data.get('scoring') });
  });
  $('move')?.addEventListener('submit', event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void update('move', { round: state.round, action: data.get('action') });
  });
  if (complete || state.closed_at) stopped = true;
  return true;
}

async function update(endpoint = 'state', body) {
  if (stopped || saving || (!body && polling)) return;
  const current = body ? ++version : version;
  if (body) saving = true;
  else polling = true;
  const button = game.querySelector('form button');
  if (button && body) button.disabled = true;
  try {
    const result = await request('/api/play/' + endpoint, { token, body });
    if (current !== version) return;
    if (render(endpoint === 'move' ? result.state : result) || body || $('error').dataset.kind === 'network') message('error');
  } catch (error) {
    if (current !== version) return;
    const terminal = error.status === 401 || error.status === 404;
    if (terminal) {
      stopped = true;
      game.innerHTML = '<h1>Матч недоступен</h1>';
    }
    $('error').dataset.kind = error.status ? 'input' : 'network';
    message('error', errorText(error));
  } finally {
    if (body) saving = false;
    else polling = false;
    if (button && body) button.disabled = false;
  }
}

if (validToken) {
  await update();
  const timer = setInterval(() => stopped ? clearInterval(timer) : void update(), 1800);
} else {
  game.innerHTML = '<h1>Личная ссылка</h1><p>Откройте ссылку участника, которую выдал ведущий.</p>';
}
