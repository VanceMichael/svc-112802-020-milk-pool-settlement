// 量值规则：全系统重量以整数克存储、金额以整数分存储，避免浮点累计误差。

export class DomainError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    Object.assign(this, extra);
  }
}

/** 千克（来源资料口径）转整数克。 */
export function kgToGrams(kg, label = '重量') {
  if (typeof kg !== 'number' || !Number.isFinite(kg) || kg < 0) {
    throw new DomainError('BAD_QUANTITY', `${label}须为非负数字（千克）：${kg}`);
  }
  return Math.round(kg * 1000);
}

export function assertGrams(value, label = '重量') {
  if (!Number.isInteger(value) || value < 0) {
    throw new DomainError('BAD_QUANTITY', `${label}须为非负整数克：${value}`);
  }
  return value;
}

export function assertCents(value, label = '金额') {
  if (!Number.isInteger(value) || value < 0) {
    throw new DomainError('BAD_QUANTITY', `${label}须为非负整数分：${value}`);
  }
  return value;
}

/**
 * 批号顺序：数字段按数值比较、其余按字符比较，例如 LD-8 排在 LD-10 之前。
 * 余数补足与同票舱排序都使用这个顺序。
 */
export function compareId(a, b) {
  const re = /(\d+)|(\D+)/g;
  const pa = String(a).match(re) ?? [];
  const pb = String(b).match(re) ?? [];
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const na = /^\d+$/.test(pa[i]);
    const nb = /^\d+$/.test(pb[i]);
    if (na && nb) {
      const d = Number(pa[i]) - Number(pb[i]);
      if (d !== 0) return d;
    } else if (pa[i] !== pb[i]) {
      return pa[i] < pb[i] ? -1 : 1;
    }
  }
  return 0;
}

/**
 * 按源重量比例分摊一个整数克总量（如短收、整舱损耗）。
 * entries: [源批号, 源重量克][]；返回 Map<源批号, 分摊克>，合计严格等于 totalGrams。
 * 先按比例取整，余数（每个源至多 1 克）按小数部分大者优先，
 * 小数相同按源批号顺序补足。
 */
export function allocateByWeight(totalGrams, entries) {
  assertGrams(totalGrams, '分摊总量');
  const sorted = entries
    .map(([id, grams]) => [id, assertGrams(grams, `源 ${id} 重量`)])
    .sort((a, b) => compareId(a[0], b[0]));
  const sum = sorted.reduce((acc, [, grams]) => acc + grams, 0);
  if (totalGrams > 0 && sum === 0) {
    throw new DomainError('UNALLOCATABLE', '源重量合计为零，无法按比例分摊');
  }
  const result = new Map();
  if (totalGrams === 0) {
    for (const [id] of sorted) result.set(id, 0);
    return result;
  }
  const rows = sorted.map(([id, grams], index) => {
    const exact = (totalGrams * grams) / sum;
    return { id, index, floor: Math.floor(exact), frac: exact - Math.floor(exact) };
  });
  let allocated = rows.reduce((acc, r) => acc + r.floor, 0);
  rows
    .sort((a, b) => b.frac - a.frac || a.index - b.index)
    .forEach((row) => {
      if (allocated < totalGrams) {
        row.floor += 1;
        allocated += 1;
      }
    });
  for (const row of rows) result.set(row.id, row.floor);
  return result;
}

/**
 * 把若干条“克重 × 每千克分价”的合同行结算成整数分。
 * lines: [{ key, grams, perKgCents }]，key 通常为 源批号:舱号。
 * 总额向下取整到分；各行先取整，余下的分按小数部分大者优先、
 * 相同则按 key 顺序补足，保证各行之和等于应付总额。
 */
export function allocateMoney(lines) {
  const sorted = [...lines].sort((a, b) => compareId(a.key, b.key));
  const exactRows = sorted.map((line, index) => {
    assertGrams(line.grams, `${line.key} 结算重量`);
    if (!Number.isInteger(line.perKgCents) || line.perKgCents < 0) {
      throw new DomainError('BAD_QUANTITY', `${line.key} 合同单价无效：${line.perKgCents}`);
    }
    const milliCents = line.grams * line.perKgCents; // 毫分
    return {
      key: line.key,
      index,
      floor: Math.floor(milliCents / 1000),
      frac: (milliCents % 1000) / 1000,
    };
  });
  const totalMilli = sorted.reduce((acc, l) => acc + l.grams * l.perKgCents, 0);
  const totalCents = Math.floor(totalMilli / 1000);
  let allocated = exactRows.reduce((acc, r) => acc + r.floor, 0);
  exactRows
    .sort((a, b) => b.frac - a.frac || a.index - b.index)
    .forEach((row) => {
      if (allocated < totalCents) {
        row.floor += 1;
        allocated += 1;
      }
    });
  return new Map(exactRows.map((r) => [r.key, r.floor]));
}
