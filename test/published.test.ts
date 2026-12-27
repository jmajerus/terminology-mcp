import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Store } from '../src/store.js';
import { createApp } from '../src/server.js';
import { schemeSchema } from '../src/model.js';
import { exportSkos, planSkos } from '../src/skos.js';

const base = 'https://id.example.org/v/';
const patterns = { schemeIri: `${base}scheme`, termIri: `${base}{slug}`, setIri: `${base}collections/{slug}` };

/** `v` has addresses for a term and a collection, and is published unless told otherwise; `other` is a plain scheme. */
function fixture(t: test.TestContext, on = true) {
  const store = new Store(':memory:'); t.after(() => store.close());
  store.addScheme({ id: 'v', label: 'V', hierarchy: 'graph', slugScope: 'scheme' });
  store.addScheme({ id: 'other', label: 'Other', hierarchy: 'graph' });
  const term = store.addTerm({ scheme: 'v', label: 'First', status: 'active' });
  const set = store.saveSet({ scheme: 'v', slug: 'core', label: 'Core', members: [term.id] }, store.version);
  const rebase = (id = 'v', more: object = {}) => store.rebaseScheme(id, { ...patterns, ...more, expectedVersion: store.version });
  const publish = (published: boolean, id = 'v') => store.updateScheme(id, { published, expectedVersion: store.version });
  const refused = (work: () => unknown, status: number, pattern: RegExp) => {
    const before = store.version;
    assert.throws(work, (error: { status: number; message: string }) => error.status === status && pattern.test(error.message));
    assert.equal(store.version, before);
  };
  if (on) { rebase(); publish(true); }
  return { store, term, set, rebase, publish, refused };
}

test('a published scheme can’t be rebased or deleted, nor its collections deleted, until the setting is off', t => {
  const { store, set, rebase, publish, refused } = fixture(t);
  const [change] = store.changes(store.version - 1);
  assert.deepEqual([change.kind, change.breaking, change.reason], ['scheme-changed', false, 'Published: its addresses are permanent']);
  refused(() => rebase(), 409, /“V” is published.*rebasing it is refused/);
  refused(() => rebase('v', { termIri: 'https://id.example.org/w/{slug}' }), 409, /published/);
  refused(() => store.deleteScheme('v', store.version), 409, /deleting it is refused/);
  refused(() => store.deleteSet(set.id, store.version), 409, /deleting a collection is refused/);
  // A preview says so too, and another scheme is unaffected.
  refused(() => store.preview(() => store.deleteScheme('v', store.version)), 409, /published/);
  store.preview(() => store.deleteScheme('other', store.version));
  // Other settings leave it alone.
  assert.equal(store.updateScheme('v', { description: 'Released', expectedVersion: store.version }).published, true);
  assert.ok(!('published' in publish(false)));
  assert.match(store.changes(store.version - 1)[0].reason, /No longer published/);
  store.deleteSet(set.id, store.version);
  store.deleteScheme('v', store.version);
});

test('a published address stays with what it was given to, through every edit still allowed', async t => {
  const { store, term, set, rebase, refused } = fixture(t);
  const second = store.addTerm({ scheme: 'v', label: 'Second', status: 'active' });
  assert.equal(second.sourceUri, `${base}second`);
  store.operate(term.id, { kind: 'slug', slug: 'renamed', expectedVersion: store.version });
  const { id, created: _created, changed: _changed, ...fields } = set;
  const live = store.conceptSet(id);
  store.saveSet({ ...fields, sourceUri: live.sourceUri, slug: 'main', label: 'Main' }, store.version, id);
  store.operate(term.id, { kind: 'merge', target: second.id, expectedVersion: store.version });
  store.operate(second.id, { kind: 'split', newTerms: [{ label: 'One' }, { label: 'Two' }], children: [], expectedVersion: store.version });
  assert.deepEqual([term.id, second.id].map(id => { const { status, sourceUri } = store.lookup(id); return [status, sourceUri]; }),
    [['retired', `${base}first`], ['retired', `${base}second`]]);
  assert.equal(store.conceptSet(id).sourceUri, `${base}collections/core`);
  const ttl = await exportSkos(store, 'v');
  for (const iri of ['scheme', 'first', 'second', 'one', 'two', 'collections/core']) assert.ok(ttl.includes(`<${base}${iri}> a skos:`), iri);
  // Nothing else can take one: not a term, a collection or a scheme, nor another scheme's rebase.
  for (const iri of ['scheme', 'first', 'collections/core']) {
    refused(() => store.addTerm({ scheme: 'other', label: 'Taker', sourceUri: base + iri }), 409, /./);
    refused(() => store.saveSet({ scheme: 'other', slug: 'taker', label: 'Taker', sourceUri: base + iri }, store.version), 409, /./);
    refused(() => store.addScheme({ id: 'taker', label: 'Taker', hierarchy: 'graph', sourceUri: base + iri }), 409, /./);
    refused(() => rebase('other', { schemeIri: base + iri }), 409, /already identifies/);
  }
});

test('editing a published collection can’t drop or change its address, over HTTP or MCP', async t => {
  const { store, set } = fixture(t);
  store.updateScheme('v', { underConstruction: true, expectedVersion: store.version });
  const address = `${base}collections/core`, { id, created: _created, changed: _changed, ...fields } = store.conceptSet(set.id);
  assert.equal(fields.sourceUri, address);
  const server = createApp(store).listen(0, '127.0.0.1');
  await once(server, 'listening'); t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const patch = (sourceUri?: string) => fetch(`${url}/api/sets/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ set: { ...fields, label: 'Edited', sourceUri }, expectedVersion: store.version }) });
  const before = store.version;
  for (const sourceUri of [undefined, `${base}collections/other`]) {
    const response = await patch(sourceUri);
    assert.equal(response.status, 422); assert.match(await response.text(), /source IRI cannot be changed/);
  }
  assert.equal(store.version, before);
  assert.equal((await patch(address)).status, 200);
  assert.deepEqual([store.conceptSet(id).label, store.conceptSet(id).sourceUri], ['Edited', address]);
  // save_set takes no address, and keeps the one the collection has.
  const client = new Client({ name: 'published-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`))); t.after(() => client.close());
  const save = (more: object) => client.callTool({ name: 'save_set', arguments: { id, label: 'By an agent', expectedVersion: store.version, agent: 'test', ...more } });
  assert.ok((await save({ sourceUri: `${base}collections/other` })).isError);
  const saved = await save({});
  assert.ok(!saved.isError, JSON.stringify(saved.content));
  assert.deepEqual([store.conceptSet(id).label, store.conceptSet(id).sourceUri], ['By an agent', address]);
});

test('a scheme can be published only once everything active in it has an address', t => {
  const { store, rebase, publish, refused } = fixture(t, false);
  refused(() => publish(true), 422, /no address patterns.*rebase first/);
  // Unpublishing what isn't published changes nothing.
  const start = store.version; publish(false); assert.equal(store.version, start);
  rebase();
  // Provisional terms, and a term retired before it had an address, were never given one, so they don't count.
  const draft = store.addTerm({ scheme: 'v', label: 'Draft' });
  store.operate(draft.id, { kind: 'retire', replacements: [], expectedVersion: store.version });
  store.addTerm({ scheme: 'v', label: 'Another draft' });
  assert.equal(publish(true).published, true);
});

test('a scheme rebased before patterns were kept is refused, and so is one with an unaddressed term', t => {
  const { store, refused, publish } = fixture(t, false);
  store.addScheme({ id: 'old', label: 'Old', hierarchy: 'graph', sourceUri: 'https://id.example.org/old/scheme' });
  refused(() => publish(true, 'old'), 422, /no address patterns/);
  // Nothing leaves an active term without an address once a scheme has patterns, so write the patterns in directly.
  const term = store.addTerm({ scheme: 'old', label: 'Gap', status: 'active' });
  const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db;
  const body = JSON.stringify({ ...store.schemes().find(scheme => scheme.id === 'old'), iris: { term: 'https://id.example.org/old/{slug}', set: 'https://id.example.org/old/c/{slug}' } });
  db.prepare("UPDATE schemes SET body = ? WHERE id = 'old'").run(body);
  db.prepare("UPDATE scheme_revisions SET body = ? WHERE scheme_id = 'old'").run(body);
  refused(() => publish(true, 'old'), 422, /“Gap” has no address/);
  assert.equal(store.lookup(term.id).sourceUri, undefined);
});

test('only a signed-in editor changes the setting over HTTP, and no agent does', async t => {
  const { store, set, publish } = fixture(t); publish(false);
  const issuer = 'https://example.cloudflareaccess.com', owner = 'owner@example.com';
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const accessKeys = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'test', alg: 'RS256' }] });
  const token = await new SignJWT({ email: owner }).setProtectedHeader({ alg: 'RS256', kid: 'test' })
    .setSubject('user').setIssuer(issuer).setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const signedIn = { 'cf-ray': 'test', 'cf-access-jwt-assertion': token };
  const server = createApp(store, { access: { teamDomain: issuer, lanHosts: [] }, accessKeys }).listen(0, '127.0.0.1');
  await once(server, 'listening'); t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = (method: string, path: string, data: object, headers: Record<string, string> = {}) =>
    fetch(`${url}${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ ...data, expectedVersion: store.version }) });
  const before = store.version;
  const lan = await send('PATCH', '/api/schemes/v', { published: true });
  assert.equal(lan.status, 403); assert.match(await lan.text(), /terminology-admin published/);
  assert.equal((await send('PATCH', '/api/schemes/v', { published: true }, { 'cf-ray': 'test' })).status, 401);
  assert.equal(store.version, before);
  const saved = await send('PATCH', '/api/schemes/v', { published: true }, signedIn);
  assert.equal(saved.status, 200); assert.equal((await saved.json()).scheme.published, true);
  assert.equal(store.changes(before)[0].author, owner);
  assert.equal((await send('PATCH', '/api/schemes/v', { published: false })).status, 403);
  assert.equal((await send('PATCH', '/api/schemes/v', { description: 'Released' })).status, 200);
  assert.equal((await send('DELETE', `/api/sets/${set.id}`, {})).status, 409);
  store.updateScheme('v', { underConstruction: true, expectedVersion: store.version });
  assert.throws(() => store.editAsAgent({ agent: 'agent:test' }, 'v', () => publish(false)), { status: 403 });
  assert.equal(store.schemes().find(scheme => scheme.id === 'v')!.published, true);
});

test('a new or imported scheme starts unpublished, and an export doesn’t carry the setting', async t => {
  const { store } = fixture(t);
  assert.ok(!schemeSchema.safeParse({ id: 'x', label: 'X', hierarchy: 'graph', published: true }).success);
  const ttl = await exportSkos(store, 'v');
  assert.doesNotMatch(ttl, /published/i);
  const copy = new Store(':memory:'); t.after(() => copy.close());
  const { plan } = planSkos(copy, ttl, { format: 'turtle', sourceScheme: patterns.schemeIri, schemeId: 'copy', language: 'en', hierarchy: 'auto' });
  copy.importScheme(plan, 0);
  assert.equal(copy.schemes()[0].published, undefined);
});

test('the command line previews and applies the setting, and refuses to rebase or delete while it is on', t => {
  const dir = mkdtempSync(join(tmpdir(), 'published-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'store.sqlite');
  const published = () => { const store = new Store(filename); try { return store.schemes()[0].published; } finally { store.close(); } };
  { const store = new Store(filename); store.addScheme({ id: 'v', label: 'V', hierarchy: 'graph' }); store.close(); }
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args, '--db', filename], { encoding: 'utf8' });
  const rebase = ['rebase', 'v', '--scheme-iri', patterns.schemeIri, '--term-iri', patterns.termIri, '--set-iri', patterns.setIri];
  assert.match(run('published', 'v', 'on').stderr, /rebase first/);
  assert.equal(run(...rebase, '--yes').status, 0);
  assert.match(run('published', 'v', 'on').stdout, /Pass --yes to apply the setting/);
  assert.equal(published(), undefined);
  assert.equal(run('published', 'v', 'on', '--yes').status, 0);
  assert.equal(published(), true);
  for (const args of [['delete', 'v', '--yes'], rebase]) { const result = run(...args); assert.equal(result.status, 1); assert.match(result.stderr, /is published/); }
  assert.equal(run('published', 'v', 'off', '--yes').status, 0);
  assert.equal(published(), undefined);
  assert.equal(run('published', 'v', 'maybe').status, 1);
});
