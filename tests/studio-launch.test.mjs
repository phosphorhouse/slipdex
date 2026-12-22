import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { createLeaseManager } from '../src/leases.mjs';
import { createProfileStore } from '../src/profile.mjs';
import { createSealedStore } from '../src/sealed.mjs';
import { openBrowserSafe, startStudioServer } from '../src/server.mjs';
import { discoverSessions } from '../src/sessions.mjs';
import { createSlipdexStore } from '../src/store.mjs';
import { studioScripts } from '../src/studio-assets.mjs';

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    assert.fail(`Expected valid JSON: ${error.message}`);
  }
}

function loopbackRequest(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: {
        Host: `127.0.0.1:${port}`,
        ...headers,
        ...(payload ? { 'Content-Length': String(payload.byteLength) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(Buffer.from(c)));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('Windows browser launch validates loopback and safely selects cmd or PowerShell', (t) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const calls = [];
  let unrefs = 0;
  let errorHandlers = 0;
  t.mock.method(childProcess, 'spawn', (...args) => {
    calls.push(args);
    return {
      on(ev, fn) { if (ev === 'error' && typeof fn === 'function') errorHandlers += 1; },
      unref() { unrefs += 1; },
    };
  });
  syncBuiltinESMExports();
  try {
    for (const url of ['invalid', 'https://example.org/', 'http://example.org/', 'file:///tmp/a', 'http://127.0.0.1.evil.org/', 'http://127.0.0.1:bad/']) {
      assert.equal(openBrowserSafe(url), false, url);
    }
    assert.equal(calls.length, 0);
    const cleanUrl = 'http://127.0.0.1:4377/launch/Abc_012-xyz';
    assert.equal(openBrowserSafe(cleanUrl), true);
    assert.equal(calls.length, 1);
    assert.match(calls[0][0], /(?:^|\\)cmd\.exe$/i);
    assert.deepEqual(calls[0][1], ['/d', '/c', 'start', '', cleanUrl]);
    assert.deepEqual(calls[0][2], { shell: false, detached: true, windowsHide: true, stdio: 'ignore' });
    const url = 'http://127.0.0.1:4377/#code=launch-code&literal=$();quote=\'value\'';
    assert.equal(openBrowserSafe(url), true);
    assert.equal(calls.length, 2);
    const [command, args, options] = calls[1];
    assert.match(command, /(?:^|\\)powershell\.exe$/i);
    assert.deepEqual(args, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', 'Start-Process -FilePath $env:SLIPDEX_LAUNCH_URL']);
    assert.equal(options.shell, false);
    assert.equal(options.detached, true);
    assert.equal(options.windowsHide, true);
    assert.equal(options.stdio, 'ignore');
    assert.deepEqual(options.env, { ...process.env, SLIPDEX_LAUNCH_URL: url });
    assert.equal(errorHandlers, 2, 'must attach async error handler so missing binary never crashes Studio');
    assert.equal(unrefs, 2);
    for (const suffix of ['?q=test', '#code=test', '&', '|', '<', '>', '^', '%PATH%', '"', "'", ';', '$', ' ', '\r', '\n']) {
      const specialUrl = `http://127.0.0.1:4377/launch/token${suffix}`;
      assert.equal(openBrowserSafe(specialUrl), true);
      const [fallback, fallbackArgs, fallbackOptions] = calls.at(-1);
      assert.match(fallback, /(?:^|\\)powershell\.exe$/i);
      assert.deepEqual(fallbackArgs, args);
      assert.equal(fallbackOptions.env.SLIPDEX_LAUNCH_URL, specialUrl);
      assert.equal(fallbackOptions.shell, false);
    }
  } finally {
    Object.defineProperty(process, 'platform', platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

class DomStub {
  constructor() {
    this.dataset = {};
    this.children = [];
    this.value = '';
    this.classList = { add() {}, remove() {}, toggle() {} };
  }
  get firstElementChild() { return this.children[0] ||= new DomStub(); }
  get parentElement() { return this.parent ||= new DomStub(); }
  setAttribute() {}
  removeAttribute() {}
  addEventListener() {}
  append(...nodes) { this.children.push(...nodes); }
  // Like the browser: anything that is not an element becomes text.
  replaceChildren(...nodes) { this.children = nodes.map((node) => node instanceof DomStub ? node : String(node)); }
  querySelector() { return new DomStub(); }
  querySelectorAll() { return []; }
  getContext() { return null; }
}

async function studioFixture(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slipdex-launch-test-'));
  const leaseManager = createLeaseManager({ dataDir });
  const profileStore = createProfileStore({ dataDir, leaseManager });
  const sealedStore = createSealedStore({ dataDir });
  const store = createSlipdexStore({ dataDir, leaseManager, profileStore, sealedStore });
  const servers = [];
  t.after(async () => {
    for (const server of servers) await server.close();
    store.close();
    profileStore.close();
    sealedStore.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  async function start(overrides = {}) {
    const server = await startStudioServer({ store, profileStore, sealedStore, leaseManager, port: 0, ...options, ...overrides });
    servers.push(server);
    return server;
  }
  return { start, dataDir, sessionsPath: path.join(store.paths.dataRoot, 'runtime', 'studio-sessions.json') };
}

function assertSecurityHeaders(response) {
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(response.headers['referrer-policy'], 'no-referrer');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['x-frame-options'], 'DENY');
  assert.match(response.headers['content-security-policy'], /script-src 'self'/);
}

test('Launch path creates a cookie and single-use handoff, and permits authenticated Back navigation', async (t) => {
  const fixture = await studioFixture(t);
  const server = await fixture.start();
  const launch = new URL(server.launchUrl);
  assert.equal(launch.pathname, `/launch/${server.bootstrapCode}`);
  assert.equal(launch.hash, '');
  assert.equal(launch.search, '');
  const response = await loopbackRequest(server.port, launch.pathname, {
    headers: { 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate' },
  });
  assert.equal(response.status, 303);
  assertSecurityHeaders(response);
  assert.match(response.headers.location, /^\/#code=[A-Za-z0-9_-]{16,128}$/);
  const handoff = response.headers.location.slice('/#code='.length);
  assert.notEqual(handoff, server.bootstrapCode);
  const cookie = response.headers['set-cookie'][0];
  assert.match(cookie, /^slipdex_sid=[A-Za-z0-9_-]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200$/);
  assert.doesNotMatch(cookie, /;\s*Secure\b/i);
  const replay = await loopbackRequest(server.port, launch.pathname);
  assert.equal(replay.status, 401);
  assert.equal(parseJson(replay.text).title, 'INVALID_BOOTSTRAP_CODE');
  const back = await loopbackRequest(server.port, launch.pathname, { headers: { Cookie: cookie.split(';')[0] } });
  assert.equal(back.status, 303);
  assert.equal(back.headers.location, '/');
  assertSecurityHeaders(back);
  const exchanged = await loopbackRequest(server.port, '/api/v1/session/exchange', {
    method: 'POST', headers: { Origin: launch.origin }, body: { code: handoff },
  });
  assert.equal(exchanged.status, 200);
  const replayHandoff = await loopbackRequest(server.port, '/api/v1/session/exchange', {
    method: 'POST', headers: { Origin: launch.origin }, body: { code: handoff },
  });
  assert.equal(replayHandoff.status, 401);
});

test('Launch probes and unsafe navigation contexts never consume the code', async (t) => {
  const fixture = await studioFixture(t);
  const server = await fixture.start();
  const launchPath = `/launch/${server.bootstrapCode}`;
  for (const [options, status] of [
    [{ method: 'HEAD' }, 204],
    [{ method: 'POST' }, 405],
    [{ headers: { 'Sec-Purpose': 'prefetch;prerender' } }, 425],
    [{ headers: { Purpose: 'PREFETCH' } }, 425],
    [{ headers: { 'Sec-Fetch-Site': 'cross-site' } }, 403],
    [{ headers: { 'Sec-Fetch-Site': 'same-site' } }, 403],
    [{ headers: { 'Sec-Fetch-Mode': 'no-cors' } }, 403],
  ]) {
    const response = await loopbackRequest(server.port, launchPath, options);
    assert.equal(response.status, status);
    assertSecurityHeaders(response);
    assert.equal(response.headers['set-cookie'], undefined);
    if (status === 403) {
      assert.equal(parseJson(response.text).title, 'FORBIDDEN_LAUNCH_CONTEXT');
    } else {
      assert.notEqual(response.status, 303);
    }
  }
  const valid = await loopbackRequest(server.port, launchPath, {
    headers: { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate' },
  });
  assert.equal(valid.status, 303);
});

test('Launch cookies and exchanged tokens survive idle restart with only hashes on disk', async (t) => {
  const fixture = await studioFixture(t, { writeRuntimeFile: true });
  const first = await fixture.start({ idleTimeoutMs: 2000 });
  const launch = await loopbackRequest(first.port, `/launch/${first.bootstrapCode}`);
  assert.equal(launch.status, 303);
  const cookie = launch.headers['set-cookie'][0].split(';')[0];
  const token = cookie.slice('slipdex_sid='.length);
  const exchange = await loopbackRequest(first.port, '/api/v1/session/exchange', {
    method: 'POST', headers: { Origin: `http://127.0.0.1:${first.port}` },
    body: { code: launch.headers.location.slice('/#code='.length) },
  });
  assert.equal(exchange.status, 200);
  const exchangedToken = parseJson(exchange.text).token;
  const raw = await fs.readFile(fixture.sessionsPath, 'utf8');
  const saved = parseJson(raw);
  assert.equal(saved.version, 1);
  assert.equal(saved.sessions.length, 2);
  for (const candidate of [token, exchangedToken]) {
    assert.equal(raw.includes(candidate), false, 'plaintext session tokens must never be persisted');
    const entry = saved.sessions.find((session) => session.hash === crypto.createHash('sha256').update(candidate).digest('hex'));
    assert.ok(entry);
    assert.deepEqual(Object.keys(entry).sort(), ['expiresAtMs', 'hash']);
    assert.ok(entry.expiresAtMs > Date.now());
  }
  await first.closed;
  const second = await fixture.start();
  const resumed = await loopbackRequest(second.port, '/api/v1/bootstrap', { headers: { Cookie: cookie } });
  assert.equal(resumed.status, 200);
  const bearer = await loopbackRequest(second.port, '/api/v1/bootstrap', { headers: { Authorization: `Bearer ${exchangedToken}` } });
  assert.equal(bearer.status, 200);
});

test('Persisted sessions are bounded, expire, and are ignored by demo and off-the-record servers', async (t) => {
  const fixture = await studioFixture(t, { writeRuntimeFile: true });
  const launched = [];
  const first = await fixture.start({ browserLauncher: (url) => { launched.push(url); return true; } });
  const runtime = parseJson(await fs.readFile(first.runtimePath, 'utf8'));
  await Promise.all(Array.from({ length: 10 }, async () => {
    const minted = await loopbackRequest(first.port, '/api/auth/mint-code', {
      method: 'POST', headers: { 'x-slipdex-mint-secret': runtime.mintSecret }, body: {},
    });
    assert.equal(minted.status, 200);
  }));
  const cookies = await Promise.all(launched.map(async (url) => {
    const response = await loopbackRequest(first.port, new URL(url).pathname);
    assert.equal(response.status, 303);
    return response.headers['set-cookie'][0].split(';')[0];
  }));
  const raw = await fs.readFile(fixture.sessionsPath, 'utf8');
  const saved = parseJson(raw);
  assert.equal(saved.sessions.length, 8);
  const savedHashes = new Set(saved.sessions.map((session) => session.hash));
  assert.equal(savedHashes.size, 8);
  const retained = cookies.filter((cookie) => savedHashes.has(crypto.createHash('sha256').update(cookie.slice('slipdex_sid='.length)).digest('hex')));
  const evicted = cookies.filter((cookie) => !retained.includes(cookie));
  assert.equal(retained.length, 8);
  assert.equal(evicted.length, 2);
  await first.close();
  for (const options of [{ demo: true }, { offTheRecord: true }, { writeRuntimeFile: false }]) {
    const ephemeral = await fixture.start(options);
    const response = await loopbackRequest(ephemeral.port, '/api/v1/bootstrap', { headers: { Cookie: retained[0] } });
    assert.equal(response.status, 401);
    await ephemeral.close();
    assert.equal(await fs.readFile(fixture.sessionsPath, 'utf8'), raw);
  }
  const second = await fixture.start();
  for (const cookie of retained) {
    const response = await loopbackRequest(second.port, '/api/v1/bootstrap', { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
  }
  for (const cookie of evicted) {
    const response = await loopbackRequest(second.port, '/api/v1/bootstrap', { headers: { Cookie: cookie } });
    assert.equal(response.status, 401);
  }
  const expiredTime = Math.max(...saved.sessions.map((session) => session.expiresAtMs));
  t.mock.method(Date, 'now', () => expiredTime);
  const expired = await loopbackRequest(second.port, '/api/v1/bootstrap', { headers: { Cookie: retained[0] } });
  assert.equal(expired.status, 401);
  await second.close();
  const third = await fixture.start();
  const stillExpired = await loopbackRequest(third.port, '/api/v1/bootstrap', { headers: { Cookie: retained[0] } });
  assert.equal(stillExpired.status, 401);
});

test('Launch format, shared exchange rate limit, and 60-second handoff lifetime are enforced', async (t) => {
  const fixture = await studioFixture(t);
  const server = await fixture.start();
  for (const segment of ['short', 'a'.repeat(129), 'a'.repeat(16) + '%23', 'a'.repeat(16) + '/nested']) {
    const invalid = await loopbackRequest(server.port, `/launch/${segment}`);
    assert.equal(invalid.status, 401);
    assert.equal(parseJson(invalid.text).title, 'INVALID_BOOTSTRAP_CODE');
  }
  const launch = await loopbackRequest(server.port, `/launch/${server.bootstrapCode}`);
  assert.equal(launch.status, 303);
  for (let i = 0; i < 25; i += 1) {
    const invalid = await loopbackRequest(server.port, '/api/v1/session/exchange', {
      method: 'POST', headers: { Origin: `http://127.0.0.1:${server.port}` }, body: { code: 'invalid_code_123456' },
    });
    assert.equal(invalid.status, 401);
  }
  const limited = await loopbackRequest(server.port, `/launch/${server.bootstrapCode}`);
  assert.equal(limited.status, 429);
  const future = Date.now() + 61_000;
  t.mock.method(Date, 'now', () => future);
  const expiredHandoff = await loopbackRequest(server.port, '/api/v1/session/exchange', {
    method: 'POST', headers: { Origin: `http://127.0.0.1:${server.port}` },
    body: { code: launch.headers.location.slice('/#code='.length) },
  });
  assert.equal(expiredHandoff.status, 401);
  const cookie = launch.headers['set-cookie'][0].split(';')[0];
  const resume = await loopbackRequest(server.port, '/api/v1/bootstrap', { headers: { Cookie: cookie } });
  assert.equal(resume.status, 200, 'handoff expiry must not invalidate the browser cookie');
});

test('Session persistence refuses runtime directory junctions outside the data root', async (t) => {
  const fixture = await studioFixture(t, { writeRuntimeFile: true });
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'slipdex-outside-test-'));
  const runtimeDir = path.dirname(fixture.sessionsPath);
  t.after(async () => {
    await fs.rm(outside, { recursive: true, force: true });
  });
  await fs.symlink(outside, runtimeDir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(fixture.start(), { code: 'INVALID_SESSION_PATH' });
  assert.deepEqual(await fs.readdir(outside), []);
});

for (const options of [{ demo: true }, { offTheRecord: true }, { writeRuntimeFile: false }]) {
  test(`Ephemeral Studio never writes session hashes: ${JSON.stringify(options)}`, async (t) => {
    const fixture = await studioFixture(t, { writeRuntimeFile: true, ...options });
    const server = await fixture.start();
    const launch = await loopbackRequest(server.port, `/launch/${server.bootstrapCode}`);
    assert.equal(launch.status, 303);
    const exchange = await loopbackRequest(server.port, '/api/v1/session/exchange', {
      method: 'POST', headers: { Origin: `http://127.0.0.1:${server.port}` },
      body: { code: launch.headers.location.slice('/#code='.length) },
    });
    assert.equal(exchange.status, 200);
    await assert.rejects(fs.stat(fixture.sessionsPath), { code: 'ENOENT' });
  });
}

// Point os.homedir() at an empty folder so session discovery never walks the real agent transcript folders.
function isolateHome(t, dir) {
  const { HOME, USERPROFILE } = process.env;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  t.after(() => {
    if (HOME === undefined) delete process.env.HOME;
    else process.env.HOME = HOME;
    if (USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = USERPROFILE;
  });
}

async function runStudioClient(server, location, initialCookie, { rejectBearerOnce = false, hold } = {}) {
  const page = await loopbackRequest(server.port, '/index.html');
  const scripts = await Promise.all(studioScripts(page.text).map(async (file) => {
    const res = await loopbackRequest(server.port, '/' + file);
    assert.equal(res.status, 200, `${file} is listed in index.html and must be served`);
    return { file, code: res.text };
  }));
  const elements = new Map();
  const historyHashes = [];
  const requests = [];
  let cookie = initialCookie;
  let heartbeat = false;
  let bearerRejected = false;
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  const loader = new DomStub();
  loader.classList.add = (name) => { if (name === 'hidden') finish(); };
  elements.set('boot-loader', loader);
  const context = {
    URLSearchParams, TextEncoder, TextDecoder, Node: DomStub,
    location,
    setTimeout() { return 0; }, clearTimeout() {}, requestAnimationFrame() { return 0; }, cancelAnimationFrame() {},
    setInterval(_callback, delay) { if (delay === 45000) heartbeat = true; },
    history: {
      replaceState(_state, _title, url) {
        historyHashes.push(location.hash);
        location.href = new URL(url, location).href;
      },
    },
    localStorage: { getItem() { return null; } },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    document: {
      documentElement: new DomStub(), hidden: true,
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, new DomStub());
        return elements.get(id);
      },
      createElement: () => new DomStub(), createElementNS: () => new DomStub(),
      createTextNode: (text) => text, querySelector: () => new DomStub(),
      querySelectorAll: () => [], addEventListener() {},
    },
    window: { innerWidth: 1280, addEventListener() {} },
    fetch: async (targetPath, options = {}) => {
      if (hold?.path === targetPath) await hold.until;
      const headers = { ...(options.headers || {}), Origin: location.origin, Cookie: cookie };
      if (rejectBearerOnce && !bearerRejected && targetPath === '/api/v1/bootstrap' && headers.Authorization) {
        headers.Authorization = 'Bearer expired-session';
        bearerRejected = true;
      }
      const res = await loopbackRequest(server.port, targetPath, {
        method: options.method || 'GET', headers, body: options.body,
      });
      if (res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0];
      requests.push({ path: targetPath, status: res.status, body: options.body, headers });
      return { ok: res.status >= 200 && res.status < 300, json: async () => parseJson(res.text) };
    },
  };
  vm.createContext(context);
  for (const { file, code } of scripts) vm.runInContext(code, context, { filename: file, timeout: 1000 });
  let timeout;
  try {
    await Promise.race([finished, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Studio bootstrap did not finish')), 5000);
    })]);
  } finally {
    clearTimeout(timeout);
  }
  return { elements, requests, historyHashes, heartbeat, cookie, context };
}

['fresh', 'stale-code', 'hydrate-failure', 'invalid-cookie'].forEach((scenario) => {
  test(`Served Studio client completes launch and cookie resume: ${scenario}`, async (t) => {
    const fixture = await studioFixture(t);
    isolateHome(t, fixture.dataDir);
    const server = await fixture.start();
    const launch = await loopbackRequest(server.port, new URL(server.launchUrl).pathname);
    assert.equal(launch.status, 303);
    const location = new URL(launch.headers.location, server.launchUrl);
    const handoff = location.hash.slice('#code='.length);
    const stale = scenario === 'stale-code' || scenario === 'invalid-cookie';
    if (stale) {
      const consume = await loopbackRequest(server.port, '/api/v1/session/exchange', {
        method: 'POST', headers: { Origin: location.origin }, body: { code: handoff },
      });
      assert.equal(consume.status, 200);
    }
    const initialCookie = scenario === 'invalid-cookie' ? 'slipdex_sid=invalid-session' : launch.headers['set-cookie'][0].split(';')[0];
    const result = await runStudioClient(server, location, initialCookie, { rejectBearerOnce: scenario === 'hydrate-failure' });
    const exchanges = result.requests.filter((req) => req.path === '/api/v1/session/exchange');
    assert.equal(exchanges.length, 1);
    assert.equal(exchanges[0].status, stale ? 401 : 200);
    assert.deepEqual(parseJson(exchanges[0].body), { code: handoff });
    assert.equal(result.historyHashes[0], `#code=${handoff}`, 'init must preserve the handoff until bootstrap consumes it');
    assert.equal(location.hash, '#cards');
    const bootstrapRequests = result.requests.filter((req) => req.path === '/api/v1/bootstrap');
    if (scenario === 'invalid-cookie') {
      assert.equal(result.heartbeat, false);
      assert.equal(bootstrapRequests.length, 1);
      assert.equal(bootstrapRequests[0].status, 401);
      assert.equal(result.elements.get('boot-status').hidden, false);
      assert.match(result.elements.get('boot-status').textContent, /session token/i);
    } else {
      assert.equal(result.heartbeat, true, result.elements.get('boot-status')?.textContent || 'live mode must start its heartbeat after successful hydration');
      assert.notEqual(result.elements.get('boot-status')?.hidden, false);
      assert.equal(bootstrapRequests.at(-1).status, 200);
      if (scenario === 'fresh') {
        assert.match(bootstrapRequests[0].headers.Authorization, /^Bearer /);
      } else {
        assert.equal(bootstrapRequests.at(-1).headers.Authorization, undefined, 'cookie retry must clear the bearer token');
        assert.match(bootstrapRequests.at(-1).headers.Cookie, /^slipdex_sid=/);
      }
      if (scenario === 'hydrate-failure') {
        assert.deepEqual(bootstrapRequests.map((req) => req.status), [401, 200]);
      } else {
        assert.equal(bootstrapRequests.length, 1);
      }
    }
  });
});

test('Every view of an empty memory opens and shows no leftover values as text', async (t) => {
  const fixture = await studioFixture(t);
  isolateHome(t, fixture.dataDir);
  const server = await fixture.start();
  const launch = await loopbackRequest(server.port, new URL(server.launchUrl).pathname);
  const { elements, context } = await runStudioClient(server, new URL(launch.headers.location, server.launchUrl), launch.headers['set-cookie'][0].split(';')[0]);
  const texts = (node) => node instanceof DomStub ? [node.textContent, ...node.children.flatMap(texts)] : [node];
  const views = vm.runInContext('views', context);
  assert.equal(views.length, 9);
  for (const id of views) {
    context.navigate(id);
    const shown = texts(elements.get(id)).filter((value) => value !== undefined).map(String);
    if (id !== 'map') assert.ok(shown.some((value) => value.length > 3), `${id} must show something`);
    assert.deepEqual(shown.filter((value) => /^(?:null|false|undefined|NaN)$|undefined|\[object /.test(value)), [], id);
  }
});

test('Studio opens while it still looks for past sessions', async (t) => {
  const fixture = await studioFixture(t);
  isolateHome(t, fixture.dataDir);
  const transcript = path.join(fixture.dataDir, '.claude', 'projects', 'shop', 'late-session.jsonl');
  await fs.mkdir(path.dirname(transcript), { recursive: true });
  await fs.writeFile(transcript, JSON.stringify({ sessionId: 'late-session', role: 'user', content: 'Found after the cards' }) + '\n');
  const server = await fixture.start();
  const launch = await loopbackRequest(server.port, new URL(server.launchUrl).pathname);
  let release;
  const until = new Promise((resolve) => { release = resolve; });
  // The client only finishes its start here if it does not wait for the sessions.
  const { elements, context } = await runStudioClient(server, new URL(launch.headers.location, server.launchUrl),
    launch.headers['set-cookie'][0].split(';')[0], { hold: { path: '/api/v1/sessions', until } });
  const texts = (node) => node instanceof DomStub ? [node.textContent, ...node.children.flatMap(texts)] : [node];
  assert.equal(vm.runInContext('mode', context), 'live');
  context.navigate('sessions');
  assert.ok(texts(elements.get('sessions')).includes('Looking for past sessions'));
  release();
  for (let i = 0; i < 100 && !vm.runInContext('state.sessions', context); i++) await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.ok(texts(elements.get('sessions')).includes('Found after the cards'), 'the open view shows them without a click');
});

test('Antigravity conversations are found at their fixed place, without following links', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'slipdex-antigravity-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  isolateHome(t, home);
  const brain = path.join(home, '.gemini', 'antigravity', 'brain');
  const write = async (folder, text) => {
    const logs = path.join(folder, '.system_generated', 'logs');
    await fs.mkdir(logs, { recursive: true });
    await fs.writeFile(path.join(logs, 'transcript.jsonl'), JSON.stringify({ role: 'user', content: text }) + '\n');
  };
  await write(path.join(brain, 'conversation-a'), 'A real conversation');
  await fs.writeFile(path.join(brain, 'conversation-a', 'other.jsonl'), JSON.stringify({ role: 'user', content: 'Not a transcript' }) + '\n');
  await fs.mkdir(path.join(brain, 'conversation-without-transcript'));
  const outside = path.join(home, 'outside');
  await write(outside, 'Outside of the folder');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(outside, path.join(brain, 'linked-conversation'), linkType);
  await fs.mkdir(path.join(brain, 'conversation-b'));
  await fs.symlink(path.join(outside, '.system_generated'), path.join(brain, 'conversation-b', '.system_generated'), linkType);

  const found = discoverSessions({ harnessFilter: 'antigravity' });
  assert.deepEqual(found.map((session) => [session.sessionId, session.title]), [['conversation-a', 'A real conversation']]);
});

test('An unusable Antigravity folder does not hide the sessions of other tools', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'slipdex-antigravity-file-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  isolateHome(t, home);
  await fs.mkdir(path.join(home, '.gemini', 'antigravity'), { recursive: true });
  await fs.writeFile(path.join(home, '.gemini', 'antigravity', 'brain'), 'a file, not a folder');
  const project = path.join(home, '.claude', 'projects', 'shop');
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(path.join(project, 'other-tool.jsonl'), JSON.stringify({ sessionId: 'other-tool', role: 'user', content: 'Still here' }) + '\n');
  assert.deepEqual(discoverSessions({}).map((session) => session.title), ['Still here']);
});

test('In-process mintLaunchUrl issues distinct single-use launch links on the bound port', async (t) => {
  const fixture = await studioFixture(t);
  const server = await fixture.start();
  const first = new URL(server.mintLaunchUrl());
  const second = new URL(server.mintLaunchUrl());
  for (const minted of [first, second]) {
    assert.equal(minted.origin, `http://127.0.0.1:${server.port}`);
    assert.match(minted.pathname, /^\/launch\/[A-Za-z0-9_-]{16,128}$/);
  }
  assert.notEqual(first.pathname, second.pathname);
  assert.notEqual(first.pathname, `/launch/${server.bootstrapCode}`);
  const used = await loopbackRequest(server.port, first.pathname);
  assert.equal(used.status, 303);
  assert.match(used.headers['set-cookie'][0], /^slipdex_sid=/);
  const replay = await loopbackRequest(server.port, first.pathname);
  assert.equal(replay.status, 401);
  const other = await loopbackRequest(server.port, second.pathname);
  assert.equal(other.status, 303);
});

function humanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of ['ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_TRAJECTORY_ID', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'OPENCODE_SESSION_ID', 'SLIPDEX_AGENT_MODE']) {
    delete env[key];
  }
  return { ...env, ...extra };
}

// Exact arguments the native desktop shell passes (src-rust/src-tauri/src/sidecar.rs STUDIO_ARGS).
const DESKTOP_SHELL_ARGS = ['ui', '--stdio-control', '--port', '0', '--idle-timeout', '0', '--no-open', '--json'];

function spawnStdioControlStudio(dataDir, env, args = DESKTOP_SHELL_ARGS) {
  const bin = path.join(import.meta.dirname, '..', 'bin', 'slipdex.mjs');
  const child = childProcess.spawn(process.execPath, [bin, ...args, '--data-dir', dataDir], {
    env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const firstLine = new Promise((resolve, reject) => {
    const poll = setInterval(() => {
      if (stdout.includes('\n')) {
        clearInterval(poll);
        resolve(parseJson(stdout.slice(0, stdout.indexOf('\n'))));
      }
    }, 20);
    exited.then((code) => {
      clearInterval(poll);
      reject(new Error(`CLI exited with ${code} before printing JSON: ${stderr}`));
    });
  });
  return { child, exited, firstLine, stderr: () => stderr };
}

function runCli(args, env) {
  const bin = path.join(import.meta.dirname, '..', 'bin', 'slipdex.mjs');
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(process.execPath, [bin, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

async function runtimeArtifacts(dataDir) {
  return (await fs.readdir(dataDir)).filter((name) => name.startsWith('studio-runtime') || name.startsWith('.studio-runtime-')).sort();
}

test('ui --stdio-control runs beside a legacy singleton on an ephemeral port and never touches studio-runtime.json', async (t) => {
  // A legacy singleton (the CLI or desktop launcher) owns studio-runtime.json with its pid and port.
  const fixture = await studioFixture(t, { writeRuntimeFile: true });
  const existing = await fixture.start();
  const runtimePath = path.join(fixture.dataDir, 'studio-runtime.json');
  const runtimeBefore = await fs.readFile(runtimePath);
  const runtimeRecord = parseJson(runtimeBefore.toString('utf8'));
  assert.equal(runtimeRecord.port, existing.port);
  assert.equal(runtimeRecord.pid, process.pid);
  const artifactsBefore = await runtimeArtifacts(fixture.dataDir);

  // The shell's exact arguments, then the older argument mix (--singleton, no --port) with
  // SLIPDEX_PORT aimed at the singleton's port: neither may bind a shared port or reuse it.
  const variants = [
    { name: 'desktop shell arguments', args: DESKTOP_SHELL_ARGS, env: humanEnv() },
    {
      name: '--singleton --stdio-control without --port',
      args: ['ui', '--singleton', '--stdio-control', '--idle-timeout', '0', '--no-open', '--json'],
      env: humanEnv({ SLIPDEX_PORT: String(existing.port) }),
    },
  ];
  const seenPorts = new Set();
  for (const variant of variants) {
    const studio = spawnStdioControlStudio(fixture.dataDir, variant.env, variant.args);
    // Stop the child inside the test (not in t.after): after hooks run in registration order, so
    // the fixture cleanup would otherwise try to delete a data folder the child still holds open.
    try {
      const started = await studio.firstLine;
      assert.equal(started.reusedSingleton, false, `${variant.name}: the shell must own a private server`);
      assert.ok(Number.isInteger(started.port) && started.port > 0, variant.name);
      assert.notEqual(started.port, existing.port, `${variant.name}: must not share the singleton port`);
      assert.notEqual(started.port, 4377, `${variant.name}: must not take the default Studio port`);
      assert.ok(!seenPorts.has(started.port), `${variant.name}: each launch gets its own ephemeral port`);
      seenPorts.add(started.port);
      const launch = new URL(started.launchUrl);
      assert.equal(launch.origin, `http://127.0.0.1:${started.port}`);
      const exchanged = await loopbackRequest(started.port, launch.pathname, {
        headers: { 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate' },
      });
      assert.equal(exchanged.status, 303, `${variant.name}: the stdout launch link must authenticate the shell WebView`);
      assert.deepEqual(await fs.readFile(runtimePath), runtimeBefore, `${variant.name}: runtime file changed while running`);

      studio.child.stdin.end();
      const code = await Promise.race([
        studio.exited,
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 8000)),
      ]);
      assert.equal(code, 0, `${variant.name}: stdin EOF must close the server gracefully: ${studio.stderr()}`);
      assert.doesNotMatch(studio.stderr(), /EADDRINUSE/);
      assert.deepEqual(await fs.readFile(runtimePath), runtimeBefore, `${variant.name}: runtime file changed after shutdown`);
      assert.deepEqual(await runtimeArtifacts(fixture.dataDir), artifactsBefore, `${variant.name}: runtime temp files left behind`);
      const closed = await loopbackRequest(started.port, '/api/health').then(() => 'open', () => 'closed');
      assert.equal(closed, 'closed', `${variant.name}: the private server must stop listening`);
    } finally {
      if (studio.child.exitCode === null && studio.child.signalCode === null) {
        studio.child.kill();
        await studio.exited;
      }
    }
  }

  // The legacy singleton is unharmed and still discoverable by the CLI.
  const health = await loopbackRequest(existing.port, '/api/health');
  assert.equal(health.status, 200, 'the pre-existing singleton must keep running');
  const reuse = await runCli(['ui', '--singleton', '--no-open', '--json', '--data-dir', fixture.dataDir], humanEnv());
  assert.equal(reuse.status, 0, reuse.stderr);
  assert.doesNotMatch(reuse.stderr, /EADDRINUSE/);
  const reused = parseJson(reuse.stdout.trim().split('\n')[0]);
  assert.equal(reused.reusedSingleton, true, 'a later --singleton launch must attach to the original singleton');
  assert.equal(reused.port, existing.port);
  assert.equal(reused.pid, process.pid);
  assert.deepEqual(await fs.readFile(runtimePath), runtimeBefore);
});

test('ui --stdio-control still refuses agent harness environments', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slipdex-stdio-agent-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const studio = spawnStdioControlStudio(dataDir, humanEnv({ CODEX_THREAD_ID: 'agent-spoof-desktop-shell' }));
  await assert.rejects(studio.firstLine, /HUMAN_TTY_REQUIRED/);
  assert.equal(await studio.exited, 1);
});
