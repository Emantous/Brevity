const fsPromises = require('fs').promises;
const os = require('os');
const path = require('path');

const SKILL_NAME = 'brevity-command-routing';
const SKILL_MARKER = '<!-- BREVITY_MANAGED_SKILL_V1 -->';
const BASH_COMMAND_PLACEHOLDER = '{{RTK_BASH_COMMAND}}';
const POWERSHELL_COMMAND_PLACEHOLDER = '{{RTK_POWERSHELL_COMMAND}}';

function quoteBashPath(value) {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function quotePowerShellPath(value) {
	return `& '${value.replace(/'/g, "''")}'`;
}

function getRtkCommandPrefixes(executablePath, platform = process.platform) {
	const bashPath = platform === 'win32'
		? executablePath.replace(/\\/g, '/')
		: executablePath;
	return {
		bash: quoteBashPath(bashPath),
		powershell: quotePowerShellPath(executablePath),
	};
}

function resolvePersonalSkillDirectory(environment = process.env, homeDirectory = os.homedir()) {
	const copilotHome = typeof environment.COPILOT_HOME === 'string' && environment.COPILOT_HOME.trim()
		? environment.COPILOT_HOME
		: path.join(homeDirectory, '.copilot');
	return path.join(path.resolve(copilotHome), 'skills');
}

function workspacePath(folder) {
	return folder && folder.uri ? folder.uri.fsPath : folder;
}

async function assertNoSymlinkPath(rootPath, targetPath) {
	const root = path.resolve(rootPath);
	const target = path.resolve(targetPath);
	const relativePath = path.relative(root, target);
	if (!relativePath || relativePath.startsWith(`..${path.sep}`) ||
		relativePath === '..' || path.isAbsolute(relativePath)) {
		throw new Error(`Refusing unsafe Copilot skill path: ${targetPath}`);
	}

	try {
		if ((await fsPromises.lstat(root)).isSymbolicLink()) {
			throw new Error(`Refusing symlinked Copilot skill root: ${root}`);
		}
	} catch (error) {
		if (error.code !== 'ENOENT') {
			throw error;
		}
	}

	let currentPath = root;
	for (const segment of relativePath.split(path.sep)) {
		currentPath = path.join(currentPath, segment);
		try {
			if ((await fsPromises.lstat(currentPath)).isSymbolicLink()) {
				throw new Error(`Refusing symlinked Copilot skill path: ${currentPath}`);
			}
		} catch (error) {
			if (error.code === 'ENOENT') {
				return;
			}
			throw error;
		}
	}
}

class CopilotSkillManager {
	constructor({
		workspaceFolders,
		skillSourcePath,
		rtkExecutablePath,
		personalSkillDirectory = resolvePersonalSkillDirectory(),
		output = () => {},
	}) {
		this.workspaceFolders = workspaceFolders || [];
		this.skillSourcePath = skillSourcePath;
		this.rtkExecutablePath = rtkExecutablePath;
		this.personalSkillDirectory = personalSkillDirectory;
		this.output = output;
	}

	getWorkspaceTargets() {
		return this.workspaceFolders
			.map(workspacePath)
			.filter(Boolean)
			.map((root) => ({
				root,
				path: path.join(root, '.github', 'skills', SKILL_NAME, 'SKILL.md'),
			}));
	}

	getPersonalTarget() {
		return {
			root: path.dirname(this.personalSkillDirectory),
			path: path.join(this.personalSkillDirectory, SKILL_NAME, 'SKILL.md'),
		};
	}

	async installWorkspace() {
		return this.installAtTargets(this.getWorkspaceTargets());
	}

	async installPersonal() {
		return this.installAtTargets([this.getPersonalTarget()]);
	}

	async installAtTargets(targets) {
		if (!this.rtkExecutablePath) {
			throw new Error('Cannot install Brevity skill without the managed RTK executable path.');
		}
		const source = await fsPromises.readFile(this.skillSourcePath, 'utf8');
		const prefixes = getRtkCommandPrefixes(this.rtkExecutablePath);
		const contents = source
			.replaceAll(BASH_COMMAND_PLACEHOLDER, prefixes.bash)
			.replaceAll(POWERSHELL_COMMAND_PLACEHOLDER, prefixes.powershell);
		if (!contents.includes(SKILL_MARKER)) {
			throw new Error(`Brevity skill source is missing its ownership marker: ${this.skillSourcePath}`);
		}

		const results = [];
		for (const target of targets) {
			await assertNoSymlinkPath(target.root, target.path);
			let existing;
			try {
				existing = await fsPromises.readFile(target.path, 'utf8');
			} catch (error) {
				if (error.code !== 'ENOENT') {
					throw error;
				}
			}

			if (existing !== undefined && !existing.includes(SKILL_MARKER)) {
				this.output(`Left existing Copilot skill untouched: ${target.path}`);
				results.push({ path: target.path, installed: false, conflict: true });
				continue;
			}

			await fsPromises.mkdir(path.dirname(target.path), { recursive: true });
			await assertNoSymlinkPath(target.root, target.path);
			const temporaryPath = `${target.path}.${process.pid}.${Date.now()}.tmp`;
			try {
				const handle = await fsPromises.open(temporaryPath, 'wx', 0o600);
				try {
					await handle.writeFile(contents, 'utf8');
					await handle.sync();
				} finally {
					await handle.close();
				}
				await fsPromises.rename(temporaryPath, target.path);
			} catch (error) {
				await fsPromises.rm(temporaryPath, { force: true });
				throw new Error(`Cannot install Copilot skill ${target.path}: ${error.message}`);
			}

			this.output(`Installed Brevity Copilot skill: ${target.path}`);
			results.push({ path: target.path, installed: true, conflict: false });
		}
		return results;
	}

	async uninstallWorkspace() {
		return this.uninstallAtTargets(this.getWorkspaceTargets());
	}

	async uninstallPersonal() {
		return this.uninstallAtTargets([this.getPersonalTarget()]);
	}

	async uninstallAtTargets(targets) {
		const results = [];
		for (const target of targets) {
			await assertNoSymlinkPath(target.root, target.path);
			let contents;
			try {
				contents = await fsPromises.readFile(target.path, 'utf8');
			} catch (error) {
				if (error.code === 'ENOENT') {
					results.push({ path: target.path, removed: false });
					continue;
				}
				throw error;
			}

			if (!contents.includes(SKILL_MARKER)) {
				results.push({ path: target.path, removed: false });
				continue;
			}

			await fsPromises.unlink(target.path);
			try {
				await fsPromises.rmdir(path.dirname(target.path));
			} catch (error) {
				if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') {
					throw error;
				}
			}
			this.output(`Removed Brevity Copilot skill: ${target.path}`);
			results.push({ path: target.path, removed: true });
		}
		return results;
	}
}

module.exports = {
	SKILL_NAME,
	SKILL_MARKER,
	getRtkCommandPrefixes,
	CopilotSkillManager,
	resolvePersonalSkillDirectory,
	assertNoSymlinkPath,
};
