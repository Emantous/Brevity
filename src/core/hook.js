#!/usr/bin/env node

const { spawnSync } = require('child_process');

function debugLog(message, environment = process.env, stderr = process.stderr) {
	if (environment.BREVITY_DEBUG_HOOK === '1') {
		stderr.write(`[Brevity] ${message}\n`);
	}
}

function readPayload() {
	return new Promise((resolve, reject) => {
		let input = '';
		process.stdin.setEncoding('utf8');
		process.stdin.on('data', (chunk) => {
			input += chunk;
			if (input.length > 1_048_576) {
				reject(new Error('Hook payload exceeds 1 MiB'));
			}
		});
		process.stdin.on('end', () => resolve(input));
		process.stdin.on('error', reject);
	});
}

function getCommand(payload) {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
		return null;
	}
	const directInputs = [
		payload.tool_input,
		payload.toolInput,
		payload.tool_args,
		payload.toolArgs,
		payload.ToolArgs,
		payload.ToolInput,
		payload.arguments,
		payload.input,
	];
	for (const input of directInputs) {
		if (input && typeof input === 'object' && typeof input.command === 'string') {
			return input.command;
		}
	}

	for (const input of directInputs) {
		if (typeof input !== 'string') {
			continue;
		}
		try {
			const args = JSON.parse(input);
			if (args && typeof args === 'object' && typeof args.command === 'string') {
				return args.command;
			}
		} catch {
			return null;
		}
	}
	return null;
}

function shellQuote(value) {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function powershellQuote(value) {
	return `'${value.replace(/'/g, "''")}'`;
}

function isManagedRtkCommand(command, executablePath, platform = process.platform) {
	if (!executablePath) {
		return false;
	}

	const bashPath = platform === 'win32'
		? executablePath.replace(/\\/g, '/')
		: executablePath;
	const prefixes = [
		shellQuote(bashPath),
		`"${bashPath}"`,
		bashPath,
		`& ${powershellQuote(executablePath)}`,
	];
	const candidate = command.trimStart();
	return prefixes.some((prefix) => candidate === prefix || candidate.startsWith(`${prefix} `));
}

function shouldRunRtkHook(payload, executablePath) {
	const command = getCommand(payload);
	if (!command) {
		return false;
	}
	const trimmedCommand = command.trim();
	return !/^rtk(?:\.exe)?(?:\s|$)/i.test(trimmedCommand) &&
		!isManagedRtkCommand(trimmedCommand, executablePath);
}

function sanitizedEnvironment(source = process.env) {
	const keys = [
		'HOME',
		'USERPROFILE',
		'SYSTEMROOT',
		'COMSPEC',
		'PATHEXT',
		'TEMP',
		'TMP',
	];
	const environment = {};
	for (const key of keys) {
		if (typeof source[key] === 'string') {
			environment[key] = source[key];
		}
	}
	return environment;
}

function normalizeRtkPayload(payload, platform = process.platform) {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
		return payload;
	}

	let normalizedPayload = payload;
	if (typeof payload.toolName === 'string' && payload.toolName.toLowerCase() === 'shell') {
		normalizedPayload = {
			...payload,
			toolName: platform === 'win32' ? 'powershell' : 'bash',
		};
	}

	if (!normalizedPayload.toolArgs || typeof normalizedPayload.toolArgs !== 'object' ||
		Array.isArray(normalizedPayload.toolArgs)) {
		return normalizedPayload;
	}

	return {
		...normalizedPayload,
		toolArgs: JSON.stringify(normalizedPayload.toolArgs),
	};
}

function isRewriteResponse(response) {
	if (!response || typeof response !== 'object') {
		return false;
	}
	const hookOutput = response.hookSpecificOutput || response.hook_specific_output;
	const updatedInput = response.updatedInput ||
		response.updated_input ||
		(hookOutput && (hookOutput.updatedInput || hookOutput.updated_input));
	const modifiedArgs = response.modifiedArgs || response.modified_args;
	return Boolean(
		updatedInput && typeof updatedInput.command === 'string' ||
		modifiedArgs && typeof modifiedArgs.command === 'string',
	);
}

function runRtkHook(rtkExecutable, input, spawn = spawnSync) {
	const payload = JSON.parse(input);
	const normalizedPayload = normalizeRtkPayload(payload);
	const rtkInput = normalizedPayload === payload ? input : JSON.stringify(normalizedPayload);
	const result = spawn(rtkExecutable, ['hook', 'copilot'], {
		input: rtkInput,
		encoding: 'utf8',
		timeout: 5_000,
		maxBuffer: 1_048_576,
		env: sanitizedEnvironment(),
	});

	if (result.error || result.status !== 0 || typeof result.stdout !== 'string' || !result.stdout.trim()) {
		const failure = result.error && result.error.code
			? `error ${result.error.code}`
			: `exit ${result.status}`;
		debugLog(`RTK hook did not return output (${failure})`);
		return '';
	}

	try {
		const response = JSON.parse(result.stdout);
		const rewritten = isRewriteResponse(response);
		debugLog(`RTK proposed rewrite=${rewritten}`);
		return rewritten ? result.stdout : '';
	} catch {
		debugLog('RTK hook returned invalid JSON');
		return '';
	}
}

async function main() {
	const rtkExecutable = process.argv[2];
	if (!rtkExecutable) {
		debugLog('RTK executable argument is missing');
		process.exit(0);
	}

	const input = await readPayload();
	if (!input.trim()) {
		process.exit(0);
	}

	let payload;
	try {
		payload = JSON.parse(input);
	} catch {
		debugLog('Received invalid hook input JSON');
		process.exit(0);
	}

	const toolName = payload.toolName || payload.tool_name || 'unknown';
	const safeToolName = typeof toolName === 'string'
		? JSON.stringify(toolName).slice(0, 80)
		: 'unknown';
	debugLog(`Received tool=${safeToolName} commandFound=${Boolean(getCommand(payload))}`);

	if (!shouldRunRtkHook(payload, rtkExecutable)) {
		process.exit(0);
	}

	process.stdout.write(runRtkHook(rtkExecutable, input));
}

if (require.main === module) {
	main().catch((error) => {
		debugLog(`Hook failed open (${error.code || error.name || 'error'})`);
		process.exit(0);
	});
}

module.exports = {
	getCommand,
	shouldRunRtkHook,
	isManagedRtkCommand,
	isRewriteResponse,
	runRtkHook,
	debugLog,
	sanitizedEnvironment,
	normalizeRtkPayload,
};
