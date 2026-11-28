import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCode, cid, makeService, seedCompartment, seedContractAndBatch } from './helpers.mjs';

async function threeCompartmentWorld() {
  const ctx = await makeService();
  const { svc } = ctx;
  // LD-1 分在 CP-1、CP-2；LD-2 只在 CP-1；LD-3 只在 CP-3
  await seedContractAndBatch(svc, { batchId: 'LD-1', intakeKg: 1000 });
  await seedContractAndBatch(svc, { batchId: 'LD-2', supplier: 'farm-a', intakeKg: 500 });
  await seedContractAndBatch(svc, { batchId: 'LD-3', supplier: 'farm-a', intakeKg: 400 });
  await seedCompartment(svc, { compartmentId: 'CP-1', shareKg: { 'LD-1': 600, 'LD-2': 500 } });
  await seedCompartment(svc, { compartmentId: 'CP-2', shareKg: { 'LD-1': 400 } });
  await seedCompartment(svc, { compartmentId: 'CP-3', shareKg: { 'LD-3': 400 }, dispatch: false });
  return ctx;
}

test('源样有效不合格影响含该批的所有舱；不含该批的同车舱继续', async () => {
  const { svc, state } = await threeCompartmentWorld();
  await svc.recordLabDecision({
    commandId: cid(), labId: 'LR-1', sampleScope: '源样', ref: 'LD-2',
    takingAt: '2026-12-05T04:51+08:00', decision: '不合格',
  });
  // CP-1 已离站 -> 复核通知；CP-2/CP-3 不含 LD-2，不受影响
  const notices = state().reviewNotices;
  assert.deepEqual(notices.map((n) => n.compartmentId), ['CP-1']);
  assert.equal(notices[0].batchId, 'LD-2');
  assert.equal(state().compartments.get('CP-2').holds.length, 0);
  assert.equal(state().compartments.get('CP-3').holds.length, 0);

  // 未离站舱含不合格批 -> 暂停发车
  await svc.recordLabDecision({
    commandId: cid(), labId: 'LR-2', sampleScope: '源样', ref: 'LD-3',
    takingAt: '2026-12-05T04:52+08:00', decision: '不合格',
  });
  assert.ok(state().compartments.get('CP-3').holds.some((h) => h.includes('LR-2')));
  await assertCode(
    svc.dispatchCompartment({ commandId: cid(), compartmentId: 'CP-3' }),
    'COMPARTMENT_BLOCKED',
  );
});

test('复检改判链：搁置改判合格后解除有效不合格，改判必须同范围同样批同取样', async () => {
  const { svc, state } = await threeCompartmentWorld();
  const taking = '2026-12-05T04:40+08:00';
  await svc.recordLabDecision({ commandId: cid(), labId: 'LR-1', sampleScope: '源样', ref: 'LD-1', takingAt: taking, decision: '搁置' });
  await svc.recordLabDecision({ commandId: cid(), labId: 'LR-2', sampleScope: '源样', ref: 'LD-1', takingAt: taking, decision: '不合格', revises: 'LR-1' });
  assert.equal(state().labRecords.get('LR-2').decision, '不合格');

  await assertCode(
    svc.recordLabDecision({ commandId: cid(), labId: 'LR-3', sampleScope: '混合样', ref: 'CP-1', takingAt: taking, decision: '合格', revises: 'LR-2' }),
    'REVISE_SCOPE_MISMATCH',
  );
  await assertCode(
    svc.recordLabDecision({ commandId: cid(), labId: 'LR-3', sampleScope: '源样', ref: 'LD-1', takingAt: '2026-12-06T04:40+08:00', decision: '合格', revises: 'LR-2' }),
    'REVISE_SAMPLE_MISMATCH',
  );
  await svc.recordLabDecision({ commandId: cid(), labId: 'LR-3', sampleScope: '源样', ref: 'LD-1', takingAt: taking, decision: '合格', revises: 'LR-2' });
  const { sourceDecision } = await import('../lib/domain/model.mjs');
  assert.equal(sourceDecision(state(), 'LD-1').decision, '合格');
  assert.equal(sourceDecision(state(), 'LD-1').labId, 'LR-3');
});

test('混合样搁置只扣留该舱，不能给单一牧场定责', async () => {
  const { svc, state } = await threeCompartmentWorld();
  await svc.recordLabDecision({
    commandId: cid(), labId: 'LR-9', sampleScope: '混合样', ref: 'CP-1',
    takingAt: '2026-12-05T06:10+08:00', decision: '搁置',
  });
  // LD-1 的源样没有不合格结论
  const { sourceDecision, mixDecision } = await import('../lib/domain/model.mjs');
  assert.equal(sourceDecision(state(), 'LD-1'), null);
  assert.equal(mixDecision(state(), 'CP-1').decision, '搁置');
  // 同批的另一舱不被混合样结论拖累
  assert.equal(mixDecision(state(), 'CP-2'), null);
  // 追溯视图中 CP-1 显示混合样搁置原因且明确不定责
  const { traceBatch } = await import('../lib/domain/views.mjs');
  const trace = traceBatch(state(), 'LD-1');
  const cp1 = trace.compartments.find((c) => c.compartmentId === 'CP-1');
  assert.ok(cp1.pendingReason.some((r) => r.includes('不定责单一牧场')));
});
