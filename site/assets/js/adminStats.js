import { mountStats } from './statsView.js?v=594c5d9b3c';
const HDR = { 'X-Requested-With': 'taxirent-web', 'X-TaxiRent-Client': 'web' };
async function load(url) {
  let r = await fetch(url, { headers: HDR, credentials: 'same-origin', cache: 'no-store' });
  if (r.status === 401 && (await fetch('/api/web/auth/refresh', { method: 'POST', headers: HDR, credentials: 'same-origin' })).ok) r = await fetch(url, { headers: HDR, credentials: 'same-origin', cache: 'no-store' });
  return r;
}
mountStats(document.getElementById('stats'), { base: '/api/web/admin/stats', admin: true, load });
