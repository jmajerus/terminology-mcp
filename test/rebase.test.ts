import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { exportSkos } from '../src/skos.js';

const rebase = { schemeIri: 'https://id.example.org/v/scheme', termIri: 'https://id.example.org/v/{slug}',
  setIri: 'https://id.example.org/v/collections/{slug}' };

function fixture(t: test.TestContext) {
  const store = new Store(':memory:'); t.after(() => store.close());
  store.addScheme({ id: 'v', label: 'V', hierarchy: 'tree', slugScope: 'scheme', sourceUri: 'urn:v:scheme:v' });
  const role = store.addTerm({ scheme: 'v', label: 'role', status: 'active', sourceUri: 'urn:v:concept:role' });
  const note = store.addTerm({ scheme: 'v', label: 'note', status: 'active', broader: [role.id], sourceUri: 'urn:v:concept:note' });
  const set = store.saveSet({ scheme: 'v', slug: 'core', label: 'Core', members: [role.id, note.id], sourceUri: 'urn:v:set:core' }, store.version);
  store.addScheme({ id: 'other', label: 'Other', hierarchy: 'tree' });
  const outsider = store.addTerm({ scheme: 'other', label: 'outsider', status: 'active' });
  return { store, role, note, set, outsider };
}

test('rebase moves scheme, term and collection IRIs in place, keeping ids and old term IRIs as aliases', async t => {
  const { store, role, note, set, outsider } = fixture(t);
  const start = store.version;
  const result = store.rebaseScheme('v', { ...rebase, expectedVersion: start });
  assert.deepEqual({ terms: result.terms, sets: result.sets, version: result.version }, { terms: 2, sets: 1, version: start + 2 });
  const moved = store.lookup(note.id);
  assert.equal(moved.sourceUri, 'https://id.example.org/v/note');
  assert.ok(moved.aliases.includes('urn:v:concept:note'));
  assert.equal(store.lookup('urn:v:concept:note').id, note.id);
  assert.equal(store.lookup('https://id.example.org/v/role').id, role.id);
  assert.equal(store.conceptSet(set.id).sourceUri, 'https://id.example.org/v/collections/core');
  assert.equal(store.schemes().find(s => s.id === 'v')!.sourceUri, rebase.schemeIri);
  assert.equal(store.lookup(outsider.id).changed, outsider.changed);

  const changes = store.changes(start);
  assert.deepEqual(changes.map(c => [c.kind, c.breaking]), [['scheme-changed', false], ['updated', false]]);
  assert.deepEqual(new Set(changes[1].terms), new Set([role.id, note.id]));
  assert.deepEqual(changes[1].afterTerms!.map(term => term.sourceUri).sort(),
    ['https://id.example.org/v/note', 'https://id.example.org/v/role']);
  assert.equal(changes[1].afterSets![0].sourceUri, 'https://id.example.org/v/collections/core');

  const ttl = await exportSkos(store, 'v');
  assert.match(ttl, /<https:\/\/id\.example\.org\/v\/scheme> a skos:ConceptScheme/);
  assert.match(ttl, /<https:\/\/id\.example\.org\/v\/note> a skos:Concept/);
  assert.match(ttl, /skos:broader <https:\/\/id\.example\.org\/v\/role>/);
  assert.match(ttl, /<https:\/\/id\.example\.org\/v\/collections\/core> a skos:Collection/);
  assert.doesNotMatch(ttl, /<urn:v:/);

  // Historical reads still see the old IRIs.
  assert.equal(store.lookup(note.id, start).sourceUri, 'urn:v:concept:note');
  // Running it again changes nothing.
  assert.deepEqual(store.rebaseScheme('v', { ...rebase, expectedVersion: store.version }).terms, 0);
});

test('rebase refuses clashes and templates without {slug}, and changes nothing when it refuses', t => {
  const { store, outsider } = fixture(t);
  const before = store.version;
  assert.throws(() => store.rebaseScheme('v', { ...rebase, termIri: 'https://id.example.org/v/x', expectedVersion: before }), /\{slug\}/);
  store.rebaseScheme('other', { schemeIri: 'urn:other', termIri: 'urn:terminology-mcp:clash:{slug}', setIri: 'urn:other:set:{slug}', expectedVersion: before });
  assert.equal(store.lookup(outsider.id).sourceUri, 'urn:terminology-mcp:clash:outsider');
  const after = store.version;
  store.addTerm({ scheme: 'other', label: 'note', status: 'active', sourceUri: 'https://id.example.org/v/note' });
  assert.throws(() => store.rebaseScheme('v', { ...rebase, expectedVersion: store.version }), /already identifies term/);
  assert.throws(() => store.rebaseScheme('v', { ...rebase, schemeIri: 'urn:other', expectedVersion: store.version }), /already identifies scheme other/);
  assert.throws(() => store.rebaseScheme('v', { ...rebase, setIri: 'https://id.example.org/v/{slug}', termIri: 'https://id.example.org/w/{slug}',
    schemeIri: 'https://id.example.org/w/role', expectedVersion: store.version }), /must all differ/);
  assert.equal(store.version, after + 1);
  assert.equal(store.schemes().find(s => s.id === 'v')!.sourceUri, 'urn:v:scheme:v');
});

test('rebase checks each target against every existing identity except its own', t => {
  const { store, role, note } = fixture(t);
  store.rebaseScheme('v', { ...rebase, expectedVersion: store.version });
  // Each term keeps its URN as an alias.
  const swap = { schemeIri: rebase.schemeIri, termIri: 'urn:v:concept:{slug}', setIri: rebase.setIri };
  assert.equal(store.lookup('urn:v:concept:role').id, role.id);
  assert.equal(store.lookup('urn:v:concept:note').id, note.id);
  // Moving back to the old URNs is each term's own alias, so it is allowed.
  store.rebaseScheme('v', { ...swap, expectedVersion: store.version });
  assert.equal(store.lookup(note.id).sourceUri, 'urn:v:concept:note');
  // A term target equal to another scheme's IRI is refused.
  store.addScheme({ id: 'role-scheme', label: 'R', hierarchy: 'tree', sourceUri: 'https://id.example.org/x/role' });
  assert.throws(() => store.rebaseScheme('v', { ...rebase, termIri: 'https://id.example.org/x/{slug}', expectedVersion: store.version }),
    /already identifies scheme role-scheme/);
});

test('rebase refuses a term target that another term in the same scheme keeps as an alias', t => {
  const { store, note } = fixture(t);
  const extra = store.addTerm({ scheme: 'v', label: 'extra', status: 'active', aliases: ['https://id.example.org/v/note'] });
  assert.throws(() => store.rebaseScheme('v', { ...rebase, expectedVersion: store.version }), new RegExp(`already identifies term ${extra.id}`));
  assert.equal(store.lookup(note.id).sourceUri, 'urn:v:concept:note');
});

test('rebase handles an empty scheme and a collections-only change', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  store.addScheme({ id: 'empty', label: 'E', hierarchy: 'tree', sourceUri: 'urn:empty' });
  const empty = store.rebaseScheme('empty', { ...rebase, schemeIri: 'https://id.example.org/e/scheme', expectedVersion: store.version });
  assert.deepEqual([empty.terms, empty.sets], [0, 0]);
  assert.equal(store.schemes()[0].sourceUri, 'https://id.example.org/e/scheme');

  const { store: s2, set } = fixture(t);
  s2.rebaseScheme('v', { ...rebase, expectedVersion: s2.version });
  const start = s2.version;
  const only = s2.rebaseScheme('v', { ...rebase, setIri: 'https://id.example.org/v/sets/{slug}', expectedVersion: start });
  assert.deepEqual([only.terms, only.sets, only.version], [0, 1, start + 2]);
  assert.equal(s2.conceptSet(set.id).sourceUri, 'https://id.example.org/v/sets/core');
  // The scheme remembers the new pattern first, then its collection moves.
  const [remembered, change] = s2.changes(start);
  assert.equal(remembered.kind, 'scheme-changed');
  assert.deepEqual([change.kind, change.breaking, change.afterSets![0].sourceUri], ['set-changed', false, 'https://id.example.org/v/sets/core']);
});
