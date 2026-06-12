#!/usr/bin/env node

/**
 * skill-writer — AI-powered codebase → rules file generator
 * Scans a local project directory and produces structured RULES.md files
 * with project-specific instructions, tech stack boundaries, and formatting
 * rules to ensure AI agents generate high-quality, relevant outputs.
 *
 * Usage:
 *   skill-writer <path> [path2 path3 ...]
 *   skill-writer ./my-project
 *   skill-writer --focus="API layer only" ./my-project
 */

import { Ollama } from 'ollama';
import chalk from 'chalk';
import ora from 'ora';
import inquirer from 'inquirer';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ─── CONFIG ───────────────────────────────────────────────────────────────────

const CONFIG = {
  model: process.env.SKILL_WRITER_MODEL || 'gemma4',
  ollamaHost: process.env.OLLAMA_HOST || 'http://localhost:11434',
  maxFiles: parseInt(process.env.MAX_FILES || '300'),
  maxFileSizeBytes: parseInt(process.env.MAX_FILE_SIZE || String(80 * 1024)), // 80 KB
  maxFileContentChars: 6000,
  concurrency: 3,
  focus: process.env.SKILL_WRITER_FOCUS || '',
  stateDirName: '.skill-writer',
  // File extensions to read (others are listed but not read)
  readableExtensions: new Set([
    '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
    '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift',
    '.php', '.cs', '.cpp', '.c', '.h',
    '.json', '.yaml', '.yml', '.toml', '.ini', '.env.example',
    '.md', '.mdx', '.txt',
    '.css', '.scss', '.less',
    '.sh', '.bash', '.zsh',
    '.sql', '.graphql', '.gql',
    '.html', '.vue', '.svelte',
  ]),
  // Always skip these directories
  ignoreDirs: new Set([
    'node_modules', '.git', '.svn', '.hg',
    'dist', 'build', 'out', '.next', '.nuxt', '.output',
    'coverage', '.nyc_output', '__pycache__', '.pytest_cache',
    '.venv', 'venv', 'env', '.env',
    'vendor', 'Pods',
    '.cache', '.parcel-cache', '.turbo',
    'tmp', 'temp', 'logs',
    '.idea', '.vscode', '.fleet',
  ]),
  // Files to always skip
  ignoreFiles: new Set([
    'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml',
    'Gemfile.lock', 'Cargo.lock', 'poetry.lock',
    '.DS_Store', 'Thumbs.db',
  ]),
};

// ─── OLLAMA CLIENT ────────────────────────────────────────────────────────────

const ollama = new Ollama({ host: CONFIG.ollamaHost });

async function chat(systemPrompt, userContent, { json = false } = {}) {
  const response = await ollama.chat({
    model: CONFIG.model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    options: { temperature: 0.2 },
    ...(json ? { format: 'json' } : {}),
  });
  return response.message.content.trim();
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────

function log(msg)     { console.log(chalk.cyan('  →'), msg); }
function warn(msg)    { console.log(chalk.yellow('  ⚠'), msg); }
function success(msg) { console.log(chalk.green('  ✔'), msg); }
function section(msg) { console.log('\n' + chalk.bold.white(msg)); }
function indent(msg)  { console.log(chalk.gray('    ') + msg); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function slugify(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function nowIso() { return new Date().toISOString(); }

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ─── CLI PARSER ───────────────────────────────────────────────────────────────

function parseCli(argv) {
  const paths = [];
  let focusFlag = '';

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      paths.push(token);
      continue;
    }
    const [key, ...parts] = token.slice(2).split('=');
    const val = parts.join('=');

    if (key === 'model')   CONFIG.model = val;
    else if (key === 'max') CONFIG.maxFiles = parseInt(val);
    else if (key === 'out') CONFIG.outputDir = val;
    else if (key === 'focus') focusFlag = val;
    else if (key === 'fresh') CONFIG.fresh = true;
    else warn(`Unknown flag ignored: --${key}`);
  }

  if (focusFlag) CONFIG.focus = focusFlag;
  return { paths };
}

// ─── FILE SYSTEM WALKER ───────────────────────────────────────────────────────

/**
 * Recursively walk a directory and collect file entries.
 * Returns array of { relPath, absPath, ext, sizeBytes }
 */
async function walkDirectory(rootPath) {
  const files = [];

  async function walk(dir, prefix) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const relPath = path.join(prefix, entry.name);
      const absPath = path.join(dir, entry.name);

      if (entry.isDirectory()) {
        if (!CONFIG.ignoreDirs.has(entry.name)) {
          await walk(absPath, relPath);
        }
        continue;
      }

      if (!entry.isFile()) continue;
      if (CONFIG.ignoreFiles.has(entry.name)) continue;

      // Skip hidden files (dotfiles other than .env.example etc.)
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;

      const ext = path.extname(entry.name).toLowerCase();

      let sizeBytes = 0;
      try {
        const stat = await fs.stat(absPath);
        sizeBytes = stat.size;
      } catch {
        continue;
      }

      files.push({ relPath, absPath, ext, sizeBytes, name: entry.name });
    }
  }

  await walk(rootPath, '');
  return files;
}

/**
 * Read a file and return its content, truncated if needed.
 */
async function readFileContent(absPath, sizeBytes) {
  if (sizeBytes > CONFIG.maxFileSizeBytes) {
    return `[File too large (${formatBytes(sizeBytes)}) — skipped content, only path indexed]`;
  }
  try {
    const raw = await fs.readFile(absPath, 'utf-8');
    if (raw.length > CONFIG.maxFileContentChars) {
      return raw.slice(0, CONFIG.maxFileContentChars) + '\n[…truncated…]';
    }
    return raw;
  } catch {
    return '[Binary or unreadable file]';
  }
}

// ─── PROJECT ANALYSIS ─────────────────────────────────────────────────────────

/**
 * Build a project manifest: directory tree, key config files, entry points.
 */
async function buildProjectManifest(rootPath, allFiles) {
  const manifest = {
    rootPath,
    totalFiles: allFiles.length,
    extensions: {},
    keyFiles: [],
    tree: [],
  };

  // Count extensions
  for (const f of allFiles) {
    manifest.extensions[f.ext] = (manifest.extensions[f.ext] || 0) + 1;
  }

  // Identify key config / entry-point files
  const keyFileNames = new Set([
    'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'Gemfile',
    'composer.json', 'pom.xml', 'build.gradle', 'CMakeLists.txt',
    'tsconfig.json', 'tsconfig.base.json',
    '.eslintrc', '.eslintrc.js', '.eslintrc.json', '.eslintrc.yaml',
    'eslint.config.js', 'eslint.config.mjs',
    '.prettierrc', '.prettierrc.json', '.prettierrc.js', 'prettier.config.js',
    'vite.config.ts', 'vite.config.js',
    'webpack.config.js', 'webpack.config.ts',
    'next.config.js', 'next.config.ts', 'next.config.mjs',
    'nuxt.config.ts', 'nuxt.config.js',
    'astro.config.mjs', 'astro.config.ts',
    'svelte.config.js',
    'tailwind.config.js', 'tailwind.config.ts',
    'postcss.config.js',
    'docker-compose.yml', 'docker-compose.yaml', 'Dockerfile',
    '.env.example', '.env.sample',
    'jest.config.js', 'jest.config.ts', 'vitest.config.ts',
    'rollup.config.js',
    'babel.config.js', '.babelrc',
    'README.md', 'CONTRIBUTING.md',
  ]);

  for (const f of allFiles) {
    if (keyFileNames.has(f.name)) {
      manifest.keyFiles.push(f);
    }
  }

  // Build a compact directory tree (depth ≤ 3)
  const treeSet = new Set();
  for (const f of allFiles) {
    const parts = f.relPath.split(path.sep);
    for (let depth = 1; depth <= Math.min(parts.length, 3); depth++) {
      treeSet.add(parts.slice(0, depth).join('/'));
    }
  }
  manifest.tree = [...treeSet].sort();

  return manifest;
}

/**
 * Read content of all key config files and return a combined summary string.
 */
async function readKeyFileContents(keyFiles) {
  const parts = [];
  for (const f of keyFiles.slice(0, 20)) { // cap at 20 key files
    const content = await readFileContent(f.absPath, f.sizeBytes);
    parts.push(`=== ${f.relPath} ===\n${content}`);
  }
  return parts.join('\n\n');
}

// ─── PERSISTENCE ──────────────────────────────────────────────────────────────

function getStateDir(skillDir) {
  return path.join(skillDir, CONFIG.stateDirName);
}

function getStatePath(skillDir) {
  return path.join(getStateDir(skillDir), 'state.json');
}

async function pathExists(filePath) {
  try { await fs.access(filePath); return true; }
  catch { return false; }
}

async function writeJsonAtomic(filePath, value) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf-8');
  await fs.rename(tmp, filePath);
}

async function loadRunState(skillDir) {
  try {
    return JSON.parse(await fs.readFile(getStatePath(skillDir), 'utf-8'));
  } catch { return null; }
}

async function saveRunState(skillDir, state) {
  state.updatedAt = nowIso();
  await writeJsonAtomic(getStatePath(skillDir), state);
}

// ─── PROMPTS ─────────────────────────────────────────────────────────────────

const SYSTEM_DETECT_STRUCTURE = `\
You are an expert software architect. Given a project's file tree, extension counts,
and key configuration file contents, identify the project's structure and technology.

Return ONLY valid JSON — no markdown fences, no commentary — in this exact shape:
{
  "project_name": "<inferred project name>",
  "project_type": "<e.g. REST API, CLI tool, React SPA, fullstack app, library, etc.>",
  "primary_language": "<main programming language>",
  "tech_stack": ["<framework/library>", ...],
  "architecture": "<brief description: e.g. MVC, layered, monorepo, microservices>",
  "entry_points": ["<file paths that are primary entry points>"],
  "categories": [
    {
      "name": "<category name, 2-4 words>",
      "description": "<one sentence about what this layer/module covers>",
      "paths": ["<file or directory paths that belong here>"]
    }
  ]
}

Rules:
- Infer the project name from package.json, pyproject.toml, directory name, or README.
- Identify 3-8 meaningful categories (e.g. API Routes, Data Models, Auth, UI Components, Config, Tests).
- Categories should map to real architectural boundaries, not just file types.
- Entry points are files a developer would start reading first.
- Be specific about framework versions if visible in config files.`;

const SYSTEM_FILE_ANALYSER = `\
You are a senior engineer performing a code review for documentation purposes.
Analyse the given source file and extract structured knowledge for an AI coding agent.

Your output must follow this template EXACTLY:

## {file path}

**Purpose:** One sentence — what this file does and why it exists.

### Exports / Public API
List what this file exports or exposes (functions, classes, constants, routes, schemas).
Format: \`name\` — brief description. Omit if nothing meaningful is exported.

### Key patterns & conventions
Bullet list of 2-6 patterns this file demonstrates that should be followed project-wide.
E.g. error handling style, naming conventions, how deps are injected, logging approach.

### Dependencies & coupling
- **Imports from:** list of internal paths this file depends on (skip node_modules).
- **Used by:** leave blank if unknown.

### Constraints & gotchas
Bullet list of non-obvious things: env vars required, side effects, ordering requirements,
performance limits, security considerations. Omit if nothing meaningful.

---
RULES:
- Be terse. Every word must earn its place.
- Use the exact function/variable names from the code.
- If the file is a config or lock file with no logic, output only:
  ## {file path}\\n*Config/data file — see content in key files section.*
- Never invent behaviour not visible in the source.`;

const SYSTEM_RULES_WRITER = `\
You are a principal engineer writing a RULES.md file for an AI coding assistant.
This file will be injected into the AI agent's context so it produces code that
fits seamlessly into the existing codebase — correct stack, patterns, and style.

You will receive:
- Project metadata (name, type, stack, architecture)
- Key configuration file contents (package.json, tsconfig, etc.)
- Per-file analyses grouped by category
- Optional focus instructions

Write a RULES.md that STRICTLY follows this format:

---
name: {slug}
description: >
  Rules for {Project Name}. Enforces the project's {type} conventions,
  {primary language}/{framework} patterns, and architectural boundaries.
  Always load before generating, editing, or reviewing any code in this project.
---

# {Project Name} — AI Coding Rules

> Generated by skill-writer from local codebase. Stack: {tech stack list}.

## Project overview
2-3 sentences: what the project does, its architecture, and the golden rule
a contributor must never break (e.g. "never bypass the service layer", "all DB
access goes through the repository abstraction").

## Tech stack & versions
Exact list of frameworks, runtimes, and tools with versions where known.
Format: \`- **Name**: version — one-line role in the project\`

## Non-negotiable rules
Numbered list of 8-15 hard rules the AI must ALWAYS follow in this codebase.
Derived from actual patterns in the code. Bold the key term in each rule.
Cover: file structure, naming, imports, error handling, async patterns,
types/schemas, testing approach, env config, security boundaries.

## Code style & formatting
Compact reference for formatting rules observed in the code.
Cover: indentation, quotes, semicolons, line length, import order,
trailing commas, comment style. Reference config files where relevant.

## Architectural boundaries
Describe what belongs in each layer/module and what MUST NOT cross boundaries.
Format as a definition list: **Layer name** — what goes here / what must not.

## Common patterns (copy-paste starters)
3-6 code snippets showing canonical ways to do common tasks IN THIS PROJECT.
E.g. defining a route, writing a test, creating a model, handling an error.
Label each: \`### Add a new {thing}\`

## File & directory conventions
Rules for where to put new files, how to name them, what goes in index files.

## Environment & configuration
List of required env vars (from .env.example or code), config loading pattern,
and rules about what must never be hardcoded.

## Testing rules
How tests are organised, what framework is used, file naming, mocking approach,
required coverage areas. Omit if no tests found.

## What NOT to do
Bullet list of 5-10 anti-patterns specifically observed or implied by this codebase.
Be concrete: "Don't use require() — this project is ESM", not generic advice.

---
RULES FOR YOUR OUTPUT:
- Ground every rule in actual evidence from the code or config files.
- Use exact import paths, function names, and file names from the project.
- Be authoritative and terse. No generic best-practice fluff.
- If a focus instruction is present, weight rules toward that area.
- Code snippets must compile against the actual stack.`;

// ─── CORE PIPELINE ────────────────────────────────────────────────────────────

/**
 * Phase 1 — Walk the directory and collect file entries.
 */
async function discoverFiles(rootPath) {
  const spinner = ora(`Walking directory: ${rootPath}`).start();
  let files;
  try {
    files = await walkDirectory(rootPath);
  } catch (err) {
    spinner.fail(`Cannot read directory: ${err.message}`);
    return [];
  }

  files = files.slice(0, CONFIG.maxFiles);
  spinner.succeed(`Found ${files.length} files`);
  return files;
}

/**
 * Phase 2 — AI analyses the project structure and groups files into categories.
 */
async function detectStructure(rootPath, allFiles, manifest, keyFileContents) {
  const spinner = ora('Detecting project structure with AI…').start();

  const extSummary = Object.entries(manifest.extensions)
    .sort(([, a], [, b]) => b - a)
    .map(([ext, count]) => `${ext || '(no ext)'}: ${count}`)
    .join(', ');

  const userContent = [
    `Project root: ${rootPath}`,
    `Total files: ${manifest.totalFiles}`,
    `Extensions: ${extSummary}`,
    '',
    'Directory tree (depth ≤ 3):',
    manifest.tree.join('\n'),
    '',
    '=== KEY CONFIGURATION FILES ===',
    keyFileContents || '(none found)',
  ].join('\n');

  let raw;
  try {
    raw = await chat(SYSTEM_DETECT_STRUCTURE, userContent, { json: true });
  } catch (err) {
    spinner.fail('Ollama call failed during structure detection');
    throw err;
  }

  const clean = raw.replace(/```json|```/g, '').trim();
  let structure;
  try {
    structure = JSON.parse(clean);
  } catch {
    spinner.fail('Could not parse AI response as JSON');
    console.error(chalk.red('Raw response:\n'), raw.slice(0, 500));
    throw new Error('JSON parse error in detectStructure');
  }

  spinner.succeed(`Detected: ${structure.project_type} — "${structure.project_name}"`);
  return structure;
}

/**
 * Phase 3 — Interactive category selection + file assignment review.
 */
async function selectCategories(structure, allFiles) {
  section('📋  Project structure detected');
  indent(chalk.bold(`Type: `) + structure.project_type);
  indent(chalk.bold(`Stack: `) + (structure.tech_stack || []).join(', '));
  indent(chalk.bold(`Architecture: `) + structure.architecture);
  console.log('');

  structure.categories.forEach((cat, i) => {
    // Fallback length check in case the LLM omits the paths array
    const pathCount = Array.isArray(cat.paths) ? cat.paths.length : 0;
    indent(
      chalk.bold(`[${i + 1}] ${cat.name}`) +
      chalk.gray(` — ${cat.description} (${pathCount} paths)`)
    );
  });

  const { selected } = await inquirer.prompt([
    {
      type: 'checkbox',
      name: 'selected',
      message: chalk.white('Which categories should be included in the rules?'),
      choices: structure.categories.map((cat, i) => {
        const pathCount = Array.isArray(cat.paths) ? cat.paths.length : 0;
        return {
          name: `${cat.name}  ${chalk.gray('(' + pathCount + ' paths)')}`,
          value: i,
          checked: true,
        };
      }),
      validate: (ans) => ans.length > 0 || 'Select at least one category.',
    },
  ]);

  structure.categories = structure.categories.filter((_, i) => selected.includes(i));

  // Resolve which real files belong to each category
  for (const cat of structure.categories) {
    cat.resolvedFiles = [];

    // Ensure paths is always an array, even if the model hallucinates a string
    const paths = Array.isArray(cat.paths)
      ? cat.paths
      : (typeof cat.paths === 'string' ? [cat.paths] : []);

    for (const rawPattern of paths) {
      // Normalize the AI pattern to always use POSIX slashes
      const pattern = rawPattern.replace(/\\/g, '/').trim();

      for (const f of allFiles) {
        // Normalize the local file path as well so cross-platform matches don't fail
        const normalizedRelPath = f.relPath.replace(/\\/g, '/');

        if (
          normalizedRelPath.startsWith(pattern) ||
          normalizedRelPath === pattern ||
          normalizedRelPath.includes(pattern)
        ) {
          if (!cat.resolvedFiles.find((x) => x.relPath === f.relPath)) {
            cat.resolvedFiles.push(f);
          }
        }
      }
    }
    // Cap per category
    cat.resolvedFiles = cat.resolvedFiles.slice(0, 40);
  }

  const totalResolved = structure.categories.reduce((a, c) => a + c.resolvedFiles.length, 0);
  log(`Including ${structure.categories.length} categories, ~${totalResolved} files total`);
  return structure;
}

/**
 * Phase 4 — Analyse files per category using Ollama.
 * Returns Map<categoryName, analysisMarkdown[]>
 */
async function analyseFiles(structure, focus = '', skillDir, runState) {
  const analyses = new Map(
    structure.categories.map((cat) => [cat.name, []])
  );

  // Restore from checkpoint
  if (runState?.analyses) {
    for (const [catName, entries] of Object.entries(runState.analyses)) {
      if (analyses.has(catName)) {
        analyses.set(catName, entries);
      }
    }
  }

  for (const category of structure.categories) {
    section(`🔍  Analysing: ${category.name}`);

    const files = category.resolvedFiles.filter(
      (f) => CONFIG.readableExtensions.has(f.ext)
    );

    if (files.length === 0) {
      warn(`No readable source files in ${category.name} — skipping`);
      continue;
    }

    const existing = analyses.get(category.name) || [];
    const existingPaths = new Set(existing.map((e) => e.relPath));

    for (let i = 0; i < files.length; i += CONFIG.concurrency) {
      const batch = files.slice(i, i + CONFIG.concurrency);
      const results = await Promise.all(
        batch.map(async (f) => {
          if (existingPaths.has(f.relPath)) {
            const spinner = ora({ text: `  ${f.relPath}`, indent: 4 }).start();
            spinner.succeed(`  ${f.relPath} (from checkpoint)`);
            return null; // already have it
          }

          const spinner = ora({ text: `  ${f.relPath}`, indent: 4 }).start();
          try {
            const content = await readFileContent(f.absPath, f.sizeBytes);
            const focusBlock = focus ? `Focus: ${focus}\n\n` : '';
            const userPrompt =
              focusBlock +
              `File: ${f.relPath}\n` +
              `Size: ${formatBytes(f.sizeBytes)}\n\n` +
              `--- SOURCE START ---\n${content}\n--- SOURCE END ---`;

            const analysis = await chat(SYSTEM_FILE_ANALYSER, userPrompt);
            spinner.succeed(`  ${f.relPath}`);
            return { relPath: f.relPath, analysis, analysedAt: nowIso() };
          } catch (err) {
            spinner.warn(`  Skipped ${f.relPath}: ${err.message}`);
            return null;
          }
        })
      );

      for (const result of results.filter(Boolean)) {
        existing.push(result);
      }
      analyses.set(category.name, existing);

      // Checkpoint after each batch
      await saveRunState(skillDir, {
        structure,
        focus,
        analyses: Object.fromEntries(analyses),
      });

      await sleep(80);
    }
  }

  return analyses;
}

/**
 * Phase 5 — Generate the RULES.md using all analyses.
 */
async function generateRules(structure, analyses, keyFileContents, focus = '') {
  const spinner = ora('Generating RULES.md with AI…').start();

  const analysisDump = structure.categories
    .map((cat) => {
      const entries = analyses.get(cat.name) || [];
      const rendered = entries.map((e) => e.analysis).join('\n\n---\n\n');
      return `### Category: ${cat.name}\n${cat.description}\n\n${rendered || '(no files analysed)'}`;
    })
    .join('\n\n===\n\n');

  const focusBlock = focus ? `Focus instruction: ${focus}\n\n` : '';

  const userContent = [
    focusBlock,
    `Project: ${structure.project_name}`,
    `Type: ${structure.project_type}`,
    `Primary language: ${structure.primary_language}`,
    `Tech stack: ${(structure.tech_stack || []).join(', ')}`,
    `Architecture: ${structure.architecture}`,
    `Entry points: ${(structure.entry_points || []).join(', ')}`,
    '',
    '=== KEY CONFIG FILES ===',
    keyFileContents || '(none)',
    '',
    '=== PER-FILE ANALYSES BY CATEGORY ===',
    analysisDump,
  ].join('\n');

  let rules;
  try {
    rules = await chat(SYSTEM_RULES_WRITER, userContent);
  } catch (err) {
    spinner.fail('Ollama call failed during rules generation');
    throw err;
  }

  spinner.succeed('RULES.md generated');
  return rules;
}

/**
 * Phase 6 — Write output files.
 */
async function writeRulesFiles(skillRoot, structure, analyses, rulesContent, projectSlug) {
  const skillDir = path.join(skillRoot, projectSlug);
  await fs.mkdir(skillDir, { recursive: true });
  await fs.mkdir(path.join(skillDir, 'references'), { recursive: true });

  // Inject metadata comment
  const metadata = [
    '<!--',
    `Generated by skill-writer from local codebase`,
    `skill-writer-project: ${structure.project_name}`,
    `skill-writer-generated-at: ${nowIso()}`,
    `skill-writer-model: ${CONFIG.model}`,
    '-->',
  ].join('\n');

  const finalRules = `${metadata}\n\n${rulesContent.trimStart()}`;

  // Write main RULES.md
  const rulesMdPath = path.join(skillDir, 'RULES.md');
  await fs.writeFile(rulesMdPath, finalRules, 'utf-8');
  success(`Written: RULES.md`);

  // Write per-category reference files
  for (const cat of structure.categories) {
    const entries = analyses.get(cat.name) || [];
    if (entries.length === 0) continue;

    const catSlug = slugify(cat.name);
    const refPath = path.join(skillDir, 'references', `${catSlug}.md`);

    const refContent = [
      `# ${cat.name}`,
      '',
      `> ${cat.description}`,
      '',
      entries.map((e) => e.analysis).join('\n\n---\n\n'),
    ].join('\n');

    await fs.writeFile(refPath, refContent, 'utf-8');
    success(`Written: references/${catSlug}.md`);
  }

  return { skillDir, rulesMdPath };
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────

export async function main() {
  const { paths } = parseCli(process.argv.slice(2));

  if (paths.length === 0) {
    console.log(chalk.bold('\n  skill-writer') + chalk.gray(' — AI-powered codebase → rules file generator\n'));
    console.log('  Usage:  skill-writer <path> [path2 path3 ...]');
    console.log('  Flags:  --model=<name>    Override Ollama model (default: gemma4)');
    console.log('          --max=<n>         Max files to index (default: 300)');
    console.log('          --out=<dir>       Output directory (default: ./rules)');
    console.log('          --focus=<text>    Optional focus, e.g. "API layer only"');
    console.log('          --fresh           Ignore checkpoints and re-analyse all files\n');
    process.exit(0);
  }

  // Resolve and validate paths
  const resolvedPaths = [];
  for (const p of paths) {
    const abs = path.resolve(p);
    try {
      const stat = await fs.stat(abs);
      if (!stat.isDirectory()) {
        console.error(chalk.red(`  Not a directory: ${p}`));
        process.exit(1);
      }
      resolvedPaths.push(abs);
    } catch {
      console.error(chalk.red(`  Path not found: ${p}`));
      process.exit(1);
    }
  }

  const rulesRoot = CONFIG.outputDir || path.join(process.cwd(), 'rules');
  await fs.mkdir(rulesRoot, { recursive: true });

  console.log(chalk.bold.green('\n  ╔═══════════════════════════════╗'));
  console.log(chalk.bold.green('  ║      skill-writer  🛠️         ║'));
  console.log(chalk.bold.green('  ╚═══════════════════════════════╝\n'));
  log(`Model: ${chalk.yellow(CONFIG.model)}`);
  log(`Output: ${chalk.yellow(rulesRoot)}`);
  log(`Max files: ${chalk.yellow(CONFIG.maxFiles)}`);
  if (CONFIG.focus) log(`Focus: ${chalk.yellow(CONFIG.focus)}`);

  // Verify Ollama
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

  for (const rootPath of resolvedPaths) {
    section(`\n🗂️  Processing: ${rootPath}`);

    // Phase 1 — discover
    const allFiles = await discoverFiles(rootPath);
    if (allFiles.length === 0) {
      warn('No files found — skipping');
      continue;
    }

    // Build manifest + read key files
    const manifest = await buildProjectManifest(rootPath, allFiles);
    const keyFileContents = await readKeyFileContents(manifest.keyFiles);

    // Phase 2 — detect structure
    let structure;
    try {
      structure = await detectStructure(rootPath, allFiles, manifest, keyFileContents);
    } catch (err) {
      warn(`Structure detection failed: ${err.message}`);
      continue;
    }

    // Determine output dir + check for existing checkpoint
    const projectSlug = slugify(structure.project_name || path.basename(rootPath));
    const skillDir = path.join(rulesRoot, projectSlug);
    await fs.mkdir(skillDir, { recursive: true });

    let runState = null;
    if (!CONFIG.fresh) {
      runState = await loadRunState(skillDir);
      if (runState) {
        log(`Resuming from checkpoint (${Object.values(runState.analyses || {}).flat().length} files already analysed)`);
      }
    }

    // Phase 3 — user selects categories
    structure = await selectCategories(structure, allFiles);

    // Prompt for focus if not set via flag
    if (!CONFIG.focus) {
      const { focus } = await inquirer.prompt([
        {
          type: 'input',
          name: 'focus',
          message: chalk.white('Optional focus for this rules file (leave empty for full project):'),
          default: '',
          filter: (v) => v.trim(),
        },
      ]);
      CONFIG.focus = focus;
    }

    // Confirm before heavy lifting
    const totalFiles = structure.categories.reduce((a, c) => a + c.resolvedFiles.length, 0);
    const alreadyDone = Object.values(runState?.analyses || {}).flat().length;
    const { proceed } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'proceed',
        message: chalk.white(
          `About to analyse ~${totalFiles} files (${alreadyDone} already checkpointed). Continue?`
        ),
        default: true,
      },
    ]);
    if (!proceed) { warn('Skipped.'); continue; }

    // Phase 4 — analyse files
    const analyses = await analyseFiles(structure, CONFIG.focus, skillDir, runState);

    // Phase 5 — generate rules
    const rulesContent = await generateRules(structure, analyses, keyFileContents, CONFIG.focus);

    // Phase 6 — write files
    section(`💾  Writing rules files to ${rulesRoot}/${projectSlug}/`);
    const { skillDir: finalDir, rulesMdPath } = await writeRulesFiles(
      rulesRoot, structure, analyses, rulesContent, projectSlug
    );

    // Clear checkpoint on success
    try {
      await fs.rm(path.join(finalDir, CONFIG.stateDirName), { recursive: true, force: true });
    } catch { /* ignore */ }

    console.log('');
    success(chalk.bold(`Rules created at: ${rulesMdPath}`));
    log(`Full rules directory: ${finalDir}`);
  }

  console.log(chalk.bold.green('\n  ✅  All done!\n'));
}

main().catch((err) => {
  console.error(chalk.red('\n  Fatal error:'), err.message);
  process.exit(1);
});


