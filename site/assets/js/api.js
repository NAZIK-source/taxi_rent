// Клиент существующего API (тот же origin: /api/...). Ничего не подменяет и не придумывает.
export class ApiError extends Error {
  constructor(status, message) { super(message); this.name = 'ApiError'; this.status = status; }
}

async function request(path, opts = {}) {
  let res;
  try {
    res = await fetch(path, { ...opts, headers: { Accept: 'application/json', ...(opts.headers || {}) } });
  } catch {
    throw new ApiError(0, 'Нет соединения с сервером');
  }
  let data = null;
  try { data = await res.json(); } catch { /* пустой или не JSON */ }
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || `Ошибка ${res.status}`);
  return data;
}

const qs = (params) => {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.set(k, String(v));
  return u.toString();
};

export const getMeta = () => request('/api/meta');
// Справочник марок/моделей (подсказки при вводе; фильтр по тексту работает и без него)
export const catalogSearch = (params) => request(`/api/catalog/search?${qs(params)}`);
export const getCatalogMakes = () => request('/api/catalog/makes');
export const getCatalogModels = (slug) => request('/api/catalog/makes/' + encodeURIComponent(slug) + '/models');
export const getListings = (params) => request('/api/listings?' + qs(params));
export const getListing = (id) => request('/api/listings/' + encodeURIComponent(id));
// Метка перехода из Telegram-канала (?src=tg или utm_source=telegram) действует до закрытия вкладки.
export function srcQuery() {
  try {
    const q = new URLSearchParams(location.search);
    if (q.get('src') === 'tg' || q.get('utm_source') === 'telegram') sessionStorage.setItem('tr_src', 'tg');
    return sessionStorage.getItem('tr_src') === 'tg' ? '?src=tg' : '';
  } catch { return ''; }
}
export const photoUrl = (id) => '/api/photos/' + Number(id);
export const recordView = (id) => fetch(`/api/listings/${Number(id)}/view${srcQuery()}`, { method: 'POST', keepalive: true }).catch(() => {});
export const getContact = (id, kind) =>
  request(`/api/listings/${Number(id)}/contact${srcQuery()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind }) });
