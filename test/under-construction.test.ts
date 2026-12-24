import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store } from '../src/store.js';
import { createApp } from '../src/server.js';
import { exportSkos, planSkos } from '../src/skos.js';
import type { TermView } from '../src/model.js';

const issuer = 'https://example.cloudflareaccess.com', owner = 'owner@example.com';
const { privateKey, publicKey } = await generateKeyPair('RS256');
const accessKeys = createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'test', alg: 'RS256' }] });
const token = await new SignJWT({ email: owner }).setProtectedHeader({ alg: 'RS256', kid: 'test' })
  .setSubject('user').setIssuer(issuer).setIssuedAt().setExpirationTime('5m').sign(privateKey);
const signedIn = { 'cf-ray': 'test', 'cf-access-jwt-assertion': token };
const agent = 'agent:test';
type Edited = { version: number; term: TermView & { key: string } };

/** `draft` is under construction and `settled` is not; both are concept graphs. */
async function fixture(t: test.TestContext, headers: Record<string, string> = {}) {
  const store = new Store(':memory:');
  store.addScheme({ id: 'draft', label: 'Draft', hierarchy: 'graph', slugScope: 'scheme' });
  store.addScheme({ id: 'settled', label: 'Settled', hierarchy: 'graph' });
  const add = (scheme: string, label: string, more: object = {}) => store.addTerm({ scheme, label, status: 'active', ...more });
  const peace = add('draft', 'Peace'), truce = add('draft', 'Truce', { broader: [peace.id], altLabels: ['Ceasefire'], scopeNote: 'A pause.', links: [{ uri: 'https://example.org/truce', match: 'closeMatch' }] });
  const work = add('settled', 'Work');
  const construction = (scheme: string, on: boolean) => store.updateScheme(scheme, { underConstruction: on, expectedVersion: store.version });
  construction('draft', true);
  const server = createApp(store, { access: { teamDomain: issuer, lanHosts: [] }, accessKeys }); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new Client({ name: 'test', version: '1' });
  t.after(async () => { await client.close(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers } }));
  const call = async <T = Edited>(name: string, args: Record<string, unknown>): Promise<T> => {
    const result = await client.callTool({ name, arguments: { agent, ...args } });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent as T;
  };
  /** Asserts the call is refused and changes nothing. */
  const refused = async (name: string, args: Record<string, unknown>, pattern: RegExp) => {
    const before = store.version, result = await client.callTool({ name, arguments: { agent, ...args } });
    assert.equal(result.isError, true, JSON.stringify(result)); assert.match(JSON.stringify(result.content), pattern);
    assert.equal(store.version, before);
  };
  const patch = (scheme: string, body: object, extra: Record<string, string> = {}) => fetch(`${base}/api/schemes/${scheme}`,
    { method: 'PATCH', headers: { 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(body) });
  return { store, peace, truce, work, add, construction, client, base, call, refused, patch };
}

test('agents edit, add, relate, move, merge and retire terms and build sets while a scheme is under construction', async t => {
  const { store, peace, truce, call } = await fixture(t);
  // Only the fields passed change.
  const edited = await call('edit_term', { ref: 'draft:truce', expectedChanged: truce.changed, altLabels: ['Ceasefire', 'Armistice'], reason: 'Common synonym' });
  assert.deepEqual([edited.term.altLabels, edited.term.label, edited.term.scopeNote, edited.term.status, edited.term.links, edited.term.broader],
    [['Ceasefire', 'Armistice'], 'Truce', 'A pause.', 'active', truce.links, [peace.id]]);
  assert.equal(edited.version, store.version);
  const added = await call('add_term', { scheme: 'draft', label: 'Mediation', status: 'active', broader: ['draft:peace'], expectedVersion: store.version });
  assert.deepEqual([added.term.status, added.term.broader, added.term.key], ['active', [peace.id], 'draft:mediation']);
  const provisional = await call('add_term', { scheme: 'draft', label: 'Arbitration', expectedVersion: store.version });
  assert.equal(provisional.term.status, 'provisional');
  assert.equal((await call('edit_term', { ref: provisional.term.id, expectedChanged: provisional.term.changed, status: 'active' })).term.status, 'active');
  const related = await call('set_relation', { from: 'draft:mediation', to: 'draft:truce', type: 'related', expectedVersion: store.version });
  assert.deepEqual(related.term.relations, [{ type: 'related', target: truce.id }]);
  assert.deepEqual((await call('set_relation', { from: 'draft:truce', to: 'draft:mediation', type: 'related', present: false, expectedVersion: store.version })).term.relations, []);
  assert.deepEqual(store.lookup(added.term.id).relations, []);

  const created = await call<{ set: { id: string; terms: number } }>('save_set', { scheme: 'draft', slug: 'practice', label: 'Practice',
    members: ['draft:mediation', 'draft:arbitration'], expectedVersion: store.version });
  assert.equal(created.set.terms, 2);
  await call('save_set', { id: created.set.id, description: 'Ways to settle', expectedVersion: store.version });
  assert.deepEqual([store.conceptSet(created.set.id).members.length, store.conceptSet(created.set.id).description], [2, 'Ways to settle']);
  const recipe = await call<{ set: { terms: number } }>('save_set', { id: created.set.id, members: [], recipe: { narrower: ['draft:peace'] }, expectedVersion: store.version });
  assert.equal(recipe.set.terms, 2);
  await call('save_set', { id: created.set.id, recipe: null, members: ['draft:arbitration'], expectedVersion: store.version });
  assert.equal(store.conceptSet(created.set.id).recipe, undefined);

  await call('restructure_term', { ref: 'draft:arbitration', action: 'move', broader: ['draft:peace'], expectedVersion: store.version });
  const before = store.version;
  const preview = await call<Edited & { saved: boolean; affectedSets: { total: number } }>('restructure_term',
    { ref: 'draft:arbitration', action: 'merge', target: 'draft:mediation', preview: true, expectedVersion: before });
  assert.deepEqual([preview.saved, preview.version, store.version, preview.term.status, preview.affectedSets.total], [false, before, before, 'retired', 1]);
  assert.equal(store.lookup(provisional.term.id).status, 'active');
  await call('restructure_term', { ref: 'draft:arbitration', action: 'merge', target: 'draft:mediation', expectedVersion: before });
  assert.deepEqual([store.lookup(provisional.term.id).status, store.lookup(added.term.id).altLabels, store.conceptSet(created.set.id).members],
    ['retired', ['Arbitration'], [added.term.id]]);
  assert.equal((await call('restructure_term', { ref: 'draft:truce', action: 'retire', expectedVersion: store.version })).term.status, 'retired');
});

test('outside a scheme under construction every agent edit is refused, and proposing still works', async t => {
  const { store, peace, truce, work, construction, call, refused, add } = await fixture(t);
  add('settled', 'Rest');
  const set = store.saveSet({ scheme: 'settled', slug: 'all', label: 'All', members: [work.id] }, store.version);
  const closed = /not under construction.*propose_term/;
  const attempts = (scheme: string, a: string, b: string, changed: number, id?: string): [string, Record<string, unknown>][] => [
    ['edit_term', { ref: a, expectedChanged: changed, scopeNote: 'New' }],
    ['add_term', { scheme, label: 'New', expectedVersion: store.version }],
    ['set_relation', { from: a, to: b, type: 'related', expectedVersion: store.version }],
    ['restructure_term', { ref: a, action: 'merge', target: b, expectedVersion: store.version }],
    ['restructure_term', { ref: a, action: 'retire', preview: true, expectedVersion: store.version }],
    ['save_set', { ...(id ? { id } : { scheme, slug: 'new' }), label: 'New', expectedVersion: store.version }]];
  for (const [name, args] of attempts('settled', 'settled:work', 'settled:rest', work.changed, set.id)) await refused(name, args, closed);
  // Turning the setting off closes the scheme again.
  construction('draft', false);
  for (const [name, args] of attempts('draft', truce.id, peace.id, truce.changed)) await refused(name, args, closed);
  const proposed = await call<{ status: string }>('propose_term', { agent: undefined, scheme: 'draft', broader: 'peace', source: work.id, label: 'Labour', proposer: agent });
  assert.equal(proposed.status, 'provisional');
});

test('an edit that would also change a scheme not under construction is refused whole', async t => {
  const { store, peace, truce, work, construction, call, refused } = await fixture(t);
  const also = /also changes “Settled”, which is not under construction/;
  await refused('set_relation', { from: 'draft:peace', to: 'settled:work', type: 'related', expectedVersion: store.version }, also);
  // A mapping link belongs to the edited term alone.
  await call('edit_term', { ref: 'draft:peace', expectedChanged: peace.changed, links: [{ uri: `urn:terminology-mcp:term:${work.id}`, match: 'closeMatch' }] });
  // A relation stored only on the settled term, and one stored only on the draft term.
  store.editTerm(work.id, { label: work.label, status: 'active', relations: [{ type: 'related', target: truce.id }], expectedChanged: work.changed });
  await refused('restructure_term', { ref: 'draft:truce', action: 'retire', expectedVersion: store.version }, also);
  await refused('restructure_term', { ref: 'draft:truce', action: 'merge', target: 'draft:peace', expectedVersion: store.version }, also);
  const rest = store.addTerm({ scheme: 'draft', label: 'Rest', relations: [{ type: 'related', target: work.id }] });
  await refused('restructure_term', { ref: rest.id, action: 'retire', expectedVersion: store.version }, also);
  // Edits that leave the relation alone are fine.
  assert.equal((await call('edit_term', { ref: rest.id, expectedChanged: rest.changed, scopeNote: 'Kept' })).term.relations.length, 1);
  construction('settled', true);
  await call('restructure_term', { ref: 'draft:truce', action: 'merge', target: 'draft:peace', expectedVersion: store.version });
  assert.deepEqual(store.lookup(work.id).relations, [{ type: 'related', target: peace.id }]);
  await call('set_relation', { from: 'draft:peace', to: 'settled:work', type: 'related', present: false, expectedVersion: store.version });
  assert.deepEqual(store.lookup(work.id).relations, []);
});

test('stale agent edits are refused, as are clashing slugs and arguments that do not fit', async t => {
  const { store, truce, refused, call, add } = await fixture(t);
  const stale = store.version;
  add('settled', 'Elsewhere');
  const conflict = /workspace changed/;
  await refused('add_term', { scheme: 'draft', label: 'New', expectedVersion: stale }, conflict);
  await refused('set_relation', { from: 'draft:peace', to: 'draft:truce', type: 'opposite', expectedVersion: stale }, conflict);
  await refused('restructure_term', { ref: 'draft:truce', action: 'retire', expectedVersion: stale }, conflict);
  await refused('save_set', { scheme: 'draft', slug: 'new', label: 'New', expectedVersion: stale }, conflict);
  // A term edit is checked against the term, so changes elsewhere don't get in its way.
  await call('edit_term', { ref: truce.id, expectedChanged: truce.changed, scopeNote: 'First' });
  await refused('edit_term', { ref: truce.id, expectedChanged: truce.changed, scopeNote: 'Second' }, /changed since/);
  await refused('add_term', { scheme: 'draft', label: 'Truce', expectedVersion: store.version }, /slug “truce” is already used/);
  await refused('restructure_term', { ref: 'draft:truce', action: 'merge', expectedVersion: store.version }, /Pass target/);
  await refused('restructure_term', { ref: 'draft:truce', action: 'retire', target: 'draft:peace', expectedVersion: store.version }, /target does not apply/);
  await refused('add_term', { scheme: 'draft', label: ' ', expectedVersion: store.version }, /label/);
  await refused('add_term', { scheme: 'missing', label: 'New', expectedVersion: store.version }, /Scheme not found/);
});

test('the changelog names the agent beside the identity it signed in with', async t => {
  for (const [headers, author] of [[{}, agent], [signedIn, owner]] as const) {
    const { store, truce, call, add, base } = await fixture(t, headers);
    await call('edit_term', { ref: truce.id, expectedChanged: truce.changed, label: 'Armistice', reason: 'Clearer' });
    const [change] = store.changes(store.version - 1);
    assert.deepEqual([change.author, change.agent, change.reason, change.breaking], [author, agent, 'Clearer', true]);
    assert.equal((change.before as TermView).label, 'Truce'); assert.equal((change.after as TermView).label, 'Armistice');
    const listed = await call<{ items: { agent?: string; author: string }[] }>('get_changes', { agent: undefined, since: store.version - 1 });
    assert.deepEqual([listed.items[0].author, listed.items[0].agent], [author, agent]);
    // An edit by a person that follows is not the agent's, even after a refused one.
    await assert.rejects(call('edit_term', { ref: truce.id, expectedChanged: truce.changed, label: 'Again' }));
    add('draft', 'By hand');
    assert.deepEqual([store.changes(store.version - 1)[0].author, store.changes(store.version - 1)[0].agent], ['local-editor', undefined]);
    if (author === owner) {
      const visitor = await (await fetch(`${base}/api/changes`, { headers: { 'cf-ray': 'test' } })).text();
      assert.ok(!visitor.includes(owner)); assert.ok(visitor.includes(agent));
    }
  }
});

test('only a signed-in editor or the server command line marks a scheme under construction', async t => {
  const { store, client, patch, base, refused } = await fixture(t, signedIn);
  // No tool offers it, and the store refuses scheme changes made as an agent whatever tool asks.
  const { tools } = await client.listTools();
  assert.ok(!tools.some(tool => 'underConstruction' in (tool.inputSchema.properties ?? {})));
  await refused('save_set', { scheme: 'draft', slug: 'new', label: 'New', underConstruction: true, expectedVersion: store.version }, /Unrecognized|Invalid/i);
  assert.throws(() => store.editAsAgent({ agent }, 'draft', () => store.updateScheme('draft', { label: 'Mine', expectedVersion: store.version })), { status: 403 });
  assert.throws(() => store.editAsAgent({ agent }, 'draft', () => store.deleteScheme('draft', store.version)), { status: 403 });
  assert.throws(() => store.editAsAgent({ agent }, 'draft', () => store.addScheme({ id: 'more', label: 'More', hierarchy: 'graph' })), { status: 403 });
  assert.equal(store.schemes().find(scheme => scheme.id === 'draft')!.label, 'Draft');

  const before = store.version, on = () => ({ underConstruction: true, expectedVersion: store.version });
  assert.equal((await patch('settled', on())).status, 403);
  assert.equal((await patch('settled', on(), { 'cf-ray': 'test' })).status, 401);
  assert.equal((await patch('draft', { underConstruction: false, expectedVersion: before })).status, 403);
  assert.equal(store.version, before);
  // LAN callers keep the other settings.
  assert.equal((await patch('settled', { description: 'Finished', expectedVersion: store.version })).status, 200);
  assert.equal(store.changes(before)[0].author, 'local-editor');
  const saved = await patch('settled', on(), signedIn);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).scheme.underConstruction, true);
  const [change] = store.changes(store.version - 1);
  assert.deepEqual([change.kind, change.author, change.breaking], ['scheme-changed', owner, false]);
  assert.match(change.reason, /Under construction: agents may edit/);
  assert.equal(store.schemes(before).find(scheme => scheme.id === 'settled')!.underConstruction, undefined);
  // Other settings leave it alone, and a new scheme cannot start with it.
  assert.equal(store.updateScheme('settled', { maxDepth: 4, expectedVersion: store.version }).underConstruction, true);
  const created = await fetch(`${base}/api/schemes`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'open', label: 'Open', hierarchy: 'graph', underConstruction: true }) });
  assert.equal(created.status, 422);
  const off = store.updateScheme('settled', { underConstruction: false, expectedVersion: store.version });
  assert.ok(!('underConstruction' in off));
  assert.match(store.changes(store.version - 1)[0].reason, /No longer under construction/);
});

test('the command line previews and applies the setting', t => {
  const dir = mkdtempSync(join(tmpdir(), 'construction-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'store.sqlite');
  const read = <T>(work: (store: Store) => T) => { const store = new Store(filename); try { return work(store); } finally { store.close(); } };
  read(store => store.addScheme({ id: 'draft', label: 'Draft', hierarchy: 'graph' }));
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'construction', 'draft', ...args, '--db', filename], { encoding: 'utf8' });
  assert.match(run('on').stdout, /Pass --yes to apply the setting/);
  assert.equal(read(store => store.schemes()[0].underConstruction), undefined);
  assert.equal(run('on', '--yes').status, 0);
  assert.equal(read(store => store.schemes()[0].underConstruction), true);
  assert.equal(run('off', '--yes').status, 0);
  assert.equal(read(store => store.schemes()[0].underConstruction), undefined);
  assert.equal(run('maybe', '--yes').status, 1);
});

test('a SKOS export says the scheme is under construction, and importing it warns without turning that on', async t => {
  const { store, construction } = await fixture(t);
  const turtle = await exportSkos(store, 'draft');
  assert.match(turtle, /term:underConstruction true/);
  const copy = new Store(':memory:'); t.after(() => copy.close());
  const { plan, warnings } = planSkos(copy, turtle, { format: 'turtle', sourceScheme: 'urn:terminology-mcp:scheme:draft', schemeId: 'copy', language: 'en', hierarchy: 'auto' });
  assert.deepEqual(warnings.filter(warning => /construction/.test(warning)).length, 1);
  assert.ok(!warnings.some(warning => /Unsupported predicate/.test(warning)));
  copy.importScheme(plan, 0);
  assert.equal(copy.schemes()[0].underConstruction, undefined);
  assert.throws(() => copy.editAsAgent({ agent }, 'copy', () => 1), { status: 403 });
  construction('draft', false);
  assert.doesNotMatch(await exportSkos(store, 'draft'), /underConstruction/);
});
