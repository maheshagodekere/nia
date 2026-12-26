import type { Hono } from 'hono';
import type { TelegramDispatchContext, TelegramUpdate } from './telegram.js';

export const SHELL_BUILTIN_COMMANDS = new Set(['start', 'help', 'status']);

export interface CapabilityMetadata {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly routePath: string;
}

export interface CapabilityCommand {
  readonly command: string;
  readonly description: string;
}

/**
 * Minimal Telegram update envelope exposed across Assistant Shell and Capability boundaries.
 */
export type TelegramUpdateEnvelope = TelegramUpdate;

export interface CapabilityTelegramSurface {
  readonly commands?: readonly CapabilityCommand[];
  readonly callbackPrefix?: string;
  /** Synchronous predicate evaluated in Capability registration order (first match wins). */
  match?(update: TelegramUpdateEnvelope): boolean;
  handleCommand?(
    command: string,
    args: string,
    update: TelegramUpdateEnvelope,
    ctx?: TelegramDispatchContext,
  ): Promise<void>;
  handleCallback?(
    callbackData: string,
    update: TelegramUpdateEnvelope,
    ctx?: TelegramDispatchContext,
  ): Promise<void>;
  handleMessage?(
    update: TelegramUpdateEnvelope,
    ctx?: TelegramDispatchContext,
  ): Promise<void>;
}

export interface CapabilityOpsAlert {
  readonly key: string;
  readonly severity: 'warning' | 'critical';
  readonly title?: string;
  readonly message: string;
}

export interface CapabilityStatus {
  readonly ok: boolean;
  readonly summary?: string;
  readonly detailLines?: readonly string[];
  readonly metrics?: Record<string, unknown>;
  readonly alerts?: readonly CapabilityOpsAlert[];
}

export interface Capability {
  readonly metadata: CapabilityMetadata;
  readonly telegram?: CapabilityTelegramSurface;
  readonly router?: Hono;
  start?(): Promise<void> | void;
  stop?(forceAbortSignal?: AbortSignal): Promise<void> | void;
  getStatus?(): Promise<CapabilityStatus> | CapabilityStatus;
}

export class CapabilityRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CapabilityRegistryError';
  }
}

export function validateCapabilities(capabilities: readonly Capability[]): void {
  const seenIds = new Set<string>();
  const seenCommands = new Map<string, string>();
  const seenPrefixes = new Map<string, string>();

  for (const capability of capabilities) {
    const id = capability.metadata.id.trim();
    if (!id) {
      throw new CapabilityRegistryError('Capability id must be non-empty');
    }
    if (seenIds.has(id)) {
      throw new CapabilityRegistryError(`Duplicate Capability id "${id}"`);
    }
    seenIds.add(id);

    const telegram = capability.telegram;
    if (!telegram) continue;

    if (telegram.commands) {
      for (const cmd of telegram.commands) {
        const normalized = cmd.command.replace(/^\/+/, '').toLowerCase();
        if (!normalized) {
          throw new CapabilityRegistryError(
            `Capability "${id}" declared an empty Telegram command`,
          );
        }
        if (SHELL_BUILTIN_COMMANDS.has(normalized)) {
          throw new CapabilityRegistryError(
            `Capability "${id}" command "/${normalized}" collides with Assistant Shell built-in command`,
          );
        }
        const existingOwner = seenCommands.get(normalized);
        if (existingOwner) {
          throw new CapabilityRegistryError(
            `Duplicate Telegram command "/${normalized}" declared by "${existingOwner}" and "${id}"`,
          );
        }
        seenCommands.set(normalized, id);
      }
    }

    if (telegram.callbackPrefix !== undefined) {
      const prefix = telegram.callbackPrefix;
      if (!prefix) {
        throw new CapabilityRegistryError(
          `Capability "${id}" declared an empty callbackPrefix`,
        );
      }
      const existingOwner = seenPrefixes.get(prefix);
      if (existingOwner) {
        throw new CapabilityRegistryError(
          `Duplicate Telegram callbackPrefix "${prefix}" declared by "${existingOwner}" and "${id}"`,
        );
      }
      seenPrefixes.set(prefix, id);
    }
  }
}
