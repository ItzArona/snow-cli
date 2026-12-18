import test from 'ava';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
	DEFAULT_MANAGED_BASH_PROFILE,
	DEFAULT_MANAGED_CMD_PROFILE,
	DEFAULT_MANAGED_POWERSHELL_PROFILE,
	ensureAllManagedTerminalProfiles,
	ensureManagedTerminalProfile,
	escapePosixSingleQuoted,
	escapePowerShellSingleQuoted,
	getManagedTerminalProfilesDir,
	resolveTerminalProfile,
	toPosixPathForGitBash,
} from '../utils/config/terminalProfile.js';
import {
	getTerminalProfileMode,
	getTerminalProfilePath,
	writeMergedSettings,
} from '../utils/config/unifiedSettings.js';
import {TerminalCommandService} from '../mcp/bash.js';

function createTempConfigRoot(prefix: string): string {
	const base = path.join(process.cwd(), '.snow', 'temp');
	fs.mkdirSync(base, {recursive: true});
	return fs.mkdtempSync(path.join(base, prefix));
}

test.serial(
	'defaults to managed mode and creates editable UTF-8/Python profile scripts',
	t => {
		const originalConfigDir = process.env['SNOW_CONFIG_DIR'];
		const tempRoot = createTempConfigRoot('terminal-profile-default-');
		const configDir = path.join(tempRoot, '.snow');

		try {
			process.env['SNOW_CONFIG_DIR'] = configDir;

			t.is(getTerminalProfileMode(), 'managed');
			t.is(getTerminalProfilePath(), '');

			const resolvedPs = resolveTerminalProfile(
				'powershell',
				tempRoot,
				'win32',
			);
			t.is(resolvedPs.mode, 'managed');
			t.truthy(resolvedPs.profilePath);
			t.true(fs.existsSync(resolvedPs.profilePath!));
			t.is(
				path.dirname(resolvedPs.profilePath!),
				getManagedTerminalProfilesDir(),
			);
			t.is(resolvedPs.env['PYTHONUTF8'], '1');
			t.is(resolvedPs.env['PYTHONIOENCODING'], 'utf-8:replace');
			t.is(resolvedPs.env['PYTHONLEGACYWINDOWSSTDIO'], '0');
			t.is(resolvedPs.env['PYTHONUNBUFFERED'], '1');

			const psContent = fs.readFileSync(resolvedPs.profilePath!, 'utf-8');
			t.true(psContent.includes('UTF8Encoding'));
			t.true(psContent.includes('PYTHONUTF8'));
			t.true(psContent.includes('core.quotepath'));

			const all = ensureAllManagedTerminalProfiles();
			t.true(fs.existsSync(all.powershell));
			t.true(fs.existsSync(all.bash));
			t.true(fs.existsSync(all.cmd));
			t.is(fs.readFileSync(all.bash, 'utf-8'), DEFAULT_MANAGED_BASH_PROFILE);
			t.is(fs.readFileSync(all.cmd, 'utf-8'), DEFAULT_MANAGED_CMD_PROFILE);

			// User edits to Snow's managed profile must be preserved
			const customMarker = '# user-managed-marker';
			fs.appendFileSync(all.powershell, `\n${customMarker}\n`, 'utf-8');
			ensureManagedTerminalProfile('powershell');
			t.true(fs.readFileSync(all.powershell, 'utf-8').includes(customMarker));
			t.true(DEFAULT_MANAGED_POWERSHELL_PROFILE.includes('chcp.com 65001'));
		} finally {
			if (originalConfigDir === undefined) {
				delete process.env['SNOW_CONFIG_DIR'];
			} else {
				process.env['SNOW_CONFIG_DIR'] = originalConfigDir;
			}
			fs.rmSync(tempRoot, {recursive: true, force: true});
		}
	},
);

test.serial(
	'supports custom, none, and user terminalProfileMode resolution',
	t => {
		const originalConfigDir = process.env['SNOW_CONFIG_DIR'];
		const tempRoot = createTempConfigRoot('terminal-profile-modes-');
		const configDir = path.join(tempRoot, '.snow');
		const customProfile = path.join(tempRoot, 'my-custom-profile.ps1');

		try {
			process.env['SNOW_CONFIG_DIR'] = configDir;
			fs.writeFileSync(
				customProfile,
				"$env:SNOW_CUSTOM_TEST = 'ok'\n",
				'utf-8',
			);

			// custom mode with valid path
			writeMergedSettings({
				terminalProfileMode: 'custom',
				terminalProfilePath: customProfile,
			});
			const resolvedCustom = resolveTerminalProfile(
				'powershell',
				tempRoot,
				'win32',
			);
			t.is(resolvedCustom.mode, 'custom');
			t.is(resolvedCustom.profilePath, customProfile);
			t.is(resolvedCustom.env['PYTHONUTF8'], '1');

			// custom mode with missing path falls back to Snow managed profile
			writeMergedSettings({
				terminalProfileMode: 'custom',
				terminalProfilePath: path.join(tempRoot, 'missing-profile.ps1'),
			});
			const resolvedFallback = resolveTerminalProfile(
				'powershell',
				tempRoot,
				'win32',
			);
			t.is(resolvedFallback.mode, 'custom');
			t.truthy(resolvedFallback.profilePath);
			t.true(resolvedFallback.profilePath!.endsWith('profile.ps1'));

			// none mode: no profile file, still keeps UTF-8 env hygiene
			writeMergedSettings({terminalProfileMode: 'none'});
			const resolvedNone = resolveTerminalProfile('bash', tempRoot, 'linux');
			t.is(resolvedNone.mode, 'none');
			t.is(resolvedNone.profilePath, null);
			t.is(resolvedNone.env['PYTHONUTF8'], '1');
			t.is(resolvedNone.env['LC_ALL'], 'en_US.UTF-8');

			// user mode: allows default user profile without Snow managed script
			writeMergedSettings({terminalProfileMode: 'user'});
			const resolvedUserWin = resolveTerminalProfile(
				'powershell',
				tempRoot,
				'win32',
			);
			t.is(resolvedUserWin.mode, 'user');
			t.is(resolvedUserWin.profilePath, null);
			t.deepEqual(resolvedUserWin.env, {});
		} finally {
			if (originalConfigDir === undefined) {
				delete process.env['SNOW_CONFIG_DIR'];
			} else {
				process.env['SNOW_CONFIG_DIR'] = originalConfigDir;
			}
			fs.rmSync(tempRoot, {recursive: true, force: true});
		}
	},
);

test('path quoting and Git Bash path conversion helpers handle special characters', t => {
	t.is(
		escapePowerShellSingleQuoted("C:\\Users\\O'Neil\\profile.ps1"),
		"'C:\\Users\\O''Neil\\profile.ps1'",
	);
	t.is(
		escapePosixSingleQuoted("/tmp/o'neil/.bashrc"),
		"'/tmp/o'\\''neil/.bashrc'",
	);
	t.is(
		toPosixPathForGitBash('D:\\Users\\测试\\.snow\\terminal\\.bashrc'),
		'/d/Users/测试/.snow/terminal/.bashrc',
	);
});

test.serial(
	'TerminalCommandService executes with isolated managed profile and clean CJK/special-char output',
	async t => {
		const originalConfigDir = process.env['SNOW_CONFIG_DIR'];
		const tempRoot = createTempConfigRoot('terminal-profile-exec-');
		const configDir = path.join(tempRoot, '.snow');

		try {
			process.env['SNOW_CONFIG_DIR'] = configDir;
			writeMergedSettings({
				terminalShell: 'auto',
				terminalProfileMode: 'managed',
				terminalProfilePath: '',
			});

			const service = new TerminalCommandService(tempRoot);
			const psManagedPath = ensureManagedTerminalProfile('powershell');
			fs.appendFileSync(
				psManagedPath,
				"\n$env:SNOW_MANAGED_PROFILE_LOADED = 'yes'\n",
				'utf-8',
			);

			if (os.platform() === 'win32') {
				const result = await service.executeCommand(
					'Write-Output "中文测试—特殊字符✓★|$env:SNOW_MANAGED_PROFILE_LOADED|$env:PYTHONUTF8|$env:PYTHONIOENCODING"',
					15000,
				);
				t.is(result.exitCode, 0, result.stderr);
				t.true(result.stdout.includes('中文测试—特殊字符✓★'));
				t.true(result.stdout.includes('|yes|1|utf-8:replace'));

				// Verify CMD managed profile handles quoted commands without breaking args
				writeMergedSettings({
					terminalShell: 'cmd',
					terminalProfileMode: 'managed',
				});
				const cmdResult = await service.executeCommand(
					'echo CMD_OK %PYTHONUTF8% %PYTHONIOENCODING%',
					15000,
				);
				t.is(cmdResult.exitCode, 0, cmdResult.stderr);
				t.true(cmdResult.stdout.includes('CMD_OK 1 utf-8:replace'));

				// Verify Git Bash managed .bashrc (if Git Bash is available)
				writeMergedSettings({
					terminalShell: 'git-bash',
					terminalProfileMode: 'managed',
				});
				const bashManagedPath = ensureManagedTerminalProfile('bash');
				fs.appendFileSync(
					bashManagedPath,
					"\nexport SNOW_BASH_MANAGED='yes'\n",
					'utf-8',
				);
				const bashResult = await service.executeCommand(
					`printf '%s|%s|%s' '中文Bash—✓★' "$SNOW_BASH_MANAGED" "$PYTHONUTF8"`,
					15000,
				);
				t.is(bashResult.exitCode, 0, bashResult.stderr);
				t.true(bashResult.stdout.includes('中文Bash—✓★|yes|1'));
			} else {
				const bashManagedPath = ensureManagedTerminalProfile('bash');
				fs.appendFileSync(
					bashManagedPath,
					"\nexport SNOW_MANAGED_PROFILE_LOADED='yes'\n",
					'utf-8',
				);
				const result = await service.executeCommand(
					'printf "%s|%s|%s|%s" "中文测试—特殊字符✓★" "$SNOW_MANAGED_PROFILE_LOADED" "$PYTHONUTF8" "$PYTHONIOENCODING"',
					15000,
				);
				t.is(result.exitCode, 0, result.stderr);
				t.true(result.stdout.includes('中文测试—特殊字符✓★'));
				t.true(result.stdout.includes('|yes|1|utf-8:replace'));
			}
		} finally {
			if (originalConfigDir === undefined) {
				delete process.env['SNOW_CONFIG_DIR'];
			} else {
				process.env['SNOW_CONFIG_DIR'] = originalConfigDir;
			}
			fs.rmSync(tempRoot, {recursive: true, force: true});
		}
	},
);
