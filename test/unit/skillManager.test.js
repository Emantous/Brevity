const assert = require('node:assert/strict');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
	CopilotSkillManager,
	SKILL_MARKER,
	getRtkCommandPrefixes,
	resolvePersonalSkillDirectory,
} = require('../../src/core/skillManager');

const skillSourcePath = path.join(__dirname, '..', '..', 'skills', 'brevity-command-routing', 'SKILL.md');
const rtkExecutablePath = path.join(os.tmpdir(), 'brevity-managed', 'rtk');

test('personal Copilot skill directory follows COPILOT_HOME or the default user directory', () => {
	assert.equal(
		resolvePersonalSkillDirectory({ COPILOT_HOME: '/custom/copilot' }, '/home/test'),
		path.join('/custom/copilot', 'skills'),
	);
	assert.equal(
		resolvePersonalSkillDirectory({}, '/home/test'),
		path.join('/home/test', '.copilot', 'skills'),
	);
});

test('personal Copilot skill installs idempotently and removes only its own file', async () => {
	const home = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-personal-skill-test-'));
	const personalSkillDirectory = path.join(home, '.copilot', 'skills');
	const targetPath = path.join(personalSkillDirectory, 'brevity-command-routing', 'SKILL.md');
	const manager = new CopilotSkillManager({
		workspaceFolders: [],
		skillSourcePath,
		rtkExecutablePath,
		personalSkillDirectory,
	});

	try {
		assert.deepEqual(await manager.installPersonal(), [{
			path: targetPath,
			installed: true,
			conflict: false,
		}]);
		const installedContent = await fsPromises.readFile(targetPath, 'utf8');
		assert.ok(installedContent.includes(SKILL_MARKER));
		assert.ok(installedContent.includes(`'${rtkExecutablePath}' git log --oneline -5`));
		assert.ok(installedContent.includes(`& '${rtkExecutablePath}' git log --oneline -5`));
		assert.ok(installedContent.includes('retry the exact same RTK command once'));
		assert.ok(installedContent.includes('Do not fall back to the original command after a host permission block'));
		assert.ok(!installedContent.includes('{{RTK_'));

		await manager.installPersonal();
		assert.equal(await fsPromises.readFile(targetPath, 'utf8'), installedContent);

		await fsPromises.writeFile(path.join(personalSkillDirectory, 'my-other-skill.md'), 'keep');
		assert.deepEqual(await manager.uninstallPersonal(), [{
			path: targetPath,
			removed: true,
		}]);
		assert.equal(await fsPromises.readFile(
			path.join(personalSkillDirectory, 'my-other-skill.md'),
			'utf8',
		), 'keep');
	} finally {
		await fsPromises.rm(home, { recursive: true, force: true });
	}
});

test('workspace Copilot skill does not overwrite an existing user skill', async () => {
	const workspace = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-workspace-skill-test-'));
	const targetPath = path.join(
		workspace,
		'.github',
		'skills',
		'brevity-command-routing',
		'SKILL.md',
	);
	const manager = new CopilotSkillManager({
		workspaceFolders: [workspace],
		skillSourcePath,
		rtkExecutablePath,
		personalSkillDirectory: path.join(workspace, '.copilot', 'skills'),
	});

	try {
		await fsPromises.mkdir(path.dirname(targetPath), { recursive: true });
		await fsPromises.writeFile(targetPath, 'user-owned skill');

		assert.deepEqual(await manager.installWorkspace(), [{
			path: targetPath,
			installed: false,
			conflict: true,
		}]);
		assert.equal(await fsPromises.readFile(targetPath, 'utf8'), 'user-owned skill');
		assert.deepEqual(await manager.uninstallWorkspace(), [{
			path: targetPath,
			removed: false,
		}]);
	} finally {
		await fsPromises.rm(workspace, { recursive: true, force: true });
	}
});

test('workspace Copilot skill installs in the documented directory', async () => {
	const workspace = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-workspace-skill-test-'));
	const targetPath = path.join(
		workspace,
		'.github',
		'skills',
		'brevity-command-routing',
		'SKILL.md',
	);
	const manager = new CopilotSkillManager({
		workspaceFolders: [workspace],
		skillSourcePath,
		rtkExecutablePath,
		personalSkillDirectory: path.join(workspace, '.copilot', 'skills'),
	});

	try {
		await manager.installWorkspace();
		const content = await fsPromises.readFile(targetPath, 'utf8');
		assert.ok(content.includes(SKILL_MARKER));
		assert.ok(content.includes(rtkExecutablePath));
		assert.deepEqual(await manager.uninstallWorkspace(), [{
			path: targetPath,
			removed: true,
		}]);
	} finally {
		await fsPromises.rm(workspace, { recursive: true, force: true });
	}
});

test('workspace Copilot skill refuses a symlinked destination', async () => {
	const workspace = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'brevity-skill-symlink-test-'));
	const skillDirectory = path.join(workspace, '.github', 'skills', 'brevity-command-routing');
	const outsideDirectory = path.join(workspace, 'outside-skill');
	const outsideSkillPath = path.join(outsideDirectory, 'SKILL.md');
	const manager = new CopilotSkillManager({
		workspaceFolders: [workspace],
		skillSourcePath,
		rtkExecutablePath,
		personalSkillDirectory: path.join(workspace, '.copilot', 'skills'),
	});

	try {
		await fsPromises.mkdir(path.dirname(skillDirectory), { recursive: true });
		await fsPromises.mkdir(outsideDirectory);
		await fsPromises.writeFile(outsideSkillPath, 'keep');
		await fsPromises.symlink(outsideDirectory, skillDirectory);

		await assert.rejects(() => manager.installWorkspace(), /Refusing symlinked Copilot skill path/);
		assert.equal(await fsPromises.readFile(outsideSkillPath, 'utf8'), 'keep');
	} finally {
		await fsPromises.rm(workspace, { recursive: true, force: true });
	}
});

test('RTK executable paths are quoted for Bash and PowerShell', () => {
	assert.deepEqual(getRtkCommandPrefixes("/tmp/a'b/rtk"), {
		bash: `'/tmp/a'\\''b/rtk'`,
		powershell: `& '/tmp/a''b/rtk'`,
	});
	assert.deepEqual(getRtkCommandPrefixes('C:\\Program Files\\Brevity\\rtk.exe', 'win32'), {
		bash: "'C:/Program Files/Brevity/rtk.exe'",
		powershell: "& 'C:\\Program Files\\Brevity\\rtk.exe'",
	});
});
