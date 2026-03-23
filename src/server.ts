/**
 * Copyright (C) 2026 Theros <https://github.com/therosin>
 */

import CommandManager from "./commandManager.ts";
import net, { type Server as NetServer, type Socket } from "node:net";
import {
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_POLL_MAX_MESSAGES,
  INTERNAL_POLL_KIND,
  IPC_CLIENT_PIPE_NAME,
  IPC_SERVER_PIPE_NAME,
  OUTBOUND_QUEUE_WARN_STEP,
} from "./constants.ts";
import {
  createErrorPayload,
  createMessage,
  decodeEnvelopeLine,
  encodeEnvelope,
  ERROR_CODES,
  type JsonObject,
  type JsonValue,
  type MessageEnvelope,
  ProtocolValidationError,
  splitEnvelopeForWire,
} from "./protocol.ts";

interface IPCServerOptions {
  requestPipeName?: string;
  responsePipeName?: string;
  commandManager?: CommandManager;
  logger?: Pick<Console, "log" | "warn" | "error" | "debug">;
  maxFrameBytes?: number;
}

interface MultipartState {
  kind: string;
  parts: string[];
  received: number;
  total: number;
  meta?: MessageEnvelope["meta"];
}

class PipeWriter {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly socket: Socket,
    private readonly maxFrameBytes: number,
  ) {}

  writeMessage(envelope: MessageEnvelope): Promise<void> {
    const frames = splitEnvelopeForWire(envelope, this.maxFrameBytes);
    for (const frame of frames) {
      const payload = `${encodeEnvelope(frame)}\n`;
      this.writeChain = this.writeChain.then(() =>
        new Promise<void>((resolve, reject) => {
          this.socket.write(payload, "utf8", (error?: Error | null) => {
            if (error) {
              reject(error);
              return;
            }
            resolve();
          });
        })
      );
    }
    return this.writeChain;
  }
}

export class IPCServer {
  private readonly requestPipeName: string;
  private readonly responsePipeName: string;
  private readonly commandManager: CommandManager;
  private readonly maxFrameBytes: number;

  private requestListener: NetServer | null = null;
  private responseListener: NetServer | null = null;
  private requestSocket: Socket | null = null;
  private responseSocket: Socket | null = null;
  private writer: PipeWriter | null = null;
  private running = false;
  private readLoopPromise: Promise<void> | null = null;
  private readonly outboundQueue: MessageEnvelope[] = [];
  private nextQueueWarnDepth = OUTBOUND_QUEUE_WARN_STEP;
  private readonly multipartInbound = new Map<string, MultipartState>();
  private readonly logger: Pick<Console, "log" | "warn" | "error" | "debug">;

  constructor(options?: IPCServerOptions) {
    this.requestPipeName = options?.requestPipeName ?? IPC_SERVER_PIPE_NAME;
    this.responsePipeName = options?.responsePipeName ?? IPC_CLIENT_PIPE_NAME;
    this.commandManager = options?.commandManager ?? new CommandManager();
    this.logger = options?.logger ?? console;
    this.maxFrameBytes = options?.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  }

  private log(message: string, details?: unknown): void {
    if (details === undefined) {
      this.logger.log(`[MisExtender] ${message}`);
      return;
    }
    this.logger.log(`[MisExtender] ${message}`, details);
  }

  private warn(message: string, details?: unknown): void {
    if (details === undefined) {
      this.logger.warn(`[MisExtender] ${message}`);
      return;
    }
    this.logger.warn(`[MisExtender] ${message}`, details);
  }

  private error(message: string, details?: unknown): void {
    if (details === undefined) {
      this.logger.error(`[MisExtender] ${message}`);
      return;
    }
    this.logger.error(`[MisExtender] ${message}`, details);
  }

  async start(): Promise<void> {
    this.log("Server starting...");
    try {
      await this.commandManager.initialise();
      this.requestListener = net.createServer({ allowHalfOpen: false });
      this.responseListener = net.createServer({ allowHalfOpen: false });

      await Promise.all([
        this.listenServer(this.requestListener, this.requestPipeName),
        this.listenServer(this.responseListener, this.responsePipeName),
      ]);

      const [requestSocket, responseSocket] = await Promise.all([
        this.acceptSingleConnection(this.requestListener),
        this.acceptSingleConnection(this.responseListener),
      ]);
      this.requestSocket = requestSocket;
      this.responseSocket = responseSocket;
      this.writer = new PipeWriter(responseSocket, this.maxFrameBytes);

      this.commandManager.setPushEmitter(async (kind, data, requestId) => {
        await this.sendEvent(kind, data, requestId);
      });

      this.running = true;
      this.readLoopPromise = this.readLoop();
      await this.readLoopPromise;
    } catch (error) {
      this.error("Server crashed.", error);
      throw error;
    } finally {
      await this.stop();
    }
  }

  async stop(): Promise<void> {
    if (!this.running && !this.requestListener && !this.responseListener) {
      return;
    }
    this.running = false;
    this.requestSocket?.destroy();
    this.responseSocket?.destroy();
    await Promise.all([
      this.closeServer(this.requestListener),
      this.closeServer(this.responseListener),
    ]);
    this.requestSocket = null;
    this.responseSocket = null;
    this.requestListener = null;
    this.responseListener = null;
    this.writer = null;
    this.readLoopPromise = null;
    this.outboundQueue.length = 0;
    this.multipartInbound.clear();
    this.nextQueueWarnDepth = OUTBOUND_QUEUE_WARN_STEP;
    await this.commandManager.dispose();
  }

  private listenServer(server: NetServer, pipeName: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(pipeName);
    });
  }

  private closeServer(server: NetServer | null): Promise<void> {
    if (!server || !server.listening) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private acceptSingleConnection(server: NetServer): Promise<Socket> {
    return new Promise<Socket>((resolve, reject) => {
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onConnection = (socket: Socket) => {
        cleanup();
        resolve(socket);
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Pipe listener closed before client connected."));
      };
      const cleanup = () => {
        server.off("error", onError);
        server.off("connection", onConnection);
        server.off("close", onClose);
      };
      server.once("error", onError);
      server.once("connection", onConnection);
      server.once("close", onClose);
    });
  }

  private enqueueEnvelope(envelope: MessageEnvelope): void {
    this.outboundQueue.push(envelope);
    const depth = this.outboundQueue.length;
    if (depth >= this.nextQueueWarnDepth) {
      this.warn("Outbound queue depth increased.", { depth });
      while (this.nextQueueWarnDepth <= depth) {
        this.nextQueueWarnDepth += OUTBOUND_QUEUE_WARN_STEP;
      }
    }
  }

  private drainOutboundQueue(maxMessages: number): MessageEnvelope[] {
    const count = Math.max(0, Math.min(maxMessages, this.outboundQueue.length));
    if (count === 0) {
      return [];
    }
    return this.outboundQueue.splice(0, count);
  }

  private extractPollMax(data: JsonObject): number {
    const rawMax = typeof data.max === "number" ? data.max : undefined;
    if (rawMax === undefined || !Number.isFinite(rawMax)) {
      return DEFAULT_POLL_MAX_MESSAGES;
    }
    return Math.max(1, Math.floor(rawMax));
  }

  private async readLoop(): Promise<void> {
    if (!this.requestSocket) {
      throw new Error("Request connection has not been established.");
    }

    await new Promise<void>((resolve, reject) => {
      let pending = "";
      const socket = this.requestSocket!;
      socket.setEncoding("utf8");

      const handleChunk = (chunk: string) => {
        pending += chunk;
        let newlineIndex = pending.indexOf("\n");
        while (newlineIndex >= 0) {
          let line = pending.slice(0, newlineIndex);
          pending = pending.slice(newlineIndex + 1);
          if (line.endsWith("\r")) {
            line = line.slice(0, -1);
          }
          this.handleLine(line);
          newlineIndex = pending.indexOf("\n");
        }
      };

      const onData = (chunk: string | Uint8Array) => {
        if (!this.running) {
          return;
        }
        handleChunk(
          typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
        );
      };

      const onClose = () => {
        const finalLine = pending.trim();
        if (finalLine.length > 0) {
          this.handleLine(finalLine);
        }
        cleanup();
        resolve();
      };

      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };

      const cleanup = () => {
        socket.off("data", onData);
        socket.off("close", onClose);
        socket.off("end", onClose);
        socket.off("error", onError);
      };

      socket.on("data", onData);
      socket.once("close", onClose);
      socket.once("end", onClose);
      socket.once("error", onError);
    });
  }

  private handleLine(line: string): void {
    if (line.trim().length === 0) {
      return;
    }

    let envelope: MessageEnvelope;
    try {
      envelope = decodeEnvelopeLine(line);
    } catch (error) {
      const details = error instanceof ProtocolValidationError
        ? error.details
        : { rawLine: line };
      void this.sendEvent(
        "protocol_error",
        createErrorPayload(
          ERROR_CODES.BAD_ENVELOPE,
          error instanceof Error ? error.message : "Malformed envelope.",
          details,
        ) as unknown as JsonObject,
      );
      return;
    }

    void this.handleInboundEnvelope(envelope).catch((error) => {
      this.error("Inbound handling failed.", error);
    });
  }

  private async handleInboundEnvelope(envelope: MessageEnvelope): Promise<void> {
    const reassembled = this.reassembleMultipart(envelope);
    if (!reassembled) {
      return;
    }
    await this.dispatchRequest(reassembled);
  }

  private multipartKey(envelope: MessageEnvelope): string {
    const id = typeof envelope.data.id === "string" ? envelope.data.id : "";
    return `${envelope.kind}|${id}`;
  }

  private reassembleMultipart(envelope: MessageEnvelope): MessageEnvelope | null {
    if (!envelope.meta?.multipart) {
      return envelope;
    }
    const part = typeof envelope.meta.part === "number" ? envelope.meta.part : -1;
    const total = typeof envelope.meta.total === "number" ? envelope.meta.total : 0;
    const chunk = typeof envelope.meta.chunk === "string" ? envelope.meta.chunk : null;
    if (part < 0 || total <= 0 || !chunk) {
      this.warn("Dropping malformed multipart envelope.", envelope.meta);
      return null;
    }

    const key = this.multipartKey(envelope);
    const state = this.multipartInbound.get(key) ?? {
      kind: envelope.kind,
      parts: new Array(total),
      received: 0,
      total,
      meta: envelope.meta,
    };
    if (!state.parts[part]) {
      state.parts[part] = chunk;
      state.received += 1;
    }
    this.multipartInbound.set(key, state);

    if (state.received < state.total) {
      return null;
    }

    this.multipartInbound.delete(key);
    const dataJson = state.parts.join("");
    let data: JsonObject;
    try {
      data = JSON.parse(dataJson) as JsonObject;
    } catch {
      this.warn("Dropping multipart envelope with invalid assembled data.", { key });
      return null;
    }
    const meta = { ...state.meta };
    delete meta.multipart;
    delete meta.part;
    delete meta.total;
    delete meta.eof;
    delete meta.chunk;
    return {
      kind: state.kind,
      data,
      meta,
    };
  }

  private async dispatchRequest(envelope: MessageEnvelope): Promise<void> {
    if (!this.writer) {
      return;
    }

    if (envelope.kind === INTERNAL_POLL_KIND && envelope.meta?.internal === true) {
      const maxMessages = this.extractPollMax(envelope.data);
      const messages = this.drainOutboundQueue(maxMessages);
      await this.writer.writeMessage(
        createMessage(
          INTERNAL_POLL_KIND,
          {
            id: envelope.data.id ?? "",
            messages: messages as unknown as JsonValue,
          } as JsonObject,
          { internal: true },
        ),
      );
      return;
    }

    const response = await this.commandManager.executeRequest(envelope);
    this.enqueueEnvelope(response);
  }

  private asEnvelopeData(data: JsonValue | undefined, requestId?: string): JsonObject {
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const copy = { ...(data as JsonObject) };
      if (requestId && typeof copy.id !== "string") {
        copy.id = requestId;
      }
      return copy;
    }
    return {
      id: requestId ?? "",
      payload: data ?? null,
    };
  }

  private async sendEvent(
    kind: string,
    data?: JsonValue,
    requestId?: string,
  ): Promise<void> {
    if (!this.running) {
      return;
    }
    this.enqueueEnvelope(
      createMessage(kind, this.asEnvelopeData(data, requestId)),
    );
  }
}
