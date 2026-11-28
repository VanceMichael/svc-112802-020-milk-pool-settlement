import { ensureCommandId, nowAt } from './store.mjs';
import {
  DomainError,
  allocateByWeight,
  assertCents,
  assertGrams,
  compareId,
  kgToGrams,
} from './quantities.mjs';
import {
  allocatedGramsOfBatch,
  compartmentsContaining,
  effectiveReceipt,
  loadedGrams,
  shareGrams,
  sourceDecision,
} from './model.mjs';

const FACTORY_KINDS = new Set(['签收', '待复检', '拒收确认']);
const LAB_DECISIONS = new Set(['合格', '搁置', '不合格']);

/** 命令服务：每个方法校验业务不变量后向事件存储追加事件。 */
export class MilkPoolService {
  constructor(store, clock = nowAt) {
    this.store = store;
    this.clock = clock;
  }

  #state() {
    return this.store.state();
  }

  #batch(state, batchId) {
    const batch = state.batches.get(batchId);
    if (!batch) throw new DomainError('UNKNOWN_BATCH', `没有此源批：${batchId}`);
    return batch;
  }

  #compartment(state, compartmentId) {
    const comp = state.compartments.get(compartmentId);
    if (!comp) throw new DomainError('UNKNOWN_COMPARTMENT', `没有此舱：${compartmentId}`);
    return comp;
  }

  // ---------- 合同与站点称重 ----------

  async registerContract(command) {
    const state = this.#state();
    ensureCommandId(state, command.commandId);
    const perKgCents = command.perKgCents;
    const advanceCents = command.advanceCents ?? 0;
    if (!Number.isInteger(perKgCents) || perKgCents < 0) {
      throw new DomainError('BAD_CONTRACT', 'perKgCents 须为非负整数分');
    }
    assertCents(advanceCents, '周转款');
    await this.store.append({
      type: 'ContractRegistered',
      commandId: command.commandId,
      supplier: command.supplier,
      grade: command.grade,
      perKgCents,
      advanceCents,
      at: command.at ?? this.clock(),
    });
  }

  /**
   * 站点交付：用稳定批号与供应合同识别当天交奶记录。
   * weighmentComplete=false 表示没有完整称重，只暂停受影响舱，绝不允许用发车单总量替代。
   */
  async registerBatch(command) {
    const state = this.#state();
    ensureCommandId(state, command.commandId);
    if (state.batches.has(command.batchId)) {
      throw new DomainError('DUPLICATE_BATCH', `源批已登记：${command.batchId}`);
    }
    const contract = state.contracts.get(command.supplier);
    if (!contract) {
      throw new DomainError('NO_CONTRACT', `供应商没有可用合同：${command.supplier}`);
    }
    if (command.grade && command.grade !== contract.grade) {
      throw new DomainError(
        'GRADE_MISMATCH',
        `交奶等级 ${command.grade} 与合同等级 ${contract.grade} 不一致`,
      );
    }
    const weighmentComplete = command.weighmentComplete !== false;
    const intakeGrams = weighmentComplete
      ? kgToGrams(command.intakeKg, '站点称重')
      : command.intakeKg === undefined
        ? 0
        : kgToGrams(command.intakeKg, '站点称重');
    await this.store.append({
      type: 'BatchRegistered',
      commandId: command.commandId,
      batchId: command.batchId,
      supplier: command.supplier,
      grade: contract.grade,
      intakeGrams,
      weighmentComplete,
      at: command.at ?? this.clock(),
    });
  }

  /** 修正称重：保留完整变动轨迹；若修正发生在装舱之后，受影响舱进入结构性暂停/复核。 */
  async correctWeight(command) {
    const state = this.#state();
    ensureCommandId(state, command.commandId);
    const batch = this.#batch(state, command.batchId);
    const toGrams = kgToGrams(command.toKg, '修正后称重');
    if (toGrams === batch.intakeGrams) {
      throw new DomainError('NO_CHANGE', '修正后重量与当前重量相同');
    }
    const events = [
      {
        type: 'WeightCorrected',
        commandId: command.commandId,
        batchId: command.batchId,
        fromGrams: batch.intakeGrams,
        toGrams,
        reason: command.reason ?? '',
        at: command.at ?? this.clock(),
      },
    ];
    for (const comp of compartmentsContaining(state, command.batchId)) {
      if (comp.status === 'registered' || comp.status === 'confirmed') {
        events.push({
          type: 'CompartmentDispatchBlocked',
          commandId: `${command.commandId}:block:${comp.id}`,
          compartmentId: comp.id,
          reason: `源批 ${command.batchId} 称重修正待重新核对`,
          at: command.at ?? this.clock(),
        });
      } else {
        events.push({
          type: 'ReviewNoticeIssued',
          commandId: `${command.commandId}:notice:${comp.id}`,
          noticeId: command.commandId,
          batchId: command.batchId,
          compartmentId: comp.id,
          reason: '称重修正：舱已离站，按实际接收发起复核',
          action: '复核',
          at: command.at ?? this.clock(),
        });
      }
    }
    for (const event of events) await this.store.append(event);
  }

  async flagIncompleteWeighment(command) {
    const state = this.#state();
    ensureCommandId(state, command.commandId);
    const batch = this.#batch(state, command.batchId);
    const events = [
      {
        type: 'WeighmentFlaggedIncomplete',
        commandId: command.commandId,
        batchId: command.batchId,
        reason: command.reason ?? '没有完整称重',
        at: command.at ?? this.clock(),
      },
    ];
    // 只暂停含有该批的舱，其他舱照常。
    for (const comp of compartmentsContaining(state, batch.id)) {
      if (comp.status !== 'dispatched') {
        events.push({
          type: 'CompartmentDispatchBlocked',
          commandId: `${command.commandId}:block:${comp.id}`,
          compartmentId: comp.id,
          reason: `源批 ${batch.id} 称重不完整`,
          at: command.at ?? this.clock(),
        });
      }
    }
    for (const event of events) await this.store.append(event);
  }

  /** 初次交奶已付周转款，单独记账，不参与最终应付冲抵逻辑的自动改写。 */
  async payAdvance(command) {
    const state = this.#state();
    ensureCommandId(state, command.commandId);
    this.#batch(state, command.batchId);
    assertCents(command.cents, '周转款');
    await this.store.append({
      type: 'AdvancePaid',
      commandId: command.commandId,
      batchId: command.batchId,
      cents: command.cents,
      at: command.at ?? this.clock(),
    });
  }

  // ---------- 装舱交接 ----------

  /**
   * 装舱：记录每个源批份额（克）与实际混合时间范围。
   * 一个源批可以分在多个舱；映射不清（找不到源批/份额为负）直接拒绝。
   */
  async registerCompartment(command) {
    const state = this.#state();
    ensureCommandId(state, command.commandId);
    if (state.compartments.has(command.compartmentId)) {
      throw new DomainError('DUPLICATE_COMPARTMENT', `舱已登记：${command.compartmentId}`);
    }
    const entries = Object.entries(command.shareKg ?? {});
    if (entries.length === 0) {
      throw new DomainError('EMPTY_COMPARTMENT', '装舱至少包含一个源批份额');
    }
    const shareGramsMap = {};
    for (const [batchId, kg] of entries) {
      const batch = this.#batch(state, batchId);
      const grams = kgToGrams(kg, `${batchId} 入舱份额`);
      if (grams === 0) throw new DomainError('ZERO_SHARE', `${batchId} 入舱份额为零，映射不清`);
      shareGramsMap[batchId] = grams;
      const already = allocatedGramsOfBatch(state, batchId);
      if (already + grams > batch.intakeGrams && batch.weighmentComplete) {
        throw new DomainError(
          'SHARE_EXCEEDS_WEIGHT',
          `${batchId} 累计入舱 ${already + grams}g 超过站点称重 ${batch.intakeGrams}g`,
        );
      }
    }
    if (!command.mixRange || !command.mixRange.start || !command.mixRange.end) {
      throw new DomainError('NO_MIX_RANGE', '必须记录实际混合范围 start/end');
    }
    if (new Date(command.mixRange.start) > new Date(command.mixRange.end)) {
      throw new DomainError('BAD_MIX_RANGE', '混合范围开始晚于结束');
    }
    await this.store.append({
      type: 'CompartmentRegistered',
      commandId: command.commandId,
      compartmentId: command.compartmentId,
      vehicle: command.vehicle,
      partition: command.partition,
      shareGrams: shareGramsMap,
      mixRange: command.mixRange,
      at: command.at ?? this.clock(),
    });
  }

  /** 确认组成：确认后的组成可追踪；称重不完整或映射不清的舱只暂停受影响舱。 */
  async confirmCompartment(command) {
    const state = this.#state();
    ensureCommandId(state, command.commandId);
    const comp = this.#compartment(state, command.compartmentId);
    if (comp.status !== 'registered') {
      throw new DomainError('BAD_STATUS', `舱 ${comp.id} 当前状态 ${comp.status} 不可确认`);
    }
    for (const batchId of comp.shares.keys()) {
      const batch = this.#batch(state, batchId);
      if (!batch.weighmentComplete) {
        await this.store.append({
          type: 'CompartmentDispatchBlocked',
          commandId: `${command.commandId}:block:${comp.id}`,
          compartmentId: comp.id,
          reason: `源批 ${batchId} 没有完整称重`,
          at: command.at ?? this.clock(),
        });
        throw new DomainError(
          'WEIGHMENT_INCOMPLETE',
          `舱 ${comp.id} 含未完成称重的源批 ${batchId}，已暂停该舱交付`,
          { compartmentId: comp.id, batchId },
        );
      }
    }
    await this.store.append({
      type: 'CompartmentConfirmed',
      commandId: command.commandId,
      compartmentId: comp.id,
      at: command.at ?? this.clock(),
    });
  }

  /** 发车：只能发可交的舱；发车单总量不参与重量计算，装载量以确认份额合计为准。 */
  async dispatchCompartment(command) {
    const state = this.#state();
    ensureCommandId(state, command.commandId);
    const comp = this.#compartment(state, command.compartmentId);
    if (comp.status !== 'confirmed') {
      throw new DomainError('BAD_STATUS', `舱 ${comp.id} 未确认，不能发车（当前 ${comp.status}）`);
    }
    if (comp.holds.length > 0) {
      throw new DomainError(
        'COMPARTMENT_BLOCKED',
        `舱 ${comp.id} 处于暂停：${comp.holds.join('；')}`,
      );
    }
    // 源样已有效不合格的批，其未离站舱不得交付。
    for (const batchId of comp.shares.keys()) {
      const decision = sourceDecision(state, batchId);
      if (decision?.decision === '不合格') {
        throw new DomainError(
          'SOURCE_REJECTED',
          `舱 ${comp.id} 含源样有效不合格批 ${batchId}（${decision.labId}），暂停交付`,
        );
      }
    }
    await this.store.append({
      type: 'CompartmentDispatched',
      commandId: command.commandId,
      compartmentId: comp.id,
      manifestId: command.manifestId,
      at: command.at ?? this.clock(),
    });
  }

  // ---------- 质检决定 ----------

  /**
   * 检测结论按源样/混合样分别判断。
   * - 源样“有效不合格”（改判链末端）影响含该批的所有舱；已离站的发复核通知，未离站的暂停。
   * - 混合样结论只约束该舱，不能给单一牧场定责。
   * - 复检改判必须 revises 同一取样范围/批次的早先结论。
   */
  async recordLabDecision(command) {
    const state = this.#state();
    ensureCommandId(state, command.commandId);
    if (state.labRecords.has(command.labId)) {
      throw new DomainError('DUPLICATE_LAB_RECORD', `检测记录已存在：${command.labId}`);
    }
    if (!LAB_DECISIONS.has(command.decision)) {
      throw new DomainError('BAD_DECISION', `未知检测结论：${command.decision}`);
    }
    const scope = command.sampleScope;
    if (scope !== '源样' && scope !== '混合样') {
      throw new DomainError('BAD_SCOPE', `取样范围须为源样或混合样：${scope}`);
    }
    if (scope === '源样' && !state.batches.has(command.ref)) {
      throw new DomainError('UNKNOWN_BATCH', `源样引用的源批不存在：${command.ref}`);
    }
    if (scope === '混合样' && !state.compartments.has(command.ref)) {
      throw new DomainError('UNKNOWN_COMPARTMENT', `混合样引用的舱不存在：${command.ref}`);
    }
    if (command.revises) {
      const prior = state.labRecords.get(command.revises);
      if (!prior) throw new DomainError('UNKNOWN_LAB_RECORD', `被改判记录不存在：${command.revises}`);
      if (prior.sampleScope !== scope || prior.ref !== command.ref) {
        throw new DomainError(
          'REVISE_SCOPE_MISMATCH',
          '复检改判必须与原取样范围和批次对应',
        );
      }
      if (prior.takingAt !== command.takingAt) {
        throw new DomainError(
          'REVISE_SAMPLE_MISMATCH',
          '复检改判必须对应同一次取样（takingAt 不一致）',
        );
      }
    }
    const events = [
      {
        type: 'LabDecisionRecorded',
        commandId: command.commandId,
        labId: command.labId,
        sampleScope: scope,
        ref: command.ref,
        takingAt: command.takingAt,
        reportedAt: command.reportedAt ?? null,
        decision: command.decision,
        revises: command.revises ?? null,
        at: command.at ?? this.clock(),
      },
    ];

    if (scope === '源样' && command.decision === '不合格') {
      for (const comp of compartmentsContaining(state, command.ref)) {
        if (comp.status === 'dispatched') {
          // 已离站的量仍可查见：发与实际接收对应的复核通知，不抹掉重量。
          events.push({
            type: 'ReviewNoticeIssued',
            commandId: `${command.commandId}:notice:${comp.id}`,
            noticeId: `RN-${command.labId}-${comp.id}`,
            batchId: command.ref,
            compartmentId: comp.id,
            reason: `源样 ${command.labId} 有效不合格，舱已离站，按实际接收复核`,
            action: '复核',
            at: command.at ?? this.clock(),
          });
        } else {
          events.push({
            type: 'CompartmentDispatchBlocked',
            commandId: `${command.commandId}:block:${comp.id}`,
            compartmentId: comp.id,
            reason: `源批 ${command.ref} 源样有效不合格（${command.labId}）`,
            at: command.at ?? this.clock(),
          });
        }
      }
    }
    for (const event of events) await this.store.append(event);
  }

  // ---------- 工厂签收 ----------

  /**
   * 工厂分舱确认。
   * - 已签收量不得超过该舱确认装载量；
   * - “待复检”不是零重量验收，必须以后续 corrects 回执改判；
   * - 短收在没有单独证据时按各源重量比例分摊（克），余数按源批号顺序补足。
   */
  async recordFactoryReceipt(command) {
    const state = this.#state();
    ensureCommandId(state, command.commandId);
    if (state.receipts.has(command.receiptId)) {
      throw new DomainError('DUPLICATE_RECEIPT', `工厂回执已存在：${command.receiptId}`);
    }
    if (command.corrects) {
      const prior = state.receipts.get(command.corrects);
      if (!prior) throw new DomainError('UNKNOWN_RECEIPT', `被更正回执不存在：${command.corrects}`);
      if (prior.compartmentId !== command.compartmentId) {
        throw new DomainError('CORRECT_SCOPE_MISMATCH', '回执更正必须针对同一舱');
      }
    }
    const comp = this.#compartment(state, command.compartmentId);
    if (comp.status !== 'dispatched') {
      throw new DomainError('NOT_DISPATCHED', `舱 ${comp.id} 尚未发车，不能工厂签收`);
    }
    if (!FACTORY_KINDS.has(command.kind)) {
      throw new DomainError('BAD_RECEIPT_KIND', `未知回执类型：${command.kind}`);
    }
    const loaded = loadedGrams(comp);
    const receivedGrams = kgToGrams(command.receivedKg, '工厂接收量');

    if (command.kind === '签收') {
      if (receivedGrams === 0) {
        throw new DomainError('EMPTY_SIGN_OFF', '签收量为零时应使用拒收确认或待复检');
      }
      if (receivedGrams > loaded) {
        throw new DomainError(
          'RECEIVED_EXCEEDS_LOADED',
          `舱 ${comp.id} 签收 ${receivedGrams}g 超过确认装载 ${loaded}g`,
        );
      }
    } else if (receivedGrams !== 0) {
      // 待复检/拒收确认不得携带重量，待复检绝不按零重量验收。
      throw new DomainError(
        'RECEIPT_WITH_WEIGHT',
        `${command.kind} 不能携带接收重量，待复检不得当作零重量验收`,
      );
    }

    let shortfall = null;
    if (command.kind === '签收' && receivedGrams < loaded) {
      const entries = [...comp.shares.entries()].sort((a, b) => compareId(a[0], b[0]));
      const shortGrams = loaded - receivedGrams;
      const allocated = allocateByWeight(shortGrams, entries);
      shortfall = {
        shortGrams,
        perBatch: Object.fromEntries(allocated),
        basis: command.shortfallEvidence ? '单独证据' : '按源重量比例分摊',
        evidence: command.shortfallEvidence ?? null,
      };
    }
    await this.store.append({
      type: 'FactoryReceiptRecorded',
      commandId: command.commandId,
      receiptId: command.receiptId,
      compartmentId: command.compartmentId,
      kind: command.kind,
      receivedGrams,
      loadedGrams: loaded,
      claimRef: command.claimRef ?? null,
      corrects: command.corrects ?? null,
      shortfall,
      at: command.at ?? this.clock(),
      receivedAt: command.receivedAt ?? this.clock(),
    });
  }

  // ---------- 责任调整 ----------

  /**
   * 整舱损耗确认由某个源批造成：必须与工厂实际签收和专门复检依据相符。
   * 同一责任键只允许调整一次，更正后原来到账款不被覆盖、也不会在另一舱再扣一遍。
   */
  async assignLossLiability(command) {
    const state = this.#state();
    ensureCommandId(state, command.commandId);
    if (state.liabilityAdjustments.has(command.adjustmentId)) {
      throw new DomainError('DUPLICATE_ADJUSTMENT', `责任调整已存在：${command.adjustmentId}`);
    }
    const comp = this.#compartment(state, command.compartmentId);
    this.#batch(state, command.batchId);
    if (!comp.shares.has(command.batchId)) {
      throw new DomainError('BATCH_NOT_IN_COMPARTMENT', `${command.batchId} 不在舱 ${comp.id} 中`);
    }
    if (!command.retestBasis) {
      throw new DomainError('NO_RETEST_BASIS', '定责必须提供专门复检依据');
    }
    const receipt = effectiveReceipt(state, comp.id);
    if (!receipt) {
      throw new DomainError('NO_RECEIPT', '责任调整必须与工厂实际签收对应');
    }
    const deductionGrams = kgToGrams(command.deductionKg, '责任扣量');
    const maxDeduction = shareGrams(comp, command.batchId) - receivedOfBatch(state, comp, command.batchId);
    if (deductionGrams > maxDeduction) {
      throw new DomainError(
        'DEDUCTION_EXCEEDS_OPEN_AMOUNT',
        `扣量 ${deductionGrams}g 超过该批在本舱尚未签收的 ${maxDeduction}g`,
      );
    }
    const duplicate = [...state.liabilityAdjustments.values()].find(
      (a) => a.compartmentId === comp.id && a.batchId === command.batchId && a.kind === 'source',
    );
    if (duplicate) {
      throw new DomainError('LIABILITY_ALREADY_ASSIGNED', '同一舱同批责任已确定，禁止重复扣款');
    }
    await this.store.append({
      type: 'LiabilityAdjustmentRecorded',
      commandId: command.commandId,
      adjustmentId: command.adjustmentId,
      compartmentId: comp.id,
      batchId: command.batchId,
      kind: 'source',
      deductionGrams,
      retestBasis: command.retestBasis,
      receiptId: receipt.receiptId,
      at: command.at ?? this.clock(),
    });
  }

  /** 多个源头仍未厘清：标共同待核查，绝不为出结算均摊成已定责任。 */
  async markJointLossUnderReview(command) {
    const state = this.#state();
    ensureCommandId(state, command.commandId);
    const comp = this.#compartment(state, command.compartmentId);
    for (const batchId of command.batchIds) {
      if (!comp.shares.has(batchId)) {
        throw new DomainError('BATCH_NOT_IN_COMPARTMENT', `${batchId} 不在舱 ${comp.id} 中`);
      }
    }
    await this.store.append({
      type: 'LiabilityAdjustmentRecorded',
      commandId: command.commandId,
      adjustmentId: command.adjustmentId,
      compartmentId: comp.id,
      batchIds: [...command.batchIds].sort(compareId),
      kind: 'joint-review',
      retestBasis: command.retestBasis ?? '多源头责任未厘清，共同待核查',
      at: command.at ?? this.clock(),
    });
  }

  /** 开账标记：开账后的差额单独列示，不回写已开账金额。 */
  async markInvoice(command) {
    const state = this.#state();
    ensureCommandId(state, command.commandId);
    const key = invoiceKey(command.batchId, command.compartmentId);
    if (state.invoices.has(key)) {
      throw new DomainError('INVOICE_EXISTS', `已开账：${key}`);
    }
    const comp = this.#compartment(state, command.compartmentId);
    const batch = this.#batch(state, command.batchId);
    if (!comp.shares.has(command.batchId)) {
      throw new DomainError('BATCH_NOT_IN_COMPARTMENT', `${batch.id} 不在舱 ${comp.id} 中`);
    }
    // 开账时点快照在此计算并随事件冻结，后续重放不重新求值。
    const { invoiceSnapshot } = await import('./views.mjs');
    const snapshot = invoiceSnapshot(state, batch.supplier);
    await this.store.append({
      type: 'InvoiceMarked',
      commandId: command.commandId,
      key,
      batchId: command.batchId,
      compartmentId: command.compartmentId,
      snapshot,
      at: command.at ?? this.clock(),
    });
  }
}

export function invoiceKey(batchId, compartmentId) {
  return `${batchId}:${compartmentId}`;
}

/** 该批在某舱当前已被工厂接收的克数（短收分摊后）。 */
export function receivedOfBatch(state, comp, batchId) {
  const receipt = effectiveReceipt(state, comp.id);
  const share = shareGrams(comp, batchId);
  if (!receipt || receipt.kind !== '签收') return 0;
  const shortPart = receipt.shortfall?.perBatch[batchId] ?? 0;
  return assertGrams(share - shortPart, `${batchId} 在 ${comp.id} 的接收量`);
}
