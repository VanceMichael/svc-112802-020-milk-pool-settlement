import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bootstrap } from '../lib/bootstrap.mjs';
import { EventStore } from '../lib/domain/store.mjs';
import {
  compartmentView,
  currentState,
  dispatchBoard,
  financeBoard,
  traceBatch,
} from '../lib/domain/views.mjs';
import { effectiveReceipt } from '../lib/domain/model.mjs';

async function boot() {
  const store = new EventStore();
  await bootstrap(store);
  return { store, state: currentState(store) };
}

test('完整演练：跨舱、改判链、更正链、短收分摊全部落账', async () => {
  const { state, store } = await boot();
  // 事件只追加，改判与更正都留有历史
  const types = store.events().map((e) => e.type);
  assert.ok(types.filter((t) => t === 'LabDecisionRecorded').length >= 8);
  assert.ok(types.includes('ReviewNoticeIssued'));

  // LR-7 是 LD-8 改判链末端有效结论
  const trace8 = traceBatch(state, 'LD-8');
  assert.equal(trace8.sourceDecision.labId, 'LR-7');
  assert.equal(trace8.sourceDecision.decision, '不合格');
  // LD-8 跨两舱
  assert.deepEqual(trace8.compartments.map((c) => c.compartmentId).sort(), ['CP-3', 'CP-4']);

  // CP-3 当前有效回执为拒收确认（FA-12 待复检被 FA-13 更正）
  assert.equal(effectiveReceipt(state, 'CP-3').kind, '拒收确认');
  assert.equal(effectiveReceipt(state, 'CP-3').receiptId, 'FA-13');

  // CP-4 短收 60kg 按 650:1700 分摊
  const cp4 = compartmentView(state, 'CP-4');
  assert.equal(cp4.receipt.shortfall.perBatch['LD-8'], 16596);
  assert.equal(cp4.receipt.shortfall.perBatch['LD-10'], 43404);

  // 离站后不合格产生复核通知，已离站量仍可查
  const notices = state.reviewNotices.filter((n) => n.batchId === 'LD-8').map((n) => n.compartmentId);
  assert.deepEqual(notices.sort(), ['CP-3', 'CP-4']);
  assert.equal(trace8.totals.receivedGrams, 633404);
});

test('装运视图：被暂停的舱不拖住其他可交舱', async () => {
  const { state } = await boot();
  const board = dispatchBoard(state);
  // 所有舱已发车，历史阻塞原因仍可查见；CP-5 无任何阻塞原因
  const cp5 = board.find((b) => b.compartmentId === 'CP-5');
  assert.deepEqual(cp5.blockedReasons, []);
  const cp3 = board.find((b) => b.compartmentId === 'CP-3');
  assert.ok(cp3.blockedReasons.some((r) => r.includes('LD-8')));
});

test('财务清分：周转款独立、短收不进扣留、待复检不算零重量验收', async () => {
  const { state } = await boot();
  const board = financeBoard(state);
  const z = board.find((f) => f.supplier === 'farm-z');
  assert.equal(z.buckets.advanceCents, 700000);
  // LD-10 短收 43404g 属正常比例分摊，无扣留原因 -> 不进扣留袋
  assert.deepEqual(z.withheld, []);
  // LD-10 实收 1656596g + LD-11 850000g
  const settledGrams = z.settled.reduce((a, l) => a + l.receivedGrams, 0);
  assert.equal(settledGrams, 1656596 + 850000);

  const y = board.find((f) => f.supplier === 'farm-y');
  assert.equal(y.buckets.settledCents, 0); // CP-3 拒收，无可结算
  assert.ok(y.withheld[0].reasons.some((r) => r.includes('拒收确认')));
});

test('事件存储重放得到一致状态（JSONL 持久化）', async () => {
  const { store } = await boot();
  const tmp = new URL('../.tmp-events.jsonl', import.meta.url);
  const persisted = new EventStore(tmp);
  for (const e of store.events()) await persisted.append(e);
  const reloaded = new EventStore(tmp);
  await reloaded.load();
  assert.equal(reloaded.events().length, store.events().length);
  const { rm } = await import('node:fs/promises');
  await rm(tmp);
});
