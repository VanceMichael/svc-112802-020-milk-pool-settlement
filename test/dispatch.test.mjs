import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cid, makeService, seedContractAndBatch } from './helpers.mjs';
import { dispatchBoard } from '../lib/domain/views.mjs';

test('装运方：一个舱被源样不合格拖住，另一舱仍可交', async () => {
  const { svc, state } = await makeService();
  await seedContractAndBatch(svc, { batchId: 'LD-1', intakeKg: 1000 });
  await seedContractAndBatch(svc, { batchId: 'LD-2', supplier: 'farm-a', intakeKg: 500 });
  await seedContractAndBatch(svc, { batchId: 'LD-3', supplier: 'farm-a', intakeKg: 300 });

  await svc.registerCompartment({
    commandId: cid(), compartmentId: 'CP-1', vehicle: 'T1', partition: 'T1-a',
    shareKg: { 'LD-1': 600, 'LD-2': 500 },
    mixRange: { start: '2026-12-05T05:30+08:00', end: '2026-12-05T06:00+08:00' },
  });
  await svc.registerCompartment({
    commandId: cid(), compartmentId: 'CP-2', vehicle: 'T1', partition: 'T1-b',
    shareKg: { 'LD-1': 400, 'LD-3': 300 },
    mixRange: { start: '2026-12-05T05:30+08:00', end: '2026-12-05T06:00+08:00' },
  });
  await svc.confirmCompartment({ commandId: cid(), compartmentId: 'CP-1' });
  await svc.confirmCompartment({ commandId: cid(), compartmentId: 'CP-2' });

  // LD-2 源样不合格：只影响 CP-1（未发车 -> 暂停），CP-2 不含 LD-2，继续可交
  await svc.recordLabDecision({
    commandId: cid(), labId: 'LR-1', sampleScope: '源样', ref: 'LD-2',
    takingAt: '2026-12-05T04:50+08:00', decision: '不合格',
  });

  const board = dispatchBoard(state());
  const cp1 = board.find((b) => b.compartmentId === 'CP-1');
  const cp2 = board.find((b) => b.compartmentId === 'CP-2');
  assert.equal(cp1.canDispatch, false);
  assert.ok(cp1.blockedReasons.some((r) => r.includes('LD-2')));
  assert.equal(cp2.canDispatch, true);
  assert.deepEqual(cp2.blockedReasons, []);

  // CP-2 正常发车，不被 CP-1 的未知状态拖住
  await svc.dispatchCompartment({ commandId: cid(), compartmentId: 'CP-2', manifestId: 'M-2' });
  assert.equal(state().compartments.get('CP-2').status, 'dispatched');
  await assert.rejects(svc.dispatchCompartment({ commandId: cid(), compartmentId: 'CP-1' }));
});
