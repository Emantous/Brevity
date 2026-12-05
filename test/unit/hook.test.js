const test = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const {
	getCommand,
	shouldRunRtkHook,
	isRewriteResponse,
	runRtkHook,
	normalizeRtkPayload,
	debugLog,
	sanitizedEnvironment,
} = require('../../src/core/hook');

test('Copilot terminal payloads are passed to RTK to choose whether to rewrite', async () => {
	const fixturePath = path.join(__dirname, '..', 'fixtures', 'copilot-payloads.json');
	const fixtures = JSON.parse(await readFile(fixturePath, 'utf8'));

	assert.equal(getCommand(fixtures.vscodeGitStatus), 'git status');
	assert.equal(getCommand(fixtures.vscodeGitDiff), 'git diff HEAD');
	assert.equal(getCommand(fixtures.cliGitStatus), 'git status');
	assert.equal(getCommand(fixtures.nonTerminal), null);
	assert.equal(shouldRunRtkHook(fixtures.vscodeGitStatus), true);
	assert.equal(shouldRunRtkHook(fixtures.vscodeGitDiff), true);
	assert.equal(shouldRunRtkHook(fixtures.cliUnknown), true);
	assert.equal(shouldRunRtkHook(fixtures.nonTerminal), false);
	assert.equal(shouldRunRtkHook(null), false);
});

test('already-prefixed RTK commands are not sent back through RTK', () => {
	assert.equal(shouldRunRtkHook({
		tool_input: { command: 'rtk git status' },
	}), false);
	assert.equal(shouldRunRtkHook({
		toolArgs: JSON.stringify({ command: 'rtk bypass git status' }),
	}), false);
});

test('direct calls to the managed RTK executable are not sent through the hook', () => {
	const executablePath = "/tmp/brevity's runtime/rtk";
	const bashCommand = `'${executablePath.replace(/'/g, `'\\''`)}' git log`;
	const powershellCommand = `& '${executablePath.replace(/'/g, "''")}' git log`;
	const otherBashCommand = `'${`${executablePath}-other`.replace(/'/g, `'\\''`)}' git log`;

	assert.equal(shouldRunRtkHook({
		tool_input: { command: bashCommand },
	}, executablePath), false);
	assert.equal(shouldRunRtkHook({
		tool_input: { command: powershellCommand },
	}, executablePath), false);
	assert.equal(shouldRunRtkHook({
		tool_input: { command: otherBashCommand },
	}, executablePath), true);
});

test('hook returns RTK rewrite responses and fails open for invalid results', () => {
	const response = JSON.stringify({
		hookSpecificOutput: {
			hookEventName: 'PreToolUse',
			updatedInput: { command: 'rtk git diff HEAD' },
		},
	});
	let invocation;
	const output = runRtkHook('/tmp/rtk', '{"tool_input":{"command":"git diff HEAD"}}',
		(executable, args, options) => {
			invocation = { executable, args, options };
			return { status: 0, stdout: response };
		});

	assert.equal(output, response);
	assert.equal(invocation.executable, '/tmp/rtk');
	assert.deepEqual(invocation.args, ['hook', 'copilot']);
	assert.equal(invocation.options.input, '{"tool_input":{"command":"git diff HEAD"}}');

	assert.equal(runRtkHook('/tmp/rtk', '{}', () => ({
		status: 1,
		stdout: response,
	})), '');
	assert.equal(runRtkHook('/tmp/rtk', '{}', () => ({
		status: 0,
		stdout: '{"modifiedArgs":',
	})), '');
	assert.equal(isRewriteResponse({}), false);
	assert.equal(isRewriteResponse({ modifiedArgs: { command: 42 } }), false);
});

test('Copilot hook normalizes object tool arguments for RTK', () => {
	const payload = JSON.stringify({
		toolName: 'bash',
		toolArgs: { command: 'git status' },
	});
	let invocation;
	runRtkHook('/tmp/rtk', payload, (executable, args, options) => {
		invocation = { executable, args, options };
		return { status: 0, stdout: JSON.stringify({ modifiedArgs: { command: 'rtk git status' } }) };
	});

	assert.equal(invocation.executable, '/tmp/rtk');
	assert.deepEqual(invocation.args, ['hook', 'copilot']);
	assert.equal(invocation.options.input, JSON.stringify({
		toolName: 'bash',
		toolArgs: JSON.stringify({ command: 'git status' }),
	}));
});

test('Copilot CLI shell tool name is normalized for RTK', () => {
	const payload = {
		toolName: 'shell',
		toolArgs: { command: 'git log -1' },
	};
	assert.deepEqual(normalizeRtkPayload(payload, 'linux'), {
		toolName: 'bash',
		toolArgs: JSON.stringify(payload.toolArgs),
	});
	assert.deepEqual(normalizeRtkPayload(payload, 'win32'), {
		toolName: 'powershell',
		toolArgs: JSON.stringify(payload.toolArgs),
	});
});

test('hook diagnostics are opt-in', () => {
	const output = [];
	debugLog('Received tool="bash" commandFound=true', {}, { write: (text) => output.push(text) });
	assert.deepEqual(output, []);

	debugLog('Received tool="bash" commandFound=true', { BREVITY_DEBUG_HOOK: '1' }, {
		write: (text) => output.push(text),
	});
	assert.deepEqual(output, ['[Brevity] Received tool="bash" commandFound=true\n']);
});

test('RTK subprocess gets only the small environment it needs', () => {
	const environment = sanitizedEnvironment({
		HOME: '/tmp/test-home',
		GITHUB_TOKEN: 'secret',
		ANTHROPIC_API_KEY: 'secret',
	});
	assert.equal(environment.HOME, '/tmp/test-home');
	assert.equal(environment.GITHUB_TOKEN, undefined);
	assert.equal(environment.ANTHROPIC_API_KEY, undefined);
});
