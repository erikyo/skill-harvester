#!/usr/bin/env node

/**
 * skill-harvester — AI-powered documentation → skill file generator
 * Uses Ollama + gemma4 (or any local model) to scrape docs and produce
 * structured SKILL.md files for coding agents.
 *
 * Usage:
 *   skill-harvester <url> [url2 url3 ...]
 *   skill-harvester https://developers.facebook.com/docs/instagram-platform
 */

import {Ollama} from 'ollama';
import * as cheerio from 'cheerio';
import fetch from 'node-fetch';
import chalk from 'chalk';
import ora from 'ora';
import inquirer from 'inquirer';
import fs from 'fs/promises';
import path from 'path';
import {fileURLToPath} from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── CONFIG ──────────────────────────────────────────────────────────────────

const CONFIG = {
  model: process.env.SKILL_HARVESTER_MODEL || 'gemma4',
  ollamaHost: process.env.OLLAMA_HOST || 'http://localhost:11434',
  maxPagesPerDomain: parseInt(process.env.MAX_PAGES || '1000'),
  concurrency: 3,
  fetchTimeout: 15_000,
  language: process.env.SKILL_HARVESTER_LANG || 'en',
  focus: process.env.SKILL_HARVESTER_FOCUS || '',
  stateDirName: '.skill-harvester',
  userAgent:
    'Mozilla/5.0 (compatible; SkillHarvester/1.0; documentation-indexer)',
};

// ─── OLLAMA CLIENT ────────────────────────────────────────────────────────────

const ollama = new Ollama({host: CONFIG.ollamaHost});

async function chat(systemPrompt, userContent, {json = false} = {}) {
  const messages = [
    {role: 'system', content: systemPrompt},
    {role: 'user', content: userContent},
  ];
  const response = await ollama.chat({
    model: CONFIG.model,
    messages,
    options: {temperature: 0.2},
    ...(json ? {format: 'json'} : {}),
  });
  return response.message.content.trim();
}

// ─── HELPERS ──────────────────────────────────────────────────────────────────

function log(msg) {
  console.log(chalk.cyan('  →'), msg);
}

function warn(msg) {
  console.log(chalk.yellow('  ⚠'), msg);
}

function success(msg) {
  console.log(chalk.green('  ✔'), msg);
}

function section(msg) {
  console.log('\n' + chalk.bold.white(msg));
}

function indent(msg) {
  console.log(chalk.gray('    ') + msg);
}

/** Sleep utility */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Normalise a URL relative to a base */
function resolveUrl(href, base) {
  try {
    return new URL(href, base).href;
  } catch {
    return null;
  }
}

/** Strip query-strings and hash from a URL */
function canonicalUrl(url) {
  try {
    const u = new URL(url);
    u.search = '';
    u.hash = '';
    return u.href;
  } catch {
    return url;
  }
}

/** Create a compact, readable label from a URL path */
function labelFromUrl(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    const last = parts.at(-1) || u.hostname;
    return last.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  } catch {
    return url;
  }
}

/** Extract a readable title from HTML, falling back to a URL-derived label */
function extractHtmlTitle(html, url) {
  const $ = cheerio.load(html);
  return (
    $('title').text().trim() ||
    $('h1').first().text().trim() ||
    labelFromUrl(url)
  ).replace(/\s+/g, ' ');
}

/** Normalise a language tag for fetching docs, e.g. en_US → en-us */
function normaliseLanguage(language) {
  const raw = String(language || 'en').trim();
  if (!raw) return 'en';
  return raw.replace('_', '-').toLowerCase();
}

/** Build an Accept-Language header from a short language code */
function languageToAcceptHeader(language) {
  const normalised = normaliseLanguage(language);
  const base = normalised.split('-')[0] || 'en';

  // Good defaults for the common short forms used by documentation sites.
  const defaults = {
    en: 'en-US,en;q=0.9',
    it: 'it-IT,it;q=0.9,en;q=0.8',
    fr: 'fr-FR,fr;q=0.9,en;q=0.8',
    de: 'de-DE,de;q=0.9,en;q=0.8',
    es: 'es-ES,es;q=0.9,en;q=0.8',
    pt: 'pt-BR,pt;q=0.9,en;q=0.8',
  };

  if (defaults[normalised]) return defaults[normalised];
  if (normalised === base) return `${base},en;q=0.8`;
  return `${normalised},${base};q=0.9,en;q=0.8`;
}

/** Convert a language tag to the locale format used by Meta docs */
function languageToMetaLocale(language) {
  const normalised = normaliseLanguage(language);
  const [base, region] = normalised.split('-');
  const defaults = {
    en: 'en_US',
    it: 'it_IT',
    fr: 'fr_FR',
    de: 'de_DE',
    es: 'es_ES',
    pt: 'pt_BR',
    ja: 'ja_JP',
    ko: 'ko_KR',
    zh: 'zh_CN',
  };

  if (region) return `${base}_${region.toUpperCase()}`;
  return defaults[base] || 'en_US';
}

/** Add site-specific language hints where known, without changing canonical URLs */
function withLanguagePreference(url) {
  try {
    const u = new URL(url);

    // Meta developer docs often respect the locale query param more reliably
    // than Accept-Language, especially when geolocation suggests another locale.
    if (u.hostname.endsWith('developers.facebook.com')) {
      u.searchParams.set('locale', languageToMetaLocale(CONFIG.language));
    }

    return u.href;
  } catch {
    return url;
  }
}

/** Parse one or more URLs from free-form user input */
function extractUrls(input) {
  const matches = String(input || '').match(/https?:\/\/[^\s,]+/g) || [];
  return matches.map((url) => url.replace(/[).,;]+$/g, ''));
}

/** Merge and deduplicate page lists by canonical URL */
function mergePageLists(...pageLists) {
  const merged = [];
  const seen = new Set();

  for (const pages of pageLists) {
    for (const page of pages || []) {
      if (!page?.url) continue;
      const key = canonicalUrl(page.url);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({...page, url: key});
    }
  }

  return merged;
}

/** Ensure slugs are unique inside the same folder */
function makeUniqueSlug(baseSlug, seenSlugs) {
  const fallback = baseSlug || 'page';
  let slug = fallback;
  let counter = 2;

  while (seenSlugs.has(slug)) {
    slug = `${fallback}-${counter}`;
    counter += 1;
  }

  seenSlugs.add(slug);
  return slug;
}

/** Fetch a page with a timeout and return { html, finalUrl } or null */
async function fetchPage(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.fetchTimeout);
  try {
    const res = await fetch(withLanguagePreference(url), {
      signal: controller.signal,
      headers: {
        'User-Agent': CONFIG.userAgent,
        'Accept-Language': languageToAcceptHeader(CONFIG.language),
      },
      redirect: 'follow',
    });
    if (!res.ok) return null;
    const html = await res.text();
    return {html, finalUrl: res.url};
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ─── PERSISTENCE / RESUME HELPERS ─────────────────────────────────────────────

function nowIso() {
  return new Date().toISOString();
}

function getStateDir(skillDir) {
  return path.join(skillDir, CONFIG.stateDirName);
}

function getStatePath(skillDir) {
  return path.join(getStateDir(skillDir), 'state.json');
}

async function pathExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonFile(filePath, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf-8'));
  } catch {
    return fallback;
  }
}

async function writeJsonAtomic(filePath, value) {
  await fs.mkdir(path.dirname(filePath), {recursive: true});
  const tmpPath = `${filePath}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(value, null, 2), 'utf-8');
  await fs.rename(tmpPath, filePath);
}

async function loadRunState(skillDir) {
  return readJsonFile(getStatePath(skillDir), null);
}

async function saveRunState(skillDir, state) {
  state.updatedAt = nowIso();
  await writeJsonAtomic(getStatePath(skillDir), state);
}

function summariesMapToPlain(summaries) {
  const plain = {};
  for (const [categoryName, entries] of summaries.entries()) {
    plain[categoryName] = entries;
  }
  return plain;
}

function plainToSummariesMap(plain = {}) {
  const summaries = new Map();
  for (const [categoryName, entries] of Object.entries(plain || {})) {
    summaries.set(categoryName, Array.isArray(entries) ? entries : []);
  }
  return summaries;
}

function upsertSummaryEntry(summaries, categoryName, entry) {
  const entries = summaries.get(categoryName) || [];
  const index = entries.findIndex((item) => item.pageIndex === entry.pageIndex);
  if (index >= 0) entries[index] = entry;
  else entries.push(entry);
  entries.sort((a, b) => a.pageIndex - b.pageIndex);
  summaries.set(categoryName, entries);
}

function removeExistingHarvesterComment(content) {
  return String(content || '').replace(
    /<!--\s*This is the documentation automatically transcribed using skill-harvester[\s\S]*?-->\s*/i,
    ''
  );
}

function escapeYamlString(value) {
  return String(value || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildSkillSourceComment(sourceUrl) {
  return [
    '<!--',
    `This is the documentation automatically transcribed using skill-harvester from ${sourceUrl}`,
    `skill-harvester-source-url: ${sourceUrl}`,
    `skill-harvester-generated-at: ${nowIso()}`,
    `skill-harvester-language: ${CONFIG.language}`,
    `skill-harvester-model: ${CONFIG.model}`,
    '-->',
  ].join('\n');
}

function injectSkillMetadata(indexContent, sourceUrl) {
  const comment = buildSkillSourceComment(sourceUrl);
  const content = removeExistingHarvesterComment(indexContent).trimStart();

  if (!content.startsWith('---')) {
    return `${comment}\n\n${content}`;
  }

  const frontmatterEnd = content.indexOf('\n---', 3);
  if (frontmatterEnd === -1) {
    return `${comment}\n\n${content}`;
  }

  let frontmatter = content.slice(3, frontmatterEnd).trim();
  const rest = content.slice(frontmatterEnd + 4).trimStart();

  frontmatter = frontmatter
    .split('\n')
    .filter((line) => !/^source_url\s*:/i.test(line.trim()))
    .join('\n')
    .trim();

  const sourceLine = `source_url: "${escapeYamlString(sourceUrl)}"`;
  const updatedFrontmatter = frontmatter ? `${frontmatter}\n${sourceLine}` : sourceLine;

  return `---\n${updatedFrontmatter}\n---\n\n${comment}\n\n${rest}`;
}

function extractSourceUrlFromSkill(content) {
  const text = String(content || '');
  const patterns = [
    /skill-harvester-source-url:\s*(https?:\/\/[^\s]+)/i,
    /^source_url:\s*["']?([^"'\n]+)["']?\s*$/im,
    /skill-harvester from\s+(https?:\/\/[^\s<]+)/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match?.[1]) return match[1].trim().replace(/[).,;]+$/g, '');
  }

  return null;
}

async function resolveSkillMdPath(skillPathOrDir) {
  const resolved = path.resolve(skillPathOrDir || '.');
  const stat = await fs.stat(resolved);
  if (stat.isDirectory()) return path.join(resolved, 'SKILL.md');
  return resolved;
}

async function resolveUpdateTarget(skillPathOrDir) {
  const skillMdPath = await resolveSkillMdPath(skillPathOrDir);
  const content = await fs.readFile(skillMdPath, 'utf-8');
  const sourceUrl = extractSourceUrlFromSkill(content);
  return {
    skillMdPath,
    skillDir: path.dirname(skillMdPath),
    sourceUrl,
  };
}

function parseCli(argv) {
  const args = [];
  let languageFlagProvided = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args.push(token);
      continue;
    }

    const [key, ...parts] = token.slice(2).split('=');
    let val = parts.join('=');

    if ((key === 'update' || key === 'resume') && !val) {
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        val = next;
        i += 1;
      }
    }

    if (key === 'model') CONFIG.model = val;
    else if (key === 'max') CONFIG.maxPagesPerDomain = parseInt(val);
    else if (key === 'out') CONFIG.outputDir = val;
    else if (key === 'lang' || key === 'language') {
      CONFIG.language = normaliseLanguage(val);
      languageFlagProvided = true;
    } else if (key === 'focus') CONFIG.focus = val;
    else if (key === 'update') CONFIG.updateSkillPath = val || '.';
    else if (key === 'resume') CONFIG.resumeSkillPath = val || '.';
    else if (key === 'fresh') CONFIG.fresh = true;
    else if (key === 'source' || key === 'url') CONFIG.sourceUrlOverride = val;
    else warn(`Unknown flag ignored: --${key}`);
  }

  return {args, languageFlagProvided};
}

// ─── SCRAPING ─────────────────────────────────────────────────────────────────

/**
 * Common selectors for navigation / sidebar across popular doc platforms.
 * We try them in order and pick the one that returns the most links.
 */
const NAV_SELECTORS = [
  'nav a',
  '[class*="sidebar"] a',
  '[class*="navigation"] a',
  '[class*="menu"] a',
  '[class*="toc"] a',
  '[class*="nav"] a',
  '[id*="sidebar"] a',
  '[id*="navigation"] a',
  '[role="navigation"] a',
  'aside a',
];

/** Extract all internal navigation links from the page */
function extractNavLinks(html, baseUrl) {
  const $ = cheerio.load(html);
  const origin = new URL(baseUrl).origin;
  const basePath = new URL(baseUrl).pathname.split('/').slice(0, 3).join('/');

  const seen = new Set();
  const links = [];

  for (const selector of NAV_SELECTORS) {
    const found = [];
    $(selector).each((_, el) => {
      const href = $(el).attr('href');
      if (!href || href.startsWith('#') || href.startsWith('javascript')) return;
      const full = resolveUrl(href, baseUrl);
      if (!full) return;
      const canon = canonicalUrl(full);
      // Keep only same-origin links that share the same base path
      if (!canon.startsWith(origin + basePath)) return;
      if (seen.has(canon)) return;
      seen.add(canon);
      const text = $(el).text().trim().replace(/\s+/g, ' ');
      if (text) found.push({url: canon, label: text});
    });
    if (found.length > links.length) {
      links.splice(0, links.length, ...found);
    }
  }
  return links;
}

/**
 * Extract the main content of a documentation page, stripping nav/footer/ads.
 * Returns a clean text string + the page title.
 */
function extractPageContent(html, url) {
  const $ = cheerio.load(html);

  // Remove noisy elements
  $('script, style, noscript, iframe, nav, footer, header, [class*="cookie"],' +
    '[class*="banner"], [class*="advertisement"], [class*="promo"],' +
    '[class*="breadcrumb"], [class*="pagination"], [class*="feedback"],' +
    '[id*="cookie"], [id*="banner"], [id*="footer"], [id*="header"]').remove();

  // Prefer main content area
  const CONTENT_SELECTORS = [
    'main', 'article', '[role="main"]',
    '[class*="content"]', '[class*="doc"]', '[id*="content"]',
    '.markdown-body', '.prose', '.page-content', 'body',
  ];

  let $content = null;
  for (const sel of CONTENT_SELECTORS) {
    const el = $(sel).first();
    if (el.length && el.text().trim().length > 200) {
      $content = el;
      break;
    }
  }
  if (!$content) $content = $('body');

  // Extract code blocks preserving language hints
  const codeBlocks = [];
  $content.find('pre, code').each((_, el) => {
    const lang = $(el).attr('class')?.match(/language-(\w+)/)?.[1] || '';
    const code = $(el).text().trim();
    if (code.length > 20) {
      codeBlocks.push({lang, code: code.slice(0, 800)}); // cap per block
    }
  });

  // Clean text
  let text = $content.text().replace(/\s{3,}/g, '\n\n').trim();
  // Cap total text to avoid blowing the context window
  if (text.length > 6000) text = text.slice(0, 6000) + '\n[…truncated…]';

  const title = extractHtmlTitle(html, url);

  return {title, text, codeBlocks: codeBlocks.slice(0, 8)};
}

// ─── PROMPTS ─────────────────────────────────────────────────────────────────

const SYSTEM_ANALYSE_STRUCTURE = `\
You are a technical documentation analyst. Given a list of documentation pages
(URLs and their labels), your job is to identify the high-level topic categories
and which pages belong to each category.

Return ONLY valid JSON — no markdown fences, no commentary — in this exact shape:
{
  "product": "<name of the API/library/platform>",
  "categories": [
    {
      "name": "<category name>",
      "description": "<one sentence about what this category covers>",
      "pages": [<list of 0-based indices into the input pages array>]
    }
  ]
}

Rules:
- Merge closely related pages into the same category.
- Create at most 10 categories, at least 2.
- Every page must appear in exactly one category.
- Category names must be concise (2-4 words).
- If a focus request is provided, make categories and descriptions prioritise that focus.
- If focused URLs are provided, keep their child pages together when it makes sense.`;

const SYSTEM_PAGE_EXTRACTOR = `\
You are an expert technical writer and API documentation analyst.
Your task is to extract precise, developer-focused knowledge from raw documentation text.

You will receive:
1. A page title
2. Raw text scraped from a documentation page
3. Any code examples found on the page
4. Optional focus instructions from the user

Produce a structured Markdown summary that a coding AI agent can use as a reference.
Focus exclusively on information that helps a developer USE this API/library correctly.
If a focus instruction is present, prioritise the parts of the page that directly support it.
Do not invent focused content that is not supported by the source page.

Your output must follow this template EXACTLY — no deviation, no extra prose outside the sections:

## {Page Title}

**What it does:** One or two sentences — the developer's "why should I care".

### Key concepts
Bullet list of 3-8 essential concepts, terms, or constraints a developer must know.
Each bullet = one thing. Be specific, not vague. Include limits, quotas, gotchas.

### Usage pattern
\`\`\`{lang}
// Minimal, correct example showing the most common use-case.
// If no real code is in the source, write pseudocode.
// Keep it under 40 lines.
\`\`\`

### Parameters / Fields
Only include if the page documents an endpoint, method, or data structure.
| Name | Type | Required | Description |
|------|------|----------|-------------|

### Errors & edge cases
Bullet list of known errors, edge cases, rate limits, or gotchas.
Omit this section if there is nothing meaningful to say.

### See also
Comma-separated list of related topics mentioned in the page (no URLs).

---
IMPORTANT RULES:
- Be terse. Every word must earn its place.
- Never copy-paste marketing text or introductory paragraphs.
- If the page is mostly navigation or a landing page, output only: ## {title}\n*Index page — no substantive content.*
- Use exact field/parameter names from the documentation.
- Preserve error codes, status codes, and numeric limits verbatim.`;

const SYSTEM_INDEX_WRITER = `\
You are a senior developer advocate writing a reference index for a SKILL.md file.
This file will be read by AI coding agents to understand how to work with an API/library.

You will receive:
- The product name
- A list of categories with their page summaries
- The exact reference file plan that will be written to disk
- Optional focus instructions from the user

Write a SKILL.md index file in this exact format:

---
name: {slug of product, lowercase-hyphenated}
description: >
  Comprehensive reference for {Product Name}. Use this skill whenever working
  with {Product Name} APIs, SDKs, or integrations. Covers {2-3 key areas}.
  Always consult before writing integration code, handling authentication,
  or dealing with platform-specific constraints.
---

# {Product Name} — Skill Reference

> Auto-generated by skill-harvester. Covers: {list of categories}.

## Critical rules
A tight list of 5-10 THE MOST IMPORTANT rules a developer must never forget.
These are cross-cutting: auth requirements, global rate limits, versioning,
required headers, pagination patterns, error handling philosophy, etc.
Format: numbered list, one sentence each, bold the key term.

## Quick-reference: common patterns
2-4 code snippets (15-30 lines each) showing the most universally useful patterns.
Label each with a heading like \`### Authenticate\`, \`### Paginate results\`, etc.

## Category index
For each category, one paragraph (2-4 sentences) summarising what's in it,
followed by a bullet list of file references.
Use ONLY reference paths from the provided file plan, for example:
  - \`./references/{slug}.md\` — {one-line description}

## Gotchas & known issues
A bullet list of the most surprising, non-obvious, or frequently-misunderstood
behaviours across the whole API/library. At least 3, at most 10.

---
RULES:
- Be authoritative and precise. No fluff.
- Code snippets must use the actual API syntax from the summaries.
- Use the exact reference paths provided in the file plan.
- If a focus instruction is present, make the description, critical rules,
  quick-reference snippets, and gotchas lean toward that focus.`;

// ─── CORE PIPELINE ────────────────────────────────────────────────────────────

/**
 * Phase 1 — Discover all pages from a seed URL.
 * Returns an array of { url, label } objects.
 */
async function discoverPages(seedUrl) {
  const spinner = ora(`Fetching seed page: ${seedUrl}`).start();
  const result = await fetchPage(seedUrl);
  if (!result) {
    spinner.fail('Could not fetch seed URL');
    return [];
  }
  spinner.succeed('Seed page fetched');

  const seedPage = {
    url: canonicalUrl(result.finalUrl || seedUrl),
    label: extractHtmlTitle(result.html, result.finalUrl || seedUrl),
  };

  const navLinks = extractNavLinks(result.html, seedUrl);
  log(`Found ${navLinks.length} navigation links`);

  // If nav parsing found very few links, fall back to crawling all <a> tags
  if (navLinks.length < 5) {
    warn('Sparse navigation — expanding to all same-origin links');
    const $ = cheerio.load(result.html);
    const origin = new URL(seedUrl).origin;
    const seen = new Set([canonicalUrl(seedUrl)]);
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href');
      const full = resolveUrl(href, seedUrl);
      if (!full) return;
      const canon = canonicalUrl(full);
      if (!canon.startsWith(origin)) return;
      if (seen.has(canon)) return;
      seen.add(canon);
      const text = $(el).text().trim().replace(/\s+/g, ' ');
      if (text) navLinks.push({url: canon, label: text});
    });
  }

  // Deduplicate
  const uniq = [];
  const seen = new Set();
  for (const link of [seedPage, ...navLinks]) {
    if (!seen.has(link.url)) {
      seen.add(link.url);
      uniq.push(link);
    }
  }

  // Alert the user if the max page is was reached
  if (uniq.length > CONFIG.maxPagesPerDomain ) {
    warn(`Max page limit of ${CONFIG.maxPagesPerDomain} reached. Consider narrowing your search.`);
  }

  return uniq.slice(0, CONFIG.maxPagesPerDomain);
}

/**
 * Phase 1b — Let the user confirm whether discovery found enough docs.
 * If not, they can provide more URLs and we merge their discovered child pages.
 */
async function reviewAcquiredDocumentation(pages) {
  let allPages = mergePageLists(pages);

  while (true) {
    section('🧭  Documentation acquisition review');
    log(`Currently acquired ${allPages.length} unique pages.`);

    allPages.slice(0, 12).forEach((page, i) => {
      indent(`${i + 1}. ${page.label} ${chalk.gray(page.url)}`);
    });
    if (allPages.length > 12) indent(chalk.gray(`…and ${allPages.length - 12} more pages`));

    const {complete} = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'complete',
        message: chalk.white('Does this look complete enough to categorise?'),
        default: true,
      },
    ]);

    if (complete) return allPages;

    const {extraUrls} = await inquirer.prompt([
      {
        type: 'input',
        name: 'extraUrls',
        message: chalk.white('Paste one or more documentation URLs to add:'),
        filter: (value) => value.trim(),
      },
    ]);

    const urls = extractUrls(extraUrls);
    if (urls.length === 0) {
      warn('No valid URLs found. Add at least one http(s) URL or confirm the current acquisition.');
      continue;
    }

    for (const url of urls) {
      section(`➕  Adding documentation from: ${url}`);
      const extraPages = await discoverPages(url);
      allPages = mergePageLists(allPages, extraPages);
      log(`Acquired ${allPages.length} unique pages after merging ${url}`);
    }
  }
}

/**
 * Phase 1c — Optional user focus for targeted skills.
 * A focus can be a free-form topic ("API only") or URL(s) whose child pages should be merged.
 */
async function collectFocusInstructions(pages) {
  const defaultFocus = CONFIG.focus || '';
  const {focus} = await inquirer.prompt([
    {
      type: 'input',
      name: 'focus',
      message: chalk.white('Optional focus for this skill (topic or URL, leave empty for full docs):'),
      default: defaultFocus,
      filter: (value) => value.trim(),
    },
  ]);

  const focusUrls = extractUrls(focus);
  let allPages = pages;

  for (const url of focusUrls) {
    section(`🎯  Fetching focus URL and child pages: ${url}`);
    const focusedPages = await discoverPages(url);
    allPages = mergePageLists(allPages, focusedPages);
    log(`Acquired ${allPages.length} unique pages after focus merge`);
  }

  return {pages: allPages, focus};
}

/**
 * Phase 2 — Ask Ollama to categorise discovered pages.
 * Returns the parsed JSON structure.
 */
async function categorisePages(pages, focus = '') {
  const spinner = ora('Analysing documentation structure with AI…').start();

  const pageList = pages
    .map((p, i) => `${i}: [${p.label}] ${p.url}`)
    .join('\n');

  const focusBlock = focus
    ? `Focus request from user: ${focus}\n\n`
    : 'Focus request from user: <none — build a general skill from the docs>\n\n';

  let raw;
  try {
    raw = await chat(SYSTEM_ANALYSE_STRUCTURE, `${focusBlock}Pages:\n${pageList}`, {json: true});
  } catch (err) {
    spinner.fail('Ollama call failed during categorisation');
    throw err;
  }

  // Strip accidental markdown fences
  const clean = raw.replace(/```json|```/g, '').trim();

  let structure;
  try {
    structure = JSON.parse(clean);
  } catch {
    spinner.fail('Could not parse AI response as JSON');
    console.error(chalk.red('Raw response:\n'), raw.slice(0, 500));
    throw new Error('JSON parse error in categorisePages');
  }

  spinner.succeed(`Identified ${structure.categories.length} categories for "${structure.product}"`);
  return structure;
}

/**
 * Phase 3 — Interactive user selection of which categories to include.
 * Returns filtered structure.
 */
async function selectCategories(structure) {
  section('📋  Documentation structure discovered');

  structure.categories.forEach((cat, i) => {
    indent(chalk.bold(`[${i + 1}] ${cat.name}`) + chalk.gray(` — ${cat.description} (${cat.pages.length} pages)`));
  });

  console.log('');
  const {selected} = await inquirer.prompt([
    {
      type: 'checkbox',
      name: 'selected',
      message: chalk.white('Which categories would you like to include in the skill?'),
      choices: structure.categories.map((cat, i) => ({
        name: `${cat.name}  ${chalk.gray('(' + cat.pages.length + ' pages)')}`,
        value: i,
        checked: true,
      })),
      validate: (ans) => ans.length > 0 || 'Select at least one category.',
    },
  ]);

  structure.categories = structure.categories.filter((_, i) => selected.includes(i));
  log(`Including ${structure.categories.length} categories, ${structure.categories.reduce((a, c) => a + c.pages.length, 0)} pages total`);
  return structure;
}

/**
 * Phase 3b — Choose how references should be written.
 * Supports the previous compact category files, one big file, or expanded chapters.
 */
async function selectReferenceLayout(structure) {
  section('🗂️  Reference file layout');

  const {mode} = await inquirer.prompt([
    {
      type: 'list',
      name: 'mode',
      message: chalk.white('How should the reference docs be written?'),
      default: 'category',
      choices: [
        {
          name: 'Compact each chapter/category into one file  (current behaviour)',
          value: 'category',
        },
        {
          name: 'Expand every chapter into one file per page',
          value: 'expanded',
        },
        {
          name: 'Compact everything into a single reference file',
          value: 'single',
        },
        {
          name: 'Choose which chapters to expand',
          value: 'mixed',
        },
      ],
    },
  ]);

  if (mode !== 'mixed') {
    return {mode, expandedCategories: []};
  }

  const {expandedCategories} = await inquirer.prompt([
    {
      type: 'checkbox',
      name: 'expandedCategories',
      message: chalk.white('Which chapters should be expanded into one file per page?'),
      choices: structure.categories.map((cat) => ({
        name: `${cat.name}  ${chalk.gray('(' + cat.pages.length + ' pages)')}`,
        value: cat.name,
        checked: false,
      })),
    },
  ]);

  return {mode, expandedCategories};
}

function shouldExpandCategory(category, referenceLayout) {
  if (referenceLayout.mode === 'expanded') return true;
  if (referenceLayout.mode === 'mixed') return referenceLayout.expandedCategories.includes(category.name);
  return false;
}

/** Build the exact reference file plan before the index is generated. */
function buildReferencePlan(structure, allPages, referenceLayout) {
  if (referenceLayout.mode === 'single') {
    return {
      mode: 'single',
      allFile: {
        path: './references/all.md',
        relativePath: 'references/all.md',
      },
      categories: structure.categories.map((category) => ({
        name: category.name,
        slug: slugify(category.name),
        mode: 'single',
        file: {
          path: './references/all.md',
          relativePath: 'references/all.md',
        },
        files: [],
      })),
    };
  }

  return {
    mode: referenceLayout.mode,
    categories: structure.categories.map((category) => {
      const categorySlug = slugify(category.name);

      if (!shouldExpandCategory(category, referenceLayout)) {
        return {
          name: category.name,
          slug: categorySlug,
          mode: 'category',
          file: {
            path: `./references/${categorySlug}.md`,
            relativePath: `references/${categorySlug}.md`,
          },
          files: [],
        };
      }

      const seenSlugs = new Set();
      const files = category.pages
        .map((pageIndex) => {
          const page = allPages[pageIndex];
          if (!page) return null;
          const baseSlug = slugify(page.label || labelFromUrl(page.url)) || `page-${pageIndex + 1}`;
          const pageSlug = makeUniqueSlug(baseSlug, seenSlugs);

          return {
            pageIndex,
            label: page.label,
            url: page.url,
            slug: pageSlug,
            path: `./references/${categorySlug}/${pageSlug}.md`,
            relativePath: `references/${categorySlug}/${pageSlug}.md`,
          };
        })
        .filter(Boolean);

      return {
        name: category.name,
        slug: categorySlug,
        mode: 'expanded',
        indexFile: {
          path: `./references/${categorySlug}/index.md`,
          relativePath: `references/${categorySlug}/index.md`,
        },
        files,
      };
    }),
  };
}

function getCategoryPlan(referencePlan, categoryName) {
  return referencePlan.categories.find((category) => category.name === categoryName);
}

function getReferencePathForPage(referencePlan, categoryName, pageIndex) {
  const categoryPlan = getCategoryPlan(referencePlan, categoryName);
  if (!categoryPlan) return './references/unknown.md';
  if (categoryPlan.mode === 'single') return categoryPlan.file.path;
  if (categoryPlan.mode === 'category') return categoryPlan.file.path;
  return categoryPlan.files.find((file) => file.pageIndex === pageIndex)?.path || categoryPlan.indexFile.path;
}

function renderReferencePlan(referencePlan) {
  if (referencePlan.mode === 'single') {
    return `- All selected categories: \`${referencePlan.allFile.path}\``;
  }

  return referencePlan.categories
    .map((category) => {
      if (category.mode === 'category') {
        return `- ${category.name}: \`${category.file.path}\``;
      }

      const files = category.files
        .map((file) => `  - ${file.label}: \`${file.path}\``)
        .join('\n');

      return `- ${category.name}: expanded chapter index \`${category.indexFile.path}\`\n${files}`;
    })
    .join('\n');
}

/**
 * Phase 4 — Fetch & summarise each page using Ollama.
 * Summaries can be persisted after every page so interrupted runs can resume.
 * Returns Map<categoryName, summaryMarkdown[]>
 */
async function summarisePages(structure, allPages, focus = '', persistence = null) {
  const summaries = persistence?.summaries || new Map();

  for (const category of structure.categories) {
    section(`📄  Processing: ${category.name}`);

    // Process pages in small batches to respect concurrency
    const pageBatch = category.pages
      .map((pageIndex) => ({pageIndex, page: allPages[pageIndex]}))
      .filter(({page}) => Boolean(page));

    for (let i = 0; i < pageBatch.length; i += CONFIG.concurrency) {
      const batch = pageBatch.slice(i, i + CONFIG.concurrency);
      const results = await Promise.all(
        batch.map(async ({pageIndex, page}) => {
          const existing = getSummaryForPage(summaries, category.name, pageIndex);
          if (existing) {
            const spinner = ora({text: `  ${page.label}`, indent: 4}).start();
            spinner.succeed(`  ${existing.title || page.label} (from checkpoint)`);
            if (persistence) await persistence.ensureReference(category.name, existing);
            return existing;
          }

          const spinner = ora({text: `  ${page.label}`, indent: 4}).start();
          try {
            let fetched = await fetchPage(page.url);
            let retryCount = 0;
            const maxRetries = 1;

            while (!fetched && retryCount <= maxRetries) {
              if (retryCount > 0) {
                spinner.warn(`  Rate limited, waiting 5 seconds before retry...`);
                await new Promise(resolve => setTimeout(resolve, 5000));
                spinner.text = `  ${page.label} (retry ${retryCount}/${maxRetries})`;
                fetched = await fetchPage(page.url);
              }

              if (!fetched && retryCount === maxRetries) {
                const {action} = await inquirer.prompt([
                  {
                    type: 'list',
                    name: 'action',
                    message: `Failed to fetch ${page.label}. What would you like to do?`,
                    choices: [
                      {name: 'Skip this page', value: 'skip'},
                      {name: 'Attempt again', value: 'retry'},
                      {name: 'Exit script', value: 'exit'}
                    ]
                  }
                ]);

                if (action === 'skip') {
                  spinner.warn(`  Skipped (fetch failed): ${page.label}`);
                  if (persistence) await persistence.saveSkipped(category.name, pageIndex, page.url, 'fetch failed');
                  return null;
                } else if (action === 'retry') {
                  spinner.text = `  ${page.label} (manual retry)`;
                  fetched = await fetchPage(page.url);
                  if (!fetched) {
                    retryCount = -1; // Force another prompt
                  }
                } else if (action === 'exit') {
                  spinner.fail(`  Exiting due to fetch failure: ${page.label}`);
                  process.exit(1);
                }
              }
              retryCount++;
            }

            if (!fetched) {
              spinner.warn(`  Skipped (fetch failed): ${page.label}`);
              if (persistence) await persistence.saveSkipped(category.name, pageIndex, page.url, 'fetch failed');
              return null;
            }
            const {title, text, codeBlocks} = extractPageContent(fetched.html, page.url);

            const codeSection = codeBlocks.length
              ? '\n\nCode examples found:\n' +
              codeBlocks.map((b) => `\`\`\`${b.lang}\n${b.code}\n\`\`\``).join('\n')
              : '';

            const focusBlock = focus
              ? `Focus instruction: ${focus}\n\n`
              : 'Focus instruction: <none>\n\n';

            const userPrompt =
              focusBlock +
              `Page URL: ${page.url}\n` +
              `Page title: ${title}\n\n` +
              `--- RAW CONTENT START ---\n${text}${codeSection}\n--- RAW CONTENT END ---`;

            const summary = await chat(SYSTEM_PAGE_EXTRACTOR, userPrompt);
            const entry = {
              pageIndex,
              url: page.url,
              label: page.label,
              title,
              summary,
              processedAt: nowIso(),
            };

            if (persistence) await persistence.saveSummary(category.name, entry);
            else upsertSummaryEntry(summaries, category.name, entry);

            spinner.succeed(`  ${title}`);
            return entry;
          } catch (err) {
            spinner.warn(`  Error on ${page.label}: ${err.message}`);
            if (persistence) await persistence.saveSkipped(category.name, pageIndex, page.url, err.message);
            return null;
          }
        })
      );

      for (const entry of results.filter(Boolean)) {
        upsertSummaryEntry(summaries, category.name, entry);
      }
      await sleep(100); // small breathing room
    }
  }

  if (persistence) await persistence.drain();
  return summaries;
}

/**
 * Phase 5 — Generate the index SKILL.md using all summaries.
 */
async function generateIndex(structure, summaries, referencePlan, focus = '') {
  const spinner = ora('Generating skill index with AI…').start();

  const summaryDump = structure.categories
    .map((cat) => {
      const pages = summaries.get(cat.name) || [];
      const renderedPages = pages
        .map((entry) => {
          const referencePath = getReferencePathForPage(referencePlan, cat.name, entry.pageIndex);
          return [
            `#### Page: ${entry.title}`,
            `Source URL: ${entry.url}`,
            `Reference file: ${referencePath}`,
            entry.summary,
          ].join('\n');
        })
        .join('\n\n---\n\n');

      return `### Category: ${cat.name}\n${renderedPages}`;
    })
    .join('\n\n===\n\n');

  const userPrompt =
    `Product: ${structure.product}\n\n` +
    `Focus: ${focus || '<none>'}\n\n` +
    `Reference file plan:\n${renderReferencePlan(referencePlan)}\n\n` +
    `Categories:\n${structure.categories.map((c) => `- ${c.name}: ${c.description}`).join('\n')}\n\n` +
    `Full summaries:\n${summaryDump.slice(0, 12000)}`; // guard context window

  const index = await chat(SYSTEM_INDEX_WRITER, userPrompt);
  spinner.succeed('Skill index generated');
  return index;
}

function formatSummaryEntry(entry) {
  return [
    `<!-- Source: ${entry.url} -->`,
    entry.summary,
  ].join('\n');
}

function getSummaryForPage(summaries, categoryName, pageIndex) {
  const entries = summaries.get(categoryName) || [];
  return entries.find((entry) => entry.pageIndex === pageIndex);
}

async function writeSingleReferenceFile(skillDir, structure, summaries, referencePlan, {logWrites = false} = {}) {
  const content = structure.categories
    .map((category) => {
      const pages = summaries.get(category.name) || [];
      return [
        `# ${category.name}`,
        '',
        `> ${category.description}`,
        '',
        pages.length ? pages.map(formatSummaryEntry).join('\n\n---\n\n') : '*No pages processed yet.*',
      ].join('\n');
    })
    .join('\n\n---\n\n');

  const filePath = path.join(skillDir, referencePlan.allFile.relativePath);
  await fs.mkdir(path.dirname(filePath), {recursive: true});
  await fs.writeFile(filePath, content, 'utf-8');
  if (logWrites) success(`Written: ${referencePlan.allFile.relativePath}`);
}

async function writeCategoryReferenceFile(skillDir, category, categoryPlan, summaries, {logWrites = false} = {}) {
  const filePath = path.join(skillDir, categoryPlan.file.relativePath);
  const pages = summaries.get(category.name) || [];
  const content =
    `# ${category.name}\n\n` +
    `> ${category.description}\n\n` +
    (pages.length ? pages.map(formatSummaryEntry).join('\n\n---\n\n') : '*No pages processed yet.*');

  await fs.mkdir(path.dirname(filePath), {recursive: true});
  await fs.writeFile(filePath, content, 'utf-8');
  if (logWrites) success(`Written: ${categoryPlan.file.relativePath}  (${pages.length} pages)`);
}

async function writeExpandedCategoryIndex(skillDir, category, categoryPlan, {logWrites = false} = {}) {
  const categoryIndexContent = [
    `# ${category.name}`,
    '',
    `> ${category.description}`,
    '',
    '## Pages',
    '',
    ...categoryPlan.files.map((file) => `- \`./${path.basename(file.relativePath)}\` — ${file.label}`),
  ].join('\n');

  const categoryIndexPath = path.join(skillDir, categoryPlan.indexFile.relativePath);
  await fs.mkdir(path.dirname(categoryIndexPath), {recursive: true});
  await fs.writeFile(categoryIndexPath, categoryIndexContent, 'utf-8');
  if (logWrites) success(`Written: ${categoryPlan.indexFile.relativePath}`);
}

async function writeExpandedPageReference(skillDir, file, entry, {logWrites = false} = {}) {
  const filePath = path.join(skillDir, file.relativePath);
  const content = entry
    ? `# ${entry.title}\n\n<!-- Source: ${entry.url} -->\n\n${entry.summary}`
    : `# ${file.label}\n\n<!-- Source: ${file.url} -->\n\n*Summary unavailable — page fetch or extraction failed.*\n`;

  await fs.mkdir(path.dirname(filePath), {recursive: true});
  await fs.writeFile(filePath, content, 'utf-8');
  if (logWrites) success(`Written: ${file.relativePath}`);
}

async function writeAllReferenceFiles(skillDir, structure, summaries, referencePlan, {logWrites = false} = {}) {
  const refsDir = path.join(skillDir, 'references');
  await fs.mkdir(refsDir, {recursive: true});

  if (referencePlan.mode === 'single') {
    await writeSingleReferenceFile(skillDir, structure, summaries, referencePlan, {logWrites});
    return;
  }

  for (const category of structure.categories) {
    const categoryPlan = getCategoryPlan(referencePlan, category.name);
    if (!categoryPlan) continue;

    if (categoryPlan.mode === 'category') {
      await writeCategoryReferenceFile(skillDir, category, categoryPlan, summaries, {logWrites});
      continue;
    }

    await writeExpandedCategoryIndex(skillDir, category, categoryPlan, {logWrites});

    for (const file of categoryPlan.files) {
      const entry = getSummaryForPage(summaries, category.name, file.pageIndex);
      if (entry) await writeExpandedPageReference(skillDir, file, entry, {logWrites});
    }
  }
}

async function initialiseReferenceFiles(skillDir, structure, summaries, referencePlan) {
  await fs.mkdir(path.join(skillDir, 'references'), {recursive: true});
  await writeAllReferenceFiles(skillDir, structure, summaries, referencePlan, {logWrites: false});
}

async function writeReferenceForEntry(skillDir, structure, summaries, referencePlan, categoryName, entry) {
  if (referencePlan.mode === 'single') {
    await writeSingleReferenceFile(skillDir, structure, summaries, referencePlan, {logWrites: false});
    return;
  }

  const category = structure.categories.find((item) => item.name === categoryName);
  const categoryPlan = getCategoryPlan(referencePlan, categoryName);
  if (!category || !categoryPlan) return;

  if (categoryPlan.mode === 'category') {
    await writeCategoryReferenceFile(skillDir, category, categoryPlan, summaries, {logWrites: false});
    return;
  }

  await writeExpandedCategoryIndex(skillDir, category, categoryPlan, {logWrites: false});
  const file = categoryPlan.files.find((item) => item.pageIndex === entry.pageIndex);
  if (file) await writeExpandedPageReference(skillDir, file, entry, {logWrites: false});
}

async function prepareRunState({
                                 skillDir,
                                 sourceUrl,
                                 productSlug,
                                 structure,
                                 allPages,
                                 focus,
                                 referenceLayout,
                                 referencePlan,
                                 explicitResume = false,
                               }) {
  const existing = await loadRunState(skillDir);
  const canResume =
    existing &&
    existing.sourceUrl === sourceUrl &&
    !CONFIG.fresh &&
    (explicitResume || existing.status !== 'completed');

  if (canResume) {
    let resume = explicitResume;

    if (!resume) {
      const processedCount = Object.values(existing.summaries || {}).reduce(
        (total, entries) => total + (Array.isArray(entries) ? entries.length : 0),
        0
      );
      const {shouldResume} = await inquirer.prompt([
        {
          type: 'confirm',
          name: 'shouldResume',
          message: chalk.white(`Found an interrupted run with ${processedCount} processed pages. Resume from checkpoint?`),
          default: true,
        },
      ]);
      resume = shouldResume;
    }

    if (resume) {
      existing.status = 'running';
      existing.updatedAt = nowIso();
      await saveRunState(skillDir, existing);
      success(`Resuming from checkpoint: ${getStatePath(skillDir)}`);
      return {
        runState: existing,
        resumed: true,
        structure: existing.structure || structure,
        allPages: existing.allPages || allPages,
        focus: existing.focus ?? focus,
        referenceLayout: existing.referenceLayout || referenceLayout,
        referencePlan: existing.referencePlan || referencePlan,
      };
    }
  }

  const runState = {
    version: 2,
    status: 'running',
    sourceUrl,
    productSlug,
    product: structure.product,
    model: CONFIG.model,
    language: CONFIG.language,
    focus,
    allPages,
    structure,
    referenceLayout,
    referencePlan,
    summaries: {},
    skippedPages: [],
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };

  await saveRunState(skillDir, runState);
  success(`Checkpoint file: ${getStatePath(skillDir)}`);
  return {runState, resumed: false, structure, allPages, focus, referenceLayout, referencePlan};
}

function createPersistenceContext({skillDir, runState, structure, referencePlan}) {
  const summaries = plainToSummariesMap(runState.summaries || {});
  let queue = Promise.resolve();

  const serial = (fn) => {
    queue = queue.then(fn, fn);
    return queue;
  };

  const updateStateFromMap = () => {
    runState.summaries = summariesMapToPlain(summaries);
    runState.processedPages = Object.values(runState.summaries).reduce(
      (total, entries) => total + (Array.isArray(entries) ? entries.length : 0),
      0
    );
  };

  return {
    summaries,
    async saveSummary(categoryName, entry) {
      return serial(async () => {
        upsertSummaryEntry(summaries, categoryName, entry);
        updateStateFromMap();
        runState.status = 'running';
        await saveRunState(skillDir, runState);
        await writeReferenceForEntry(skillDir, structure, summaries, referencePlan, categoryName, entry);
      });
    },
    async ensureReference(categoryName, entry) {
      return serial(async () => {
        upsertSummaryEntry(summaries, categoryName, entry);
        updateStateFromMap();
        await writeReferenceForEntry(skillDir, structure, summaries, referencePlan, categoryName, entry);
      });
    },
    async saveSkipped(categoryName, pageIndex, url, reason) {
      return serial(async () => {
        runState.skippedPages = (runState.skippedPages || []).filter(
          (item) => !(item.categoryName === categoryName && item.pageIndex === pageIndex)
        );
        runState.skippedPages.push({categoryName, pageIndex, url, reason, skippedAt: nowIso()});
        await saveRunState(skillDir, runState);
      });
    },
    async complete(indexPath) {
      return serial(async () => {
        updateStateFromMap();
        runState.status = 'completed';
        runState.completedAt = nowIso();
        runState.skillMdPath = indexPath;
        await saveRunState(skillDir, runState);
      });
    },
    async drain() {
      await queue;
    },
  };
}

/**
 * Phase 6 — Write all files to disk.
 */
async function writeSkillFiles(skillRoot, structure, summaries, indexContent, productSlug, referencePlan, sourceUrl) {
  const skillDir = path.join(skillRoot, productSlug);
  await fs.mkdir(skillDir, {recursive: true});

  // Write/finalise reference files according to the selected layout.
  await writeAllReferenceFiles(skillDir, structure, summaries, referencePlan, {logWrites: true});

  // Fix file references in index to match actual slugs.
  // The index writer receives the exact file plan, but this protects the old
  // category-style references if the model falls back to the previous pattern.
  let index = indexContent;
  if (referencePlan.mode === 'single') {
    for (const category of structure.categories) {
      index = index.replaceAll(`./references/${slugify(category.name)}.md`, referencePlan.allFile.path);
    }
  } else {
    for (const categoryPlan of referencePlan.categories) {
      if (categoryPlan.mode === 'expanded') {
        index = index.replaceAll(`./references/${categoryPlan.slug}.md`, categoryPlan.indexFile.path);
      }
    }
  }

  index = injectSkillMetadata(index, sourceUrl);

  // Write main SKILL.md
  const skillMdPath = path.join(skillDir, 'SKILL.md');
  await fs.writeFile(skillMdPath, index, 'utf-8');
  success(`Written: SKILL.md`);

  const fileMap = [];
  if (referencePlan.mode === 'single') {
    fileMap.push({name: 'All references', slug: 'all', file: path.join(skillDir, referencePlan.allFile.relativePath)});
  } else {
    for (const categoryPlan of referencePlan.categories) {
      if (categoryPlan.mode === 'category') {
        fileMap.push({name: categoryPlan.name, slug: categoryPlan.slug, file: path.join(skillDir, categoryPlan.file.relativePath)});
      } else {
        fileMap.push({name: `${categoryPlan.name} index`, slug: categoryPlan.slug, file: path.join(skillDir, categoryPlan.indexFile.relativePath)});
        for (const file of categoryPlan.files) {
          fileMap.push({name: file.label, slug: file.slug, file: path.join(skillDir, file.relativePath)});
        }
      }
    }
  }

  return {skillDir, skillMdPath, fileMap};
}

function slugify(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────

export async function main() {
  let {args, languageFlagProvided} = parseCli(process.argv.slice(2));
  let forcedProductSlug = null;
  let updateTarget = null;
  const explicitResume = Boolean(CONFIG.resumeSkillPath);

  if (CONFIG.updateSkillPath || CONFIG.resumeSkillPath) {
    const targetPath = CONFIG.updateSkillPath || CONFIG.resumeSkillPath;
    try {
      updateTarget = await resolveUpdateTarget(targetPath);
    } catch (err) {
      console.error(chalk.red(`\n  Could not read existing skill at ${targetPath}: ${err.message}\n`));
      process.exit(1);
    }

    const sourceUrl = CONFIG.sourceUrlOverride || args[0] || updateTarget.sourceUrl;
    if (!sourceUrl) {
      console.error(chalk.red('\n  Could not find a source URL in the existing SKILL.md.'));
      console.log(chalk.yellow('  Run again with a URL, for example:'));
      console.log(chalk.yellow(`  skill-harvester --update=${updateTarget.skillDir} https://example.com/docs\n`));
      process.exit(1);
    }

    args = [sourceUrl];
    CONFIG.outputDir = CONFIG.outputDir || path.dirname(updateTarget.skillDir);
    forcedProductSlug = path.basename(updateTarget.skillDir);
  }

  if (args.length === 0) {
    console.log(chalk.bold('\n  skill-harvester') + chalk.gray(' — AI-powered documentation → skill file generator\n'));
    console.log('  Usage:  skill-harvester <url> [url2 url3 ...]');
    console.log('          skill-harvester --update=<skill-dir-or-SKILL.md>');
    console.log('          skill-harvester --resume=<skill-dir-or-SKILL.md>');
    console.log('  Flags:  --model=<name>   Override Ollama model (default: gemma4)');
    console.log('          --max=<n>        Max pages per domain (default: 400)');
    console.log('          --out=<dir>      Output directory (default: ./skills)');
    console.log('          --lang=<code>    Documentation language to request (default: en)');
    console.log('          --focus=<text>   Optional focus topic or URL, e.g. "API only"');
    console.log('          --update=<path>  Rebuild an existing skill using the URL stored in SKILL.md');
    console.log('          --resume=<path>  Resume a previously interrupted run');
    console.log('          --fresh          Ignore existing checkpoints and regenerate summaries');
    console.log('          --source=<url>   Override the stored source URL when updating\n');
    process.exit(0);
  }

  if (!languageFlagProvided) {
    const {language} = await inquirer.prompt([
      {
        type: 'input',
        name: 'language',
        message: chalk.white('Documentation language to fetch:'),
        default: CONFIG.language || 'en',
        filter: (value) => normaliseLanguage(value),
      },
    ]);
    CONFIG.language = language;
  }

  const skillRoot = CONFIG.outputDir || path.join(process.cwd(), 'skills');
  await fs.mkdir(skillRoot, {recursive: true});

  console.log(chalk.bold.green('\n  ╔═══════════════════════════════╗'));
  console.log(chalk.bold.green('  ║     skill-harvester  🌿       ║'));
  console.log(chalk.bold.green('  ╚═══════════════════════════════╝\n'));
  log(`Model: ${chalk.yellow(CONFIG.model)}`);
  log(`Output: ${chalk.yellow(skillRoot)}`);
  log(`Language: ${chalk.yellow(CONFIG.language)} (${languageToAcceptHeader(CONFIG.language)})`);
  log(`Seed URLs: ${args.length}`);
  if (CONFIG.updateSkillPath) log(`Update mode: ${chalk.yellow(updateTarget.skillDir)}`);
  if (CONFIG.resumeSkillPath) log(`Resume mode: ${chalk.yellow(updateTarget.skillDir)}`);

  // Verify Ollama is reachable
  const pingSpinner = ora('Connecting to Ollama…').start();
  try {
    await ollama.list();
    pingSpinner.succeed('Ollama is running');
  } catch {
    pingSpinner.fail(`Cannot reach Ollama at ${CONFIG.ollamaHost}`);
    console.log(chalk.red('\n  Make sure Ollama is running: ollama serve'));
    console.log(chalk.red(`  And that the model is available: ollama pull ${CONFIG.model}\n`));
    process.exit(1);
  }

  for (const seedUrl of args) {
    section(`\n🔍  Processing: ${seedUrl}`);

    // Phase 1 — discover
    let allPages = await discoverPages(seedUrl);
    if (allPages.length === 0) {
      warn('No pages found — skipping URL');
      continue;
    }
    log(`Discovered ${allPages.length} pages`);

    // Phase 1b — user can add missing documentation URLs before categorisation
    allPages = await reviewAcquiredDocumentation(allPages);

    // Phase 1c — optional focus for targeted skills, with URL child-page expansion
    const focusResult = await collectFocusInstructions(allPages);
    allPages = focusResult.pages;
    let focus = focusResult.focus;

    // Phase 2 — categorise
    let structure;
    try {
      structure = await categorisePages(allPages, focus);
    } catch (err) {
      warn(`Categorisation failed: ${err.message}`);
      continue;
    }

    // Phase 3 — user selection
    structure = await selectCategories(structure);

    // Phase 3b — reference layout selection
    let referenceLayout = await selectReferenceLayout(structure);
    let referencePlan = buildReferencePlan(structure, allPages, referenceLayout);

    const productSlug = forcedProductSlug || slugify(structure.product);
    const skillDir = path.join(skillRoot, productSlug);
    await fs.mkdir(skillDir, {recursive: true});

    const prepared = await prepareRunState({
      skillDir,
      sourceUrl: seedUrl,
      productSlug,
      structure,
      allPages,
      focus,
      referenceLayout,
      referencePlan,
      explicitResume,
    });

    structure = prepared.structure;
    allPages = prepared.allPages;
    focus = prepared.focus;
    referenceLayout = prepared.referenceLayout;
    referencePlan = prepared.referencePlan;

    const persistence = createPersistenceContext({
      skillDir,
      runState: prepared.runState,
      structure,
      referencePlan,
    });

    await initialiseReferenceFiles(skillDir, structure, persistence.summaries, referencePlan);

    // Confirm before processing
    console.log('');
    const alreadyProcessed = Object.values(prepared.runState.summaries || {}).reduce(
      (total, entries) => total + (Array.isArray(entries) ? entries.length : 0),
      0
    );
    const totalPages = structure.categories.reduce((a, c) => a + c.pages.length, 0);
    const {proceed} = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'proceed',
        message: chalk.white(
          `About to fetch & summarise ${totalPages} pages (${alreadyProcessed} already checkpointed). Continue?`
        ),
        default: true,
      },
    ]);
    if (!proceed) {
      warn('Skipped.');
      continue;
    }

    // Phase 4 — summarise with checkpointing and incremental file writes.
    const summaries = await summarisePages(structure, allPages, focus, persistence);

    // Phase 5 — generate index
    const indexContent = await generateIndex(structure, summaries, referencePlan, focus);

    // Phase 6 — write/finalise files
    section(`💾  Writing skill files to ${skillRoot}/${productSlug}/`);
    const {skillDir: finalSkillDir, skillMdPath} = await writeSkillFiles(
      skillRoot,
      structure,
      summaries,
      indexContent,
      productSlug,
      referencePlan,
      seedUrl
    );

    await persistence.complete(skillMdPath);

    console.log('');
    success(chalk.bold(`${CONFIG.updateSkillPath ? 'Skill updated' : 'Skill created'} at: ${skillMdPath}`));
    log(`Full skill directory: ${finalSkillDir}`);
    log(`Checkpoint state: ${getStatePath(finalSkillDir)}`);
  }

  console.log(chalk.bold.green('\n  ✅  All done!\n'));
}

main().catch((err) => {
  console.error(chalk.red('\n  Fatal error:'), err.message);
  process.exit(1);
});
