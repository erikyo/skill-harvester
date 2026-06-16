export const CONFIG = {
	model: process.env.SKILL_WRITER_MODEL || "gemma4",
	ollamaHost: process.env.OLLAMA_HOST || "http://localhost:11434",
	maxFiles: parseInt(process.env.MAX_FILES || "300"),
	maxFileSizeBytes: parseInt(process.env.MAX_FILE_SIZE || String(80 * 1024)), // 80 KB
	maxFileContentChars: 6000,
	concurrency: 3,
	focus: process.env.SKILL_WRITER_FOCUS || "",
	stateDirName: ".skill-writer",
	readableExtensions: new Set([
		".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".rb", ".go", ".rs",
		".java", ".kt", ".swift", ".php", ".cs", ".cpp", ".c", ".h", ".json",
		".yaml", ".yml", ".toml", ".ini", ".env.example", ".md", ".mdx", ".txt",
		".css", ".scss", ".less", ".sh", ".bash", ".zsh", ".sql", ".graphql",
		".gql", ".html", ".vue", ".svelte",
	]),
	ignoreDirs: new Set([
		"node_modules", ".git", ".svn", ".hg", "dist", "build", "out", ".next",
		".nuxt", ".output", "coverage", ".nyc_output", "__pycache__", ".pytest_cache",
		".venv", "venv", "env", ".env", "vendor", "Pods", ".cache", ".parcel-cache",
		".turbo", "tmp", "temp", "logs", ".idea", ".vscode", ".fleet",
	]),
	ignoreFiles: new Set([
		"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Gemfile.lock",
		"Cargo.lock", "poetry.lock", ".DS_Store", "Thumbs.db",
	]),
};
