export const MODES = { technical: 'Технический результат', tournament: 'Турнир' };
export const ACTIONS = {
  skip: { name: 'Пропуск', cost: 0, rule: 'Без прироста скорости' },
  refine: { name: 'Доработка', cost: 2, rule: 'Гарантированно +1 к скорости' },
  breakthrough: { name: 'Прорыв', cost: 4, rule: '+5 к скорости с шансом 30%' }
};

export const $ = id => document.getElementById(id);
export const escape = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);

export function message(id, text = '') {
  const box = $(id);
  box.hidden = !text;
  box.textContent = text;
}

export async function request(url, { body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error ?? 'Запрос не выполнен.');
    error.status = response.status;
    throw error;
  }
  return result;
}

export function errorText(error) {
  return error.status ? error.message : 'Связь с сервером прервалась. Попробуйте ещё раз.';
}
