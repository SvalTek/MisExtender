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

import type { JsonObject, JsonValue } from "../protocol.ts";

export interface CommandLogger {
  info(message: string, details?: JsonValue): void;
  warn(message: string, details?: JsonValue): void;
  error(message: string, details?: JsonValue): void;
  debug(message: string, details?: JsonValue): void;
}

export interface CommandEmitFn {
  (event: string, data?: JsonValue, requestId?: string): Promise<void>;
}

export interface CommandLifecycleContext {
  emit: CommandEmitFn;
  logger: CommandLogger;
  signal: AbortSignal;
}

export interface CommandExecutionContext extends CommandLifecycleContext {
  requestId: string;
  kind: string;
  data: JsonObject;
}

export type CommandOutcome =
  | { ok: true; result: JsonValue }
  | { ok: false; error: unknown };

export interface CommandDefinition {
  name: string;
  init?(ctx: CommandLifecycleContext): Promise<void> | void;
  beforeExecute?(ctx: CommandExecutionContext): Promise<void> | void;
  execute(ctx: CommandExecutionContext): Promise<JsonValue> | JsonValue;
  onSuccess?(
    ctx: CommandExecutionContext,
    result: JsonValue,
  ): Promise<void> | void;
  onError?(ctx: CommandExecutionContext, error: unknown): Promise<void> | void;
  afterExecute?(
    ctx: CommandExecutionContext,
    outcome: CommandOutcome,
  ): Promise<void> | void;
  dispose?(ctx: CommandLifecycleContext): Promise<void> | void;
}

export type CommandConstructor = new () => CommandDefinition;

const RESERVED_FILES = new Set([
  "command.ts",
  "mod.ts",
]);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isCommandDefinition(value: unknown): value is CommandDefinition {
  return isObjectRecord(value) &&
    typeof value.name === "string" &&
    typeof value.execute === "function";
}

function isCommandConstructor(value: unknown): value is CommandConstructor {
  return typeof value === "function";
}

function toImportUrl(moduleUrl: URL): string {
  return moduleUrl.href;
}

/**
 * Loads and instantiates command classes from the provided directory.
 * A command module must default-export a class with `{ name, execute(ctx) }`.
 */
export async function findBundledCommands(
  commandsDirUrl: URL,
): Promise<Map<string, CommandDefinition>> {
  const commands = new Map<string, CommandDefinition>();

  for await (const entry of Deno.readDir(commandsDirUrl)) {
    if (!entry.isFile || !entry.name.endsWith(".ts")) {
      continue;
    }
    if (RESERVED_FILES.has(entry.name)) {
      continue;
    }

    const moduleUrl = new URL(entry.name, commandsDirUrl);
    const mod = await import(toImportUrl(moduleUrl));
    if (!("default" in mod) || !isCommandConstructor(mod.default)) {
      throw new Error(
        `Command module '${entry.name}' must default-export a command class.`,
      );
    }

    const instance = new mod.default();
    if (!isCommandDefinition(instance)) {
      throw new Error(
        `Command module '${entry.name}' produced invalid command instance.`,
      );
    }
    if (commands.has(instance.name)) {
      throw new Error(`Duplicate command name '${instance.name}'.`);
    }
    commands.set(instance.name, instance);
  }

  return commands;
}

