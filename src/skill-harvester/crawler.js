import { CONFIG } from "./config.js";
import { resolveUrl, canonicalUrl, labelFromUrl, languageToAcceptHeader, withLanguagePreference, extractUrls, mergePageLists } from "./url-utils.js";
import { fetchPageContentWithPlaywright, fetchPageWithPlaywright, looksLikeSpaShell } from "./playwright.js";
import { log, warn, success } from "../shared/logger.js";
import fetch from "node-fetch";
import * as cheerio from "cheerio";
import ora from "ora";
import inquirer from "inquirer";
import chalk from "chalk";
import { section, indent } from "../shared/logger.js";

const NAV_SELECTORS = [
	"nav a",
	'[class*="sidebar"] a',
	'[class*="navigation"] a',
	'[class*="menu"] a',
	'[class*="toc"] a',
	'[class*="nav"] a',
	'[id*="sidebar"] a',
	'[id*="navigation"] a',
	'[role="navigation"] a',
	"aside a",
	"table a",
];

export function extractHtmlTitle(html, url) {
	const $ = cheerio.load(html);
	return (
		$("title").text().trim() ||
		$("h1").first().text().trim() ||
		labelFromUrl(url)
	).replace(/\s+/g, " ");
}

export async function fetchPage(url) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), CONFIG.fetchTimeout);
	try {
		const res = await fetch(withLanguagePreference(url), {
			signal: controller.signal,
			headers: {
				"User-Agent": CONFIG.userAgent,
				"Accept-Language": languageToAcceptHeader(CONFIG.language),
			},
			redirect: "follow",
		});
		if (!res.ok) return null;
		const html = await res.text();
		return { html, finalUrl: res.url, viaPlaywright: false };
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

export function extractNavLinks(html, baseUrl) {
	const $ = cheerio.load(html);
	const baseOrigin = new URL(baseUrl).origin;
	const basePath = new URL(baseUrl).pathname.replace(/\/$/, "");

	const seen = new Set();
	const links = [];

	for (const selector of NAV_SELECTORS) {
		const found = [];
		$(selector).each((_, el) => {
			const href = $(el).attr("href");
			if (!href || href.startsWith("#") || href.startsWith("javascript")) return;
			const full = resolveUrl(href, baseUrl);
			if (!full) return;
			const canon = canonicalUrl(full);

			let u;
			try {
				u = new URL(canon);
			} catch {
				return;
			}

			if (u.origin !== baseOrigin) return;

			const sharesPath =
				u.pathname === new URL(baseUrl).pathname ||
				canon.startsWith(baseOrigin + basePath);
			const hasContentParam = u.search.length > 1;

			if (!sharesPath && !hasContentParam) return;
			if (seen.has(canon)) return;
			seen.add(canon);

			const text = $(el).text().trim().replace(/\s+/g, " ");
			if (text) found.push({ url: canon, label: text });
		});
		if (found.length > links.length) {
			links.splice(0, links.length, ...found);
		}
	}
	return links;
}

export function extractPageContent(html, url) {
	const $ = cheerio.load(html);

	$(
		'script, style, noscript, iframe, nav, footer, header, [class*="cookie"],' +
			'[class*="banner"], [class*="advertisement"], [class*="promo"],' +
			'[class*="breadcrumb"], [class*="pagination"], [class*="feedback"],' +
			'[id*="cookie"], [id*="banner"], [id*="footer"], [id*="header"]',
	).remove();

	const CONTENT_SELECTORS = [
		"main",
		"article",
		'[role="main"]',
		'[class*="content"]',
		'[class*="doc"]',
		'[id*="content"]',
		".markdown-body",
		".prose",
		".page-content",
		"body",
	];

	let $content = null;
	for (const sel of CONTENT_SELECTORS) {
		const el = $(sel).first();
		if (el.length && el.text().trim().length > 200) {
			$content = el;
			break;
		}
	}
	if (!$content) $content = $("body");

	const codeBlocks = [];
	$content.find("pre, code").each((_, el) => {
		const lang = $(el).attr("class")?.match(/language-(\w+)/)?.[1] || "";
		const code = $(el).text().trim();
		if (code.length > 20) {
			codeBlocks.push({ lang, code: code.slice(0, 800) });
		}
	});

	$content.find("br").replaceWith("\n");
	$content.find("p, div, li, h1, h2, h3, h4, h5, h6, tr, td, th").append("\n");

	let text = $content
		.text()
		.replace(/[ \t]+/g, " ")
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

	if (text.length > 6000) text = text.slice(0, 6000) + "\n[…truncated…]";

	const title = extractHtmlTitle(html, url);

	return { title, text, codeBlocks: codeBlocks.slice(0, 8) };
}

export async function fetchPageForSummary(pageOrUrl) {
	const page = typeof pageOrUrl === "string" ? { url: pageOrUrl } : pageOrUrl;

	if (page?.html) {
		return {
			html: page.html,
			finalUrl: page.url,
			viaPlaywright: true,
			fromDiscoverySnapshot: true,
		};
	}

	const url = page.url;
	const forcePlaywright = Boolean(page.viaPlaywright);

	if (forcePlaywright) {
		return fetchPageContentWithPlaywright(url);
	}

	const plain = await fetchPage(url);

	if (plain && !looksLikeSpaShell(plain.html)) {
		return plain;
	}

	return fetchPageContentWithPlaywright(url);
}

export function getDocsRootPath(url) {
	try {
		const u = new URL(url);
		const parts = u.pathname.split("/").filter(Boolean);

		const markers = ["docs", "doc", "documentation", "reference", "api-reference", "developer", "developers"];

		const docsIndex = parts.findIndex((part) => markers.includes(part.toLowerCase()));

		if (docsIndex >= 0) {
			return "/" + parts.slice(0, docsIndex + 1).join("/");
		}

		return null;
	} catch {
		return null;
	}
}

export function isAcceptedDiscoveredPage(rawUrl, baseOrigin, seedPath, parentPath, docsRootPath) {
	if (!rawUrl) return false;

	const canon = canonicalUrl(rawUrl);

	let u;
	try {
		u = new URL(canon);
	} catch {
		return false;
	}

	if (u.origin !== baseOrigin) return false;

	if (docsRootPath) {
		const normalizedDocsRoot = docsRootPath.replace(/\/$/, "");
		const normalizedPath = u.pathname.replace(/\/$/, "");

		const insideDocsRoot =
			normalizedPath === normalizedDocsRoot ||
			normalizedPath.startsWith(`${normalizedDocsRoot}/`);

		if (insideDocsRoot) return true;
	}

	const sharesSeedPath = canon.startsWith(baseOrigin + seedPath) || canon.startsWith(baseOrigin + parentPath);
	const hasContentParam = u.search.length > 1;

	return sharesSeedPath || hasContentParam;
}

export function dedupePages(pageList, baseOrigin, seedPath, parentPath, docsRootPath) {
	const byUrl = new Map();

	for (const page of pageList || []) {
		if (!page?.url) continue;

		const canon = canonicalUrl(page.url);
		if (!isAcceptedDiscoveredPage(canon, baseOrigin, seedPath, parentPath, docsRootPath)) continue;

		const existing = byUrl.get(canon);

		const next = {
			...(existing || {}),
			...page,
			url: canon,
			label: page.label || existing?.label || labelFromUrl(canon),
		};

		if (existing?.html && !page.html) {
			next.html = existing.html;
		}

		if (existing?.prefetchedTitle && !page.prefetchedTitle) {
			next.prefetchedTitle = existing.prefetchedTitle;
		}

		byUrl.set(canon, next);
	}

	return [...byUrl.values()];
}

export function capPages(pageList, baseOrigin, seedPath, parentPath, docsRootPath) {
	const uniq = dedupePages(pageList, baseOrigin, seedPath, parentPath, docsRootPath);

	if (uniq.length > CONFIG.maxPagesPerDomain) {
		warn(`Max page limit of ${CONFIG.maxPagesPerDomain} reached.`);
	}

	return uniq.slice(0, CONFIG.maxPagesPerDomain);
}

export async function discoverPages(seedUrl) {
	const spinner = ora(`Fetching seed page: ${seedUrl}`).start();

	const seed = new URL(seedUrl);
	const baseOrigin = seed.origin;
	const seedPath = seed.pathname.replace(/\/$/, "");
	const parentPath = seedPath.split("/").slice(0, -1).join("/");
	const docsRootPath = getDocsRootPath(seedUrl);

	let result = await fetchPage(seedUrl);

	if (!result) {
		spinner.fail("Could not fetch seed URL");
		return [];
	}

	spinner.succeed("Seed page fetched");

	let seedPage = {
		url: canonicalUrl(result.finalUrl || seedUrl),
		label: extractHtmlTitle(result.html, result.finalUrl || seedUrl),
		viaPlaywright: Boolean(result.viaPlaywright),
	};

	let navLinks = extractNavLinks(result.html, seedUrl)
		.filter((page) => isAcceptedDiscoveredPage(page.url, baseOrigin, seedPath, parentPath, docsRootPath))
		.map((page) => ({
			...page,
			viaPlaywright: Boolean(result.viaPlaywright),
		}));

	log(`Found ${navLinks.length} navigation links`);

	if (navLinks.length < 5) {
		warn("Sparse navigation — retrying with headless browser (Playwright)…");

		const pwResult = await fetchPageWithPlaywright(seedUrl);

		if (pwResult) {
			success("Playwright fetch succeeded");

			result = pwResult;

			seedPage = {
				url: canonicalUrl(pwResult.finalUrl || seedUrl),
				label: extractHtmlTitle(pwResult.html, pwResult.finalUrl || seedUrl),
				viaPlaywright: true,
			};

			const playwrightLinks = dedupePages(
				(pwResult.liveLinks || []).map((link) => ({
					url: link.url || link.href,
					label: link.label || link.text,
					html: link.html,
					prefetchedTitle: link.prefetchedTitle,
					viaPlaywright: true,
					discoveredBy: link.discoveredBy,
				})),
				baseOrigin, seedPath, parentPath, docsRootPath
			);

			log(`Found ${playwrightLinks.length} navigation links from Playwright discovery`);

			if (playwrightLinks.length > 0) {
				return capPages([seedPage, ...playwrightLinks], baseOrigin, seedPath, parentPath, docsRootPath);
			}

			navLinks = extractNavLinks(pwResult.html, seedUrl)
				.filter((page) => isAcceptedDiscoveredPage(page.url, baseOrigin, seedPath, parentPath, docsRootPath))
				.map((page) => ({
					...page,
					viaPlaywright: true,
				}));

			log(`Found ${navLinks.length} navigation links (cheerio on rendered HTML)`);

			if (navLinks.length > 0) {
				return capPages([seedPage, ...navLinks], baseOrigin, seedPath, parentPath, docsRootPath);
			}
		} else {
			warn("Playwright fetch failed — falling back to broad link sweep");
		}
	}

	if (navLinks.length < 5) {
		warn("Still sparse — expanding to all same-origin documentation links");

		const $ = cheerio.load(result.html);
		const allLinks = [];

		$("a[href]").each((_, el) => {
			const href = $(el).attr("href");
			const full = resolveUrl(href, seedUrl);

			if (!full) return;
			if (!isAcceptedDiscoveredPage(full, baseOrigin, seedPath, parentPath, docsRootPath)) return;

			const text = $(el).text().trim().replace(/\s+/g, " ");
			if (!text) return;

			allLinks.push({
				url: canonicalUrl(full),
				label: text,
				viaPlaywright: Boolean(result?.viaPlaywright),
			});
		});

		log(`Discovered ${allLinks.length} pages via broad sweep`);

		return capPages([seedPage, ...navLinks, ...allLinks], baseOrigin, seedPath, parentPath, docsRootPath);
	}

	return capPages([seedPage, ...navLinks], baseOrigin, seedPath, parentPath, docsRootPath);
}

export async function reviewAcquiredDocumentation(pages) {
	let allPages = mergePageLists(pages);

	while (true) {
		section("🧭  Documentation acquisition review");
		log(`Currently acquired ${allPages.length} unique pages.`);

		allPages.slice(0, 12).forEach((page, i) => {
			indent(`${i + 1}. ${page.label} ${chalk.gray(page.url)}`);
		});
		if (allPages.length > 12) {
			indent(chalk.gray(`…and ${allPages.length - 12} more pages`));
		}

		const { complete } = await inquirer.prompt([
			{
				type: "confirm",
				name: "complete",
				message: chalk.white("Does this look complete enough to categorise?"),
				default: true,
			},
		]);

		if (complete) return allPages;

		const { extraUrls } = await inquirer.prompt([
			{
				type: "input",
				name: "extraUrls",
				message: chalk.white("Paste one or more documentation URLs to add:"),
				filter: (value) => value.trim(),
			},
		]);

		const urls = extractUrls(extraUrls);
		if (urls.length === 0) {
			warn("No valid URLs found. Add at least one http(s) URL or confirm the current acquisition.");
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
