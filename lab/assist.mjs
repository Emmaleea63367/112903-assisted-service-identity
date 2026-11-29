import { createServer } from 'node:http';
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { openFeeds } from './feeds.mjs';

// 可授予导译的显示字段。联系号码永不进入协助范围，只能由顾客本人在自己的视图更正。
const VIEW_FIELDS = ['name', 'desk', 'addressLabel'];
// 实际交给取件方、必须由顾客本人确认的三项。
const CONFIRM_FIELDS = ['name', 'phone', 'desk'];

const STATIC_ROOT = new URL('../public/assist/', import.meta.url);
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

function send(response, status, data) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(data));
}

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function readBody(request) {
  const parts = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16384) fail(413, '请求太大');
    parts.push(chunk);
  }
  if (!parts.length) return {};
  try {
    return JSON.parse(Buffer.concat(parts));
  } catch {
    fail(400, '无法识别请求');
  }
}

// 读取各资料源并逐条验签，任何一条不符都拒绝启动。
async function loadSources(origin) {
  const index = await (await fetch(`${origin}/sources`)).json();
  const sources = new Map();
  for (const { id, actions = [] } of index) {
    const key = await (await fetch(`${origin}/sources/${id}/key`)).json();
    const envelopes = await (await fetch(`${origin}/sources/${id}/records`)).json();
    const records = envelopes.map(envelope => {
      const ok = verify(
        null,
        Buffer.from(envelope.payload, 'ascii'),
        createPublicKey({ key, format: 'jwk' }),
        Buffer.from(envelope.signature, 'base64url'),
      );
      if (!ok) fail(502, `资料源 ${id} 的签名无法验真`);
      const { issuer, ...record } = JSON.parse(Buffer.from(envelope.payload, 'base64url'));
      if (issuer !== id) fail(502, `资料源 ${id} 的签发者不符`);
      return record;
    });
    sources.set(id, { records, actions });
  }
  return sources;
}

export async function openAssist(options = {}) {
  const pickupDelayMs = options.pickupDelayMs ?? Number(process.env.PICKUP_DELAY_MS ?? 4000);
  const pollMs = options.pollMs ?? 700;
  const deskPasscode = options.deskPasscode ?? process.env.DESK_PASSCODE ?? 'desk-demo';

  let feedsOrigin = options.feedsOrigin ?? process.env.FEEDS_ORIGIN ?? null;
  let ownedFeeds = null;
  if (!feedsOrigin) {
    ownedFeeds = await openFeeds(0);
    feedsOrigin = `http://127.0.0.1:${ownedFeeds.address().port}`;
  }
  const sources = await loadSources(feedsOrigin);
  const staff = sources.get('staff').records;

  // 演练时钟：从资料源最晚的时刻起走，使分配截止等时刻可与运行事件比较。
  const stamps = [];
  for (const { records } of sources.values()) {
    for (const record of records) {
      for (const key of ['at', 'receivedAt', 'observedAt']) {
        if (record[key]) stamps.push(Date.parse(record[key]));
      }
    }
  }
  const clockBase = stamps.length ? Math.max(...stamps) : Date.now();
  const clockReal = Date.now();
  const nowIso = () => new Date(clockBase + (Date.now() - clockReal)).toISOString();

  // ---------- 运行状态 ----------

  const parcels = new Map();
  const tokens = new Map();
  const audit = [];
  const bookings = new Map(); // 本地演练取件端的登记
  let sessionSeq = 0;

  const triple = draft => ({ name: draft.name, phone: draft.phone, desk: draft.desk });
  const sameTriple = (a, b) => a && b && CONFIRM_FIELDS.every(field => a[field] === b[field]);

  // 任何交付字段的变化都让既有确认永久失效；把值改回原样也不会恢复旧确认。
  function applyEdit(parcel, field, value, at, causeId) {
    if (parcel.draft[field] === value) return false;
    parcel.draft[field] = value;
    for (const confirmation of parcel.confirmations.values()) {
      if (confirmation.status === 'valid') {
        confirmation.status = 'invalidated';
        confirmation.invalidatedAt = at;
        confirmation.cause = { fact: causeId, field };
      }
    }
    return true;
  }

  function histSession(parcel, actor) {
    const id = `hist-${actor}`;
    if (!parcel.histSessions.has(id)) {
      parcel.histSessions.set(id, {
        id, assistant: actor, scope: [], canSuggest: [], status: 'ended',
        reason: 'assignment-end', since: null, endedAt: null, historical: true,
      });
    }
    return parcel.histSessions.get(id);
  }

  // 从资料源还原：预约档案 → 草稿；编辑记录 → 建议、确认、提交；取件回执 → 提交结果。
  for (const appt of sources.get('appointment').records) {
    parcels.set(appt.id, {
      id: appt.id,
      customer: appt.customer,
      locale: appt.locale,
      addressLabel: appt.addressLabel,
      draft: { name: appt.name, phone: appt.phone, desk: appt.desk },
      suggestions: new Map(),
      confirmations: new Map(),
      submissions: new Map(),
      sessions: new Map(),
      histSessions: new Map(),
      handoffTo: null,
      suggestionSeq: 0,
    });
  }
  const facts = [...sources.get('draft-inputs').records].sort((a, b) => (a.at < b.at ? -1 : 1));
  for (const fact of facts) {
    const parcel = parcels.get(fact.parcel);
    if (!parcel) continue;
    if (fact.scope === 'interpreter') {
      const session = histSession(parcel, fact.actor);
      parcel.suggestions.set(fact.id, {
        id: fact.id, sessionId: session.id, actor: fact.actor,
        field: fact.field, value: fact.value, at: fact.at,
        status: 'pending', decidedAt: null, origin: 'imported',
      });
    } else if (fact.proposal) {
      const suggestion = parcel.suggestions.get(fact.proposal);
      if (suggestion && suggestion.status === 'pending') {
        suggestion.status = 'accepted';
        suggestion.decidedAt = fact.at;
        applyEdit(parcel, suggestion.field, suggestion.value, fact.at, fact.id);
      }
    } else if (fact.confirmation) {
      const id = fact.confirmation;
      parcel.confirmations.set(id, {
        id, values: triple(parcel.draft), at: fact.at,
        status: 'valid', invalidatedAt: null, cause: null,
      });
      parcel.submissions.set(id, {
        id, confirmationId: id, values: triple(parcel.draft), at: fact.at,
        status: 'processing', receipt: null, origin: 'seed',
      });
    } else if (fact.field) {
      applyEdit(parcel, fact.field, fact.value, fact.at, fact.id);
    }
  }
  for (const record of sources.get('pickup').records) {
    const parcel = parcels.get(record.parcel);
    if (!parcel) continue;
    let submission = parcel.submissions.get(record.submission);
    if (!submission) {
      submission = {
        id: record.submission, confirmationId: null, values: null, at: record.receivedAt,
        status: 'processing', receipt: null, origin: 'feed',
      };
      parcel.submissions.set(submission.id, submission);
    }
    submission.receipt = { receivedAt: record.receivedAt, observedAt: record.observedAt, status: record.status };
    submission.status = record.status;
  }

  function log(actor, role, action, parcel, detail = {}) {
    // 记录只写标识与状态，从不写入联系方式本身。
    audit.push({ at: nowIso(), actor, role, action, parcel, detail });
    if (audit.length > 500) audit.shift();
  }

  // ---------- 实时推送（与重新打开走同一范围约束） ----------

  const streams = { customers: new Map(), sessions: new Map(), desk: new Set() };

  function sseOpen(request, response) {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    response.write(': ok\n\n');
  }
  function sseSend(response, event, data) {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  function track(map, key, response) {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(response);
    request_cleanup(map, key, response);
  }
  function request_cleanup(map, key, response) {
    response.on('close', () => {
      const set = map.get(key);
      if (set) {
        set.delete(response);
        if (!set.size) map.delete(key);
      }
    });
  }
  const emitCustomer = (who, event, data) => {
    for (const res of streams.customers.get(who) ?? []) sseSend(res, event, data);
  };
  const emitSession = (sessionId, event, data) => {
    for (const res of streams.sessions.get(sessionId) ?? []) sseSend(res, event, data);
  };
  const emitDesk = () => {
    for (const res of streams.desk) sseSend(res, 'board', { at: nowIso() });
  };
  const heartbeat = setInterval(() => {
    for (const res of streams.desk) res.write(': ping\n\n');
    for (const set of streams.customers.values()) for (const res of set) res.write(': ping\n\n');
    for (const set of streams.sessions.values()) for (const res of set) res.write(': ping\n\n');
  }, 25000);
  heartbeat.unref();

  // ---------- 领域操作 ----------

  const activeSession = parcel =>
    [...parcel.sessions.values()].find(session => session.status === 'active') ?? null;

  const findSession = (parcel, id) =>
    parcel.sessions.get(id) ?? parcel.histSessions.get(id) ?? null;

  function locateSession(id) {
    for (const parcel of parcels.values()) {
      const session = findSession(parcel, id);
      if (session) return { parcel, session };
    }
    return { parcel: null, session: null };
  }

  function endSession(parcel, session, reason) {
    if (session.status !== 'active') return;
    session.status = 'ended';
    session.reason = reason;
    session.endedAt = nowIso();
    log(session.assistant, 'interpreter', 'session-end', parcel.id, { session: session.id, reason });
    emitSession(session.id, 'session-ended', { reason });
    for (const res of streams.sessions.get(session.id) ?? []) res.end();
    streams.sessions.delete(session.id);
    emitCustomer(parcel.customer, 'session', { parcel: parcel.id });
    emitDesk();
  }

  // 分配到期即交班：旧端不能再收到更新，也不能再写建议。
  const sweeper = setInterval(() => {
    for (const parcel of parcels.values()) {
      const session = activeSession(parcel);
      if (session && Date.parse(session.until) <= Date.parse(nowIso())) {
        endSession(parcel, session, 'assignment-end');
      }
    }
  }, 5000);
  sweeper.unref();

  function assessment(parcel) {
    const submissions = [...parcel.submissions.values()].sort((a, b) => (a.at < b.at ? -1 : 1));
    const latest = submissions[submissions.length - 1] ?? null;
    const valid = [...parcel.confirmations.values()]
      .find(c => c.status === 'valid' && sameTriple(c.values, parcel.draft));
    return {
      latestSubmission: latest ? { id: latest.id, state: latest.status } : null,
      retryMode: latest ? 'query' : 'none',
      draftMode: valid ? 'ready-to-submit' : 'needs-confirmation',
      validConfirmationId: valid?.id ?? null,
    };
  }

  const pubSession = session => ({
    id: session.id, assistant: session.assistant, scope: session.scope,
    status: session.status, reason: session.reason, since: session.since, endedAt: session.endedAt,
  });

  function customerView(parcel) {
    return {
      parcel: parcel.id,
      customer: parcel.customer,
      locale: parcel.locale,
      addressLabel: parcel.addressLabel,
      draft: { ...parcel.draft },
      confirmFields: CONFIRM_FIELDS,
      suggestions: [...parcel.suggestions.values()].map(s => ({
        ...s,
        source: (() => {
          const session = findSession(parcel, s.sessionId);
          return {
            actor: s.actor, origin: s.origin,
            sessionStatus: session?.status ?? 'ended',
            reason: session?.reason ?? null,
          };
        })(),
      })),
      confirmations: [...parcel.confirmations.values()],
      submissions: [...parcel.submissions.values()],
      sessions: [...parcel.sessions.values(), ...parcel.histSessions.values()].map(pubSession),
      activeSession: (session => session ? pubSession(session) : null)(activeSession(parcel)),
      handoffTo: parcel.handoffTo,
      assignments: staff
        .filter(a => a.parcel === parcel.id)
        .map(a => ({ ...a, expired: Date.parse(a.until) <= Date.parse(nowIso()) })),
      assessment: assessment(parcel),
    };
  }

  // 导译视图：只含顾客授予的字段；号码与确认、提交内容一律不出现。
  function interpreterView(parcel, session) {
    const fields = {};
    for (const field of session.scope) {
      fields[field] = field === 'addressLabel' ? parcel.addressLabel : parcel.draft[field];
    }
    return {
      sessionId: session.id,
      parcel: parcel.id,
      customer: parcel.customer,
      locale: parcel.locale,
      status: session.status,
      since: session.since,
      until: session.until,
      scope: session.scope,
      canSuggest: session.canSuggest,
      fields,
      suggestions: [...parcel.suggestions.values()]
        .filter(s => s.actor === session.assistant)
        .map(s => ({ id: s.id, field: s.field, value: s.value, status: s.status, at: s.at, decidedAt: s.decidedAt })),
    };
  }

  // 客服视图：分配与追踪所需的状态，不含任何交付字段的值。
  function deskView(parcel) {
    const current = assessment(parcel);
    const session = activeSession(parcel);
    const confirmations = [...parcel.confirmations.values()].sort((a, b) => (a.at < b.at ? -1 : 1));
    const lastConfirmation = confirmations[confirmations.length - 1] ?? null;
    return {
      parcel: parcel.id,
      customer: parcel.customer,
      locale: parcel.locale,
      session: session
        ? { status: 'active', assistant: session.assistant, scope: session.scope, since: session.since }
        : { status: 'none' },
      pendingSuggestions: [...parcel.suggestions.values()].filter(s => s.status === 'pending').length,
      confirmation: lastConfirmation
        ? { state: lastConfirmation.status, id: lastConfirmation.id }
        : { state: 'none' },
      latestSubmission: current.latestSubmission,
      retryMode: current.retryMode,
      draftMode: current.draftMode,
      handoffTo: parcel.handoffTo,
    };
  }

  function notifyDraft(parcel, field) {
    emitCustomer(parcel.customer, 'draft', { parcel: parcel.id });
    const session = activeSession(parcel);
    if (session && session.scope.includes(field)) {
      emitSession(session.id, 'draft', { fields: { [field]: parcel.draft[field] } });
    }
    emitDesk();
  }

  // ---------- 本地演练取件端 ----------

  function pickupBook({ submission, parcel, values, simulate }) {
    const booking = {
      submission, parcel, values,
      receivedAt: nowIso(), completedAt: null,
      status: 'processing',
      outcome: simulate === 'unavailable' ? 'unavailable' : 'accepted',
    };
    bookings.set(submission, booking);
    const timer = setTimeout(() => {
      if (booking.status === 'processing') {
        booking.status = booking.outcome;
        booking.completedAt = nowIso();
      }
    }, pickupDelayMs);
    timer.unref?.();
    return booking;
  }

  function pickupObserve(submission) {
    const booking = bookings.get(submission);
    if (!booking || booking.status === 'processing') return null;
    return { receivedAt: booking.receivedAt, observedAt: nowIso(), status: booking.status };
  }

  function attachReceipt(parcel, submission) {
    const receipt = pickupObserve(submission.id);
    if (!receipt) return false;
    // 回执只落到当时那一份提交上，与后来的草稿改动无关。
    submission.receipt = receipt;
    submission.status = receipt.status;
    log('pickup-side', 'pickup', 'receipt', parcel.id, { submission: submission.id, status: receipt.status });
    emitCustomer(parcel.customer, 'submission', { parcel: parcel.id });
    emitDesk();
    return true;
  }

  const poller = setInterval(() => {
    for (const parcel of parcels.values()) {
      for (const submission of parcel.submissions.values()) {
        if (submission.origin === 'runtime' && submission.status === 'processing') {
          attachReceipt(parcel, submission);
        }
      }
    }
  }, pollMs);
  poller.unref();

  // ---------- 路由 ----------

  const routes = [];
  const route = (method, pattern, handler, opts = {}) => {
    routes.push({ method, parts: pattern.split('/').filter(Boolean), handler, opts });
  };

  const authOf = (request, url) => {
    const header = request.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : url.searchParams.get('token');
    return token ? tokens.get(token) ?? null : null;
  };

  const ownParcel = (auth, id) => {
    const parcel = parcels.get(id);
    if (!parcel) fail(404, '没有此预约');
    if (parcel.customer !== auth.who) fail(403, '不是本人的预约');
    return parcel;
  };

  route('GET', '/api/health', () => ({ status: 'ok', at: nowIso() }));

  // 顾客登录：对照身份提供方的本地会话记录，并取回一次挑战签认。
  route('POST', '/api/login/customer', async (request, response, params, body) => {
    const { who, sessionRef } = body;
    const record = sources.get('customers').records
      .find(r => r.who === who && r.sessionRef === sessionRef);
    if (!record) fail(401, '本地会话核对失败');
    let proof = null;
    if (sources.get('customers').actions.includes('proof')) {
      const challenge = randomUUID();
      const reply = await fetch(`${feedsOrigin}/sources/customers/proof`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ challenge, context: `assist-login:${who}` }),
      });
      if (!reply.ok) fail(502, '身份提供方证明不可用');
      const envelope = await reply.json();
      const key = await (await fetch(`${feedsOrigin}/sources/customers/key`)).json();
      const ok = verify(
        null,
        Buffer.from(envelope.payload, 'ascii'),
        createPublicKey({ key, format: 'jwk' }),
        Buffer.from(envelope.signature, 'base64url'),
      );
      const payload = ok ? JSON.parse(Buffer.from(envelope.payload, 'base64url')) : {};
      if (payload.challenge !== challenge) fail(502, '身份提供方证明不符');
      proof = { challenge, context: payload.context };
    }
    const token = randomUUID();
    tokens.set(token, { role: 'customer', who, sessionRef, proof, at: nowIso() });
    log(who, 'customer', 'login', null, { sessionRef });
    return { token, who };
  });

  // 导译登录：独立登录，只确认其在分配表内；能否协助取决于顾客授予。
  route('POST', '/api/login/interpreter', async (request, response, params, body) => {
    const { assistant } = body;
    const assignments = staff.filter(a => a.assistant === assistant);
    if (!assignments.length) fail(401, '没有此导译的分配');
    const token = randomUUID();
    tokens.set(token, { role: 'interpreter', assistant, at: nowIso() });
    log(assistant, 'interpreter', 'login', null, {});
    return { token, assistant, assignments };
  });

  route('POST', '/api/login/desk', async (request, response, params, body) => {
    if (body.passcode !== deskPasscode) fail(401, '客服口令不符');
    const token = randomUUID();
    tokens.set(token, { role: 'desk', at: nowIso() });
    log('desk', 'desk', 'login', null, {});
    return { token };
  });

  route('POST', '/api/logout', async (request, response, params, body, auth) => {
    if (auth) {
      const header = request.headers.authorization ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : null;
      if (token) tokens.delete(token);
    }
    return { ok: true };
  });

  // ---------- 顾客端 ----------

  route('GET', '/api/me/parcels', async (request, response, params, body, auth) => {
    return [...parcels.values()].filter(p => p.customer === auth.who).map(customerView);
  }, { role: 'customer' });

  route('GET', '/api/me/parcels/:parcel', async (request, response, params, body, auth) => {
    return customerView(ownParcel(auth, params.parcel));
  }, { role: 'customer' });

  route('POST', '/api/me/parcels/:parcel/draft', async (request, response, params, body, auth) => {
    const parcel = ownParcel(auth, params.parcel);
    const { field, value } = body;
    if (!CONFIRM_FIELDS.includes(field)) fail(400, '该字段不在可编辑范围');
    if (typeof value !== 'string' || !value.trim() || value.length > 120) fail(400, '取值不合适');
    if (applyEdit(parcel, field, value.trim(), nowIso(), `edit-${randomUUID().slice(0, 8)}`)) {
      log(auth.who, 'customer', 'draft-edit', parcel.id, { field });
      notifyDraft(parcel, field);
    }
    return customerView(parcel);
  }, { role: 'customer' });

  // 明确同意：顾客授予当班导译有限的协助范围。
  route('POST', '/api/me/parcels/:parcel/consent', async (request, response, params, body, auth) => {
    const parcel = ownParcel(auth, params.parcel);
    if (activeSession(parcel)) fail(409, '已有进行中的协助，请先结束或交班');
    const { assistant, scope } = body;
    const assignment = staff.find(a => a.assistant === assistant && a.parcel === parcel.id);
    if (!assignment) fail(404, '该导译未被分配到此预约');
    if (Date.parse(assignment.until) <= Date.parse(nowIso())) fail(409, '该导译的分配已结束');
    if (!Array.isArray(scope) || !scope.length || scope.some(f => !VIEW_FIELDS.includes(f))) {
      fail(400, '协助范围不合适');
    }
    const session = {
      id: `as-${++sessionSeq}`,
      assistant,
      scope: [...new Set(scope)],
      canSuggest: assignment.canSuggest.filter(f => scope.includes(f)),
      status: 'active',
      reason: null,
      since: nowIso(),
      endedAt: null,
      until: assignment.until,
      locale: assignment.locale,
    };
    parcel.sessions.set(session.id, session);
    parcel.handoffTo = null;
    log(auth.who, 'customer', 'consent', parcel.id, { assistant, scope: session.scope, session: session.id });
    emitCustomer(parcel.customer, 'session', { parcel: parcel.id });
    emitDesk();
    return { session: pubSession(session) };
  }, { role: 'customer' });

  // 顾客可以随时结束协助，自己继续办理。
  route('POST', '/api/me/parcels/:parcel/sessions/:session/end', async (request, response, params, body, auth) => {
    const parcel = ownParcel(auth, params.parcel);
    const session = parcel.sessions.get(params.session);
    if (!session) fail(404, '没有此协助会话');
    endSession(parcel, session, 'customer-ended');
    return customerView(parcel);
  }, { role: 'customer' });

  const decide = decision => async (request, response, params, body, auth) => {
    const parcel = ownParcel(auth, params.parcel);
    const suggestion = parcel.suggestions.get(params.suggestion);
    if (!suggestion) fail(404, '没有此建议');
    if (suggestion.status !== 'pending') fail(409, '该建议已被处理');
    suggestion.status = decision;
    suggestion.decidedAt = nowIso();
    log(auth.who, 'customer', 'suggestion-decide', parcel.id, { suggestion: suggestion.id, field: suggestion.field, decision });
    if (decision === 'accepted') {
      applyEdit(parcel, suggestion.field, suggestion.value, nowIso(), suggestion.id);
      notifyDraft(parcel, suggestion.field);
    }
    const session = findSession(parcel, suggestion.sessionId);
    if (session) emitSession(session.id, 'suggestion-status', { id: suggestion.id, status: decision });
    emitCustomer(parcel.customer, 'suggestion', { parcel: parcel.id });
    emitDesk();
    return customerView(parcel);
  };
  route('POST', '/api/me/parcels/:parcel/suggestions/:suggestion/accept', decide('accepted'), { role: 'customer' });
  route('POST', '/api/me/parcels/:parcel/suggestions/:suggestion/reject', decide('rejected'), { role: 'customer' });

  // 顾客本人确认当前要交给取件方的三项。确认只绑定确认那一刻的组合。
  route('POST', '/api/me/parcels/:parcel/confirm', async (request, response, params, body, auth) => {
    const parcel = ownParcel(auth, params.parcel);
    const existing = [...parcel.confirmations.values()]
      .find(c => c.status === 'valid' && sameTriple(c.values, parcel.draft));
    if (existing) return { confirmation: existing, reused: true };
    const letter = String.fromCharCode(65 + parcel.confirmations.size);
    const id = `req-${parcel.id.replace(/\D/g, '')}-${letter}`;
    const confirmation = {
      id, values: triple(parcel.draft), at: nowIso(),
      status: 'valid', invalidatedAt: null, cause: null,
    };
    parcel.confirmations.set(id, confirmation);
    log(auth.who, 'customer', 'confirm', parcel.id, { confirmation: id });
    emitCustomer(parcel.customer, 'confirmation', { parcel: parcel.id });
    emitDesk();
    return { confirmation, reused: false };
  }, { role: 'customer' });

  // 提交只接受仍有效且与当前草稿一致的确认；同一确认重复提交等于查询原提交。
  route('POST', '/api/me/parcels/:parcel/submit', async (request, response, params, body, auth) => {
    const parcel = ownParcel(auth, params.parcel);
    const confirmation = parcel.confirmations.get(body.confirmationId);
    if (!confirmation) fail(404, '没有此确认');
    if (confirmation.status !== 'valid') fail(409, '该确认已随改动失效，请重新确认');
    if (!sameTriple(confirmation.values, parcel.draft)) fail(409, '草稿在确认后又有变化，请重新确认');
    let submission = parcel.submissions.get(confirmation.id);
    if (!submission) {
      submission = {
        id: confirmation.id, confirmationId: confirmation.id, values: { ...confirmation.values },
        at: nowIso(), status: 'processing', receipt: null, origin: 'runtime',
      };
      parcel.submissions.set(submission.id, submission);
      pickupBook({ submission: submission.id, parcel: parcel.id, values: submission.values, simulate: body.simulate });
      log(auth.who, 'customer', 'submit', parcel.id, { submission: submission.id, confirmation: confirmation.id });
      emitCustomer(parcel.customer, 'submission', { parcel: parcel.id });
      emitDesk();
    }
    return { submission };
  }, { role: 'customer' });

  // 重试 = 查询前一次提交的结果，不会生成新组合。
  route('POST', '/api/me/parcels/:parcel/submissions/:submission/refresh', async (request, response, params, body, auth) => {
    const parcel = ownParcel(auth, params.parcel);
    const submission = parcel.submissions.get(params.submission);
    if (!submission) fail(404, '没有此提交');
    if (!submission.receipt && submission.origin === 'runtime') attachReceipt(parcel, submission);
    return { submission, assessment: assessment(parcel) };
  }, { role: 'customer' });

  route('GET', '/api/me/events', async (request, response) => {
    sseOpen(request, response);
    const auth = authOf(request, new URL(request.url, 'http://localhost'));
    track(streams.customers, auth.who, response);
  }, { role: 'customer', sse: true });

  // ---------- 导译端 ----------

  route('GET', '/api/assistant/sessions', async (request, response, params, body, auth) => {
    const mine = [];
    for (const parcel of parcels.values()) {
      for (const session of [...parcel.sessions.values(), ...parcel.histSessions.values()]) {
        if (session.assistant === auth.assistant) {
          mine.push({ ...pubSession(session), parcel: parcel.id, customer: parcel.customer });
        }
      }
    }
    return mine;
  }, { role: 'interpreter' });

  const ownActiveSession = (auth, id) => {
    const { parcel, session } = locateSession(id);
    if (!session) fail(404, '没有此协助会话');
    if (session.assistant !== auth.assistant) fail(403, '不是本人的协助会话');
    if (session.status !== 'active') fail(403, '协助已结束或已交班');
    return { parcel, session };
  };

  route('GET', '/api/assistant/sessions/:session', async (request, response, params, body, auth) => {
    const { parcel, session } = ownActiveSession(auth, params.session);
    return interpreterView(parcel, session);
  }, { role: 'interpreter' });

  route('POST', '/api/assistant/sessions/:session/suggest', async (request, response, params, body, auth) => {
    const { parcel, session } = ownActiveSession(auth, params.session);
    const { field, value } = body;
    if (!session.canSuggest.includes(field)) fail(403, '该字段不在可建议范围');
    if (typeof value !== 'string' || !value.trim() || value.length > 120) fail(400, '取值不合适');
    const id = `sg-${parcel.id.replace(/\D/g, '')}-${String(++parcel.suggestionSeq).padStart(2, '0')}`;
    const suggestion = {
      id, sessionId: session.id, actor: session.assistant,
      field, value: value.trim(), at: nowIso(),
      status: 'pending', decidedAt: null, origin: 'live',
    };
    parcel.suggestions.set(id, suggestion);
    log(session.assistant, 'interpreter', 'suggest', parcel.id, { suggestion: id, field, session: session.id });
    emitCustomer(parcel.customer, 'suggestion', { parcel: parcel.id });
    emitDesk();
    return { suggestion };
  }, { role: 'interpreter' });

  route('GET', '/api/assistant/sessions/:session/events', async (request, response, params) => {
    const { session } = ownActiveSession(authOf(request, new URL(request.url, 'http://localhost')), params.session);
    sseOpen(request, response);
    track(streams.sessions, session.id, response);
  }, { role: 'interpreter', sse: true });

  // ---------- 客服端 ----------

  route('GET', '/api/desk/board', async () => ({
    at: nowIso(),
    parcels: [...parcels.values()].map(deskView),
    staff,
  }), { role: 'desk' });

  route('GET', '/api/desk/audit', async () => [...audit].reverse(), { role: 'desk' });

  // 交班：结束旧会话；新导译仍需顾客授予范围后才能看到内容。
  route('POST', '/api/desk/parcels/:parcel/handoff', async (request, response, params, body, auth) => {
    const parcel = parcels.get(params.parcel);
    if (!parcel) fail(404, '没有此预约');
    const session = activeSession(parcel);
    if (!session) fail(409, '当前没有进行中的协助');
    const { toAssistant } = body;
    if (toAssistant === session.assistant) fail(400, '新导译与当班相同');
    const assignment = staff.find(a => a.assistant === toAssistant && a.parcel === parcel.id);
    if (!assignment) fail(404, '该导译未被分配到此预约');
    if (Date.parse(assignment.until) <= Date.parse(nowIso())) fail(409, '该导译的分配已结束');
    const from = session.assistant;
    endSession(parcel, session, 'handoff');
    parcel.handoffTo = { assistant: toAssistant, at: nowIso() };
    log('desk', 'desk', 'handoff', parcel.id, { from, to: toAssistant });
    emitCustomer(parcel.customer, 'session', { parcel: parcel.id });
    emitDesk();
    return deskView(parcel);
  }, { role: 'desk' });

  route('GET', '/api/desk/events', async (request, response) => {
    sseOpen(request, response);
    streams.desk.add(response);
    response.on('close', () => streams.desk.delete(response));
  }, { role: 'desk', sse: true });

  // ---------- 本地演练取件端（合成数据，供演练台查看） ----------

  route('POST', '/pickup-side/bookings', async (request, response, params, body) => {
    const { submission, parcel, values, simulate } = body;
    if (!submission || !parcel || !values) fail(400, '缺少提交要素');
    if (bookings.has(submission)) return bookings.get(submission);
    return pickupBook({ submission, parcel, values, simulate });
  });

  route('GET', '/pickup-side/bookings', async () => [...bookings.values()]);

  route('GET', '/pickup-side/bookings/:submission', async (request, response, params) => {
    const booking = bookings.get(params.submission);
    if (!booking) fail(404, '没有此登记');
    return booking;
  });

  route('POST', '/pickup-side/bookings/:submission/complete', async (request, response, params, body) => {
    const booking = bookings.get(params.submission);
    if (!booking) fail(404, '没有此登记');
    if (booking.status !== 'processing') fail(409, '该登记已有结果');
    booking.status = body.status === 'unavailable' ? 'unavailable' : 'accepted';
    booking.completedAt = nowIso();
    return booking;
  });

  // ---------- 静态页面 ----------

  async function serveStatic(request, response, pathname) {
    const target = new URL(pathname === '/' ? 'index.html' : `.${pathname}`, STATIC_ROOT);
    if (!target.href.startsWith(STATIC_ROOT.href)) {
      send(response, 403, { error: '不允许的路径' });
      return;
    }
    const ext = target.pathname.slice(target.pathname.lastIndexOf('.'));
    const type = CONTENT_TYPES[ext];
    if (!type) {
      send(response, 404, { error: '没有此页面' });
      return;
    }
    try {
      const content = await readFile(target);
      response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
      response.end(content);
    } catch {
      send(response, 404, { error: '没有此页面' });
    }
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const segments = url.pathname.split('/').filter(Boolean);
    for (const registered of routes) {
      if (registered.method !== request.method || registered.parts.length !== segments.length) continue;
      const params = {};
      let matched = true;
      for (let i = 0; i < registered.parts.length; i++) {
        const part = registered.parts[i];
        if (part.startsWith(':')) params[part.slice(1)] = decodeURIComponent(segments[i]);
        else if (part !== segments[i]) { matched = false; break; }
      }
      if (!matched) continue;
      const auth = authOf(request, url);
      if (registered.opts.role && (!auth || auth.role !== registered.opts.role)) {
        send(response, 401, { error: '需要相应身份的登录' });
        return;
      }
      try {
        if (registered.opts.sse) {
          await registered.handler(request, response, params);
        } else {
          const body = request.method === 'POST' ? await readBody(request) : {};
          const result = await registered.handler(request, response, params, body, auth);
          if (!response.writableEnded) send(response, 200, result ?? {});
        }
      } catch (error) {
        if (!response.writableEnded && !response.headersSent) {
          send(response, error.status ?? 500, { error: error.message });
        } else {
          response.end();
        }
      }
      return;
    }
    if (request.method === 'GET' && !url.pathname.startsWith('/api') && !url.pathname.startsWith('/pickup-side')) {
      await serveStatic(request, response, url.pathname);
      return;
    }
    send(response, 404, { error: '没有此接口' });
  });

  const port = options.port ?? Number(process.env.ASSIST_PORT ?? 4290);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  return {
    server,
    origin,
    feedsOrigin,
    async close() {
      clearInterval(poller);
      clearInterval(sweeper);
      clearInterval(heartbeat);
      for (const set of streams.customers.values()) for (const res of set) res.end();
      for (const set of streams.sessions.values()) for (const res of set) res.end();
      for (const res of streams.desk) res.end();
      await new Promise(resolve => server.close(resolve));
      if (ownedFeeds) await new Promise(resolve => ownedFeeds.close(resolve));
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { origin, feedsOrigin } = await openAssist();
  console.log(`协助服务就绪 ${origin}（资料服务 ${feedsOrigin}）`);
  console.log('页面：/ 登录，/customer.html 顾客，/interpreter.html 导译，/desk.html 客服，/pickup.html 取件端演练台');
}
