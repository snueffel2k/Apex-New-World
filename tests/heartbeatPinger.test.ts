import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  clampHeartbeatIntervalSec,
  DEFAULT_HEARTBEAT_INTERVAL_SEC,
  HeartbeatPinger,
  MAX_HEARTBEAT_INTERVAL_SEC,
  MIN_HEARTBEAT_INTERVAL_SEC,
  parseHeartbeatUrl,
  sendHeartbeatPing,
} from '../src/server/execution/heartbeatPinger.ts';

test('clampHeartbeatIntervalSec clamps to safe bounds and falls back to default', () => {
  assert.equal(clampHeartbeatIntervalSec(undefined), DEFAULT_HEARTBEAT_INTERVAL_SEC);
  assert.equal(clampHeartbeatIntervalSec(''), DEFAULT_HEARTBEAT_INTERVAL_SEC);
  assert.equal(clampHeartbeatIntervalSec('abc'), DEFAULT_HEARTBEAT_INTERVAL_SEC);
  assert.equal(clampHeartbeatIntervalSec(5), MIN_HEARTBEAT_INTERVAL_SEC);
  assert.equal(clampHeartbeatIntervalSec(99999), MAX_HEARTBEAT_INTERVAL_SEC);
  assert.equal(clampHeartbeatIntervalSec('120'), 120);
});

test('parseHeartbeatUrl accepts http/https and rejects empty or unsafe schemes', () => {
  assert.equal(parseHeartbeatUrl(undefined), null);
  assert.equal(parseHeartbeatUrl('   '), null);
  assert.equal(parseHeartbeatUrl('not-a-url'), null);
  assert.equal(parseHeartbeatUrl('file:///etc/passwd'), null);
  assert.equal(
    parseHeartbeatUrl('https://heartbeat.uptimerobot.com/m123-secret')?.hostname,
    'heartbeat.uptimerobot.com'
  );
  assert.equal(
    parseHeartbeatUrl('http://127.0.0.1:8080/ping')?.hostname,
    '127.0.0.1'
  );
});

test('sendHeartbeatPing sends GET request and returns true on 2xx, false on 5xx', async () => {
  let hits = 0;
  let statusToReturn = 200;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(statusToReturn);
    res.end('ok');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/heartbeat-token`;

  try {
    assert.equal(await sendHeartbeatPing(url, 2_000), true);
    assert.equal(hits, 1);

    statusToReturn = 503;
    assert.equal(await sendHeartbeatPing(url, 2_000), false);
    assert.equal(hits, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('HeartbeatPinger pings immediately on start, repeats on interval, and stops cleanly without leaking secret path', async () => {
  let calls = 0;
  const logs: string[] = [];
  const warns: string[] = [];

  const pinger = new HeartbeatPinger({
    url: 'https://heartbeat.uptimerobot.com/SUPER_SECRET_TOKEN_123',
    intervalMsOverride: 40,
    pingFn: async () => {
      calls += 1;
      return true;
    },
    logger: {
      log: (msg: unknown) => logs.push(String(msg)),
      warn: (msg: unknown) => warns.push(String(msg)),
    },
  });

  assert.equal(pinger.isEnabled(), true);
  pinger.start();
  await new Promise((r) => setTimeout(r, 110));
  pinger.stop();

  const callsAfterStop = calls;
  assert.ok(callsAfterStop >= 2, `Expected at least 2 pings, got ${callsAfterStop}`);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(calls, callsAfterStop, 'Pinger must not fire after stop()');

  assert.equal(warns.length, 0);
  assert.ok(logs.some((l) => l.includes('heartbeat.uptimerobot.com')));
  assert.ok(
    !logs.some((l) => l.includes('SUPER_SECRET_TOKEN_123')),
    'Secret token path must never be logged'
  );
});
