# seq.design for Claude

See protein design results inside Claude: an interactive structure viewer and a
live metrics table, in the chat, instead of opening a link.

Two parts that work together.

**A remote MCP server** (`server/`) wrapping the seq.design public API. Stateless,
credential pass-through, deployed as a Cloudflare Worker. It holds no keys of its
own: whichever credential header arrives (`X-API-Key` preferred, `Authorization`
also accepted) is forwarded to `public.seq.design/v1` and the result comes
straight back.

**A skill** (`skills/seqdesign-viewer/`) that teaches Claude to publish an
Artifact wired to that server through the Artifact `mcp` capability. The page
calls the connector at view time using the viewer's own credential, so no key and
no design data is ever baked into published HTML.

## Install

Two routes, and you probably want both.

**As a connector** (this is what makes the viewer work). In claude.ai:
Settings, Connectors, Add custom connector. URL `https://mcp.seq.design/mcp`,
and add a request header:

```
X-API-Key: <your seq.design API key>
```

Use `X-API-Key`, not `Authorization`. claude.ai reserves `Authorization` for a
connector's own auth, so a key placed there does not arrive and every call comes
back `401 Missing API key`. The server accepts either header; only one of them
survives the trip. Unlimited custom connectors on Pro and above, one on Free.

`GET /health` echoes which credential headers reached the server, by name and
length but never value, which is the only way to tell from outside whether a
host stripped one.

**If the header never arrives**, use the key-in-path route instead and configure
no headers at all:

```
https://mcp.seq.design/k/<your seq.design API key>/mcp
```

A path segment survives hosts that drop or rewrite custom headers. The cost is
real: paths are logged where headers are not, so scope a key used this way to
reads and rotate it freely. Prefer headers, or OAuth, where they work.

**As a plugin** (adds the skill and wires the same server into Claude Code):

```
/plugin marketplace add coreyhowe999/seqdesign-mcp
/plugin install seqdesign
```

In claude.ai or the desktop app, the same repo goes in under Customize →
Plugins → Add marketplace. Plugins installed from the Claude Code CLI stay on
that machine and do not sync to your account, so add it on the web side too if
you want the skill available in the app, which is where artifacts render.

The plugin prompts for your API key and stores it in secure storage. Create a key
at seq.design; it needs the `jobs:read` scope.

## Tools

Twelve tools. Two of them spend money and say so in their annotations; the rest
are reads.

| Tool | | What it does |
|---|---|---|
| `list_engines` | | 23 engines, with each one's hotspot dialect and target forms |
| `get_engine` | | Full schema, with the numbering dialect and chain convention hoisted to the top |
| `estimate_cost` | | What a run would cost. No key needed, spends nothing |
| `get_pricing` | | The whole rate card. No key needed |
| `list_jobs` | | Recent jobs with status and cost |
| `get_job` | | One job. Read `finished`, not `terminal` |
| `submit_design` | **$** | Queue a run. Estimates first and reports the figure |
| `cancel_job` | **$** | Stop a run. Work already done is still billed |
| `get_results` | UI | Distributions, consensus ranking, and the design table |
| `list_structures` | | Structure records, no coordinates |
| `get_structure` | UI | Coordinates for one design, gunzipped |
| `get_credits` | | Balance and the per-key spend caps |

Nothing under `/v1/keys` is exposed. A read of that endpoint succeeds with no
key-management scope, so if the write paths are equally ungated a leaked key
could mint itself an uncapped replacement.

## What the model sees, and what the view gets

Every result splits in two. A small summary goes to the model in `content` and
`structuredContent`; the bulk — 984 design rows, a protein's coordinates —
rides in result `_meta`, which the MCP Apps spec forwards to the view and keeps
out of model context.

In practice: 200 designs is 5 KB to the model and 200 full rows to the widget.
Sequences never appear in the summary at all, including the consensus block,
whose `design_key` field *is* the raw peptide sequence upstream.

## Views

Two widget resources, served as MCP Apps at `ui://seqdesign/designs/v1` and
`ui://seqdesign/structure/v1`:

- **Design pool** — score distributions, a scatter of any two live metrics, and
  a sortable table. Which metrics are "live" comes from the platform's own read
  on them, not a guess: the dataframe says which an engine did not produce,
  which are unreliable, and which compare across engines.
- **Structure** — 3Dmol with a clickable per-chain sequence and the cross-chain
  interface computed in the browser from heavy-atom contacts at 4.5 Å.

Both declare `_meta.ui.resourceUri` **and** the deprecated flat
`_meta["ui/resourceUri"]`. Anthropic's SDK writes both; a nested-only
declaration silently shows no widget on any host still reading the old key.
Both also declare `visibility: ["model","app"]`, because claude.ai swaps to a
sandbox file pointer above ~150,000 characters and the widget then never
hydrates — fetch-on-demand from the view is the documented way out, and
`["model"]` alone forecloses it.

Widgets render on mobile, Claude Desktop, ChatGPT and VS Code. On claude.ai web
with a custom connector they currently fall back to text
([claude-ai-mcp#61](https://github.com/anthropics/claude-ai-mcp/issues/61)),
which is why `skills/seqdesign-viewer/` still ships: it publishes an artifact
that calls the same connector and works there today.

## Develop

```
cd server && npm install
npm run dev                  # wrangler dev
npm run deploy               # wrangler deploy
```

Tests run the real Worker handler against the live API. Node 22 supplies every
global the Workers runtime does, so there is no build step:

```
node --experimental-strip-types scripts/smoke.ts [job_id]
node --experimental-strip-types scripts/check-template.ts [job_id]
```

`smoke.ts` exercises the JSON-RPC surface, auth failures, gzip decompression and
the error paths. `check-template.ts` parses the artifact template and runs its
column-selection logic against real result rows, asserting that no sequence
column can reach the table.

Both read `SEQDESIGN_API_KEY` from the environment, or from the file named by
`SEQDESIGN_ENV_FILE`. Use `SEQDESIGN_KEY_VAR` to read a differently named
variable. If your env file holds keys for more than one seq.design account, name
the one you want: a key from the wrong account authenticates fine and then 404s
on every job.

## Things that will bite you

- **Structure objects are gzipped and served as `application/octet-stream` with
  no `Content-Encoding`.** `fetch()` will not decompress them. The server does it
  explicitly.
- **`structure_fetch_url` is often empty.** `structure_url` is the real one.
- **Structure URLs are public.** They are direct R2 objects and return 200 with
  no credential at all. Anyone with the URL has the coordinates. That is a
  property of the API, not of this server, and it matters for unpublished work.
- **Results rows and structures are not 1:1.** Join on `design_id`.
- **`Authorization` does not survive a claude.ai custom connector.** Use
  `X-API-Key`. This cost a full debugging round: the page rendered, the
  connector resolved, the call reached the Worker, and seq.design still said
  the key was missing.
- **Artifacts cannot `fetch()` arbitrary origins.** The `mcp` capability is the
  only live data path. External scripts are limited to cdnjs and jsdelivr, and
  stylesheets to Google Fonts, which is why the viewer is 3Dmol.js rather than
  Mol*: Mol*'s plugin UI needs its own stylesheet.
