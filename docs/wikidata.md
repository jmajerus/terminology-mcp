# Wikidata links and the mirror

Terms can link to Wikidata items, for example a `generative-systems` system
to its item by `exactMatch`. A link is the entity IRI,
`http://www.wikidata.org/entity/Q138457287`, not the wiki page URL. The editor
also recognises `https://www.wikidata.org/wiki/Q…` when one is pasted.

A link is a cross-reference, never an identifier. Consumers key on our slugs,
so a Wikidata merge or bad edit can't break them.

## The mirror

Nothing calls Wikidata while serving. A refresh copies what we need into one
named graph, `urn:wikidata:graph:mirror`, on the shared LAN Oxigraph
(`oxigraph.localdomain`). The editor and `get_term` read that graph to show a
link's label and description, as they do for WordNet.

The graph holds:
- every Wikidata item any active term links to, in any scheme (provisional
  terms wait until they are confirmed);
- AI products discovered from our providers (below);
- the developers of both, with their parent organisations.

For each item it keeps:
- the English label, description and aliases;
- type (P31), developer (P178/P176), official website (P856) and inception
  (P571);
- parent organisation and owner (P749/P127);
- `owl:sameAs` when Wikidata has merged the item into another.

That's a few thousand triples, so it doesn't burden the shared server the way
WordNet would. Concept Clusters' queries read only its own graphs.

### Refreshing

```sh
npm run wikidata:refresh                   # dry run: prints the report only
npm run wikidata:refresh -- --apply        # also replaces the mirror graph
npm run wikidata:refresh -- --json report.json
```

A refresh does three things:
- reads the terms from the editor (`--terminology`, default `TERMINOLOGY_URL`
  or the LAN editor);
- asks query.wikidata.org about a dozen times, a second apart, retrying on 429;
- with `--apply`, replaces the graph with an HTTP PUT.

Run it weekly. There is no timer yet.

| Setting | Default |
| --- | --- |
| `--mirror` / `WIKIDATA_MIRROR_SPARQL` | `http://oxigraph.localdomain:7878` (`off` disables lookups in the server) |
| `--graph` / `WIKIDATA_MIRROR_GRAPH` | `urn:wikidata:graph:mirror` |
| `--discover <scheme>` (repeatable) | `generative-systems` |
| `WIKIDATA_USER_AGENT` | A generic tool name, with no owner details |

### The report

The report changes nothing on its own. It lists findings for the owner to
review:

- **missing**: a linked item Wikidata no longer has.
- **redirected**: Wikidata merged the linked item into another. Relink the
  term.
- **label**, **description**, **website**, **developer**: changed since the
  last refresh. Most vandalism is reverted within hours, so it rarely reaches a
  weekly refresh. Anything that does shows up here.
- **website-mismatch**: a term's `homepage` link and Wikidata's official
  website are on different sites. Checked only for `exactMatch` links.
- **developer-mismatch**: a system's provider is neither Wikidata's developer
  nor that developer's parent organisation or owner. Checked only for
  `exactMatch` links. For example, Gemini's developer is a Google division,
  which passes, and Copilot's is GitHub, owned by Microsoft, which also passes.
- **Newly discovered**: items discovered for the first time that no term links
  to. Each is a candidate for a new system, or one to ignore.

Discovery looks for items whose type (direct P31) is chatbot, conversational
AI, generative AI chatbot or agent harness, and whose developer is one of the
discovery scheme's providers or a subsidiary of one. A provider is a top term
with an exact or close Wikidata link. Language models are left out, because
models come from models.dev.

## Homepage and see-also links

Two link kinds point at pages about the term's subject, not at concepts (see
[skos.md](skos.md)):
- `homepage` (`foaf:homepage`) is the subject's own site;
- `seeAlso` (`rdfs:seeAlso`) is another page about it, such as a package or a
  source repository.

They are vendor-controlled, so they corroborate Wikidata, and they cover
subjects Wikidata lacks.

## Items Wikidata lacks

If Wikidata has no item for something we link to, draft one with its sources
as QuickStatements and let a person review and submit it. Gemini CLI, Muse and
Muse Code had no item as of 2026-11-25. Do this by hand, a few items at a time;
mass creation needs bot approval. Link the term once the next refresh has
mirrored the new item.
