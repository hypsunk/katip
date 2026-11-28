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
  [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
  [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);
  [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PBI pbi, int len, out int ret);
  public static List<IntPtr> TopLevel() {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => { list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }
  public static int ParentOf(int pid) {
    var pbi = new PBI();
    int ret;
    NtQueryInformationProcess(System.Diagnostics.Process.GetProcessById(pid).Handle, 0, ref pbi, Marshal.SizeOf(typeof(PBI)), out ret);
    return pbi.ParentPid.ToInt32();
  }
  public static uint OwnerOf(IntPtr h) {
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    return pid;
  }
}
'@
} catch {
  Note "compile failed: $($_.Exception.Message)"
  exit 0
}

$consoleHosts = @('WindowsTerminal','WindowsTerminalPreview','OpenConsole','conhost')
function ProcessNameOf($id) {
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p) { return $p.ProcessName }
  return ''
}
function MainWindowOf($id) {
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p -and $p.MainWindowHandle -ne [IntPtr]::Zero) { return $p.MainWindowHandle }
  return [IntPtr]::Zero
}

# 1. The console this process belongs to.
[void][KatipWindow]::AttachConsole(0xFFFFFFFF)
$console = [KatipWindow]::GetConsoleWindow()
$target = [IntPtr]::Zero
$reason = 'none'

if ($console -ne [IntPtr]::Zero -and [KatipWindow]::IsWindowVisible($console)) {
  $target = $console
  $reason = 'console'
}

# 2. Hidden ConPTY console: climb from the console server to the host window.
if ($target -eq [IntPtr]::Zero -and $console -ne [IntPtr]::Zero) {
  $chain = [KatipWindow]::OwnerOf($console)
  for ($i = 0; $i -lt 6 -and $chain -gt 0; $i++) {
    $name = ProcessNameOf $chain
    if ($consoleHosts -contains $name) {
      $window = MainWindowOf $chain
      if ($window -ne [IntPtr]::Zero) { $target = $window; $reason = "conpty:$name" }
      break
    }
    $next = 0
    try { $next = [KatipWindow]::ParentOf($chain) } catch { break }
    if ($next -le 0 -or $next -eq $chain) { break }
    $chain = $next
  }
}

# 3. The foreground console-host window, i.e. the terminal the user typed in.
$consoleHostWindows = @()
if ($target -eq [IntPtr]::Zero) {
  $foreground = [KatipWindow]::GetForegroundWindow()
  foreach ($h in [KatipWindow]::TopLevel()) {
    if (-not [KatipWindow]::IsWindowVisible($h)) { continue }
    $owner = [KatipWindow]::OwnerOf($h)
    $name = ProcessNameOf $owner
    if ($consoleHosts -notcontains $name) { continue }
    $consoleHostWindows += $h
    if ($h -eq $foreground) { $target = $h; $reason = "foreground:$name" }
  }
}
# Several terminals open and none focused: the owning one cannot be identified
# (Windows Terminal titles are session names, not ours), so nothing is touched.

if ($target -eq [IntPtr]::Zero) {
  Note "no target (hostWindows=$($consoleHostWindows.Count))"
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
		{ stdio: "ignore", windowsHide: true },
	);
	await new Promise<void>((resolvePromise) => {
		const timer = setTimeout(() => {
			child.kill();
			resolvePromise();
		}, 2_000);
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
