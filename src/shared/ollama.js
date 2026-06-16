import { Ollama } from "ollama";

export function createOllamaClient(host) {
	return new Ollama({ host });
}

export async function chat(ollama, model, systemPrompt, userContent, { json = false } = {}) {
	const messages = [
		{ role: "system", content: systemPrompt },
		{ role: "user", content: userContent },
	];
	const response = await ollama.chat({
		model,
		messages,
		options: { temperature: 0.2 },
		...(json ? { format: "json" } : {}),
	});
	return response.message.content.trim();
}
