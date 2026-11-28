import { allocateMoney, compareId } from './quantities.mjs';
import {
  compartmentsContaining,
  effectiveReceipt,
  loadedGrams,
  mixDecision,
  shareGrams,
  sourceDecision,
} from './model.mjs';
import { invoiceKey, receivedOfBatch } from './service.mjs';

/** 存储当前演进状态。 */
export function currentState(store) {
  return store.state();
}

// ---------- 牧场：批次追溯 ----------

/**
 * 牧场查一个批次：每个舱的确认份额、已签收、短收分摊、扣留/待结论原因与实际应收。
 * 已离站但尚未有结论的量仍然查得见。
 */
export function traceBatch(state, batchId) {
  const batch = state.batches.get(batchId);
  if (!batch) return null;
  const comps = compartmentsContaining(state, batchId);
  const sourceTip = sourceDecision(state, batchId);
  const lines = comps.map((comp) => {
    const share = shareGrams(comp, batchId);
    const receipt = effectiveReceipt(state, comp.id);
    const mix = mixDecision(state, comp.id);
    const shortPart = receipt?.shortfall?.perBatch[batchId] ?? 0;
    const received = receivedOfBatch(state, comp, batchId);
    const notices = state.reviewNotices.filter(
      (n) => n.batchId === batchId && n.compartmentId === comp.id,
    );
    const adjustments = [...state.liabilityAdjustments.values()].filter(
      (a) =>
        a.compartmentId === comp.id && (a.batchId === batchId || a.batchIds?.includes(batchId)),
    );
    return {
      compartmentId: comp.id,
      partition: comp.partition,
      status: comp.status,
      holds: comp.holds,
      shareGrams: share,
      mixRange: comp.mixRange,
      mixDecision: mix ? { labId: mix.labId, decision: mix.decision } : null,
      dispatch: comp.dispatch,
      receipt: receipt
        ? {
            receiptId: receipt.receiptId,
            kind: receipt.kind,
            receivedGrams: receipt.receivedGrams,
            claimRef: receipt.claimRef,
            shortfallGrams: shortPart,
            shortfallBasis: receipt.shortfall?.basis ?? null,
          }
        : null,
      receivedGrams: received,
      reviewNotices: notices.map((n) => ({
        noticeId: n.noticeId,
        reason: n.reason,
        at: n.at,
      })),
      liability: adjustments.map((a) => ({
        adjustmentId: a.adjustmentId,
        kind: a.kind,
        deductionGrams: a.deductionGrams ?? null,
        retestBasis: a.retestBasis,
      })),
      pendingReason: pendingReason(state, comp, sourceTip),
    };
  });

  const totalShare = lines.reduce((acc, l) => acc + l.shareGrams, 0);
  const totalReceived = lines.reduce((acc, l) => acc + l.receivedGrams, 0);
  return {
    batchId,
    supplier: batch.supplier,
    grade: batch.grade,
    intakeGrams: batch.intakeGrams,
    weighmentComplete: batch.weighmentComplete,
    weightCorrections: batch.corrections,
    sourceDecision: sourceTip
      ? { labId: sourceTip.labId, decision: sourceTip.decision, takingAt: sourceTip.takingAt }
      : null,
    compartments: lines,
    totals: {
      shareGrams: totalShare,
      receivedGrams: totalReceived,
      pendingGrams: totalShare - totalReceived,
    },
  };
}

function pendingReason(state, comp, sourceTip) {
  const reasons = [];
  if (comp.holds.length > 0) reasons.push(...comp.holds);
  if (sourceTip?.decision === '不合格') {
    reasons.push(`源样 ${sourceTip.labId} 有效不合格，含该批的舱扣留追查`);
  }
  if (sourceTip?.decision === '搁置') reasons.push(`源样 ${sourceTip.labId} 搁置待复检`);
  const mix = mixDecision(state, comp.id);
  if (mix?.decision === '搁置') {
    reasons.push(`混合样 ${mix.labId} 搁置（仅约束本舱，不定责单一牧场）`);
  }
  const receipt = effectiveReceipt(state, comp.id);
  if (receipt?.kind === '待复检') reasons.push(`工厂 ${receipt.receiptId} 待复检（非零重量验收）`);
  if (receipt?.kind === '拒收确认') reasons.push(`工厂 ${receipt.receiptId} 拒收确认`);
  const joint = [...state.liabilityAdjustments.values()].some(
    (a) => a.kind === 'joint-review' && a.compartmentId === comp.id,
  );
  if (joint) reasons.push('多源头共同待核查，未定责');
  return [...new Set(reasons)];
}

// ---------- 装运方：可交舱视图 ----------

/** 装运方根据可交的舱继续服务，不被另一舱未知状态拖住。 */
export function dispatchBoard(state) {
  return [...state.compartments.values()]
    .sort((a, b) => compareId(a.id, b.id))
    .map((comp) => {
      const rejectedSource = [...comp.shares.keys()].filter((batchId) => {
        const tip = sourceDecision(state, batchId);
        return tip?.decision === '不合格';
      });
      const mix = mixDecision(state, comp.id);
      const blockedReasons = [...comp.holds];
      if (rejectedSource.length) {
        blockedReasons.push(`源样不合格批：${rejectedSource.join('、')}`);
      }
      if (mix?.decision === '搁置') {
        blockedReasons.push(`混合样 ${mix.labId} 搁置（仅约束本舱）`);
      }
      const canDispatch = comp.status === 'confirmed' && blockedReasons.length === 0;
      return {
        compartmentId: comp.id,
        vehicle: comp.vehicle,
        partition: comp.partition,
        status: comp.status,
        loadedGrams: loadedGrams(comp),
        canDispatch,
        blockedReasons: [...new Set(blockedReasons)],
      };
    });
}

/** 单舱视图：确认组成、检测、回执、短收分摊。 */
export function compartmentView(state, compartmentId) {
  const comp = state.compartments.get(compartmentId);
  if (!comp) return null;
  const receipt = effectiveReceipt(state, compartmentId);
  const mix = mixDecision(state, compartmentId);
  return {
    compartmentId: comp.id,
    vehicle: comp.vehicle,
    partition: comp.partition,
    status: comp.status,
    holds: comp.holds,
    mixRange: comp.mixRange,
    shares: Object.fromEntries(comp.shares),
    loadedGrams: loadedGrams(comp),
    dispatch: comp.dispatch,
    mixDecision: mix
      ? { labId: mix.labId, decision: mix.decision, takingAt: mix.takingAt }
      : null,
    receipt: receipt
      ? {
          receiptId: receipt.receiptId,
          kind: receipt.kind,
          receivedGrams: receipt.receivedGrams,
          loadedGrams: receipt.loadedGrams,
          claimRef: receipt.claimRef,
          corrects: receipt.corrects,
          shortfall: receipt.shortfall,
          receivedAt: receipt.receivedAt,
        }
      : null,
  };
}

// ---------- 财务：逐场清分 ----------

function openReasons(state, comp, batchId, sourceTip) {
  const receipt = effectiveReceipt(state, comp.id);
  const notices = state.reviewNotices.filter(
    (n) => n.batchId === batchId && n.compartmentId === comp.id,
  );
  const joint = [...state.liabilityAdjustments.values()].some(
    (a) => a.kind === 'joint-review' && a.compartmentId === comp.id,
  );
  const reasons = [];
  if (sourceTip?.decision === '不合格') reasons.push(`源样 ${sourceTip.labId} 有效不合格待追查`);
  if (sourceTip?.decision === '搁置') reasons.push(`源样 ${sourceTip.labId} 搁置待复检`);
  const mix = mixDecision(state, comp.id);
  if (mix?.decision === '搁置') {
    reasons.push(`混合样 ${mix.labId} 搁置（仅约束本舱，不定责单一牧场）`);
  }
  if (notices.length) reasons.push('已发复核通知，按实际接收追查');
  if (receipt?.kind === '待复检') reasons.push(`工厂 ${receipt.receiptId} 待复检（非零重量验收）`);
  if (receipt?.kind === '拒收确认') reasons.push(`工厂 ${receipt.receiptId} 拒收确认`);
  if (joint) reasons.push('多源头共同待核查，未定责');
  return [...new Set(reasons)];
}

/**
 * 计算某供应商在开账时点的应付快照（克/分），开账后该值冻结，
 * 之后的责任更正只进入差额袋。
 */
export function invoiceSnapshot(state, supplier) {
  const contract = state.contracts.get(supplier);
  const perKgCents = contract?.perKgCents ?? 0;
  const lines = [];
  for (const batch of state.batches.values()) {
    if (batch.supplier !== supplier) continue;
    for (const comp of compartmentsContaining(state, batch.id)) {
      const received = receivedOfBatch(state, comp, batch.id);
      if (received > 0) {
        lines.push({
          key: invoiceKey(batch.id, comp.id),
          batchId: batch.id,
          compartmentId: comp.id,
          grams: received,
          perKgCents,
        });
      }
    }
  }
  const money = allocateMoney(lines.map((l) => ({ key: l.key, grams: l.grams, perKgCents: l.perKgCents })));
  return {
    lines: lines.map((l) => ({ ...l, cents: money.get(l.key) ?? 0 })),
    totalCents: lines.reduce((acc, l) => acc + (money.get(l.key) ?? 0), 0),
  };
}

/**
 * 四个钱袋严格区分：
 * 1. advances 初次交奶已付周转款
 * 2. settled 厂端已可结算金额（开账行使用开账快照，后续不被覆盖）
 * 3. withheld 受扣留需追查的份额（按合同价折算的参考金额，非定责）
 * 4. postInvoiceDifferences 开账后产生的差额
 */
export function financeOfSupplier(state, supplier) {
  const batches = [...state.batches.values()].filter((b) => b.supplier === supplier);
  const contract = state.contracts.get(supplier);
  const perKgCents = contract?.perKgCents ?? 0;
  const advances = [];
  const settleInput = [];
  const withheldInput = [];
  const differenceLines = [];
  const settledOut = [];
  const withheldOut = [];

  for (const batch of batches) {
    for (const comp of compartmentsContaining(state, batch.id)) {
      const key = invoiceKey(batch.id, comp.id);
      const invoice = state.invoices.get(key);
      const share = shareGrams(comp, batch.id);
      const received = receivedOfBatch(state, comp, batch.id);
      const sourceTip = sourceDecision(state, batch.id);
      const reasons = openReasons(state, comp, batch.id, sourceTip);
      const sourceAdjustments = [...state.liabilityAdjustments.values()].filter(
        (a) =>
          a.compartmentId === comp.id &&
          a.kind === 'source' &&
          a.batchId === batch.id,
      );
      const deductionGrams = sourceAdjustments.reduce((acc, a) => acc + a.deductionGrams, 0);
      const payableGrams = Math.max(0, received - deductionGrams);
      const heldGrams = Math.max(0, share - payableGrams);

      if (invoice) {
        // 已开账：金额取开账快照，任何后续责任/更正只进差额袋，绝不覆盖原账。
        const snap = invoice.snapshot?.lines.find((l) => l.key === key);
        if (snap) {
          settledOut.push({
            batchId: batch.id,
            compartmentId: comp.id,
            receivedGrams: snap.grams,
            cents: snap.cents,
            invoiced: true,
          });
        }
        const currentCents = (grams) =>
          allocateMoney([{ key: 'tmp', grams, perKgCents }]).get('tmp') ?? 0;
        if (deductionGrams > 0) {
          differenceLines.push({
            batchId: batch.id,
            compartmentId: comp.id,
            deductionGrams,
            cents: currentCents(deductionGrams),
            reason: '开账后定责扣量，单列差额，不覆盖已开账金额',
          });
        }
        if (heldGrams > 0 && reasons.length > 0) {
          withheldInput.push({
            key: `${key}:held`,
            batchId: batch.id,
            compartmentId: comp.id,
            grams: heldGrams,
            reasons,
          });
        }
      } else if (payableGrams > 0) {
        settleInput.push({ key, batchId: batch.id, compartmentId: comp.id, grams: payableGrams });
        // 有追查/扣留原因时（如离站后源样不合格），该舱份额仍列扣留参考行，
        // 与已可结算金额分列；正常短收无原因则按实收结算即可。
        if (reasons.length > 0) {
          withheldInput.push({
            key: `${key}:held`,
            batchId: batch.id,
            compartmentId: comp.id,
            grams: share,
            reasons,
          });
        }
      } else if (heldGrams > 0 || reasons.length > 0) {
        withheldInput.push({
          key: `${key}:held`,
          batchId: batch.id,
          compartmentId: comp.id,
          grams: heldGrams,
          reasons,
        });
      }
    }
    for (const advance of batch.advances) {
      advances.push({ batchId: batch.id, cents: advance.cents, at: advance.at });
    }
  }

  const settleMoney = allocateMoney(
    settleInput.map((l) => ({ key: l.key, grams: l.grams, perKgCents })),
  );
  for (const l of settleInput) {
    settledOut.push({
      batchId: l.batchId,
      compartmentId: l.compartmentId,
      receivedGrams: l.grams,
      cents: settleMoney.get(l.key) ?? 0,
      invoiced: false,
    });
  }
  const heldMoney = allocateMoney(
    withheldInput.map((l) => ({ key: l.key, grams: l.grams, perKgCents })),
  );
  for (const l of withheldInput) {
    withheldOut.push({
      batchId: l.batchId,
      compartmentId: l.compartmentId,
      withheldGrams: l.grams,
      referenceCents: heldMoney.get(l.key) ?? 0,
      reasons: l.reasons,
    });
  }

  return {
    supplier,
    contract: contract ? { grade: contract.grade, perKgCents: contract.perKgCents } : null,
    buckets: {
      advanceCents: advances.reduce((acc, a) => acc + a.cents, 0),
      settledCents: settledOut.reduce((acc, l) => acc + l.cents, 0),
      withheldReferenceCents: withheldOut.reduce((acc, l) => acc + l.referenceCents, 0),
      postInvoiceDifferenceCents: differenceLines.reduce((acc, l) => acc + l.cents, 0),
    },
    advances,
    settled: settledOut.sort((a, b) => compareId(a.batchId, b.batchId) || compareId(a.compartmentId, b.compartmentId)),
    withheld: withheldOut,
    postInvoiceDifferences: differenceLines,
  };
}

/** 全部供应商财务汇总。 */
export function financeBoard(state) {
  const suppliers = [...new Set([...state.batches.values()].map((b) => b.supplier))].sort();
  return suppliers.map((supplier) => financeOfSupplier(state, supplier));
}
