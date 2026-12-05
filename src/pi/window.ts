import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { getKatipHome, getKatipStateDir } from "../config/paths.js";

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
// Written in strict C# 5 so Windows PowerShell 5.1 Add-Type (.NET Framework csc)
// compiles it into a content-hashed cached .exe on first launch (~32ms thereafter)
// and falls back cleanly to in-memory Add-Type if disk caching is blocked.
const WINDOW_HELPER_CS = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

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
  private sealed class ProcInfo {
    public string Name;
    public string Path;
    public bool PathLoaded;
    public IntPtr MainWindowHandle;
    public bool MainWindowLoaded;
  }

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

  private static readonly HashSet<string> ConsoleHosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "WindowsTerminal","WindowsTerminalPreview","OpenConsole","conhost","mintty","wezterm-gui","alacritty","ConEmu64","ConEmu"
  };
  private static readonly HashSet<string> WtHosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "WindowsTerminal","WindowsTerminalPreview"
  };
  private static readonly HashSet<string> HostClasses = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "CASCADIA_HOSTING_WINDOW_CLASS","ConsoleWindowClass","mintty","org.wezfurlong.wezterm","VirtualConsoleClass"
  };
  private static readonly HashSet<string> IdeHosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "Code","Code - Insiders","Antigravity","Cursor","Windsurf","devenv","idea64","pycharm64","webstorm64","rider64","clion64","goland64","sublime_text","zed","fleet"
  };
  private static readonly HashSet<string> IdeTermPrograms = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "vscode","cursor","Antigravity","JetBrains"
  };

  private static readonly Dictionary<int, ProcInfo> ProcCache = new Dictionary<int, ProcInfo>();
  private static readonly Dictionary<IntPtr, string> ClassCache = new Dictionary<IntPtr, string>();
  private static List<IntPtr> _visibleTop;

  private static void Note(string log, string message) {
    if (string.IsNullOrEmpty(log)) return;
    try { File.AppendAllText(log, message + Environment.NewLine, Encoding.UTF8); } catch { }
  }

  private static List<IntPtr> GetVisibleTop() {
    if (_visibleTop != null) return _visibleTop;
    var list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (IsWindowVisible(h)) list.Add(h);
      return true;
    }, IntPtr.Zero);
    _visibleTop = list;
    return list;
  }

  private static ProcInfo GetProcInfo(int pid, bool needPath, bool needMainWindow) {
    ProcInfo info;
    if (ProcCache.TryGetValue(pid, out info)) {
      if (info == null || ((!needPath || info.PathLoaded) && (!needMainWindow || info.MainWindowLoaded))) return info;
    }
    try {
      using (var proc = Process.GetProcessById(pid)) {
        if (info == null) {
          info = new ProcInfo();
          info.Name = proc.ProcessName ?? string.Empty;
          ProcCache[pid] = info;
        }
        if (needMainWindow && !info.MainWindowLoaded) {
          info.MainWindowLoaded = true;
          try { info.MainWindowHandle = proc.MainWindowHandle; } catch { info.MainWindowHandle = IntPtr.Zero; }
        }
        if (needPath && !info.PathLoaded) {
          info.PathLoaded = true;
          try { info.Path = proc.MainModule != null ? (proc.MainModule.FileName ?? string.Empty) : string.Empty; }
          catch { info.Path = string.Empty; }
        }
        return info;
      }
    } catch {
      if (info == null) ProcCache[pid] = null;
      else {
        if (needMainWindow) { info.MainWindowLoaded = true; info.MainWindowHandle = IntPtr.Zero; }
        if (needPath) { info.PathLoaded = true; info.Path = string.Empty; }
      }
      return info;
    }
  }

  private static string ProcessNameOf(int pid) {
    var info = GetProcInfo(pid, false, false);
    return info != null ? info.Name : string.Empty;
  }

  private static string ProcessPathOf(int pid) {
    var info = GetProcInfo(pid, true, false);
    return info != null ? (info.Path ?? string.Empty) : string.Empty;
  }

  private static int ParentOf(int pid) {
    var pbi = new PBI();
    int ret;
    using (var proc = Process.GetProcessById(pid)) {
      NtQueryInformationProcess(proc.Handle, 0, ref pbi, Marshal.SizeOf(typeof(PBI)), out ret);
    }
    return pbi.ParentPid.ToInt32();
  }

  private static uint OwnerOf(IntPtr h) {
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    return pid;
  }

  private static string ClassOf(IntPtr h) {
    string cls;
    if (ClassCache.TryGetValue(h, out cls)) return cls;
    var sb = new StringBuilder(128);
    cls = GetClassName(h, sb, sb.Capacity) > 0 ? sb.ToString() : string.Empty;
    ClassCache[h] = cls;
    return cls;
  }

  private static bool HasArea(IntPtr h) {
    RECT wr;
    return GetWindowRect(h, out wr) && (wr.Right - wr.Left) > 0 && (wr.Bottom - wr.Top) > 0;
  }

  private static bool IsFullMonitor(IntPtr h) {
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

  private static bool IsRealHostWindow(IntPtr h, int ownerPid) {
    if (h == IntPtr.Zero || !IsWindowVisible(h)) return false;
    string cls = ClassOf(h);
    if (string.Equals(cls, "PseudoConsoleWindow", StringComparison.OrdinalIgnoreCase)) return false;
    if (HostClasses.Contains(cls)) return true;
    var info = GetProcInfo(ownerPid, false, true);
    return info != null && info.MainWindowHandle == h && HasArea(h);
  }

  private static IntPtr VisibleWindowOf(int pid, IntPtr foreground, IntPtr fgRoot) {
    uint upid = (uint)pid;
    if (foreground != IntPtr.Zero && OwnerOf(foreground) == upid && IsRealHostWindow(foreground, pid)) return foreground;
    if (fgRoot != IntPtr.Zero && fgRoot != foreground && OwnerOf(fgRoot) == upid && IsRealHostWindow(fgRoot, pid)) return fgRoot;
    var info = GetProcInfo(pid, false, true);
    if (info != null && info.MainWindowHandle != IntPtr.Zero && IsRealHostWindow(info.MainWindowHandle, pid)) {
      return info.MainWindowHandle;
    }
    var visibleTop = GetVisibleTop();
    for (int i = 0; i < visibleTop.Count; i++) {
      IntPtr h = visibleTop[i];
      if (OwnerOf(h) == upid && IsRealHostWindow(h, pid)) return h;
    }
    return IntPtr.Zero;
  }

  private static IntPtr FindHostInChain(int startPid, IntPtr foreground, IntPtr fgRoot, out string reason) {
    int chain = startPid;
    for (int i = 0; i < 10 && chain > 0; i++) {
      string name = ProcessNameOf(chain);
      if (ConsoleHosts.Contains(name)) {
        IntPtr w = VisibleWindowOf(chain, foreground, fgRoot);
        if (w != IntPtr.Zero) {
          reason = "conpty:" + name;
          return w;
        }
      }
      int next = 0;
      try { next = ParentOf(chain); } catch { break; }
      if (next <= 0 || next == chain) break;
      chain = next;
    }
    reason = string.Empty;
    return IntPtr.Zero;
  }

  private static bool HasIdeAncestor(int startPid) {
    int chain = startPid;
    for (int i = 0; i < 12 && chain > 0; i++) {
      if (IdeHosts.Contains(ProcessNameOf(chain))) return true;
      int next = 0;
      try { next = ParentOf(chain); } catch { break; }
      if (next <= 0 || next == chain) break;
      chain = next;
    }
    return false;
  }

  private static bool HasEnv(string key) {
    return !string.IsNullOrEmpty(Environment.GetEnvironmentVariable(key));
  }

  public static int Main() {
    string log = Environment.GetEnvironmentVariable("KATIP_WINDOW_DEBUG");
    try {
      ProcCache.Clear();
      ClassCache.Clear();
      _visibleTop = null;

      IntPtr foreground = GetForegroundWindow();
      IntPtr fgRoot = foreground != IntPtr.Zero ? GetAncestor(foreground, 3) : IntPtr.Zero;

      uint parentPid = 0;
      uint.TryParse(Environment.GetEnvironmentVariable("KATIP_PARENT_PID"), out parentPid);
      FreeConsole();
      bool attached = AttachConsole(uint.MaxValue);
      if (!attached && parentPid > 0) attached = AttachConsole(parentPid);

      IntPtr console = GetConsoleWindow();
      string consoleCls = console != IntPtr.Zero ? ClassOf(console) : string.Empty;
      uint consoleOwner = console != IntPtr.Zero ? OwnerOf(console) : 0u;
      IntPtr target = IntPtr.Zero;
      string reason = "none";

      // 1. Classic conhost ConsoleWindowClass directly attached.
      if (console != IntPtr.Zero && string.Equals(consoleCls, "ConsoleWindowClass", StringComparison.OrdinalIgnoreCase) && IsWindowVisible(console)) {
        target = console;
        reason = "console";
      }

      // 2. PseudoConsoleWindow: follow window owner chain to the hosting terminal frame.
      if (target == IntPtr.Zero && console != IntPtr.Zero) {
        IntPtr[] cands = new IntPtr[] { GetAncestor(console, 3), GetWindow(console, 4) };
        for (int i = 0; i < cands.Length; i++) {
          IntPtr cand = cands[i];
          if (cand == IntPtr.Zero || cand == console) continue;
          int cOwner = (int)OwnerOf(cand);
          string cName = ProcessNameOf(cOwner);
          if (ConsoleHosts.Contains(cName) && IsRealHostWindow(cand, cOwner)) {
            target = cand;
            reason = "owner:" + cName;
            break;
          }
        }
      }

      // 3. Hidden ConPTY console: climb past OpenConsole/conhost to the visible host window.
      string foundReason;
      if (target == IntPtr.Zero && consoleOwner > 0) {
        IntPtr found = FindHostInChain((int)consoleOwner, foreground, fgRoot, out foundReason);
        if (found != IntPtr.Zero) { target = found; reason = foundReason; }
      }
      if (target == IntPtr.Zero && parentPid > 0) {
        IntPtr found = FindHostInChain((int)parentPid, foreground, fgRoot, out foundReason);
        if (found != IntPtr.Zero) { target = found; reason = foundReason; }
      }

      // 4. Foreground console-host window (lazy EnumWindows only reached when steps 1-3 miss).
      int hostCount = 0;
      IntPtr singleWt = IntPtr.Zero;
      int wtCount = 0;
      if (target == IntPtr.Zero) {
        var visibleTop = GetVisibleTop();
        for (int i = 0; i < visibleTop.Count; i++) {
          IntPtr h = visibleTop[i];
          int owner = (int)OwnerOf(h);
          string name = ProcessNameOf(owner);
          if (!ConsoleHosts.Contains(name)) continue;
          if (!IsRealHostWindow(h, owner)) continue;
          hostCount++;
          if (WtHosts.Contains(name)) {
            wtCount++;
            if (wtCount == 1) singleWt = h;
          }
          if (h == foreground || (fgRoot != IntPtr.Zero && h == fgRoot)) {
            target = h;
            reason = "foreground:" + name;
          }
        }
      }

      // 5. Windows Terminal fallback (covers DefTerm COM -Embedding where WT_SESSION is unset).
      bool isIde = false;
      bool isWtHosted = false;
      if (target == IntPtr.Zero) {
        string termProgram = Environment.GetEnvironmentVariable("TERM_PROGRAM");
        isIde = HasEnv("VSCODE_PID") || HasEnv("VSCODE_IPC_HOOK_CLI") || HasEnv("CURSOR_TRACE_ID")
          || HasEnv("JETBRAINS_IDE") || HasEnv("ANTIGRAVITY_AGENTAPI_EXE")
          || (!string.IsNullOrEmpty(termProgram) && IdeTermPrograms.Contains(termProgram));
        if (!isIde && parentPid > 0) isIde = HasIdeAncestor((int)parentPid);
        string consoleOwnerPath = consoleOwner > 0 ? ProcessPathOf((int)consoleOwner) : string.Empty;
        isWtHosted = HasEnv("WT_SESSION")
          || consoleOwnerPath.IndexOf("Microsoft.WindowsTerminal", StringComparison.OrdinalIgnoreCase) >= 0
          || (!isIde && string.Equals(consoleCls, "PseudoConsoleWindow", StringComparison.OrdinalIgnoreCase));
        if (!isIde && isWtHosted && wtCount == 1) {
          target = singleWt;
          reason = "wt-single";
        }
      }

      FreeConsole();
      if (target == IntPtr.Zero) {
        Note(log, "no target (attached=" + attached + " console=" + console + " cls=" + consoleCls
          + " own=" + consoleOwner + " wtHosted=" + isWtHosted + " isIde=" + isIde
          + " hostWindows=" + hostCount + " wtWindows=" + wtCount + ")");
        return 10;
      }
      if (IsZoomed(target) || IsFullMonitor(target)) {
        Note(log, "already maximized (" + reason + ")");
        return 10;
      }
      ShowWindow(target, 3);
      if (!IsZoomed(target)) {
        Thread.Sleep(30);
        if (!IsZoomed(target)) {
          PostMessage(target, 0x0112u, (IntPtr)0xF030, IntPtr.Zero);
        }
      }
      Note(log, "maximize via " + reason + " cls=" + ClassOf(target) + " zoomed=" + IsZoomed(target));
      return 0;
    } catch (Exception ex) {
      try { FreeConsole(); } catch { }
      Note(log, "runtime failed: " + ex.Message);
      return 10;
    }
  }
}
`;

const CACHE_FILE_PREFIX = "katip-window-";
const CACHE_FILE_SUFFIX = ".exe";

let cachedHelperHash: string | undefined;
let cachedEncodedLoader: string | undefined;
let cacheTmpSeq = 0;

function getWindowHelperHash(): string {
	if (!cachedHelperHash) {
		cachedHelperHash = createHash("sha256").update(WINDOW_HELPER_CS).digest("hex").slice(0, 12);
	}
	return cachedHelperHash;
}

function getEncodedMaximizeLoader(): string {
	if (!cachedEncodedLoader) {
		const loader = [
			"$ErrorActionPreference = 'SilentlyContinue'",
			"$log = $env:KATIP_WINDOW_DEBUG",
			"function Note($m) { if ($log) { Add-Content -LiteralPath $log -Value $m -Encoding UTF8 } }",
			"$cs = [Console]::In.ReadToEnd()",
			"$tmp = $env:KATIP_WINDOW_CACHE_TMP",
			"$dst = $env:KATIP_WINDOW_CACHE_DST",
			"$asm = $null",
			"if ($tmp -and $dst) {",
			"  try {",
			"    Add-Type -TypeDefinition $cs -OutputAssembly $tmp -OutputType ConsoleApplication -ErrorAction Stop",
			"    Move-Item -LiteralPath $tmp -Destination $dst -Force -ErrorAction Stop",
			"    $asm = [System.Reflection.Assembly]::Load([System.IO.File]::ReadAllBytes($dst))",
			"  } catch {",
			"    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue",
			"    $asm = $null",
			"  }",
			"}",
			"try {",
			"  if ($null -ne $asm) {",
			"    exit ([int]$asm.GetType('KatipWindow').GetMethod('Main').Invoke($null, $null))",
			"  }",
			"  Add-Type -TypeDefinition $cs -ErrorAction Stop",
			"  exit ([int][KatipWindow]::Main())",
			"} catch {",
			'  Note "compile failed: $($_.Exception.Message)"',
			"  exit 10",
			"}",
		].join("\n");
		cachedEncodedLoader = Buffer.from(loader, "utf16le").toString("base64");
	}
	return cachedEncodedLoader;
}

export function getWindowHelperCachePath(): string {
	return join(getKatipStateDir(getKatipHome()), `${CACHE_FILE_PREFIX}${getWindowHelperHash()}${CACHE_FILE_SUFFIX}`);
}

const STALE_TMP_HELPER_AGE_MS = 60_000;

export function pruneStaleWindowHelpers(
	stateDir: string,
	keepFileName: string,
	nowMs: number = Date.now(),
): void {
	const tmpPrefix = `.${CACHE_FILE_PREFIX}`;
	const tmpSuffix = `.tmp${CACHE_FILE_SUFFIX}`;
	try {
		for (const entry of readdirSync(stateDir)) {
			const isOldCache = entry.startsWith(CACHE_FILE_PREFIX) && entry.endsWith(CACHE_FILE_SUFFIX) && entry !== keepFileName;
			const isTempArtifact = entry.startsWith(tmpPrefix) && entry.endsWith(tmpSuffix);
			if (!isOldCache && !isTempArtifact) continue;
			const fullPath = join(stateDir, entry);
			try {
				if (isTempArtifact) {
					const st = statSync(fullPath);
					if (nowMs - st.mtimeMs < STALE_TMP_HELPER_AGE_MS) continue;
				}
				rmSync(fullPath, { force: true });
			} catch {
				// Best-effort cleanup; ignore locked or quarantined cache files.
			}
		}
	} catch {
		// State directory may not exist yet or be unreadable.
	}
}

function spawnWithTimeout(
	command: string,
	args: string[],
	env: NodeJS.ProcessEnv,
	timeoutMs: number,
	stdinText?: string,
): Promise<number | null> {
	return new Promise<number | null>((resolvePromise) => {
		let child;
		try {
			child = spawn(command, args, {
				stdio: stdinText !== undefined ? ["pipe", "ignore", "ignore"] : "ignore",
				windowsHide: true,
				env,
			});
		} catch {
			resolvePromise(null);
			return;
		}
		if (stdinText !== undefined && child.stdin) {
			child.stdin.on("error", () => {
				// Ignore EPIPE if PowerShell exits early before consuming stdin.
			});
			child.stdin.end(stdinText, "utf8");
		}
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {
				// Ignore if child already exited.
			}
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
}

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
 * Matches the IDE environment checks in the native helper so IDE-hosted
 * terminals skip spawning any helper process completely.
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
	const timeoutMs = process.stdout.isTTY ? 4_000 : 2_000;
	const baseEnv: NodeJS.ProcessEnv = { ...process.env, KATIP_PARENT_PID: String(process.pid) };

	const stateDir = getKatipStateDir(getKatipHome());
	const fileName = `${CACHE_FILE_PREFIX}${getWindowHelperHash()}${CACHE_FILE_SUFFIX}`;
	const cachePath = join(stateDir, fileName);

	let exitCode: number | null = null;
	let allowCacheWrite = true;
	if (existsSync(cachePath)) {
		exitCode = await spawnWithTimeout(cachePath, [], baseEnv, timeoutMs);
		if (exitCode !== 0 && exitCode !== 10) {
			// Cached binary was blocked by policy/AV or corrupted; remove best-effort and fall back in-memory.
			allowCacheWrite = false;
			try {
				rmSync(cachePath, { force: true });
			} catch {
				// Ignore if locked or protected.
			}
			exitCode = null;
		}
	}

	if (exitCode === null) {
		const psEnv: NodeJS.ProcessEnv = { ...baseEnv };
		for (const key of Object.keys(psEnv)) {
			const upper = key.toUpperCase();
			if (upper === "KATIP_WINDOW_CACHE_DST" || upper === "KATIP_WINDOW_CACHE_TMP") {
				delete psEnv[key];
			}
		}
		if (allowCacheWrite) {
			try {
				mkdirSync(stateDir, { recursive: true });
				pruneStaleWindowHelpers(stateDir, fileName);
				cacheTmpSeq += 1;
				psEnv.KATIP_WINDOW_CACHE_DST = cachePath;
				psEnv.KATIP_WINDOW_CACHE_TMP = join(
					stateDir,
					`.${CACHE_FILE_PREFIX}${getWindowHelperHash()}.${process.pid}.${cacheTmpSeq}.tmp${CACHE_FILE_SUFFIX}`,
				);
			} catch {
				// State dir unavailable; PowerShell will execute in-memory without caching.
			}
		}
		// Keep -EncodedCommand small (~1.5 KB) and stream ASCII C# source over stdin
		// to stay well clear of the 32,767-char Windows CreateProcess command-line limit.
		exitCode = await spawnWithTimeout(
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-EncodedCommand",
				getEncodedMaximizeLoader(),
			],
			psEnv,
			timeoutMs,
			WINDOW_HELPER_CS,
		);
	}

	// Only wait for async resize when ShowWindow/PostMessage was actually issued (exit 0).
	if (process.stdout.columns !== undefined && exitCode === 0) {
		await waitForResize(sizeBefore, 600);
	} else {
		refreshStdoutSize();
	}
}
