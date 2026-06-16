export const CONFIG = {
	model: process.env.SKILL_HARVESTER_MODEL || "gemma4",
	ollamaHost: process.env.OLLAMA_HOST || "http://localhost:11434",
	maxPagesPerDomain: parseInt(process.env.MAX_PAGES || "2000", 10),
	concurrency: 3,
	fetchTimeout: 15_000,
	language: process.env.SKILL_HARVESTER_LANG || "en",
	focus: process.env.SKILL_HARVESTER_FOCUS || "",
	stateDirName: ".skillharvester",
	userAgent: "Mozilla/5.0 (compatible; SkillHarvester/1.0; documentation-indexer)",
};
