import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";

// The shell can exit before its server. Give each preview a job whose only
// handle belongs to this helper. Joining before starting cmd closes the race
// where a fast launcher spawns a child before we can assign it to the job.
const helper = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Text;
using System.Text.RegularExpressions;

public static class PreviewJob {
    const int JobObjectBasicAccountingInformation = 1;
    const int JobObjectExtendedLimitInformation = 9;
    const uint KillOnJobClose = 0x2000;

    [StructLayout(LayoutKind.Sequential)]
    public struct Limits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ProcessLimit;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting info, int size, IntPtr written);

    public static int Run() {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        var limits = new Limits { Flags = KillOnJobClose };
        if (job == IntPtr.Zero ||
            !SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf(limits)) ||
            !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle))
            throw new Win32Exception();

        Console.Write("!");
        Console.Out.Flush();
        string line = Console.ReadLine();
        if (line == null) return 1;
        string command = Encoding.UTF8.GetString(Convert.FromBase64String(line));
        string comSpec = Environment.GetEnvironmentVariable("ComSpec");
        if (String.IsNullOrEmpty(comSpec)) comSpec = System.IO.Path.Combine(Environment.SystemDirectory, "cmd.exe");
        // Match Node's shell switches. A custom shell takes one quoted -c argument.
        string arguments = Regex.IsMatch(comSpec, @"^(?:.*\\)?cmd(?:\.exe)?$", RegexOptions.IgnoreCase)
            ? "/d /s /c \"" + command + "\""
            : "-c \"" + Regex.Replace(command, @"(\\*)(""|\z)", "$1$1$2").Replace("\"", "\\\"") + "\"";
        var shell = new ProcessStartInfo(comSpec, arguments) {
            UseShellExecute = false, CreateNoWindow = true,
            // Redirecting stdin sets STARTF_USESTDHANDLES. The shell inherits
            // both output pipes directly, so they can drain past helper exit.
            RedirectStandardInput = true
        };
        using (var launcher = Process.Start(shell)) {
            launcher.StandardInput.Close();
            launcher.WaitForExit();
            // A successful launcher may leave the actual server running.
            while (launcher.ExitCode == 0) {
                Accounting info;
                if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
                    out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
                    throw new Win32Exception();
                if (info.ActiveProcesses <= 1) break;
                Thread.Sleep(250);
            }
            return launcher.ExitCode;
        }
    }
}
'@
exit ([PreviewJob]::Run())
`;

// No command crosses the pipe until the job is live. If PowerShell is
// unavailable or policy blocks Add-Type, the caller can launch normally once.
export async function startWindowsPreview(command: string, cwd: string, signal: AbortSignal) {
  const child = spawn(
    join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(helper, "utf16le").toString("base64"),
    ],
    {
      cwd,
      windowsHide: true,
      stdio: "pipe",
    },
  );

  try {
    await once(child, "spawn");
    await once(child.stdout, "readable", { signal });

    if (child.stdout.read(1)?.toString() !== "!")
      throw new Error("Windows preview job unavailable");
  } catch {
    child.kill();
    signal.throwIfAborted();

    return null;
  }

  child.stdin.on("error", () => child.kill());
  child.stdin.end(Buffer.from(command).toString("base64") + "\n");

  return child;
}
