# skill-harvester 🌿

> AI-powered CLI that scrapes API documentation and turns it into structured
> `SKILL.md` files for coding agents.

---

## What it does

1. **Discovers** all pages in a documentation site by parsing the sidebar / navigation.
2. **Categorises** them using Ollama + Gemma so you see the big picture.
3. **Asks you** which categories to include — you pick, the rest is skipped.
4. **Summarises** each page into a terse, developer-focused Markdown reference.
5. **Generates** a master `SKILL.md` index with critical rules, quick-reference
   patterns, and links to per-category reference files.

The output drops into a `skills/` directory (or any directory you choose) and is
ready to be loaded by any coding agent that supports skill files.

---

## Requirements

| Dependency | Min version |
|------------|-------------|
| Node.js    | 18+         |
| Ollama     | any recent  |
| `gemma3`   | pulled locally (`ollama pull gemma3`) |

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

# Limit pages per domain (default: 40)
skill-harvester --max=20 https://docs.github.com

# Custom output directory
skill-harvester --out=./my-skills https://docs.example.com
```

---

## Output structure

```
skills/
└── instagram-platform/        ← slugified product name
    ├── SKILL.md                ← master index (load this in your agent)
    └── references/
        ├── authentication.md
        ├── media-api.md
        ├── webhooks.md
        └── …
```

### `SKILL.md` (index)

Contains:
- YAML frontmatter with `name` and `description` (for agent skill-loader triggering)
- **Critical rules** — the 5-10 things a developer must never forget
- **Quick-reference patterns** — ready-to-run code snippets
- **Category index** — links to every reference file
- **Gotchas** — non-obvious surprises across the whole API

### `references/*.md` (per-category)

Each file contains AI-summarised pages with:
- What it does (the "why")
- Key concepts (limits, quotas, constraints)
- Usage patterns (code)
- Parameters / field tables
- Errors and edge cases

---

## Environment variables

| Variable                  | Default                    | Purpose                     |
|---------------------------|----------------------------|-----------------------------|
| `SKILL_HARVESTER_MODEL`   | `gemma3`                   | Ollama model to use         |
| `OLLAMA_HOST`             | `http://localhost:11434`   | Ollama server URL           |
| `MAX_PAGES`               | `40`                       | Max pages per domain        |

---

## How the prompts work

The agent uses three carefully tuned system prompts:

**1. Structure Analyser** — sent once per URL  
Receives all discovered nav links and returns a JSON categorisation. Designed to
group related pages, cap at 10 categories, and ensure every page is assigned.

**2. Page Extractor** — sent per page  
Receives title + scraped text + code blocks. Produces a fixed-schema Markdown
summary: what it does, key concepts, usage pattern, parameters table, errors.
No marketing fluff. Terse and precise.

**3. Index Writer** — sent once at the end  
Receives the product name + all summaries concatenated. Writes the final
`SKILL.md` with critical rules, quick-reference patterns, and the category index.
Designed to produce something an AI agent can read as a single authoritative source.

---

## Tips

- **Gemma3** (the default) is good at structured output. `llama3.2` or `qwen2.5-coder`
  also work well and may be faster.
- If a site has very little navigation, the scraper falls back to crawling all
  same-origin links — you may want to lower `--max` in that case.
- For sites behind auth (Stripe, GitHub with private repos, etc.) you'll need to
  set cookies via a proxy — out of scope for this tool.
- Run on a docs site you use daily, then point your coding agent at the
  `SKILL.md` — it will start citing correct API syntax immediately.
