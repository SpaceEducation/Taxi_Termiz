import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import express from 'express';
import { createExpiryRoutes } from '../src/routes/expiryRoutes.js';

test('expiry route authenticates before connecting and reports processing outcomes', async (t) => {
  const originalSecret = process.env.CRON_SECRET;
  t.after(() => { if (originalSecret === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = originalSecret; });
  let connections = 0; let runs = 0; let failure = false; let partial = false;
  const app = express();
  app.use('/api/expiry', createExpiryRoutes({
    connect: async () => { connections++; if (failure) throw new Error('offline'); },
    run: async () => { runs++; return { expired: 1, expiryErrors: 0, notificationErrors: Number(partial), lostLeases: 0 }; }
  }));
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const url = `http://127.0.0.1:${server.address().port}/api/expiry/run`;
  const call = async (authorization) => {
    const response = await fetch(url, { method: 'POST', headers: authorization ? { authorization } : {} });
    return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
  };
  delete process.env.CRON_SECRET;
  assert.equal((await call('Bearer anything')).body.code, 'cron_not_configured');
  process.env.CRON_SECRET = 'bad secret';
  assert.equal((await call('Bearer bad')).status, 503);
  process.env.CRON_SECRET = 'correct-secret';
  for (const header of [undefined, 'Basic correct-secret', 'Bearer wrong-secret', 'Bearer correct-secret-extra']) {
    const response = await call(header);
    assert.equal(response.status, 401);
    assert.equal(response.cache, 'no-store');
  }
  assert.equal(connections, 0);
  assert.equal(runs, 0);
  assert.equal((await call('Bearer correct-secret')).body.expired, 1);
  partial = true;
  assert.equal((await call('Bearer correct-secret')).status, 503);
  failure = true;
  assert.equal((await call('Bearer correct-secret')).body.code, 'expiry_processing_failed');
  assert.equal(runs, 2);
});
