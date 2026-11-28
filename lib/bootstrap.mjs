import { readRecords } from './records.mjs';
import { EventStore } from './domain/store.mjs';
import { MilkPoolService } from './domain/service.mjs';

/**
 * 用 fixtures 里的合成来源资料演练完整一天：
 * 合同 → 站点称重/周转款 → 装舱 → 确认 → 发车 → 质检（含改判链）→ 工厂签收（含更正链）。
 * 发车先于质检结论到达，因此离站后才生效的源样不合格会产生复核通知而不是抹掉重量。
 */
export async function bootstrap(store = new EventStore()) {
  const [contracts, loads, compartments, lab, factory] = await Promise.all([
    readRecords('contract'),
    readRecords('load'),
    readRecords('compartment'),
    readRecords('lab'),
    readRecords('factory'),
  ]);
  const svc = new MilkPoolService(store);

  for (const c of contracts) {
    await svc.registerContract({
      commandId: `cmd:contract:${c.id}`,
      supplier: c.supplier,
      grade: [...new Set(loads.filter((l) => l.supplier === c.supplier).map((l) => l.grade))][0] ?? 'standard',
      perKgCents: c.perKgCents,
      advanceCents: c.advanceCents,
      at: '2026-12-05T04:00:00+08:00',
    });
  }

  for (const l of loads) {
    await svc.registerBatch({
      commandId: `cmd:batch:${l.id}`,
      batchId: l.id,
      supplier: l.supplier,
      grade: l.grade,
      intakeKg: l.intakeKg,
      at: '2026-12-05T04:30:00+08:00',
    });
    const contract = contracts.find((c) => c.supplier === l.supplier);
    await svc.payAdvance({
      commandId: `cmd:advance:${l.id}`,
      batchId: l.id,
      cents: contract.advanceCents,
      at: '2026-12-05T05:00:00+08:00',
    });
  }

  for (const cp of compartments) {
    await svc.registerCompartment({
      commandId: `cmd:comp:${cp.id}`,
      compartmentId: cp.id,
      vehicle: cp.partition.split('-')[0],
      partition: cp.partition,
      shareKg: cp.shares,
      mixRange: {
        start: '2026-12-05T05:30:00+08:00',
        end: '2026-12-05T06:50:00+08:00',
      },
      at: '2026-12-05T06:50:00+08:00',
    });
    if (cp.separated !== false) {
      await svc.confirmCompartment({
        commandId: `cmd:confirm:${cp.id}`,
        compartmentId: cp.id,
        at: '2026-12-05T07:00:00+08:00',
      });
      await svc.dispatchCompartment({
        commandId: `cmd:dispatch:${cp.id}`,
        compartmentId: cp.id,
        manifestId: `MAN-${cp.partition}`,
        at: '2026-12-05T07:30:00+08:00',
      });
    }
  }

  // 检测记录按 reportedAt / takingAt 到达顺序处理，改判链由 revises 保证同范围同样批。
  const labOrdered = [...lab].sort((a, b) =>
    (a.reportedAt ?? a.takingAt) < (b.reportedAt ?? b.takingAt) ? -1 : 1);
  for (const r of labOrdered) {
    await svc.recordLabDecision({
      commandId: `cmd:lab:${r.id}`,
      labId: r.id,
      sampleScope: r.sampleScope,
      ref: r.ref,
      takingAt: r.takingAt,
      reportedAt: r.reportedAt ?? r.takingAt,
      decision: r.decision,
      revises: r.revises,
      at: r.reportedAt ?? r.takingAt,
    });
  }

  const factoryOrdered = [...factory].sort((a, b) => (a.receivedAt < b.receivedAt ? -1 : 1));
  for (const f of factoryOrdered) {
    await svc.recordFactoryReceipt({
      commandId: `cmd:receipt:${f.id}`,
      receiptId: f.id,
      compartmentId: f.ref,
      kind: f.kind,
      receivedKg: f.receivedKg,
      claimRef: f.claimRef,
      corrects: f.corrects,
      receivedAt: f.receivedAt,
      at: f.receivedAt,
    });
  }

  return store;
}
