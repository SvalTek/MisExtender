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

// ─── Ipc Pipe Names ──────────────────────────────────────────────────────────

/** Pipe used by Lua to send requests to Deno. */
export const IPC_SERVER_PIPE_NAME = "\\\\.\\pipe\\MisExtenderServerPipe";
/** Pipe used by Deno to send responses/events back to Lua. */
export const IPC_CLIENT_PIPE_NAME = "\\\\.\\pipe\\MisExtenderClientPipe";

// ─── Internal Protocol Commands ──────────────────────────────────────────────

/** Internal message kind used by Lua client to drain queued outbound envelopes. */
export const INTERNAL_POLL_KIND = "__poll";
/** Default maximum number of queued envelopes returned per poll request. */
export const DEFAULT_POLL_MAX_MESSAGES = 8;
/** Log a warning each time queue size crosses this multiple. */
export const OUTBOUND_QUEUE_WARN_STEP = 100;
/** Maximum NDJSON frame size before multipart chunking is used. */
export const DEFAULT_MAX_FRAME_BYTES = 4096;

// ─── Command Config ──────────────────────────────────────────────────────────

function pathDirname(path: string): string {
  const normalized = path.replace(/[\\/]+$/, "");
  const lastSlash = Math.max(
    normalized.lastIndexOf("/"),
    normalized.lastIndexOf("\\"),
  );
  return lastSlash >= 0 ? normalized.slice(0, lastSlash) : ".";
}

function pathToDirFileUrl(path: string): URL {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
  const prefix = normalized.startsWith("/") ? "file://" : "file:///";
  return new URL(`${prefix}${normalized}/`);
}

function pathExists(path: string | URL): boolean {
  try {
    Deno.statSync(path);
    return true;
  } catch {
    return false;
  }
}

function commandsDirFromMainModule(): URL | null {
  try {
    const mainUrl = new URL(Deno.mainModule);
    if (mainUrl.protocol !== "file:") {
      return null;
    }
    return new URL("./commands/", mainUrl);
  } catch {
    return null;
  }
}

function commandsDirFromExe(): URL {
  const exeDir = pathDirname(Deno.execPath());
  return pathToDirFileUrl(`${exeDir}/commands`);
}

/**
 * Directory containing runtime command modules.
 *
 * Resolution order:
 * 1) `./commands` next to the current main module (good for `deno run main.ts`)
 * 2) `./commands` next to the compiled executable
 * 3) `./commands` in current working directory
 */
export const COMMANDS_DIR_URL = (() => {
  const fromMain = commandsDirFromMainModule();
  if (fromMain && pathExists(fromMain)) {
    return fromMain;
  }

  const exeDirUrl = commandsDirFromExe();
  if (pathExists(exeDirUrl)) {
    return exeDirUrl;
  }

  return pathToDirFileUrl(`${Deno.cwd()}/commands`);
})();
