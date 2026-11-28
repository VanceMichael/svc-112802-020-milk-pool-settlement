import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  allocateByWeight,
  allocateMoney,
  compareId,
  kgToGrams,
} from '../lib/domain/quantities.mjs';

test('千克转克使用整数，杜绝浮点累计', () => {
  assert.equal(kgToGrams(1750), 1750000);
  assert.equal(kgToGrams(0.1), 100);
  assert.throws(() => kgToGrams(-1), /非负/);
});

test('批号顺序：数字段按数值，LD-8 在 LD-10 前', () => {
  assert.deepEqual(['LD-10', 'LD-8', 'LD-9'].sort(compareId), ['LD-8', 'LD-9', 'LD-10']);
});

test('短收按源重量比例分摊，合计严格守恒，余数按批号顺序补足', () => {
  // 60000g 按 650:1700 分摊：16595.74 / 43404.26
  const r = allocateByWeight(60000, [
    ['LD-10', 1700000],
    ['LD-8', 650000],
  ]);
  assert.equal(r.get('LD-8'), 16596);
  assert.equal(r.get('LD-10'), 43404);
  assert.equal(r.get('LD-8') + r.get('LD-10'), 60000);
});

test('除不尽时每源至多补 1 克，全零源在总量为 0 时返回 0', () => {
  const r = allocateByWeight(10, [
    ['B-1', 100],
    ['B-2', 100],
    ['B-3', 100],
  ]);
  assert.deepEqual([...r.values()].sort(), [3, 3, 4]);
  const zero = allocateByWeight(0, [
    ['B-1', 100],
    ['B-2', 200],
  ]);
  assert.deepEqual([...zero.values()], [0, 0]);
  assert.throws(() => allocateByWeight(5, [['B-1', 0], ['B-2', 0]]), /无法按比例/);
});

test('合同金额按克重与每千克分价折算，行和等于总额，尾分按顺序补足', () => {
  // 850000g * 435 分/kg = 369750 分（整除）
  const m = allocateMoney([{ key: 'LD-11:CP-5', grams: 850000, perKgCents: 435 }]);
  assert.equal(m.get('LD-11:CP-5'), 369750);
  // 三行各 1000g、435 分/kg = 每行 435 分；构造尾分：1g × 435 = 0.435 分
  const t = allocateMoney([
    { key: 'a', grams: 1, perKgCents: 435 },
    { key: 'b', grams: 1, perKgCents: 435 },
    { key: 'c', grams: 1, perKgCents: 435 },
  ]);
  const sum = [...t.values()].reduce((a, b) => a + b, 0);
  assert.equal(sum, 1); // floor(1.305) = 1
});
