import { CONFIG } from "./config.js";
import { languageToAcceptHeader, withLanguagePreference, canonicalUrl, mergeLiveAndApiLinks } from "./url-utils.js";
import { warn, log } from "../shared/logger.js";
import { extractLinksFromApiResponses } from "./api-parser.js";
import * as cheerio from "cheerio";

export function looksLikeSpaShell(html) {
	if (!html) return true;

	const $ = cheerio.load(html);

	$("script, style, noscript, iframe, svg").remove();

	const bodyText = $("body").text().replace(/\s+/g, " ").trim();

	const mainText = $(
		'main, article, [role="main"], [class*="content"], [class*="doc"], ' +
			".markdown-body, .prose, .page-content",
	)
		.first()
		.text()
		.replace(/\s+/g, " ")
		.trim();

	const hasAppRoot = $("#root, #app, #__next").length > 0;

	if (bodyText.length < 500) return true;
	if (hasAppRoot && mainText.length < 500) return true;

	return false;
}

export async function gotoSeed(page, url) {
	await page.goto(withLanguagePreference(url), {
		waitUntil: "domcontentloaded",
		timeout: CONFIG.fetchTimeout * 2,
	});

	await page
		.waitForLoadState("networkidle", {
			timeout: CONFIG.fetchTimeout,
		})
		.catch(() => {});

	await page.waitForTimeout(1200);
}

export async function scrollDocument(page) {
	await page.evaluate(async () => {
		await new Promise((resolve) => {
			const distance = 500;
			const delay = 120;
			let lastHeight = 0;
			let stuckCount = 0;

			const timer = setInterval(() => {
				window.scrollBy(0, distance);

				const current = document.body.scrollHeight;
				if (current === lastHeight) {
					stuckCount += 1;
					if (stuckCount >= 8) {
						clearInterval(timer);
						window.scrollTo(0, 0);
						resolve();
					}
				} else {
					stuckCount = 0;
					lastHeight = current;
				}
			}, delay);
		});
	});

	await page.waitForTimeout(800);
}

export async function collectAnchorLinks(page, url) {
	const baseOrigin = new URL(url).origin;

	return page.evaluate((origin) => {
		return Array.from(document.querySelectorAll("a[href]"))
			.map((a) => ({
				url: a.href,
				label: (a.textContent || a.innerText || "")
					.trim()
					.replace(/\s+/g, " "),
				viaPlaywright: true,
				discoveredBy: "anchor",
			}))
			.filter(({ url, label }) => {
				if (!url || !label) return false;

				try {
					return new URL(url).origin === origin;
				} catch {
					return false;
				}
			});
	}, baseOrigin);
}

export async function collectClickableTableRows(page, limit) {
	return page.evaluate((maxRows) => {
		function isVisible(el) {
			const rect = el.getBoundingClientRect();
			const style = window.getComputedStyle(el);

			return (
				rect.width > 0 &&
				rect.height > 0 &&
				style.visibility !== "hidden" &&
				style.display !== "none"
			);
		}

		function compactText(value) {
			return String(value || "").trim().replace(/\s+/g, " ");
		}

		const rawRows = Array.from(
			document.querySelectorAll(
				"table tbody tr, table tr, [role='row'], [data-row-key]",
			),
		);

		const rows = [];
		const seenText = new Set();

		for (const row of rawRows) {
			if (!isVisible(row)) continue;
			if (row.querySelector("th")) continue;
			if (row.querySelector("a[href]")) continue;

			const cells = Array.from(
				row.querySelectorAll("td, [role='cell'], [class*='cell']"),
			);

			if (cells.length < 2 && !row.hasAttribute("data-row-key")) continue;

			const text = compactText(row.innerText || row.textContent);
			if (text.length < 8 || text.length > 600) continue;
			if (seenText.has(text)) continue;

			seenText.add(text);

			const id = `skill-harvester-row-${rows.length}`;
			row.setAttribute("data-skill-harvester-row-id", id);

			rows.push({
				id,
				text,
			});

			if (rows.length >= maxRows) break;
		}

		return rows;
	}, limit);
}

export async function discoverByClickingRows(page, url, limit) {
	const discovered = [];
	const seenUrls = new Set();

	const initialRows = await collectClickableTableRows(page, limit);
	const total = Math.min(initialRows.length, limit);

	if (total === 0) {
		log("Playwright: found 0 clickable table rows");
		return discovered;
	}

	log(`Playwright: found ${total} clickable table rows`);

	for (let index = 0; index < total; index += 1) {
		const rows = await collectClickableTableRows(page, limit);
		const row = rows[index];

		if (!row) continue;

		const beforeUrl = canonicalUrl(page.url());

		try {
			const locator = page
				.locator(`[data-skill-harvester-row-id="${row.id}"]`)
				.first();

			await locator.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});

			await locator.click({
				timeout: 2500,
				force: true,
			});

			await page
				.waitForLoadState("networkidle", {
					timeout: 5000,
				})
				.catch(() => {});

			await page.waitForTimeout(700);

			const afterUrl = canonicalUrl(page.url());

			if (afterUrl !== beforeUrl && !seenUrls.has(afterUrl)) {
				seenUrls.add(afterUrl);

				let html = await page.content();
				for (const frame of page.frames()) {
					if (frame !== page.mainFrame()) {
						try {
							const frameHtml = await frame.content();
							html += `\n<div class="skill-harvester-iframe-content">\n${frameHtml}\n</div>`;
						} catch (err) {}
					}
				}
				const title = await page.title().catch(() => "");

				discovered.push({
					url: afterUrl,
					label: title || row.text.slice(0, 160),
					html,
					prefetchedTitle: title || "",
					viaPlaywright: true,
					discoveredBy: "clickable-row",
				});
			}
		} catch {
			// Ignore
		}

		try {
			await page.goBack({
				waitUntil: "domcontentloaded",
				timeout: CONFIG.fetchTimeout,
			});
			await page
				.waitForLoadState("networkidle", {
					timeout: CONFIG.fetchTimeout,
				})
				.catch(() => {});
			await page.waitForTimeout(500);
		} catch {
			await gotoSeed(page, url);
		}
	}

	log(`Playwright: discovered ${discovered.length} pages by clicking rows`);

	return discovered;
}

export async function fetchPageContentWithPlaywright(url) {
	let browser;

	try {
		const { chromium } = await import("playwright");

		browser = await chromium.launch({ headless: true });

		const context = await browser.newContext({
			userAgent: CONFIG.userAgent,
			viewport: { width: 1440, height: 1200 },
			extraHTTPHeaders: {
				"Accept-Language": languageToAcceptHeader(CONFIG.language),
			},
		});

		const page = await context.newPage();

		await page.goto(withLanguagePreference(url), {
			waitUntil: "domcontentloaded",
			timeout: CONFIG.fetchTimeout * 2,
		});

		await page
			.waitForLoadState("networkidle", {
				timeout: CONFIG.fetchTimeout,
			})
			.catch(() => {});

		await page.waitForTimeout(1500);

		await page
			.waitForFunction(
				() => {
					const text = document.body?.innerText?.replace(/\s+/g, " ").trim() || "";
					const main = document.querySelector(
						'main, article, [role="main"], [class*="content"], [class*="doc"], .markdown-body, .prose, .page-content',
					);
					const mainText = main?.innerText?.replace(/\s+/g, " ").trim() || "";

					return text.length > 1200 || mainText.length > 700;
				},
				{
					timeout: CONFIG.fetchTimeout,
				},
			)
			.catch(() => {});

		await scrollDocument(page);
		await page.waitForTimeout(800);

		let html = await page.content();

		for (const frame of page.frames()) {
			if (frame !== page.mainFrame()) {
				try {
					const frameHtml = await frame.content();
					html += `\n<div class="skill-harvester-iframe-content">\n${frameHtml}\n</div>`;
				} catch (err) {
					// Ignore
				}
			}
		}

		return {
			html,
			finalUrl: page.url(),
			viaPlaywright: true,
		};
	} catch (err) {
		warn(`Playwright content fetch failed for ${url}: ${err.message}`);
		return null;
	} finally {
		if (browser) await browser.close();
	}
}

export async function fetchPageWithPlaywright(url) {
	let browser;

	const parsePositiveInt = (value, fallback) => {
		const parsed = Number.parseInt(value, 10);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
	};

	const clickDiscoveryLimit = parsePositiveInt(
		process.env.SKILL_HARVESTER_CLICK_DISCOVERY_LIMIT,
		120,
	);

	try {
		const { chromium } = await import("playwright");

		browser = await chromium.launch({ headless: true });

		const context = await browser.newContext({
			userAgent: CONFIG.userAgent,
			viewport: { width: 1440, height: 900 },
			extraHTTPHeaders: {
				"Accept-Language": languageToAcceptHeader(CONFIG.language),
			},
		});

		const page = await context.newPage();

		const capturedResponses = [];

		page.on("response", async (response) => {
			try {
				const ct = response.headers()["content-type"] || "";
				if (!ct.includes("application/json")) return;

				const status = response.status();
				if (status < 200 || status >= 300) return;

				const body = await response.json().catch(() => null);
				if (body) {
					capturedResponses.push({ url: response.url(), body });
				}
			} catch {
				// Ignore
			}
		});

		await gotoSeed(page, url);

		log("Playwright: scrolling to trigger lazy-rendered content…");
		await scrollDocument(page);

		const clickedLinks = await discoverByClickingRows(page, url, clickDiscoveryLimit);

		await gotoSeed(page, url);
		await scrollDocument(page);

		log(`Playwright: captured ${capturedResponses.length} JSON API responses`);

		const baseOrigin = new URL(url).origin;

		const apiLinks = extractLinksFromApiResponses(
			capturedResponses,
			baseOrigin,
			url,
		);

		log(`Playwright: extracted ${apiLinks.length} page references from API responses`);

		const anchorLinks = await collectAnchorLinks(page, url);

		log(`Playwright: found ${anchorLinks.length} live DOM <a> links`);

		let html = await page.content();
		for (const frame of page.frames()) {
			if (frame !== page.mainFrame()) {
				try {
					const frameHtml = await frame.content();
					html += `\n<div class="skill-harvester-iframe-content">\n${frameHtml}\n</div>`;
				} catch (err) {}
			}
		}
		const finalUrl = page.url();

		const merged = mergeLiveAndApiLinks(apiLinks, [
			...anchorLinks,
			...clickedLinks,
		]);

		return {
			html,
			finalUrl,
			viaPlaywright: true,
			liveLinks: merged,
		};
	} catch (err) {
		warn(`Playwright error: ${err.message}`);
		return null;
	} finally {
		if (browser) await browser.close();
	}
}
