import { assert, assertEquals } from "@std/assert";
import { IPC_CLIENT_PIPE_NAME, IPC_SERVER_PIPE_NAME } from "./src/constants.ts";

async function hasLuaRuntime(): Promise<boolean> {
  try {
    const output = await new Deno.Command("lua", {
      args: ["-v"],
      stdout: "piped",
      stderr: "piped",
    }).output();
    return output.code === 0;
  } catch {
    return false;
  }
}

const LUA_AVAILABLE = await hasLuaRuntime();

async function outputWithTimeout(proc: Deno.ChildProcess, timeoutMs: number) {
  const outputPromise = proc.output();
  let timeoutId: number | null = null;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timeoutId = setTimeout(() => resolve("timeout"), timeoutMs);
  });

  const result = await Promise.race([outputPromise, timeoutPromise]);
  if (timeoutId !== null) {
    clearTimeout(timeoutId);
  }

  if (result === "timeout") {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
    void outputPromise.catch(() => {});
    return { timedOut: true, output: null };
  }

  return { timedOut: false, output: result };
}

let exeBuildPromise: Promise<void> | null = null;

async function ensureExeBuilt(): Promise<void> {
  if (exeBuildPromise) {
    return exeBuildPromise;
  }
  exeBuildPromise = (async () => {
    try {
      await Deno.stat("MisExtender.exe");
      return;
    } catch {
      // fall through and build
    }
    const buildOutput = await new Deno.Command("deno", {
      args: ["task", "build"],
      cwd: Deno.cwd(),
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (buildOutput.code !== 0) {
      const stdout = new TextDecoder().decode(buildOutput.stdout).trim();
      const stderr = new TextDecoder().decode(buildOutput.stderr).trim();
      throw new Error(
        `Failed to build MisExtender.exe.\nstdout:\n${stdout}\n\nstderr:\n${stderr}`,
      );
    }
  })();
  return exeBuildPromise;
}

async function runLuaE2E(serverProc: Deno.ChildProcess): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 350));

  const luaClientDir = `${Deno.cwd().replaceAll("\\", "/")}/lua_client`;
  const luaProc = new Deno.Command("lua", {
    args: [
      "e2e_test.lua",
      IPC_SERVER_PIPE_NAME,
      IPC_CLIENT_PIPE_NAME,
      luaClientDir,
    ],
    cwd: Deno.cwd(),
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  const { output, timedOut } = await outputWithTimeout(luaProc, 10_000);
  const luaStdout = output
    ? new TextDecoder().decode(output.stdout).trim()
    : "";
  const luaStderr = output
    ? new TextDecoder().decode(output.stderr).trim()
    : "";

  assert(
    !timedOut,
    `Lua E2E timed out.\nstdout:\n${luaStdout}\n\nstderr:\n${luaStderr}`,
  );
  assert(output, "Lua output missing.");
  assertEquals(
    output.code,
    0,
    `Lua E2E exited ${output.code}.\nstdout:\n${luaStdout}\n\nstderr:\n${luaStderr}`,
  );
  assert(
    luaStdout.includes("LUA_SEND request ping"),
    `Missing ping send log.\n${luaStdout}`,
  );
  assert(
    luaStdout.includes("LUA_SEND request missing"),
    `Missing missing-command send log.\n${luaStdout}`,
  );
  assert(
    luaStdout.includes("LUA_RECV ping"),
    `Missing ping receive log.\n${luaStdout}`,
  );
  assert(
    luaStdout.includes("LUA_RECV missing"),
    `Missing missing receive log.\n${luaStdout}`,
  );
  assert(
    luaStdout.includes("LUA_RECV event"),
    `Missing event receive log.\n${luaStdout}`,
  );
  assert(
    luaStdout.includes("LUA_GLOBAL connect"),
    `Missing OnConnect hook marker.\n${luaStdout}`,
  );
  assert(
    luaStdout.includes("LUA_GLOBAL error"),
    `Missing OnError hook marker.\n${luaStdout}`,
  );
  assert(
    luaStdout.includes("LUA_GLOBAL sent"),
    `Missing OnMessageSent hook marker.\n${luaStdout}`,
  );
  assert(
    luaStdout.includes("LUA_GLOBAL recv"),
    `Missing OnMessageReceived hook marker.\n${luaStdout}`,
  );
  assert(
    luaStdout.includes("LUA_RECV big"),
    `Missing large multipart receive marker.\n${luaStdout}`,
  );
  assert(
    luaStdout.includes("LUA_E2E_OK"),
    `Lua E2E success marker missing.\nstdout:\n${luaStdout}\n\nstderr:\n${luaStderr}`,
  );
}

Deno.test({
  name:
    "e2e: e2e_test.lua loads MisExtender client module and validates real send/receive flow",
  ignore: !LUA_AVAILABLE,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const serverProc = new Deno.Command("deno", {
      args: ["run", "-A", "main.ts"],
      cwd: Deno.cwd(),
      stdout: "piped",
      stderr: "piped",
    }).spawn();

    try {
      await runLuaE2E(serverProc);
    } finally {
      try {
        serverProc.kill("SIGKILL");
      } catch {
        // already exited
      }
      // Drain process output to avoid leaked resources.
      await serverProc.output().catch(() => {});
    }
  },
});

Deno.test({
  name:
    "e2e: compiled MisExtender.exe runs and lua client validates send/receive flow",
  ignore: !LUA_AVAILABLE,
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await ensureExeBuilt();

    const serverProc = new Deno.Command(".\\MisExtender.exe", {
      cwd: Deno.cwd(),
      stdout: "piped",
      stderr: "piped",
    }).spawn();

    try {
      await runLuaE2E(serverProc);
    } finally {
      try {
        serverProc.kill("SIGKILL");
      } catch {
        // already exited
      }
      await serverProc.output().catch(() => {});
    }
  },
});
