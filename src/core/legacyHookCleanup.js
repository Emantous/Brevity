const fsPromises = require('fs').promises;
const os = require('os');
const path = require('path');

const BREVITY_MARKER = 'BREVITY_RTK_HOOK_V1';
const PRE_TOOL_USE_EVENTS = ['preToolUse', 'PreToolUse'];

function workspacePath(folder) {
	return folder && folder.uri ? folder.uri.fsPath : folder;
}

function resolvePersonalHookDirectory(environment = process.env, homeDirectory = os.homedir()) {
	const copilotHome = typeof environment.COPILOT_HOME === 'string' && environment.COPILOT_HOME.trim()
		? environment.COPILOT_HOME
		: path.join(homeDirectory, '.copilot');
	return path.join(path.resolve(copilotHome), 'hooks');
}

function isBrevityEntry(entry) {
	return entry && typeof entry === 'object' &&
		['command', 'bash', 'powershell'].some((key) =>
			typeof entry[key] === 'string' && entry[key].includes(BREVITY_MARKER));
}

async function containsSymlink(directory, trustedRoot) {
	const root = path.resolve(trustedRoot);
	const target = path.resolve(directory);
	const relativePath = path.relative(root, target);
	if (relativePath === '..' || relativePath.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relativePath)) {
		return true;
	}

	let current = root;
	try {
		const stat = await fsPromises.lstat(current);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			return true;
		}
	} catch (error) {
		if (error.code === 'ENOENT') {
			return false;
		}
		throw error;
	}

	for (const segment of relativePath.split(path.sep).filter(Boolean)) {
		current = path.join(current, segment);
		try {
			const stat = await fsPromises.lstat(current);
			if (stat.isSymbolicLink()) {
				return true;
			}
			if (!stat.isDirectory()) {
				return true;
			}
		} catch (error) {
			if (error.code === 'ENOENT') {
				return false;
			}
			throw error;
		}
	}
	return false;
}

async function writeConfig(filePath, config) {
	const existing = await fsPromises.lstat(filePath);
	if (existing.isSymbolicLink() || !existing.isFile()) {
		throw new Error(`Refusing to replace non-regular legacy settings file: ${filePath}`);
	}

	const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	try {
		const handle = await fsPromises.open(temporaryPath, 'wx', existing.mode & 0o777);
		try {
			await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`, 'utf8');
			await handle.sync();
		} finally {
			await handle.close();
		}
		await fsPromises.rename(temporaryPath, filePath);
	} catch (error) {
		await fsPromises.rm(temporaryPath, { force: true });
		throw new Error(`Cannot remove Brevity's old command hook from ${filePath}: ${error.message}`);
	}
}

async function cleanHookDirectory(directory, trustedRoot, output = () => {}) {
	if (await containsSymlink(directory, trustedRoot)) {
		output(`Skipped legacy settings directory containing a symlink: ${directory}`);
		return;
	}

	let files;
	try {
		files = await fsPromises.readdir(directory, { withFileTypes: true });
	} catch (error) {
		if (error.code === 'ENOENT') {
			return;
		}
		throw error;
	}

	for (const file of files) {
		if (!file.isFile() || !file.name.endsWith('.json')) {
			continue;
		}
		const filePath = path.join(directory, file.name);
		const stat = await fsPromises.lstat(filePath);
		if (stat.isSymbolicLink() || !stat.isFile()) {
			output(`Skipped non-regular legacy settings file: ${filePath}`);
			continue;
		}

		let config;
		try {
			config = JSON.parse(await fsPromises.readFile(filePath, 'utf8'));
		} catch (error) {
			if (error instanceof SyntaxError) {
				output(`Skipped malformed legacy settings file: ${filePath}`);
				continue;
			}
			throw error;
		}
		if (!config || typeof config !== 'object' || Array.isArray(config) ||
			!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks)) {
			continue;
		}

		let changed = false;
		for (const eventName of PRE_TOOL_USE_EVENTS) {
			const entries = config.hooks[eventName];
			if (!Array.isArray(entries)) {
				continue;
			}
			const remaining = entries.filter((entry) => !isBrevityEntry(entry));
			if (remaining.length === entries.length) {
				continue;
			}
			changed = true;
			if (remaining.length === 0) {
				delete config.hooks[eventName];
			} else {
				config.hooks[eventName] = remaining;
			}
		}

		if (changed) {
			await writeConfig(filePath, config);
			output(`Removed Brevity's old command hook from ${filePath}`);
		}
	}
}

async function cleanupLegacyHooks({
	workspaceFolders = [],
	personalHookDirectory = resolvePersonalHookDirectory(),
	output = () => {},
} = {}) {
	const workspaceDirectories = workspaceFolders
		.map(workspacePath)
		.filter(Boolean)
		.map((root) => ({
			directory: path.join(root, '.github', 'hooks'),
			trustedRoot: root,
		}));
	const directories = [
		...workspaceDirectories,
		...(personalHookDirectory ? [{
			directory: personalHookDirectory,
			trustedRoot: path.dirname(personalHookDirectory),
		}] : []),
	];
	const visited = new Set();
	for (const { directory, trustedRoot } of directories) {
		if (visited.has(path.resolve(directory))) {
			continue;
		}
		visited.add(path.resolve(directory));
		await cleanHookDirectory(directory, trustedRoot, output);
	}
}

module.exports = {
	BREVITY_MARKER,
	cleanupLegacyHooks,
	resolvePersonalHookDirectory,
	isBrevityEntry,
};
