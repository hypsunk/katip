import { spawn } from "node:child_process";

// Windows Terminal hosts the console in a hidden ConPTY pseudo window, so
// GetConsoleWindow does not return the visible terminal and Windows Terminal
// ignores the resize escape sequences. The target window is resolved without
// relying on which window has focus, because the user may click away before the
// launcher runs:
//   1. AttachConsole(-1) recovers the parent's console window. This is the
//      legacy console path (baslat.bat, npm start, a shortcut): the child is
//      spawned without a console of its own, so without attaching it sees none.
//   2. A hidden console window means a ConPTY host: its owner process is the
//      console server, and the console host above it owns the visible window.
//   3. A foreground console-host window is the terminal the user typed in.
//   4. Exactly one visible console-host window is unambiguous.
// Anything else is left alone, so a launch from an IDE task or a background
// process cannot grab an unrelated window.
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
public static class KatipWindow {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)]
  public struct PBI {
    public IntPtr R1; public IntPtr Peb; public IntPtr R2; public IntPtr R3;
    public IntPtr Pid; public IntPtr ParentPid;
  }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder sb, int max);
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
    var sb = new System.Text.StringBuilder(128);
    return GetClassName(h, sb, sb.Capacity) > 0 ? sb.ToString() : string.Empty;
  }
}
'@
} catch {
  Note "compile failed: $($_.Exception.Message)"
  exit 0
}

$consoleHosts = @('WindowsTerminal','WindowsTerminalPreview','OpenConsole','conhost')
$wtHosts = @('WindowsTerminal','WindowsTerminalPreview')
$hostClasses = @('CASCADIA_HOSTING_WINDOW_CLASS','ConsoleWindowClass')
function ProcessNameOf($id) {
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p) { return $p.ProcessName }
  return ''
}
$foreground = [KatipWindow]::GetForegroundWindow()
$visibleTop = @()
foreach ($h in [KatipWindow]::TopLevel()) {
  if ([KatipWindow]::IsWindowVisible($h)) { $visibleTop += $h }
}
function IsHostWindow($h, $ownerPid) {
  if ($hostClasses -contains ([KatipWindow]::ClassOf($h))) { return $true }
  $p = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
  return [bool]($p -and $p.MainWindowHandle -eq $h)
}
function VisibleWindowOf($id) {
  if ($foreground -ne [IntPtr]::Zero -and [KatipWindow]::IsWindowVisible($foreground) -and [KatipWindow]::OwnerOf($foreground) -eq $id -and (IsHostWindow $foreground $id)) {
    return $foreground
  }
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero -and [KatipWindow]::IsWindowVisible($p.MainWindowHandle)) {
    return $p.MainWindowHandle
  }
  foreach ($h in $visibleTop) {
    if ([KatipWindow]::OwnerOf($h) -eq $id -and ($hostClasses -contains ([KatipWindow]::ClassOf($h)))) { return $h }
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
$target = [IntPtr]::Zero
$reason = 'none'

if ($console -ne [IntPtr]::Zero -and [KatipWindow]::IsWindowVisible($console)) {
  $target = $console
  $reason = 'console'
}

# 2. Hidden ConPTY console: climb past OpenConsole/conhost to the visible host window.
if ($target -eq [IntPtr]::Zero -and $console -ne [IntPtr]::Zero) {
  $found = FindHostInChain ([KatipWindow]::OwnerOf($console))
  if ($found[0] -ne [IntPtr]::Zero) { $target = $found[0]; $reason = $found[1] }
}
if ($target -eq [IntPtr]::Zero -and $parentPid -gt 0) {
  $found = FindHostInChain $parentPid
  if ($found[0] -ne [IntPtr]::Zero) { $target = $found[0]; $reason = $found[1] }
}

# 3. The foreground console-host window, i.e. the terminal the user typed in.
$consoleHostWindows = @()
$wtWindows = @()
if ($target -eq [IntPtr]::Zero) {
  foreach ($h in $visibleTop) {
    $owner = [KatipWindow]::OwnerOf($h)
    $name = ProcessNameOf $owner
    if ($consoleHosts -notcontains $name) { continue }
    if (-not (IsHostWindow $h $owner)) { continue }
    $consoleHostWindows += $h
    if ($wtHosts -contains $name) { $wtWindows += $h }
    if ($h -eq $foreground) { $target = $h; $reason = "foreground:$name" }
  }
}

# 4. Under Windows Terminal (WT_SESSION set), a single visible WT window is unambiguous.
if ($target -eq [IntPtr]::Zero -and $env:WT_SESSION -and $wtWindows.Count -eq 1) {
  $target = $wtWindows[0]
  $reason = 'wt-single'
}

[void][KatipWindow]::FreeConsole()
if ($target -eq [IntPtr]::Zero) {
  Note "no target (attached=$attached console=$console hostWindows=$($consoleHostWindows.Count))"
  exit 0
}
if ([KatipWindow]::IsZoomed($target)) {
  Note "already maximized ($reason)"
  exit 0
}
[void][KatipWindow]::ShowWindow($target, 3)
Note "maximize via $reason zoomed=$([KatipWindow]::IsZoomed($target))"
`;

/**
 * Waits until the terminal reports a new size, so the caller can paint the first
 * frame at the final dimensions instead of the stale ones.
 */
async function waitForResize(before: string, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (`${process.stdout.columns}x${process.stdout.rows}` !== before) return;
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
	}
}

// Runs before the TUI so it renders at the final size.
export async function maximizeTerminalWindow(): Promise<void> {
	if (process.platform !== "win32") return;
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
	await new Promise<void>((resolvePromise) => {
		const timer = setTimeout(() => {
			child.kill();
			resolvePromise();
		}, 3_000);
		child.on("error", () => {
			clearTimeout(timer);
			resolvePromise();
		});
		child.on("exit", () => {
			clearTimeout(timer);
			resolvePromise();
		});
	});
	// Windows Terminal applies the resize asynchronously; reading the size now
	// would paint the startup screen at the pre-maximize width. Without a TTY
	// there is no size to wait for.
	if (process.stdout.columns !== undefined) await waitForResize(sizeBefore, 400);
}
