import fs from 'node:fs';
import path from 'node:path';
import {getGlobalSnowDir} from '../core/snowContext.js';
import {logger} from '../core/logger.js';
import {
	getTerminalProfileMode,
	getTerminalProfilePath,
	type TerminalProfileMode,
} from './unifiedSettings.js';

const log = logger.child('config:terminalProfile');

export type TerminalProfileShellKind = 'powershell' | 'bash' | 'cmd';

export interface ResolvedTerminalProfile {
	mode: TerminalProfileMode;
	shellKind: TerminalProfileShellKind;
	profilePath: string | null;
	env: Record<string, string>;
}

const MANAGED_PROFILE_FILENAMES: Record<TerminalProfileShellKind, string> = {
	powershell: 'profile.ps1',
	bash: '.bashrc',
	cmd: 'profile.cmd',
};

/**
 * Default managed PowerShell profile loaded by Snow CLI terminal executions
 * (when terminalProfileMode is 'managed').
 *
 * Isolates from the user's potentially themed/slow $PROFILE while guaranteeing
 * UTF-8 / CJK / special-character / Python / Git / Node encoding hygiene.
 */
export const DEFAULT_MANAGED_POWERSHELL_PROFILE = `# Snow CLI Managed PowerShell Profile (auto-generated, editable)
# Isolates agent terminal sessions from customized user prompts/themes and
# enforces UTF-8 / CJK / special-character / Python / Git encoding hygiene.

try {
	$__snowUtf8NoBom = [System.Text.UTF8Encoding]::new($false)
	$OutputEncoding = $__snowUtf8NoBom
	[Console]::InputEncoding = $__snowUtf8NoBom
	[Console]::OutputEncoding = $__snowUtf8NoBom
	if ($PSDefaultParameterValues -is [hashtable]) {
		$PSDefaultParameterValues['*:Encoding'] = 'utf8'
		$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'
		$PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'
		$PSDefaultParameterValues['Add-Content:Encoding'] = 'utf8'
		$PSDefaultParameterValues['Export-Csv:Encoding'] = 'utf8'
	}
	try {
		[void](& chcp.com 65001 2>$null)
	} catch {}
} catch {}

# Disable ANSI/style noise that breaks machine parsing in PowerShell 7+
try {
	if (Get-Variable -Name PSStyle -ErrorAction SilentlyContinue) {
		$PSStyle.OutputRendering = 'PlainText'
	}
} catch {}

# Clean, deterministic prompt (no starship/oh-my-posh/git-status overhead)
function global:prompt { 'PS> ' }

# Encoding & tool hygiene for Python / Node / Git / Ripgrep / Pagers
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8:replace'
$env:PYTHONLEGACYWINDOWSSTDIO = '0'
$env:PYTHONUNBUFFERED = '1'
$env:LC_ALL = 'C.UTF-8'
$env:LANG = 'C.UTF-8'
$env:LESSCHARSET = 'utf-8'
$env:PAGER = 'cat'
$env:GIT_PAGER = 'cat'
$env:GIT_TERMINAL_PROMPT = '0'
if (-not $env:GIT_CONFIG_COUNT) {
	$env:GIT_CONFIG_COUNT = '1'
	$env:GIT_CONFIG_KEY_0 = 'core.quotepath'
	$env:GIT_CONFIG_VALUE_0 = 'false'
}
$env:NO_COLOR = '1'
$env:CLICOLOR = '0'
$env:FORCE_COLOR = '0'
$env:TERM = 'dumb'
`;

/**
 * Default managed Bash / POSIX .bashrc loaded by Snow CLI terminal executions
 * (when terminalProfileMode is 'managed').
 */
export const DEFAULT_MANAGED_BASH_PROFILE = `# Snow CLI Managed .bashrc (auto-generated, editable)
# Isolates agent terminal sessions from user-customized ~/.bashrc / prompts and
# enforces UTF-8 / CJK / special-character / Python / Git encoding hygiene.

# Prefer a valid UTF-8 locale (C.UTF-8 -> en_US.UTF-8 -> zh_CN.UTF-8)
__snow_pick_utf8_locale() {
	if command -v locale >/dev/null 2>&1; then
		for loc in C.UTF-8 C.utf8 en_US.UTF-8 en_US.utf8 zh_CN.UTF-8 zh_CN.utf8; do
			if locale -a 2>/dev/null | grep -Fxiq "$loc"; then
				printf '%s' "$loc"
				return 0
			fi
		done
	fi
	printf '%s' 'en_US.UTF-8'
}

__SNOW_LOCALE="$(__snow_pick_utf8_locale)"
export LANG="$__SNOW_LOCALE"
export LC_ALL="$__SNOW_LOCALE"
export LC_CTYPE="$__SNOW_LOCALE"
export LANGUAGE="en_US:en"

# Python UTF-8 & unbuffered I/O (prevents GBK/ASCII UnicodeEncodeError on CJK/emoji)
export PYTHONUTF8=1
export PYTHONIOENCODING="utf-8:replace"
export PYTHONLEGACYWINDOWSSTDIO=0
export PYTHONUNBUFFERED=1

# Git / Pager / Special-character & non-interactive hygiene
export LESSCHARSET="utf-8"
export PAGER="cat"
export GIT_PAGER="cat"
export GIT_TERMINAL_PROMPT=0
if [ -z "\${GIT_CONFIG_COUNT:-}" ]; then
	export GIT_CONFIG_COUNT=1
	export GIT_CONFIG_KEY_0="core.quotepath"
	export GIT_CONFIG_VALUE_0="false"
fi

# Disable decorative ANSI escape sequences & interactive themes
export NO_COLOR=1
export CLICOLOR=0
export FORCE_COLOR=0
export TERM="dumb"
export PS1="$ "
export PROMPT_COMMAND=""

# Windows Git Bash / MSYS2 specific encoding & path conversion safety
case "$(uname -s 2>/dev/null || true)" in
	MINGW*|MSYS*|CYGWIN*)
		export MSYS="winsymlinks:nativestrict"
		export MSYS2_ARG_CONV_EXCL=""
		if command -v chcp.com >/dev/null 2>&1; then
			chcp.com 65001 >/dev/null 2>&1 || true
		fi
		;;
esac
`;

/**
 * Default managed CMD initialization script loaded by Snow CLI terminal executions
 * (when terminalProfileMode is 'managed').
 */
export const DEFAULT_MANAGED_CMD_PROFILE = `@echo off
REM Snow CLI Managed CMD Profile (auto-generated, editable)
REM Enforces UTF-8 code page and Python/Git encoding hygiene without user AutoRun noise.
chcp 65001 >nul 2>&1
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8:replace"
set "PYTHONLEGACYWINDOWSSTDIO=0"
set "PYTHONUNBUFFERED=1"
set "LANG=C.UTF-8"
set "LC_ALL=C.UTF-8"
set "LESSCHARSET=utf-8"
set "PAGER=cat"
set "GIT_PAGER=cat"
set "GIT_TERMINAL_PROMPT=0"
if not defined GIT_CONFIG_COUNT (
	set "GIT_CONFIG_COUNT=1"
	set "GIT_CONFIG_KEY_0=core.quotepath"
	set "GIT_CONFIG_VALUE_0=false"
)
set "NO_COLOR=1"
set "CLICOLOR=0"
set "FORCE_COLOR=0"
set "TERM=dumb"
`;

/**
 * Base UTF-8 / CJK / Python / Git environment variables injected by Snow CLI
 * when terminalProfileMode is 'managed' (and as non-destructive defaults for 'custom').
 */
export function buildManagedEncodingEnv(
	platform: NodeJS.Platform = process.platform,
): Record<string, string> {
	const locale = platform === 'win32' ? 'C.UTF-8' : 'en_US.UTF-8';
	return {
		PYTHONUTF8: '1',
		PYTHONIOENCODING: 'utf-8:replace',
		PYTHONLEGACYWINDOWSSTDIO: '0',
		PYTHONUNBUFFERED: '1',
		LANG: locale,
		LC_ALL: locale,
		LC_CTYPE: locale,
		LESSCHARSET: 'utf-8',
		PAGER: 'cat',
		GIT_PAGER: 'cat',
		GIT_TERMINAL_PROMPT: '0',
		NO_COLOR: '1',
		CLICOLOR: '0',
		FORCE_COLOR: '0',
		TERM: 'dumb',
	};
}

export function getManagedTerminalProfilesDir(): string {
	const override = process.env['SNOW_CONFIG_DIR']?.trim();
	const baseDir = override ? override : getGlobalSnowDir().native;
	return path.join(baseDir, 'terminal');
}

export function getDefaultManagedProfilePath(
	shellKind: TerminalProfileShellKind,
): string {
	return path.join(
		getManagedTerminalProfilesDir(),
		MANAGED_PROFILE_FILENAMES[shellKind],
	);
}

export function getDefaultManagedProfileContent(
	shellKind: TerminalProfileShellKind,
): string {
	switch (shellKind) {
		case 'powershell':
			return DEFAULT_MANAGED_POWERSHELL_PROFILE;
		case 'bash':
			return DEFAULT_MANAGED_BASH_PROFILE;
		case 'cmd':
			return DEFAULT_MANAGED_CMD_PROFILE;
	}
}

/**
 * Ensure the Snow-managed terminal profile file exists on disk.
 * Never overwrites an existing file so users can freely customize it.
 */
export function ensureManagedTerminalProfile(
	shellKind: TerminalProfileShellKind,
): string {
	const targetPath = getDefaultManagedProfilePath(shellKind);
	try {
		if (!fs.existsSync(targetPath)) {
			fs.mkdirSync(path.dirname(targetPath), {recursive: true});
			fs.writeFileSync(
				targetPath,
				getDefaultManagedProfileContent(shellKind),
				'utf-8',
			);
		}
	} catch (error) {
		log.debug('Failed to ensure managed terminal profile file', {
			shellKind,
			targetPath,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return targetPath;
}

/**
 * Ensure all Snow-managed terminal profile files exist (useful for status/UI hints).
 */
export function ensureAllManagedTerminalProfiles(): Record<
	TerminalProfileShellKind,
	string
> {
	return {
		powershell: ensureManagedTerminalProfile('powershell'),
		bash: ensureManagedTerminalProfile('bash'),
		cmd: ensureManagedTerminalProfile('cmd'),
	};
}

/**
 * Resolve how Snow CLI should initialize the terminal profile for a given shell kind.
 *
 * Modes:
 * - 'managed' (default): Never loads the user's shell profile. Auto-creates and loads
 *   Snow's editable profile under ~/.snow/terminal/{profile.ps1,.bashrc,profile.cmd}
 *   plus UTF-8/CJK/Python/Git environment variables.
 * - 'custom': Never loads the user's shell profile. Loads the configured custom path
 *   (or falls back to Snow's managed profile if unset/missing) plus UTF-8 env defaults.
 * - 'none': Pure clean shell with no profile file loaded, still keeping UTF-8 env vars.
 * - 'user': Opt-in to allow the shell's default user profile (~/.bashrc, $PROFILE, etc.).
 */
export function resolveTerminalProfile(
	shellKind: TerminalProfileShellKind,
	workingDirectory?: string,
	platform: NodeJS.Platform = process.platform,
): ResolvedTerminalProfile {
	const mode = getTerminalProfileMode(workingDirectory);

	if (mode === 'user') {
		return {
			mode,
			shellKind,
			profilePath: null,
			env:
				platform !== 'win32'
					? {LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8'}
					: {},
		};
	}

	const env = buildManagedEncodingEnv(platform);

	if (mode === 'none') {
		return {
			mode,
			shellKind,
			profilePath: null,
			env,
		};
	}

	if (mode === 'custom') {
		const configuredPath = getTerminalProfilePath(workingDirectory).trim();
		if (configuredPath) {
			const expandedPath = configuredPath.startsWith('~/')
				? path.join(
						process.env['HOME'] || process.env['USERPROFILE'] || '',
						configuredPath.slice(2),
				  )
				: path.isAbsolute(configuredPath)
				? configuredPath
				: path.resolve(workingDirectory || process.cwd(), configuredPath);
			if (fs.existsSync(expandedPath)) {
				return {
					mode,
					shellKind,
					profilePath: expandedPath,
					env,
				};
			}
			log.warn(
				'Custom terminal profile path not found, falling back to Snow managed profile',
				{configuredPath, expandedPath, shellKind},
			);
		}
	}

	const managedPath = ensureManagedTerminalProfile(shellKind);
	return {
		mode,
		shellKind,
		profilePath: fs.existsSync(managedPath) ? managedPath : null,
		env,
	};
}

/**
 * Escape a file path for single-quoted PowerShell literal strings.
 */
export function escapePowerShellSingleQuoted(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Escape a file path for single-quoted POSIX / Bash literal strings.
 */
export function escapePosixSingleQuoted(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Convert a Windows path to a POSIX-friendly path for Git Bash / MSYS2.
 */
export function toPosixPathForGitBash(filePath: string): string {
	const normalized = filePath.replace(/\\/g, '/');
	const driveMatch = /^([A-Za-z]):\/(.*)$/.exec(normalized);
	if (driveMatch) {
		return `/${driveMatch[1]!.toLowerCase()}/${driveMatch[2]}`;
	}
	return normalized;
}
