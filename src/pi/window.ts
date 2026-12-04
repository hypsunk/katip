import { spawn } from "node:child_process";

// Windows Terminal hosts the console in a ConPTY PseudoConsoleWindow (which can
// still carry WS_VISIBLE, making IsWindowVisible return true for a 0x0 proxy)
// and ignores XTWINOPS resize escape sequences. Resolve the real host window:
//   1. FreeConsole + AttachConsole(ATTACH_PARENT_PROCESS) recovers the parent's
//      console HWND; accept it directly only when its class is ConsoleWindowClass.
//   2. For PseudoConsoleWindow, follow GA_ROOTOWNER / GW_OWNER to the owning
//      host window (works across Windows 11 DefTerm COM -Embedding launches).
//   3. Walk parent PIDs from the console owner and Node PID past OpenConsole/conhost.
//   4. Match the foreground console-host window (or its GA_ROOTOWNER).
//   5. When genuinely hosted by Windows Terminal (WT_SESSION, WindowsTerminal
//      OpenConsole path, or non-IDE PseudoConsoleWindow), maximize the single
//      visible Windows Terminal window even if focus moved during startup.
// KATIP_WINDOW_DEBUG=/path/to/log appends what was found and what was done.
const MAXIMIZE_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$log = $env:KATIP_WINDOW_DEBUG
function Note($message) {
  if ($log) { Add-Content -LiteralPath $log -Value $message -Encoding UTF8 }
}
try {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class KatipWindow {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)]
  public struct PBI {
    public IntPtr R1; public IntPtr Peb; public IntPtr R2; public IntPtr R3;
    public IntPtr Pid; public IntPtr ParentPid;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  public struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT rect);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr hMon, ref MONITORINFO mi);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int max);
  [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
  [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PBI pbi, int len, out int ret);
  public static List<IntPtr> TopLevel() {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }
  public static int ParentOf(int pid) {
    var pbi = new PBI();
    int ret;
    using (var proc = System.Diagnostics.Process.GetProcessById(pid)) {
      NtQueryInformationProcess(proc.Handle, 0, ref pbi, Marshal.SizeOf(typeof(PBI)), out ret);
    }
    return pbi.ParentPid.ToInt32();
  }
  public static uint OwnerOf(IntPtr h) {
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    return pid;
  }
  public static string ClassOf(IntPtr h) {
    var sb = new StringBuilder(128);
    return GetClassName(h, sb, sb.Capacity) > 0 ? sb.ToString() : string.Empty;
  }
  public static bool HasArea(IntPtr h) {
    RECT wr;
    return GetWindowRect(h, out wr) && (wr.Right - wr.Left) > 0 && (wr.Bottom - wr.Top) > 0;
  }
  public static bool IsFullMonitor(IntPtr h) {
    RECT wr;
    if (!GetWindowRect(h, out wr)) return false;
    IntPtr mon = MonitorFromWindow(h, 2);
    if (mon == IntPtr.Zero) return false;
    var mi = new MONITORINFO();
    mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
    if (!GetMonitorInfo(mon, ref mi)) return false;
    return wr.Left <= mi.rcMonitor.Left && wr.Top <= mi.rcMonitor.Top
      && wr.Right >= mi.rcMonitor.Right && wr.Bottom >= mi.rcMonitor.Bottom;
  }
}
'@
} catch {
  Note "compile failed: $($_.Exception.Message)"
  exit 10
}

$consoleHosts = @('WindowsTerminal','WindowsTerminalPreview','OpenConsole','conhost','mintty','wezterm-gui','alacritty','ConEmu64','ConEmu')
$wtHosts = @('WindowsTerminal','WindowsTerminalPreview')
$hostClasses = @('CASCADIA_HOSTING_WINDOW_CLASS','ConsoleWindowClass','mintty','org.wezfurlong.wezterm','VirtualConsoleClass')
$ideHosts = @('Code','Code - Insiders','Antigravity','Cursor','Windsurf','devenv','idea64','pycharm64','webstorm64','rider64','clion64','goland64','sublime_text','zed','fleet')
$ideTermPrograms = @('vscode','cursor','Antigravity','JetBrains')
function ProcessNameOf($id) {
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p) { return $p.ProcessName }
  return ''
}
function ProcessPathOf($id) {
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p) {
    try { return [string]$p.Path } catch { return '' }
  }
  return ''
}
$foreground = [KatipWindow]::GetForegroundWindow()
$fgRoot = if ($foreground -ne [IntPtr]::Zero) { [KatipWindow]::GetAncestor($foreground, 3) } else { [IntPtr]::Zero }
$visibleTop = @()
foreach ($h in [KatipWindow]::TopLevel()) {
  if ([KatipWindow]::IsWindowVisible($h)) { $visibleTop += $h }
}
function IsRealHostWindow($h, $ownerPid) {
  if ($h -eq [IntPtr]::Zero -or -not [KatipWindow]::IsWindowVisible($h)) { return $false }
  $cls = [KatipWindow]::ClassOf($h)
  if ($cls -eq 'PseudoConsoleWindow') { return $false }
  if ($hostClasses -contains $cls) { return $true }
  $p = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
  return [bool]($p -and $p.MainWindowHandle -eq $h -and [KatipWindow]::HasArea($h))
}
function VisibleWindowOf($id) {
  if ($foreground -ne [IntPtr]::Zero -and [KatipWindow]::OwnerOf($foreground) -eq $id -and (IsRealHostWindow $foreground $id)) {
    return $foreground
  }
  if ($fgRoot -ne [IntPtr]::Zero -and $fgRoot -ne $foreground -and [KatipWindow]::OwnerOf($fgRoot) -eq $id -and (IsRealHostWindow $fgRoot $id)) {
    return $fgRoot
  }
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero -and (IsRealHostWindow $p.MainWindowHandle $id)) {
    return $p.MainWindowHandle
  }
  foreach ($h in $visibleTop) {
    if ([KatipWindow]::OwnerOf($h) -eq $id -and (IsRealHostWindow $h $id)) { return $h }
  }
  return [IntPtr]::Zero
}
function FindHostInChain($startPid) {
  $chain = [int]$startPid
  for ($i = 0; $i -lt 10 -and $chain -gt 0; $i++) {
    $name = ProcessNameOf $chain
    if ($consoleHosts -contains $name) {
      $window = VisibleWindowOf $chain
      if ($window -ne [IntPtr]::Zero) { return @($window, "conpty:$name") }
    }
    $next = 0
    try { $next = [KatipWindow]::ParentOf($chain) } catch { break }
    if ($next -le 0 -or $next -eq $chain) { break }
    $chain = $next
  }
  return @([IntPtr]::Zero, '')
}
function HasIdeAncestor($startPid) {
  $chain = [int]$startPid
  for ($i = 0; $i -lt 12 -and $chain -gt 0; $i++) {
    $name = ProcessNameOf $chain
    if ($ideHosts -contains $name) { return $true }
    $next = 0
    try { $next = [KatipWindow]::ParentOf($chain) } catch { break }
    if ($next -le 0 -or $next -eq $chain) { break }
    $chain = $next
  }
  return $false
}

# 1. Detach from CREATE_NO_WINDOW's windowless console, then attach to parent's console.
# In PowerShell 5.1, 0xFFFFFFFF parses as signed -1 and fails UInt32 binding; use [uint32]::MaxValue.
[uint32]$parentPid = 0
[void][uint32]::TryParse($env:KATIP_PARENT_PID, [ref]$parentPid)
[void][KatipWindow]::FreeConsole()
$attached = [KatipWindow]::AttachConsole([uint32]::MaxValue)
if (-not $attached -and $parentPid -gt 0) {
  $attached = [KatipWindow]::AttachConsole($parentPid)
}
$console = [KatipWindow]::GetConsoleWindow()
$consoleCls = if ($console -ne [IntPtr]::Zero) { [KatipWindow]::ClassOf($console) } else { '' }
$consoleOwner = if ($console -ne [IntPtr]::Zero) { [KatipWindow]::OwnerOf($console) } else { [uint32]0 }
$consoleOwnerPath = if ($consoleOwner -gt 0) { ProcessPathOf $consoleOwner } else { '' }
$target = [IntPtr]::Zero
$reason = 'none'

if ($console -ne [IntPtr]::Zero -and $consoleCls -eq 'ConsoleWindowClass' -and [KatipWindow]::IsWindowVisible($console)) {
  $target = $console
  $reason = 'console'
}

# 2. PseudoConsoleWindow: follow window owner chain to the hosting terminal frame.
if ($target -eq [IntPtr]::Zero -and $console -ne [IntPtr]::Zero) {
  foreach ($cand in @([KatipWindow]::GetAncestor($console, 3), [KatipWindow]::GetWindow($console, 4))) {
    if ($cand -eq [IntPtr]::Zero -or $cand -eq $console) { continue }
    $cOwner = [KatipWindow]::OwnerOf($cand)
    $cName = ProcessNameOf $cOwner
    if ($consoleHosts -contains $cName -and (IsRealHostWindow $cand $cOwner)) {
      $target = $cand
      $reason = "owner:$cName"
      break
    }
  }
}

# 3. Hidden ConPTY console: climb past OpenConsole/conhost to the visible host window.
if ($target -eq [IntPtr]::Zero -and $consoleOwner -gt 0) {
  $found = FindHostInChain $consoleOwner
  if ($found[0] -ne [IntPtr]::Zero) { $target = $found[0]; $reason = $found[1] }
}
if ($target -eq [IntPtr]::Zero -and $parentPid -gt 0) {
  $found = FindHostInChain $parentPid
  if ($found[0] -ne [IntPtr]::Zero) { $target = $found[0]; $reason = $found[1] }
}

# 4. The foreground console-host window, i.e. the terminal the user typed in.
$consoleHostWindows = @()
$wtWindows = @()
if ($target -eq [IntPtr]::Zero) {
  foreach ($h in $visibleTop) {
    $owner = [KatipWindow]::OwnerOf($h)
    $name = ProcessNameOf $owner
    if ($consoleHosts -notcontains $name) { continue }
    if (-not (IsRealHostWindow $h $owner)) { continue }
    $consoleHostWindows += $h
    if ($wtHosts -contains $name) { $wtWindows += $h }
    if ($h -eq $foreground -or ($fgRoot -ne [IntPtr]::Zero -and $h -eq $fgRoot)) {
      $target = $h
      $reason = "foreground:$name"
    }
  }
}

# 5. Windows Terminal fallback (covers DefTerm COM -Embedding where WT_SESSION is unset).
$isIde = [bool]($env:VSCODE_PID -or $env:VSCODE_IPC_HOOK_CLI -or $env:CURSOR_TRACE_ID -or $env:JETBRAINS_IDE -or $env:ANTIGRAVITY_AGENTAPI_EXE -or ($env:TERM_PROGRAM -and ($ideTermPrograms -contains $env:TERM_PROGRAM)))
if (-not $isIde -and $parentPid -gt 0) {
  $isIde = HasIdeAncestor $parentPid
}
$isWtHosted = [bool]$env:WT_SESSION -or ($consoleOwnerPath -match 'Microsoft\.WindowsTerminal') -or (-not $isIde -and $consoleCls -eq 'PseudoConsoleWindow')
if ($target -eq [IntPtr]::Zero -and -not $isIde -and $isWtHosted -and $wtWindows.Count -eq 1) {
  $target = $wtWindows[0]
  $reason = 'wt-single'
}

[void][KatipWindow]::FreeConsole()
if ($target -eq [IntPtr]::Zero) {
  Note "no target (attached=$attached console=$console cls=$consoleCls own=$consoleOwner wtHosted=$isWtHosted isIde=$isIde hostWindows=$($consoleHostWindows.Count) wtWindows=$($wtWindows.Count))"
  exit 10
}
if ([KatipWindow]::IsZoomed($target) -or [KatipWindow]::IsFullMonitor($target)) {
  Note "already maximized ($reason)"
  exit 10
}
[void][KatipWindow]::ShowWindow($target, 3)
if (-not [KatipWindow]::IsZoomed($target)) {
  Start-Sleep -Milliseconds 30
  if (-not [KatipWindow]::IsZoomed($target)) {
    [void][KatipWindow]::PostMessage($target, 0x0112, [IntPtr]0xF030, [IntPtr]::Zero)
  }
}
Note "maximize via $reason cls=$([KatipWindow]::ClassOf($target)) zoomed=$([KatipWindow]::IsZoomed($target))"
exit 0
`;

type RefreshableStdout = Pick<NodeJS.WriteStream, "columns" | "rows"> & {
	_refreshSize?: () => void;
};

/**
 * Queries the live OS console dimensions via Node's internal libuv tty helper.
 * On Windows, `process.stdout.columns`/`rows` are cached at WriteStream creation
 * and only update on SIGWINCH while stdin is actively reading; before the splash
 * or TUI resumes stdin, polling without `_refreshSize()` sees stale dimensions
 * for the entire resize timeout.
 */
export function refreshStdoutSize(stdout: RefreshableStdout = process.stdout): void {
	try {
		stdout._refreshSize?.();
	} catch {
		// Ignore when stdout is not a real TTY or has already closed.
	}
}

export async function waitForResize(
	before: string,
	timeoutMs: number,
	stdout: RefreshableStdout = process.stdout,
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		refreshStdoutSize(stdout);
		if (`${stdout.columns}x${stdout.rows}` !== before) return true;
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
	}
	refreshStdoutSize(stdout);
	return `${stdout.columns}x${stdout.rows}` !== before;
}

const IDE_TERM_PROGRAMS = new Set(["vscode", "cursor", "antigravity", "jetbrains"]);

/**
 * Matches the IDE environment checks in the PowerShell script so IDE-hosted
 * terminals skip spawning powershell.exe (~260ms) completely.
 */
export function isIdeTerminalEnv(env: NodeJS.ProcessEnv = process.env): boolean {
	if (
		env.VSCODE_PID ||
		env.VSCODE_IPC_HOOK_CLI ||
		env.CURSOR_TRACE_ID ||
		env.JETBRAINS_IDE ||
		env.ANTIGRAVITY_AGENTAPI_EXE
	) {
		return true;
	}
	const termProgram = env.TERM_PROGRAM?.trim().toLowerCase();
	return Boolean(termProgram && IDE_TERM_PROGRAMS.has(termProgram));
}

// Runs before the TUI so it renders at the final size.
export async function maximizeTerminalWindow(): Promise<void> {
	if (process.platform !== "win32") return;
	// IDE integrated terminals cannot be maximized as standalone console hosts;
	// skip spawning PowerShell unless genuinely inside Windows Terminal.
	if (isIdeTerminalEnv(process.env) && !process.env.WT_SESSION) return;
	refreshStdoutSize();
	const sizeBefore = `${process.stdout.columns}x${process.stdout.rows}`;
	const child = spawn(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
			"-EncodedCommand",
			Buffer.from(MAXIMIZE_SCRIPT, "utf16le").toString("base64"),
		],
		{
			stdio: "ignore",
			windowsHide: true,
			env: { ...process.env, KATIP_PARENT_PID: String(process.pid) },
		},
	);
	const timeoutMs = process.stdout.isTTY ? 4_000 : 2_000;
	const exitCode = await new Promise<number | null>((resolvePromise) => {
		const timer = setTimeout(() => {
			child.kill();
			resolvePromise(null);
		}, timeoutMs);
		child.on("error", () => {
			clearTimeout(timer);
			resolvePromise(null);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			resolvePromise(code);
		});
	});
	// Only wait for async resize when ShowWindow/PostMessage was actually issued (exit 0).
	if (process.stdout.columns !== undefined && exitCode === 0) {
		await waitForResize(sizeBefore, 600);
	} else {
		refreshStdoutSize();
	}
}
