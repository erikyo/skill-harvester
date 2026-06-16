import fs from "fs/promises";
import path from "path";
import { nowIso } from "./utils.js";

export { nowIso };

export function getStateDir(skillDir, stateDirName) {
	return path.join(skillDir, stateDirName);
}

export function getStatePath(skillDir, stateDirName) {
	return path.join(getStateDir(skillDir, stateDirName), "state.json");
}

export async function pathExists(filePath) {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

export async function writeJsonAtomic(filePath, value) {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp`;
	await fs.writeFile(tmp, JSON.stringify(value, null, 2), "utf-8");
	await fs.rename(tmp, filePath);
}

export async function loadRunStateByPath(statePath) {
	try {
		return JSON.parse(await fs.readFile(statePath, "utf-8"));
	} catch {
		return null;
	}
}

export async function saveRunStateByPath(statePath, state) {
	state.updatedAt = nowIso();
	await writeJsonAtomic(statePath, state);
}

export async function moveStateFile(oldPath, newPath) {
	try {
		await fs.mkdir(path.dirname(newPath), { recursive: true });
		await fs.rename(oldPath, newPath);
	} catch (err) {
		// Ignore if it fails
	}
}

export async function loadRunState(skillDir, stateDirName) {
	return loadRunStateByPath(getStatePath(skillDir, stateDirName));
}

export async function saveRunState(skillDir, stateDirName, state) {
	return saveRunStateByPath(getStatePath(skillDir, stateDirName), state);
}

export function summariesMapToPlain(summaries) {
	const plain = {};
	for (const [categoryName, entries] of summaries.entries()) {
		plain[categoryName] = entries;
	}
	return plain;
}

export function plainToSummariesMap(plain = {}) {
	const summaries = new Map();
	for (const [categoryName, entries] of Object.entries(plain || {})) {
		summaries.set(categoryName, Array.isArray(entries) ? entries : []);
	}
	return summaries;
}

export function upsertSummaryEntry(summaries, categoryName, entry) {
	const entries = summaries.get(categoryName) || [];
	const index = entries.findIndex((item) => item.pageIndex === entry.pageIndex);
	if (index >= 0) entries[index] = entry;
	else entries.push(entry);
	entries.sort((a, b) => a.pageIndex - b.pageIndex);
	summaries.set(categoryName, entries);
}
