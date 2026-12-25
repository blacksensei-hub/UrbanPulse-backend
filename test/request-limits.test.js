// test/request-limits.test.js
//
// How much one internet address can ask for. Many customers can share one, so a
// busy evening has to fit, and a script has to be stopped with an answer the
// pages can show. (Signing in has its own: test/sign-in.test.js.)

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import express from 'express';
import { alertLimiter, attemptLimiter, dropLimiter, generalLimiter, lookupLimiter } from '../src/utils/rateLimiter.js';

let server;
let base;
before(async () => {
  const app = express();
  app.set('trust proxy', 1); // as in server.js: the address Vercel passes on
  const answer = (req, res) => res.status(Number(req.query.status ?? 200)).json({});
  app.get('/page', generalLimiter, answer);
  app.get('/track', lookupLimiter, answer);
  app.get('/drops', dropLimiter, answer);
  app.get('/alerts', alertLimiter, answer);
  app.get('/attempts', attemptLimiter, answer);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const ask = async (path, address) => {
  const res = await fetch(`${base}${path}`, { headers: { 'x-forwarded-for': address } });
  return { status: res.status, body: await res.json().catch(() => 'not JSON') };
};
// How many of `times` requests got through, 50 at a time.
async function getThrough(path, address, times) {
  let through = 0;
  for (let sent = 0; sent < times; sent += 50) {
    const answers = await Promise.all(Array.from({ length: Math.min(50, times - sent) }, () => ask(path, address)));
    through += answers.filter((res) => res.status !== 429).length;
  }
  return through;
}

describe('one internet address', () => {
  test('two hundred pages a minute all load, and a script is stopped', async () => {
    assert.equal(await getThrough('/page', '198.51.100.1', 1000), 1000);
    assert.equal(await getThrough('/page', '198.51.100.1', 300), 200);
    assert.deepEqual(await ask('/page', '198.51.100.1'), { status: 429, body: { error: 'Too many requests from your connection. Try again in a minute.' } });
    assert.equal((await ask('/page', '198.51.100.2')).status, 200, 'only that address');
  });

  test('finding an order never counts, and fifty tries that find nothing are the end of it', async () => {
    assert.equal(await getThrough('/track', '198.51.100.3', 100), 100);
    assert.equal(await getThrough('/track?status=404', '198.51.100.3', 60), 50);
    assert.deepEqual(await ask('/track', '198.51.100.3'), { status: 429, body: { error: 'Too many tries from your connection. Try again in 15 minutes.' } });
  });

  for (const [what, path, message] of [
    ['the drop list', '/drops', 'Too many sign-ups from your connection. Try again in a few minutes.'],
    ['"tell me when it\'s back"', '/alerts', 'Too many requests from your connection. Try again in a few minutes.'],
    ['the button that places an order', '/attempts', 'Too many requests from your connection. Try again in a few minutes.'],
  ]) {
    test(`a hundred people can use ${what} within ten minutes`, async () => {
      assert.equal(await getThrough(path, '198.51.100.4', 120), 100);
      assert.deepEqual(await ask(path, '198.51.100.4'), { status: 429, body: { error: message } });
    });
  }
});
