const vscode = require('vscode');
const path = require('path');
const { RtkRuntimeManager } = require('./src/tools/rtk/runtime');
const { CopilotSkillManager } = require('./src/core/skillManager');
const {
	cleanupLegacyHooks,
	resolvePersonalHookDirectory,
} = require('./src/core/legacyHookCleanup');

let activeSkillManager;
let pendingSetup = Promise.resolve();
const SKILL_SCOPE_KEY = 'skillScope';
const PREVIOUS_SCOPE_KEY = 'hookScope';
const SKILL_SCOPE = {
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

	async function removeLegacyHooks(workspaceFolders = vscode.workspace.workspaceFolders || []) {
		await cleanupLegacyHooks({
			workspaceFolders,
			personalHookDirectory: resolvePersonalHookDirectory(),
			output,
		});
	}

	async function installWorkspaceSkill() {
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

	async function installPersonalSkill() {
		if (!await ensureRuntime()) {
			return { ok: false, reason: 'runtime' };
		}

		await removeLegacyHooks();
		skillManager.workspaceFolders = vscode.workspace.workspaceFolders || [];
		const results = await skillManager.installPersonal();
		await skillManager.uninstallWorkspace();
		await context.globalState.update(SKILL_SCOPE_KEY, SKILL_SCOPE.PERSONAL);
		await context.globalState.update(PREVIOUS_SCOPE_KEY, undefined);
		return {
			ok: true,
			personal: true,
			skillConflict: results.some((result) => result.conflict),
		};
	}

	async function useWorkspaceSkill() {
		await skillManager.uninstallPersonal();
		await context.globalState.update(SKILL_SCOPE_KEY, SKILL_SCOPE.WORKSPACE);
		await context.globalState.update(PREVIOUS_SCOPE_KEY, undefined);
		if ((vscode.workspace.workspaceFolders || []).length === 0) {
			return { ok: true, noWorkspace: true };
		}
		return installWorkspaceSkill();
	}

	async function disableBrevitySkill() {
		skillManager.workspaceFolders = vscode.workspace.workspaceFolders || [];
		await removeLegacyHooks();
		await skillManager.uninstallWorkspace();
		await skillManager.uninstallPersonal();
		await context.globalState.update(SKILL_SCOPE_KEY, SKILL_SCOPE.DISABLED);
		await context.globalState.update(PREVIOUS_SCOPE_KEY, undefined);
		return { ok: true };
	}

	async function getSkillScope() {
		let scope = context.globalState.get(SKILL_SCOPE_KEY);
		if (scope !== undefined) {
			if (context.globalState.get(PREVIOUS_SCOPE_KEY) !== undefined) {
				await context.globalState.update(PREVIOUS_SCOPE_KEY, undefined);
			}
			return scope;
		}

		scope = context.globalState.get(PREVIOUS_SCOPE_KEY);
		if (Object.values(SKILL_SCOPE).includes(scope)) {
			await context.globalState.update(SKILL_SCOPE_KEY, scope);
			await context.globalState.update(PREVIOUS_SCOPE_KEY, undefined);
			return scope;
		}
		return undefined;
	}

	async function chooseSkillScope() {
		const choice = await vscode.window.showInformationMessage(
			'Choose where Brevity should install its command-routing skill. Workspace mode writes to the repository; personal mode applies across your Copilot CLI repositories.',
			{ modal: true },
			'This Workspace',
			'All Copilot CLI Repositories',
			'Not Now',
		);
		if (choice === 'All Copilot CLI Repositories') {
			return installPersonalSkill();
		}
		if (choice === 'This Workspace') {
			return useWorkspaceSkill();
		}

		await removeLegacyHooks();
		skillManager.workspaceFolders = vscode.workspace.workspaceFolders || [];
		await skillManager.uninstallWorkspace();
		await skillManager.uninstallPersonal();
		await context.globalState.update(SKILL_SCOPE_KEY, SKILL_SCOPE.DISABLED);
		await context.globalState.update(PREVIOUS_SCOPE_KEY, undefined);
		return { ok: true, skipped: true };
	}

	async function applyConfiguredSkillScope() {
		const scope = await getSkillScope();
		if (scope === SKILL_SCOPE.PERSONAL) {
			return installPersonalSkill();
		}
		if (scope === SKILL_SCOPE.WORKSPACE) {
			return installWorkspaceSkill();
		}
		if (scope === SKILL_SCOPE.DISABLED) {
			return { ok: true, skipped: true };
		}
		return chooseSkillScope();
	}

	async function initializeSkillScope() {
		await removeLegacyHooks();
		return applyConfiguredSkillScope();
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
		const result = await queue(applyConfiguredSkillScope);
		if (result && result.ok) {
			if (result.skillConflict) {
				vscode.window.showWarningMessage(
					"An existing command skill at Brevity's installation path was left untouched.",
				);
			} else if (result.skipped) {
				vscode.window.showInformationMessage('Brevity command skill setup is disabled.');
			} else if (result.noWorkspace) {
				vscode.window.showInformationMessage(
					'Brevity will install its command skill when you open a workspace.',
				);
			} else {
				vscode.window.showInformationMessage(
					result.personal
						? 'Brevity personal command skill is installed. Restart Copilot CLI to load it.'
						: 'Brevity command skill is installed in the workspace. Restart Copilot CLI to load it.',
				);
			}
		} else if (result && result.reason === 'workspace') {
			vscode.window.showWarningMessage('Open a workspace before activating Brevity.');
		} else {
			vscode.window.showErrorMessage('RTK could not be prepared. Check the extension host log.');
		}
	});

	const installPersonalSkillCommand = vscode.commands.registerCommand(
		'brevity.installPersonalSkill',
		async () => {
			const confirmed = await vscode.window.showWarningMessage(
				'Install the Brevity command-routing skill for all your Copilot CLI repositories? Restart Copilot CLI after installation.',
				{ modal: true },
				'Install Personal Skill',
			);
			if (confirmed !== 'Install Personal Skill') {
				return;
			}

			const result = await queue(installPersonalSkill);
			if (result && result.ok) {
				vscode.window.showInformationMessage(
					result.skillConflict
						? "An existing command skill at Brevity's personal installation path was left untouched."
						: 'Brevity personal command skill installed. Restart Copilot CLI to load it.',
				);
			} else {
				vscode.window.showErrorMessage('RTK could not be prepared. Check the extension host log.');
			}
		},
	);

	const useWorkspaceSkillCommand = vscode.commands.registerCommand(
		'brevity.useWorkspaceSkill',
		async () => {
			const result = await queue(useWorkspaceSkill);
			if (result && result.ok) {
				vscode.window.showInformationMessage(
					result.noWorkspace
						? 'Personal command skill removed. Brevity will install workspace skills when you open a workspace.'
						: result.skillConflict
							? 'Personal command skill removed; an existing workspace skill was left untouched.'
							: 'Brevity now installs its command skill in the workspace. Restart Copilot CLI to load it.',
				);
			} else if (result && result.reason === 'workspace') {
				vscode.window.showWarningMessage('Open a workspace before activating Brevity.');
			} else {
				vscode.window.showErrorMessage('RTK could not be prepared. Check the extension host log.');
			}
		},
	);

	const disableSkillCommand = vscode.commands.registerCommand('brevity.disableSkill', async () => {
		const result = await queue(disableBrevitySkill);
		if (result && result.ok) {
			vscode.window.showInformationMessage(
				'Brevity command skill removed. Run Activate Brevity to install it again.',
			);
		} else {
			vscode.window.showErrorMessage('Could not remove the Brevity command skill.');
		}
	});

	context.subscriptions.push(
		activateCommand,
		installPersonalSkillCommand,
		useWorkspaceSkillCommand,
		disableSkillCommand,
		vscode.workspace.onDidChangeWorkspaceFolders((event) => {
			queue(async () => {
				if (event.removed.length > 0) {
					await removeLegacyHooks(event.removed);
					skillManager.workspaceFolders = event.removed;
					await skillManager.uninstallWorkspace();
				}
				const scope = await getSkillScope();
				if (scope === SKILL_SCOPE.WORKSPACE && event.added.length > 0) {
					await installWorkspaceSkill();
				}
			});
		}),
	);

	queue(initializeSkillScope);
}

async function deactivate() {
	await pendingSetup;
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
