import { viewer, lockForm } from './viewer.js';

const $ = selector => document.querySelector(selector);
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
let state = { schemes: [], terms: [], version: 0, demo: false };
let changes = [];
let subscribers = [];
let schemeId = new URLSearchParams(location.search).get('scheme') ?? '';
let selectedId = location.hash.slice(1);
let dirty = false;
let saving = false;
let draftRelations = [];
let expanded = new Set();
let allExpanded = true;
let linksOpen = new Set();
let unplacedOpen = true;
let createMode = null;
let createSource = null;
let parentId = null;
let confirmResolve;
let noticeTimer;
let collectionInfoGeneration = 0;

async function api(path, options = {}) {
  const response = await fetch(`/api/${path}`, {
    ...options, headers: { 'Content-Type': 'application/json', ...options.headers },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Request failed.');
  return data;
}
function notice(message, error = false) {
  clearTimeout(noticeTimer);
  $('#notice').textContent = message;
  $('#notice').classList.toggle('error', error);
  $('#notice').hidden = false;
  if (!error) noticeTimer = setTimeout(() => { $('#notice').hidden = true; }, 6000);
}
function allowLeave() { return !saving && (!dirty || window.confirm('Discard your unsaved changes?')); }
function markDirty() {
  dirty = true;
  const status = $('#save-state');
  if (status) { status.textContent = 'Unsaved changes'; status.classList.add('dirty-tag'); }
  if ($('#save-term')) $('#save-term').disabled = saving;
  if ($('#discard')) $('#discard').disabled = saving;
}
function resetDirty() { dirty = false; }
function current() { return state.terms.find(term => term.id === selectedId); }
function byId(id) { return state.terms.find(term => term.id === id); }
function scheme() { return state.schemes.find(item => item.id === schemeId); }
function termOptions(terms, selected = '') {
  return terms.map(term => `<option value="${escape(term.id)}" ${term.id === selected ? 'selected' : ''}>${escape(term.label)} · ${escape(term.scheme)}</option>`).join('');
}

async function refresh(preferredId) {
  const [nextState, nextChanges, nextSubscribers] = await Promise.all([api('state'), api('changes'),
    viewer.canEdit ? api('subscribers') : { subscribers: [] }]);
  state = nextState;
  changes = nextChanges.changes;
  subscribers = nextSubscribers.subscribers;
  if (preferredId) selectedId = preferredId;
  const selected = current();
  if (selected) schemeId = selected.scheme;
  if (!state.schemes.some(item => item.id === schemeId)) schemeId = state.schemes[0]?.id ?? '';
  if (!selected || selected.scheme !== schemeId) selectedId = state.terms.find(term => term.scheme === schemeId)?.id ?? '';
  $('#version').textContent = `#${state.version}`;
  $('#demo-badge').hidden = !state.demo;
  $('#scheme').innerHTML = state.schemes.map(item => `<option value="${escape(item.id)}">${escape(item.label)}</option>`).join('');
  $('#scheme').value = schemeId;
  $('#scheme').disabled = !state.schemes.length;
  $('#new-root').disabled = !schemeId;
  $('#export-scheme').hidden = !schemeId;
  $('#export-scheme').href = `/api/schemes/${encodeURIComponent(schemeId)}/skos`;
  resetDirty();
  renderTree(); renderDetail(); renderChanges(); renderSubscribers();
}
function ago(time) {
  const minutes = Math.round((Date.now() - new Date(time)) / 60000);
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min ago` : minutes < 2880 ? `${Math.round(minutes / 60)} h ago` : new Date(time).toLocaleDateString();
}
function pendingFor(id) { return subscribers.filter(item => item.pendingTerms.includes(id)).map(item => item.label); }
function renderSubscribers() {
  $('#subscribers').hidden = !subscribers.length;
  $('#subscribers').innerHTML = `<h3 class="eyebrow">Subscribers</h3>` + subscribers.map(item => `<div class="subscriber ${item.blocked ? 'held' : ''}">
    <div><strong>${escape(item.label)}</strong> · through #${item.through} · ${item.pending ? `${item.pending} pending${item.pendingBreaking ? ` (${item.pendingBreaking} breaking)` : ''}` : 'up to date'}</div>
    ${item.blocked ? `<div class="subscriber-hold"><button type="button" class="text-button" data-revision="${item.blocked.at}">Held at #${item.blocked.at}</button>${item.blocked.code ? ` · ${escape(item.blocked.code)}` : ''}${item.blocked.reason ? `: ${escape(item.blocked.reason)}` : ''}</div>` : ''}
    <span class="help">${escape(item.schemes.join(', ') || 'all schemes')} · last report ${escape(ago(item.lastSeen))}</span></div>`).join('');
  const open = state.terms.filter(term => term.scheme === schemeId && term.status === 'provisional' && term.proposal);
  $('#proposals').hidden = !open.length;
  $('#proposals').innerHTML = `<h3 class="eyebrow">Open proposals · ${open.length}</h3>` + open.map(term => `<div class="proposal-row"><button type="button" class="relation-pick" data-pick="${escape(term.id)}">${escape(term.label)}</button><span class="help">${escape(term.proposal.proposer)} · #${term.created}</span></div>`).join('');
}

function renderTree() {
  const terms = state.terms.filter(term => term.scheme === schemeId);
  const termMap = new Map(terms.map(term => [term.id, term]));
  const childMap = new Map();
  for (const term of terms) for (const parent of term.broader) {
    if (!childMap.has(parent)) childMap.set(parent, []);
    childMap.get(parent).push(term);
  }
  $('#scheme-settings').hidden = !schemeId;
  $('#scheme-kind').textContent = scheme()?.hierarchy === 'graph' ? scheme().outline === 'list' ? 'CONCEPT GRAPH · A–Z' : 'CONCEPT GRAPH' : scheme()?.hierarchy === 'poly' ? 'POLYHIERARCHY' : schemeId ? 'TREE SCHEME' : 'NO SCHEMES';
  if (scheme()?.underConstruction) $('#scheme-kind').textContent += ' · UNDER CONSTRUCTION';
  if (scheme()?.published) $('#scheme-kind').textContent += ' · PUBLISHED';
  $('#scheme-notations').innerHTML = (scheme()?.notations ?? []).map(notation => `<span class="alias" title="${escape(notation.datatype)}">${escape(notation.value)}</span>`).join('');
  $('#term-count').textContent = `${terms.length} ${terms.length === 1 ? 'term' : 'terms'}`;
  const query = $('#search').value.trim().toLocaleLowerCase();
  const matches = terms.filter(term => [term.id, term.label, term.scopeNote, ...term.altLabels, ...term.aliases,
    ...(term.notations ?? []).map(notation => notation.value)]
    .some(value => value.toLocaleLowerCase().includes(query)));
  $('#new-root').textContent = scheme()?.hierarchy === 'graph' ? '+ Concept' : '+ Top-level term';
  $('#graph-view').href = `/graph?scheme=${encodeURIComponent(schemeId)}#${encodeURIComponent(selectedId)}`;
  const graph = scheme()?.hierarchy === 'graph';
  // A graph scheme can opt out of the outline: its concepts are listed A–Z, with no hierarchy drawn.
  const list = graph && scheme().outline === 'list';
  // Related and opposite links, read from both ends, within this scheme. A pair can be both related and
  // opposite, so each term keeps one entry per target and type.
  const links = new Map();
  for (const term of terms) for (const relation of term.relations ?? []) {
    if (!termMap.has(relation.target) || relation.target === term.id) continue;
    for (const [from, to] of [[term.id, relation.target], [relation.target, term.id]]) {
      if (!links.has(from)) links.set(from, new Map());
      links.get(from).set(`${relation.type} ${to}`, { to, type: relation.type });
    }
  }
  renderShape(terms, termMap, childMap, links);
  const visible = new Set(matches.map(term => term.id));
  if (query) {
    const addParents = id => { for (const parent of termMap.get(id)?.broader ?? []) { if (!visible.has(parent)) { visible.add(parent); addParents(parent); } } };
    matches.forEach(term => addParents(term.id));
  }
  const rows = [];
  const seen = new Set();
  let limited = false;
  const full = () => { if (rows.length < 5000) return false; limited = true; return true; };
  const selected = term => `${term.id === selectedId ? 'selected' : ''} ${term.status === 'retired' ? 'retired' : ''}`;
  const pick = term => `<button type="button" class="tree-pick" data-pick="${escape(term.id)}" ${term.id === selectedId ? 'aria-current="true"' : ''}>${escape(term.label)}</button>`;
  const status = term => `<span class="status-dot ${escape(term.status)}" title="${escape(term.status)}"><span class="sr-only">${escape(term.status)}</span></span>`;
  const linksButton = term => {
    const count = links.get(term.id)?.size ?? 0;
    if (!count) return '';
    const open = linksOpen.has(term.id);
    return `<button type="button" class="tree-links" data-links="${escape(term.id)}" aria-expanded="${open}" aria-label="${open ? 'Hide' : 'Show'} ${count} related or opposite ${count === 1 ? 'term' : 'terms'} of ${escape(term.label)}" title="Related and opposite terms: associations, shown beside the hierarchy, not in it">↔ ${count}</button>`;
  };
  // Related and opposite terms, opened by hand. Each is a link, not a narrower term; one already open
  // above it in this branch is shown once more as ↺ and goes no further, so a cycle ends there.
  const walkLinks = (term, level, path) => {
    for (const { to: id, type } of links.get(term.id)?.values() ?? []) {
      if (full()) return;
      const other = termMap.get(id), cycle = path.has(id);
      const kind = type === 'opposite' ? 'Opposite' : 'Related';
      rows.push(`<div class="tree-item link-item ${selected(other)}" style="padding-left:${7 + level * 16}px" data-link-kind="${escape(type)}">
        <span class="tree-glyph" title="${cycle ? 'Already open above in this branch, so not opened again' : `${kind} to ${escape(term.label)}: an association, not a narrower term`}">${cycle ? '↺' : type === 'opposite' ? '≠' : '↔'}</span>
        <span class="sr-only">${cycle ? 'cycle,' : `${kind.toLowerCase()} term,`}</span>${pick(other)}${cycle ? '' : linksButton(other)}${status(other)}</div>`);
      if (!cycle && linksOpen.has(id)) walkLinks(other, level + 1, new Set([...path, id]));
    }
  };
  const walk = (term, level, path = new Set()) => {
    if (query && !visible.has(term.id)) return;
    if (full()) return;
    const shared = seen.has(term.id);
    seen.add(term.id);
    const children = list ? [] : childMap.get(term.id) ?? [];
    const open = !!query || allExpanded || expanded.has(term.id);
    const parents = !list && term.broader.length > 1 && !shared ? term.broader.map(id => termMap.get(id)?.label).filter(Boolean) : [];
    rows.push(`<div class="tree-item ${selected(term)}" style="padding-left:${7 + level * 16}px">
      <button type="button" class="tree-toggle" data-toggle="${escape(term.id)}" aria-label="${open ? 'Collapse' : 'Expand'} ${escape(term.label)}" ${children.length && !shared ? `aria-expanded="${open}"` : 'disabled'}>${shared ? '↗' : children.length ? open ? '▾' : '▸' : '·'}</button>
      ${pick(term)}
      ${pendingFor(term.id).length ? `<span class="pending-mark" title="Not yet applied by ${escape(pendingFor(term.id).join(', '))}">pending</span>` : ''}
      ${parents.length ? `<span class="tree-badge" data-multi-parent title="${parents.length} broader terms (${escape(parents.join(', '))}). Its narrower terms are shown here, at its first place in the outline; elsewhere it appears as shared.">⑃<span class="sr-only"> ${parents.length} broader terms</span></span>` : ''}
      ${shared ? '<span class="help" data-shared-reference title="Shared concept; its children appear at its first occurrence">shared</span>' : ''}
      ${linksButton(term)}
      ${status(term)}</div>`);
    // A shared occurrence leaves its narrower terms to the first one, but its links open here as everywhere.
    const inner = new Set([...path, term.id]);
    if (open && !shared) children.forEach(child => walk(child, level + 1, inner));
    if (linksOpen.has(term.id)) walkLinks(term, level + 1, inner);
  };
  // In a concept graph, a concept with no broader or narrower term has no place in the hierarchy:
  // it is listed apart, not as a top-level term.
  const unplaced = term => graph && !term.broader.length && !childMap.has(term.id);
  if (list) [...matches].sort((a, b) => a.label.localeCompare(b.label)).forEach(term => walk(term, 0));
  else terms.filter(term => !term.broader.length && !unplaced(term)).forEach(term => walk(term, 0));
  const loose = list ? [] : terms.filter(term => unplaced(term) && (!query || visible.has(term.id)));
  if (loose.length && !full()) {
    rows.push(`<div class="tree-group" data-unplaced-group><button type="button" class="tree-toggle" data-unplaced aria-expanded="${unplacedOpen}" aria-label="${unplacedOpen ? 'Collapse' : 'Expand'} unplaced concepts">${unplacedOpen ? '▾' : '▸'}</button>
      <span title="Concepts with no broader or narrower term: their place is in the network of related terms, not in the hierarchy">○ Unplaced · ${loose.length}</span></div>`);
    if (unplacedOpen) loose.forEach(term => walk(term, 0));
  }
  $('#tree').innerHTML = rows.join('') || `<p class="tree-empty">${query ? 'No terms match your search.' : schemeId ? graph ? 'No concepts. Create or import a graph.' : 'A blank page for your vocabulary. Add your first top-level term below.' : 'Create a scheme to start organizing terms.'}</p>`;
  if (limited) $('#tree').insertAdjacentHTML('beforeend', '<p class="tree-empty">Showing the first 5,000 outline rows. Filter terms to narrow the view.</p>');
}
// The shape of the scheme's data, whatever hierarchy it was declared with: ⑂ a tree, ⑃ a polyhierarchy
// (some terms have several broader terms), ⁂ links between related or opposite terms, ○ concepts outside
// any hierarchy. Retired terms are left out.
function renderShape(terms, termMap, childMap, links) {
  const live = terms.filter(term => term.status !== 'retired'), ids = new Set(live.map(term => term.id));
  const broader = live.flatMap(term => term.broader.filter(id => ids.has(id)));
  const multi = live.filter(term => term.broader.filter(id => ids.has(id)).length > 1).length;
  const pairs = { related: 0, opposite: 0 };
  for (const [from, targets] of links) if (ids.has(from)) for (const { to, type } of targets.values()) if (ids.has(to) && from < to) pairs[type]++;
  const pairCount = pairs.related + pairs.opposite;
  const hasChildren = new Set(broader);
  const unplaced = scheme()?.hierarchy === 'graph' ? live.filter(term => !term.broader.some(id => ids.has(id)) && !hasChildren.has(term.id)).length : 0;
  const parts = [];
  if (broader.length) parts.push(multi ? `⑃ polyhierarchy · ${multi} multi-parent` : '⑂ tree');
  if (pairCount) parts.push(`⁂ ${pairCount} ${pairCount === 1 ? 'link' : 'links'}`);
  if (unplaced) parts.push(`○ ${unplaced} unplaced`);
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  $('#scheme-shape').textContent = live.length ? parts.join(' · ') || '· flat list' : '';
  $('#scheme-shape').title = live.length ? `Shape of the data: ${plural(live.length, 'active term')}; ${plural(broader.length, 'broader link')}`
    + `${multi ? `, ${plural(multi, 'term')} with several broader terms` : ''}; ${plural(pairs.related, 'related pair')}, ${plural(pairs.opposite, 'opposite pair')}`
    + `${unplaced ? `; ${plural(unplaced, 'concept')} with no broader or narrower term` : ''}.` : '';
}
function crumbs(term) {
  if (scheme()?.hierarchy === 'graph') return escape(scheme()?.label);
  const labels = [];
  let node = term;
  while (node.broader.length) { node = byId(node.broader[0]); if (!node) break; labels.unshift(node.label); }
  return [scheme()?.label ?? '', ...labels].map(escape).join('<span>/</span>');
}
function renderDetail() {
  const collectionToken = ++collectionInfoGeneration;
  const term = current();
  if (!term) {
    $('#detail').innerHTML = `<div class="empty"><span class="empty-symbol">t.</span><h1>${schemeId ? 'Make room for an idea' : 'Your vocabulary starts here'}</h1><p>${escape(scheme()?.description || 'Create a scheme to give your terms a home.')}</p><button class="button primary" id="empty-create" data-write>${schemeId ? (scheme()?.hierarchy === 'graph' ? '+ Add a concept' : '+ Add a top-level term') : '+ Create a scheme'}</button></div>`;
    $('#empty-create').onclick = () => openCreate(schemeId ? 'term' : 'scheme');
    return;
  }
  history.replaceState(null, '', `#${encodeURIComponent(term.id)}`);
  draftRelations = structuredClone(term.relations);
  $('#detail').innerHTML = `
    <div class="term-heading"><div class="breadcrumbs">${crumbs(term)}</div>
      <div class="title-line"><h1>${escape(term.label)}</h1><span class="status-pill ${escape(term.status)}">${escape(term.status)}</span></div>
      <div class="term-id">${escape(term.id)} · slug <code>${escape(term.slug)}</code>${term.formerSlugs?.length ? ` (formerly ${term.formerSlugs.map(escape).join(', ')})` : ''}<br>${term.path ? escape(term.path) : scheme()?.hierarchy === 'graph' ? 'Concept graph' : `${term.broader.length} broader terms · depth ${term.depth}`} · created #${term.created} · changed #${term.changed}</div>
      <div class="term-actions"><button type="button" class="button small" id="new-child" data-write>+ Narrower term</button><button type="button" class="button small" id="show-history">View history ↗</button><span class="usage-note">Subscriber usage unknown</span></div>
      ${term.proposal ? `<div class="proposal-banner">Proposed by <strong>${escape(term.proposal.proposer)}</strong> at #${term.created}${term.proposal.evidence ? ` · <code>${escape(JSON.stringify(term.proposal.evidence))}</code>` : ''}${term.status === 'provisional' ? '<br>Confirm it to make it active, or use Merge into… or Retire… below. <button type="button" class="button small primary" id="confirm-proposal" data-write>Confirm</button>' : ''}</div>` : ''}
      ${term.status === 'retired' ? `<div class="retirement-banner">This term is retired. ${term.replacedBy.length ? 'Replaced by: ' + term.replacedBy.map(id => `<button type="button" class="text-button" data-pick="${escape(id)}">${escape(byId(id)?.label)}</button>`).join(', ') : 'No replacement specified.'} Old IDs and aliases still resolve here.</div>` : `<div class="term-actions breaking-actions" data-write>${['move', 'merge', 'split', 'retire', 'slug'].map(kind => `<button type="button" class="button small" data-operation="${kind}">${kind === 'slug' ? 'Change slug' : kind[0].toUpperCase() + kind.slice(1)}…</button>`).join('')}</div>`}
    </div>
    ${connectionPanel(term)}<form id="term-form" class="term-body">
      <label class="field"><span class="field-label">Preferred label</span><input id="label" name="label" value="${escape(term.label)}" required maxlength="200"><span class="help">Renames keep the stable ID and all previous path aliases.</span></label>
      <label class="field"><span class="field-label">Scope note</span><textarea id="scope-note" name="scopeNote" rows="4" maxlength="20000" placeholder="What belongs here, and what goes elsewhere.">${escape(term.scopeNote)}</textarea><span class="help">Describe the concept’s boundaries. Scope note edits apply immediately.</span></label>
      <div class="field"><span class="field-label">Notations <button type="button" class="text-button" id="add-notation" data-write>+ Notation</button></span><div id="notations" class="relations-list"></div><p class="help">Codes in a classification system. Exact text and datatype are preserved, including leading zeros.</p></div>
      <div class="two-columns"><label class="field"><span class="field-label">Alternative labels</span><textarea id="alt-labels" name="altLabels" rows="3" placeholder="One alternative label per line">${escape(term.altLabels.join('\n'))}</textarea><span class="help">Other names that help you find this term.</span></label>
      <label class="field"><span class="field-label">Status</span><select id="term-status" name="status"><option value="provisional" ${term.status === 'provisional' ? 'selected' : ''}>Provisional</option><option value="active" ${term.status === 'active' ? 'selected' : ''}>Active</option></select><span class="help">Provisional terms leave space for ideas still taking shape.</span></label></div>
      ${term.broader.length ? `<div class="field"><span class="field-label">Broader terms</span><div class="alias-list">${term.broader.map(id => `<button type="button" class="button small" data-pick="${escape(id)}">${escape(byId(id)?.label)}</button>`).join('')}</div></div>` : ''}
      <div class="section-line field"><span class="field-label">Relations</span><div id="relations" class="relations-list"></div>
        <div class="relation-add" data-write><select id="relation-type" aria-label="Relation type"><option value="related">Related</option><option value="opposite">Opposite</option></select><select id="relation-target" class="target" aria-label="Related term" data-find="a related term"></select><button type="button" class="button small" id="add-relation">+ Link</button></div>
        <p class="help">Related connects terms across schemes. Opposite stays within this scheme.</p>
      </div>
      <div class="section-line field"><span class="field-label">External references <span><button type="button" class="text-button" id="add-term-match" data-write>+ Term</button><button type="button" class="text-button" id="add-wordnet" data-write>+ WordNet</button><button type="button" class="text-button" id="add-puzzle" data-write>+ Puzzle</button><button type="button" class="text-button" id="add-link" data-write>+ Reference</button></span></span><div id="links" class="relations-list"></div><div id="incoming-links" class="relations-list"></div><p class="help">Link to an equivalent or closely matching concept in another vocabulary, or in another scheme here with + Term.</p></div>
      <div class="section-line field"><span class="field-label">Aliases</span><div class="alias-list">${term.aliases.map(alias => `<span class="alias">${escape(alias)}</span>`).join('') || '<span class="help">No aliases yet.</span>'}</div><p class="help">Historical names continue to resolve to this term.</p></div>
      ${collectionPanel(term)}<label class="field" data-write><span class="field-label">Change note <span class="help">optional</span></span><input id="reason" name="reason" maxlength="2000" placeholder="Why are you making this change?"></label>
      <p id="save-error" class="form-error" role="alert"></p>
      <div class="save-bar" data-write><span id="save-state" class="save-state">Saved at #${term.changed}</span><div class="save-buttons"><button type="button" class="button" id="discard" disabled>Discard</button><button type="submit" class="button primary" id="save-term" disabled>Save changes</button></div></div>
    </form>`;
  renderRelations();
  loadCalculatedCollections(term, collectionToken);
  updateRelationTargets(); addFindButtons($('#detail'));
  term.links.forEach(link => addLink(link, false));
  renderIncomingLinks(term);
  (term.notations ?? []).forEach(notation => addNotation(notation, false));
  $('#add-notation').onclick = () => { if (document.querySelectorAll('.notation-row').length < 100) addNotation({ value: '', datatype: 'http://www.w3.org/2001/XMLSchema#string' }); };
  $('#term-form').addEventListener('input', markDirty);
  $('#term-form').addEventListener('change', markDirty);
  $('#term-form').addEventListener('submit', saveTerm);
  $('#new-child').onclick = () => openCreate('term', term.id);
  if (scheme()?.maxDepth !== undefined && term.depth >= scheme().maxDepth) {
    $('#new-child').disabled = true;
    $('#new-child').title = `${scheme().label} allows terms only to depth ${scheme().maxDepth}.`;
  }
  if ($('#confirm-proposal')) $('#confirm-proposal').onclick = () => { $('#term-status').value = 'active'; markDirty(); $('#term-form').requestSubmit(); };
  $('#show-history').onclick = () => { $('#history-selected').checked = true; renderChanges(); $('.history').scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  $('#discard').onclick = () => { if (allowLeave()) { resetDirty(); renderDetail(); } };
  $('#relation-type').onchange = updateRelationTargets;
  $('#add-relation').onclick = () => {
    const target = $('#relation-target').value;
    const type = $('#relation-type').value;
    if (!target) return;
    if (draftRelations.some(item => item.target === target && item.type === type)) return;
    draftRelations.push({ type, target }); markDirty(); renderRelations();
  };
  $('#add-link').onclick = () => addLink({ uri: '', match: 'exactMatch' });
  $('#add-wordnet').onclick = () => openWordnet($('#label').value.trim());
  $('#add-term-match').onclick = () => openTermMatch($('#label').value.trim());
  $('#add-puzzle').onclick = () => openPuzzle($('#label').value.trim());
  if (term.status === 'retired') {
    $('#new-child').disabled = true;
    $('#term-form').querySelectorAll('input,textarea,select,button').forEach(control => { control.disabled = true; });
    $('#save-state').textContent = `Retired at #${term.changed} · read-only`;
  }
  lockForm($('#term-form'));
}
function updateRelationTargets() {
  const type = $('#relation-type').value;
  const terms = state.terms.filter(term => term.status !== 'retired' && term.id !== selectedId && (type === 'related' || term.scheme === schemeId));
  $('#relation-target').innerHTML = '<option value="">Choose a term…</option>' + termOptions(terms);
}
function renderRelations() {
  const outgoing = draftRelations.map((relation, i) => `<div class="relation-row"><span class="relation-type">${escape(relation.type)}</span><button type="button" class="relation-pick" data-pick="${escape(relation.target)}">${escape(byId(relation.target)?.label)}</button><button type="button" class="remove" data-remove-relation="${i}" aria-label="Remove relation to ${escape(byId(relation.target)?.label)}">×</button></div>`);
  const incoming = state.terms.filter(term => term.id !== selectedId).flatMap(term => term.relations
    .filter(relation => relation.target === selectedId && !draftRelations.some(r => r.target === term.id && r.type === relation.type))
    .map(relation => `<div class="relation-row"><span class="relation-type">${escape(relation.type)}</span><button type="button" class="relation-pick" data-pick="${escape(term.id)}">${escape(term.label)}</button><span class="help">incoming</span></div>`));
  $('#relations').innerHTML = [...outgoing, ...incoming].join('') || '<p class="help">No connections yet.</p>';
}
function addLink(link, changed = true) {
  const row = document.createElement('div');
  row.className = 'relation-add link-row';
  row.innerHTML = `<select aria-label="Reference match"><option value="exactMatch" ${link.match === 'exactMatch' ? 'selected' : ''}>Exact match</option><option value="closeMatch" ${link.match === 'closeMatch' ? 'selected' : ''}>Close match</option>${['broadMatch', 'narrowMatch', 'relatedMatch'].map(match => `<option value="${match}" ${link.match === match ? 'selected' : ''}>${match.replace('Match', ' match')}</option>`).join('')}<option value="homepage" ${link.match === 'homepage' ? 'selected' : ''}>Homepage</option><option value="seeAlso" ${link.match === 'seeAlso' ? 'selected' : ''}>See also</option></select><input class="target" type="text" aria-label="Reference URL" value="${escape(link.uri)}" placeholder="https://…" required><a class="button small link-open" target="_blank" rel="noopener noreferrer" aria-label="Open reference in a new tab" title="Open in a new tab">↗</a><button type="button" class="button small" aria-label="Remove reference">×</button>`;
  row.querySelector('button').onclick = () => { row.remove(); markDirty(); };
  const gloss = document.createElement('p'); gloss.className = 'help link-gloss'; gloss.hidden = true; row.append(gloss);
  // The reference opens in a new tab; only http(s) URLs get a link, so a pasted javascript: URL never becomes one.
  const open = row.querySelector('.link-open'), input = row.querySelector('input');
  const updateOpen = () => { const uri = input.value.trim(), web = /^https?:\/\/\S+$/i.test(uri); open.hidden = !web; if (web) open.href = uri; else open.removeAttribute('href'); };
  input.addEventListener('input', updateOpen); updateOpen();
  row.querySelector('input').addEventListener('change', () => describeLink(row));
  $('#links').append(row);
  describeLink(row);
  if (changed) { markDirty(); row.querySelector('input').focus(); }
}
// Every IRI a term answers to (termIri, below, is the one new links use), so a link written with any of them finds it.
function termIris(term) { return new Set([termIri(term), `urn:terminology-mcp:term:${term.id}`, ...(term.sourceUri ? [term.sourceUri] : []), ...term.aliases]); }
function termByIri(uri) { return state.terms.find(term => termIris(term).has(uri)); }
// Terms in other schemes whose references point at this one, listed like incoming relations.
function renderIncomingLinks(term) {
  const iris = termIris(term);
  $('#incoming-links').innerHTML = state.terms.filter(other => other.id !== term.id).flatMap(other => other.links
    .filter(link => iris.has(link.uri))
    .map(link => `<div class="relation-row"><span class="relation-type">${escape(link.match)}</span><button type="button" class="relation-pick" data-pick="${escape(other.id)}">${escape(other.label)} · ${escape(other.scheme)}</button><span class="help">matched from</span></div>`)).join('');
}

// Mapping index: every IRI a term answers to, and what each term maps as narrower — its own narrowMatch links, and
// the terms whose broadMatch points back at it. An index (entry) term such as "depravity" leads, through these, to
// specific terms in other schemes. Rebuilt when the state changes.
let mapIndex = { version: -1 };
function mappings() {
  if (mapIndex.version === state.version && mapIndex.terms === state.terms) return mapIndex;
  const byIri = new Map(), under = new Map();
  for (const term of state.terms) for (const iri of termIris(term)) if (!byIri.has(iri)) byIri.set(iri, term);
  const add = (hub, term) => { if (hub.id === term.id) return; if (!under.has(hub.id)) under.set(hub.id, new Map()); under.get(hub.id).set(term.id, term); };
  for (const term of state.terms) for (const link of term.links ?? []) {
    const other = byIri.get(link.uri);
    if (!other) continue;
    if (link.match === 'narrowMatch') add(term, other);
    if (link.match === 'broadMatch') add(other, term);
  }
  mapIndex = { version: state.version, terms: state.terms, byIri, under };
  return mapIndex;
}
const narrowerMatches = term => [...mappings().under.get(term.id)?.values() ?? []]
  .filter(other => other.status !== 'retired').sort((a, b) => a.label.localeCompare(b.label));
// How well a term matches the search: its label exactly, at the start, anywhere; then an alternative label or code; then its scope note.
function matchRank(term, text) {
  const label = term.label.toLowerCase();
  if (label === text) return 0;
  if (label.startsWith(text)) return 1;
  if (label.includes(text)) return 2;
  if ([...term.altLabels, ...(term.notations ?? []).map(notation => notation.value)].some(value => value.toLowerCase().includes(text))) return 3;
  if ((term.scopeNote ?? '').toLowerCase().includes(text)) return 4;
  return -1;
}
/**
 * Terms matching the text among `allowed`, best first, each followed by the terms it maps as narrower: a matching
 * index term ("depravity") leads to specific terms whose labels don't contain the word. An index term outside
 * `allowed` is shown as a heading for the allowed terms under it. Returns rows to render and the count of choices.
 */
function searchTerms(text, allowed) {
  const ranked = state.terms.filter(term => term.status !== 'retired')
    .map(term => [term, matchRank(term, text)]).filter(([, rank]) => rank >= 0)
    .sort(([a, x], [b, y]) => x - y || a.label.localeCompare(b.label) || a.scheme.localeCompare(b.scheme));
  // At most `limit` choices, counting those under an index term; more says the rest were left out.
  const rows = [], shown = new Set(), limit = 60;
  let more = false;
  for (const [term] of ranked) {
    const under = narrowerMatches(term).filter(other => allowed(other) && !shown.has(other.id));
    const own = allowed(term) && !shown.has(term.id);
    if (!own && !under.length) continue;
    if (shown.size >= limit) { more = true; break; }
    rows.push({ term, own, hub: under.length > 0 });
    if (own) shown.add(term.id);
    for (const other of under) {
      if (shown.size >= limit) { more = true; break; }
      rows.push({ term: other, own: true, under: term }); shown.add(other.id);
    }
    if (more) break;
  }
  return { rows, count: shown.size, more };
}
function termResultHtml({ term, own, hub, under }, linked = () => false) {
  const already = own && linked(term);
  const body = `<span class="wordnet-words">${under ? '<span class="match-glyph" aria-hidden="true">↘</span> ' : ''}${escape(term.label)} <span class="relation-type">${escape(term.scheme)}</span>${hub ? ` <span class="help">↘ ${narrowerMatches(term).length} narrower</span>` : ''}${already ? ' <span class="help">already linked</span>' : ''}</span>${under ? `<span class="help">narrower than ${escape(under.label)}</span>` : term.path?.includes('/') ? `<span class="help">${escape(term.path)}</span>` : ''}${term.scopeNote ? `<span class="wordnet-definition">${escape(term.scopeNote.length > 200 ? term.scopeNote.slice(0, 200) + '…' : term.scopeNote)}</span>` : ''}`;
  return own ? `<button type="button" class="wordnet-result ${under ? 'under' : ''}" data-term-match="${escape(term.id)}" ${already ? 'disabled' : ''}>${body}</button>`
    : `<div class="term-hub" data-hub="${escape(term.id)}">${body}</div>`;
}

// The term search dialog, in two modes. + Term (link) finds terms in the other schemes and adds a reference to the
// chosen one's IRI. Find… (pick) searches the choices of the dropdown beside it and selects the chosen one there.
let termSearch = { mode: 'link' };
function openTermMatch(text) {
  termSearch = { mode: 'link' };
  $('#term-match-title').textContent = 'Match a term in another scheme';
  $('#term-match-eyebrow').textContent = 'External reference';
  $('#term-match-type').hidden = false; $('#term-match-help').hidden = false;
  $('#term-match-text').value = text; $('#term-match-type').value = 'exactMatch';
  $('#term-match-dialog').showModal();
  searchTermMatches(); $('#term-match-text').focus();
}
function openFind(select) {
  const choices = new Set([...select.options].map(option => option.value).filter(Boolean));
  termSearch = { mode: 'pick', select, choices };
  $('#term-match-title').textContent = `Find ${select.dataset.find || 'a term'}`;
  $('#term-match-eyebrow').textContent = 'Find a term';
  $('#term-match-type').hidden = true; $('#term-match-help').hidden = true;
  $('#term-match-text').value = '';
  $('#term-match-dialog').showModal();
  searchTermMatches(); $('#term-match-text').focus();
}
function searchTermMatches() {
  const typed = $('#term-match-text').value.trim(), text = typed.toLowerCase();
  const pick = termSearch.mode === 'pick';
  const linked = new Set([...document.querySelectorAll('#links .link-row input')].map(input => input.value.trim()));
  const allowed = pick ? term => termSearch.choices.has(term.id) : term => term.scheme !== schemeId;
  const { rows, count, more } = text ? searchTerms(text, allowed) : { rows: [], count: 0, more: false };
  const where = pick ? '' : ' in other schemes';
  $('#term-match-status').textContent = !text ? `Type a word to search labels, alternative labels and scope notes${where}. Index terms list the terms they map as narrower.`
    : count ? more ? `The first ${count} terms${where}; narrow the search to see the rest` : `${count} term${count === 1 ? '' : 's'}${where}`
    : `No term${where} matches “${typed}”.`;
  $('#term-match-results').innerHTML = rows.map(row => termResultHtml(row, pick ? () => false : term => [...termIris(term)].some(iri => linked.has(iri)))).join('');
}
$('#term-match-text').oninput = searchTermMatches;
$('#term-match-form').onsubmit = event => event.preventDefault();
$('#close-term-match').onclick = () => $('#term-match-dialog').close();
$('#term-match-results').onclick = event => {
  const choice = event.target.closest('[data-term-match]');
  if (!choice || choice.disabled) return;
  const term = byId(choice.dataset.termMatch);
  $('#term-match-dialog').close();
  if (termSearch.mode === 'link') { addLink({ uri: termIri(term), match: $('#term-match-type').value }); return; }
  const { select } = termSearch, option = [...select.options].find(item => item.value === term.id);
  if (select.multiple) { const top = [...select.options].find(item => item.value === ''); if (top) top.selected = false; option.selected = true; }
  else select.value = term.id;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  select.focus();
};
// A Find… button after every term dropdown marked data-find.
function addFindButtons(root) {
  for (const select of root.querySelectorAll('select[data-find]')) {
    if (select.nextElementSibling?.classList.contains('find-term')) continue;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'button small find-term'; button.textContent = 'Find…';
    button.setAttribute('aria-label', `Find ${select.dataset.find || 'a term'} by search`);
    button.onclick = () => openFind(select);
    select.after(button);
  }
}

// The WordNet picker: searches by word (the term's label to start) and adds the chosen synset as a close match.
let wordnetGeneration = 0;
function openWordnet(word) {
  $('#wordnet-word').value = word;
  $('#wordnet-results').innerHTML = ''; $('#wordnet-status').textContent = '';
  $('#wordnet-dialog').showModal();
  if (word) searchWordnet(word); else $('#wordnet-word').focus();
}
async function searchWordnet(word) {
  const generation = ++wordnetGeneration;
  $('#wordnet-status').textContent = 'Searching…'; $('#wordnet-results').innerHTML = '';
  let results = null;
  try { ({ results } = await api(`wordnet/search?q=${encodeURIComponent(word)}`)); } catch { results = null; }
  if (generation !== wordnetGeneration) return;
  const linked = new Set([...document.querySelectorAll('.link-row input')].map(input => input.value.trim()));
  $('#wordnet-status').textContent = results === null ? 'The WordNet server is unavailable. Try again later, or paste a link with + Reference.'
    : results.length ? `${results.length} meaning${results.length === 1 ? '' : 's'} of “${word}”` : `WordNet has no word “${word}”. Try another form, such as the singular.`;
  $('#wordnet-results').innerHTML = (results ?? []).map(synset => `<button type="button" class="wordnet-result" data-uri="${escape(synset.uri)}" ${linked.has(synset.uri) ? 'disabled' : ''}><span class="wordnet-words">${escape(synset.words.join(', '))} <span class="relation-type">${escape(synset.pos ?? '')}</span>${linked.has(synset.uri) ? ' <span class="help">already linked</span>' : ''}</span><span class="wordnet-definition">${escape(synset.definition ?? '')}</span></button>`).join('');
}
$('#wordnet-form').onsubmit = event => { event.preventDefault(); const word = $('#wordnet-word').value.trim(); if (word) searchWordnet(word); };
$('#close-wordnet').onclick = () => $('#wordnet-dialog').close();
$('#wordnet-results').onclick = event => {
  const choice = event.target.closest('.wordnet-result');
  if (!choice || choice.disabled) return;
  $('#wordnet-dialog').close();
  addLink({ uri: choice.dataset.uri, match: 'closeMatch' });
};
// The Concept Clusters picker: finds clusters, board terms and bridges by the words of their labels and facts
// (the term's label to start) and adds the chosen one as a reference.
let puzzleGeneration = 0;
const ccKinds = { puzzle: 'Puzzle', cluster: 'Cluster', term: 'Term', bridge: 'Bridge', lens: 'Lens' };
const clip = (text, n) => text.length > n ? text.slice(0, n) + '…' : text;
function openPuzzle(text) {
  $('#puzzle-text').value = text;
  $('#puzzle-results').innerHTML = ''; $('#puzzle-status').textContent = '';
  $('#puzzle-dialog').showModal();
  if (text) searchPuzzles(text); else $('#puzzle-text').focus();
}
async function searchPuzzles(text) {
  const generation = ++puzzleGeneration;
  $('#puzzle-status').textContent = 'Searching…'; $('#puzzle-results').innerHTML = '';
  let results = null;
  try { ({ results } = await api(`concept-clusters/search?q=${encodeURIComponent(text)}`)); } catch { results = null; }
  if (generation !== puzzleGeneration) return;
  const linked = new Set([...document.querySelectorAll('.link-row input')].map(input => input.value.trim()));
  $('#puzzle-status').textContent = results === null ? 'Concept Clusters\' graph server is unavailable. Try again later, or paste an IRI with + Reference.'
    : results.length ? `${results.length === 40 ? 'The best 40' : results.length} match${results.length === 1 ? '' : 'es'} for “${text}”, closest first`
    : `No cluster, term or bridge in Concept Clusters matches “${text}”. Try fewer or other words.`;
  $('#puzzle-results').innerHTML = (results ?? []).map(item => `<button type="button" class="wordnet-result" data-uri="${escape(item.uri)}" ${linked.has(item.uri) ? 'disabled' : ''}>
    <span class="wordnet-words">${escape(item.label)} <span class="relation-type">${escape(ccKinds[item.kind] ?? item.kind)}</span>${linked.has(item.uri) ? ' <span class="help">already linked</span>' : ''}</span>
    <span class="help">${escape(item.puzzle.title)}${item.cluster ? ` · in ${escape(item.cluster.label)}` : ''}${item.relationKind ? ` · ${escape(item.relationKind)}` : ''}</span>
    ${item.text ? `<span class="wordnet-definition">${escape(clip(item.text, 220))}</span>` : ''}</button>`).join('');
}
$('#puzzle-form').onsubmit = event => { event.preventDefault(); const text = $('#puzzle-text').value.trim(); if (text) searchPuzzles(text); };
$('#close-puzzle').onclick = () => $('#puzzle-dialog').close();
$('#puzzle-results').onclick = event => {
  const choice = event.target.closest('.wordnet-result');
  if (!choice || choice.disabled) return;
  $('#puzzle-dialog').close();
  addLink({ uri: choice.dataset.uri, match: $('#puzzle-match-type').value });
};
// Shows an Open English WordNet link's words, part of speech and definition under it. Display only: the term
// has already loaded, and if the WordNet server can't answer the bare link stays as it is.
async function describeLink(row) {
  const input = row.querySelector('input'), gloss = row.querySelector('.link-gloss'), uri = input.value.trim();
  gloss.hidden = true; gloss.classList.remove('form-error');
  // A link to a term in this vocabulary names it, and its label jumps there.
  // A reference back to this same term is almost certainly a slip, so it is named and flagged.
  const local = uri && termByIri(uri);
  if (local) {
    const self = local.id === selectedId;
    gloss.innerHTML = `<button type="button" class="text-button" data-pick="${escape(local.id)}">${escape(local.label)}</button> · ${escape(local.scheme)}${local.status === 'retired' ? ' · retired' : ''}${self ? ' · this term' : ''}`;
    gloss.classList.toggle('form-error', self);
    gloss.hidden = false; return;
  }
  // A Concept Clusters link names its item and puzzle, and links to the puzzle on the player site.
  if (uri.startsWith('urn:concept-clusters:puzzle:')) {
    let item = null;
    try { ({ item } = await api(`concept-clusters?uri=${encodeURIComponent(uri)}`)); } catch { return; }
    if (!item || input.value.trim() !== uri) return;
    if (!item.found) gloss.textContent = 'Concept Clusters doesn\'t publish this puzzle or item, or no longer does.';
    else {
      const what = item.kind === 'puzzle' ? '' : `${ccKinds[item.kind] ?? item.kind} “${escape(item.label ?? '')}” in `;
      gloss.innerHTML = `${what}<a href="${escape(item.puzzle.url)}" target="_blank" rel="noopener noreferrer">${escape(item.puzzle.title)} ↗</a>${item.text ? `: ${escape(clip(item.text, 220))}` : ''}`;
    }
    gloss.classList.toggle('form-error', !item.found);
    gloss.hidden = false; return;
  }
  // A Wikidata link names its item from the local mirror, and says when Wikidata has merged it into another.
  if (/^https?:\/\/(www\.)?wikidata\.org\/(entity|wiki)\/Q\d+$/.test(uri)) {
    let item = null;
    try { ({ item } = await api(`wikidata?uri=${encodeURIComponent(uri)}`)); } catch { return; }
    if (!item || input.value.trim() !== uri) return;
    if (!item.found) gloss.textContent = 'The Wikidata mirror has no such item. It may be new since the last refresh, or deleted.';
    else if (item.redirectedTo) gloss.textContent = `Wikidata merged this item into ${item.redirectedTo.label ?? item.redirectedTo.qid} (${item.redirectedTo.qid}). Relink to it.`;
    else gloss.textContent = `${item.label ?? item.qid}${item.description ? `: ${item.description}` : ''}${item.developers?.length ? ` · by ${item.developers.map(d => d.label ?? d.qid).join(', ')}` : ''}`;
    gloss.classList.toggle('form-error', !item.found || !!item.redirectedTo);
    gloss.hidden = false; return;
  }
  if (!uri.startsWith('https://en-word.net/id/')) return;
  let synset = null;
  try { ({ synset } = await api(`wordnet?uri=${encodeURIComponent(uri)}`)); } catch { return; }
  if (!synset || input.value.trim() !== uri) return;
  gloss.textContent = synset.found
    ? `${synset.words.join(', ')}${synset.pos ? ` (${synset.pos})` : ''}: ${synset.definition ?? ''}`
    : 'Open English WordNet has no synset with this id.';
  gloss.classList.toggle('form-error', !synset.found);
  gloss.hidden = false;
}
function addNotation(notation, changed = true) {
  const row = document.createElement('div'); row.className = 'notation-row';
  row.innerHTML = `<label><span class="help">Code</span><input class="notation-value" aria-label="Notation value" maxlength="2000" value="${escape(notation.value)}"></label><label><span class="help">Datatype IRI</span><input class="notation-datatype" aria-label="Notation datatype" maxlength="2000" value="${escape(notation.datatype)}" placeholder="http://www.w3.org/2001/XMLSchema#string"></label><label><span class="help">Language</span><input class="notation-language" aria-label="Notation language" value="${escape(notation.language ?? '')}" placeholder="optional"></label><button type="button" class="button small" aria-label="Remove notation">×</button>`;
  row.querySelector('.notation-language').oninput = event => {
    const datatype = row.querySelector('.notation-datatype');
    if (event.target.value.trim()) datatype.value = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString';
    else if (datatype.value === 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString') datatype.value = 'http://www.w3.org/2001/XMLSchema#string';
  };
  row.querySelector('button').onclick = () => { row.remove(); markDirty(); };
  $('#notations').append(row);
  if (changed) { markDirty(); row.querySelector('input').focus(); }
}
async function confirmChange(title, message) {
  $('#confirm-title').textContent = title;
  $('#confirm-message').textContent = message;
  $('#confirm-dialog').showModal();
  return new Promise(resolve => { confirmResolve = resolve; });
}
function finishConfirm(answer) { $('#confirm-dialog').close(); confirmResolve?.(answer); confirmResolve = undefined; }
async function saveTerm(event) {
  event.preventDefault();
  if (saving) return;
  const term = current();
  const data = {
    label: $('#label').value.trim(), scopeNote: $('#scope-note').value,
    altLabels: $('#alt-labels').value.split('\n').map(value => value.trim()).filter(Boolean),
    notations: [...document.querySelectorAll('.notation-row')].map(row => ({ value: row.querySelector('.notation-value').value,
      datatype: row.querySelector('.notation-datatype').value.trim() || 'http://www.w3.org/2001/XMLSchema#string',
      ...(row.querySelector('.notation-language').value.trim() ? { language: row.querySelector('.notation-language').value.trim() } : {}) })),
    status: $('#term-status').value, relations: draftRelations,
    links: [...document.querySelectorAll('.link-row')].map(row => ({ uri: row.querySelector('input').value.trim(), match: row.querySelector('select').value })),
    expectedChanged: term.changed, reason: $('#reason').value,
  };
  const selectedCollections = [...$('#term-form').querySelectorAll('[data-term-collection]:checked')].map(input => input.value).sort();
  const originalCollections = (state.sets ?? []).filter(set => set.scheme === term.scheme && !set.recipe && set.members.includes(term.id)).map(set => set.id).sort();
  if (JSON.stringify(selectedCollections) !== JSON.stringify(originalCollections)) { data.collections = selectedCollections; data.expectedVersion = state.version; }
  const removedCollections = originalCollections.filter(id => !selectedCollections.includes(id));
  const rename = data.label !== term.label;
  const removedRelation = term.relations.some(old => !data.relations.some(r => r.type === old.type && r.target === old.target));
  saving = true;
  $('#term-form').inert = true;
  $('#save-term').disabled = true;
  $('#discard').disabled = true;
  try {
    if ((rename || removedRelation || removedCollections.length) && !await confirmChange(rename ? 'Rename this term?' : removedRelation ? 'Remove these relations?' : 'Change collection memberships?',
      `${rename ? `“${term.label}” will become “${data.label}”. Old aliases will continue to resolve.` : ''}${removedRelation ? ' Existing relations will be removed.' : ''}${removedCollections.length ? ' Remove direct membership from: ' + removedCollections.map(id => state.sets.find(set => set.id === id)?.label ?? id).join(', ') + '. Recipe and nested memberships are calculated separately.' : ''}`)) return;
    const result = await api(`terms/${encodeURIComponent(term.id)}`, { method: 'PATCH', body: JSON.stringify(data) });
    await refresh(result.term.id);
    notice(`Saved “${result.term.label}” at #${result.version}.`);
  } catch (error) {
    $('#save-error').textContent = error.message;
    if (error.message.includes('changed since')) notice(error.message + ' Copy any unsaved text, then reload the page.', true);
  } finally {
    saving = false;
    if ($('#term-form')) $('#term-form').inert = false;
    if ($('#save-term')) $('#save-term').disabled = !dirty;
    if ($('#discard')) $('#discard').disabled = !dirty;
  }
}
/** An agent, with the identity it signed in with when that differs. */
const editedBy = change => change.agent + (change.author !== change.agent ? ` (signed in as ${change.author})` : '');
function renderChanges() {
  const entries = changes.filter(change => !$('#history-selected').checked || change.terms.includes(selectedId));
  $('#change-count').textContent = entries.length;
  $('#changes').innerHTML = entries.toReversed().map(change => {
    const date = new Date(change.at);
    const summary = change.kind === 'added' ? 'A new term in the vocabulary.' : change.kind === 'scheme-added' ? 'A new home for terms.' : change.kind === 'labelled' ? `Previously “${change.before?.label}”. Stable ID preserved.` : change.kind === 'noted' ? 'Scope note updated.' : change.kind.startsWith('set-') ? 'Concept set membership or definition changed.' : change.kind === 'scheme-changed' ? 'Scheme settings changed.' : change.kind === 'slugged' ? `Slug “${change.before?.slug}” is now “${change.after.slug}”; the old one still resolves.` : 'Term details updated.';
    return `<article class="change-card"><div class="change-top"><span>#${change.n}</span><time datetime="${escape(change.at)}" title="${escape(date.toLocaleString())}">${escape(date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))} · ${escape(date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }))}</time></div><span class="change-kind ${change.breaking ? 'breaking' : ''}">${escape(change.kind.replaceAll('-', ' '))}${change.breaking ? ' · breaking' : ''}</span><div class="change-label">${escape(change.after.label)}</div><div class="change-summary">${escape(change.reason || summary)}${change.agent ? ` · by ${escape(editedBy(change))}` : change.author && change.author !== 'local-editor' && !change.reason.includes(change.author) ? ` · by ${escape(change.author)}` : ''}</div><button class="change-view" data-revision="${change.n}">Inspect change ↗</button></article>`;
  }).join('') || '<p class="tree-empty">No changes recorded yet.</p>';
}
function showRevision(n) {
  const change = changes.find(item => item.n === n);
  if (!change) return;
  $('#revision-content').innerHTML = `<div class="dialog-heading"><span class="eyebrow">Changelog #${n}</span><h2>${escape(change.after.label)}</h2></div><p class="history-description">${escape(change.kind)} · ${escape(new Date(change.at).toLocaleString())}${change.breaking ? ' · breaking' : ''}</p><p class="help">${escape(change.reason || (change.agent ? '' : 'Saved by the local editor.'))}${change.agent ? ` Edited by the agent ${escape(editedBy(change))}.` : ''}</p><details ${change.before ? '' : 'hidden'}><summary>Before</summary><pre class="revision-json">${escape(JSON.stringify(change.beforeTerms ?? change.before, null, 2))}</pre></details><details open><summary>After</summary><pre class="revision-json">${escape(JSON.stringify(change.afterTerms ?? change.after, null, 2))}</pre></details>${change.terms.length > 1 ? `<p class="help">Affected ${change.terms.length} terms. Historical term reads include those revisions.</p>` : ''}`;
  if (change.afterSets?.length) $('#revision-content').insertAdjacentHTML('beforeend', `<section><h3>Collections changed</h3><ul>${change.afterSets.map(set => { const before = change.beforeSets?.find(old => old.id === set.id); return `<li>${escape(set.label)} · ${before?.members.length ?? 0} → ${set.deleted ? 0 : set.members.length} direct members${set.deleted ? ' · deleted' : ''}</li>`; }).join('')}</ul></section>`);
  $('#revision-dialog').showModal();
}
function openCreate(mode, parent = null) {
  if (!allowLeave()) return;
  createMode = mode; parentId = parent;
  $('#create-title').textContent = mode === 'scheme' ? 'New scheme' : parent ? 'New narrower term' : scheme()?.hierarchy === 'graph' ? 'New concept' : 'New top-level term';
  $('#create-error').textContent = '';
  const schemeFields = `<label class="field"><span class="field-label">Scheme ID</span><input name="id" required pattern="[a-z]([a-z0-9]|-){0,59}" maxlength="60" placeholder="e.g. subjects"><span class="help">Lowercase letters, numbers, and hyphens. This ID stays fixed.</span></label><label class="field"><span class="field-label">Hierarchy</span><select name="hierarchy"><option value="tree">Tree · one broader term</option><option value="poly">Polyhierarchy · multiple broader terms</option><option value="graph">Concept graph · associative network</option></select></label><label class="field"><span class="field-label">Maximum depth <span class="help">optional</span></span><input name="maxDepth" type="number" min="0" max="500" placeholder="No limit"><span class="help">Top terms are depth 0. Leave empty for no limit.</span></label><label class="field"><span class="field-label">Description</span><textarea name="description" rows="2" maxlength="10000"></textarea></label>`;
  const termFields = `<label class="field"><span class="field-label">Broader terms</span><select name="broader" data-find="a broader term" ${scheme()?.hierarchy !== 'tree' ? 'multiple size="5"' : ''}><option value="" ${!parent ? 'selected' : ''}>Top level</option>${termOptions(state.terms.filter(term => term.scheme === schemeId && term.status !== 'retired'), parent)}</select>${scheme()?.hierarchy !== 'tree' ? '<span class="help">Use Ctrl or Command to select more than one parent.</span>' : ''}</label><label class="field"><span class="field-label">Scope note</span><textarea name="scopeNote" rows="3" maxlength="20000" placeholder="What belongs here?"></textarea></label><label class="field"><span class="field-label">Status</span><select name="status"><option value="provisional">Provisional</option><option value="active">Active</option></select></label>`;
  const sourceFields = `<div class="field"><span class="field-label">Copy from another vocabulary <span class="help">optional</span></span><input id="source-search" type="search" placeholder="Search entries by label or code, e.g. computer science or QA76" autocomplete="off" aria-label="Search other vocabularies"><div id="source-results" class="source-results"></div><div id="source-chosen"></div></div>`;
  const slugField = `<label class="field"><span class="field-label">Slug <span class="help">optional</span></span><input name="slug" maxlength="80" pattern="[a-z0-9]+(-[a-z0-9]+)*" placeholder="Minted from the label" autocomplete="off"><span class="help">Lowercase letters and digits separated by hyphens. It stays fixed when the label changes.</span></label>`;
  createSource = null;
  $('#create-fields').innerHTML = `${mode === 'term' ? sourceFields : ''}<label class="field"><span class="field-label">${mode === 'scheme' ? 'Scheme name' : 'Preferred label'}</span><input name="label" required maxlength="200" autocomplete="off"></label>${mode === 'scheme' ? schemeFields : termFields + slugField}`;
  addFindButtons($('#create-fields'));
  if (mode === 'term') {
    $('#source-search').oninput = renderSourceResults;
    $('#source-results').onclick = event => { const pick = event.target.closest('[data-source]'); if (pick) chooseSource(byId(pick.dataset.source)); };
  }
  $('#create-dialog').showModal();
}
// The IRI another vocabulary uses for a term: its source IRI, else an IRI alias, else the stable URN its SKOS export uses.
const termIri = term => term.sourceUri ?? term.aliases.find(alias => /^https?:\/\//i.test(alias)) ?? `urn:terminology-mcp:term:${term.id}`;
function renderSourceResults() {
  const query = $('#source-search').value.trim().toLowerCase();
  const schemes = new Map(state.schemes.map(item => [item.id, item.label]));
  const found = query.length < 2 ? [] : state.terms.filter(term => term.scheme !== schemeId && term.status !== 'retired'
    && [term.label, ...term.altLabels, ...(term.notations ?? []).map(notation => notation.value), ...term.aliases].some(value => value.toLowerCase().includes(query)));
  $('#source-results').innerHTML = found.slice(0, 12).map(term => `<button type="button" class="source-option" data-source="${escape(term.id)}"><span>${escape(term.label)}</span><span class="help">${escape([(term.notations ?? []).map(notation => notation.value).join(', '), schemes.get(term.scheme)].filter(Boolean).join(' · '))}</span></button>`).join('')
    + (found.length > 12 ? `<p class="help">${found.length - 12} more; keep typing to narrow.</p>` : query.length >= 2 && !found.length ? '<p class="help">No matching entries in other vocabularies.</p>' : '');
}
function chooseSource(term) {
  const label = $('#create-form [name="label"]');
  if (!label.value.trim() || label.value === createSource?.label) label.value = term.label;
  createSource = term;
  $('#source-search').value = ''; $('#source-results').innerHTML = '';
  $('#source-chosen').innerHTML = `<div class="source-chosen"><div class="source-label"><strong>${escape(term.label)}</strong><span class="help">${escape(termIri(term))}</span></div><button type="button" class="remove" id="source-remove" aria-label="Don’t link ${escape(term.label)}">×</button>
    <select id="source-match" aria-label="How the new term matches it"><option value="closeMatch" selected>Close match</option><option value="broadMatch">Broad match · the entry is wider</option><option value="narrowMatch">Narrow match · the entry is narrower</option><option value="exactMatch">Exact match</option><option value="relatedMatch">Related match</option></select></div><p class="help">Adds an external reference to this entry. Edit the label if it should read differently.</p>`;
  $('#source-remove').onclick = () => { createSource = null; $('#source-chosen').innerHTML = ''; };
  label.focus();
}
$('#create-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const data = Object.fromEntries(form);
  if (createMode === 'term') {
    data.scheme = schemeId; data.broader = form.getAll('broader').filter(Boolean);
    if (!data.slug) delete data.slug;
    if (createSource) data.source = { ref: createSource.id, match: $('#source-match').value };
  }
  if (createMode === 'scheme') { if (data.maxDepth === '') delete data.maxDepth; else data.maxDepth = Number(data.maxDepth); }
  $('#submit-create').disabled = true;
  try {
    const result = await api(createMode === 'scheme' ? 'schemes' : 'terms', { method: 'POST', body: JSON.stringify(data) });
    $('#create-dialog').close();
    if (result.scheme) { schemeId = result.scheme.id; selectedId = ''; }
    if (parentId) expanded.add(parentId);
    $('#search').value = '';
    await refresh(result.term?.id);
    notice(`Created “${result.term?.label ?? result.scheme.label}”.`);
  } catch (error) { $('#create-error').textContent = error.message; }
  finally { $('#submit-create').disabled = false; }
});
$('#cancel-create').onclick = () => $('#create-dialog').close();
$('#cancel-confirm').onclick = () => finishConfirm(false);
$('#apply-confirm').onclick = () => finishConfirm(true);
$('#confirm-dialog').addEventListener('cancel', event => { event.preventDefault(); finishConfirm(false); });
$('#close-revision').onclick = () => $('#revision-dialog').close();
$('#new-scheme').onclick = () => openCreate('scheme');
$('#scheme-settings').onclick = () => {
  if (!allowLeave()) return;
  $('#scheme-dialog-title').textContent = scheme().label;
  $('#scheme-label').value = scheme().label;
  $('#scheme-description').value = scheme().description ?? '';
  $('#scheme-max-depth').value = scheme().maxDepth ?? '';
  $('#scheme-slug-scope').value = scheme().slugScope ?? 'siblings';
  $('#scheme-proposal-source').value = scheme().proposalSource ?? 'required';
  $('#scheme-outline-field').hidden = scheme().hierarchy !== 'graph';
  $('#scheme-outline').value = scheme().outline ?? 'hierarchy';
  $('#scheme-construction').value = scheme().underConstruction ? 'on' : '';
  // Only a signed-in editor may change it; the server refuses LAN callers, who could be agents.
  $('#scheme-construction').disabled = viewer.via !== 'access';
  $('#scheme-construction-note').hidden = viewer.via === 'access';
  $('#scheme-iris').hidden = !scheme().iris;
  $('#scheme-term-iri').textContent = scheme().iris?.term ?? '';
  $('#scheme-set-iri').textContent = scheme().iris?.set ?? '';
  $('#scheme-iris-rebase').hidden = !!scheme().published;
  $('#scheme-published').value = scheme().published ? 'on' : '';
  // Also the owner's decision. A scheme without address patterns has nothing to make permanent yet.
  $('#scheme-published').disabled = viewer.via !== 'access' || (!scheme().iris && !scheme().published);
  $('#scheme-published-rebase').hidden = !!scheme().iris || !!scheme().published;
  $('#scheme-published-note').hidden = viewer.via === 'access';
  $('#scheme-error').textContent = '';
  $('#scheme-dialog').showModal();
};
$('#cancel-scheme').onclick = () => $('#scheme-dialog').close();
$('#scheme-form').addEventListener('submit', async event => {
  event.preventDefault();
  const value = $('#scheme-max-depth').value;
  $('#save-scheme').disabled = true;
  try {
    await api(`schemes/${encodeURIComponent(schemeId)}`, { method: 'PATCH', body: JSON.stringify({ label: $('#scheme-label').value, description: $('#scheme-description').value,
      maxDepth: value === '' ? null : Number(value),
      slugScope: $('#scheme-slug-scope').value, proposalSource: $('#scheme-proposal-source').value,
      ...(scheme().hierarchy === 'graph' ? { outline: $('#scheme-outline').value } : {}),
      ...(($('#scheme-construction').value === 'on') !== !!scheme().underConstruction ? { underConstruction: $('#scheme-construction').value === 'on' } : {}),
      ...(($('#scheme-published').value === 'on') !== !!scheme().published ? { published: $('#scheme-published').value === 'on' } : {}), expectedVersion: state.version }) });
    $('#scheme-dialog').close();
    await refresh(selectedId);
    notice(`Saved the settings of ${scheme().label}.`);
  } catch (error) { $('#scheme-error').textContent = error.message; }
  finally { $('#save-scheme').disabled = false; }
});
$('#new-root').onclick = () => openCreate('term');
$('#search').addEventListener('input', renderTree);
$('#history-selected').onchange = renderChanges;
$('#scheme').onchange = () => {
  if (!allowLeave()) { $('#scheme').value = schemeId; return; }
  schemeId = $('#scheme').value;
  $('#export-scheme').href = `/api/schemes/${encodeURIComponent(schemeId)}/skos`;
  selectedId = state.terms.find(term => term.scheme === schemeId)?.id ?? '';
  $('#search').value = ''; resetDirty(); renderTree(); renderDetail(); renderChanges(); renderSubscribers();
};
document.addEventListener('click', event => {
  const operation = event.target.closest('[data-operation]');
  if (operation) openOperation(operation.dataset.operation);
  const pick = event.target.closest('[data-pick]');
  if (pick && allowLeave()) {
    selectedId = pick.dataset.pick; schemeId = current().scheme;
    $('#export-scheme').href = `/api/schemes/${encodeURIComponent(schemeId)}/skos`;
    $('#scheme').value = schemeId; resetDirty(); renderTree(); renderDetail(); renderChanges(); renderSubscribers();
  }
  const toggle = event.target.closest('[data-toggle]');
  if (toggle) {
    if (allExpanded) { expanded = new Set(state.terms.map(term => term.id)); allExpanded = false; }
    const id = toggle.dataset.toggle;
    if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
    renderTree();
    [...document.querySelectorAll('[data-toggle]')].find(item => item.dataset.toggle === id)?.focus();
  }
  const linkToggle = event.target.closest('[data-links]');
  if (linkToggle) {
    const id = linkToggle.dataset.links, row = [...document.querySelectorAll('#tree [data-links]')].indexOf(linkToggle);
    if (linksOpen.has(id)) linksOpen.delete(id); else linksOpen.add(id);
    renderTree();
    document.querySelectorAll('#tree [data-links]')[row]?.focus();
  }
  if (event.target.closest('[data-unplaced]')) { unplacedOpen = !unplacedOpen; renderTree(); $('#tree [data-unplaced]')?.focus(); }
  const remove = event.target.closest('[data-remove-relation]');
  if (remove) { draftRelations.splice(Number(remove.dataset.removeRelation), 1); markDirty(); renderRelations(); }
  const revision = event.target.closest('[data-revision]');
  if (revision) showRevision(Number(revision.dataset.revision));
});
$('#tree').addEventListener('keydown', event => {
  const buttons = [...document.querySelectorAll('.tree-pick')];
  const index = buttons.indexOf(document.activeElement);
  if (index < 0) return;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault(); buttons[Math.max(0, Math.min(buttons.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))].focus();
  }
});
document.addEventListener('keydown', event => {
  if (event.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) && !document.querySelector('dialog[open]')) {
    event.preventDefault(); $('#search').focus();
  }
  if ((event.metaKey || event.ctrlKey) && event.key === 's' && $('#term-form') && !document.querySelector('dialog[open]')) {
    event.preventDefault(); if (dirty && !saving) $('#term-form').requestSubmit();
  }
});
window.addEventListener('beforeunload', event => { if (dirty) event.preventDefault(); });
refresh().then(() => {
  const params = new URLSearchParams(location.search);
  if (!viewer.canEdit) return;
  if (params.get('create') === 'term' && schemeId) openCreate('term');
  const importFormat = params.get('import');
  if (['turtle', 'sparql', 'graph-json'].includes(importFormat)) { $('#import-scheme').click(); $('#import-format').value = importFormat; $('#import-format').dispatchEvent(new Event('change')); }
}).catch(error => notice(`Could not load the workspace: ${error.message}`, true));

let operationKind;
let operationPreview;
let operationTerm;
let operationVersion;
let operationGeneration = 0;
let operationApplying = false;
const operationCurrent = generation => generation === operationGeneration && $('#operation-dialog').open;
function invalidateOperation() {
  operationGeneration++;
  operationPreview = null; $('#operation-preview').hidden = true; $('#apply-operation').hidden = true;
  $('#preview-operation').disabled = false;
}
function splitChoices() {
  const rows = [...document.querySelectorAll('.split-term')];
  for (const select of document.querySelectorAll('.split-child')) {
    const selected = [...select.selectedOptions].map(option => option.value);
    select.innerHTML = (scheme()?.hierarchy === 'tree' ? '<option value="">Choose a replacement…</option>' : '') +
      rows.map((row, index) => `<option value="${index}" ${selected.includes(String(index)) ? 'selected' : ''}>${escape(row.querySelector('input').value || `Replacement ${index + 1}`)}</option>`).join('');
  }
}
function addSplitTerm() {
  const row = document.createElement('div'); row.className = 'split-term';
  const index = document.querySelectorAll('.split-term').length + 1;
  row.innerHTML = `<label class="field"><span class="field-label">Replacement ${index} label</span><input required maxlength="200"></label><label class="field"><span class="field-label">Replacement ${index} scope note</span><textarea rows="2" maxlength="20000"></textarea></label>`;
  $('#split-terms').append(row); splitChoices();
}
function openOperation(kind) {
  if (operationApplying || !allowLeave()) return;
  $('#operation-form').inert = false;
  operationKind = kind; operationTerm = current(); operationVersion = state.version;
  const available = state.terms.filter(term => term.scheme === schemeId && term.id !== selectedId && term.status !== 'retired');
  $('#operation-title').textContent = `${kind === 'slug' ? 'Change slug of' : kind[0].toUpperCase() + kind.slice(1)} “${operationTerm.label}”`;
  $('#operation-reason').value = ''; $('#operation-error').textContent = ''; invalidateOperation();
  let fields = '';
  if (kind === 'move') fields = `<label class="field"><span class="field-label">New broader terms</span><select id="operation-broader" data-find="a new broader term" ${scheme().hierarchy !== 'tree' ? 'multiple size="6"' : ''}><option value="">Top level</option>${termOptions(available)}</select></label><p class="help">Old aliases are preserved. Descendant paths and aliases update with this move.</p>`;
  if (kind === 'merge') fields = `<label class="field"><span class="field-label">Merge into</span><select id="operation-target" data-find="the term to merge into" required><option value="">Choose a term…</option>${termOptions(available)}</select></label><p class="help">The source retires. Its children and incoming relations move to the target. Labels, references, and outgoing relations are carried over.</p>`;
  if (kind === 'retire') fields = `<label class="field"><span class="field-label">Replacement <span class="help">optional</span></span><select id="operation-target" data-find="a replacement"><option value="">No replacement</option>${termOptions(available)}</select></label><p class="help">Children move to this term’s current broader terms. Relations transfer to the replacement; without one, incoming relations are removed. The retired ID and aliases remain available.</p>`;
  if (kind === 'slug') fields = `<label class="field"><span class="field-label">New slug</span><input id="operation-slug" required maxlength="80" pattern="[a-z0-9]+(-[a-z0-9]+)*" value="${escape(operationTerm.slug)}"></label><p class="help">Slug-keyed consumers use this in URLs and catalogue ids. The old slug stays reserved and still resolves, but consumers must migrate.</p>`;
  if (kind === 'split') fields = `<div id="split-terms"></div><button type="button" id="add-split-term" class="button small">+ Replacement</button><div class="section-line"><span class="field-label">Assign narrower terms</span>${state.terms.filter(term => term.broader.includes(selectedId)).map(term => `<label class="field"><span class="field-label">${escape(term.label)}</span><select class="split-child" data-child="${escape(term.id)}" required ${scheme().hierarchy !== 'tree' ? 'multiple size="3"' : ''}></select></label>`).join('') || '<p class="help">There are no direct narrower terms to assign.</p>'}</div><p class="help">The source retires. Its incoming and outgoing relations are copied to every replacement. Assign each narrower term explicitly.</p>`;
  $('#operation-fields').innerHTML = fields; addFindButtons($('#operation-fields'));
  if (kind === 'split') { addSplitTerm(); addSplitTerm(); $('#add-split-term').onclick = () => { if (document.querySelectorAll('.split-term').length < 20) { addSplitTerm(); invalidateOperation(); } }; }
  if (kind === 'move') for (const option of $('#operation-broader').options) option.selected = operationTerm.broader.includes(option.value);
  $('#operation-dialog').showModal();
}
$('#operation-form').addEventListener('input', () => { invalidateOperation(); if (operationKind === 'split') splitChoices(); });
$('#operation-form').addEventListener('change', invalidateOperation);
$('#operation-form').addEventListener('submit', async event => {
  event.preventDefault(); invalidateOperation(); $('#operation-error').textContent = '';
  const generation = operationGeneration;
  const termId = operationTerm.id;
  const input = { kind: operationKind, expectedVersion: operationVersion, reason: $('#operation-reason').value };
  if (operationKind === 'move') input.broader = [...$('#operation-broader').selectedOptions].map(option => option.value).filter(Boolean);
  if (operationKind === 'merge') input.target = $('#operation-target').value;
  if (operationKind === 'slug') input.slug = $('#operation-slug').value.trim();
  if (operationKind === 'retire') input.replacements = $('#operation-target').value ? [$('#operation-target').value] : [];
  if (operationKind === 'split') {
    input.newTerms = [...document.querySelectorAll('.split-term')].map(row => ({ label: row.querySelector('input').value, scopeNote: row.querySelector('textarea').value }));
    input.children = [...document.querySelectorAll('.split-child')].map(select => ({ id: select.dataset.child,
      targets: [...select.selectedOptions].map(option => option.value).filter(value => value !== '').map(Number) }));
  }
  $('#preview-operation').disabled = true;
  try {
    input.expectedVersion = (await api('state')).version;
    if (!operationCurrent(generation)) return;
    const preview = await api(`terms/${termId}/operations/preview`, { method: 'POST', body: JSON.stringify(input) });
    if (!operationCurrent(generation)) return;
    operationPreview = { ...preview, termId, input, generation };
    const names = new Map([...state.terms, ...preview.affected.map(row => row.after)].map(term => [term.id, term.label]));
    const parents = term => term.broader.length ? term.broader.map(id => names.get(id) ?? id).join(', ') : 'Top level';
    $('#operation-preview').innerHTML = `<strong>${preview.affected.length} affected terms</strong><p class="help">Subscriber usage unknown. One atomic, breaking change will be recorded.</p><ul>${preview.affected.map(row => {
      const removed = (row.before?.relations ?? []).filter(old => !row.after.relations.some(r => r.type === old.type && r.target === old.target));
      const added = row.after.relations.filter(r => !(row.before?.relations ?? []).some(old => r.type === old.type && r.target === old.target));
      return `<li><strong>${escape(row.after.label)}</strong>${!row.before ? ' · new' : row.after.status === 'retired' ? ' · retired' : ''}<br><span class="help">${row.before ? escape(parents(row.before)) + ' → ' : ''}${escape(parents(row.after))}${row.after.path ? '<br>' + escape(row.after.path) : ''}${row.before && row.before.slug !== row.after.slug ? '<br>Slug: ' + escape(row.before.slug) + ' → ' + escape(row.after.slug) : !row.before ? '<br>Slug: ' + escape(row.after.slug) : ''}</span>${[...removed.map(r => `Remove ${r.type}: ${names.get(r.target) ?? r.target}`), ...added.map(r => `Add ${r.type}: ${names.get(r.target) ?? r.target}`)].map(text => `<br><span class="help">${escape(text)}</span>`).join('')}${row.after.replacedBy.length ? `<br><span class="help">Replaced by ${escape(row.after.replacedBy.map(id => names.get(id) ?? id).join(', '))}</span>` : ''}</li>`;
    }).join('')}</ul>${preview.affectedSets?.length ? `<h3>Concept sets affected</h3><ul>${preview.affectedSets.map(set => {
      const added = set.after.filter(id => !set.before.includes(id)), removed = set.before.filter(id => !set.after.includes(id));
      const labels = ids => ids.slice(0, 20).map(id => names.get(id) ?? id).join(', ') + (ids.length > 20 ? ` and ${ids.length - 20} more` : '');
      return `<li><strong>${escape(set.label)}</strong> · ${set.before.length} → ${set.after.length} terms<br>${escape(set.note)}${added.length ? `<br>Added: ${escape(labels(added))}` : ''}${removed.length ? `<br>Removed: ${escape(labels(removed))}` : ''}</li>`;
    }).join('')}</ul>` : ''}`;
    $('#operation-preview').hidden = false; $('#apply-operation').hidden = false;
  } catch (error) { if (operationCurrent(generation)) $('#operation-error').textContent = error.message; }
  finally { if (operationCurrent(generation)) $('#preview-operation').disabled = false; }
});
$('#apply-operation').onclick = async () => {
  if (!operationPreview || !operationCurrent(operationPreview.generation) || operationApplying) return;
  const { termId, input } = operationPreview;
  operationApplying = true;
  $('#operation-form').inert = true;
  try {
    const result = await api(`terms/${termId}/operations/apply`, { method: 'POST', body: JSON.stringify(input) });
    $('#operation-dialog').close(); await refresh(result.term.id);
    notice(`Applied ${input.kind} at #${result.version}.`);
  } catch (error) { $('#operation-error').textContent = error.message; invalidateOperation(); }
  finally { operationApplying = false; $('#operation-form').inert = false; }
};
$('#cancel-operation').onclick = () => $('#operation-dialog').close();
$('#operation-dialog').addEventListener('close', () => { if (!$('#operation-dialog').open) invalidateOperation(); });
$('#operation-dialog').addEventListener('cancel', event => {
  if (operationApplying) event.preventDefault(); else invalidateOperation();
});

let importSource;
let importPreview;
let importGeneration = 0;
let sourceGeneration = 0;
let importApplying = false;
const importCurrent = generation => generation === importGeneration && $('#import-dialog').open;
const sourceCurrent = generation => generation === sourceGeneration && $('#import-dialog').open;
function invalidateImport() {
  importGeneration++; importPreview = null;
  $('#import-preview').hidden = true; $('#apply-import').hidden = true; $('#preview-import').disabled = false;
}
function invalidateImportSource() {
  sourceGeneration++; importSource = null; $('#read-import-source').disabled = false;
  invalidateImport(); $('#import-source-scheme').innerHTML = ''; $('#import-source-scheme').disabled = true;
}
$('#import-scheme').onclick = () => {
  if (importApplying || !allowLeave()) return;
  $('#import-form').inert = false;
  $('#import-error').textContent = ''; $('#import-hierarchy').value = 'auto'; invalidateImportSource(); $('#import-dialog').showModal();
};
$('#import-format').onchange = () => {
  $('#import-dialog h2').textContent = $('#import-format').value === 'graph-json' ? 'Import a concept graph' : 'Import a SKOS scheme';
  $('#import-file-field .field-label').textContent = $('#import-format').value === 'graph-json' ? 'Graph JSON file' : 'RDF file';
  $('#import-file-field').hidden = $('#import-format').value === 'sparql';
  $('#import-hierarchy').value = 'auto';
  $('#import-sparql-fields').hidden = $('#import-format').value !== 'sparql';
  invalidateImportSource();
};
for (const selector of ['#import-file', '#import-endpoint', '#import-graph']) {
  $(selector).addEventListener('input', invalidateImportSource);
  $(selector).addEventListener('change', invalidateImportSource);
}
$('#import-form').addEventListener('input', invalidateImport);
$('#import-form').addEventListener('change', invalidateImport);
$('#read-import-source').onclick = async () => {
  $('#import-error').textContent = ''; invalidateImportSource(); $('#read-import-source').disabled = true;
  const generation = sourceGeneration;
  try {
    const format = $('#import-format').value;
    const input = { format };
    if (format !== 'sparql') {
      const file = $('#import-file').files[0];
      if (!file) throw new Error('Choose a Turtle or graph JSON file first.');
      if (file.size > 5 * 1024 * 1024) throw new Error('Files are limited to 5 MiB.');
      input.data = await file.text();
    } else {
      input.endpoint = $('#import-endpoint').value;
      if ($('#import-graph').value.trim()) input.graph = $('#import-graph').value.trim();
    }
    if (!sourceCurrent(generation)) return;
    const result = await api('imports/schemes', { method: 'POST', body: JSON.stringify(input) });
    if (!sourceCurrent(generation)) return;
    const choices = new Map();
    for (const item of result.schemes) choices.set(item.uri, item.label ?? item.labels?.map(label => label.value).join(' / ') ?? item.uri);
    if (!choices.size) throw new Error('No declared SKOS schemes were found in this source.');
    importSource = input;
    $('#import-source-scheme').innerHTML = [...choices].map(([uri, label]) => `<option value="${escape(uri)}">${escape(label)} · ${escape(uri)}</option>`).join('');
    $('#import-source-scheme').disabled = false;
  } catch (error) { if (sourceCurrent(generation)) $('#import-error').textContent = error.message; }
  finally { if (sourceCurrent(generation)) $('#read-import-source').disabled = false; }
};
$('#import-form').addEventListener('submit', async event => {
  event.preventDefault(); invalidateImport(); $('#import-error').textContent = '';
  const generation = importGeneration;
  if (!importSource || $('#import-source-scheme').disabled) { $('#import-error').textContent = 'Find and select a source scheme first.'; return; }
  const input = { ...importSource, sourceScheme: $('#import-source-scheme').value,
    schemeId: $('#import-id').value, hierarchy: $('#import-hierarchy').value, language: $('#import-language').value };
  if ($('#import-label').value.trim()) input.label = $('#import-label').value.trim();
  $('#preview-import').disabled = true;
  try {
    const preview = await api('imports/preview', { method: 'POST', body: JSON.stringify(input) });
    if (!importCurrent(generation)) return;
    importPreview = { ...preview, generation };
    $('#import-preview').innerHTML = `<strong>${escape(importPreview.plan.scheme.label)} · ${importPreview.count} terms · ${importPreview.sets?.length ?? 0} collections</strong><p class="help">A new scheme will be added. Source IRIs and SKOS mappings are preserved.</p>${importPreview.warnings.length ? `<div class="import-warnings"><strong>Review omitted data</strong><ul>${importPreview.warnings.map(warning => `<li>${escape(warning)}</li>`).join('')}</ul></div>` : '<p class="help">No import warnings.</p>'}<details><summary>Terms to import</summary><ul>${importPreview.terms.map(term => `<li>${escape(term.label)} · ${term.broader} broader</li>`).join('')}</ul></details>`;
    if (importPreview.analysis) $('#import-preview').insertAdjacentHTML('afterbegin', structureAnalysis(importPreview.analysis));
    if (importPreview.sets?.length) $('#import-preview').insertAdjacentHTML('beforeend', `<details><summary>Collections to import</summary><ul>${importPreview.sets.map(set => `<li>${escape(set.label)} · ${set.recipe ? 'recipe' : set.ordered ? 'ordered' : 'unordered'} · ${set.members.length} explicit members</li>`).join('')}</ul></details>`);
    $('#import-preview').hidden = false; $('#apply-import').hidden = false; $('#apply-import').disabled = importPreview.analysis?.compatible === false;
  } catch (error) { if (importCurrent(generation)) $('#import-error').textContent = error.message; }
  finally { if (importCurrent(generation)) $('#preview-import').disabled = false; }
});
$('#apply-import').onclick = async () => {
  if (!importPreview || !importCurrent(importPreview.generation) || importApplying || importPreview.analysis?.compatible === false) return;
  const { plan, expectedVersion } = importPreview;
  importApplying = true;
  $('#import-form').inert = true;
  try {
    const result = await api('imports/apply', { method: 'POST', body: JSON.stringify({ plan, expectedVersion }) });
    $('#import-dialog').close(); $('#search').value = ''; await refresh(result.term.id);
    notice(`Imported “${result.scheme.label}” with ${result.count} terms.`);
  } catch (error) { $('#import-error').textContent = error.message; invalidateImport(); }
  finally { importApplying = false; $('#import-form').inert = false; }
};
$('#cancel-import').onclick = () => $('#import-dialog').close();
$('#import-dialog').addEventListener('close', () => { if (!$('#import-dialog').open) invalidateImportSource(); });
$('#import-dialog').addEventListener('cancel', event => {
  if (importApplying) event.preventDefault(); else invalidateImportSource();
});

function connectionPanel(term) {
  const edges = [];
  term.broader.forEach(id => edges.push({type:'broader',id}));
  state.terms.filter(other => other.broader.includes(term.id)).forEach(other => edges.push({type:'narrower',id:other.id}));
  const seen = new Set();
  for (const other of state.terms) {
    for (const relation of other.relations) {
      const id = other.id === term.id ? relation.target : relation.target === term.id ? other.id : null;
      const key = relation.type+':'+id;
      if (id && !seen.has(key)) { seen.add(key); edges.push({type:relation.type,id}); }
    }
  }
  return `<section class="term-body concept-connections" aria-label="Concept connections"><h2>Connections <a class="text-button" href="/graph?scheme=${encodeURIComponent(term.scheme)}#${encodeURIComponent(term.id)}">Explore graph ↗</a></h2>${['broader','narrower','related','opposite'].map(type => `<div><strong>${type}</strong> ${edges.filter(e=>e.type===type).map(e=>`<button type="button" class="text-button" data-pick="${escape(e.id)}">${escape(byId(e.id)?.label ?? e.id)}</button>`).join(' · ') || '<span class="help">None</span>'}</div>`).join('')}</section>`;
}

function structureAnalysis(analysis) {
  const names = {tree:'Tree', poly:'Polyhierarchy', graph:'Graph'};
  return `<section id="import-analysis"><h3>${analysis.requested === 'auto' ? 'Auto selected' : 'Selected'}: ${escape(names[analysis.selected])}</h3><p>Recommended: ${escape(names[analysis.recommended])}. ${escape(analysis.reason)}</p><p class="help">${analysis.stats.broaderLinks} broader links · ${analysis.stats.associativeLinks} associative links · ${analysis.stats.multipleParents} ${analysis.stats.multipleParents === 1 ? 'concept' : 'concepts'} with multiple parents · ${analysis.stats.isolated} isolated concepts</p><table><thead><tr><th>Target structure</th><th>Compatibility</th></tr></thead><tbody>${['tree','poly','graph'].map(type=>`<tr><th>${names[type]}</th><td>${analysis.compatibility[type].compatible ? 'Compatible · relationships preserved' : `Incompatible<ul>${analysis.compatibility[type].reasons.map(reason=>`<li>${escape(reason)}</li>`).join('')}</ul>`}</td></tr>`).join('')}</tbody></table><p class="help">Override the target structure above and preview again. No relationship is removed or flattened automatically.</p>${!analysis.compatible ? '<p class="form-error">This selection cannot preserve the source structure. Choose a compatible target or fix the source before importing.</p>' : ''}</section>`;
}
function collectionPanel(term) {
  const sets = (state.sets ?? []).filter(set => set.scheme === term.scheme && !set.recipe);
  return `<section class="section-line field" aria-label="Collection membership"><span class="field-label">Concept sets / collections <a href="/sets?scheme=${encodeURIComponent(term.scheme)}" class="text-button">Manage collections ↗</a></span><div id="term-collections">${sets.map(set=>`<label class="collection-choice"><input type="checkbox" data-term-collection value="${escape(set.id)}" ${set.members.includes(term.id) ? 'checked' : ''}> ${escape(set.label)}${set.ordered ? ' (ordered)' : ''}</label>`).join('') || '<p class="help">No explicit collections in this scheme yet.</p>'}</div><p class="help">Select one or more direct memberships. New members are appended to ordered collections.</p><div id="term-calculated-collections" class="help" aria-live="polite"></div></section>`;
}
async function loadCalculatedCollections(term, token) {
  const version = state.version;
  if (!(state.sets ?? []).some(set => set.scheme === term.scheme)) return;
  try {
    const result = await api(`terms/${encodeURIComponent(term.id)}/collections?at=${version}`);
    if (token !== collectionInfoGeneration || current()?.id !== term.id) return;
    const calculated = result.collections.filter(set => set.included && (set.recipe || set.inherited));
    $('#term-calculated-collections').textContent = calculated.length ? `Calculated membership at #${version}: ${calculated.map(set => set.label + (set.recipe ? ' (recipe)' : ' (nested collection)')).join(', ')}. These memberships follow their definitions and are not changed by the checkboxes.` : '';
  } catch(error) { if (token === collectionInfoGeneration && current()?.id === term.id) $('#term-calculated-collections').textContent = 'Calculated memberships could not be loaded. Direct assignments remain editable.'; }
}
