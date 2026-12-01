import { $, MODES, errorText, escape, message, request } from './shared.js';

const API = '/api/admin';
let experiments = [];
let experimentId;
let detailsId;
let checked = new Set();
let detailVersion = 0;
let reportVersion = 0;
let refreshing = false;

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
  const query = checked.size ? '?sessions=' + [...checked].join(',') : '';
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

  $('report').disabled = !experiment.sessions.length;
  $('export').hidden = !experiment.sessions.length;
  $('sessions').innerHTML = experiment.sessions.length ? `
    <p class="muted">Отметьте сессии для отчёта и CSV. Если отметок нет, используются все сессии эксперимента.</p>
    <ul class="session-list">${experiment.sessions.map(session => `
      <li><label class="inline"><input type="checkbox" value="${session.id}" ${checked.has(session.id) ? 'checked' : ''}>
        <span><strong>${escape(session.name)}</strong><br><small>${session.rehearsal ? 'Репетиция' : 'Основная'} · ${session.closed_at ? 'Закрыта' : 'Открыта'}</small></span></label>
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

function showProgress(session) {
  $('session-name').textContent = session.name + (session.rehearsal ? ' · Репетиция' : '');
  $('close').hidden = Boolean(session.closed_at);
  $('progress').innerHTML = `<p class="muted">${session.closed_at ? 'Сессия закрыта' : 'Сессия открыта'}</p>
    <div class="table-wrap"><table><thead><tr><th>Пара</th><th>Условие</th><th>Готовы</th><th>Прогресс</th></tr></thead>
    <tbody>${session.pairs.map(pair => `<tr><td>${pair.number}</td>
      <td>${pair.initial_budget} · ${MODES[pair.mode]}</td><td>${pair.ready}/2</td>
      <td>${pair.round === 4 ? 'Матч завершён' : 'Раунд ' + pair.round + ' · ходов ' + pair.accepted + '/2'}</td>
    </tr>`).join('')}</tbody></table></div>`;
}

async function openSession(id) {
  const version = ++detailVersion;
  const session = await request(API + '/sessions/' + id);
  if (version !== detailVersion) return;
  detailsId = id;
  showProgress(session);
  $('links').innerHTML = `<ol class="link-list">${session.links.map((path, i) => {
    const link = escape(new URL(path, location.origin).href);
    return `<li><input type="url" aria-label="Личная ссылка ${i + 1}" value="${link}" readonly>
      <button type="button" class="secondary compact">Копировать</button></li>`;
  }).join('')}</ol>`;
  $('links').querySelectorAll('button').forEach(button => button.addEventListener('click', async () => {
    const input = button.previousElementSibling;
    try {
      await navigator.clipboard.writeText(input.value);
      message('notice', 'Ссылка скопирована.');
    } catch {
      input.select();
      message('notice', 'Ссылка выделена. Скопируйте её сочетанием Ctrl+C или ⌘C.');
    }
  }));
  $('details').hidden = false;
}

const effects = {
  h1: 'Турнир · отстающий минус лидер',
  h2: 'Турнир минус технический результат',
  h3: 'Бюджет 8 минус бюджет 12'
};
const format = (value, digits) => value === null || value === undefined ? '—' :
  value.toLocaleString('ru-RU', { maximumFractionDigits: digits });

function reportHtml(report) {
  const metrics = {
    'Назначено мест': report.assigned,
    'Пар завершили 1-й раунд': report.firstRoundsCompleted,
    'Сессий в анализе': report.includedSessions,
    'Неполных сессий исключено': report.excludedSessions,
    'Репетиций исключено': report.rehearsals,
    'Участников в анализе': report.participants,
    'Пар в анализе': report.pairs
  };
  return `<h2>${report.pilot ? 'Пилотный отчёт' : 'Отчёт по эксперименту'}</h2>
  <p class="muted">${escape(report.experiment)} · В показатели отбора входят только основные сессии.</p>
  <dl class="metrics">${Object.entries(metrics).map(([label, count]) => `<div><dt>${label}</dt><dd>${count}</dd></div>`).join('')}</dl>
  ${report.includedSessions ? '' : '<p>Для основного анализа нужна сессия, в которой все пять пар завершили первый раунд.</p>'}
  <h3>Доля прорывов по условиям</h3>
  <div class="table-wrap"><table><thead><tr><th>Условие</th><th>Пар</th><th>Раунд 1</th><th>Раунд 2</th><th>Раунд 3</th></tr></thead>
    <tbody>${report.conditions.map(row => `<tr><td>${row.budget} · ${MODES[row.mode]}</td><td>${row.pairs}</td>
      ${row.rounds.map(round => `<td>${round.players ? format(100 * round.breakthroughs / round.players, 1)
        + '% (' + round.breakthroughs + '/' + round.players + ')' : '—'}</td>`).join('')}</tr>`).join('')}</tbody>
  </table></div>
  <p class="muted">Раунды 2 и 3 — описательная статистика по раскрытым ходам в сессиях основного анализа.</p>
  <h3>Проверка гипотез по первому раунду</h3>
  <div class="table-wrap"><table><thead><tr><th>Гипотеза</th><th>Эффект, п. п.</th><th>p</th><th>p Холма</th><th>Метод</th></tr></thead>
    <tbody>${Object.entries(report.tests).map(([id, test]) => `<tr>
      <td><strong>${id.toUpperCase()}</strong> · ${effects[id]}</td><td>${format(test.effect, 2)}</td>
      <td>${format(test.p, 6)}</td><td>${format(test.adjustedP, 6)}</td>
      <td>${test.method ? (test.method === 'exact' ? 'Точный' : 'Монте-Карло') + ' · ' + format(test.permutations, 0) : '—'}</td>
    </tr>`).join('')}</tbody></table></div>
  <p class="muted">Незначимый результат означает, что данных недостаточно для вывода о наличии эффекта.</p>`;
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
  await refreshExperiments();
  await openSession(id);
});
$('experiments').addEventListener('change', () => {
  experimentId = $('experiments').value;
  detailsId = undefined;
  detailVersion++;
  checked = new Set();
  $('details').hidden = true;
  renderSessions();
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
  connected(false);
}));

setInterval(async () => {
  const id = detailsId;
  const version = detailVersion;
  if (!id || refreshing || document.hidden) return;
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
