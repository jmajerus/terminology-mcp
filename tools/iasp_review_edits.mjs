#!/usr/bin/env node
// Makes the vocabulary edits that settle IASP's December 2026 review, in the running server's `iasp` scheme:
// scope notes, class names, links to other vocabularies, the note-variants collection and the scheme description.
//
//   node tools/iasp_review_edits.mjs                      print each change, current value then new value; saves nothing
//   node tools/iasp_review_edits.mjs --save               print them, then make them
//   node tools/iasp_review_edits.mjs --undo <file>        print what putting back a saved run would change
//   node tools/iasp_review_edits.mjs --undo <file> --save put it back
//
// --server <url> picks the server; it defaults to TERMINOLOGY_URL, else the LAN deployment, as in export_skos.mjs.
// --save writes an undo file with the previous values first, in data/ (ignored by Git) unless --undo-dir names another place.
//
// Every value is read and checked before anything is saved. An edit already made is skipped, so running this again is
// harmless. A text that is neither the one the review read nor its replacement stops the run with nothing saved.
// Each save carries the version just read, so a change made meanwhile in the editor stops the run too.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const SCHEME = 'iasp';
const REASON = 'IASP review, December 2026';
const AMO = 'http://purl.org/spar/amo/', DEO = 'http://purl.org/spar/deo/', DOCO = 'http://purl.org/spar/doco/';

// An edit names its target and one operation: `from`/`to` replaces a whole text, `add` and `remove` change one entry
// of a list and leave the others alone. The undo file holds the same edits reversed.
const term = (slug, field, change) => ({ target: 'term', slug, field, ...change });
const className = slug => term(slug, 'notations', { add: { value: slug, datatype: 'https://id.linkcite.org/iasp/datatypes/class-token' } });
const link = (slug, uri, match = 'closeMatch') => term(slug, 'links', { add: { uri, match } });
const note = (slug, from, to) => term(slug, 'scopeNote', { from, to });

const NAVIGATION = 'Build extension (note.navigation, teal ⇢ badge). Reader-navigation breadcrumbs and orientation guides';
const RECOMMENDED = ['Points the reader to authoritative sources the author has chosen because they lead to a genuine understanding of the subject. The author stands behind the choice; where a source comes with reservations, say so in the passage. It is a selection, not a full bibliography',
  '. For sources the reader needs, use essential-reading. For work that runs parallel to the argument, or that the author disputes, use related-work. For another place in the same work, use navigation.'];
const DESCRIPTION = 'IASP: names for what a passage of long-form nonfiction is doing — its delivery role relative to the main flow (Axis A) and the rhetorical, expository or stance-signalling work it does (Axis B). Terms compose as delivery.modifier (e.g. note.insight, sidebar.example). Informative, not normative: nothing is required and untagged text is valid.';

export const EDITS = [
  className('back-matter'),
  className('insight-major'),
  note('claim', 'Supporting assertion.',
    'An assertion the passage asks the reader to accept. The thesis is the claim the whole piece rests on. What supports a claim is evidence, not another claim.'),
  note('background', 'Contextual grounding. Example composition: sidebar.background.',
    'What the reader needs to know to understand the passage. For the frame the passage should be read in, use context.'),
  note('context', 'Build extension (note.context, warm slate ◉ badge). Contextual framing that sets the scene or establishes background.',
    'The frame the passage should be read in, such as its place in a series. For facts the reader needs in order to follow, use background. Build extension (note.context, warm slate ◉ badge).'),
  note('bridge', 'Transitional connective text. Also used as a note variant (note.bridge, lavender badge) to stitch concepts together inside a chapter or appendix. In builds a bridge maps to ARIA role complementary and accepts .pre-pagebreak / .post-pagebreak.',
    'Transitional connective text: a whole passage that carries the reader from one part of the argument to the next. For a short hand-off inside a note, use note.transition. In builds a bridge maps to ARIA role complementary and accepts .pre-pagebreak / .post-pagebreak.'),
  note('insight-major', 'Build extension (note.insight.major, badge strip). An insight given more weight than the asterism form.',
    'An insight the whole work turns on, not only the passage it sits in. Build extension (badge strip).'),
  note('navigation', `${NAVIGATION} (also supports note.orientation as an alias).`, `${NAVIGATION}.`),
  { target: 'set', slug: 'note-variants', field: 'members', remove: 'bridge' },
  { target: 'scheme', slug: SCHEME, field: 'description', from: DESCRIPTION,
    to: `${DESCRIPTION} Provisional (version 0.1): terms, class names and addresses may change until the review is complete.` },
  // The 16 links agreed in the IASP repository's alignment.md.
  link('claim', `${AMO}Claim`),
  link('qualification', `${AMO}Rebuttal`),
  link('uncertainty', `${AMO}Qualifier`),
  link('background', `${DEO}Background`),
  link('methodology', `${DEO}Methods`),
  link('part', `${DOCO}Part`),
  link('chapter', `${DOCO}Chapter`),
  link('section', `${DOCO}Section`),
  link('appendix', `${DOCO}Appendix`),
  link('footnote', `${DOCO}Footnote`),
  link('front-matter', `${DOCO}FrontMatter`),
  link('back-matter', `${DOCO}BackMatter`),
  link('sidebar', `${DOCO}TextBox`),
  link('thesis', `${AMO}Claim`, 'broadMatch'),
  link('callout', `${DOCO}TextBox`, 'broadMatch'),
  link('epigraph', `${DOCO}BlockQuotation`, 'broadMatch'),
  // The three reading terms added in December 2026.
  className('recommended-reading'),
  className('related-work'),
  className('essential-reading'),
  note('recommended-reading', `${RECOMMENDED[0]}, and the passage stands without it${RECOMMENDED[1]}`, RECOMMENDED.join('')),
];

class Stop extends Error {}
const name = edit => edit.target === 'term' ? edit.slug : edit.target === 'set' ? `${edit.slug} (collection)` : 'the scheme itself';
const fieldNames = { scopeNote: 'scope note', notations: 'class name', links: 'link', members: 'member', description: 'description' };
const show = value => typeof value === 'string' ? value : value.uri ? `${value.match} ${value.uri}` : `.${value.value}`;

function client(server) {
  return async (method, path, body) => {
    let res;
    try {
      res = await fetch(server + path, { method, signal: AbortSignal.timeout(30000),
        ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    } catch (error) { throw new Stop(`Can't reach ${server}: ${error.cause?.message ?? error.message}`); }
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { throw new Stop(`${server} didn't answer as the terminology server does (${res.status}).`); }
    if (!res.ok) throw new Stop(`The server refused ${method} ${path} (${res.status}): ${data.error}`);
    return data;
  };
}

/** The target of an edit in a state read from the server. */
function find(state, edit) {
  const found = edit.target === 'scheme' ? state.schemes.find(scheme => scheme.id === edit.slug)
    : (edit.target === 'set' ? state.sets : state.terms).find(item => item.scheme === SCHEME && item.slug === edit.slug);
  if (!found) throw new Stop(`${name(edit)}: not found in the ${SCHEME} scheme.`);
  if (found.status === 'retired') throw new Stop(`${name(edit)}: retired, so it can't be edited.`);
  return found;
}

/** What an edit still has to do: null when it is already made, else its new field value. Stops on an unexpected value. */
function next(state, edit) {
  const target = find(state, edit), current = target[edit.field];
  if ('to' in edit) {
    if (current === edit.to) return null;
    if (current !== edit.from)
      throw new Stop(`${name(edit)}: its ${fieldNames[edit.field]} isn't the text this script was written for.\n    expected: ${edit.from}\n    found:    ${current}`);
    return edit.to;
  }
  // Collection members are stored by term ID; the edits name them by slug.
  const entry = value => edit.field === 'members' ? find(state, { target: 'term', slug: value }).id : value;
  if ('add' in edit) {
    const added = entry(edit.add);
    if (current.some(value => isDeepStrictEqual(value, added))) return null;
    const clash = edit.field === 'links' && current.find(value => value.uri === added.uri);
    if (clash) throw new Stop(`${name(edit)}: already links to ${clash.uri}, as ${clash.match} instead of ${added.match}.`);
    return current.toSpliced(edit.index ?? current.length, 0, added);
  }
  const removed = entry(edit.remove);
  const kept = current.filter(value => !isDeepStrictEqual(value, removed));
  return kept.length === current.length ? null : kept;
}

/** The edit that puts back what this one changes, given the state before it. */
function reverse(state, edit) {
  const { target, slug, field } = edit;
  if ('to' in edit) return { target, slug, field, from: edit.to, to: edit.from };
  if ('add' in edit) return { target, slug, field, remove: edit.add };
  const id = field === 'members' ? find(state, { target: 'term', slug: edit.remove }).id : edit.remove;
  return { target, slug, field, add: edit.remove, index: find(state, edit)[field].findIndex(value => isDeepStrictEqual(value, id)) };
}

/** Works out every edit against one reading of the scheme, applying them in memory, and collects every problem. */
function plan(state, edits) {
  const after = structuredClone(state), todo = [], problems = [];
  for (const edit of edits) {
    try {
      const value = next(after, edit);
      if (value === null) continue;
      todo.push({ edit, undo: reverse(after, edit) });
      find(after, edit)[edit.field] = value;
    } catch (error) {
      if (!(error instanceof Stop)) throw error;
      problems.push(error.message);
    }
  }
  return { after, todo, problems };
}

function print({ edit }, number) {
  console.log(`\n${number}. ${name(edit)}: ${fieldNames[edit.field]}`);
  if ('to' in edit) console.log(`   now: ${edit.from}\n   new: ${edit.to}`);
  else console.log('add' in edit ? `   add: ${show(edit.add)}` : `   remove: ${show(edit.remove)}`);
}

/** Saves one target's edits together. Its request names the version last seen, so the server refuses it after any other change. */
async function save(call, after, edits, version, reason) {
  const edit = edits[0], item = find(after, edit), expectedVersion = version;
  if (edit.target === 'scheme')
    return (await call('PATCH', `/api/schemes/${item.id}`, { description: item.description, expectedVersion })).version;
  if (edit.target === 'set') {
    const { id, created: _created, changed: _changed, ...set } = item;
    return (await call('PATCH', `/api/sets/${id}`, { set, expectedVersion })).version;
  }
  const { label, altLabels, notations, scopeNote, status, relations, links } = item;
  return (await call('PATCH', `/api/terms/${item.id}`, { label, altLabels, notations, scopeNote, status, relations, links,
    expectedChanged: item.changed, expectedVersion, reason })).version;
}

function undoEdits(file) {
  let saved;
  try { saved = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { throw new Stop(`Can't read ${file}: ${error.message}`); }
  if (saved?.scheme !== SCHEME || !Array.isArray(saved.edits)) throw new Stop(`${file} isn't an undo file from this script.`);
  return saved.edits;
}

async function main() {
  const { values } = parseArgs({ options: { save: { type: 'boolean', default: false }, undo: { type: 'string' },
    server: { type: 'string' }, 'undo-dir': { type: 'string' } } });
  const server = (values.server ?? process.env.TERMINOLOGY_URL ?? 'http://terminology-mcp.localdomain:8000').replace(/\/+$/, '');
  const call = client(server), edits = values.undo ? undoEdits(values.undo) : EDITS;
  const read = () => call('GET', `/api/state?scheme=${SCHEME}`);
  const state = await read();
  console.log(`${server}, version ${state.version}`);

  const { after, todo, problems } = plan(state, edits);
  todo.forEach((item, index) => print(item, index + 1));
  const done = edits.length - todo.length - problems.length;
  console.log(`\n${todo.length} to change, ${done} already ${values.undo ? 'put back' : 'made'}.`);
  if (problems.length)
    throw new Stop(`Stopped, with nothing saved:\n\n${problems.map(problem => `  ${problem}`).join('\n\n')}`);
  if (!todo.length) return;
  if (!values.save) { console.log('Nothing was saved. Run the same command with --save to make these changes.'); return; }
  if (!(await call('GET', '/api/viewer')).canEdit) throw new Stop(`${server} is read-only from here, so nothing was saved.`);

  // The undo file is written first, so a run that stops partway can still be put back.
  const directory = resolve(values['undo-dir'] ?? join(dirname(dirname(fileURLToPath(import.meta.url))), 'data'));
  const undo = join(directory, `iasp-review-undo-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  mkdirSync(directory, { recursive: true });
  writeFileSync(undo, JSON.stringify({ scheme: SCHEME, version: state.version, edits: todo.map(item => item.undo).reverse() }, null, 2) + '\n', { flag: 'wx' });
  const undoHelp = `To put the previous values back:\n  node tools/iasp_review_edits.mjs --undo ${undo} --save`;

  const targets = Map.groupBy(todo.map(item => item.edit), edit => `${edit.target}:${edit.slug}`);
  let version = state.version, saved = 0;
  try {
    for (const group of targets.values()) {
      version = await save(call, after, group, version, values.undo ? `Undo: ${REASON}` : REASON);
      saved += group.length;
    }
  } catch (error) {
    if (!(error instanceof Stop)) throw error;
    throw new Stop(`${error.message}\nStopped after ${saved} of ${todo.length} changes. Run the script again to see what is left.\n${undoHelp}`);
  }
  const left = plan(await read(), edits);
  if (left.todo.length || left.problems.length)
    throw new Stop(`Saved, but reading the scheme back shows ${left.todo.length + left.problems.length} edits missing. Run the script again to see them.\n${undoHelp}`);
  console.log(`Saved and read back: ${saved} changes, now version ${version}.\n${undoHelp}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); } catch (error) {
    console.error(error instanceof Stop || error.code?.startsWith('ERR_PARSE_ARGS') ? error.message : error);
    process.exitCode = 1;
  }
}
