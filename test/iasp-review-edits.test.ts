import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.js';
import { createApp } from '../src/server.js';

type Edit = { target: 'term' | 'set' | 'scheme'; slug: string; field: string; from?: string; to?: string; remove?: string };
const script = fileURLToPath(new URL('../tools/iasp_review_edits.mjs', import.meta.url));
const { EDITS } = await import(script) as { EDITS: Edit[] };
const own = { uri: 'http://example.org/own', match: 'closeMatch' as const };
const code = (value: string) => ({ value, datatype: 'https://id.linkcite.org/iasp/datatypes/class-token' });

/** A server holding the scheme as the script expects to find it: every text it replaces, and one link and class per term. */
async function start(t: TestContext, options: { publicOnly?: boolean } = {}) {
  const store = new Store(':memory:');
  const text = (target: Edit['target'], slug: string) => EDITS.find(edit => edit.target === target && edit.slug === slug && edit.from)?.from;
  store.addScheme({ id: 'iasp', label: 'IASP', hierarchy: 'tree', slugScope: 'scheme', description: text('scheme', 'iasp') });
  const ids = new Map<string, string>();
  for (const slug of new Set(EDITS.filter(edit => edit.target === 'term').map(edit => edit.slug)))
    ids.set(slug, store.addTerm({ scheme: 'iasp', label: slug, slug, status: 'active', scopeNote: text('term', slug) ?? `About ${slug}.`,
      altLabels: [`${slug} label`], notations: [code(`old-${slug}`)], links: [own] }).id);
  const set = store.saveSet({ scheme: 'iasp', slug: 'note-variants', label: 'Note variants',
    members: [ids.get('claim'), ids.get('bridge'), ids.get('context')] }, store.version);
  const server = createApp(store, options);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const directory = await mkdtemp(join(tmpdir(), 'iasp-edits-'));
  t.after(async () => {
    await new Promise<void>(done => server.close(() => done()));
    store.close();
    await rm(directory, { recursive: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const run = (...args: string[]) => new Promise<{ code: number; out: string }>(done =>
    execFile(process.execPath, [script, '--server', base, '--undo-dir', directory, ...args], (error, stdout, stderr) =>
      done({ code: error ? Number(error.code) : 0, out: stdout + stderr })));
  const term = (slug: string) => store.lookup(ids.get(slug)!);
  // What an editor sees, without the version numbers every save moves on.
  const content = () => JSON.stringify([store.schemes(), store.terms('iasp'), store.sets('iasp')],
    (key, value) => key === 'changed' ? undefined : value);
  const undoFiles = async () => (await readdir(directory)).map(file => join(directory, file));
  return { store, run, term, content, undoFiles, set: () => store.conceptSet(set.id), ids };
}

test('IASP review edits: preview saves nothing, saving makes each edit once, and undo restores every value', async t => {
  const { store, run, term, content, undoFiles, set, ids } = await start(t);
  const version = store.version, original = content();

  const preview = await run();
  assert.equal(preview.code, 0, preview.out);
  assert.match(preview.out, new RegExp(`${EDITS.length} to change, 0 already made`));
  assert.match(preview.out, /now: Supporting assertion\.\n {3}new: An assertion the passage asks/);
  assert.equal(store.version, version);
  assert.deepEqual(await undoFiles(), []);

  const saved = await run('--save');
  assert.equal(saved.code, 0, saved.out);
  assert.match(term('claim').scopeNote, /^An assertion the passage asks the reader to accept/);
  assert.deepEqual(term('claim').links, [own, { uri: 'http://purl.org/spar/amo/Claim', match: 'closeMatch' }]);
  assert.deepEqual(term('claim').altLabels, ['claim label']);
  assert.equal(term('claim').status, 'active');
  assert.deepEqual(term('back-matter').notations, [code('old-back-matter'), code('back-matter')]);
  assert.doesNotMatch(term('recommended-reading').scopeNote, /passage stands without it/);
  assert.deepEqual(set().members, [ids.get('claim'), ids.get('context')]);
  assert.match(store.schemes()[0].description, /untagged text is valid\. Provisional \(version 0\.1\)/);

  const after = store.version, [undo] = await undoFiles();
  const again = await run('--save');
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, new RegExp(`0 to change, ${EDITS.length} already made`));
  assert.equal(store.version, after);

  const undoPreview = await run('--undo', undo);
  assert.equal(undoPreview.code, 0, undoPreview.out);
  assert.equal(store.version, after);
  const undone = await run('--undo', undo, '--save');
  assert.equal(undone.code, 0, undone.out);
  assert.equal(content(), original);
});

test('IASP review edits: a text changed since the review stops the run before anything is saved', async t => {
  const { store, run, term, undoFiles } = await start(t);
  const { label, altLabels, notations, status, relations, links, changed, id } = term('claim');
  store.editTerm(id, { label, altLabels, notations, status, relations, links, scopeNote: 'My later wording.', expectedChanged: changed });
  const version = store.version, stopped = await run('--save');
  assert.equal(stopped.code, 1);
  assert.match(stopped.out, /claim: its scope note isn't the text this script was written for\.[^]*found: {4}My later wording\./);
  assert.match(stopped.out, /nothing saved/);
  assert.equal(store.version, version);
  assert.deepEqual(await undoFiles(), []);
});

test('IASP review edits: undo keeps a link added later and stops at a text edited later', async t => {
  const { store, run, term, undoFiles } = await start(t);
  assert.equal((await run('--save')).code, 0);
  const [undo] = await undoFiles();
  const edit = (slug: string, change: object) => {
    const { label, altLabels, notations, status, relations, links, scopeNote, changed, id } = term(slug);
    return store.editTerm(id, { label, altLabels, notations, status, relations, links, scopeNote, expectedChanged: changed, ...change });
  };
  const later = { uri: 'http://example.org/later', match: 'seeAlso' as const };
  edit('part', { links: [...term('part').links, later] });
  const newText = term('bridge').scopeNote;
  edit('bridge', { scopeNote: 'My later wording.' });
  const version = store.version, stopped = await run('--undo', undo, '--save');
  assert.equal(stopped.code, 1, stopped.out);
  assert.equal(store.version, version);
  edit('bridge', { scopeNote: newText });
  const undone = await run('--undo', undo, '--save');
  assert.equal(undone.code, 0, undone.out);
  assert.deepEqual(term('part').links, [own, later]);
});

test('IASP review edits: an edit made while it saves stops the run, and what was saved can be put back', async t => {
  const { store, run, content, undoFiles } = await start(t);
  const original = content(), editTerm = store.editTerm.bind(store);
  let saves = 0;
  store.editTerm = (id, input) => {
    // Someone adds a term in the editor between the third save and the fourth.
    if (++saves === 4) store.addTerm({ scheme: 'iasp', label: 'meanwhile' });
    return editTerm(id, input);
  };
  const stopped = await run('--save');
  assert.equal(stopped.code, 1, stopped.out);
  assert.match(stopped.out, /Stopped after \d+ of \d+ changes/);
  assert.equal(saves, 4);
  const [undo] = await undoFiles();
  const undone = await run('--undo', undo, '--save');
  assert.equal(undone.code, 0, undone.out);
  const restored = JSON.parse(content());
  restored[1] = restored[1].filter((term: { label: string }) => term.label !== 'meanwhile');
  assert.equal(JSON.stringify(restored), original);
});

test('IASP review edits: a read-only server previews but is never written to', async t => {
  const { store, run, undoFiles } = await start(t, { publicOnly: true });
  const version = store.version;
  assert.equal((await run()).code, 0);
  const refused = await run('--save');
  assert.equal(refused.code, 1);
  assert.match(refused.out, /read-only from here, so nothing was saved/);
  assert.equal(store.version, version);
  assert.deepEqual(await undoFiles(), []);
});
