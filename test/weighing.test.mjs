import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCode, cid, makeService, seedCompartment, seedContractAndBatch } from './helpers.mjs';

test('稳定批号与合同识别交奶，等级不一致拒绝', async () => {
  const { svc } = await makeService();
  await svc.registerContract({ commandId: cid(), supplier: 'farm-a', grade: 'premium', perKgCents: 480 });
  await assertCode(
    svc.registerBatch({ commandId: cid(), batchId: 'LD-1', supplier: 'farm-a', grade: 'standard', intakeKg: 100 }),
    'GRADE_MISMATCH',
  );
  await svc.registerBatch({ commandId: cid(), batchId: 'LD-1', supplier: 'farm-a', grade: 'premium', intakeKg: 100 });
  await assertCode(
    svc.registerBatch({ commandId: cid(), batchId: 'LD-1', supplier: 'farm-a', grade: 'premium', intakeKg: 100 }),
    'DUPLICATE_BATCH',
  );
});

test('同一 commandId 重复提交被拒绝（幂等）', async () => {
  const { svc } = await makeService();
  await svc.registerContract({ commandId: 'same-1', supplier: 'farm-a', grade: 'standard', perKgCents: 420 });
  await assertCode(
    svc.registerContract({ commandId: 'same-1', supplier: 'farm-a', grade: 'standard', perKgCents: 420 }),
    'DUPLICATE_COMMAND',
  );
});

test('称重修正保留变动轨迹，离站舱发复核通知、未离站舱暂停', async () => {
  const { svc, state, store } = await makeService();
  await seedContractAndBatch(svc, { batchId: 'LD-1', intakeKg: 1000 });
  await seedCompartment(svc, { compartmentId: 'CP-1', shareKg: { 'LD-1': 600 }, dispatch: true });
  await seedCompartment(svc, { compartmentId: 'CP-2', shareKg: { 'LD-1': 400 }, dispatch: false });

  await svc.correctWeight({ commandId: cid(), batchId: 'LD-1', toKg: 980, reason: '地磅复检' });
  const batch = state().batches.get('LD-1');
  assert.equal(batch.intakeGrams, 980000);
  assert.deepEqual(batch.corrections.map((c) => [c.fromGrams, c.toGrams]), [[1000000, 980000]]);
  assert.ok(store.events().some((e) => e.type === 'ReviewNoticeIssued' && e.compartmentId === 'CP-1'));
  assert.deepEqual(state().compartments.get('CP-2').holds, ['源批 LD-1 称重修正待重新核对']);
  assert.equal(state().compartments.get('CP-1').status, 'dispatched'); // 已离站量仍可查见
});

test('没有完整称重只暂停受影响舱，不能确认发车', async () => {
  const { svc, state } = await makeService();
  // LD-1 没有完整称重；LD-2 称重完整
  await seedContractAndBatch(svc, { batchId: 'LD-1', intakeKg: 0, weighmentComplete: false });
  await seedContractAndBatch(svc, { batchId: 'LD-2', supplier: 'farm-a', intakeKg: 500 });
  // 映射不清（零份额）直接拒绝
  await svc.registerCompartment({
    commandId: cid(), compartmentId: 'CP-BAD', vehicle: 'T1', partition: 'T1-z',
    shareKg: { 'LD-1': 0 },
    mixRange: { start: '2026-12-05T05:30+08:00', end: '2026-12-05T06:30+08:00' },
  }).then(
    () => assert.fail('零份额应被拒绝'),
    (e) => assert.equal(e.code, 'ZERO_SHARE'),
  );
  // 不含未称重批的舱可正常确认发车
  await svc.registerCompartment({
    commandId: cid(), compartmentId: 'CP-1', vehicle: 'T1', partition: 'T1-a',
    shareKg: { 'LD-2': 500 },
    mixRange: { start: '2026-12-05T05:30+08:00', end: '2026-12-05T06:30+08:00' },
  });
  await svc.confirmCompartment({ commandId: cid(), compartmentId: 'CP-1' });
  await svc.dispatchCompartment({ commandId: cid(), compartmentId: 'CP-1' });
  assert.equal(state().compartments.get('CP-1').status, 'dispatched');

  // 含未称重批的舱只暂停该舱
  await svc.registerCompartment({
    commandId: cid(), compartmentId: 'CP-2', vehicle: 'T1', partition: 'T1-b',
    shareKg: { 'LD-1': 300 },
    mixRange: { start: '2026-12-05T05:30+08:00', end: '2026-12-05T06:30+08:00' },
  });
  await assertCode(svc.confirmCompartment({ commandId: cid(), compartmentId: 'CP-2' }), 'WEIGHMENT_INCOMPLETE');
  assert.ok(state().compartments.get('CP-2').holds.length > 0);
  assert.deepEqual(state().compartments.get('CP-1').holds, []);
});
test('入舱累计份额不得超过站点称重（映射不清直接拒绝）', async () => {
  const { svc } = await makeService();
  await seedContractAndBatch(svc, { batchId: 'LD-1', intakeKg: 1000 });
  await assertCode(
    seedCompartment(svc, { compartmentId: 'CP-1', shareKg: { 'LD-1': 1200 } }),
    'SHARE_EXCEEDS_WEIGHT',
  );
  await assertCode(
    seedCompartment(svc, { compartmentId: 'CP-1', shareKg: { 'LD-404': 100 } }),
    'UNKNOWN_BATCH',
  );
});

test('一个源批可分在两舱，确认组成可追踪', async () => {
  const { svc, state } = await makeService();
  await seedContractAndBatch(svc, { batchId: 'LD-1', intakeKg: 1000 });
  await seedCompartment(svc, { compartmentId: 'CP-1', shareKg: { 'LD-1': 600 }, dispatch: false });
  await seedCompartment(svc, { compartmentId: 'CP-2', shareKg: { 'LD-1': 400 }, dispatch: false });
  const c1 = state().compartments.get('CP-1');
  assert.equal(c1.shares.get('LD-1'), 600000);
  assert.ok(c1.mixRange.start);
  assert.equal(c1.status, 'confirmed');
});
