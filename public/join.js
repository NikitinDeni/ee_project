import { $, errorText, message, request } from './shared.js';
import { teamBadge, teamClass } from './teams.js';

const endpoint = '/api/join/' + location.pathname.split('/')[2];
const enter = $('enter');
let joining = false;

function render(state) {
  enter.hidden = state.status !== 'open';
  if (state.status === 'joined') {
    $('join-card').className = 'panel stack join-card team-surface ' + teamClass(state.team);
    $('team-mark').innerHTML = teamBadge(state.team);
    $('team-mark').hidden = false;
    $('title').textContent = 'Ваша команда — ' + state.team;
    $('status').textContent = 'Открываем страницу матча…';
    $('continue').href = state.playPath;
    $('continue').hidden = false;
    setTimeout(() => location.replace(state.playPath), 700);
    return;
  }
  $('title').textContent = state.name;
  $('status').textContent = {
    open: 'Нажмите кнопку, чтобы занять место и получить команду.',
    full: 'Все 10 мест заняты',
    closed: 'Набор закрыт'
  }[state.status];
}

async function load() {
  render(await request(endpoint));
}

enter.addEventListener('click', async () => {
  if (joining) return;
  joining = true;
  enter.disabled = true;
  message('error');
  try {
    render(await request(endpoint, { body: {} }));
  } catch (error) {
    message('error', errorText(error));
    if (error.status === 409) {
      try {
        await load();
        if (enter.hidden) message('error');
      } catch {
        // Keep the registration error visible if the new state cannot be loaded.
      }
    }
  } finally {
    joining = false;
    enter.disabled = false;
  }
});

try {
  await load();
} catch (error) {
  $('status').textContent = '';
  message('error', errorText(error));
}
