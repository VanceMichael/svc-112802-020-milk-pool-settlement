import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { DomainError } from './quantities.mjs';
import { createState, fold } from './model.mjs';

/**
 * 只追加事件存储。所有业务命令都落为不可变事件；
 * 读模型通过 fold 重放得到，称重修正、质检改判、回执更正全部保留变动轨迹。
 * 存储同时持有一份持续演进的状态，保证跨请求的 commandId 幂等与查询一致。
 * 无文件路径时为纯内存存储（测试用）。
 */
export class EventStore {
  #events = [];
  #file;
  #state = createState();

  constructor(file) {
    this.#file = file;
  }

  async load() {
    if (!this.#file) return;
    let text;
    try {
      text = await readFile(this.#file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    this.#events = text
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
    this.#state = createState();
    for (const event of this.#events) fold(this.#state, event);
  }

  async append(event) {
    if (!event || typeof event.type !== 'string') {
      throw new DomainError('BAD_EVENT', '事件必须包含 type');
    }
    fold(this.#state, event);
    this.#events.push(event);
    if (this.#file) {
      await appendFile(this.#file, JSON.stringify(event) + '\n', 'utf8');
    }
  }

  events(predicate = () => true) {
    return this.#events.filter(predicate);
  }

  /** 当前演进状态（视图层直接读取）。 */
  state() {
    return this.#state;
  }

  /** 从全部事件重新折叠一份状态（测试/对账用）。 */
  replay() {
    return this.#events.reduce((model, event) => fold(model, event), createState());
  }

  async reset() {
    this.#events = [];
    this.#state = createState();
    if (this.#file) await writeFile(this.#file, '', 'utf8');
  }
}

/** 命令幂等保护：同一 commandId 只产生一次事件。 */
export function ensureCommandId(state, commandId) {
  if (!commandId || typeof commandId !== 'string') {
    throw new DomainError('NO_COMMAND_ID', '命令必须携带唯一 commandId');
  }
  if (state.commandIds.has(commandId)) {
    throw new DomainError('DUPLICATE_COMMAND', `命令已处理：${commandId}`);
  }
  state.commandIds.add(commandId);
}

export function nowAt() {
  return new Date().toISOString();
}
