export function resolveUrl(href, base) {
	try {
		return new URL(href, base).href;
	} catch {
		return null;
	}
}

const TRACKING_PARAMS = new Set([
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"utm_term",
	"utm_content",
	"fbclid",
	"gclid",
	"msclkid",
	"ref",
	"referrer",
	"_ga",
	"mc_cid",
	"mc_eid",
]);

export function canonicalUrl(url) {
	try {
		const u = new URL(url);
		u.hash = "";
		for (const key of [...u.searchParams.keys()]) {
			if (TRACKING_PARAMS.has(key.toLowerCase())) {
				u.searchParams.delete(key);
			}
		}
		u.searchParams.sort();
		return u.href;
	} catch {
		return url;
	}
}

export function labelFromUrl(url) {
	try {
		const u = new URL(url);
		const parts = u.pathname.split("/").filter(Boolean);
		const last = parts.at(-1) || u.hostname;
		return last.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
	} catch {
		return url;
	}
}

export function normaliseLanguage(language) {
	const raw = String(language || "en").trim();
	if (!raw) return "en";
	return raw.replace("_", "-").toLowerCase();
}

export function languageToAcceptHeader(language) {
	const normalised = normaliseLanguage(language);
	const base = normalised.split("-")[0] || "en";

	const defaults = {
		en: "en-US,en;q=0.9",
		it: "it-IT,it;q=0.9,en;q=0.8",
		fr: "fr-FR,fr;q=0.9,en;q=0.8",
		de: "de-DE,de;q=0.9,en;q=0.8",
		es: "es-ES,es;q=0.9,en;q=0.8",
		pt: "pt-BR,pt;q=0.9,en;q=0.8",
	};

	if (defaults[normalised]) return defaults[normalised];
	if (normalised === base) return `${base},en;q=0.8`;
	return `${normalised},${base};q=0.9,en;q=0.8`;
}

export function languageToMetaLocale(language) {
	const normalised = normaliseLanguage(language);
	const [base, region] = normalised.split("-");
	const defaults = {
		en: "en_US",
		it: "it_IT",
		fr: "fr_FR",
		de: "de_DE",
		es: "es_ES",
		pt: "pt_BR",
		ja: "ja_JP",
		ko: "ko_KR",
		zh: "zh_CN",
	};

	if (region) return `${base}_${region.toUpperCase()}`;
	return defaults[base] || "en_US";
}

export function withLanguagePreference(url) {
	return url;
}

export function extractUrls(input) {
	const matches = String(input || "").match(/https?:\/\/[^\s,]+/g) || [];
	return matches.map((url) => url.replace(/[).,;]+$/g, ""));
}

export function mergePageLists(...pageLists) {
	const merged = [];
	const seen = new Set();

	for (const pages of pageLists) {
		for (const page of pages || []) {
			if (!page?.url) continue;
			const key = canonicalUrl(page.url);
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push({ ...page, url: key });
		}
	}

	return merged;
}

export function makeUniqueSlug(baseSlug, seenSlugs) {
	const fallback = baseSlug || "page";
	let slug = fallback;
	let counter = 2;

	while (seenSlugs.has(slug)) {
		slug = `${fallback}-${counter}`;
		counter += 1;
	}

	seenSlugs.add(slug);
	return slug;
}

export function slugify(text) {
	return String(text || "")
		.toLowerCase()
		.trim()
		.replace(/[\s\W-]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

export function mergeLiveAndApiLinks(apiLinks, domLinks) {
	const byUrl = new Map();

	function add(url, label, extra = {}) {
		if (!url) return;

		const canon = canonicalUrl(url);
		if (!canon) return;

		const existing = byUrl.get(canon);

		const next = {
			...(existing || {}),
			url: canon,
			label: label || existing?.label || labelFromUrl(canon),
			...extra,
		};

		if (existing?.html && !extra.html) {
			next.html = existing.html;
		}

		if (existing?.prefetchedTitle && !extra.prefetchedTitle) {
			next.prefetchedTitle = existing.prefetchedTitle;
		}

		byUrl.set(canon, next);
	}

	for (const link of apiLinks || []) {
		add(link.url, link.label, {
			...link,
			viaPlaywright: link.viaPlaywright ?? true,
		});
	}

	for (const link of domLinks || []) {
		add(link.url || link.href, link.label || link.text, {
			...link,
			viaPlaywright: link.viaPlaywright ?? true,
		});
	}

	return [...byUrl.values()];
}
