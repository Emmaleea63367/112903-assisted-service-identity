import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openFeeds } from '../lab/feeds.mjs';
import { openAssist } from '../lab/assist.mjs';

async function setup(t, options = {}) {
  const feeds = await openFeeds();
  const assist = await openAssist({
    feedsOrigin: `http://127.0.0.1:${feeds.address().port}`,
    port: 0,
    pickupDelayMs: 40,
    pollMs: 30,
    ...options,
  });
  t.after(() => assist.close());
  t.after(() => feeds.close());
  return assist.origin;
}

async function api(origin, token, method, path, body) {
  const reply = await fetch(`${origin}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: reply.status, data: await reply.json() };
}

const loginCustomer = async (origin, who = 'cust-4', sessionRef = 'local-cust-927') =>
  (await api(origin, '', 'POST', '/api/login/customer', { who, sessionRef })).data.token;
const loginInterpreter = async (origin, assistant) =>
  (await api(origin, '', 'POST', '/api/login/interpreter', { assistant })).data.token;
const loginDesk = async origin =>
  (await api(origin, '', 'POST', '/api/login/desk', { passcode: 'desk-demo' })).data.token;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('顾客登录需核对身份提供方的本地会话', async t => {
  const origin = await setup(t);
  const wrong = await api(origin, '', 'POST', '/api/login/customer', { who: 'cust-4', sessionRef: 'nope' });
  assert.equal(wrong.status, 401);
  const right = await api(origin, '', 'POST', '/api/login/customer', { who: 'cust-4', sessionRef: 'local-cust-927' });
  assert.equal(right.status, 200);
  assert.ok(right.data.token);
  const stranger = await api(origin, right.data.token, 'GET', '/api/me/parcels/parcel-41');
  assert.equal(stranger.status, 403);
});

test('种子还原：改号使确认失效，迟到的回执仍属于当时的提交', async t => {
  const origin = await setup(t);
  const customer = await loginCustomer(origin);
  const { data: view } = await api(origin, customer, 'GET', '/api/me/parcels/parcel-40');
  // 顾客后来自己更正的号码成为当前草稿
  assert.equal(view.draft.phone, 'DEMO-TEL-304');
  assert.equal(view.draft.desk, 'west-annex'); // 已明确采纳的建议保留
  // req-40-A 绑定的是确认那一刻的组合，已随 change-8 的改号失效
  const confirmation = view.confirmations.find(c => c.id === 'req-40-A');
  assert.equal(confirmation.status, 'invalidated');
  assert.equal(confirmation.values.phone, 'DEMO-TEL-200');
  assert.equal(confirmation.cause.fact, 'change-8');
  // 迟到的回执仍挂在原提交上，且提交内容保持当时确认的值
  const submission = view.submissions.find(s => s.id === 'req-40-A');
  assert.equal(submission.status, 'accepted');
  assert.equal(submission.values.phone, 'DEMO-TEL-200');
  assert.ok(Date.parse(submission.receipt.observedAt) > Date.parse(submission.receipt.receivedAt));
  // 已交班导译未被采纳的建议仍可辨认来源，且未进入草稿
  const pending = view.suggestions.find(s => s.id === 'change-4');
  assert.equal(pending.status, 'pending');
  assert.equal(pending.source.actor, 'interp-3');
  assert.equal(pending.source.sessionStatus, 'ended');
  assert.equal(view.draft.name, '周例');
  // 重试判断：上一提交查询即可，当前草稿需重新确认
  assert.equal(view.assessment.retryMode, 'query');
  assert.equal(view.assessment.draftMode, 'needs-confirmation');
});

test('协助范围约束导译视图与实时推送，号码不离开顾客视图', async t => {
  const origin = await setup(t);
  const customer = await loginCustomer(origin);
  const interpreter = await loginInterpreter(origin, 'interp-8');
  // 未授予前导译看不到任何内容
  const before = await api(origin, interpreter, 'GET', '/api/assistant/sessions');
  assert.equal(before.data.length, 0);
  await api(origin, customer, 'POST', '/api/me/parcels/parcel-40/consent', {
    assistant: 'interp-8', scope: ['name', 'desk', 'addressLabel'],
  });
  const sessions = (await api(origin, interpreter, 'GET', '/api/assistant/sessions')).data;
  const session = sessions.find(s => s.status === 'active');
  assert.ok(session);
  const view = (await api(origin, interpreter, 'GET', `/api/assistant/sessions/${session.id}`)).data;
  assert.deepEqual(Object.keys(view.fields).sort(), ['addressLabel', 'desk', 'name']);
  assert.equal(JSON.stringify(view).includes('DEMO-TEL'), false);
  // 号码永远不在可建议范围
  const phoneTry = await api(origin, interpreter, 'POST', `/api/assistant/sessions/${session.id}/suggest`, {
    field: 'phone', value: 'DEMO-TEL-999',
  });
  assert.equal(phoneTry.status, 403);
  // 范围内建议 → 顾客采纳 → 草稿更新
  const suggestion = (await api(origin, interpreter, 'POST', `/api/assistant/sessions/${session.id}/suggest`, {
    field: 'name', value: '周例（西塔北门）',
  })).data.suggestion;
  const accepted = await api(origin, customer, 'POST', `/api/me/parcels/parcel-40/suggestions/${suggestion.id}/accept`);
  assert.equal(accepted.data.draft.name, '周例（西塔北门）');
  const after = (await api(origin, interpreter, 'GET', `/api/assistant/sessions/${session.id}`)).data;
  assert.equal(after.fields.name, '周例（西塔北门）');
});

test('确认一次性绑定：任何改动都需重新确认，改回原值也不能恢复', async t => {
  const origin = await setup(t);
  const customer = await loginCustomer(origin, 'cust-5', 'local-cust-496');
  const parcel = 'parcel-41';
  const confirm = async () => (await api(origin, customer, 'POST', `/api/me/parcels/${parcel}/confirm`, {})).data.confirmation;
  const first = await confirm();
  assert.equal(first.id, 'req-41-A');
  assert.equal(first.status, 'valid');
  // 提交绑定当时的确认
  const submitted = (await api(origin, customer, 'POST', `/api/me/parcels/${parcel}/submit`, {
    body: undefined, confirmationId: first.id,
  })).data;
  assert.equal(submitted.submission.status, 'processing');
  // 改动 → 失效；改回原值 → 仍然失效
  await api(origin, customer, 'POST', `/api/me/parcels/${parcel}/draft`, { field: 'desk', value: 'east-annex' });
  let view = (await api(origin, customer, 'GET', `/api/me/parcels/${parcel}`)).data;
  assert.equal(view.confirmations.find(c => c.id === first.id).status, 'invalidated');
  await api(origin, customer, 'POST', `/api/me/parcels/${parcel}/draft`, { field: 'desk', value: 'east' });
  view = (await api(origin, customer, 'GET', `/api/me/parcels/${parcel}`)).data;
  assert.equal(view.confirmations.find(c => c.id === first.id).status, 'invalidated');
  const retryOld = await api(origin, customer, 'POST', `/api/me/parcels/${parcel}/submit`, { confirmationId: first.id });
  assert.equal(retryOld.status, 409);
  // 重新确认得到新编号，可提交新组合
  const second = await confirm();
  assert.equal(second.id, 'req-41-B');
  assert.equal(second.status, 'valid');
  assert.equal(view.assessment.draftMode, 'needs-confirmation');
  const again = (await api(origin, customer, 'POST', `/api/me/parcels/${parcel}/submit`, { confirmationId: second.id })).data;
  assert.equal(again.submission.id, 'req-41-B');
  // 迟到的回执落到各自提交上，草稿可继续编辑
  await sleep(200);
  view = (await api(origin, customer, 'GET', `/api/me/parcels/${parcel}`)).data;
  assert.equal(view.submissions.find(s => s.id === 'req-41-A').status, 'accepted');
  assert.equal(view.submissions.find(s => s.id === 'req-41-B').status, 'accepted');
  assert.equal(view.submissions.find(s => s.id === 'req-41-A').values.desk, 'east');
  assert.equal(view.submissions.find(s => s.id === 'req-41-B').values.desk, 'east');
  // 顾客可核对：已提交内容 ≠ 可继续编辑的草稿
  await api(origin, customer, 'POST', `/api/me/parcels/${parcel}/draft`, { field: 'name', value: '梁例（自取）' });
  view = (await api(origin, customer, 'GET', `/api/me/parcels/${parcel}`)).data;
  assert.equal(view.draft.name, '梁例（自取）');
  assert.equal(view.submissions.find(s => s.id === 'req-41-B').values.name, '梁例');
  assert.equal(view.assessment.retryMode, 'query');
  assert.equal(view.assessment.draftMode, 'needs-confirmation');
});

test('交班切断旧端；新导译仅见授予范围；旧建议可辨认且不自动生效', async t => {
  const origin = await setup(t);
  const customer = await loginCustomer(origin);
  const oldInterp = await loginInterpreter(origin, 'interp-8');
  const newInterp = await loginInterpreter(origin, 'interp-9');
  const desk = await loginDesk(origin);
  await api(origin, customer, 'POST', '/api/me/parcels/parcel-40/consent', {
    assistant: 'interp-8', scope: ['name', 'desk'],
  });
  const session = (await api(origin, oldInterp, 'GET', '/api/assistant/sessions')).data
    .find(s => s.status === 'active');
  // 旧导译留下一条未处理建议
  const stale = (await api(origin, oldInterp, 'POST', `/api/assistant/sessions/${session.id}/suggest`, {
    field: 'desk', value: 'west-gate',
  })).data.suggestion;
  // 客服交班
  const handoff = await api(origin, desk, 'POST', '/api/desk/parcels/parcel-40/handoff', { toAssistant: 'interp-9' });
  assert.equal(handoff.status, 200);
  // 旧端不能再读、不能再写
  assert.equal((await api(origin, oldInterp, 'GET', `/api/assistant/sessions/${session.id}`)).status, 403);
  assert.equal((await api(origin, oldInterp, 'POST', `/api/assistant/sessions/${session.id}/suggest`, {
    field: 'desk', value: 'west-2',
  })).status, 403);
  // 旧建议仍可辨认来源，且未进入草稿
  let view = (await api(origin, customer, 'GET', '/api/me/parcels/parcel-40')).data;
  const marked = view.suggestions.find(s => s.id === stale.id);
  assert.equal(marked.status, 'pending');
  assert.equal(marked.source.actor, 'interp-8');
  assert.equal(marked.source.sessionStatus, 'ended');
  assert.equal(marked.source.reason, 'handoff');
  assert.equal(view.draft.desk, 'west-annex');
  // 新导译在顾客授予前看不到内容
  assert.equal((await api(origin, newInterp, 'GET', '/api/assistant/sessions')).data
    .filter(s => s.status === 'active').length, 0);
  await api(origin, customer, 'POST', '/api/me/parcels/parcel-40/consent', {
    assistant: 'interp-9', scope: ['desk'],
  });
  const next = (await api(origin, newInterp, 'GET', '/api/assistant/sessions')).data
    .find(s => s.status === 'active');
  const scoped = (await api(origin, newInterp, 'GET', `/api/assistant/sessions/${next.id}`)).data;
  assert.deepEqual(Object.keys(scoped.fields), ['desk']);
  assert.equal(scoped.suggestions.length, 0); // 旧端未处理的建议不转给新导译
  // 顾客明确采纳旧建议后才进入草稿
  await api(origin, customer, 'POST', `/api/me/parcels/parcel-40/suggestions/${stale.id}/accept`);
  view = (await api(origin, customer, 'GET', '/api/me/parcels/parcel-40')).data;
  assert.equal(view.draft.desk, 'west-gate');
});

test('顾客结束协助后可独立完成确认与提交', async t => {
  const origin = await setup(t);
  const customer = await loginCustomer(origin);
  const interpreter = await loginInterpreter(origin, 'interp-8');
  await api(origin, customer, 'POST', '/api/me/parcels/parcel-40/consent', {
    assistant: 'interp-8', scope: ['name', 'desk'],
  });
  const session = (await api(origin, interpreter, 'GET', '/api/assistant/sessions')).data
    .find(s => s.status === 'active');
  await api(origin, customer, 'POST', `/api/me/parcels/parcel-40/sessions/${session.id}/end`, {});
  assert.equal((await api(origin, interpreter, 'GET', `/api/assistant/sessions/${session.id}`)).status, 403);
  const confirmation = (await api(origin, customer, 'POST', '/api/me/parcels/parcel-40/confirm', {})).data.confirmation;
  const submitted = (await api(origin, customer, 'POST', '/api/me/parcels/parcel-40/submit', {
    confirmationId: confirmation.id,
  })).data.submission;
  assert.equal(submitted.status, 'processing');
  await sleep(200);
  const view = (await api(origin, customer, 'GET', '/api/me/parcels/parcel-40')).data;
  assert.equal(view.submissions.find(s => s.id === confirmation.id).status, 'accepted');
});

test('客服视图与操作记录不含联系方式', async t => {
  const origin = await setup(t);
  const customer = await loginCustomer(origin);
  const desk = await loginDesk(origin);
  await api(origin, customer, 'POST', '/api/me/parcels/parcel-40/consent', {
    assistant: 'interp-8', scope: ['name', 'desk', 'addressLabel'],
  });
  const board = (await api(origin, desk, 'GET', '/api/desk/board')).data;
  const row = board.parcels.find(p => p.parcel === 'parcel-40');
  assert.equal(row.session.assistant, 'interp-8');
  assert.equal(row.confirmation.state, 'invalidated');
  assert.deepEqual(row.latestSubmission, { id: 'req-40-A', state: 'accepted' });
  assert.equal(row.retryMode, 'query');
  const audit = (await api(origin, desk, 'GET', '/api/desk/audit')).data;
  for (const payload of [JSON.stringify(board), JSON.stringify(audit)]) {
    assert.equal(payload.includes('DEMO-TEL'), false);
    assert.equal(payload.includes('周例'), false);
    assert.equal(payload.includes('west-annex'), false);
    assert.equal(payload.includes('西塔北口'), false);
  }
});

test('实时推送遵守同一范围：越权字段不推送，交班即断流', async t => {
  const origin = await setup(t);
  const customer = await loginCustomer(origin);
  const interpreter = await loginInterpreter(origin, 'interp-8');
  await api(origin, customer, 'POST', '/api/me/parcels/parcel-40/consent', {
    assistant: 'interp-8', scope: ['desk'],
  });
  const session = (await api(origin, interpreter, 'GET', '/api/assistant/sessions')).data
    .find(s => s.status === 'active');
  const reply = await fetch(`${origin}/api/assistant/sessions/${session.id}/events?token=${interpreter}`);
  assert.equal(reply.status, 200);
  const reader = reply.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const chunk = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const type = chunk.match(/^event: (.+)$/m)?.[1];
        const data = chunk.match(/^data: (.+)$/m)?.[1];
        if (type) events.push({ type, data: data ? JSON.parse(data) : null });
      }
    }
  })();
  // 范围外的号码改动不推送
  await api(origin, customer, 'POST', '/api/me/parcels/parcel-40/draft', { field: 'phone', value: 'DEMO-TEL-400' });
  await sleep(150);
  assert.equal(events.filter(e => e.type === 'draft').length, 0);
  // 范围内字段推送且只含该字段
  await api(origin, customer, 'POST', '/api/me/parcels/parcel-40/draft', { field: 'desk', value: 'west-3' });
  await sleep(150);
  const drafts = events.filter(e => e.type === 'draft');
  assert.equal(drafts.length, 1);
  assert.deepEqual(drafts[0].data, { fields: { desk: 'west-3' } });
  // 结束协助即断流
  await api(origin, customer, 'POST', `/api/me/parcels/parcel-40/sessions/${session.id}/end`, {});
  await sleep(150);
  assert.equal(events.some(e => e.type === 'session-ended'), true);
  await pump;
});

test('取件端演练台：登记、延迟回执与手动结果', async t => {
  const origin = await setup(t, { pickupDelayMs: 10000 });
  const booked = (await api(origin, '', 'POST', '/pickup-side/bookings', {
    submission: 'req-99-A', parcel: 'parcel-99',
    values: { name: '合成姓名', phone: 'DEMO-TEL-000', desk: 'lab' },
  })).data;
  assert.equal(booked.status, 'processing');
  const manual = (await api(origin, '', 'POST', '/pickup-side/bookings/req-99-A/complete', { status: 'unavailable' })).data;
  assert.equal(manual.status, 'unavailable');
  const listed = (await api(origin, '', 'GET', '/pickup-side/bookings')).data;
  assert.equal(listed.find(b => b.submission === 'req-99-A').status, 'unavailable');
});
