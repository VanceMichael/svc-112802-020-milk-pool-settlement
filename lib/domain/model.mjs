import { DomainError, assertGrams } from './quantities.mjs';

/**
 * 事件重放模型。fold 只做机械的状态演进，业务不变量放在 app 层命令里；
 * 模型同时提供各读视图使用的派生查询。
 */

export function createState() {
  return {
    commandIds: new Set(),
    contracts: new Map(), // supplier -> contract
    batches: new Map(), // batchId -> batch
    compartments: new Map(), // compartmentId -> compartment
    labRecords: new Map(), // labId -> 原始检测记录（含改判链）
    reviewNotices: [], // 跨舱复核通知
    receipts: new Map(), // receiptId -> 工厂回执
    liabilityAdjustments: new Map(), // adjustmentId
    invoices: new Map(), // key(批次/舱) -> { markedAt, ... }
  };
}

export function fold(state, event) {
  switch (event.type) {
    case 'ContractRegistered':
      state.contracts.set(event.supplier, { ...event });
      break;

    case 'BatchRegistered':
      state.batches.set(event.batchId, {
        id: event.batchId,
        supplier: event.supplier,
        grade: event.grade,
        intakeGrams: event.intakeGrams,
        weighmentComplete: event.weighmentComplete,
        registeredAt: event.at,
        corrections: [],
        advances: [],
      });
      break;

    case 'WeightCorrected': {
      const batch = state.batches.get(event.batchId);
      batch.corrections.push({
        commandId: event.commandId,
        fromGrams: event.fromGrams,
        toGrams: event.toGrams,
        reason: event.reason,
        at: event.at,
      });
      batch.intakeGrams = event.toGrams;
      break;
    }

    case 'WeighmentFlaggedIncomplete': {
      const batch = state.batches.get(event.batchId);
      batch.weighmentComplete = false;
      break;
    }

    case 'AdvancePaid': {
      const batch = state.batches.get(event.batchId);
      batch.advances.push({ cents: event.cents, at: event.at, commandId: event.commandId });
      break;
    }

    case 'CompartmentRegistered':
      state.compartments.set(event.compartmentId, {
        id: event.compartmentId,
        vehicle: event.vehicle,
        partition: event.partition,
        shares: new Map(Object.entries(event.shareGrams)),
        mixRange: event.mixRange,
        status: 'registered',
        registeredAt: event.at,
        dispatch: null,
        holds: [], // 结构性暂停（称重/映射）
      });
      break;

    case 'CompartmentConfirmed': {
      const comp = state.compartments.get(event.compartmentId);
      comp.status = 'confirmed';
      comp.confirmedAt = event.at;
      break;
    }

    case 'CompartmentDispatchBlocked': {
      const comp = state.compartments.get(event.compartmentId);
      comp.holds = [...new Set([...comp.holds, event.reason])];
      break;
    }

    case 'CompartmentDispatched': {
      const comp = state.compartments.get(event.compartmentId);
      comp.status = 'dispatched';
      comp.dispatch = { at: event.at, manifestId: event.manifestId };
      break;
    }

    case 'LabDecisionRecorded':
      state.labRecords.set(event.labId, { ...event });
      break;

    case 'ReviewNoticeIssued':
      state.reviewNotices.push({ ...event });
      break;

    case 'FactoryReceiptRecorded':
      state.receipts.set(event.receiptId, { ...event });
      break;

    case 'LiabilityAdjustmentRecorded':
      state.liabilityAdjustments.set(event.adjustmentId, { ...event });
      break;

    case 'InvoiceMarked':
      state.invoices.set(event.key, {
        key: event.key,
        markedAt: event.at,
        commandId: event.commandId,
        snapshot: event.snapshot ?? null,
      });
      break;

    default:
      throw new DomainError('UNKNOWN_EVENT', `未知事件类型：${event.type}`);
  }
  return state;
}

// ---------- 派生查询 ----------

/** 一个引用（源批号或舱号）当前有效的检测结论：改判链末端（未被任何记录 revises）。 */
export function effectiveLabDecision(state, ref) {
  const records = [...state.labRecords.values()].filter((r) => r.ref === ref);
  if (records.length === 0) return null;
  const revisedIds = new Set(records.map((r) => r.revises).filter(Boolean));
  const tips = records.filter((r) => !revisedIds.has(r.id));
  if (tips.length === 0) return records[records.length - 1];
  // 同一引用理论上只有一条链；多条并链时取取样/到达最晚者。
  return tips.sort((a, b) => (a.takingAt < b.takingAt ? -1 : 1) || (a.at < b.at ? -1 : 1)).pop();
}

/** 源批当前有效的源样结论。 */
export function sourceDecision(state, batchId) {
  const tip = effectiveLabDecision(state, batchId);
  return tip && tip.sampleScope === '源样' ? tip : null;
}

/** 舱当前有效的混合样结论。 */
export function mixDecision(state, compartmentId) {
  const tip = effectiveLabDecision(state, compartmentId);
  return tip && tip.sampleScope === '混合样' ? tip : null;
}

/** 含有某源批的所有已确认/已发车舱。 */
export function compartmentsContaining(state, batchId) {
  return [...state.compartments.values()].filter((c) => c.shares.has(batchId));
}

/** 舱确认装载总量（克），以确认时的份额为准，后续称重修正不改写历史份额。 */
export function loadedGrams(comp) {
  let sum = 0;
  for (const grams of comp.shares.values()) sum += grams;
  return sum;
}

/** 舱的工厂回执链：按 corrects 找到当前有效回执。 */
export function effectiveReceipt(state, compartmentId) {
  const receipts = [...state.receipts.values()].filter((r) => r.compartmentId === compartmentId);
  if (receipts.length === 0) return null;
  const corrected = new Set(receipts.map((r) => r.corrects).filter(Boolean));
  return receipts.filter((r) => !corrected.has(r.receiptId)).pop() ?? receipts[receipts.length - 1];
}

/** 批次在某舱的确认份额（克），未入舱返回 0。 */
export function shareGrams(comp, batchId) {
  const value = comp.shares.get(batchId);
  if (value === undefined) return 0;
  return assertGrams(value, `${comp.id}/${batchId} 份额`);
}

/** 批次全部入舱份额合计，应与当前称重一致（入舱发生在修正前时可能不同，差异走复核）。 */
export function allocatedGramsOfBatch(state, batchId) {
  let sum = 0;
  for (const comp of state.compartments.values()) {
    sum += shareGrams(comp, batchId);
  }
  return sum;
}
