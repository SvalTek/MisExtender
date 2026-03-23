import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import net, { type Socket } from "node:net";
import CommandManager, { CommandRuntimeError } from "./src/commandManager.ts";
import type { CommandDefinition, CommandExecutionContext } from "./src/commands/command.ts";
import {
  createErrorPayload,
  decodeEnvelopeLine,
  encodeEnvelope,
  ERROR_CODES,
  splitEnvelopeForWire,
  type MessageEnvelope,
  ProtocolValidationError,
} from "./src/protocol.ts";
import { IPCServer } from "./src/server.ts";
import { INTERNAL_POLL_KIND } from "./src/constants.ts";

Deno.test("protocol: decodes kind/data/meta envelope", () => {
  const decoded = decodeEnvelopeLine(
    `{"kind":"ping","data":{"id":"r1","a":1},"meta":{"trace":"t1"}}`,
  );
  assertEquals(decoded.kind, "ping");
  assertEquals(decoded.data.id, "r1");
  assertEquals(decoded.meta?.trace, "t1");
});

Deno.test("protocol: rejects legacy envelope shape", () => {
  assertThrows(
    () => decodeEnvelopeLine(`{"type":"request","id":"r1","command":"ping","payload":{}}`),
    ProtocolValidationError,
  );
});

Deno.test("protocol: splits oversized envelope into multipart frames", () => {
  const message: MessageEnvelope = {
    kind: "big",
    data: {
      id: "x",
      payload: "x".repeat(5000),
    },
  };
  const frames = splitEnvelopeForWire(message, 512);
  assert(frames.length > 1);
  assertEquals(frames[0].meta?.multipart, true);
  assertEquals(typeof frames[0].meta?.chunk, "string");
});

Deno.test("command manager: unknown kind returns structured error envelope", async () => {
  const manager = new CommandManager({ commandsDirUrl: null });
  await manager.initialise();
  const response = await manager.executeRequest({ kind: "missing", data: { id: "r1" } });
  assertEquals(response.kind, "missing");
  assertEquals(response.meta?.error, true);
  assertEquals((response.data.error as { code: string }).code, ERROR_CODES.UNKNOWN_COMMAND);
  await manager.dispose();
});

Deno.test("command manager: reserved poll kind cannot be registered", () => {
  const manager = new CommandManager({ commandsDirUrl: null });
  assertThrows(() => {
    manager.registerCommand({
      name: INTERNAL_POLL_KIND,
      execute: () => ({ ok: true }),
    });
  });
});

Deno.test("command manager: success and runtime error preserve data.id", async () => {
  class DemoCommand implements CommandDefinition {
    name = "demo";
    async execute(ctx: CommandExecutionContext) {
      if (ctx.data.fail) {
        throw new CommandRuntimeError(ERROR_CODES.COMMAND_ERROR, "boom", { reason: "forced" });
      }
      return { ok: true };
    }
  }

  const manager = new CommandManager({ commandsDirUrl: null });
  manager.registerCommand(new DemoCommand());
  await manager.initialise();

  const ok = await manager.executeRequest({ kind: "demo", data: { id: "ok-1" } });
  assertEquals(ok.kind, "demo");
  assertEquals(ok.data.id, "ok-1");
  assertEquals((ok.data.payload as { ok: boolean }).ok, true);

  const fail = await manager.executeRequest({ kind: "demo", data: { id: "bad-1", fail: true } });
  assertEquals(fail.kind, "demo");
  assertEquals(fail.data.id, "bad-1");
  assertEquals(fail.meta?.error, true);
  await manager.dispose();
});

Deno.test("command loader: duplicate command names fail startup", async () => {
  const tempDir = await Deno.makeTempDir();
  const normalized = tempDir.replaceAll("\\", "/");
  const commandsDir = new URL(`file:///${normalized}/`);

  await Deno.writeTextFile(
    `${tempDir}/first.ts`,
    `export default class First { name = "dupe"; execute() { return {a:1}; } }`,
  );
  await Deno.writeTextFile(
    `${tempDir}/second.ts`,
    `export default class Second { name = "dupe"; execute() { return {b:2}; } }`,
  );

  const manager = new CommandManager({ commandsDirUrl: commandsDir });
  await assertRejects(() => manager.initialise(), Error, "Duplicate command name");
  await Deno.remove(tempDir, { recursive: true });
});

function createSilentLogger() {
  return { log: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}

function uniquePipePair() {
  const suffix = `${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
  return {
    request: `\\\\.\\pipe\\MisExtender_Test_Request_${suffix}`,
    response: `\\\\.\\pipe\\MisExtender_Test_Response_${suffix}`,
  };
}

async function connectPipe(pipeName: string): Promise<Socket> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const socket = net.connect(pipeName);
        const onConnect = () => {
          cleanup();
          socket.setEncoding("utf8");
          resolve(socket);
        };
        const onError = (error: Error) => {
          cleanup();
          socket.destroy();
          reject(error);
        };
        const cleanup = () => {
          socket.off("connect", onConnect);
          socket.off("error", onError);
        };
        socket.once("connect", onConnect);
        socket.once("error", onError);
      });
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw lastError ?? new Error(`Failed to connect to pipe '${pipeName}'.`);
}

function sendEnvelope(socket: Socket, envelope: MessageEnvelope): void {
  socket.write(`${encodeEnvelope(envelope)}\n`);
}

function readLine(socket: Socket, timeoutMs = 2_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let pending = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for line after ${timeoutMs}ms`));
    }, timeoutMs);

    const onData = (chunk: string | Uint8Array) => {
      pending += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
      const newlineIndex = pending.indexOf("\n");
      if (newlineIndex < 0) {
        return;
      }
      const line = pending.slice(0, newlineIndex).replace(/\r$/, "");
      cleanup();
      resolve(line);
    };

    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    const onClose = () => {
      cleanup();
      reject(new Error("Socket closed before line was received."));
    };

    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
      socket.off("end", onClose);
    };

    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.once("end", onClose);
  });
}

Deno.test("ipc server: internal poll drains queued envelopes", async () => {
  class BurstCommand implements CommandDefinition {
    name = "burst";
    async execute(ctx: CommandExecutionContext) {
      await ctx.emit("notice", { id: ctx.requestId, n: 1 }, ctx.requestId);
      await ctx.emit("notice", { id: ctx.requestId, n: 2 }, ctx.requestId);
      return { ok: true };
    }
  }

  const manager = new CommandManager({ commandsDirUrl: null });
  manager.registerCommand(new BurstCommand());

  const pipes = uniquePipePair();
  const server = new IPCServer({
    requestPipeName: pipes.request,
    responsePipeName: pipes.response,
    commandManager: manager,
    logger: createSilentLogger(),
    maxFrameBytes: 1024,
  });

  let requestSocket: Socket | null = null;
  let responseSocket: Socket | null = null;
  const startPromise = server.start();
  void startPromise.catch(() => {});

  try {
    [requestSocket, responseSocket] = await Promise.all([
      connectPipe(pipes.request),
      connectPipe(pipes.response),
    ]);

    sendEnvelope(requestSocket, { kind: "burst", data: { id: "req-burst" } });
    sendEnvelope(requestSocket, {
      kind: INTERNAL_POLL_KIND,
      data: { id: "poll-1", max: 2 },
      meta: { internal: true },
    });

    const pollOne = decodeEnvelopeLine(await readLine(responseSocket));
    assertEquals(pollOne.kind, INTERNAL_POLL_KIND);
    assertEquals(pollOne.meta?.internal, true);
    const msgs = pollOne.data.messages as unknown as MessageEnvelope[];
    assertEquals(msgs.length, 2);
    assertEquals(msgs[0].kind, "notice");
    assertEquals(msgs[1].kind, "notice");

    sendEnvelope(requestSocket, {
      kind: INTERNAL_POLL_KIND,
      data: { id: "poll-2", max: 5 },
      meta: { internal: true },
    });
    const pollTwo = decodeEnvelopeLine(await readLine(responseSocket));
    const msgs2 = pollTwo.data.messages as unknown as MessageEnvelope[];
    assertEquals(msgs2.length, 1);
    assertEquals(msgs2[0].kind, "burst");
  } finally {
    requestSocket?.destroy();
    responseSocket?.destroy();
    await server.stop();
    await startPromise.catch(() => {});
  }
});

Deno.test("ipc server: poll on empty queue returns empty messages", async () => {
  const manager = new CommandManager({ commandsDirUrl: null });
  const pipes = uniquePipePair();
  const server = new IPCServer({
    requestPipeName: pipes.request,
    responsePipeName: pipes.response,
    commandManager: manager,
    logger: createSilentLogger(),
  });

  let requestSocket: Socket | null = null;
  let responseSocket: Socket | null = null;
  const startPromise = server.start();
  void startPromise.catch(() => {});
  try {
    [requestSocket, responseSocket] = await Promise.all([
      connectPipe(pipes.request),
      connectPipe(pipes.response),
    ]);

    sendEnvelope(requestSocket, {
      kind: INTERNAL_POLL_KIND,
      data: { id: "poll-empty", max: 4 },
      meta: { internal: true },
    });
    const pollResponse = decodeEnvelopeLine(await readLine(responseSocket));
    assertEquals(pollResponse.kind, INTERNAL_POLL_KIND);
    const msgs = pollResponse.data.messages as unknown as MessageEnvelope[];
    assertEquals(msgs.length, 0);
  } finally {
    requestSocket?.destroy();
    responseSocket?.destroy();
    await server.stop();
    await startPromise.catch(() => {});
  }
});

Deno.test("protocol: create error payload helper", () => {
  const payload = createErrorPayload(ERROR_CODES.INTERNAL_ERROR, "oops", { at: "x" });
  assertEquals(payload.code, ERROR_CODES.INTERNAL_ERROR);
  assertEquals(payload.message, "oops");
});
