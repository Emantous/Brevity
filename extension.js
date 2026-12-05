const vscode = require('vscode');
const path = require('path');
const { RtkRuntimeManager } = require('./src/tools/rtk/runtime');
const { CopilotHookManager } = require('./src/core/hookManager');
const { CopilotSkillManager } = require('./src/core/skillManager');

let activeHookManager;
let activeSkillManager;
let pendingSetup = Promise.resolve();
const HOOK_SCOPE_KEY = 'hookScope';
const HOOK_SCOPE = {
	WORKSPACE: 'workspace',
	PERSONAL: 'personal',
	DISABLED: 'disabled',
};

function activate(context) {
	const output = (message) => console.log(`[Brevity] ${message}`);
	const runtimeManager = new RtkRuntimeManager({
		storageDir: context.globalStorageUri.fsPath,
		output,
	});
	const hookManager = new CopilotHookManager({
		workspaceFolders: vscode.workspace.workspaceFolders,
		executablePath: runtimeManager.executablePath,
		nodeExecutablePath: process.execPath,
		hookScriptPath: context.asAbsolutePath(path.join('src', 'core', 'hook.js')),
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
	activeSkillManager = skillManager;
	let runtimePromise;
	activeHookManager = hookManager;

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

	async function installForOpenWorkspaces() {
		if (!(vscode.workspace.workspaceFolders || []).length) {
			return { ok: false, reason: 'workspace' };
		}
		if (!await ensureRuntime()) {
			return { ok: false, reason: 'runtime' };
		}
		const folders = vscode.workspace.workspaceFolders || [];
		if (folders.length === 0) {
			return { ok: false, reason: 'workspace' };
		}
		hookManager.workspaceFolders = folders;
		skillManager.workspaceFolders = folders;
		const results = await hookManager.install();
		const skillResults = await skillManager.installWorkspace();
		return {
			ok: true,
			existing: results.every((result) => result.existing),
			skillConflict: skillResults.some((result) => result.conflict),
		};
	}

	async function installPersonalHook() {
		if (!await ensureRuntime()) {
			return { ok: false, reason: 'runtime' };
		}
		hookManager.workspaceFolders = vscode.workspace.workspaceFolders || [];
		skillManager.workspaceFolders = vscode.workspace.workspaceFolders || [];
		const results = await hookManager.installPersonal();
		const skillResults = await skillManager.installPersonal();
		await hookManager.uninstall();
		await skillManager.uninstallWorkspace();
		await context.globalState.update(HOOK_SCOPE_KEY, HOOK_SCOPE.PERSONAL);
		return {
			ok: true,
			personal: true,
			existing: results.every((result) => result.existing),
			skillConflict: skillResults.some((result) => result.conflict),
		};
	}

	async function useWorkspaceHooks() {
		await hookManager.uninstallPersonal();
		await skillManager.uninstallPersonal();
		await context.globalState.update(HOOK_SCOPE_KEY, HOOK_SCOPE.WORKSPACE);
		const folders = vscode.workspace.workspaceFolders || [];
		if (folders.length === 0) {
			return { ok: true, noWorkspace: true };
		}
		return installForOpenWorkspaces();
	}

	async function disableBrevityHooks() {
		hookManager.workspaceFolders = vscode.workspace.workspaceFolders || [];
		skillManager.workspaceFolders = vscode.workspace.workspaceFolders || [];
		await hookManager.uninstall();
		await hookManager.uninstallPersonal();
		await skillManager.uninstallWorkspace();
		await skillManager.uninstallPersonal();
		await context.globalState.update(HOOK_SCOPE_KEY, HOOK_SCOPE.DISABLED);
		return { ok: true };
	}

	async function chooseHookScope() {
		const choice = await vscode.window.showInformationMessage(
			'Choose where Brevity should install its Copilot CLI hook and command skill. Workspace mode writes to the repository; personal mode applies across your Copilot CLI repositories.',
			{ modal: true },
			'This Workspace',
			'All Copilot CLI Repositories',
			'Not Now',
		);
		if (choice === 'All Copilot CLI Repositories') {
			return installPersonalHook();
		}
		if (choice === 'This Workspace') {
			return useWorkspaceHooks();
		}

		hookManager.workspaceFolders = vscode.workspace.workspaceFolders || [];
		skillManager.workspaceFolders = vscode.workspace.workspaceFolders || [];
		await hookManager.uninstall();
		await hookManager.uninstallPersonal();
		await skillManager.uninstallWorkspace();
		await skillManager.uninstallPersonal();
		await context.globalState.update(HOOK_SCOPE_KEY, HOOK_SCOPE.DISABLED);
		return { ok: true, skipped: true };
	}

	async function applyConfiguredHookScope() {
		const scope = context.globalState.get(HOOK_SCOPE_KEY);
		if (scope === HOOK_SCOPE.PERSONAL) {
			return installPersonalHook();
		}
		if (scope === HOOK_SCOPE.WORKSPACE) {
			return installForOpenWorkspaces();
		}
		if (scope === HOOK_SCOPE.DISABLED) {
			return { ok: true, skipped: true };
		}
		return { ok: true, skipped: true };
	}

	async function initializeHookScope() {
		if (context.globalState.get(HOOK_SCOPE_KEY) === undefined) {
			return chooseHookScope();
		}
		return applyConfiguredHookScope();
	}

	function queue(task) {
		pendingSetup = pendingSetup
			.then(task)
			.catch((error) => {
				console.error(`[Brevity] ${error.message}`);
				return null;
			});
		return pendingSetup;
	}

	const activateCommand = vscode.commands.registerCommand('brevity.activate', async () => {
		const result = await queue(async () => {
			const scope = context.globalState.get(HOOK_SCOPE_KEY);
			return scope === undefined || scope === HOOK_SCOPE.DISABLED
				? chooseHookScope()
				: applyConfiguredHookScope();
		});
		if (result && result.ok) {
			if (result.skillConflict) {
				vscode.window.showWarningMessage(
					'Brevity hook is active, but an existing skill at its command-routing path was left untouched.',
				);
			} else {
				vscode.window.showInformationMessage(
					result.personal
						? 'Brevity personal hook and command skill are active for Copilot CLI.'
						: result.skipped
							? 'Brevity setup was skipped.'
						: result.existing
							? 'An RTK hook is already present; no duplicate was added. The command skill was installed.'
							: 'Brevity hook and command skill are active in the open workspace.',
				);
			}
		} else if (result && result.reason === 'workspace') {
			vscode.window.showWarningMessage('Open a workspace before activating Brevity.');
		} else {
			vscode.window.showErrorMessage('RTK could not be prepared. Check the extension host log.');
		}
	});

	const installPersonalHookCommand = vscode.commands.registerCommand(
		'brevity.installPersonalHook',
		async () => {
			const confirmed = await vscode.window.showWarningMessage(
				'Install Brevity for all your Copilot CLI repositories? This adds a hook and command skill to your personal Copilot configuration. Restart Copilot CLI after installation. Organization policy may block personal hooks.',
				{ modal: true },
				'Install Personal Hook',
			);
			if (confirmed !== 'Install Personal Hook') {
				return;
			}

			const result = await queue(installPersonalHook);
			if (result && result.ok) {
				if (result.skillConflict) {
					vscode.window.showWarningMessage(
						'Brevity hook is active, but an existing skill at its command-routing path was left untouched.',
					);
				} else {
					vscode.window.showInformationMessage(
						result.existing
							? 'An RTK hook is already present in your personal Copilot configuration; no duplicate was added. The command skill was installed.'
							: 'Brevity personal hook and command skill installed. Restart Copilot CLI to load them.',
					);
				}
			} else {
				vscode.window.showErrorMessage('RTK could not be prepared. Check the extension host log.');
			}
		},
	);

	const useWorkspaceHooksCommand = vscode.commands.registerCommand(
		'brevity.useWorkspaceHooks',
		async () => {
			const result = await queue(useWorkspaceHooks);
			if (result && result.ok) {
				if (result.skillConflict) {
					vscode.window.showWarningMessage(
						'Brevity hook is active, but an existing skill at its command-routing path was left untouched.',
					);
				} else {
					vscode.window.showInformationMessage(
						result.noWorkspace
							? 'Personal hook and command skill removed. Brevity will install workspace versions when you open a workspace.'
							: 'Personal hook and command skill removed. Brevity now uses workspace versions.',
					);
				}
			} else if (result && result.reason === 'workspace') {
				vscode.window.showWarningMessage('Open a workspace before activating Brevity.');
			} else {
				vscode.window.showErrorMessage('RTK could not be prepared. Check the extension host log.');
			}
		},
	);

	const disableHooksCommand = vscode.commands.registerCommand(
		'brevity.disableHooks',
		async () => {
			const result = await queue(disableBrevityHooks);
			if (result && result.ok) {
				vscode.window.showInformationMessage(
					'Brevity hooks and command skill removed. Run Activate Brevity to choose a scope again.',
				);
			} else {
				vscode.window.showErrorMessage('Could not remove Brevity hooks. Check the extension host log.');
			}
		},
	);

	context.subscriptions.push(
		activateCommand,
		installPersonalHookCommand,
		useWorkspaceHooksCommand,
		disableHooksCommand,
		vscode.workspace.onDidChangeWorkspaceFolders((event) => {
			queue(async () => {
				if (event.removed.length > 0) {
					hookManager.workspaceFolders = event.removed;
					skillManager.workspaceFolders = event.removed;
					await hookManager.uninstall();
					await skillManager.uninstallWorkspace();
				}
				hookManager.workspaceFolders = vscode.workspace.workspaceFolders || [];
				skillManager.workspaceFolders = vscode.workspace.workspaceFolders || [];
				const scope = context.globalState.get(HOOK_SCOPE_KEY);
				if (scope === HOOK_SCOPE.PERSONAL || scope === HOOK_SCOPE.DISABLED) {
					await hookManager.uninstall();
				} else if (scope === HOOK_SCOPE.WORKSPACE && event.added.length > 0) {
					await installForOpenWorkspaces();
				}
			});
		}),
	);

	queue(initializeHookScope);
}

async function deactivate() {
	await pendingSetup;
	if (activeHookManager) {
		const hookManager = activeHookManager;
		activeHookManager = null;
		await hookManager.uninstall();
	}
	if (activeSkillManager) {
		const skillManager = activeSkillManager;
		activeSkillManager = null;
		await skillManager.uninstallWorkspace();
	}
}

module.exports = {
	activate,
	deactivate,
};
