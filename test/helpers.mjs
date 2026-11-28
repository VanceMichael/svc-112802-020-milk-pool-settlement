import assert from 'node:assert/strict';
import { EventStore } from '../lib/domain/store.mjs';
import { MilkPoolService } from '../lib/domain/service.mjs';
import { currentState } from '../lib/domain/views.mjs';
import { DomainError } from '../lib/domain/quantities.mjs';

let seq = 0;
export function cid(prefix = 'cmd') {
  seq += 1;
  return `${prefix}-${seq}`;
}

/** 断言命令以指定领域错误码被拒绝。 */
export async function assertCode(promise, code) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof DomainError, `期望 DomainError，实际：${error}`);
    assert.equal(error.code, code);
    return;
  }
  assert.fail(`期望以错误码 ${code} 拒绝，但命令成功`);
}

export async function makeService() {
  const store = new EventStore();
  const svc = new MilkPoolService(store);
  return { store, svc, state: () => currentState(store) };
}

export async function seedContractAndBatch(svc, opts = {}) {
  const supplier = opts.supplier ?? 'farm-a';
  const grade = opts.grade ?? 'standard';
  await svc.registerContract({
    commandId: cid(),
    supplier,
    grade,
    perKgCents: opts.perKgCents ?? 420,
    advanceCents: opts.advanceCents ?? 0,
  });
  const batchId = opts.batchId ?? 'LD-1';
  await svc.registerBatch({
    commandId: cid(),
    batchId,
    supplier,
    grade,
    intakeKg: opts.intakeKg ?? 1000,
    weighmentComplete: opts.weighmentComplete,
  });
  return { supplier, batchId };
}

export async function seedCompartment(svc, { compartmentId = 'CP-1', shareKg = { 'LD-1': 1000 }, dispatch = true } = {}) {
  await svc.registerCompartment({
    commandId: cid(),
    compartmentId,
    vehicle: 'T1',
    partition: `${compartmentId}-a`,
    shareKg,
    mixRange: { start: '2026-12-05T05:30+08:00', end: '2026-12-05T06:30+08:00' },
  });
  await svc.confirmCompartment({ commandId: cid(), compartmentId });
  if (dispatch) await svc.dispatchCompartment({ commandId: cid(), compartmentId, manifestId: 'M1' });
}
