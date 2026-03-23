export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

export const ERROR_CODES = {
  BAD_ENVELOPE: "BAD_ENVELOPE",
  UNKNOWN_COMMAND: "UNKNOWN_COMMAND",
  COMMAND_ERROR: "COMMAND_ERROR",
  INTERNAL_ERROR: "INTERNAL_ERROR",
  TIMEOUT_CLIENT_SIDE: "TIMEOUT_CLIENT_SIDE",
} as const;

export type ErrorCode = typeof ERROR_CODES[keyof typeof ERROR_CODES];

export interface ErrorPayload {
  [key: string]: JsonValue | undefined;
  code: ErrorCode;
  message: string;
  details?: JsonValue;
}

export interface MessageMeta {
  [key: string]: JsonValue | undefined;
  internal?: boolean;
  error?: boolean;
  multipart?: boolean;
  part?: number;
  total?: number;
  eof?: boolean;
  chunk?: string;
}

export interface MessageEnvelope {
  kind: string;
  data: JsonObject;
  meta?: MessageMeta;
}

export class ProtocolValidationError extends Error {
  readonly code: ErrorCode;
  readonly details?: JsonValue;

  constructor(
    message: string,
    options?: { code?: ErrorCode; details?: JsonValue },
  ) {
    super(message);
    this.name = "ProtocolValidationError";
    this.code = options?.code ?? ERROR_CODES.BAD_ENVELOPE;
    this.details = options?.details;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  if (isRecord(value)) {
    return Object.values(value).every(isJsonValue);
  }
  return false;
}

function asString(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ProtocolValidationError(
      `Field '${fieldName}' must be a non-empty string.`,
      { details: { fieldName } },
    );
  }
  return value;
}

function asData(value: unknown): JsonObject {
  if (!isRecord(value)) {
    throw new ProtocolValidationError("Field 'data' must be an object.", {
      details: { fieldName: "data" },
    });
  }
  if (!isJsonValue(value)) {
    throw new ProtocolValidationError(
      "Field 'data' must be valid JSON data.",
      { details: { fieldName: "data" } },
    );
  }
  return value as JsonObject;
}

function asMeta(value: unknown): MessageMeta | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value) || !isJsonValue(value)) {
    throw new ProtocolValidationError("Field 'meta' must be a JSON object.", {
      details: { fieldName: "meta" },
    });
  }
  return value as MessageMeta;
}

export function decodeEnvelopeLine(line: string): MessageEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new ProtocolValidationError("Invalid JSON payload.", {
      details: { line },
    });
  }

  if (!isRecord(parsed)) {
    throw new ProtocolValidationError("Envelope must be a JSON object.");
  }

  const kind = asString(parsed.kind, "kind");
  const data = asData(parsed.data);
  const meta = asMeta(parsed.meta);

  return { kind, data, meta };
}

export function encodeEnvelope(envelope: MessageEnvelope): string {
  return JSON.stringify(envelope);
}

export function createErrorPayload(
  code: ErrorCode,
  message: string,
  details?: JsonValue,
): ErrorPayload {
  return { code, message, details };
}

export function createMessage(
  kind: string,
  data: JsonObject,
  meta?: MessageMeta,
): MessageEnvelope {
  return { kind, data, meta };
}

export function splitEnvelopeForWire(
  envelope: MessageEnvelope,
  maxFrameBytes: number,
): MessageEnvelope[] {
  const encoded = encodeEnvelope(envelope);
  if (encoded.length <= maxFrameBytes) {
    return [envelope];
  }

  const baseData: JsonObject = { id: envelope.data.id ?? "" };
  const dataJson = JSON.stringify(envelope.data);

  const frameOverhead = encodeEnvelope({
    kind: envelope.kind,
    data: baseData,
    meta: {
      ...envelope.meta,
      multipart: true,
      part: 0,
      total: 1,
      chunk: "",
    },
  }).length;
  const chunkSize = Math.max(128, maxFrameBytes - frameOverhead - 2);
  const parts: string[] = [];
  for (let i = 0; i < dataJson.length; i += chunkSize) {
    parts.push(dataJson.slice(i, i + chunkSize));
  }

  return parts.map((chunk, index) => ({
    kind: envelope.kind,
    data: baseData,
    meta: {
      ...envelope.meta,
      multipart: true,
      part: index,
      total: parts.length,
      chunk,
    },
  }));
}
