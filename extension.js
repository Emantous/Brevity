const vscode = require('vscode');
const path = require('path');
const { RtkRuntimeManager } = require('./src/tools/rtk/runtime');
const { CopilotSkillManager } = require('./src/core/skillManager');
const {
	cleanupLegacyHooks,
	resolvePersonalHookDirectory,
} = require('./src/core/legacyHookCleanup');
const {
	removeWorkspaceRepositoryMapCache,
} = require('./src/core/repoMap/cache');

let pendingSetup = Promise.resolve();
const PERSONAL_SKILL_MIGRATION_KEY = 'legacyPersonalSkillRemoved';

function activate(context) {
	const output = (message) => console.log(`[Brevity] ${message}`);
	const runtimeManager = new RtkRuntimeManager({
		storageDir: context.globalStorageUri.fsPath,
		output,
	});
	const skillManager = new CopilotSkillManager({
		workspaceFolders: vscode.workspace.workspaceFolders,
		skillSourcePath: context.asAbsolutePath(path.join(
			'skills',
			'brevity-command-routing',
			'SKILL.md',
		)),
		rtkExecutablePath: runtimeManager.executablePath,
		output,
	});
	let runtimePromise;

	async function ensureRuntime() {
		if (!runtimePromise) {
			runtimePromise = runtimeManager.ensureRuntime();
		}
		const result = await runtimePromise;
		if (!result.ok) {
			runtimePromise = null;
		}
		return result.ok;
	}

	async function removeLegacyHooks(workspaceFolders, includePersonal = false) {
		await cleanupLegacyHooks({
			workspaceFolders,
			personalHookDirectory: includePersonal ? resolvePersonalHookDirectory() : null,
			output,
		});
	}

	async function activateBrevity() {
		const folders = vscode.workspace.workspaceFolders || [];
		if (folders.length === 0) {
			return { ok: false, reason: 'workspace' };
		}
		if (!await ensureRuntime()) {
			return { ok: false, reason: 'runtime' };
		}

		await removeLegacyHooks(folders);
		skillManager.workspaceFolders = folders;
		const results = await skillManager.installWorkspace();
		return {
			ok: true,
			skillConflict: results.some((result) => result.conflict),
		};
	}

	async function removeBrevity() {
		const folders = vscode.workspace.workspaceFolders || [];
		if (folders.length === 0) {
			return { ok: false, reason: 'workspace' };
		}

		await removeLegacyHooks(folders);
		skillManager.workspaceFolders = folders;
		const results = await skillManager.uninstallWorkspace();
		await Promise.all(folders.map((folder) => removeWorkspaceRepositoryMapCache({
			storageDirectory: context.globalStorageUri.fsPath,
			workspaceRoot: folder.uri.fsPath,
		})));
		return { ok: true, removed: results.some((result) => result.removed) };
	}

	async function cleanPreviousInstallations() {
		const folders = vscode.workspace.workspaceFolders || [];
		skillManager.workspaceFolders = folders;
		await removeLegacyHooks(folders, true);
		if (!context.globalState.get(PERSONAL_SKILL_MIGRATION_KEY)) {
			await skillManager.uninstallPersonal();
			await context.globalState.update(PERSONAL_SKILL_MIGRATION_KEY, true);
		}
	}

	function queue(task) {
		pendingSetup = pendingSetup
			.then(task)
			.catch(() => {
				console.error('[Brevity] Workspace operation failed.');
				return null;
			});
		return pendingSetup;
	}

	const activateCommand = vscode.commands.registerCommand('brevity.activate', async () => {
		const result = await queue(activateBrevity);
		if (result && result.ok) {
			vscode.window.showInformationMessage(
				result.skillConflict
					? "A command skill already exists at Brevity's workspace path and was left untouched."
					: 'Brevity is installed in this workspace. Restart Copilot CLI to load the skill.',
			);
		} else if (result && result.reason === 'workspace') {
			vscode.window.showWarningMessage('Open a workspace before activating Brevity.');
		} else {
			vscode.window.showErrorMessage('RTK could not be prepared. Check the extension host log.');
		}
	});

	const removeCommand = vscode.commands.registerCommand('brevity.remove', async () => {
		const result = await queue(removeBrevity);
		if (result && result.ok) {
			vscode.window.showInformationMessage(
				result.removed
					? 'Brevity was removed from this workspace.'
					: 'Brevity is not installed in this workspace.',
			);
		} else if (result && result.reason === 'workspace') {
			vscode.window.showWarningMessage('Open the workspace you want to remove Brevity from.');
		} else {
			vscode.window.showErrorMessage('Could not remove Brevity from this workspace.');
		}
	});

	context.subscriptions.push(
		activateCommand,
		removeCommand,
		vscode.workspace.onDidChangeWorkspaceFolders((event) => queue(async () => {
			if (event.removed.length > 0) {
				await Promise.all(event.removed.map((folder) => removeWorkspaceRepositoryMapCache({
					storageDirectory: context.globalStorageUri.fsPath,
					workspaceRoot: folder.uri.fsPath,
				})));
			}
			if (event.added.length > 0) {
				await removeLegacyHooks(event.added);
			}
		})),
	);

	queue(cleanPreviousInstallations);
}

module.exports = {
	activate,
};
