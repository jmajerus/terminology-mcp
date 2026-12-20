import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { generateKeyPair, SignJWT, createLocalJWKSet, exportJWK } from 'jose';
import { publicPort } from '../src/http-config.js';
import { Store } from '../src/store.js';
import { createApp } from '../src/server.js';

test('the public port defaults to 8001, can be turned off, and never shares the main port', () => {
  for (const value of [undefined, '', ' ']) assert.equal(publicPort(value, 8000), 8001);
  assert.equal(publicPort(undefined, 8001), null);
  for (const value of ['off', 'OFF']) assert.equal(publicPort(value, 8000), null);
  assert.equal(publicPort('9001', 8000), 9001);
  for (const value of ['8000', '0', '65536', '80.5', 'on']) assert.throws(() => publicPort(value, 8000), /TERMINOLOGY_PUBLIC_PORT/);
});

test('a public-only listener is read-only to everyone, including LAN callers and a signed-in owner', async t => {
  const issuer = 'https://example.cloudflareaccess.com';
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const accessKeys = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'test', alg: 'RS256' }] });
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({ sub: 'user', email: 'owner@example.com', iss: issuer, iat: now, exp: now + 300 })
    .setProtectedHeader({ alg: 'RS256', kid: 'test' }).sign(privateKey);

  const store = new Store(':memory:');
  store.addScheme({ id: 'subjects', label: 'Subjects', hierarchy: 'tree' });
  store.addTerm({ scheme: 'subjects', label: 'Sciences', scopeNote: 'Ask owner@example.com.' });
  const options = { access: { teamDomain: issuer, lanHosts: ['terminology-mcp.localdomain'] }, accessKeys,
    origins: ['http://terminology-mcp.localdomain:8000'] };
  const main = createApp(store, options), open = createApp(store, { ...options, publicOnly: true });
  for (const server of [main, open]) { server.listen(0, '127.0.0.1'); await once(server, 'listening'); }
  t.after(async () => { for (const server of [main, open]) await new Promise<void>(done => server.close(() => done())); store.close(); });

  // node:http rather than fetch, which won't send a chosen Host header.
  const send = (server: typeof main, path: string, headers: Record<string, string>, method = 'GET', body?: string) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path, method,
        // Node frames no body on a DELETE unless told its length, and the server would read it as a second request.
        headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body ?? '')), ...headers } }, res => {
        let text = ''; res.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', () => resolve({ status: res.statusCode!, text }));
      });
      req.on('error', reject).end(body);
    });
  const term = JSON.stringify({ scheme: 'subjects', label: 'Arts' });
  const callers: Record<string, Record<string, string>> = {
    'LAN hostname': { host: 'terminology-mcp.localdomain:8000' }, loopback: { host: 'localhost' },
    'public hostname': { host: 'vocabulary.example', 'cf-ray': 'x' }, owner: { host: 'vocabulary.example', 'cf-access-jwt-assertion': assertion },
    'bad assertion': { host: 'vocabulary.example', 'cf-access-jwt-assertion': 'invalid' },
  };
  for (const [name, headers] of Object.entries(callers)) {
    assert.deepEqual(JSON.parse((await send(open, '/api/viewer', headers)).text), { canEdit: false, via: 'public' }, name);
    const state = await send(open, '/api/state', headers);
    assert.ok(state.status === 200 && state.text.includes('Sciences') && !state.text.includes('owner@example.com'), name);
    for (const path of ['/', '/sets', '/graph', '/app.js']) assert.equal((await send(open, path, headers)).status, 200, `${name} ${path}`);
    for (const [method, path] of [['POST', '/api/terms'], ['PATCH', '/api/schemes/subjects'], ['DELETE', '/api/relations'], ['POST', '/api/proposals'],
      ['POST', '/api/imports/schemes'], ['POST', '/mcp'], ['GET', '/mcp'], ['GET', '/api/subscribers'], ['POST', '/api/subscribers/x/progress']])
      assert.equal((await send(open, path, headers, method, method === 'GET' ? undefined : term)).status, 401, `${name} ${method} ${path}`);
  }
  assert.equal((await send(open, '/', { host: 'evil.example@localhost' })).status, 403);
  assert.equal(store.terms('subjects').length, 1);
  // The main port is unchanged: the same LAN caller and owner can edit there.
  assert.equal((await send(main, '/api/terms', callers['LAN hostname'], 'POST', term)).status, 201);
  assert.equal(JSON.parse((await send(main, '/api/viewer', callers.owner)).text).canEdit, true);
});
