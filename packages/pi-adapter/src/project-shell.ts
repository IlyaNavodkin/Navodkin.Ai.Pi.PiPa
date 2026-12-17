import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { relative, win32 } from "node:path";
import type { PowerShellOperations } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

const stopGraceMs = 2500;
const psPrelude = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n$ProgressPreference = 'SilentlyContinue'\n& {\n";
const psExitStatus = "\n}\nif ($?) { exit 0 }\nexit 1";

class ShellLaunchError extends Error {}

const powerShellOperations: PowerShellOperations = {
  async exec(command, cwd, { onData, signal, timeout = 30, env }) {
    const systemRoot = process.env.SystemRoot;
    if (signal?.aborted || process.platform !== "win32" || !systemRoot || !/^[a-z]:[\\/]/i.test(systemRoot)) {
      throw new ShellLaunchError("Windows PowerShell did not start.");
    }
    const systemDirectory = win32.join(systemRoot, "System32");
    const executable = win32.join(systemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
    const encoded = Buffer.from(psPrelude + command + psExitStatus, "utf16le").toString("base64");
    if (encoded.length > 30_000) throw new ShellLaunchError("PowerShell command is too long for the Windows command line.");
    return new Promise<{ exitCode: number }>((resolve, reject) => {
      const child = spawn(executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        cwd, env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      });
      let stopReason: Error | undefined;
      let forceStop: NodeJS.Timeout | undefined;
      const abort = () => stop(new Error("PowerShell command cancelled."));
      const deadline = setTimeout(() => stop(new Error(`PowerShell command timed out after ${timeout} seconds.`)), timeout * 1000);

      function settle(exitCode: number | null, error?: Error) {
        clearTimeout(deadline);
        clearTimeout(forceStop);
        signal?.removeEventListener("abort", abort);
        if (error || stopReason) reject(stopReason ?? error);
        else if (exitCode === null) reject(new Error("PowerShell terminated without an exit code."));
        else resolve({ exitCode });
      }

      function stop(reason: Error) {
        if (stopReason) return;
        stopReason = reason;
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          const cleanup = spawn(win32.join(systemDirectory, "taskkill.exe"), ["/F", "/T", "/PID", String(child.pid)], {
            windowsHide: true, stdio: "ignore", env,
          });
          cleanup.once("error", () => {});
          cleanup.unref();
        }
        forceStop = setTimeout(() => {
          child.kill();
          child.stdout.destroy();
          child.stderr.destroy();
          settle(null);
        }, stopGraceMs);
      }

      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.once("error", error => settle(null, child.pid ? error : new ShellLaunchError("Windows PowerShell could not be launched.")));
      child.once("close", exitCode => settle(exitCode));
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  },
};

export async function createProjectShell(cwd: string, shell: "bash" | "powershell", privateEnvironment: ReadonlySet<string>) {
  const bash = shell === "bash";
  const label = bash ? "Bash" : "PowerShell";
  if (process.platform !== (bash ? "darwin" : "win32")) throw new Error(`${label} is unavailable on this platform.`);
  const { createBashToolDefinition, createPowerShellToolDefinition } = await import("@earendil-works/pi-coding-agent");
  const project = await lstat(cwd, { bigint: true });
  const tool = bash ? createBashToolDefinition(cwd, {
    shellPath: "/bin/bash",
    exposeSessionEnvironment: false,
    // Never inherit BASH_ENV, exported functions or the worker's provider and broker credentials.
    spawnHook: ({ command, env }) => ({
      command, cwd,
      env: {
        HOME: env.HOME, USER: env.USER, LOGNAME: env.LOGNAME, TMPDIR: env.TMPDIR, LANG: env.LANG, LC_ALL: env.LC_ALL,
        PATH: [...new Set([...(env.PATH ?? "").split(":").filter(path => path.startsWith("/")),
          "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin",
          ...(env.HOME ? [`${env.HOME}/.volta/bin`] : [])])].join(":"),
      },
    }),
  }) : createPowerShellToolDefinition(cwd, {
    operations: powerShellOperations,
    exposeSessionEnvironment: false,
    spawnHook: ({ command, env }) => ({
      command,
      cwd,
      env: Object.fromEntries(Object.entries(env).filter(([key]) => !privateEnvironment.has(key.toUpperCase()))),
    }),
  });
  type Execute = typeof tool.execute;
  return {
    ...tool,
    parameters: {
      ...tool.parameters,
      properties: {
        ...tool.parameters.properties,
        timeout: { ...tool.parameters.properties.timeout, description: "Timeout in seconds (default 30, maximum 120)" },
      },
    },
    description: `${tool.description} Starts in the project folder with the ${bash ? "macOS" : "Windows"} user's permissions. Default timeout: 30 seconds. Maximum: 120 seconds.`,
    promptGuidelines: [`If a ${label} command's outcome is unknown, inspect its effects before deciding whether it can be repeated.`],
    async execute(id: Parameters<Execute>[0], args: Parameters<Execute>[1], signal: Parameters<Execute>[2],
      update: Parameters<Execute>[3], context: Parameters<Execute>[4]) {
      const { command, timeout = 30 } = args;
      if (signal?.aborted || !command.trim() || command.includes("\0") || !Number.isFinite(timeout) || timeout <= 0 || timeout > 120) {
        return { isError: true, details: { outcome: "rejected" }, content: [{ type: "text" as const,
          text: signal?.aborted ? `${label} command cancelled before launch.` : "Provide a command and a timeout of at most 120 seconds." }] };
      }
      try {
        const current = await lstat(cwd, { bigint: true }).catch(() => undefined);
        if (!project.isDirectory() || !current?.isDirectory() || current.dev !== project.dev || current.ino !== project.ino ||
            await realpath(cwd).then(path => relative(cwd, path) !== "", () => true)) {
          throw new ShellLaunchError(`The project directory changed. ${label} did not start.`);
        }
        if (signal?.aborted) throw new ShellLaunchError(`${label} command cancelled before launch.`);
        const result = await tool.execute(id, { command, timeout }, signal, update, context);
        return { ...result, details: { ...result.details, outcome: result.isError ? "failed" : "applied" } };
      } catch (error) {
        const message = error instanceof Error ? error.message : `${label} execution failed.`;
        if (error instanceof ShellLaunchError) {
          return { isError: true, details: { outcome: "rejected" }, content: [{ type: "text" as const, text: message }] };
        }
        return { isError: true, details: { outcome: "unknown" }, content: [{ type: "text" as const,
          text: `${message}\n${label} outcome is unknown. Do not retry automatically.` }] };
      }
    },
  };
}
