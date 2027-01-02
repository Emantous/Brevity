const MAX_HOOK_INPUT_BYTES = 2 * 1024 * 1024;
const MAP_HEADER = 'Brevity repository map (navigation hints; verify in source):';

function isValidEvent(event) {
	return event && typeof event === 'object' && !Array.isArray(event) &&
		typeof event.prompt === 'string' &&
		typeof event.transformedPrompt === 'string';
}

function safeErrorCode(error) {
	return error && typeof error.code === 'string' ? error.code : 'unknown';
}

async function runPromptHook(
	event,
	environment = process.env,
	logError = () => {},
	dependencies = {},
) {
	if (!isValidEvent(event)) {
		logError('[Brevity] Repository map hook skipped (invalid-input).');
		return {};
	}

	try {
		const path = require('node:path');
		const { rankRepositoryMap } = require('./ranking');
		const { renderRepositoryMap } = require('./rendering');
		const extractRepositoryMap = dependencies.extractRepositoryMap ||
			require('./parser').extractRepositoryMap;
		const workspaceRoot = path.resolve(
			typeof environment.COPILOT_PROJECT_DIR === 'string' &&
				environment.COPILOT_PROJECT_DIR.trim()
				? environment.COPILOT_PROJECT_DIR
				: process.cwd(),
		);
		const extraction = await extractRepositoryMap(
			[{ uri: { fsPath: workspaceRoot } }],
			{
				storageDirectory: environment.BREVITY_REPOSITORY_MAP_CACHE,
			},
		);
		const ranking = rankRepositoryMap(extraction.files, event.prompt);
		if (!ranking.files.some((file) => file.score > 0)) {
			return {};
		}
		const rendered = renderRepositoryMap(ranking, extraction.files);
		if (rendered.includedFiles === 0) {
			return {};
		}
		return {
			modifiedTransformedPrompt:
				`${event.transformedPrompt}\n\n${MAP_HEADER}\n${rendered.text}`,
		};
	} catch (error) {
		logError(`[Brevity] Repository map hook failed (code: ${safeErrorCode(error)}).`);
		return {};
	}
}

async function readInput(stream) {
	const chunks = [];
	let byteLength = 0;
	for await (const chunk of stream) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		byteLength += buffer.length;
		if (byteLength > MAX_HOOK_INPUT_BYTES) {
			throw new RangeError('Hook input exceeds the maximum supported size.');
		}
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString('utf8');
}

async function main() {
	let response;
	try {
		const input = await readInput(process.stdin);
		response = await runPromptHook(
			JSON.parse(input),
			process.env,
			(message) => process.stderr.write(`${message}\n`),
		);
	} catch (error) {
		process.stderr.write(
			`[Brevity] Repository map hook skipped (code: ${safeErrorCode(error)}).\n`,
		);
		response = {};
	}
	process.stdout.write(`${JSON.stringify(response)}\n`);
}

if (require.main === module) {
	main().catch(() => {
		process.stdout.write('{}\n');
		process.exitCode = 0;
	});
}

module.exports = {
	runPromptHook,
};
