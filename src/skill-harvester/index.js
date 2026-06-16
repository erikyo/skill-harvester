import fs from "fs/promises";
import path from "path";
import chalk from "chalk";
import ora from "ora";
import inquirer from "inquirer";
import * as ollama from "ollama";
import { CONFIG } from "./config.js";
import { normaliseLanguage, languageToAcceptHeader, slugify } from "./url-utils.js";
import { discoverPages, reviewAcquiredDocumentation } from "./crawler.js";
import { collectFocusInstructions, categorisePages, selectCategories, selectReferenceLayout, buildReferencePlan, summarisePages, generateIndex } from "./ai-tasks.js";
import { log, warn, section, success } from "../shared/logger.js";
import { nowIso, getStatePath, writeJsonAtomic, loadRunState, saveRunState, loadRunStateByPath, saveRunStateByPath, moveStateFile, plainToSummariesMap, summariesMapToPlain, upsertSummaryEntry } from "../shared/state.js";
function formatSummaryEntry(entry) {
	return [`<!-- Source: ${entry.url} -->`, entry.summary].join("\n");
}

function getSummaryForPage(summaries, categoryName, pageIndex) {
	const entries = summaries.get(categoryName) || [];
	return entries.find((entry) => entry.pageIndex === pageIndex);
}

function getCategoryPlan(referencePlan, categoryName) {
	return referencePlan.categories.find((category) => category.name === categoryName);
}

function removeExistingHarvesterComment(content) {
	return String(content || "").replace(
		/<!--\s*This is the documentation automatically transcribed using skill-harvester[\s\S]*?-->\s*/i,
		"",
	);
}

function escapeYamlString(value) {
	return String(value || "")
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"');
}

function buildSkillSourceComment(sourceUrl) {
	return [
		"<!--",
		`This is the documentation automatically transcribed using skill-harvester from ${sourceUrl}`,
		`skill-harvester-source-url: ${sourceUrl}`,
		`skill-harvester-generated-at: ${nowIso()}`,
		`skill-harvester-language: ${CONFIG.language}`,
		`skill-harvester-model: ${CONFIG.model}`,
		"-->",
	].join("\n");
}

function injectSkillMetadata(indexContent, sourceUrl) {
	const comment = buildSkillSourceComment(sourceUrl);
	const content = removeExistingHarvesterComment(indexContent).trimStart();

	if (!content.startsWith("---")) {
		return `${comment}\n\n${content}`;
	}

	const frontmatterEnd = content.indexOf("\n---", 3);
	if (frontmatterEnd === -1) {
		return `${comment}\n\n${content}`;
	}

	let frontmatter = content.slice(3, frontmatterEnd).trim();
	const rest = content.slice(frontmatterEnd + 4).trimStart();

	frontmatter = frontmatter
		.split("\n")
		.filter((line) => !/^source_url\s*:/i.test(line.trim()))
		.join("\n")
		.trim();

	const sourceLine = `source_url: "${escapeYamlString(sourceUrl)}"`;
	const updatedFrontmatter = frontmatter ? `${frontmatter}\n${sourceLine}` : sourceLine;

	return `---\n${updatedFrontmatter}\n---\n\n${comment}\n\n${rest}`;
}

function extractSourceUrlFromSkill(content) {
	const text = String(content || "");
	const patterns = [
		/skill-harvester-source-url:\s*(https?:\/\/[^\s]+)/i,
		/^source_url:\s*["']?([^"'\n]+)["']?\s*$/im,
		/skill-harvester from\s+(https?:\/\/[^\s<]+)/i,
	];

	for (const pattern of patterns) {
		const match = text.match(pattern);
		if (match?.[1]) return match[1].trim().replace(/[).,;]+$/g, "");
	}

	return null;
}

async function resolveSkillMdPath(skillPathOrDir) {
	const resolved = path.resolve(skillPathOrDir || ".");
	const stat = await fs.stat(resolved);
	if (stat.isDirectory()) return path.join(resolved, "SKILL.md");
	return resolved;
}

async function resolveUpdateTarget(skillPathOrDir) {
	const skillMdPath = await resolveSkillMdPath(skillPathOrDir);
	const content = await fs.readFile(skillMdPath, "utf-8");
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
		if (!token.startsWith("--")) {
			args.push(token);
			continue;
		}

		const [key, ...parts] = token.slice(2).split("=");
		let val = parts.join("=");

		if ((key === "update" || key === "resume") && !val) {
			const next = argv[i + 1];
			if (next && !next.startsWith("--")) {
				val = next;
				i += 1;
			}
		}

		if (key === "model") CONFIG.model = val;
		else if (key === "max") CONFIG.maxPagesPerDomain = parseInt(val);
		else if (key === "out") CONFIG.outputDir = val;
		else if (key === "lang" || key === "language") {
			CONFIG.language = normaliseLanguage(val);
			languageFlagProvided = true;
		} else if (key === "focus") CONFIG.focus = val;
		else if (key === "update") CONFIG.updateSkillPath = val || ".";
		else if (key === "resume") CONFIG.resumeSkillPath = val || ".";
		else if (key === "fresh") CONFIG.fresh = true;
		else if (key === "source" || key === "url") CONFIG.sourceUrlOverride = val;
		else warn(`Unknown flag ignored: --${key}`);
	}

	return { args, languageFlagProvided };
}

async function writeSingleReferenceFile(skillDir, structure, summaries, referencePlan, { logWrites = false } = {}) {
	const content = structure.categories
		.map((category) => {
			const pages = summaries.get(category.name) || [];
			return [
				`# ${category.name}`,
				"",
				`> ${category.description}`,
				"",
				pages.length ? pages.map(formatSummaryEntry).join("\n\n---\n\n") : "*No pages processed yet.*",
			].join("\n");
		})
		.join("\n\n---\n\n");

	const filePath = path.join(skillDir, referencePlan.allFile.relativePath);
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, content, "utf-8");
	if (logWrites) success(`Written: ${referencePlan.allFile.relativePath}`);
}

async function writeCategoryReferenceFile(skillDir, category, categoryPlan, summaries, { logWrites = false } = {}) {
	const filePath = path.join(skillDir, categoryPlan.file.relativePath);
	const pages = summaries.get(category.name) || [];
	const content = `# ${category.name}\n\n> ${category.description}\n\n` + (pages.length ? pages.map(formatSummaryEntry).join("\n\n---\n\n") : "*No pages processed yet.*");

	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, content, "utf-8");
	if (logWrites) success(`Written: ${categoryPlan.file.relativePath}  (${pages.length} pages)`);
}

async function writeExpandedCategoryIndex(skillDir, category, categoryPlan, { logWrites = false } = {}) {
	const categoryIndexContent = [
		`# ${category.name}`,
		"",
		`> ${category.description}`,
		"",
		"## Pages",
		"",
		...categoryPlan.files.map((file) => `- \`./${path.basename(file.relativePath)}\` — ${file.label}`),
	].join("\n");

	const categoryIndexPath = path.join(skillDir, categoryPlan.indexFile.relativePath);
	await fs.mkdir(path.dirname(categoryIndexPath), { recursive: true });
	await fs.writeFile(categoryIndexPath, categoryIndexContent, "utf-8");
	if (logWrites) success(`Written: ${categoryPlan.indexFile.relativePath}`);
}

async function writeExpandedPageReference(skillDir, file, entry, { logWrites = false } = {}) {
	const filePath = path.join(skillDir, file.relativePath);
	const content = entry ? `# ${entry.title}\n\n<!-- Source: ${entry.url} -->\n\n${entry.summary}` : `# ${file.label}\n\n<!-- Source: ${file.url} -->\n\n*Summary unavailable — page fetch or extraction failed.*\n`;

	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, content, "utf-8");
	if (logWrites) success(`Written: ${file.relativePath}`);
}

async function writeAllReferenceFiles(skillDir, structure, summaries, referencePlan, { logWrites = false } = {}) {
	const refsDir = path.join(skillDir, "references");
	await fs.mkdir(refsDir, { recursive: true });

	if (referencePlan.mode === "single") {
		await writeSingleReferenceFile(skillDir, structure, summaries, referencePlan, { logWrites });
		return;
	}

	for (const category of structure.categories) {
		const categoryPlan = getCategoryPlan(referencePlan, category.name);
		if (!categoryPlan) continue;

		if (categoryPlan.mode === "category") {
			await writeCategoryReferenceFile(skillDir, category, categoryPlan, summaries, { logWrites });
			continue;
		}

		await writeExpandedCategoryIndex(skillDir, category, categoryPlan, { logWrites });

		for (const file of categoryPlan.files) {
			const entry = getSummaryForPage(summaries, category.name, file.pageIndex);
			if (entry) await writeExpandedPageReference(skillDir, file, entry, { logWrites });
		}
	}
}

async function initialiseReferenceFiles(skillDir, structure, summaries, referencePlan) {
	await fs.mkdir(path.join(skillDir, "references"), { recursive: true });
	await writeAllReferenceFiles(skillDir, structure, summaries, referencePlan, { logWrites: false });
}

async function writeReferenceForEntry(skillDir, structure, summaries, referencePlan, categoryName, entry) {
	if (referencePlan.mode === "single") {
		await writeSingleReferenceFile(skillDir, structure, summaries, referencePlan, { logWrites: false });
		return;
	}

	const category = structure.categories.find((item) => item.name === categoryName);
	const categoryPlan = getCategoryPlan(referencePlan, categoryName);
	if (!category || !categoryPlan) return;

	if (categoryPlan.mode === "category") {
		await writeCategoryReferenceFile(skillDir, category, categoryPlan, summaries, { logWrites: false });
		return;
	}

	await writeExpandedCategoryIndex(skillDir, category, categoryPlan, { logWrites: false });
	const file = categoryPlan.files.find((item) => item.pageIndex === entry.pageIndex);
	if (file) await writeExpandedPageReference(skillDir, file, entry, { logWrites: false });
}


function createPersistenceContext({ skillDir, runState, structure, referencePlan }) {
	const summaries = plainToSummariesMap(runState.summaries || {});
	let queue = Promise.resolve();

	const serial = (fn) => {
		queue = queue.then(fn, fn);
		return queue;
	};

	const updateStateFromMap = () => {
		runState.summaries = summariesMapToPlain(summaries);
		runState.processedPages = Object.values(runState.summaries).reduce((total, entries) => total + (Array.isArray(entries) ? entries.length : 0), 0);
	};

	return {
		summaries,
		async saveSummary(categoryName, entry) {
			return serial(async () => {
				upsertSummaryEntry(summaries, categoryName, entry);
				updateStateFromMap();
				runState.status = "running";
				await saveRunState(skillDir, CONFIG.stateDirName, runState);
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
				runState.skippedPages = (runState.skippedPages || []).filter((item) => !(item.categoryName === categoryName && item.pageIndex === pageIndex));
				runState.skippedPages.push({
					categoryName,
					pageIndex,
					url,
					reason,
					skippedAt: nowIso(),
				});
				await saveRunState(skillDir, CONFIG.stateDirName, runState);
			});
		},
		async complete(indexPath) {
			return serial(async () => {
				updateStateFromMap();
				runState.status = "completed";
				runState.completedAt = nowIso();
				runState.skillMdPath = indexPath;
				await saveRunState(skillDir, CONFIG.stateDirName, runState);
			});
		},
		async drain() {
			await queue;
		},
	};
}

async function writeSkillFiles(skillRoot, structure, summaries, indexContent, productSlug, referencePlan, sourceUrl) {
	const skillDir = path.join(skillRoot, productSlug);
	await fs.mkdir(skillDir, { recursive: true });

	await writeAllReferenceFiles(skillDir, structure, summaries, referencePlan, { logWrites: true });

	let index = indexContent;
	if (referencePlan.mode === "single") {
		for (const category of structure.categories) {
			index = index.replaceAll(`./references/${slugify(category.name)}.md`, referencePlan.allFile.path);
		}
	} else {
		for (const categoryPlan of referencePlan.categories) {
			if (categoryPlan.mode === "expanded") {
				index = index.replaceAll(`./references/${categoryPlan.slug}.md`, categoryPlan.indexFile.path);
			}
		}
	}

	index = injectSkillMetadata(index, sourceUrl);

	const skillMdPath = path.join(skillDir, "SKILL.md");
	await fs.writeFile(skillMdPath, index, "utf-8");
	success(`Written: SKILL.md`);

	const fileMap = [];
	if (referencePlan.mode === "single") {
		fileMap.push({ name: "All references", slug: "all", file: path.join(skillDir, referencePlan.allFile.relativePath) });
	} else {
		for (const categoryPlan of referencePlan.categories) {
			if (categoryPlan.mode === "category") {
				fileMap.push({ name: categoryPlan.name, slug: categoryPlan.slug, file: path.join(skillDir, categoryPlan.file.relativePath) });
			} else {
				fileMap.push({ name: `${categoryPlan.name} index`, slug: categoryPlan.slug, file: path.join(skillDir, categoryPlan.indexFile.relativePath) });
				for (const file of categoryPlan.files) {
					fileMap.push({ name: file.label, slug: file.slug, file: path.join(skillDir, file.relativePath) });
				}
			}
		}
	}

	return { skillDir, skillMdPath, fileMap };
}

export async function main() {
	let { args, languageFlagProvided } = parseCli(process.argv.slice(2));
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
			console.error(chalk.red("\n  Could not find a source URL in the existing SKILL.md."));
			console.log(chalk.yellow("  Run again with a URL, for example:"));
			console.log(chalk.yellow(`  skill-harvester --update=${updateTarget.skillDir} https://example.com/docs\n`));
			process.exit(1);
		}

		args = [sourceUrl];
		CONFIG.outputDir = CONFIG.outputDir || path.dirname(updateTarget.skillDir);
		forcedProductSlug = path.basename(updateTarget.skillDir);
	}

	if (args.length === 0) {
		console.log(chalk.bold("\n  skill-harvester") + chalk.gray(" — AI-powered documentation → skill file generator\n"));
		console.log("  Usage:  skill-harvester <url> [url2 url3 ...]");
		console.log("          skill-harvester --update=<skill-dir-or-SKILL.md>");
		console.log("          skill-harvester --resume=<skill-dir-or-SKILL.md>");
		console.log("  Flags:  --model=<name>   Override Ollama model (default: gemma4)");
		console.log("          --max=<n>        Max pages per domain (default: 400)");
		console.log("          --out=<dir>      Output directory (default: ./skills)");
		console.log("          --lang=<code>    Documentation language to request (default: en)");
		console.log('          --focus=<text>   Optional focus topic or URL, e.g. "API only"');
		console.log("          --update=<path>  Rebuild an existing skill using the URL stored in SKILL.md");
		console.log("          --resume=<path>  Resume a previously interrupted run");
		console.log("          --fresh          Ignore existing checkpoints and regenerate summaries");
		console.log("          --source=<url>   Override the stored source URL when updating\n");
		process.exit(0);
	}

	if (!languageFlagProvided) {
		const { language } = await inquirer.prompt([
			{
				type: "input",
				name: "language",
				message: chalk.white("Documentation language to fetch:"),
				default: CONFIG.language || "en",
				filter: (value) => normaliseLanguage(value),
			},
		]);
		CONFIG.language = language;
	}

	const skillRoot = CONFIG.outputDir || path.join(process.cwd(), "skills");
	await fs.mkdir(skillRoot, { recursive: true });

	console.log(chalk.bold.green("\n  ╔═══════════════════════════════╗"));
	console.log(chalk.bold.green("  ║     skill-harvester  🌿       ║"));
	console.log(chalk.bold.green("  ╚═══════════════════════════════╝\n"));
	log(`Model: ${chalk.yellow(CONFIG.model)}`);
	log(`Output: ${chalk.yellow(skillRoot)}`);
	log(`Language: ${chalk.yellow(CONFIG.language)} (${languageToAcceptHeader(CONFIG.language)})`);
	log(`Seed URLs: ${args.length}`);
	if (CONFIG.updateSkillPath) log(`Update mode: ${chalk.yellow(updateTarget.skillDir)}`);
	if (CONFIG.resumeSkillPath) log(`Resume mode: ${chalk.yellow(updateTarget.skillDir)}`);

	const pingSpinner = ora("Connecting to Ollama…").start();
	try {
		await ollama.default.list();
		pingSpinner.succeed("Ollama is running");
	} catch {
		pingSpinner.fail(`Cannot reach Ollama at ${CONFIG.ollamaHost}`);
		console.log(chalk.red("\n  Make sure Ollama is running: ollama serve"));
		console.log(chalk.red(`  And that the model is available: ollama pull ${CONFIG.model}\n`));
		process.exit(1);
	}

	for (const seedUrl of args) {
		section(`\n🔍  Processing: ${seedUrl}`);

		const globalStateDir = path.join(skillRoot, CONFIG.stateDirName);
		await fs.mkdir(globalStateDir, { recursive: true });
		const stateSlug = slugify(seedUrl);
		const globalStatePath = path.join(globalStateDir, `state-${stateSlug}.json`);

		let runState = await loadRunStateByPath(globalStatePath);
		
		let allPages = [];
		let focus = CONFIG.focus || "";
		let structure = null;
		let referenceLayout = null;
		let referencePlan = null;
		
		if (runState && !CONFIG.fresh && !explicitResume) {
			const { shouldResume } = await inquirer.prompt([
				{
					type: "confirm",
					name: "shouldResume",
					message: chalk.white(`Found a partially saved run for ${seedUrl}. Resume from checkpoint?`),
					default: true,
				},
			]);
			if (!shouldResume) runState = null;
		} else if (CONFIG.fresh) {
			runState = null;
		}

		if (!runState) {
			runState = {
				version: 2,
				status: "running",
				sourceUrl: seedUrl,
				model: CONFIG.model,
				language: CONFIG.language,
				summaries: {},
				skippedPages: [],
				createdAt: nowIso(),
				updatedAt: nowIso(),
			};
		}

		if (runState.allPages && runState.allPages.length > 0) {
			allPages = runState.allPages;
			log(`Discovered ${allPages.length} pages (loaded from state)`);
		} else {
			allPages = await discoverPages(seedUrl);
			if (allPages.length === 0) {
				warn("No pages found — skipping URL");
				continue;
			}
			log(`Discovered ${allPages.length} pages`);
			runState.allPages = allPages;
			await saveRunStateByPath(globalStatePath, runState);
		}

		if (runState.reviewed) {
			log("Pages already reviewed (loaded from state)");
		} else {
			allPages = await reviewAcquiredDocumentation(allPages);
			runState.allPages = allPages;
			runState.reviewed = true;
			await saveRunStateByPath(globalStatePath, runState);
		}

		if (runState.focusCollected) {
			focus = runState.focus;
			log("Focus instructions already collected (loaded from state)");
		} else {
			const focusResult = await collectFocusInstructions(allPages);
			allPages = focusResult.pages;
			focus = focusResult.focus;
			runState.allPages = allPages;
			runState.focus = focus;
			runState.focusCollected = true;
			await saveRunStateByPath(globalStatePath, runState);
		}

		if (runState.structure) {
			structure = runState.structure;
			log("Categories already defined (loaded from state)");
		} else {
			try {
				structure = await categorisePages(allPages, focus);
				runState.structure = structure;
				await saveRunStateByPath(globalStatePath, runState);
			} catch (err) {
				warn(`Categorisation failed: ${err.message}`);
				continue;
			}
		}

		if (runState.categoriesSelected) {
			log("Categories already selected (loaded from state)");
		} else {
			structure = await selectCategories(structure);
			runState.structure = structure;
			runState.categoriesSelected = true;
			await saveRunStateByPath(globalStatePath, runState);
		}

		if (runState.referenceLayout) {
			referenceLayout = runState.referenceLayout;
			log("Reference layout already selected (loaded from state)");
		} else {
			referenceLayout = await selectReferenceLayout(structure);
			runState.referenceLayout = referenceLayout;
			await saveRunStateByPath(globalStatePath, runState);
		}

		if (runState.referencePlan) {
			referencePlan = runState.referencePlan;
		} else {
			referencePlan = buildReferencePlan(structure, allPages, referenceLayout);
			runState.referencePlan = referencePlan;
			await saveRunStateByPath(globalStatePath, runState);
		}

		const productSlug = forcedProductSlug || slugify(structure.product);
		const skillDir = path.join(skillRoot, productSlug);
		await fs.mkdir(skillDir, { recursive: true });

		// We now have the skillDir, let's load any existing state there in case it's an update/resume of a completed skill
		const finalStatePath = getStatePath(skillDir, CONFIG.stateDirName);
		const existingFinalState = await loadRunStateByPath(finalStatePath);
		
		if (existingFinalState && existingFinalState.status === "completed" && !CONFIG.fresh) {
			// Merge the old summaries into the new runState
			runState.summaries = { ...existingFinalState.summaries, ...runState.summaries };
			log(`Loaded ${Object.keys(existingFinalState.summaries || {}).length} existing category summaries from previous completed run`);
		} else if (existingFinalState && existingFinalState.status !== "completed" && !CONFIG.fresh) {
			// If there's an interrupted run in the final dir and we haven't overwritten it, merge it
			runState.summaries = { ...existingFinalState.summaries, ...runState.summaries };
		}
		
		runState.productSlug = productSlug;
		runState.product = structure.product;
		
		// Move our global state into the final directory location and start using it there
		await moveStateFile(globalStatePath, finalStatePath);
		await saveRunStateByPath(finalStatePath, runState);

		const persistence = createPersistenceContext({ skillDir, runState, structure, referencePlan });

		await initialiseReferenceFiles(skillDir, structure, persistence.summaries, referencePlan);

		console.log("");
		const alreadyProcessed = Object.values(runState.summaries || {}).reduce((total, entries) => total + (Array.isArray(entries) ? entries.length : 0), 0);
		const totalPages = structure.categories.reduce((a, c) => a + c.pages.length, 0);
		const { proceed } = await inquirer.prompt([
			{
				type: "confirm",
				name: "proceed",
				message: chalk.white(`About to fetch & summarise ${totalPages} pages (${alreadyProcessed} already checkpointed). Continue?`),
				default: true,
			},
		]);
		if (!proceed) {
			warn("Skipped.");
			continue;
		}

		const summaries = await summarisePages(structure, allPages, focus, persistence);
		const indexContent = await generateIndex(structure, summaries, referencePlan, focus);

		section(`💾  Writing skill files to ${skillRoot}/${productSlug}/`);
		const { skillDir: finalSkillDir, skillMdPath } = await writeSkillFiles(skillRoot, structure, summaries, indexContent, productSlug, referencePlan, seedUrl);

		await persistence.complete(skillMdPath);

		console.log("");
		success(chalk.bold(`${CONFIG.updateSkillPath ? "Skill updated" : "Skill created"} at: ${skillMdPath}`));
		log(`Full skill directory: ${finalSkillDir}`);
		log(`Checkpoint state: ${finalStatePath}`);
	}

	console.log(chalk.bold.green("\n  ✅  All done!\n"));
}
