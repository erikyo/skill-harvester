import { resolveUrl, canonicalUrl } from "./url-utils.js";

const DOC_ROOT_MARKERS = ["docs", "doc", "documentation", "reference", "api-reference", "developer", "developers"];
const URL_KEYS = new Set(["url", "link", "href", "uri", "permalink", "canonical", "canonical_url", "canonicalUrl", "web_url", "webUrl", "doc_url", "docUrl", "page_url", "pageUrl"]);
const PATH_KEYS = new Set(["slug", "path", "route", "pathname", "url_path", "urlPath", "seo_url", "seoUrl", "doc_path", "docPath", "page_path", "pagePath"]);
const ID_KEYS = new Set(["id", "doc_id", "docId", "page_id", "pageId", "article_id", "articleId", "node_id", "nodeId"]);
const LABEL_KEYS = new Set(["title", "name", "label", "text", "doc_title", "docTitle", "page_title", "pageTitle"]);

export function normalisePathname(pathname) {
	const normalised = String(pathname || "").replace(/\/+$/g, "");
	return normalised || "/";
}

export function isVersionSegment(value) {
	return /^v\d+(?:\.\d+)?$/i.test(String(value || ""));
}

export function detectDocsRootPath(url) {
	try {
		const u = new URL(url);
		const parts = u.pathname.split("/").filter(Boolean);

		const markerIndex = parts.findIndex((part) => DOC_ROOT_MARKERS.includes(part.toLowerCase()));

		if (markerIndex >= 0) {
			return "/" + parts.slice(0, markerIndex + 1).join("/");
		}

		if (parts.length > 1) {
			return "/" + parts.slice(0, -1).join("/");
		}

		return normalisePathname(u.pathname);
	} catch {
		return "/";
	}
}

export function keyMatches(key, exactSet, fuzzyParts = []) {
	const raw = String(key || "");
	const lower = raw.toLowerCase();

	if (exactSet.has(raw) || exactSet.has(lower)) return true;

	return fuzzyParts.some((part) => lower.includes(part));
}

export function isGoodLabel(value) {
	const label = String(value || "").trim();

	if (label.length < 2) return false;
	if (label.length > 180) return false;

	const lower = label.toLowerCase();
	if (["path", "file name", "support", "docs", "documentation", "please select an interface", "interface path", "interface path cannot be empty", "please fill in the interface"].includes(lower)) return false;

	if (/^\[[^\]]+\]$/.test(label)) return false;

	return true;
}

export function getLabelFromObject(node, inheritedLabel = "") {
	for (const [key, value] of Object.entries(node)) {
		if (!keyMatches(key, LABEL_KEYS, ["title", "name", "label"])) continue;
		if (typeof value !== "string") continue;

		const label = value.trim().replace(/\s+/g, " ");

		if (isGoodLabel(label)) return label;
	}

	return inheritedLabel;
}

export function isSameOriginDocsUrl(url, baseOrigin, docsRootPath) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}

	if (parsed.origin !== baseOrigin) return false;

	const path = normalisePathname(parsed.pathname);

	if (docsRootPath && docsRootPath !== "/") {
		return path === docsRootPath || path.startsWith(`${docsRootPath}/`);
	}

	return true;
}

export function isStrictRelativeDocPath(rawValue) {
	const raw = String(rawValue || "").trim();

	if (!raw) return false;
	if (raw.length > 240) return false;
	if (/\s/.test(raw)) return false;

	let decoded = raw;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		decoded = raw;
	}

	if (/\s/.test(decoded)) return false;
	if (/[\[\]{}<>]/.test(raw)) return false;
	if (/^\d+$/.test(raw)) return false;
	if (!/[a-z]/i.test(raw)) return false;
	if (!/^[a-z0-9._~/%:@-]+$/i.test(raw)) return false;

	return true;
}

export function stripDocsRootPrefix(rawPath, docsRootPath) {
	let raw = String(rawPath || "").trim();
	raw = raw.split("#")[0].split("?")[0].trim();
	raw = raw.replace(/^https?:\/\/[^/]+/i, "");
	raw = raw.replace(/^\/+/, "");

	const docsRootParts = docsRootPath.split("/").filter(Boolean).map((part) => part.toLowerCase());
	const parts = raw.split("/").map((part) => part.trim()).filter(Boolean);

	while (docsRootParts.length > 0 && parts.length > 0 && parts[0].toLowerCase() === docsRootParts[0]) {
		parts.shift();
		docsRootParts.shift();
	}

	return parts.join("/");
}

export function buildUrlFromPathOrSlug(rawValue, baseOrigin, docsRootPath, versionFromSeed) {
	if (!isStrictRelativeDocPath(rawValue)) return null;

	const cleaned = stripDocsRootPrefix(rawValue, docsRootPath);
	if (!isStrictRelativeDocPath(cleaned)) return null;

	const parts = cleaned.split("/").map((part) => part.trim()).filter(Boolean);

	if (parts.length === 0) return null;

	if (versionFromSeed && !parts.some(isVersionSegment)) {
		parts.push(versionFromSeed);
	}

	return canonicalUrl(`${baseOrigin}${docsRootPath}/${parts.join("/")}`);
}

export function getRouteIdQueryKey(idKey) {
	const key = String(idKey || "").trim();

	if (!key) return "id";

	if (/^(doc_id|docId|page_id|pageId|article_id|articleId|node_id|nodeId)$/i.test(key)) {
		return key;
	}

	return "id";
}

export function isDocumentLikeNumericId(value) {
	const id = String(value || "").trim();
	return /^\d{8,}$/.test(id);
}

export function buildUrlFromDocumentId(idValue, idKey, baseOrigin, docsRootPath) {
	if (!isDocumentLikeNumericId(idValue)) return null;

	try {
		const u = new URL(`${baseOrigin}${docsRootPath}`);
		u.searchParams.set(getRouteIdQueryKey(idKey), String(idValue).trim());
		return canonicalUrl(u.href);
	} catch {
		return null;
	}
}

export function resolveCandidateUrl(value, key, seedUrl, baseOrigin, docsRootPath, versionFromSeed) {
	if (typeof value !== "string") return null;

	const raw = value.trim();
	if (!raw) return null;

	const isUrlField = keyMatches(key, URL_KEYS, ["url", "href", "link", "uri", "canonical"]);
	const isPathField = keyMatches(key, PATH_KEYS, ["slug", "path", "route", "seo"]);

	if (!isUrlField && !isPathField) return null;

	if (/^https?:\/\//i.test(raw) || raw.startsWith("/")) {
		const full = resolveUrl(raw, seedUrl);
		if (!full) return null;

		const canon = canonicalUrl(full);
		return isSameOriginDocsUrl(canon, baseOrigin, docsRootPath) ? canon : null;
	}

	if (isPathField) {
		const built = buildUrlFromPathOrSlug(raw, baseOrigin, docsRootPath, versionFromSeed);
		return built && isSameOriginDocsUrl(built, baseOrigin, docsRootPath) ? built : null;
	}

	return null;
}

export function extractLinksFromApiResponses(responses, baseOrigin, seedUrl) {
	const results = [];
	const seenUrls = new Set();

	let seed;
	try {
		seed = new URL(seedUrl);
	} catch {
		seed = new URL(baseOrigin);
	}

	const seedParts = seed.pathname.split("/").filter(Boolean);
	const docsRootPath = normalisePathname(detectDocsRootPath(seedUrl));
	const versionFromSeed = seedParts.find(isVersionSegment) || "";

	function addLink(url, label, extra = {}) {
		if (!url) return;
		if (!isGoodLabel(label)) return;

		const canon = canonicalUrl(url);
		if (!canon || seenUrls.has(canon)) return;
		if (!isSameOriginDocsUrl(canon, baseOrigin, docsRootPath)) return;

		seenUrls.add(canon);

		results.push({
			url: canon,
			label,
			viaPlaywright: true,
			...extra,
		});
	}

	function walk(node, depth = 0, inheritedLabel = "") {
		if (depth > 14 || !node || typeof node !== "object") return;

		if (Array.isArray(node)) {
			for (const item of node) {
				walk(item, depth + 1, inheritedLabel);
			}
			return;
		}

		const label = getLabelFromObject(node, inheritedLabel);

		for (const [key, value] of Object.entries(node)) {
			const candidate = resolveCandidateUrl(value, key, seedUrl, baseOrigin, docsRootPath, versionFromSeed);
			if (candidate) {
				addLink(candidate, label, { discoveredBy: "api-json-url" });
			}
		}

		if (isGoodLabel(label)) {
			for (const [key, value] of Object.entries(node)) {
				const isIdField = keyMatches(key, ID_KEYS, []);
				if (!isIdField) continue;

				const candidate = buildUrlFromDocumentId(value, key, baseOrigin, docsRootPath);
				if (candidate) {
					addLink(candidate, label, { discoveredBy: "api-json-id" });
				}
			}
		}

		for (const value of Object.values(node)) {
			if (value && typeof value === "object") {
				walk(value, depth + 1, label);
			}
		}
	}

	for (const response of responses || []) {
		try {
			walk(response.body);
		} catch {
			// Ignore malformed/unexpected payloads.
		}
	}

	return results;
}
