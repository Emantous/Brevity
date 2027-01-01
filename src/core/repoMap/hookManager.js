const fsPromises = require('node:fs/promises');
const path = require('node:path');
const { getRtkCommandPrefixes } = require('../skillManager');

const HOOK_FILE_NAME = 'brevity-task-map.json';
const HOOK_EVENT = 'userPromptTransformed';
const HOOK_MARKER_ENV = 'BREVITY_REPOSITORY_MAP_HOOK';
const HOOK_MARKER = 'BREVITY_REPOSITORY_MAP_HOOK_V1';
const CACHE_DIRECTORY_ENV = 'BREVITY_REPOSITORY_MAP_CACHE';

function workspacePath(folder) {
	return folder && folder.uri ? folder.uri.fsPath : folder;
}

function quoteBashArgument(value) {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function quotePowerShellArgument(value) {
	return `'${value.replace(/'/g, "''")}'`;
}

function isObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isManagedEntry(entry) {
	return isObject(entry) && isObject(entry.env) &&
		entry.env[HOOK_MARKER_ENV] === HOOK_MARKER;
}

function getErrorCode(error) {
	return error && typeof error.code === 'string' ? error.code : 'unknown';
}

async function assertSafeWorkspacePath(rootPath, targetPath, fileSystem = fsPromises) {
	const root = path.resolve(rootPath);
	const target = path.resolve(targetPath);
	const relativePath = path.relative(root, target);
	if (
		!relativePath ||
		relativePath === '..' ||
		relativePath.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relativePath)
	) {
		throw new Error('Hook target is outside its workspace.');
	}

	let currentPath = root;
	for (const segment of ['', ...relativePath.split(path.sep)]) {
		if (segment) {
			currentPath = path.join(currentPath, segment);
		}
		try {
			const stat = await fileSystem.lstat(currentPath);
			if (stat.isSymbolicLink()) {
				throw new Error('Hook destination contains a symbolic link.');
			}
			if (currentPath !== target && !stat.isDirectory()) {
				throw new Error('Hook destination contains a non-directory path component.');
			}
		} catch (error) {
			if (error.code === 'ENOENT') {
				return;
			}
			throw error;
		}
	}
}

function getHookTarget(root) {
	return {
		root,
		path: path.join(root, '.github', 'hooks', HOOK_FILE_NAME),
	};
}

function getManagedEntry(runnerPath, cacheDirectory) {
	const commandPrefix = getRtkCommandPrefixes('node');
	return {
		type: 'command',
		bash: `${commandPrefix.bash} ${quoteBashArgument(runnerPath)}`,
		powershell: `${commandPrefix.powershell} ${quotePowerShellArgument(runnerPath)}`,
		env: {
			[HOOK_MARKER_ENV]: HOOK_MARKER,
			[CACHE_DIRECTORY_ENV]: cacheDirectory,
		},
		timeoutSec: 30,
	};
}

async function readConfiguration(target, workspaceRoot, fileSystem = fsPromises) {
	await assertSafeWorkspacePath(workspaceRoot, target, fileSystem);
	let stat;
	try {
		stat = await fileSystem.lstat(target);
	} catch (error) {
		if (error.code === 'ENOENT') {
			return null;
		}
		throw error;
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new Error('Hook configuration is not a regular file.');
	}
	const source = await fileSystem.readFile(target, 'utf8');
	return { config: JSON.parse(source), mode: stat.mode & 0o777 };
}

async function writeConfiguration(target, workspaceRoot, config, mode, fileSystem = fsPromises) {
	await fileSystem.mkdir(path.dirname(target), { recursive: true });
	await assertSafeWorkspacePath(workspaceRoot, target, fileSystem);
	const temporaryPath = `${target}.${process.pid}.${Date.now()}.tmp`;
	try {
		const handle = await fileSystem.open(temporaryPath, 'wx', mode);
		try {
			await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`, 'utf8');
			await handle.sync();
		} finally {
			await handle.close();
		}
		await assertSafeWorkspacePath(workspaceRoot, target, fileSystem);
		await fileSystem.rename(temporaryPath, target);
	} catch (error) {
		await fileSystem.rm(temporaryPath, { force: true });
		throw error;
	}
}

function getPromptHooks(config) {
	if (!isObject(config) || config.version !== 1 || !isObject(config.hooks)) {
		throw new Error('Unsupported Copilot hooks configuration.');
	}
	const entries = config.hooks[HOOK_EVENT];
	if (entries !== undefined && !Array.isArray(entries)) {
		throw new Error('Prompt-transformed hooks must be an array.');
	}
	return entries || [];
}

function hasManagedHook(config) {
	return getPromptHooks(config).some(isManagedEntry);
}

function createConfiguration() {
	return { version: 1, hooks: {} };
}

class RepositoryMapHookManager {
	constructor({
		workspaceFolders = [],
		runnerPath,
		cacheDirectory,
		output = () => {},
		fileSystem = fsPromises,
	}) {
		this.workspaceFolders = workspaceFolders;
		this.runnerPath = runnerPath;
		this.cacheDirectory = cacheDirectory;
		this.output = output;
		this.fileSystem = fileSystem;
	}

	getWorkspaceTargets() {
		return this.workspaceFolders
			.map(workspacePath)
			.filter(Boolean)
			.map((root) => getHookTarget(path.resolve(root)));
	}

	async installWorkspace() {
		return this.installAtTargets(this.getWorkspaceTargets());
	}

	async installAtTargets(targets) {
		const results = [];
		for (const target of targets) {
			try {
				const existing = await readConfiguration(target.path, target.root, this.fileSystem);
				const config = existing ? existing.config : createConfiguration();
				if (existing) {
					getPromptHooks(config);
				}
				const promptHooks = getPromptHooks(config).filter((entry) => !isManagedEntry(entry));
				config.hooks[HOOK_EVENT] = [
					...promptHooks,
					getManagedEntry(this.runnerPath, this.cacheDirectory),
				];
				await writeConfiguration(
					target.path,
					target.root,
					config,
					existing ? existing.mode : 0o600,
					this.fileSystem,
				);
				this.output(`Installed Brevity repository-map hook: ${target.path}`);
				results.push({ path: target.path, installed: true, conflict: false });
			} catch (error) {
				this.output(
					`Repository-map hook installation failed (code: ${getErrorCode(error)}).`,
				);
				results.push({ path: target.path, installed: false, conflict: false, error: true });
			}
		}
		return results;
	}

	async uninstallWorkspace() {
		return this.uninstallAtTargets(this.getWorkspaceTargets());
	}

	async uninstallAtTargets(targets) {
		const results = [];
		for (const target of targets) {
			try {
				const existing = await readConfiguration(target.path, target.root, this.fileSystem);
				if (!existing || !hasManagedHook(existing.config)) {
					results.push({ path: target.path, removed: false });
					continue;
				}
				const { config } = existing;
				const remaining = getPromptHooks(config).filter((entry) => !isManagedEntry(entry));
				if (remaining.length === 0) {
					delete config.hooks[HOOK_EVENT];
				} else {
					config.hooks[HOOK_EVENT] = remaining;
				}
				if (
					Object.keys(config.hooks).length === 0 &&
					Object.keys(config).every((key) => ['version', 'hooks'].includes(key))
				) {
					await this.fileSystem.unlink(target.path);
					try {
						await this.fileSystem.rmdir(path.dirname(target.path));
					} catch (error) {
						if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') {
							throw error;
						}
					}
				} else {
					await writeConfiguration(
						target.path,
						target.root,
						config,
						existing.mode,
						this.fileSystem,
					);
				}
				this.output(`Removed Brevity repository-map hook: ${target.path}`);
				results.push({ path: target.path, removed: true });
			} catch (error) {
				this.output(
					`Repository-map hook removal failed (code: ${getErrorCode(error)}).`,
				);
				results.push({ path: target.path, removed: false, error: true });
			}
		}
		return results;
	}
}

module.exports = {
	CACHE_DIRECTORY_ENV,
	HOOK_EVENT,
	HOOK_FILE_NAME,
	HOOK_MARKER,
	HOOK_MARKER_ENV,
	RepositoryMapHookManager,
	isManagedEntry,
};
