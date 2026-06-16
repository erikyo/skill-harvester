import chalk from "chalk";
import inquirer from "inquirer";
import ora from "ora";
import { CONFIG } from "./config.js";
import { chat } from "../shared/ollama.js";
import { section, indent, log, warn } from "../shared/logger.js";
import { formatBytes, sleep } from "../shared/utils.js";
import { nowIso, saveRunState } from "../shared/state.js";
import { readFileContent } from "./scanner.js";
import { SYSTEM_DETECT_STRUCTURE, SYSTEM_FILE_ANALYSER, SYSTEM_RULES_WRITER } from "./prompts.js";

export async function detectStructure(rootPath, allFiles, manifest, keyFileContents) {
	const spinner = ora("Detecting project structure with AI…").start();

	const extSummary = Object.entries(manifest.extensions)
		.sort(([, a], [, b]) => b - a)
		.map(([ext, count]) => `${ext || "(no ext)"}: ${count}`)
		.join(", ");

	const userContent = [
		`Project root: ${rootPath}`,
		`Total files: ${manifest.totalFiles}`,
		`Extensions: ${extSummary}`,
		"",
		"Directory tree (depth ≤ 3):",
		manifest.tree.join("\n"),
		"",
		"=== KEY CONFIGURATION FILES ===",
		keyFileContents || "(none found)",
	].join("\n");

	let raw;
	try {
		raw = await chat(SYSTEM_DETECT_STRUCTURE, userContent, { json: true });
	} catch (err) {
		spinner.fail("Ollama call failed during structure detection");
		throw err;
	}

	const clean = raw.replace(/```json|```/g, "").trim();
	let structure;
	try {
		structure = JSON.parse(clean);
	} catch {
		spinner.fail("Could not parse AI response as JSON");
		console.error(chalk.red("Raw response:\n"), raw.slice(0, 500));
		throw new Error("JSON parse error in detectStructure");
	}

	spinner.succeed(`Detected: ${structure.project_type} — "${structure.project_name}"`);
	return structure;
}

export async function selectCategories(structure, allFiles) {
	section("📋  Project structure detected");
	indent(chalk.bold(`Type: `) + structure.project_type);
	indent(chalk.bold(`Stack: `) + (structure.tech_stack || []).join(", "));
	indent(chalk.bold(`Architecture: `) + structure.architecture);
	console.log("");

	structure.categories.forEach((cat, i) => {
		const pathCount = Array.isArray(cat.paths) ? cat.paths.length : 0;
		indent(chalk.bold(`[${i + 1}] ${cat.name}`) + chalk.gray(` — ${cat.description} (${pathCount} paths)`));
	});

	const { selected } = await inquirer.prompt([
		{
			type: "checkbox",
			name: "selected",
			message: chalk.white("Which categories should be included in the rules?"),
			choices: structure.categories.map((cat, i) => {
				const pathCount = Array.isArray(cat.paths) ? cat.paths.length : 0;
				return {
					name: `${cat.name}  ${chalk.gray("(" + pathCount + " paths)")}`,
					value: i,
					checked: true,
				};
			}),
			validate: (ans) => ans.length > 0 || "Select at least one category.",
		},
	]);

	structure.categories = structure.categories.filter((_, i) => selected.includes(i));

	for (const cat of structure.categories) {
		cat.resolvedFiles = [];

		const paths = Array.isArray(cat.paths) ? cat.paths : typeof cat.paths === "string" ? [cat.paths] : [];

		for (const rawPattern of paths) {
			const pattern = rawPattern.replace(/\\/g, "/").trim();

			for (const f of allFiles) {
				const normalizedRelPath = f.relPath.replace(/\\/g, "/");

				if (normalizedRelPath.startsWith(pattern) || normalizedRelPath === pattern || normalizedRelPath.includes(pattern)) {
					if (!cat.resolvedFiles.find((x) => x.relPath === f.relPath)) {
						cat.resolvedFiles.push(f);
					}
				}
			}
		}
		cat.resolvedFiles = cat.resolvedFiles.slice(0, 40);
	}

	const totalResolved = structure.categories.reduce((a, c) => a + c.resolvedFiles.length, 0);
	log(`Including ${structure.categories.length} categories, ~${totalResolved} files total`);
	return structure;
}

export async function analyseFiles(structure, focus = "", skillDir, runState) {
	const analyses = new Map(structure.categories.map((cat) => [cat.name, []]));

	if (runState?.analyses) {
		for (const [catName, entries] of Object.entries(runState.analyses)) {
			if (analyses.has(catName)) {
				analyses.set(catName, entries);
			}
		}
	}

	for (const category of structure.categories) {
		section(`🔍  Analysing: ${category.name}`);

		const files = category.resolvedFiles.filter((f) => CONFIG.readableExtensions.has(f.ext));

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
						return null;
					}

					const spinner = ora({ text: `  ${f.relPath}`, indent: 4 }).start();
					try {
						const content = await readFileContent(f.absPath, f.sizeBytes);
						const focusBlock = focus ? `Focus: ${focus}\n\n` : "";
						const userPrompt = focusBlock + `File: ${f.relPath}\n` + `Size: ${formatBytes(f.sizeBytes)}\n\n` + `--- SOURCE START ---\n${content}\n--- SOURCE END ---`;

						const analysis = await chat(SYSTEM_FILE_ANALYSER, userPrompt);
						spinner.succeed(`  ${f.relPath}`);
						return { relPath: f.relPath, analysis, analysedAt: nowIso() };
					} catch (err) {
						spinner.warn(`  Skipped ${f.relPath}: ${err.message}`);
						return null;
					}
				}),
			);

			for (const result of results.filter(Boolean)) {
				existing.push(result);
			}
			analyses.set(category.name, existing);

			await saveRunState(skillDir, CONFIG.stateDirName, {
				structure,
				focus,
				analyses: Object.fromEntries(analyses),
			});

			await sleep(80);
		}
	}

	return analyses;
}

export async function generateRules(structure, analyses, keyFileContents, focus = "") {
	const spinner = ora("Generating RULES.md with AI…").start();

	const analysisDump = structure.categories
		.map((cat) => {
			const entries = analyses.get(cat.name) || [];
			const rendered = entries.map((e) => e.analysis).join("\n\n---\n\n");
			return `### Category: ${cat.name}\n${cat.description}\n\n${rendered || "(no files analysed)"}`;
		})
		.join("\n\n===\n\n");

	const focusBlock = focus ? `Focus instruction: ${focus}\n\n` : "";

	const userContent = [
		focusBlock,
		`Project: ${structure.project_name}`,
		`Type: ${structure.project_type}`,
		`Primary language: ${structure.primary_language}`,
		`Tech stack: ${(structure.tech_stack || []).join(", ")}`,
		`Architecture: ${structure.architecture}`,
		`Entry points: ${(structure.entry_points || []).join(", ")}`,
		"",
		"=== KEY CONFIG FILES ===",
		keyFileContents || "(none)",
		"",
		"=== PER-FILE ANALYSES BY CATEGORY ===",
		analysisDump,
	].join("\n");

	let rules;
	try {
		rules = await chat(SYSTEM_RULES_WRITER, userContent);
	} catch (err) {
		spinner.fail("Ollama call failed during rules generation");
		throw err;
	}

	spinner.succeed("RULES.md generated");
	return rules;
}
