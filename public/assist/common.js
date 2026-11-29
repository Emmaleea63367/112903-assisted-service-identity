export const getToken = () => localStorage.getItem('assist-token') ?? '';
export const setToken = token => localStorage.setItem('assist-token', token);
export const clearToken = () => localStorage.removeItem('assist-token');

export async function api(path, { method = 'GET', body } = {}) {
  const reply = await fetch(path, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${getToken()}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await reply.json().catch(() => ({}));
  if (!reply.ok) throw new Error(data.error ?? `请求失败（${reply.status}）`);
  return data;
}

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

export function fmt(iso) {
  return iso ? new Date(iso).toLocaleString() : '—';
}

export function toast(message, kind = 'info') {
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.textContent = message;
  document.body.append(node);
  setTimeout(() => node.remove(), 3600);
}

export function openEvents(path, onEvent) {
  const source = new EventSource(`${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(getToken())}`);
  source.onmessage = () => onEvent('message', null);
  for (const type of ['draft', 'suggestion', 'suggestion-status', 'session', 'session-ended', 'confirmation', 'submission', 'board']) {
    source.addEventListener(type, event => onEvent(type, JSON.parse(event.data)));
  }
  return source;
}

export const FIELD_LABELS = {
  name: '取件联系人姓名',
  phone: '联系号码',
  desk: '领取点',
  addressLabel: '地址本地化写法',
};

export const SESSION_REASONS = {
  'customer-ended': '顾客已结束协助',
  handoff: '已交班',
  'assignment-end': '分配已结束',
};
