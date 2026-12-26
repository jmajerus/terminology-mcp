import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { schemeSchema, schemeSettingsSchema, type TermView } from '../src/model.js';
import { exportSkos, planSkos } from '../src/skos.js';

const base = 'https://id.example.org/v/';
const patterns = { schemeIri: `${base}scheme`, termIri: `${base}{slug}`, setIri: `${base}collections/{slug}` };

/** `v` has been rebased, so it remembers its patterns; `plain` never was. */
function fixture(t: test.TestContext, scheme: object = {}) {
  const store = new Store(':memory:'); t.after(() => store.close());
  store.addScheme({ id: 'v', label: 'V', hierarchy: 'graph', slugScope: 'scheme', proposalSource: 'optional', ...scheme });
  store.addScheme({ id: 'plain', label: 'Plain', hierarchy: 'graph' });
  const first = store.addTerm({ scheme: 'v', label: 'First', status: 'active' });
  const rebase = (more: object = {}) => store.rebaseScheme('v', { ...patterns, ...more, expectedVersion: store.version });
  rebase();
  const confirm = (term: TermView, more: object = {}) => {
    const { label, altLabels, scopeNote, links, notations, relations, changed } = store.lookup(term.id);
    return store.editTerm(term.id, { label, altLabels, scopeNote, links, notations, relations, status: 'active', expectedChanged: changed, ...more });
  };
  const add = (label: string, more: object = {}) => store.addTerm({ scheme: 'v', label, ...more });
  return { store, first, rebase, confirm, add };
}

test('after a rebase, a term gets its address when it becomes active and a collection when it is created', async t => {
  const { store, first, add, confirm } = fixture(t);
  assert.deepEqual(store.schemes().find(scheme => scheme.id === 'v')!.iris, { term: patterns.termIri, set: patterns.setIri });
  assert.equal(store.lookup(first.id).sourceUri, `${base}first`);

  const active = add('Second term', { status: 'active' });
  assert.equal(active.sourceUri, `${base}second-term`);
  assert.equal(store.lookup(`${base}second-term`).id, active.id);

  const draft = add('Third');
  assert.equal(draft.sourceUri, undefined);
  // An edit that leaves it provisional gives it no address; confirming it does, once.
  assert.equal(confirm(draft, { status: 'provisional', scopeNote: 'Draft' }).sourceUri, undefined);
  assert.equal(confirm(draft).sourceUri, `${base}third`);
  assert.equal(confirm(draft, { scopeNote: 'Later' }).sourceUri, `${base}third`);

  const proposed = store.propose({ scheme: 'v', label: 'Fourth', proposer: 'test', evidence: { quote: 1 } });
  assert.equal(proposed.term.sourceUri, undefined);
  assert.equal(confirm(proposed.term).sourceUri, `${base}fourth`);

  const set = store.saveSet({ scheme: 'v', slug: 'core', label: 'Core', members: [active.id] }, store.version);
  assert.equal(set.sourceUri, `${base}collections/core`);

  const ttl = await exportSkos(store, 'v');
  assert.match(ttl, /<https:\/\/id\.example\.org\/v\/third> a skos:Concept/);
  assert.match(ttl, /<https:\/\/id\.example\.org\/v\/collections\/core> a skos:Collection/);
  assert.doesNotMatch(ttl, /urn:terminology-mcp:(term|set):/);
});

test('an address given explicitly is kept, and a scheme never rebased assigns none', t => {
  const { store, add } = fixture(t);
  assert.equal(add('Own', { status: 'active', sourceUri: 'https://example.org/own' }).sourceUri, 'https://example.org/own');
  assert.equal(store.addTerm({ scheme: 'plain', label: 'Term', status: 'active' }).sourceUri, undefined);
  assert.equal(store.saveSet({ scheme: 'plain', slug: 'core', label: 'Core' }, store.version).sourceUri, undefined);
});

test('an address follows a slug corrected before confirming, and stays when the slug changes afterwards', t => {
  const { store, add, confirm } = fixture(t);
  const term = add('Thrid');
  store.operate(term.id, { kind: 'slug', slug: 'third', expectedVersion: store.version });
  assert.equal(confirm(term, { label: 'Third' }).sourceUri, `${base}third`);
  store.operate(term.id, { kind: 'slug', slug: 'tertiary', expectedVersion: store.version });
  const renamed = store.lookup(term.id);
  assert.deepEqual([renamed.slug, renamed.sourceUri], ['tertiary', `${base}third`]);
  const set = store.saveSet({ scheme: 'v', slug: 'core', label: 'Core' }, store.version);
  const { id, created: _created, changed: _changed, ...fields } = set;
  assert.equal(store.saveSet({ ...fields, slug: 'main' }, store.version, id).sourceUri, `${base}collections/core`);
});

test('splitting an active term gives the new terms addresses; splitting a provisional one does not', t => {
  const { store, first, add } = fixture(t);
  const split = (id: string, labels: string[]) => {
    store.operate(id, { kind: 'split', newTerms: labels.map(label => ({ label })), children: [], expectedVersion: store.version });
    return labels.map(label => store.terms('v').find(term => term.label === label)!.sourceUri);
  };
  assert.deepEqual(split(first.id, ['One', 'Two']), [`${base}one`, `${base}two`]);
  assert.deepEqual(split(add('Draft').id, ['Three', 'Four']), [undefined, undefined]);
  assert.equal(store.lookup(first.id).sourceUri, `${base}first`);
});

test('an address already in use is refused and nothing is saved', t => {
  const { store, add, confirm } = fixture(t, { slugScope: 'siblings' });
  const parent = add('Parent', { status: 'active' });
  const nested = add('First', { broader: [parent.id] });
  const refused = (work: () => unknown, pattern: RegExp) => {
    const before = store.version;
    assert.throws(work, (error: { status: number; message: string }) => error.status === 409 && pattern.test(error.message));
    assert.equal(store.version, before);
  };
  // The same slug under another parent is allowed until it needs the same address.
  refused(() => confirm(nested), /“First” would get the address https:\/\/id\.example\.org\/v\/first, which already identifies term t_.*Choose a different slug/);
  store.operate(nested.id, { kind: 'slug', slug: 'parent-first', expectedVersion: store.version });
  assert.equal(confirm(nested).sourceUri, `${base}parent-first`);
  refused(() => add('Scheme', { status: 'active' }), /already identifies scheme v/);
  // A deleted collection's address isn't reused.
  const set = store.saveSet({ scheme: 'v', slug: 'core', label: 'Core' }, store.version);
  store.deleteSet(set.id, store.version);
  refused(() => store.saveSet({ scheme: 'v', slug: 'core', label: 'Again' }, store.version), /already identifies set s_/);
});

test('addresses are provisional: a deleted scheme’s can be given out again, and a rebase moves a term to its new slug', t => {
  const { store, first, rebase } = fixture(t);
  store.operate(first.id, { kind: 'slug', slug: 'initial', expectedVersion: store.version });
  assert.equal(store.lookup(first.id).sourceUri, `${base}first`);
  assert.equal(rebase().terms, 1);
  assert.equal(store.lookup(first.id).sourceUri, `${base}initial`);
  // The former address still finds the term.
  assert.equal(store.lookup(`${base}first`).id, first.id);
  store.saveSet({ scheme: 'v', slug: 'core', label: 'Core' }, store.version);
  store.deleteScheme('v', store.version);
  store.rebaseScheme('plain', { ...patterns, expectedVersion: store.version });
  assert.equal(store.addTerm({ scheme: 'plain', label: 'First', status: 'active' }).sourceUri, `${base}first`);
  assert.equal(store.saveSet({ scheme: 'plain', slug: 'core', label: 'Core' }, store.version).sourceUri, `${base}collections/core`);
});

test('a scheme and a term never share an address, whichever comes first', t => {
  const { store } = fixture(t);
  const start = store.version;
  const refused = (work: () => unknown, pattern: RegExp) => {
    assert.throws(work, (error: { status: number; message: string }) => error.status === 409 && pattern.test(error.message));
    assert.equal(store.version, start);
  };
  const scheme = { id: 'new', label: 'New', hierarchy: 'graph' };
  refused(() => store.addScheme({ ...scheme, sourceUri: `${base}first` }), /concept IRI cannot also identify a scheme/);
  for (const own of [{ sourceUri: patterns.schemeIri }, { aliases: [patterns.schemeIri] }])
    refused(() => store.addTerm({ scheme: 'v', label: 'Own', status: 'active', ...own }), /scheme IRI cannot also identify a concept/);
  refused(() => store.importScheme({ scheme, terms: [{ key: patterns.schemeIri, label: 'Imported' }] }, start), /scheme IRI cannot also identify a concept/);
  refused(() => store.importScheme({ scheme: { ...scheme, sourceUri: 'https://example.org/same' }, terms: [{ key: 'https://example.org/same', label: 'Same' }] }, start),
    /scheme IRI cannot also identify a concept/);
});

test('a tree term’s generated path alias can’t be a scheme’s address either', t => {
  const store = new Store(':memory:'); t.after(() => store.close());
  store.addScheme({ id: 'v', label: 'V', hierarchy: 'tree', sourceUri: 'v:taken' });
  const term = store.addTerm({ scheme: 'v', label: 'Free', status: 'active' }), start = store.version;
  const refused = (work: () => unknown) => {
    assert.throws(work, (error: { status: number; message: string }) => error.status === 409 && /scheme IRI cannot also identify a concept/.test(error.message));
    assert.equal(store.version, start);
  };
  refused(() => store.addTerm({ scheme: 'v', label: 'Taken' }));
  refused(() => store.editTerm(term.id, { label: 'Taken', altLabels: [], scopeNote: '', links: [], notations: [], relations: [], status: 'active', expectedChanged: term.changed }));
  refused(() => store.importScheme({ scheme: { id: 'w', label: 'W', hierarchy: 'tree', sourceUri: 'w:root' }, terms: [{ key: 'https://example.org/root', label: 'Root' }] }, start));
  assert.equal(store.addTerm({ scheme: 'v', label: 'Other' }).aliases[0], 'v:other');
});

test('a rebase refuses patterns that cannot make an address, even with nothing to move yet', t => {
  const { store } = fixture(t);
  store.addTerm({ scheme: 'plain', label: 'Draft' });
  const start = store.version;
  // Without a scheme name, with one that depends on the slug, with a space, and too long once a slug is filled in.
  for (const bad of ['not-an-iri/{slug}', '{slug}:x', 'https://id.example.org/a b/{slug}', `https://id.example.org/${'a'.repeat(1960)}/{slug}`])
    for (const key of ['termIri', 'setIri'])
      assert.throws(() => store.rebaseScheme('plain', { ...patterns, schemeIri: 'https://id.example.org/plain', [key]: bad, expectedVersion: start }), /must make an absolute IRI/);
  assert.equal(store.version, start);
  assert.equal(store.schemes().find(scheme => scheme.id === 'plain')!.iris, undefined);
});

test('rebasing again records patterns without moving terms, leaves provisional terms without an address, and can change the pattern', t => {
  const { store, first, rebase, add } = fixture(t);
  const draft = add('Draft'), start = store.version;
  assert.deepEqual([rebase().terms, store.version], [0, start]);
  assert.equal(store.lookup(draft.id).sourceUri, undefined);
  assert.equal(rebase({ termIri: 'https://id.example.org/w/{slug}' }).terms, 1);
  assert.equal(store.lookup(first.id).sourceUri, 'https://id.example.org/w/first');
  assert.match(store.changes(start)[0].reason, /new terms take https:\/\/id\.example\.org\/w\/\{slug\} when confirmed/);
  assert.equal(add('Next', { status: 'active' }).sourceUri, 'https://id.example.org/w/next');
});

test('agent edits assign addresses, and only a rebase sets the patterns', async t => {
  const { store } = fixture(t);
  store.updateScheme('v', { underConstruction: true, expectedVersion: store.version });
  const added = store.editAsAgent({ agent: 'agent:test' }, 'v', () => store.addTerm({ scheme: 'v', label: 'By agent', status: 'active' }));
  assert.equal(added.sourceUri, `${base}by-agent`);
  const iris = { term: patterns.termIri, set: patterns.setIri };
  assert.ok(!schemeSchema.safeParse({ id: 'x', label: 'X', hierarchy: 'graph', iris }).success);
  assert.ok(!schemeSettingsSchema.safeParse({ iris, expectedVersion: 0 }).success);
  // Other settings keep them, and a copy imported elsewhere starts without them.
  assert.deepEqual(store.updateScheme('v', { label: 'Renamed', expectedVersion: store.version }).iris, iris);
  const copy = new Store(':memory:'); t.after(() => copy.close());
  const { plan } = planSkos(copy, await exportSkos(store, 'v'), { format: 'turtle', sourceScheme: patterns.schemeIri, schemeId: 'copy', language: 'en', hierarchy: 'auto' });
  copy.importScheme(plan, 0);
  assert.equal(copy.schemes()[0].iris, undefined);
});

test('the command line records the patterns for a scheme rebased before they were kept', t => {
  const dir = mkdtempSync(join(tmpdir(), 'automatic-iris-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, 'store.sqlite');
  const read = <T>(work: (store: Store) => T) => { const store = new Store(filename); try { return work(store); } finally { store.close(); } };
  // As an older rebase left it: every IRI in place, no patterns; and one term added since.
  read(store => {
    store.addScheme({ id: 'v', label: 'V', hierarchy: 'graph', slugScope: 'scheme', sourceUri: patterns.schemeIri });
    store.addTerm({ scheme: 'v', label: 'Old', status: 'active', sourceUri: `${base}old` });
    store.addTerm({ scheme: 'v', label: 'Since', status: 'active' });
  });
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'rebase', 'v', '--scheme-iri', patterns.schemeIri,
    '--term-iri', patterns.termIri, '--set-iri', patterns.setIri, ...args, '--db', filename], { encoding: 'utf8' });
  assert.match(run().stdout, /"terms": 1,/);
  assert.equal(read(store => store.schemes()[0].iris), undefined);
  assert.equal(run('--yes').status, 0);
  read(store => {
    assert.deepEqual(store.terms('v').map(term => term.sourceUri).sort(), [`${base}old`, `${base}since`]);
    assert.equal(store.addTerm({ scheme: 'v', label: 'New', status: 'active' }).sourceUri, `${base}new`);
  });
});
