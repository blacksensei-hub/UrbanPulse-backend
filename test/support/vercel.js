// test/support/vercel.js
//
// Vercel, as far as the API can tell. While a request is being handled, the app
// can hand it a promise to wait for (waitUntil, from @vercel/functions). Once
// every request is answered and those promises have settled, Vercel pauses the
// app, and whatever it was still doing stops there. Nothing really stops here:
// paused() resolves at the moment Vercel would pause.

import http from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';

export function onVercel(app) {
  const request = new AsyncLocalStorage();
  const running = new Set();
  // Where waitUntil looks for the request it was called in.
  globalThis[Symbol.for('@vercel/request-context')] = { get: () => request.getStore() };

  const server = http.createServer((req, res) => {
    const promises = [];
    let answered = false;
    const run = new Promise((resolve) => {
      res.once('close', () => {
        answered = true; // so it's too late to ask for more time
        resolve(Promise.allSettled(promises));
      });
    }).then(() => running.delete(run));
    running.add(run);
    const context = { waitUntil: (promise) => { if (!answered) promises.push(promise); } };
    request.run(context, () => app(req, res));
  });

  return { server, paused: () => Promise.all(running) };
}
