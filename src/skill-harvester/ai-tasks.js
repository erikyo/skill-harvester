import inquirer from "inquirer";
import chalk from "chalk";
import ora from "ora";
import { CONFIG } from "./config.js";
import { chat } from "../shared/ollama.js";
import { section, log, warn, indent, success } from "../shared/logger.js";
import { upsertSummaryEntry } from "../shared/state.js";
import { nowIso } from "../shared/utils.js";
import { extractUrls, mergePageLists, labelFromUrl, makeUniqueSlug, slugify } from "./url-utils.js";
import { discoverPages, fetchPageForSummary, extractPageContent } from "./crawler.js";
import { SYSTEM_ANALYSE_STRUCTURE, SYSTEM_PAGE_EXTRACTOR, SYSTEM_INDEX_WRITER } from "./prompts.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function collectFocusInstructions(pages) {
	const defaultFocus = CONFIG.focus || "";
	const { focus } = await inquirer.prompt([
		{
			type: "input",
			name: "focus",
			message: chalk.white("Optional focus for this skill (topic or URL, leave empty for full docs):"),
			default: defaultFocus,
			filter: (value) => value.trim(),
		},
	]);

	const parsePositiveInt = (value, fallback) => {
		const parsed = Number.parseInt(value, 10);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
	};

	const pageLimit = parsePositiveInt(
		process.env.SKILL_HARVESTER_CATEGORISE_PAGE_LIMIT || process.env.SKILL_HARVESTER_FOCUS_PAGE_LIMIT,
		200,
	);

	const chunkSize = parsePositiveInt(process.env.SKILL_HARVESTER_FOCUS_AI_CHUNK_SIZE, 35);
	const keepPerChunk = parsePositiveInt(process.env.SKILL_HARVESTER_FOCUS_AI_KEEP_PER_CHUNK, 35);

	const focusUrls = extractUrls(focus);
	const focusText = String(focus || "").replace(/https?:\/\/[^\s,]+/g, " ").trim();
	const hasUsefulFocus = focusText.length > 0 || focusUrls.length > 0;

	let allPages = mergePageLists(pages);

	for (const url of focusUrls) {
		section(`🎯  Fetching focus URL and child pages: ${url}`);
		const focusedPages = await discoverPages(url);
		allPages = mergePageLists(allPages, focusedPages);
		log(`Acquired ${allPages.length} unique pages after focus merge`);
	}

	if (allPages.length <= pageLimit) {
		return { pages: allPages, focus };
	}

	if (!hasUsefulFocus) {
		warn(`No focus was provided, but ${allPages.length} pages were discovered. Keeping the first ${pageLimit} pages to protect the local model.`);
		return { pages: allPages.slice(0, pageLimit), focus };
	}

	const parseModelJson = (raw) => {
		const clean = String(raw || "").replace(/```json/gi, "").replace(/```/g, "").trim();
		try {
			return JSON.parse(clean);
		} catch {
			const start = clean.indexOf("{");
			const end = clean.lastIndexOf("}");
			if (start >= 0 && end > start) {
				try {
					return JSON.parse(clean.slice(start, end + 1));
				} catch {
					return null;
				}
			}
			return null;
		}
	};

	const focusTerms = [
		...new Set(
			focusText
				.toLowerCase()
				.split(/[^a-z0-9_]+/i)
				.map((term) => term.trim())
				.filter((term) => term.length >= 3)
				.filter((term) => !["the", "and", "for", "with", "this", "that", "from", "into", "only", "docs", "doc", "documentation", "focused", "focus", "please", "about", "using", "use"].includes(term)),
		),
	];

	const heuristicScore = (page) => {
		const label = String(page.label || "").toLowerCase();
		const url = String(page.url || "").toLowerCase();
		const haystack = `${label} ${url}`;

		let score = 0;
		for (const term of focusTerms) {
			if (label.includes(term)) score += 40;
			if (url.includes(term)) score += 15;
		}

		if (/\b(api|reference|endpoint|endpoints|rest|request|response|authentication|auth|oauth|token|access-token|webhook|webhooks|event|events)\b/i.test(haystack)) {
			score += 30;
		}

		if (/\b(country|region|indonesia|thailand|vietnam|currency|timezone|billing|invoice|policy|release-notes|what-s-new|migrate|migration)\b/i.test(haystack)) {
			score -= 20;
		}

		return score;
	};

	const heuristicPick = (candidatePages, maxItems) => {
		return candidatePages
			.map((page, index) => ({ page, index, score: heuristicScore(page) }))
			.sort((a, b) => {
				if (b.score !== a.score) return b.score - a.score;
				return a.index - b.index;
			})
			.slice(0, maxItems)
			.sort((a, b) => a.index - b.index)
			.map(({ page }) => page);
	};

	const selectFocusedPagesFromChunk = async (chunk, passNumber, chunkNumber, totalChunks) => {
		const pageList = chunk.map((page, i) => `${i}: [${page.label || labelFromUrl(page.url)}] ${page.url}`).join("\n");
		const maxSelected = Math.min(keepPerChunk, chunk.length);

		const systemPrompt = `\
You are a documentation link triage assistant.

Your job is to select only the pages that are directly useful for the user's requested focus.

Return ONLY valid JSON, no markdown, no comments, in this exact shape:
{
  "selected": [0, 1, 2],
  "discard_reason": "short reason"
}

Rules:
- Use only the 0-based indices from the provided chunk.
- Select at most ${maxSelected} pages.
- Prefer REST API endpoint references, authentication, OAuth, tokens, webhooks, events, request/response schemas, rate limits, and developer implementation pages when relevant.
- Discard country pages, marketing pages, broad navigation pages, migration notes, changelogs, unrelated product areas, and UI-only guides unless they directly match the focus.
- If a page is only loosely related, do not select it.
- If nothing is relevant, return {"selected":[],"discard_reason":"none relevant"}.`;

		const userPrompt = `Focus request: ${focus || "<none>"}\n\nPass: ${passNumber}\nChunk: ${chunkNumber}/${totalChunks}\nMax selected pages from this chunk: ${maxSelected}\n\nPages:\n${pageList}`;

		let raw;
		try {
			raw = await chat(systemPrompt, userPrompt, { json: true });
		} catch (err) {
			warn(`AI focus selection failed on chunk ${chunkNumber}/${totalChunks}: ${err.message}`);
			return heuristicPick(chunk, maxSelected);
		}

		const parsed = parseModelJson(raw);
		if (!parsed || !Array.isArray(parsed.selected)) {
			warn(`AI focus selection returned invalid JSON on chunk ${chunkNumber}/${totalChunks}; using heuristic fallback`);
			return heuristicPick(chunk, maxSelected);
		}

		const selectedIndices = [
			...new Set(
				parsed.selected
					.map((value) => Number.parseInt(value, 10))
					.filter((value) => Number.isInteger(value) && value >= 0 && value < chunk.length),
			),
		].slice(0, maxSelected);

		if (selectedIndices.length === 0) {
			return [];
		}

		return selectedIndices.map((index) => chunk[index]);
	};

	const reducePagesWithAi = async (inputPages) => {
		let current = mergePageLists(inputPages);
		let passNumber = 1;

		while (current.length > pageLimit) {
			section(`🧠  Focused page selection pass ${passNumber}`);
			log(`Selecting from ${current.length} candidate pages in chunks of ${chunkSize}`);

			const chunks = [];
			for (let i = 0; i < current.length; i += chunkSize) {
				chunks.push(current.slice(i, i + chunkSize));
			}

			const selected = [];

			for (let i = 0; i < chunks.length; i += 1) {
				const chunkSelected = await selectFocusedPagesFromChunk(chunks[i], passNumber, i + 1, chunks.length);
				selected.push(...chunkSelected);

				if (i === 0 || i === chunks.length - 1 || (i + 1) % 5 === 0) {
					log(`Focus selection pass ${passNumber}: chunk ${i + 1}/${chunks.length}, kept ${selected.length} pages so far`);
				}

				await sleep(0);
			}

			const dedupedSelected = mergePageLists(selected);

			if (dedupedSelected.length === 0) {
				warn(`AI focus selection returned no pages. Falling back to heuristic top ${pageLimit}.`);
				return heuristicPick(current, pageLimit);
			}

			if (dedupedSelected.length >= current.length) {
				warn(`AI focus selection did not reduce the page set. Falling back to heuristic top ${pageLimit}.`);
				return heuristicPick(current, pageLimit);
			}

			current = dedupedSelected;
			log(`Focus selection pass ${passNumber}: reduced to ${current.length} pages`);
			passNumber += 1;

			if (passNumber > 6) {
				warn(`Stopping focus selection after 5 passes. Falling back to heuristic top ${pageLimit}.`);
				return heuristicPick(current, pageLimit);
			}
		}

		return current;
	};

	const originalCount = allPages.length;
	const focusedPages = await reducePagesWithAi(allPages);

	const finalPages = focusedPages.length > pageLimit ? heuristicPick(focusedPages, pageLimit) : focusedPages;

	warn(`Reduced categorisation input from ${originalCount} discovered pages to ${finalPages.length} focused pages.`);

	return { pages: finalPages, focus };
}

export async function categorisePages(pages, focus = "") {
	const spinner = ora("Analysing documentation structure with AI…").start();

	const pageList = pages.map((p, i) => `${i}: [${p.label}] ${p.url}`).join("\n");
	const focusBlock = focus ? `Focus request from user: ${focus}\n\n` : "Focus request from user: <none — build a general skill from the docs>\n\n";

	let raw;
	try {
		raw = await chat(SYSTEM_ANALYSE_STRUCTURE, `${focusBlock}Pages:\n${pageList}`, { json: true });
	} catch (err) {
		spinner.fail("Ollama call failed during categorisation");
		throw err;
	}

	const clean = raw.replace(/```json|```/g, "").trim();

	let structure;
	try {
		structure = JSON.parse(clean);
	} catch {
		spinner.fail("Could not parse AI response as JSON");
		console.error(chalk.red("Raw response:\n"), raw.slice(0, 500));
		throw new Error("JSON parse error in categorisePages");
	}

	spinner.succeed(`Identified ${structure.categories.length} categories for "${structure.product}"`);
	return structure;
}

export async function selectCategories(structure) {
	section("📋  Documentation structure discovered");

	structure.categories.forEach((cat, i) => {
		indent(chalk.bold(`[${i + 1}] ${cat.name}`) + chalk.gray(` — ${cat.description} (${cat.pages.length} pages)`));
	});

	console.log("");
	const { selected } = await inquirer.prompt([
		{
			type: "checkbox",
			name: "selected",
			message: chalk.white("Which categories would you like to include in the skill?"),
			choices: structure.categories.map((cat, i) => ({
				name: `${cat.name}  ${chalk.gray("(" + cat.pages.length + " pages)")}`,
				value: i,
				checked: true,
			})),
			validate: (ans) => ans.length > 0 || "Select at least one category.",
		},
	]);

	structure.categories = structure.categories.filter((_, i) => selected.includes(i));
	log(`Including ${structure.categories.length} categories, ${structure.categories.reduce((a, c) => a + c.pages.length, 0)} pages total`);
	return structure;
}

export async function selectReferenceLayout(structure) {
	section("🗂️  Reference file layout");

	const { mode } = await inquirer.prompt([
		{
			type: "list",
			name: "mode",
			message: chalk.white("How should the reference docs be written?"),
			default: "category",
			choices: [
				{ name: "Compact each chapter/category into one file  (current behaviour)", value: "category" },
				{ name: "Expand every chapter into one file per page", value: "expanded" },
				{ name: "Compact everything into a single reference file", value: "single" },
				{ name: "Choose which chapters to expand", value: "mixed" },
			],
		},
	]);

	if (mode !== "mixed") {
		return { mode, expandedCategories: [] };
	}

	const { expandedCategories } = await inquirer.prompt([
		{
			type: "checkbox",
			name: "expandedCategories",
			message: chalk.white("Which chapters should be expanded into one file per page?"),
			choices: structure.categories.map((cat) => ({
				name: `${cat.name}  ${chalk.gray("(" + cat.pages.length + " pages)")}`,
				value: cat.name,
				checked: false,
			})),
		},
	]);

	return { mode, expandedCategories };
}

export function shouldExpandCategory(category, referenceLayout) {
	if (referenceLayout.mode === "expanded") return true;
	if (referenceLayout.mode === "mixed") return referenceLayout.expandedCategories.includes(category.name);
	return false;
}

export function buildReferencePlan(structure, allPages, referenceLayout) {
	if (referenceLayout.mode === "single") {
		return {
			mode: "single",
			allFile: { path: "./references/all.md", relativePath: "references/all.md" },
			categories: structure.categories.map((category) => ({
				name: category.name,
				slug: slugify(category.name),
				mode: "single",
				file: { path: "./references/all.md", relativePath: "references/all.md" },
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
					mode: "category",
					file: { path: `./references/${categorySlug}.md`, relativePath: `references/${categorySlug}.md` },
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
				mode: "expanded",
				indexFile: { path: `./references/${categorySlug}/index.md`, relativePath: `references/${categorySlug}/index.md` },
				files,
			};
		}),
	};
}

export function getCategoryPlan(referencePlan, categoryName) {
	return referencePlan.categories.find((category) => category.name === categoryName);
}

export function getReferencePathForPage(referencePlan, categoryName, pageIndex) {
	const categoryPlan = getCategoryPlan(referencePlan, categoryName);
	if (!categoryPlan) return "./references/unknown.md";
	if (categoryPlan.mode === "single") return categoryPlan.file.path;
	if (categoryPlan.mode === "category") return categoryPlan.file.path;
	return categoryPlan.files.find((file) => file.pageIndex === pageIndex)?.path || categoryPlan.indexFile.path;
}

export function renderReferencePlan(referencePlan) {
	if (referencePlan.mode === "single") {
		return `- All selected categories: \`${referencePlan.allFile.path}\``;
	}

	return referencePlan.categories
		.map((category) => {
			if (category.mode === "category") {
				return `- ${category.name}: \`${category.file.path}\``;
			}
			const files = category.files.map((file) => `  - ${file.label}: \`${file.path}\``).join("\n");
			return `- ${category.name}: expanded chapter index \`${category.indexFile.path}\`\n${files}`;
		})
		.join("\n");
}

function getSummaryForPage(summaries, categoryName, pageIndex) {
	const categorySummaries = summaries.get(categoryName) || [];
	return categorySummaries.find((s) => s.pageIndex === pageIndex);
}

export async function summarisePages(structure, allPages, focus = "", persistence = null) {
	const summaries = persistence?.summaries || new Map();

	for (const category of structure.categories) {
		section(`📄  Processing: ${category.name}`);

		const pageBatch = category.pages.map((pageIndex) => ({ pageIndex, page: allPages[pageIndex] })).filter(({ page }) => Boolean(page));

		for (let i = 0; i < pageBatch.length; i += CONFIG.concurrency) {
			const batch = pageBatch.slice(i, i + CONFIG.concurrency);
			const results = await Promise.all(
				batch.map(async ({ pageIndex, page }) => {
					const existing = getSummaryForPage(summaries, category.name, pageIndex);
					if (existing) {
						const spinner = ora({ text: `  ${page.label}`, indent: 4 }).start();
						spinner.succeed(`  ${existing.title || page.label} (from checkpoint)`);
						if (persistence) await persistence.ensureReference(category.name, existing);
						return existing;
					}

					const spinner = ora({ text: `  ${page.label}`, indent: 4 }).start();
					try {
						let fetched = await fetchPageForSummary(page);
						let retryCount = 0;
						const maxRetries = 1;

						while (!fetched && retryCount <= maxRetries) {
							if (retryCount > 0) {
								spinner.warn(`  Rate limited, waiting 5 seconds before retry...`);
								await new Promise((resolve) => setTimeout(resolve, 5000));
								spinner.text = `  ${page.label} (retry ${retryCount}/${maxRetries})`;
								fetched = await fetchPageForSummary(page);
							}

							if (!fetched && retryCount === maxRetries) {
								const { action } = await inquirer.prompt([
									{
										type: "list",
										name: "action",
										message: `Failed to fetch ${page.label}. What would you like to do?`,
										choices: [
											{ name: "Skip this page", value: "skip" },
											{ name: "Attempt again", value: "retry" },
											{ name: "Exit script", value: "exit" },
										],
									},
								]);

								if (action === "skip") {
									spinner.warn(`  Skipped (fetch failed): ${page.label}`);
									if (persistence) await persistence.saveSkipped(category.name, pageIndex, page.url, "fetch failed");
									return null;
								} else if (action === "retry") {
									spinner.text = `  ${page.label} (manual retry)`;
									fetched = await fetchPageForSummary(page);
									if (!fetched) {
										retryCount = -1;
									}
								} else if (action === "exit") {
									spinner.fail(`  Exiting due to fetch failure: ${page.label}`);
									process.exit(1);
								}
							}
							retryCount++;
						}

						if (!fetched) {
							spinner.warn(`  Skipped (fetch failed): ${page.label}`);
							if (persistence) await persistence.saveSkipped(category.name, pageIndex, page.url, "fetch failed");
							return null;
						}
						const { title, text, codeBlocks } = extractPageContent(fetched.html, page.url);

						const codeSection = codeBlocks.length
							? "\n\nCode examples found:\n" + codeBlocks.map((b) => `\`\`\`${b.lang}\n${b.code}\n\`\`\``).join("\n")
							: "";

						const focusBlock = focus ? `Focus instruction: ${focus}\n\n` : "Focus instruction: <none>\n\n";

						const userPrompt = focusBlock + `Page URL: ${page.url}\nPage title: ${title}\n\n--- RAW CONTENT START ---\n${text}${codeSection}\n--- RAW CONTENT END ---`;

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
				}),
			);

			for (const entry of results.filter(Boolean)) {
				upsertSummaryEntry(summaries, category.name, entry);
			}
			await sleep(100);
		}
	}

	if (persistence) await persistence.drain();
	return summaries;
}

export async function generateIndex(structure, summaries, referencePlan, focus = "") {
	const spinner = ora("Generating skill index with AI…").start();

	const summaryDump = structure.categories
		.map((cat) => {
			const pages = summaries.get(cat.name) || [];
			const renderedPages = pages
				.map((entry) => {
					const referencePath = getReferencePathForPage(referencePlan, cat.name, entry.pageIndex);
					return [`#### Page: ${entry.title}`, `Source URL: ${entry.url}`, `Reference file: ${referencePath}`, entry.summary].join("\n");
				})
				.join("\n\n---\n\n");

			return `### Category: ${cat.name}\n${renderedPages}`;
		})
		.join("\n\n===\n\n");

	const userPrompt =
		`Product: ${structure.product}\n\n` +
		`Focus: ${focus || "<none>"}\n\n` +
		`Reference file plan:\n${renderReferencePlan(referencePlan)}\n\n` +
		`Categories:\n${structure.categories.map((c) => `- ${c.name}: ${c.description}`).join("\n")}\n\n` +
		`Full summaries:\n${summaryDump.slice(0, 12000)}`;

	const index = await chat(SYSTEM_INDEX_WRITER, userPrompt);
	spinner.succeed("Skill index generated");
	return index;
}
