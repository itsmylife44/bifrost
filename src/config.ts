import { z } from "zod";
import { readFileSync, existsSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { isWindows } from "./paths";
import { resolveSSHConfigForHost } from "./keys";

const SAFE_HOST_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9.\-]*[a-zA-Z0-9]$|^[a-zA-Z0-9]$/;
const SAFE_IPV6_PATTERN = /^[0-9a-fA-F:]+$/;
const SAFE_USER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_\-]*$/;

function isValidHost(host: string): boolean {
  if (host.includes(":")) {
    return SAFE_IPV6_PATTERN.test(host);
  }
  return SAFE_HOST_PATTERN.test(host);
}

export const BifrostServerSchema = z.object({
  host: z
    .string()
    .min(1)
    .max(253)
    .refine(
      (h) => isValidHost(h),
      { message: "Invalid host format. Use IP (v4/v6) or hostname without special characters." }
    ),
  user: z
    .string()
    .default("root")
    .refine(
      (u) => SAFE_USER_PATTERN.test(u),
      { message: "Invalid username format" }
    ),
  keyPath: z
    .string()
    .optional(),
  identitiesOnly: z
    .boolean()
    .optional(),
  originalHost: z
    .string()
    .optional(),
  keys: z
    .array(z.string())
    .optional(),
  port: z
    .number()
    .int()
    .positive()
    .default(22),
  connectTimeout: z
    .number()
    .int()
    .positive()
    .default(10),
  serverAliveInterval: z
    .number()
    .int()
    .positive()
    .default(30),
});

const BifrostServerEntrySchema = z.object({
  host: z
    .string()
    .min(1)
    .max(253)
    .refine(
      (h) => isValidHost(h),
      { message: "Invalid host format. Use IP (v4/v6) or hostname without special characters." }
    ),
  user: z
    .string()
    .optional()
    .refine(
      (u) => u === undefined || SAFE_USER_PATTERN.test(u),
      { message: "Invalid username format" }
    ),
  keyPath: z
    .string()
    .optional(),
  identitiesOnly: z
    .boolean()
    .optional(),
  keys: z
    .array(z.string())
    .optional(),
  port: z
    .number()
    .int()
    .positive()
    .optional(),
  connectTimeout: z
    .number()
    .int()
    .positive()
    .optional(),
  serverAliveInterval: z
    .number()
    .int()
    .positive()
    .optional(),
});

type BifrostServerEntry = z.infer<typeof BifrostServerEntrySchema>;

export type BifrostServerConfig = z.infer<typeof BifrostServerSchema>;

/** @deprecated Use BifrostServerSchema instead */
export const BifrostConfigSchema = BifrostServerSchema;
/** @deprecated Use BifrostServerConfig instead */
export type BifrostConfig = BifrostServerConfig;

const MultiServerRawSchema = z.object({
  servers: z.record(z.string(), z.union([BifrostServerEntrySchema, z.string()])),
  default: z.string().optional(),
});

export interface MultiServerConfig {
  servers: Record<string, BifrostServerConfig>;
  defaultServer: string;
}

function expandTildePath(filePath: string): string {
  if (filePath.startsWith("~/") || filePath.startsWith("~\\") || filePath === "~") {
    const rest = filePath.slice(1).replace(/^[/\\]/, "");
    return rest ? join(homedir(), rest) : homedir();
  }
  return filePath;
}

function validateKeyPath(keyPath: string): void {
  const expandedPath = expandTildePath(keyPath);

  if (!existsSync(expandedPath)) {
    throw new Error(`Key file not found: ${expandedPath}`);
  }

  try {
    const stats = statSync(expandedPath);

    if (!stats.isFile()) {
      throw new Error(`Key path ${expandedPath} is not a regular file`);
    }

    if (!isWindows()) {
      const mode = stats.mode;

      if (mode & 0o004) {
        throw new Error(
          `Key file ${expandedPath} is world-readable. Fix with: chmod 600 ${expandedPath}`
        );
      }

      if (mode & 0o040) {
        throw new Error(
          `Key file ${expandedPath} is group-readable. Fix with: chmod 600 ${expandedPath}`
        );
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Key")) {
      throw err;
    }
    throw new Error(`Failed to check key file permissions: ${err}`);
  }
}

function parseServerShorthandEntry(input: string): { host: string; user?: string; port?: number } {
  let user: string | undefined;
  let host: string;
  let port: number | undefined;

  let remainder = input;

  const atIndex = remainder.indexOf("@");
  if (atIndex !== -1) {
    user = remainder.slice(0, atIndex);
    remainder = remainder.slice(atIndex + 1);
  }

  // For IPv6 addresses (detected by >2 colons), skip port extraction
  // since bare IPv6 can't have a port suffix without brackets
  const isIPv6 = remainder.includes(":") && remainder.split(":").length > 2;

  if (!isIPv6) {
    const colonIndex = remainder.lastIndexOf(":");
    if (colonIndex !== -1) {
      const portStr = remainder.slice(colonIndex + 1);
      const parsedPort = Number(portStr);
      if (!Number.isNaN(parsedPort) && Number.isInteger(parsedPort) && parsedPort > 0) {
        port = parsedPort;
        remainder = remainder.slice(0, colonIndex);
      }
    }
  }

  host = remainder;

  if (!isValidHost(host)) {
    throw new Error(`Invalid host in shorthand "${input}": ${host}`);
  }
  if (user !== undefined && !SAFE_USER_PATTERN.test(user)) {
    throw new Error(`Invalid user in shorthand "${input}": ${user}`);
  }

  const result: { host: string; user?: string; port?: number } = { host };
  if (user !== undefined) {
    result.user = user;
  }
  if (port !== undefined) {
    result.port = port;
  }
  return result;
}

export function parseServerShorthand(input: string): { host: string; user: string; port: number } {
  const parsed = parseServerShorthandEntry(input);
  return {
    host: parsed.host,
    user: parsed.user ?? "root",
    port: parsed.port ?? 22,
  };
}

export function expandTildePathPublic(filePath: string): string {
  return expandTildePath(filePath);
}

function resolveServerEntry(
  _name: string,
  entry: BifrostServerEntry | string,
): BifrostServerConfig {
  const normalizedEntry: BifrostServerEntry = typeof entry === "string"
    ? parseServerShorthandEntry(entry)
    : entry;

  const sshConfig = resolveSSHConfigForHost(normalizedEntry.host);
  const resolved = BifrostServerSchema.parse({
    ...normalizedEntry,
    host: sshConfig.hostName || normalizedEntry.host,
    originalHost: sshConfig.hostName ? normalizedEntry.host : undefined,
    user: normalizedEntry.user ?? sshConfig.user,
    port: normalizedEntry.port ?? sshConfig.port,
    identitiesOnly: normalizedEntry.identitiesOnly ?? sshConfig.identitiesOnly,
    connectTimeout: normalizedEntry.connectTimeout ?? 10,
    serverAliveInterval: normalizedEntry.serverAliveInterval ?? 30,
  });

  if (resolved.keyPath) {
    resolved.keyPath = expandTildePath(resolved.keyPath);
    validateKeyPath(resolved.keyPath);
  }

  if (resolved.keys) {
    resolved.keys = resolved.keys.map((k) => {
      const expanded = expandTildePath(k);
      validateKeyPath(expanded);
      return expanded;
    });
  }
  return resolved;
}

function isLegacyFormat(rawJson: unknown): rawJson is Record<string, unknown> {
  return (
    typeof rawJson === "object" &&
    rawJson !== null &&
    "host" in rawJson &&
    typeof (rawJson as Record<string, unknown>)["host"] === "string"
  );
}

function parseLegacyConfig(rawJson: Record<string, unknown>): MultiServerConfig {
  const config = resolveServerEntry("default", BifrostServerEntrySchema.parse(rawJson));

  return {
    servers: { default: config },
    defaultServer: "default",
  };
}

function parseMultiServerConfig(rawJson: unknown): MultiServerConfig {
  const raw = MultiServerRawSchema.parse(rawJson);

  const servers: Record<string, BifrostServerConfig> = {};
  const serverNames = Object.keys(raw.servers);

  if (serverNames.length === 0) {
    throw new Error("Config must define at least one server in 'servers'");
  }

  for (const name of serverNames) {
    const entry = raw.servers[name];
    if (entry === undefined) continue;
    servers[name] = resolveServerEntry(name, entry);
  }

  const defaultServer = raw.default ?? serverNames[0];
  if (defaultServer === undefined) {
    throw new Error("Could not determine default server");
  }

  if (!(defaultServer in servers)) {
    throw new Error(`Default server "${defaultServer}" not found in servers`);
  }

  return {
    servers,
    defaultServer,
  };
}

export function parseConfig(configPath: string): MultiServerConfig {
  try {
    if (!existsSync(configPath)) {
      throw new Error(`Config file not found: ${configPath}`);
    }

    const rawContent = readFileSync(configPath, "utf-8");
    const rawJson: unknown = JSON.parse(rawContent);

    if (isLegacyFormat(rawJson)) {
      return parseLegacyConfig(rawJson as Record<string, unknown>);
    }

    return parseMultiServerConfig(rawJson);
  } catch (err) {
    if (err instanceof Error) {
      if (err.name === "ZodError") {
        const pathMatches = err.message.match(/"path":\s*\[\s*"([^"]+)"/g);
        if (pathMatches) {
          const fields = pathMatches
            .map((match) => {
              const fieldMatch = match.match(/"([^"]+)"$/);
              return fieldMatch ? fieldMatch[1] : null;
            })
            .filter((f) => f !== null) as string[];

          const uniqueFields = Array.from(new Set(fields));
          if (uniqueFields.length > 0) {
            throw new Error(`Missing required field(s): ${uniqueFields.join(", ")}`);
          }
        }

        throw new Error(`Invalid config: ${err.message}`);
      }

      if (
        err.message.startsWith("Key file") ||
        err.message.startsWith("Key path") ||
        err.message.startsWith("Failed to check") ||
        err.message.startsWith("Config file not found") ||
        err.message.startsWith("Invalid host") ||
        err.message.startsWith("Invalid user") ||
        err.message.startsWith("Default server") ||
        err.message.startsWith("Config must define")
      ) {
        throw err;
      }

      if (err instanceof SyntaxError) {
        throw new Error(`JSON parse error: ${err.message}`);
      }
    }

    throw err;
  }
}
