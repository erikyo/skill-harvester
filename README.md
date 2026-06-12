# skill-harvester 🌿

> AI-powered CLI that scrapes API documentation and turns it into structured
> `SKILL.md` files for coding agents.

`skill-harvester` helps you turn large, messy documentation sites into compact,
agent-friendly skills. It discovers documentation pages, lets you review and
focus the crawl, groups pages into chapters, and generates a clean `SKILL.md`
plus Markdown reference files.

---

## What it does

1. **Discovers** documentation pages from one or more seed URLs by parsing sidebars, navigation menus, and same-origin links.
2. **Lets you review acquisition** before processing, so you can add missing documentation URLs if the crawler did not find everything.
3. **Supports focused skills**, allowing you to target a specific topic such as “API only”, “webhooks”, “authentication”, or a specific documentation URL.
4. **Categorises** pages using Ollama + Gemma so you can select only the chapters you want.
5. **Lets you choose the reference layout**, from compact category files to fully expanded page files.
6. **Keeps large documentation sets manageable** with a **Keep relevant** mode that expands only important pages and lists the rest in the category index.
7. **Summarises** selected pages into terse, developer-focused Markdown references.
8. **Generates** a master `SKILL.md` index with critical rules, quick-reference patterns, gotchas, and links to the generated reference files.

The output drops into a `skills/` directory, or any directory you choose, and is
ready to be loaded by coding agents that support skill files.

---

## Requirements

| Dependency | Min version | Notes |
|------------|-------------|-------|
| Node.js | 18+ | Required for native ESM and modern fetch tooling. |
| Ollama | Any recent version | Must be running locally or reachable through `OLLAMA_HOST`. |
| `gemma4` | Pulled locally | Default model: `ollama pull gemma4`. |

Other local models such as `llama3.2` or `qwen2.5-coder` can also work well.

---

## Install

```bash
# Clone or copy this folder, then:
npm install

# Use directly
node index.js <url>

# Or install globally
npm install -g .
skill-harvester <url>
```

---

## Usage

```bash
# Single documentation site
skill-harvester https://developers.facebook.com/docs/instagram-platform

# Multiple sites in one run
skill-harvester https://platform.openai.com/docs \
                https://docs.anthropic.com

# Override model
skill-harvester --model=llama3.2 https://docs.stripe.com

# Limit pages per domain (default: 400)
skill-harvester --max=80 https://docs.github.com

# Custom output directory
skill-harvester --out=./my-skills https://docs.example.com

# Request English documentation explicitly
skill-harvester --lang=en https://developers.facebook.com/docs/instagram-platform

# Focus the generated skill on a specific topic
skill-harvester --focus="API only" https://developers.facebook.com/docs/instagram-platform

# Focus using a documentation URL
skill-harvester --focus="https://developers.facebook.com/docs/instagram-platform/instagram-api" \
                https://developers.facebook.com/docs/instagram-platform

# Combine language, focus, model, and output directory
skill-harvester --lang=en \
                --focus="Instagram API only" \
                --model=gemma4 \
                --out=./skills \
                https://developers.facebook.com/docs/instagram-platform
```

---

## Interactive workflow

After the initial crawl, `skill-harvester` walks you through a few interactive
steps so the generated skill does not depend only on the first automatic crawl.

### 1. Documentation acquisition review

The tool first shows how many pages were discovered and previews the first
results.

You can confirm that the acquisition is complete, or paste additional
documentation URLs. When you add URLs, the tool crawls their child pages and
merges them into the current page list.

This is useful when a documentation site has sparse navigation, hidden sections,
or important pages outside the initial sidebar.

### 2. Optional focus

You can optionally provide a focus instruction before categorisation.

Examples:

```txt
API only
Authentication and permissions
Webhooks
Publishing endpoints
https://developers.facebook.com/docs/instagram-platform/instagram-api
```

The focus is passed to categorisation, page extraction, relevance filtering, and
final index generation. This helps when a broad documentation platform contains
many unrelated sections but you only need one area.

### 3. Category selection

The tool groups discovered pages into high-level categories and lets you choose
which ones to include.

```txt
Which categories would you like to include in the skill?

◉ Getting Started and Setup  (5 pages)
◉ Authentication and Access  (3 pages)
◉ Content Management and Publishing  (5 pages)
◉ API Integration Methods  (4 pages)
◉ Advanced Features and Use Cases  (4 pages)
◉ Platform Utilities  (2 pages)
```

### 4. Reference layout

You can choose how reference files should be written:

```txt
How should the reference docs be written?

❯ Compact each chapter/category into one file
  Expand every chapter into one file per page
  Keep relevant pages expanded, list the rest in each category index
  Compact everything into a single reference file
  Choose which chapters to expand
```

For large documentation sets, **Keep relevant** is usually the best option. It
avoids creating dozens of tiny files while still preserving links to every
discovered page.

---

## Reference layout modes

### Compact by category

Creates one file per selected category:

```txt
references/
├── authentication.md
├── publishing.md
└── webhooks.md
```

This is the original behaviour and works well for small or medium documentation
sets.

### Expanded

Creates one file per source page inside each category:

```txt
references/
└── authentication/
    ├── index.md
    ├── access-tokens.md
    ├── permissions.md
    └── app-review.md
```

This is useful when every page contains important implementation details.

### Keep relevant

Creates standalone files only for pages that the AI considers most useful for
implementation. Pages considered less relevant are not discarded: they remain
listed in the category `index.md`.

```txt
references/
└── authentication/
    ├── index.md
    ├── access-tokens.md
    └── permissions.md
```

The category index contains both expanded references and index-only pages:

```md
## Expanded reference pages

- `./access-tokens.md` — Access Tokens
- `./permissions.md` — Permissions

## Index-only pages

- [Glossary](https://example.com/docs/glossary) — Broad reference page; listed for completeness.
- [Overview](https://example.com/docs/overview) — Introductory page; not expanded as a standalone reference.
```

This mode is designed for large documentation sets where choosing between one
huge file and dozens of page files would be too limiting.

### Single reference file

Creates one large reference file:

```txt
references/
└── all.md
```

This can be useful for small docs, but it may become hard to navigate for larger
platforms.

### Mixed

Lets you manually choose which categories should be expanded into one file per
page. Other categories remain compact.

---

## Output structure

The generated structure depends on the layout mode you choose. A mixed output can
look like this:

```txt
skills/
└── instagram-platform/              ← slugified product name
    ├── SKILL.md                      ← master index loaded by your agent
    └── references/
        ├── authentication.md          ← compact category file
        ├── webhooks.md                ← compact category file
        └── instagram-api/             ← expanded or keep-relevant category
            ├── index.md               ← category index
            ├── media-publishing.md    ← expanded relevant page
            ├── comments.md            ← expanded relevant page
            └── insights.md            ← expanded relevant page
```

Depending on the selected layout, references may be written as:

- one file per category,
- one file per source page,
- one large `references/all.md` file,
- or a relevance-filtered structure where only important pages become standalone
  files and the rest stay listed in the category index.

### `SKILL.md` index

Contains:

- YAML frontmatter with `name` and `description` for agent skill-loader triggering.
- **Critical rules** — the 5-10 things a developer must never forget.
- **Quick-reference patterns** — ready-to-run or easy-to-adapt code snippets.
- **Category index** — links to generated reference files.
- **Gotchas** — non-obvious surprises across the API, SDK, or platform.

### `references/*.md`

Reference files contain AI-summarised pages with:

- what the page does,
- key concepts, limits, quotas, and constraints,
- usage patterns and code examples,
- parameters or field tables when relevant,
- errors and edge cases.

### Category `index.md` files

Expanded and keep-relevant categories include an `index.md` file. In expanded
mode, this file lists the generated page references. In keep-relevant mode, it
also lists index-only pages that were discovered but not expanded.

---

## CLI flags

| Flag | Default | Description |
|------|---------|-------------|
| `--model=<name>` | `gemma4` | Override the Ollama model. |
| `--max=<n>` | `400` | Maximum number of pages to discover per domain. |
| `--out=<dir>` | `./skills` | Output directory for generated skills. |
| `--lang=<code>` | `en` | Preferred documentation language, sent through `Accept-Language` and supported site-specific hints. |
| `--focus=<text-or-url>` | empty | Optional focus instruction or documentation URL used to target the generated skill. |

---

## Environment variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `SKILL_HARVESTER_MODEL` | `gemma4` | Ollama model to use. |
| `OLLAMA_HOST` | `http://localhost:11434` | Ollama server URL. |
| `MAX_PAGES` | `400` | Max pages per domain. |
| `SKILL_HARVESTER_LANG` | `en` | Preferred documentation language. |
| `SKILL_HARVESTER_FOCUS` | empty | Optional default focus instruction. |


# rule-harvester 🛠️

AI-powered codebase → rules file generator.

Scans a local project directory with a local LLM (via Ollama) and produces structured **RULES.md** files with project-specific instructions — tech stack, architectural boundaries, naming conventions, anti-patterns, and copy-paste code starters — so AI coding agents generate high-quality, on-pattern output.

Sister tool to **skill-harvester**, which does the same from web documentation URLs.

---

## How it works

| Phase | What happens |
|-------|-------------|
| 1 — Discover | Walks the directory tree, collects files, skips noise (`node_modules`, `dist`, etc.) |
| 2 — Detect structure | AI reads key config files + directory tree and identifies tech stack, architecture, and logical categories |
| 3 — Select categories | Interactive checklist: pick which modules/layers to include |
| 4 — Analyse files | AI reads each source file and extracts exports, patterns, dependencies, and constraints |
| 5 — Generate rules | AI synthesises all analyses into a single opinionated RULES.md |
| 6 — Write output | `RULES.md` + per-category `references/*.md` files written to disk |

Runs are checkpointed — if interrupted, re-running resumes from where it left off.

---

## Output structure

```
rules/
└── my-project/
    ├── RULES.md              ← main rules file (load this into your AI agent)
    └── references/
        ├── api-routes.md
        ├── data-models.md
        ├── auth.md
        └── ...
```

**RULES.md** contains:
- Project overview and golden rule
- Tech stack & exact versions
- Non-negotiable coding rules (grounded in the actual code)
- Code style & formatting conventions
- Architectural boundaries
- Copy-paste starter snippets
- File/directory conventions
- Environment variable requirements
- Testing rules
- Anti-pattern list

---

## Installation

```bash
# Clone or copy into your tools directory
cd rule-harvester
npm install

# Optional: install globally
npm install -g .
```

Requires [Ollama](https://ollama.com) running locally with a capable model:
```bash
ollama pull gemma4   # default model
ollama serve
```

---

## Usage

```bash
# Analyse a project
rule-harvester ./my-project

# Focus on a specific area
rule-harvester --focus="API layer and auth only" ./my-project

# Use a different model
rule-harvester --model=llama3.2 ./my-project

# Analyse multiple projects
rule-harvester ./frontend ./backend

# Custom output directory
rule-harvester --out=./my-rules ./my-project

# Force full re-analysis (ignore checkpoint)
rule-harvester --fresh ./my-project
```

---

## Flags

| Flag | Default | Description |
|------|---------|-------------|
| `--model=<name>` | `gemma4` | Ollama model to use |
| `--max=<n>` | `300` | Max files to index |
| `--out=<dir>` | `./rules` | Output directory |
| `--focus=<text>` | *(none)* | Constrain analysis to a topic |
| `--fresh` | `false` | Ignore existing checkpoints |

---

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OLLAMA_HOST` | `http://localhost:11434` | Ollama server URL |
| `SKILL_WRITER_MODEL` | `gemma4` | Default model |
| `MAX_FILES` | `300` | Max files per project |
| `MAX_FILE_SIZE` | `81920` | Max file size in bytes (80 KB) |
| `SKILL_WRITER_FOCUS` | *(none)* | Pre-set focus |

---

## Comparison with skill-harvester

| | skill-harvester | rule-harvester |
|---|---|---|
| **Source** | Web documentation URLs | Local codebase path |
| **Output** | `SKILL.md` — how to USE an API/library | `RULES.md` — how to WRITE CODE in a project |
| **Audience** | Any developer using an external API | AI agents working inside a specific repo |
| **Main value** | API reference knowledge | Project conventions and boundaries |


---

## How the prompts work

The tool uses four system prompts.

**1. Structure Analyser** — sent once per documentation set  
Receives all discovered navigation links and returns a JSON categorisation. It
groups related pages, caps the number of categories, and ensures every page is
assigned.

**2. Relevance Filter** — used only in **Keep relevant** mode  
Receives the selected categories and their pages. It decides which pages should
become standalone reference files and which pages should remain index-only.
Index-only pages are never discarded: they are written into the category
`index.md`.

**3. Page Extractor** — sent per page that should be summarised  
Receives title, scraped text, code blocks, and optional focus instructions. It
produces a fixed-schema Markdown summary: what it does, key concepts, usage
pattern, parameters table, errors, and see-also topics.

**4. Index Writer** — sent once at the end  
Receives the product name, summaries, focus instruction, and exact reference file
plan. It writes the final `SKILL.md` with critical rules, quick-reference
patterns, gotchas, and links to the generated reference files.

---

## Tips

- Use **Keep relevant** for large documentation sets. It prevents the skill from becoming either one giant file or dozens of tiny files.
- Use `--focus` when generating skills from broad platforms such as Meta, Google, Stripe, AWS, or GitHub.
- Use `--lang=en` when documentation sites localise automatically based on geolocation or browser language.
- Index-only pages are not lost. They remain linked in the category `index.md` so the generated skill still shows the full documentation map.
- `gemma4` is the default and works well for structured output. `llama3.2` or `qwen2.5-coder` may also work well and can be faster depending on your hardware.
- If a site has very little navigation, the scraper falls back to crawling all same-origin links. In that case, lower `--max` if the crawl becomes too broad.
- For sites behind authentication, you may need a proxy or custom fetch layer that injects cookies or headers. That is currently outside the default scraper.
- Run the tool on documentation you use often, then point your coding agent at the generated `SKILL.md`.

---

## Notes and limitations

- The scraper is intentionally generic and relies on common documentation layouts such as sidebars, nav menus, `main`, `article`, and `body` content.
- JavaScript-heavy documentation sites may expose less content to the scraper if the important content is rendered only client-side.
- The AI summaries are only as good as the fetched source text. Always check generated references before using them for critical integrations.
- Large documentation sites can generate many model calls. Use `--max`, `--focus`, and **Keep relevant** to control cost, speed, and output size.
