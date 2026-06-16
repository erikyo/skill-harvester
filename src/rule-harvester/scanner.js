import fs from "fs/promises";
import path from "path";
import { CONFIG } from "./config.js";
import { formatBytes } from "../shared/utils.js";

export function parseCli(argv) {
	const paths = [];
	let focusFlag = "";

	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		if (!token.startsWith("--")) {
			paths.push(token);
			continue;
		}
		const [key, ...parts] = token.slice(2).split("=");
		const val = parts.join("=");

		if (key === "model") CONFIG.model = val;
		else if (key === "max") CONFIG.maxFiles = parseInt(val);
		else if (key === "out") CONFIG.outputDir = val;
		else if (key === "focus") focusFlag = val;
		else if (key === "fresh") CONFIG.fresh = true;
		else console.warn(`Unknown flag ignored: --${key}`);
	}

	if (focusFlag) CONFIG.focus = focusFlag;
	return { paths };
}

export async function walkDirectory(rootPath) {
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

			if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;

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

	await walk(rootPath, "");
	return files;
}

export async function readFileContent(absPath, sizeBytes) {
	if (sizeBytes > CONFIG.maxFileSizeBytes) {
		return `[File too large (${formatBytes(sizeBytes)}) — skipped content, only path indexed]`;
	}
	try {
		const raw = await fs.readFile(absPath, "utf-8");
		if (raw.length > CONFIG.maxFileContentChars) {
			return raw.slice(0, CONFIG.maxFileContentChars) + "\n[…truncated…]";
		}
		return raw;
	} catch {
		return "[Binary or unreadable file]";
	}
}

export async function buildProjectManifest(rootPath, allFiles) {
	const manifest = {
		rootPath,
		totalFiles: allFiles.length,
		extensions: {},
		keyFiles: [],
		tree: [],
	};

	for (const f of allFiles) {
		manifest.extensions[f.ext] = (manifest.extensions[f.ext] || 0) + 1;
	}

	const keyFileNames = new Set([
		"package.json", "pyproject.toml", "Cargo.toml", "go.mod", "Gemfile", "composer.json",
		"pom.xml", "build.gradle", "CMakeLists.txt", "tsconfig.json", "tsconfig.base.json",
		".eslintrc", ".eslintrc.js", ".eslintrc.json", ".eslintrc.yaml", "eslint.config.js",
		"eslint.config.mjs", ".prettierrc", ".prettierrc.json", ".prettierrc.js", "prettier.config.js",
		"vite.config.ts", "vite.config.js", "webpack.config.js", "webpack.config.ts",
		"next.config.js", "next.config.ts", "next.config.mjs", "nuxt.config.ts", "nuxt.config.js",
		"astro.config.mjs", "astro.config.ts", "svelte.config.js", "tailwind.config.js",
		"tailwind.config.ts", "postcss.config.js", "docker-compose.yml", "docker-compose.yaml",
		"Dockerfile", ".env.example", ".env.sample", "jest.config.js", "jest.config.ts",
		"vitest.config.ts", "rollup.config.js", "babel.config.js", ".babelrc", "README.md", "CONTRIBUTING.md"
	]);

	for (const f of allFiles) {
		if (keyFileNames.has(f.name)) {
			manifest.keyFiles.push(f);
		}
	}

	const treeSet = new Set();
	for (const f of allFiles) {
		const parts = f.relPath.split(path.sep);
		for (let depth = 1; depth <= Math.min(parts.length, 3); depth++) {
			treeSet.add(parts.slice(0, depth).join("/"));
		}
	}
	manifest.tree = [...treeSet].sort();

	return manifest;
}

export async function readKeyFileContents(keyFiles) {
	const parts = [];
	for (const f of keyFiles.slice(0, 20)) {
		const content = await readFileContent(f.absPath, f.sizeBytes);
		parts.push(`=== ${f.relPath} ===\n${content}`);
	}
	return parts.join("\n\n");
}
