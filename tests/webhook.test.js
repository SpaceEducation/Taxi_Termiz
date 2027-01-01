import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebhookProcessor } from '../src/routes/webhookRoutes.js';

function setup(initial) {
  let record = initial;
  let counter = 0;
  const Update = {
    async create(value) {
      if (record) throw Object.assign(new Error('duplicate'), { code: 11000 });
      record = { ...value };
    },
    async findOneAndUpdate(query, update) {
      if (!record || record.bot !== query.bot || record.updateId !== query.updateId || record.status !== 'processing' || !(record.leaseUntil <= query.leaseUntil.$lte)) return null;
      Object.assign(record, update.$set);
      return { ...record };
    },
    async findOne(query) { return record?.bot === query.bot && record?.updateId === query.updateId ? { ...record } : null; },
    async updateOne(query, update) {
      if (!record || record.bot !== query.bot || record.updateId !== query.updateId || record.status !== query.status || record.claimToken !== query.claimToken) return { modifiedCount: 0 };
      Object.assign(record, update.$set);
      for (const key of Object.keys(update.$unset || {})) delete record[key];
      return { modifiedCount: 1 };
    }
  };
  const process = createWebhookProcessor({ connect: async () => {}, Update, uuid: () => `claim-${++counter}` });
  const call = async (handler, body = { update_id: 123 }, secret = 'secret', supplied = 'secret') => {
    const req = { body, get: () => supplied };
    const res = { status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; } };
    await process(req, res, 'client', handler, secret);
    return res;
  };
  return { call, get record() { return record; } };
}

test('webhook acknowledges only after processing and deduplicates completed updates', async () => {
  const db = setup();
  let calls = 0;
  const handler = async () => { calls++; assert.equal(db.record.status, 'processing'); };
  assert.equal((await db.call(handler)).code, 200);
  assert.equal(db.record.status, 'completed');
  assert.equal((await db.call(handler)).code, 200);
  assert.equal(calls, 1);
});

test('failed webhook can be retried; a live claim is not acknowledged as completed', async () => {
  const db = setup();
  const oldError = console.error;
  try {
    console.error = () => {};
    assert.equal((await db.call(async () => { throw new Error('test'); })).code, 500);
  } finally { console.error = oldError; }
  assert.equal(db.record.status, 'processing');
  assert.equal((await db.call(async () => {})).code, 200);
  const running = setup({ bot: 'client', updateId: 123, status: 'processing', leaseUntil: new Date(Date.now() + 60_000) });
  assert.equal((await running.call(async () => assert.fail('must not process'))).code, 503);
});

test('legacy updates, invalid secrets and malformed update IDs', async () => {
  const legacy = setup({ bot: 'client', updateId: 123 });
  assert.equal((await legacy.call(async () => assert.fail('must not process'))).code, 200);
  const db = setup();
  assert.equal((await db.call(async () => {}, { update_id: 123 }, 'secret', 'bad')).code, 401);
  assert.equal((await db.call(async () => {}, {})).code, 400);
  assert.equal(db.record, undefined);
});

test('an expired webhook lease is taken over after an interrupted invocation', async () => {
  const db = setup({ bot: 'client', updateId: 123, status: 'processing', claimToken: 'old', leaseUntil: new Date(0) });
  let calls = 0;
  assert.equal((await db.call(async () => { calls++; })).code, 200);
  assert.equal(db.record.status, 'completed');
  assert.equal(calls, 1);
});

test('concurrent webhook delivery does not acknowledge the in-flight update', async () => {
  const db = setup();
  let release;
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const pending = db.call(async () => { started(); await new Promise((resolve) => { release = resolve; }); });
  await ready;
  assert.equal((await db.call(async () => assert.fail('must not run'))).code, 503);
  release();
  assert.equal((await pending).code, 200);
});