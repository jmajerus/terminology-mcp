import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store } from '../src/store.js';
import { planSkos, exportSkos, parseRdf } from '../src/skos.js';
import {
  buildReport, discoveryQuery, factsFrom, factsQuery, itemFrom, lookupQuery, mirrorTriples, parseTriples, qidOf, reportText,
  sameSite, wikidataConfig, wikidataLookup, type Facts, type Mirror,
} from '../src/wikidata.js';
import { linkedTerms, parsedAnswer } from '../src/wikidata-refresh.js';

const E = 'http://www.wikidata.org/entity/';
const facts = (qid: string, extra: Partial<Facts> = {}): Facts =>
  ({ qid, aliases: [], types: [], developers: [], websites: [], parents: [], roles: [], ...extra });
const mirror = (...items: Facts[]): Mirror => ({ items: new Map(items.map(item => [item.qid, item])) });

test('qidOf accepts entity IRIs and wiki page URLs, and nothing else', () => {
  assert.equal(qidOf(`${E}Q138457287`), 'Q138457287');
  assert.equal(qidOf('https://www.wikidata.org/wiki/Q95'), 'Q95');
  assert.equal(qidOf(`${E}P31`), null);
  assert.equal(qidOf(`${E}Q0`), null);
  assert.equal(qidOf('https://example.org/Q95'), null);
  assert.equal(qidOf(`${E}Q95> . <x`), null);
});

test('wikidataConfig: unset means the shared LAN Oxigraph, off turns lookups off', () => {
  assert.deepEqual(wikidataConfig({}), { baseUrl: 'http://oxigraph.localdomain:7878', graph: 'urn:wikidata:graph:mirror', timeoutMs: 3000 });
  assert.equal(wikidataConfig({ WIKIDATA_MIRROR_SPARQL: 'off' }), null);
});

test('queries refuse anything that is not an item id or a safe graph name', () => {
  assert.throws(() => factsQuery(['Q1', 'Q2 } DROP ALL {']), /Not a Wikidata item id/);
  assert.throws(() => discoveryQuery(['P31']), /Not a Wikidata item id/);
  assert.throws(() => lookupQuery('Q1', 'urn:x> } DROP ALL { <y'), /Unsafe graph/);
  assert.match(discoveryQuery(['Q95']), /wdt:P749\|wdt:P127\)\?/);
});

test('the mirror graph round-trips through N-Triples, keeping English only', () => {
  const original: Mirror = { refreshed: '2026-11-27T00:00:00.000Z', items: new Map([
    ['Q1', facts('Q1', { label: 'Claude Code', description: 'AI-based tool "made" by Anthropic', aliases: ['CC'], types: ['Q140456475'],
      developers: ['Q2'], websites: ['https://claude.com/product/claude-code'], inception: '2025-02-24T00:00:00Z', roles: ['linked'] })],
    ['Q2', facts('Q2', { label: 'Anthropic', parents: [], roles: ['developer'] })],
    ['Q3', facts('Q3', { sameAs: 'Q1', roles: ['linked'] })],
  ]) };
  const back = factsFrom(parseTriples(mirrorTriples(original)));
  assert.equal(back.refreshed, original.refreshed);
  assert.deepEqual([...back.items.values()], [...original.items.values()]);
  const french = factsFrom(parseTriples(`<${E}Q1> <http://www.w3.org/2000/01/rdf-schema#label> "Code Claude"@fr .\n`));
  assert.equal(french.items.get('Q1')!.label, undefined);
});

test('itemFrom names developers and merge targets, and says when the mirror lacks the item', () => {
  const m = mirror(facts('Q1', { label: 'Gemini', developers: ['Q30688088'] }), facts('Q30688088', { label: 'Google DeepMind' }),
    facts('Q9', { sameAs: 'Q1' }));
  assert.deepEqual(itemFrom(`${E}Q1`, 'Q1', m).developers, [{ qid: 'Q30688088', label: 'Google DeepMind' }]);
  assert.deepEqual(itemFrom(`${E}Q9`, 'Q9', m).redirectedTo, { qid: 'Q1', label: 'Gemini' });
  assert.deepEqual(itemFrom(`${E}Q7`, 'Q7', m), { uri: `${E}Q7`, found: false, qid: 'Q7' });
});

test('wikidataLookup reads the mirror graph, caches, and gives null when it cannot answer', async () => {
  const config = { baseUrl: 'http://mirror.test', graph: 'urn:wikidata:graph:mirror', timeoutMs: 1000 };
  let calls = 0;
  const answering = (async () => { calls++; return new Response(`<${E}Q1> <http://www.w3.org/2000/01/rdf-schema#label> "Claude Code"@en .\n`); }) as unknown as typeof fetch;
  const lookup = wikidataLookup(config, answering);
  assert.equal((await lookup(`${E}Q1`))?.label, 'Claude Code');
  assert.equal((await lookup('https://www.wikidata.org/wiki/Q1'))?.uri, 'https://www.wikidata.org/wiki/Q1');
  assert.equal(calls, 1);
  assert.equal(await lookup('https://example.org/x'), null);
  const failing = wikidataLookup(config, (async () => new Response('', { status: 503 })) as unknown as typeof fetch);
  assert.equal(await failing(`${E}Q1`), null);
  assert.equal(await wikidataLookup(null)(`${E}Q1`), null);
});

test('sameSite compares hosts, allowing subdomains but not sibling domains', () => {
  assert.ok(sameSite('https://www.cursor.com/', 'https://cursor.com/en'));
  assert.ok(sameSite('https://docs.anthropic.com/x', 'https://anthropic.com'));
  assert.ok(!sameSite('https://claude.ai', 'https://claude.com'));
  assert.ok(!sameSite('not a url', 'https://claude.com'));
});

test('buildReport flags merges, deletions, changes, cross-check disagreements, and new discoveries', () => {
  const previous = mirror(
    facts('Q10', { label: 'Old name', description: 'a tool', websites: ['https://a.example'], developers: ['Q2'], roles: ['linked'] }),
    facts('Q50', { label: 'Known bot', roles: ['discovered'] }));
  const next = mirror(
    facts('Q10', { label: 'New name', description: 'a tool', websites: ['https://b.example'], developers: ['Q2'], roles: ['linked'] }),
    facts('Q11', { label: 'Gemini', developers: ['Q30'], websites: ['https://gemini.google.com'], roles: ['linked'] }),
    facts('Q12', { label: 'Copilot', developers: ['Q40'], roles: ['linked'] }),
    facts('Q13', { sameAs: 'Q11', roles: ['linked'] }),
    facts('Q2', { label: 'Maker' }), facts('Q30', { label: 'Google DeepMind', parents: ['Q95'] }), facts('Q40', { label: 'GitHub', parents: [] }),
    facts('Q95', { label: 'Google' }), facts('Q100', { label: 'Microsoft' }),
    facts('Q50', { label: 'Known bot', roles: ['discovered'] }), facts('Q51', { label: 'New bot', description: 'a chatbot', roles: ['discovered'] }),
    );
  const report = buildReport(previous, next, [
    { key: 'gs:ten', label: 'Ten', qid: 'Q10', match: 'exactMatch', homepages: [], providerQids: ['Q2'] },
    { key: 'gs:gemini', label: 'Gemini', qid: 'Q11', match: 'exactMatch', homepages: ['https://deepmind.google/gemini'], providerQids: ['Q95'] },
    { key: 'gs:copilot', label: 'Copilot', qid: 'Q12', match: 'exactMatch', homepages: [], providerQids: ['Q100'] },
    { key: 'gs:merged', label: 'Merged', qid: 'Q13', match: 'exactMatch', homepages: [] },
    { key: 'gs:gone', label: 'Gone', qid: 'Q14', match: 'closeMatch', homepages: [] },
  ]);
  const kinds = report.findings.map(finding => `${finding.term}:${finding.kind}`).sort();
  assert.deepEqual(kinds, ['gs:copilot:developer-mismatch', 'gs:gemini:website-mismatch', 'gs:gone:missing', 'gs:merged:redirected',
    'gs:ten:label', 'gs:ten:website']);
  // Gemini's developer is a subsidiary of Google, so the developer check passes for it.
  assert.ok(!kinds.includes('gs:gemini:developer-mismatch'));
  assert.deepEqual(report.candidates.map(candidate => [candidate.qid, candidate.isNew]), [['Q51', true], ['Q50', false]]);
  const text = reportText(report, '2026-11-27T00:00:00Z', false);
  assert.match(text, /dry run/); assert.match(text, /New bot \(Q51\): a chatbot/); assert.doesNotMatch(text, /Known bot/);
});

test('linkedTerms finds Wikidata links, providers to discover from, and each system\'s provider', () => {
  const link = (qid: string, match = 'exactMatch') => ({ uri: `${E}${qid}`, match });
  const terms = [
    { id: 'a', scheme: 'generative-systems', slug: 'anthropic', label: 'Anthropic', status: 'active', depth: 0, broader: [], links: [link('Q116758847')] },
    { id: 'b', scheme: 'generative-systems', slug: 'claude-code', label: 'Claude Code', status: 'active', depth: 1, broader: ['a'],
      links: [link('Q138457287'), { uri: 'https://claude.com/product/claude-code', match: 'homepage' }] },
    { id: 'c', scheme: 'generative-systems', slug: 'old', label: 'Old', status: 'retired', depth: 1, broader: ['a'], links: [link('Q1')] },
    { id: 'd', scheme: 'human-work', slug: 'x', label: 'X', status: 'active', depth: 0, broader: [], links: [link('Q2', 'relatedMatch')] },
  ];
  const { linked, providers } = linkedTerms(terms, ['generative-systems']);
  assert.deepEqual(providers, ['Q116758847']);
  assert.deepEqual(linked.map(term => term.key), ['generative-systems:anthropic', 'generative-systems:claude-code', 'human-work:x']);
  assert.deepEqual(linked[1], { key: 'generative-systems:claude-code', label: 'Claude Code', qid: 'Q138457287', match: 'exactMatch',
    homepages: ['https://claude.com/product/claude-code'], providerQids: ['Q116758847'] });
  assert.equal(linked[2].providerQids, undefined);
});

test('homepage and seeAlso links export as foaf:homepage and rdfs:seeAlso and import back', async t => {
  const turtle = readFileSync(new URL('./fixtures/research.ttl', import.meta.url), 'utf8');
  const request = { format: 'turtle' as const, sourceScheme: 'https://example.org/scheme', schemeId: 'research', hierarchy: 'tree' as const, language: 'en' };
  const store = new Store(':memory:'); t.after(() => store.close());
  store.importScheme(planSkos(store, turtle, request).plan, 0);
  const child = store.lookup('https://example.org/child');
  const pages = [{ uri: 'https://example.org/home', match: 'homepage' as const }, { uri: 'https://www.npmjs.com/package/x', match: 'seeAlso' as const }];
  store.editTerm(child.id, { label: child.label, altLabels: child.altLabels, notations: child.notations, scopeNote: child.scopeNote,
    status: child.status, relations: child.relations, links: [...child.links, ...pages], expectedChanged: child.changed });
  const output = await exportSkos(store, 'research');
  const rdf = parseRdf(output);
  assert.equal(rdf.countQuads(child.sourceUri!, 'http://xmlns.com/foaf/0.1/homepage', 'https://example.org/home', null), 1);
  assert.equal(rdf.countQuads(child.sourceUri!, 'http://www.w3.org/2000/01/rdf-schema#seeAlso', 'https://www.npmjs.com/package/x', null), 1);
  const copy = new Store(':memory:'); t.after(() => copy.close());
  const { plan, warnings } = planSkos(copy, output, { ...request, schemeId: 'copy' });
  assert.ok(!warnings.some(warning => /homepage|seeAlso/.test(warning)));
  copy.importScheme(plan, 0);
  assert.deepEqual(copy.lookup(child.sourceUri!).links.filter(link => ['homepage', 'seeAlso'].includes(link.match)), pages);
});

test('proposals still take only SKOS mappings as their source match', async t => {
  const { proposeTermSchema } = await import('../src/model.js');
  assert.throws(() => proposeTermSchema.parse({ scheme: 'x', label: 'Y', match: 'homepage' }));
  t.diagnostic('homepage is a link kind, not a way to match a source concept');
});

test('OWL imports keep homepage and seeAlso links', t => {
  const turtle = `@prefix owl: <http://www.w3.org/2002/07/owl#>. @prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#>.
    @prefix foaf: <http://xmlns.com/foaf/0.1/>. @prefix x: <https://example.org/ns/>.
    x:A a owl:Class; rdfs:label "A"; foaf:homepage <https://a.example/>; rdfs:seeAlso <https://github.com/a/a>.`;
  const store = new Store(':memory:'); t.after(() => store.close());
  const { plan, warnings } = planSkos(store, turtle, { format: 'turtle', sourceScheme: 'https://example.org/ns/', schemeId: 'ns',
    hierarchy: 'auto', language: 'en' });
  assert.ok(!warnings.some(warning => /homepage|seeAlso/.test(warning)));
  store.importScheme(plan, 0);
  assert.deepEqual(store.lookup('https://example.org/ns/A').links, [
    { uri: 'https://a.example/', match: 'homepage' }, { uri: 'https://github.com/a/a', match: 'seeAlso' }]);
});

test('linkedTerms takes every Wikidata link on active terms, and none from provisional ones', () => {
  const link = (qid: string, match = 'exactMatch') => ({ uri: `${E}${qid}`, match });
  const terms = [
    { id: 'p', scheme: 'gs', slug: 'maker', label: 'Maker', status: 'active', depth: 0, broader: [], links: [link('Q1'), link('Q2', 'closeMatch')] },
    { id: 's', scheme: 'gs', slug: 'tool', label: 'Tool', status: 'active', depth: 1, broader: ['p'], links: [link('Q10'), link('Q11', 'relatedMatch'), link('Q10', 'closeMatch')] },
    { id: 'q', scheme: 'gs', slug: 'maybe', label: 'Maybe', status: 'provisional', depth: 0, broader: [], links: [link('Q99')] },
    { id: 'r', scheme: 'gs', slug: 'under', label: 'Under', status: 'active', depth: 1, broader: ['q'], links: [link('Q20')] },
  ];
  const { linked, providers } = linkedTerms(terms, ['gs']);
  assert.deepEqual(providers, ['Q1', 'Q2']);
  assert.deepEqual(linked.map(term => `${term.key}=${term.qid}`), ['gs:maker=Q1', 'gs:maker=Q2', 'gs:tool=Q10', 'gs:tool=Q11', 'gs:under=Q20']);
  assert.deepEqual(linked[2].providerQids, ['Q1', 'Q2']);
  // A provisional provider is no provider yet.
  assert.equal(linked[4].providerQids, undefined);
});

test('the developer check passes when any of the provider\'s items made it', () => {
  const next = mirror(facts('Q10', { label: 'Tool', developers: ['Q2'], roles: ['linked'] }), facts('Q2', { label: 'Maker Inc.' }));
  const report = buildReport(mirror(), next, [{ key: 'gs:tool', label: 'Tool', qid: 'Q10', match: 'exactMatch', homepages: [], providerQids: ['Q1', 'Q2'] }]);
  assert.deepEqual(report.findings, []);
});

test('linkedTerms keeps an item\'s strongest mapping, whatever order the links are in', () => {
  const terms = [{ id: 'p', scheme: 'gs', slug: 'maker', label: 'Maker', status: 'active', depth: 0, broader: [],
    links: [{ uri: `${E}Q1`, match: 'relatedMatch' }, { uri: `${E}Q1`, match: 'exactMatch' }] }];
  const { linked, providers } = linkedTerms(terms, ['gs']);
  assert.deepEqual(providers, ['Q1']);
  assert.deepEqual(linked.map(term => [term.qid, term.match]), [['Q1', 'exactMatch']]);
});

test('a language-neutral (mul) label stands in when there is no English one, and an English label wins', () => {
  const L = 'http://www.w3.org/2000/01/rdf-schema#label', A = 'http://www.w3.org/2004/02/skos/core#altLabel';
  const neutral = factsFrom(parseTriples(`<${E}Q1> <${L}> "DeepSeek Harness"@mul .\n<${E}Q1> <${A}> "DSH"@mul .\n`)).items.get('Q1')!;
  assert.equal(neutral.label, 'DeepSeek Harness'); assert.equal(neutral.labelLanguage, 'mul'); assert.deepEqual(neutral.aliases, ['DSH']);
  for (const order of [[`"Neutral"@mul`, `"English"@en`], [`"English"@en`, `"Neutral"@mul`]]) {
    const both = factsFrom(parseTriples(order.map(o => `<${E}Q2> <${L}> ${o} .`).join('\n') + '\n')).items.get('Q2')!;
    assert.equal(both.label, 'English'); assert.equal(both.labelLanguage, undefined);
  }
  // The mirror keeps the label's language, so it reads back the same.
  const back = factsFrom(parseTriples(mirrorTriples({ items: new Map([['Q1', neutral]]) }))).items.get('Q1')!;
  assert.deepEqual(back, neutral);
  assert.match(factsQuery(['Q1']), /IN \("en", "mul"\)/);
});

test('parseTriples decodes the surrogate-pair escapes Wikidata sends for emoji', () => {
  const L = 'http://www.w3.org/2000/01/rdf-schema#label';
  const quads = parseTriples(`<${E}Q1> <${L}> "\\uD83C\\uDF0C"@mul .\n<${E}Q2> <${L}> "a\\uD83Cb"@en .\n`);
  assert.equal(quads[0].object.value, '🌌');
  assert.equal(quads[1].object.value, 'a�b');
  // An escaped backslash is text, not the start of an escape: this label reads 🌌 literally.
  assert.equal(parseTriples(`<${E}Q3> <${L}> "\\\\uD83C\\\\uDF0C"@en .\n`)[0].object.value, '\\uD83C\\uDF0C');
  // An escaped backslash just before a real pair keeps both.
  assert.equal(parseTriples(`<${E}Q4> <${L}> "\\\\\\uD83C\\uDF0C"@en .\n`)[0].object.value, '\\🌌');
  const emoji = factsFrom(quads).items.get('Q1')!;
  assert.deepEqual(factsFrom(parseTriples(mirrorTriples({ items: new Map([['Q1', emoji]]) }))).items.get('Q1'), emoji);
});

test('parsedAnswer fetches again when an answer is cut off, and gives up after the last try', async () => {
  const answers = ['<http://www.wikidata.org/entity/Q1> <http://www.w3.org/2004/02/skos/core#a', `<${E}Q1> <http://www.w3.org/2000/01/rdf-schema#label> "Whole"@en .\n`];
  const waits: number[] = [];
  const result = await parsedAnswer(async () => answers.shift()!, text => factsFrom(parseTriples(text)), 3, async attempt => { waits.push(attempt); });
  assert.equal(result.items.get('Q1')!.label, 'Whole');
  assert.deepEqual(waits, [1]);
  let fetches = 0;
  await assert.rejects(parsedAnswer(async () => { fetches++; return '{"cut'; }, JSON.parse, 3, async () => {}), /could not be read after 3 tries/);
  assert.equal(fetches, 3);
});
