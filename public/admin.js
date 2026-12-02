import { $, ACTIONS, MODES, errorText, escape, message, request } from './shared.js';

const API = '/api/admin';
let experiments = [];
let experimentId;
let detailsId;
let reportRulesVersion;
let checked = new Set();
let detailVersion = 0;
let reportVersion = 0;
let refreshing = false;
let recruitmentUpdating = false;

function connected(ok) {
  $('login').hidden = ok;
  $('workspace').hidden = !ok;
  $('logout').hidden = !ok;
  if (!ok) {
    detailsId = undefined;
    detailVersion++;
    reportVersion++;
    $('details').hidden = true;
    $('links').replaceChildren();
    $('report-panel').replaceChildren();
    $('report-panel').hidden = true;
  }
}

async function act(button, task) {
  if (button) button.disabled = true;
  message('error');
  message('notice');
  try {
    await task();
  } catch (error) {
    if (error.status === 401) connected(false);
    message('error', errorText(error));
  } finally {
    if (button) button.disabled = false;
  }
}

function handleForm(id, task) {
  const form = $(id);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void act(form.querySelector('button'), () => task(new FormData(form), form));
  });
}

function updateScope() {
  const params = new URLSearchParams();
  if (reportRulesVersion) params.set('version', reportRulesVersion);
  if (checked.size) params.set('sessions', [...checked].join(','));
  const query = params.size ? '?' + params : '';
  $('export').href = API + '/experiments/' + experimentId + '/export.csv' + query;
  $('report-panel').hidden = true;
  reportVersion++;
  return query;
}

function renderSessions() {
  const experiment = experiments.find(item => item.id === experimentId);
  $('new-session').hidden = !experiment;
  $('sessions-panel').hidden = !experiment;
  if (!experiment) return;

  const versions = [...new Set(experiment.sessions.map(session => session.rules_version))].sort((a, b) => b - a);
  if (!versions.includes(reportRulesVersion)) {
    reportRulesVersion = versions[0];
    checked.clear();
  }
  $('version-filter').hidden = !versions.length;
  $('report-version').innerHTML = versions.map(version => `<option value="${version}">Версия ${version}</option>`).join('');
  if (reportRulesVersion) $('report-version').value = reportRulesVersion;
  const sessions = experiment.sessions.filter(session => session.rules_version === reportRulesVersion);
  $('report').disabled = !sessions.length;
  $('export').hidden = !sessions.length;
  $('sessions').innerHTML = sessions.length ? `
    <p class="muted">Отметьте сессии для отчёта и CSV. Без отметок будут выбраны все сессии этой версии. Для отдельного отчёта по репетиции отметьте только её.</p>
    <ul class="session-list">${sessions.map(session => `
      <li><label class="inline"><input type="checkbox" value="${session.id}" ${checked.has(session.id) ? 'checked' : ''}>
        <span><strong>${escape(session.name)}</strong><br><small>${session.rehearsal ? 'Репетиция' : 'Основная'} · ${session.closed_at ? 'Закрыта' : 'Открыта'} · Версия ${session.rules_version}</small></span></label>
        <button type="button" class="secondary compact" data-id="${session.id}">Открыть</button></li>`).join('')}</ul>`
    : '<p class="muted">Сессий пока нет.</p>';
  $('sessions').querySelectorAll('input').forEach(input => input.addEventListener('change', () => {
    if (input.checked) checked.add(input.value);
    else checked.delete(input.value);
    updateScope();
  }));
  $('sessions').querySelectorAll('button').forEach(button => button.addEventListener('click',
    () => void act(button, () => openSession(button.dataset.id))));
  updateScope();
}

async function refreshExperiments(preferred = experimentId) {
  experiments = await request(API + '/experiments');
  experimentId = experiments.some(item => item.id === preferred) ? preferred : experiments[0]?.id;
  $('experiments').innerHTML = experiments.length
    ? experiments.map(item => `<option value="${item.id}">${escape(item.name)}</option>`).join('')
    : '<option>Нет экспериментов</option>';
  if (experimentId) $('experiments').value = experimentId;
  $('experiments').disabled = !experiments.length;
  renderSessions();
  connected(true);
}

async function copyLink(input) {
  try {
    await navigator.clipboard.writeText(input.value);
    message('notice', 'Ссылка скопирована.');
  } catch {
    input.select();
    message('notice', 'Ссылка выделена. Скопируйте её сочетанием Ctrl+C или ⌘C.');
  }
}

function showRecruitment(session) {
  const { open, occupied, total, url } = session.recruitment;
  const full = occupied === total;
  const state = full ? 'Все места заняты' : open ? 'Набор открыт' : 'Набор закрыт';
  const label = state + ' · Занято мест ' + occupied + '/' + total;
  if ($('recruitment-status').textContent !== label) $('recruitment-status').textContent = label;
  const toggle = $('recruitment-toggle');
  toggle.dataset.open = String(open);
  toggle.textContent = open ? 'Закрыть набор' : 'Открыть набор';
  toggle.disabled = recruitmentUpdating || Boolean(session.closed_at) || full;
  $('join-share').hidden = !url;
  $('join-url').value = url ?? '';
  const qr = $('join-qr');
  const src = API + '/sessions/' + session.id + '/qr.png';
  if (!url) qr.removeAttribute('src');
  else if (qr.getAttribute('src') !== src) qr.src = src;
}

function showProgress(session) {
  showRecruitment(session);
  $('session-name').textContent = session.name + (session.rehearsal ? ' · Репетиция' : '');
  const rounds = session.total_rounds;
  $('close').hidden = Boolean(session.closed_at);
  $('progress').innerHTML = `<p class="muted">${session.closed_at ? 'Сессия закрыта' : 'Сессия открыта'} · Версия ${session.rules_version} · Раундов ${rounds}</p>
    <div class="table-wrap"><table><thead><tr><th>Пара</th><th>Условие</th><th>Готовы</th><th>Прогресс</th></tr></thead>
    <tbody>${session.pairs.map(pair => `<tr><td>${pair.number}</td>
      <td>${pair.initial_budget} · ${MODES[pair.mode]}</td><td>${pair.ready}/2</td>
      <td>${pair.round > rounds ? 'Матч завершён' : 'Раунд ' + pair.round + ' из ' + rounds + ' · ходов ' + pair.accepted + '/2'}</td>
    </tr>`).join('')}</tbody></table></div>`;
}

async function openSession(id) {
  const version = ++detailVersion;
  const session = await request(API + '/sessions/' + id);
  if (version !== detailVersion) return;
  detailsId = id;
  showProgress(session);
  $('links').innerHTML = `<ol class="link-list seat-links">${session.links.map((path, i) => {
    const link = escape(new URL(path, location.origin).href);
    return `<li><label>${escape(session.seats[i].team)}<input type="url" value="${link}" readonly></label>
      <button type="button" class="secondary compact">Копировать</button></li>`;
  }).join('')}</ol>`;
  $('links').querySelectorAll('button').forEach(button => button.addEventListener('click',
    () => void copyLink(button.parentElement.querySelector('input'))));
  $('details').hidden = false;
}

const effects = {
  h1: 'Турнир · отстающий минус лидер',
  h2: 'Турнир минус технический результат',
  h3: 'Бюджет 8 минус бюджет 12'
};
const format = (value, digits) => value === null || value === undefined ? '—' :
  value.toLocaleString('ru-RU', { maximumFractionDigits: digits });

function legacyReport(report) {
  return `  <h3>Доля прорывов по условиям</h3>
  <div class="table-wrap"><table><thead><tr><th>Условие</th><th>Пар</th><th>Раунд 1</th><th>Раунд 2</th><th>Раунд 3</th></tr></thead>
    <tbody>${report.conditions.map(row => `<tr><td>${row.budget} · ${MODES[row.mode]}</td><td>${row.pairs}</td>
      ${row.rounds.map(round => `<td>${round.players ? format(100 * round.breakthroughs / round.players, 1)
        + '% (' + round.breakthroughs + '/' + round.players + ')' : '—'}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>
  <p class="muted">Раунды 2 и 3 — описательная статистика по раскрытым ходам в выбранных сессиях, вошедших в отчёт.</p>
  <h3>Проверка гипотез по первому раунду</h3>
  <div class="table-wrap"><table><thead><tr><th>Гипотеза</th><th>Эффект, п. п.</th><th>p</th><th>p Холма</th><th>Метод</th></tr></thead>
    <tbody>${Object.entries(report.tests).map(([id, test]) => `<tr>
      <td><strong>${id.toUpperCase()}</strong> · ${effects[id]}</td><td>${format(test.effect, 2)}</td>
      <td>${format(test.p, 6)}</td><td>${format(test.adjustedP, 6)}</td>
      <td>${test.method ? (test.method === 'exact' ? 'Точный' : 'Монте-Карло') + ' · ' + format(test.permutations, 0) : '—'}</td>
    </tr>`).join('')}</tbody></table></div>
  <p class="muted">Незначимый результат означает, что данных недостаточно для вывода о наличии эффекта.</p>`;
}


function nextPilotReport(report) {
  const { h1, h1Overall, h2 } = report.tests;
  const percentage = share => share === null ? '—' : format(share * 100, 1) + '%';
  return `<h3>H1 · Основная гипотеза</h3>
  <p>Прорыв в первом раунде турнира. Эффект — отстающий минус лидер. Односторонний точный парный тест.</p>
  <div class="table-wrap"><table>
    <thead><tr><th>Бюджет</th><th>Пар</th><th>Пар с разным выбором прорыва</th><th>Эффект, п. п.</th><th>p</th></tr></thead>
    <tbody>${h1.map(row => `<tr><td>${row.budget}</td><td>${row.pairs}</td><td>${row.discordant}</td>
      <td>${format(row.effect, 2)}</td><td>${row.pairs ? format(row.p, 6) : 'Нет пар'}</td></tr>`).join('')}</tbody>
  </table></div>
  <p><strong>p для вывода при обоих бюджетах</strong> · ${h1Overall === null ? 'Недоступно' : format(h1Overall, 6)}</p>
  <h3>H2 · Дополнительная проверка</h3>
  <p>Выбор лидеров турнирных пар с бюджетом 8 в первом раунде. Лидеров — ${h2.leaders}.</p>
  <div class="table-wrap"><table>
    <thead><tr><th>Действие</th><th>Число ходов</th><th>Доля среди всех лидеров</th></tr></thead>
    <tbody>${Object.entries(h2.actions).map(([action, row]) =>
      `<tr><td>${ACTIONS[action].name}</td><td>${row.count}</td><td>${percentage(row.share)}</td></tr>`).join('')}</tbody>
  </table></div>
  <p>Доработка минус пропуск · ${format(h2.effect, 2)} п. п.</p>
  <p>${h2.testCount ? 'Односторонний точный тест · p = ' + format(h2.p, 6) + ' · ходов в тесте ' + h2.testCount
    : 'Для теста нет наблюдений: среди лидеров не было доработок или пропусков.'}</p>
  <h3>Ходы и доступность прорыва</h3>
  <div class="table-wrap"><table>
    <thead><tr><th>Условие</th><th>Раунд</th><th>Сыграли ход</th><th>Бюджет до хода ≥ 4</th><th>Выбрали прорыв</th></tr></thead>
    <tbody>${report.conditions.flatMap(row => row.rounds.map(round => `<tr>
      <td>${row.budget} · ${MODES[row.mode]}</td><td>${round.round}</td><td>${round.players}</td>
      <td>${round.affordable}</td><td>${round.breakthroughs}</td></tr>`)).join('')}</tbody>
  </table></div>
  <h3>Прорывы за завершённый матч</h3>
  <div class="table-wrap"><table>
    <thead><tr><th>Условие</th><th>Завершённых матчей</th><th>Среднее число прорывов пары</th></tr></thead>
    <tbody>${report.conditions.map(row => `<tr><td>${row.budget} · ${MODES[row.mode]}</td>
      <td>${row.completed.matches}</td><td>${format(row.completed.average, 2)}</td></tr>`).join('')}
      <tr><th>Все условия</th><td>${report.completed.matches}</td><td>${format(report.completed.average, 2)}</td></tr></tbody>
  </table></div>`;
}

function reportHtml(report) {
  const metrics = {
    'Назначено мест': report.assigned,
    'Пар завершили 1-й раунд': report.firstRoundsCompleted,
    'Сессий в отчёте': report.includedSessions,
    'Неполных сессий исключено': report.excludedSessions,
    'Репетиций исключено': report.rehearsals,
    'Участников в отчёте': report.participants,
    'Пар в отчёте': report.pairs
  };
  return `<h2>${report.pilot ? 'Пилотный отчёт' : 'Отчёт по эксперименту'}${report.rehearsalReport ? ' · Репетиция' : ''}</h2>
  <p class="muted">${escape(report.experiment)} · Версия правил ${report.version} ·
    ${report.rehearsalReport ? 'Данные отдельной репетиции' : 'Основные сессии'}</p>
  <dl class="metrics">${Object.entries(metrics).map(([label, count]) => `<div><dt>${label}</dt><dd>${count}</dd></div>`).join('')}</dl>
  ${report.includedSessions ? '' : report.rehearsalReport ? '<p>Первый раунд ещё не завершила ни одна пара.</p>'
    : '<p>Для основного анализа нужна сессия, в которой все пять пар завершили первый раунд.</p>'}
  ${report.version === 1 ? legacyReport(report) : nextPilotReport(report)}`;
}

handleForm('login', async (data, form) => {
  await request(API + '/login', { body: { password: data.get('password') } });
  form.reset();
  await refreshExperiments();
});
handleForm('new-experiment', async (data, form) => {
  const experiment = await request(API + '/experiments', { body: { name: data.get('name') } });
  form.reset();
  checked = new Set();
  reportRulesVersion = undefined;
  detailsId = undefined;
  detailVersion++;
  $('details').hidden = true;
  await refreshExperiments(experiment.id);
});
handleForm('new-session', async (data, form) => {
  const { id } = await request(API + '/experiments/' + experimentId + '/sessions', {
    body: { name: data.get('name'), rehearsal: data.has('rehearsal') }
  });
  form.reset();
  reportRulesVersion = undefined;
  await refreshExperiments();
  await openSession(id);
});
$('experiments').addEventListener('change', () => {
  experimentId = $('experiments').value;
  detailsId = undefined;
  detailVersion++;
  checked = new Set();
  reportRulesVersion = undefined;
  $('details').hidden = true;
  renderSessions();
});
$('report-version').addEventListener('change', () => {
  reportRulesVersion = Number($('report-version').value);
  checked.clear();
  renderSessions();
});
$('copy-join-url').addEventListener('click', () => void copyLink($('join-url')));
$('recruitment-toggle').addEventListener('click', () => {
  const id = detailsId;
  if (!id || recruitmentUpdating) return;
  const version = ++detailVersion;
  const button = $('recruitment-toggle');
  const open = button.dataset.open !== 'true';
  recruitmentUpdating = true;
  button.disabled = true;
  void act(null, async () => {
    let session;
    try {
      session = await request(API + '/sessions/' + id + '/recruitment', { body: { open } });
    } finally {
      recruitmentUpdating = false;
      if (version === detailVersion && id === detailsId) {
        if (session) showProgress(session);
        else button.disabled = false;
      }
    }
  });
});
$('close').addEventListener('click', () => {
  const id = detailsId;
  if (!id || !confirm('Закрыть сессию? После закрытия новые ходы не принимаются.')) return;
  void act($('close'), async () => {
    await request(API + '/sessions/' + id + '/close', { body: {} });
    await refreshExperiments();
    if (detailsId === id) await openSession(id);
  });
});
$('report').addEventListener('click', () => void act($('report'), async () => {
  const query = updateScope();
  const version = reportVersion;
  const report = await request(API + '/experiments/' + experimentId + '/report' + query);
  if (version !== reportVersion) return;
  $('report-panel').innerHTML = reportHtml(report);
  $('report-panel').hidden = false;
  $('report-panel').scrollIntoView({ block: 'start' });
}));
$('logout').addEventListener('click', () => void act($('logout'), async () => {
  await request(API + '/logout', { body: {} });
  experiments = [];
  checked = new Set();
  reportRulesVersion = undefined;
  connected(false);
}));

setInterval(async () => {
  const id = detailsId;
  const version = detailVersion;
  if (!id || refreshing || recruitmentUpdating || document.hidden) return;
  refreshing = true;
  try {
    const session = await request(API + '/sessions/' + id);
    if (version === detailVersion && id === detailsId) showProgress(session);
  } catch (error) {
    if (error.status === 401) connected(false);
  } finally {
    refreshing = false;
  }
}, 2500);

try {
  await refreshExperiments();
} catch (error) {
  if (error.status !== 401) message('error', errorText(error));
  connected(false);
}
