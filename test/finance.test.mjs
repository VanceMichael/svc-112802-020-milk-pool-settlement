import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCode, cid, makeService, seedCompartment, seedContractAndBatch } from './helpers.mjs';
import { invoiceKey } from '../lib/domain/service.mjs';

async function financeWorld() {
  const ctx = await makeService();
  const { svc } = ctx;
  await seedContractAndBatch(svc, { batchId: 'LD-1', intakeKg: 1000, perKgCents: 400, advanceCents: 100000 });
  await seedContractAndBatch(svc, { batchId: 'LD-2', supplier: 'farm-a', intakeKg: 500, perKgCents: 400 });
  await seedCompartment(svc, { compartmentId: 'CP-1', shareKg: { 'LD-1': 600, 'LD-2': 500 } });
  await svc.payAdvance({ commandId: cid(), batchId: 'LD-1', cents: 100000 });
  return ctx;
}

test('整舱损耗定责须有专门复检依据且对应工厂签收，禁止重复扣款', async () => {
  const { svc, state } = await financeWorld();
  // 舱 1100kg 全部待复检（零重量未验收），各批未签收量等于其份额
  await svc.recordFactoryReceipt({ commandId: cid(), receiptId: 'FA-1', compartmentId: 'CP-1', kind: '待复检', receivedKg: 0 });
  await assertCode(
    svc.assignLossLiability({ commandId: cid(), adjustmentId: 'AD-0', compartmentId: 'CP-1', batchId: 'LD-2', deductionKg: 100 }),
    'NO_RETEST_BASIS',
  );
  await svc.assignLossLiability({
    commandId: cid(), adjustmentId: 'AD-1', compartmentId: 'CP-1', batchId: 'LD-2',
    deductionKg: 100, retestBasis: 'RT-7 复检确认 LD-2 致病菌',
  });
  // 同舱同批再来一笔 -> 拒绝，防止另一舱/另一笔再扣一遍
  await assertCode(
    svc.assignLossLiability({
      commandId: cid(), adjustmentId: 'AD-2', compartmentId: 'CP-1', batchId: 'LD-2',
      deductionKg: 10, retestBasis: 'RT-8',
    }),
    'LIABILITY_ALREADY_ASSIGNED',
  );
  assert.equal(state().liabilityAdjustments.get('AD-1').kind, 'source');
});

test('多源头未厘清标共同待核查，不均摊成已定责任', async () => {
  const { svc, state } = await financeWorld();
  await svc.recordFactoryReceipt({ commandId: cid(), receiptId: 'FA-1', compartmentId: 'CP-1', kind: '待复检', receivedKg: 0 });
  await svc.markJointLossUnderReview({ commandId: cid(), adjustmentId: 'JR-1', compartmentId: 'CP-1', batchIds: ['LD-1', 'LD-2'] });
  const adj = state().liabilityAdjustments.get('JR-1');
  assert.equal(adj.kind, 'joint-review');
  assert.deepEqual(adj.batchIds, ['LD-1', 'LD-2']);
  const { financeOfSupplier } = await import('../lib/domain/views.mjs');
  const fin = financeOfSupplier(state(), 'farm-a');
  assert.ok(fin.withheld.every((w) => w.reasons.includes('多源头共同待核查，未定责')));
  assert.equal(fin.buckets.settledCents, 0);
});

test('财务四桶分立：周转款、可结算、扣留参考、开账后差额', async () => {
  const { svc, state } = await financeWorld();
  await svc.recordFactoryReceipt({ commandId: cid(), receiptId: 'FA-1', compartmentId: 'CP-1', kind: '签收', receivedKg: 1100 });
  const { financeOfSupplier } = await import('../lib/domain/views.mjs');
  let fin = financeOfSupplier(state(), 'farm-a');
  assert.equal(fin.buckets.advanceCents, 100000);
  // 1100kg × 400 分/kg = 440000 分
  assert.equal(fin.buckets.settledCents, 440000);
  assert.equal(fin.buckets.withheldReferenceCents, 0);

  // 开账后再定责：先短收签收 1050kg（LD-1 份额 600kg 中仍有未结），开账后再定责产生差额。
  await svc.recordFactoryReceipt({
    commandId: cid(), receiptId: 'FA-2', compartmentId: 'CP-1', kind: '签收', receivedKg: 1050,
  });
  await svc.markInvoice({ commandId: cid(), batchId: 'LD-1', compartmentId: 'CP-1' });
  await svc.assignLossLiability({
    commandId: cid(), adjustmentId: 'AD-1', compartmentId: 'CP-1', batchId: 'LD-1',
    deductionKg: 20, retestBasis: 'RT-9 复检',
  });
  fin = financeOfSupplier(state(), 'farm-a');
  const key = invoiceKey('LD-1', 'CP-1');
  const invoicedLine = fin.settled.find((l) => l.batchId === 'LD-1');
  assert.equal(invoicedLine.invoiced, true);
  assert.equal(invoicedLine.cents, state().invoices.get(key).snapshot.lines.find((l) => l.key === key).cents);
  assert.equal(fin.buckets.postInvoiceDifferenceCents, 8000); // 20kg × 400
  // 已开账结算额没有被改写
  assert.ok(fin.buckets.settledCents >= 440000 - 50 * 400);
});

test('源样不合格且已离站：已签收量可查，未结份额带复核原因进扣留袋', async () => {
  const { svc, state } = await financeWorld();
  await svc.recordFactoryReceipt({ commandId: cid(), receiptId: 'FA-1', compartmentId: 'CP-1', kind: '签收', receivedKg: 1100 });
  await svc.recordLabDecision({
    commandId: cid(), labId: 'LR-1', sampleScope: '源样', ref: 'LD-1',
    takingAt: '2026-12-05T04:40+08:00', decision: '不合格',
  });
  const { financeOfSupplier, traceBatch } = await import('../lib/domain/views.mjs');
  const fin = financeOfSupplier(state(), 'farm-a');
  const held = fin.withheld.find((w) => w.compartmentId === 'CP-1');
  assert.ok(held, '应存在扣留参考行');
  assert.ok(held.reasons.some((r) => r.includes('复核')));
  const trace = traceBatch(state(), 'LD-1');
  assert.equal(trace.totals.receivedGrams, 600000); // 已离站的量仍查得见
  assert.ok(trace.compartments[0].reviewNotices.length > 0);
});
