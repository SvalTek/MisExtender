/**
 * Copyright (C) 2026 Theros <https://github.com/therosin>
 *
 * This file is part of MisExtender.
 *
 * MisExtender is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * MisExtender is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with MisExtender.  If not, see <https://www.gnu.org/licenses/>.
*/

import {
  type CommandDefinition,
  type CommandEmitFn,
  type CommandExecutionContext,
  type CommandLifecycleContext,
  type CommandLogger,
  findBundledCommands,
} from "./commands/command.ts";
import { COMMANDS_DIR_URL, INTERNAL_POLL_KIND } from "./constants.ts";
import {
  createErrorPayload,
  createMessage,
  ERROR_CODES,
  type ErrorCode,
  type JsonValue,
  type JsonObject,
  type MessageEnvelope,
  type MessageMeta,
} from "./protocol.ts";

export class CommandRuntimeError extends Error {
  readonly code: ErrorCode;
  readonly details?: JsonValue;

  constructor(code: ErrorCode, message: string, details?: JsonValue) {
    super(message);
    this.name = "CommandRuntimeError";
    this.code = code;
    this.details = details;
  }
}

function createDefaultLogger(): CommandLogger {
  return {
    info: (message, details) => console.info(message, details ?? ""),
    warn: (message, details) => console.warn(message, details ?? ""),
    error: (message, details) => console.error(message, details ?? ""),
    debug: (message, details) => console.debug(message, details ?? ""),
  };
}

async function safelyRunHook(hook: (() => Promise<void> | void) | undefined) {
  if (!hook) {
    return;
  }
  await hook();
}

interface CommandManagerOptions {
  commandsDirUrl?: URL | null;
  logger?: CommandLogger;
}

type PushEventEmitter = (
  kind: string,
  data?: JsonValue,
  requestId?: string,
) => Promise<void>;

export default class CommandManager {
  private readonly commands = new Map<string, CommandDefinition>();
  private readonly logger: CommandLogger;
  private readonly commandsDirUrl: URL | null;
  private pushEmitter: PushEventEmitter = async () => {};
  private readonly lifecycleAbort = new AbortController();

  constructor(options?: CommandManagerOptions) {
    this.logger = options?.logger ?? createDefaultLogger();
    this.commandsDirUrl = options && "commandsDirUrl" in options
      ? options.commandsDirUrl ?? null
      : COMMANDS_DIR_URL;
  }

  async initialise(): Promise<void> {
    if (this.commandsDirUrl) {
      const bundled = await findBundledCommands(this.commandsDirUrl);
      for (const command of bundled.values()) {
        this.registerCommand(command);
      }
    }

    const lifecycleCtx = this.createLifecycleContext();
    for (const command of this.commands.values()) {
      await safelyRunHook(command.init?.bind(command, lifecycleCtx));
    }
  }

  async dispose(): Promise<void> {
    this.lifecycleAbort.abort();
    const lifecycleCtx = this.createLifecycleContext();
    for (const command of this.commands.values()) {
      try {
        await safelyRunHook(command.dispose?.bind(command, lifecycleCtx));
      } catch (error) {
        this.logger.error(`Failed to dispose command '${command.name}'.`, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  registerCommand(command: CommandDefinition): void {
    if (command.name === INTERNAL_POLL_KIND) {
      throw new Error(
        `Command name '${INTERNAL_POLL_KIND}' is reserved for internal transport polling.`,
      );
    }
    if (this.commands.has(command.name)) {
      throw new Error(`Command already registered: ${command.name}`);
    }
    this.commands.set(command.name, command);
  }

  setPushEmitter(emitter: PushEventEmitter): void {
    this.pushEmitter = emitter;
  }

  private createLifecycleContext(): CommandLifecycleContext {
    const emit: CommandEmitFn = async (kind, data, requestId) => {
      await this.pushEmitter(kind, data, requestId);
    };
    return {
      emit,
      logger: this.logger,
      signal: this.lifecycleAbort.signal,
    };
  }

  private createExecutionContext(
    request: MessageEnvelope,
    signal: AbortSignal,
  ): CommandExecutionContext {
    const emit: CommandEmitFn = async (kind, data, requestId) => {
      await this.pushEmitter(kind, data, requestId);
    };

    const requestId = typeof request.data.id === "string" ? request.data.id : "";
    return {
      requestId,
      kind: request.kind,
      data: request.data,
      emit,
      logger: this.logger,
      signal,
    };
  }

  async executeRequest(request: MessageEnvelope): Promise<MessageEnvelope> {
    const command = this.commands.get(request.kind);
    const requestId = typeof request.data.id === "string" ? request.data.id : "";
    if (!command) {
      return createMessage(
        request.kind,
        {
          id: requestId,
          error: createErrorPayload(
            ERROR_CODES.UNKNOWN_COMMAND,
            `Unknown command '${request.kind}'.`,
            { kind: request.kind },
          ) as unknown as JsonValue,
        } as JsonObject,
        { error: true } as MessageMeta,
      );
    }

    const abortController = new AbortController();
    const execCtx = this.createExecutionContext(request, abortController.signal);

    try {
      await safelyRunHook(command.beforeExecute?.bind(command, execCtx));
      const result = await command.execute(execCtx);
      await safelyRunHook(command.onSuccess?.bind(command, execCtx, result));
      await safelyRunHook(
        command.afterExecute?.bind(command, execCtx, { ok: true, result }),
      );
      return createMessage(
        request.kind,
        {
          id: requestId,
          payload: result,
        } as JsonObject,
      );
    } catch (error) {
      try {
        await safelyRunHook(command.onError?.bind(command, execCtx, error));
      } catch (hookError) {
        this.logger.error(
          `onError hook failed for command '${command.name}'.`,
          {
            error: hookError instanceof Error
              ? hookError.message
              : String(hookError),
          },
        );
      }

      const normalizedError = this.normalizeError(error);
      try {
        await safelyRunHook(
          command.afterExecute?.bind(command, execCtx, {
            ok: false,
            error: normalizedError,
          }),
        );
      } catch (hookError) {
        this.logger.error(
          `afterExecute hook failed for command '${command.name}'.`,
          {
            error: hookError instanceof Error
              ? hookError.message
              : String(hookError),
          },
        );
      }

      return createMessage(
        request.kind,
        {
          id: requestId,
          error: createErrorPayload(
            normalizedError.code,
            normalizedError.message,
            normalizedError.details,
          ) as unknown as JsonValue,
        } as JsonObject,
        { error: true } as MessageMeta,
      );
    } finally {
      abortController.abort();
    }
  }

  private normalizeError(error: unknown): {
    code: ErrorCode;
    message: string;
    details?: JsonValue;
  } {
    if (error instanceof CommandRuntimeError) {
      return {
        code: error.code,
        message: error.message,
        details: error.details,
      };
    }

    if (error instanceof Error) {
      return {
        code: ERROR_CODES.COMMAND_ERROR,
        message: error.message,
      };
    }

    return {
      code: ERROR_CODES.COMMAND_ERROR,
      message: "Command failed with an unknown error.",
      details: { value: String(error) },
    };
  }
}
