import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventStore } from '../lib/domain/store.mjs';
import { createApp } from '../lib/server.mjs';

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server));
  });
}

async function request(server, method, path, body) {
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}

test('HTTP：命令受理、重复命令 422、查询视图可用', async () => {
  const app = createApp(new EventStore());
  const server = await listen(app);
  try {
    const health = await request(server, 'GET', '/health');
    assert.equal(health.status, 200);

    const cmd = {
      commandId: 'c1', supplier: 'farm-a', grade: 'standard', perKgCents: 420,
    };
    const ok = await request(server, 'POST', '/commands/register-contract', cmd);
    assert.equal(ok.status, 202);
    const dup = await request(server, 'POST', '/commands/register-contract', cmd);
    assert.equal(dup.status, 422);
    assert.equal(dup.json.error, 'DUPLICATE_COMMAND');

    await request(server, 'POST', '/commands/register-batch', {
      commandId: 'c2', batchId: 'LD-1', supplier: 'farm-a', grade: 'standard', intakeKg: 100,
    });
    const trace = await request(server, 'GET', '/batches/LD-1');
    assert.equal(trace.status, 200);
    assert.equal(trace.json.intakeGrams, 100000);

    const bad = await request(server, 'GET', '/batches/NOPE');
    assert.equal(bad.status, 404);
  } finally {
    server.close();
  }
});

test('HTTP：领域不变量失败返回 422 与错误码', async () => {
  const app = createApp(new EventStore());
  const server = await listen(app);
  try {
    const r = await request(server, 'POST', '/commands/register-batch', {
      commandId: 'x1', batchId: 'LD-9', supplier: 'ghost', grade: 'standard', intakeKg: 10,
    });
    assert.equal(r.status, 422);
    assert.equal(r.json.error, 'NO_CONTRACT');
  } finally {
    server.close();
  }
});
