import { bootstrap } from './bootstrap.mjs';
import { EventStore } from './domain/store.mjs';
import {
  compartmentView,
  currentState,
  dispatchBoard,
  financeBoard,
  financeOfSupplier,
  traceBatch,
} from './domain/views.mjs';

const usage = `用法：
  node lib/trace.mjs batch <源批号>      牧场批次追溯（份额/签收/扣留原因/应收）
  node lib/trace.mjs compartment <舱号>  单舱组成、检测与回执
  node lib/trace.mjs board               装运方可交舱视图
  node lib/trace.mjs finance [供应商]    逐场财务四桶清分`;

const [kind, id] = process.argv.slice(2);
if (!kind) {
  console.error(usage);
  process.exit(2);
}

const store = new EventStore();
await bootstrap(store);
const state = currentState(store);

let result;
switch (kind) {
  case 'batch':
    result = traceBatch(state, id);
    break;
  case 'compartment':
    result = compartmentView(state, id);
    break;
  case 'board':
    result = dispatchBoard(state);
    break;
  case 'finance':
    result = id ? financeOfSupplier(state, id) : financeBoard(state);
    break;
  default:
    console.error(usage);
    process.exit(2);
}
if (result === null || result === undefined) {
  console.error('没有找到对应记录');
  process.exit(1);
}
console.log(JSON.stringify(result, null, 2));
