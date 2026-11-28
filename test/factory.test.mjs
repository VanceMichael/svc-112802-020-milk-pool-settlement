import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCode, cid, makeService, seedCompartment, seedContractAndBatch } from './helpers.mjs';

async function receiptWorld() {
  const ctx = await makeService();
  const { svc } = ctx;
  await seedContractAndBatch(svc, { batchId: 'LD-1', intakeKg: 1000 });
  await seedContractAndBatch(svc, { batchId: 'LD-2', supplier: 'farm-a', intakeKg: 500 });
  await seedCompartment(svc, { compartmentId: 'CP-1', shareKg: { 'LD-1': 600, 'LD-2': 500 } });
  return ctx;
}

test('签收量不得超过确认装载量', async () => {
  const { svc } = await makeService();
  await seedContractAndBatch(svc, { batchId: 'LD-1', intakeKg: 100 });
  await seedCompartment(svc, { compartmentId: 'CP-1', shareKg: { 'LD-1': 100 } });
  await assertCode(
    svc.recordFactoryReceipt({ commandId: cid(), receiptId: 'FA-1', compartmentId: 'CP-1', kind: '签收', receivedKg: 101 }),
    'RECEIVED_EXCEEDS_LOADED',
  );
});

test('待复检不得作为零重量验收，且不能携带重量', async () => {
  const { svc } = await makeService();
  await seedContractAndBatch(svc, { batchId: 'LD-1', intakeKg: 100 });
  await seedCompartment(svc, { compartmentId: 'CP-1', shareKg: { 'LD-1': 100 } });
  await assertCode(
    svc.recordFactoryReceipt({ commandId: cid(), receiptId: 'FA-1', compartmentId: 'CP-1', kind: '待复检', receivedKg: 10 }),
    'RECEIPT_WITH_WEIGHT',
  );
  await svc.recordFactoryReceipt({ commandId: cid(), receiptId: 'FA-1', compartmentId: 'CP-1', kind: '待复检', receivedKg: 0 });
  const { effectiveReceipt } = await import('../lib/domain/model.mjs');
  const state = (await import('../lib/domain/views.mjs')).currentState(svc.store);
  assert.equal(effectiveReceipt(state, 'CP-1').kind, '待复检');
});

test('短收无单独证据时按源重量比例分摊（克），余数按批号顺序补足', async () => {
  const { svc, state } = await receiptWorld();
  // 装载 1100kg，签收 1040kg，短 60kg；比例 600:500 -> 32727/27273
  await svc.recordFactoryReceipt({
    commandId: cid(), receiptId: 'FA-1', compartmentId: 'CP-1', kind: '签收', receivedKg: 1040,
  });
  const receipt = state().receipts.get('FA-1');
  assert.equal(receipt.shortfall.shortGrams, 60000);
  assert.equal(receipt.shortfall.perBatch['LD-1'], 32727);
  assert.equal(receipt.shortfall.perBatch['LD-2'], 27273);
  assert.equal(receipt.shortfall.basis, '按源重量比例分摊');
  const { receivedOfBatch } = await import('../lib/domain/service.mjs');
  const comp = state().compartments.get('CP-1');
  assert.equal(receivedOfBatch(state(), comp, 'LD-1'), 600000 - 32727);
  assert.equal(receivedOfBatch(state(), comp, 'LD-2'), 500000 - 27273);
});

test('回执更正链：待复检改判拒收确认，原回执保留可查', async () => {
  const { svc, state, store } = await receiptWorld();
  await seedCompartment(svc, { compartmentId: 'CP-2', shareKg: { 'LD-1': 400 } });
  await svc.recordFactoryReceipt({ commandId: cid(), receiptId: 'FA-1', compartmentId: 'CP-1', kind: '待复检', receivedKg: 0 });
  await assertCode(
    svc.recordFactoryReceipt({ commandId: cid(), receiptId: 'FA-2', compartmentId: 'CP-2', kind: '拒收确认', receivedKg: 0, corrects: 'FA-1' }),
    'CORRECT_SCOPE_MISMATCH',
  );
  await svc.recordFactoryReceipt({ commandId: cid(), receiptId: 'FA-2', compartmentId: 'CP-1', kind: '拒收确认', receivedKg: 0, corrects: 'FA-1' });
  const { effectiveReceipt } = await import('../lib/domain/model.mjs');
  assert.equal(effectiveReceipt(state(), 'CP-1').receiptId, 'FA-2');
  assert.ok(store.events().some((e) => e.type === 'FactoryReceiptRecorded' && e.receiptId === 'FA-1'));
});

test('有单独证据的短收标记证据口径，不做比例分摊', async () => {
  const { svc, state } = await receiptWorld();
  await svc.recordFactoryReceipt({
    commandId: cid(), receiptId: 'FA-3', compartmentId: 'CP-1', kind: '签收', receivedKg: 1040,
    shortfallEvidence: '车载温度记录显示 LD-2 管路泄漏 60kg',
  });
  assert.equal(state().receipts.get('FA-3').shortfall.basis, '单独证据');
});
