import { createServer } from 'node:http';
import { DomainError } from './domain/quantities.mjs';
import { EventStore } from './domain/store.mjs';
import { MilkPoolService } from './domain/service.mjs';
import {
  compartmentView,
  currentState,
  dispatchBoard,
  financeBoard,
  financeOfSupplier,
  traceBatch,
} from './domain/views.mjs';

/**
 * 只使用 Node 标准库的 HTTP 后端。
 * GET 为查询视图，POST 为命令（body 需含 commandId，重复命令被拒绝）。
 */
export function createApp(store) {
  const svc = new MilkPoolService(store);

  const commands = {
    'register-contract': (b) => svc.registerContract(b),
    'register-batch': (b) => svc.registerBatch(b),
    'correct-weight': (b) => svc.correctWeight(b),
    'flag-incomplete-weighment': (b) => svc.flagIncompleteWeighment(b),
    'pay-advance': (b) => svc.payAdvance(b),
    'register-compartment': (b) => svc.registerCompartment(b),
    'confirm-compartment': (b) => svc.confirmCompartment(b),
    'dispatch-compartment': (b) => svc.dispatchCompartment(b),
    'record-lab-decision': (b) => svc.recordLabDecision(b),
    'record-factory-receipt': (b) => svc.recordFactoryReceipt(b),
    'assign-loss-liability': (b) => svc.assignLossLiability(b),
    'mark-joint-loss': (b) => svc.markJointLossUnderReview(b),
    'mark-invoice': (b) => svc.markInvoice(b),
  };

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const segments = path.split('/').filter(Boolean);

      if (req.method === 'GET') {
        const state = currentState(store);
        if (path === '/health') return json(res, 200, { ok: true });
        if (path === '/compartments') return json(res, 200, dispatchBoard(state));
        if (segments[0] === 'compartments' && segments[1]) {
          const view = compartmentView(state, decodeURIComponent(segments[1]));
          return view ? json(res, 200, view) : notFound(res, '舱');
        }
        if (segments[0] === 'batches' && segments[1]) {
          const view = traceBatch(state, decodeURIComponent(segments[1]));
          return view ? json(res, 200, view) : notFound(res, '源批');
        }
        if (path === '/finance') return json(res, 200, financeBoard(state));
        if (segments[0] === 'finance' && segments[1]) {
          return json(res, 200, financeOfSupplier(state, decodeURIComponent(segments[1])));
        }
        if (path === '/events') {
          return json(res, 200, store.events());
        }
        return notFound(res, '路由');
      }

      if (req.method === 'POST' && segments[0] === 'commands' && segments[1]) {
        const handler = commands[segments[1]];
        if (!handler) return notFound(res, '命令');
        const body = await readJson(req);
        await handler(body);
        return json(res, 202, { accepted: true, command: segments[1], commandId: body.commandId });
      }

      return notFound(res, '路由');
    } catch (error) {
      if (error instanceof DomainError) {
        return json(res, 422, { error: error.code, message: error.message });
      }
      if (error instanceof SyntaxError) {
        return json(res, 400, { error: 'BAD_JSON', message: '请求体不是合法 JSON' });
      }
      return json(res, 500, { error: 'INTERNAL', message: error.message });
    }
  });
}

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload, null, 2));
}

function notFound(res, what) {
  return json(res, 404, { error: 'NOT_FOUND', message: `${what}不存在` });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) reject(new SyntaxError('请求体过大'));
    });
    req.on('end', () => resolve(data ? JSON.parse(data) : {}));
    req.on('error', reject);
  });
}

export async function startServer({ file, port = Number(process.env.PORT ?? 3000), bootstrapData = false } = {}) {
  const store = new EventStore(file);
  await store.load();
  if (bootstrapData && store.events().length === 0) {
    const { bootstrap } = await import('./bootstrap.mjs');
    await bootstrap(store);
  }
  const app = createApp(store);
  await new Promise((resolve) => app.listen(port, resolve));
  return { app, store, port };
}
