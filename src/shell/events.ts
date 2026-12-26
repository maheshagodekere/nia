/**
 * Extensible registry of SSE event names to JSON payload shapes.
 * Capabilities augment `ShellEventMap` (via TypeScript declaration merging) so
 * `src/shell/` stays completely free of `src/capabilities/*` imports (ADR-0003).
 */
export interface ShellEventMap {}

export type ShellEventType<TMap extends object = ShellEventMap> = Extract<keyof TMap, string>;

export type ShellEvent<TMap extends object = ShellEventMap> = {
  [K in ShellEventType<TMap>]: {
    readonly id: string;
    readonly type: K;
    readonly data: TMap[K];
  };
}[ShellEventType<TMap>];

export type ShellEventListener<TMap extends object = ShellEventMap> = (
  event: ShellEvent<TMap>,
) => void;

/**
 * In-process typed event fan-out owned by the Assistant Shell feeding `/api/events` SSE (ADR-0003).
 */
export interface ShellEventBus<TMap extends object = ShellEventMap> {
  emit<K extends ShellEventType<TMap>>(type: K, data: TMap[K]): ShellEvent<TMap>;
  subscribe(listener: ShellEventListener<TMap>): () => void;
  listenerCount(): number;
}

export function formatSseEvent<TMap extends object = ShellEventMap>(
  event: ShellEvent<TMap>,
): string {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

export function createShellEventBus<
  TMap extends object = ShellEventMap,
>(): ShellEventBus<TMap> {
  const listeners = new Set<ShellEventListener<TMap>>();
  let sequence = 0;

  return {
    emit<K extends ShellEventType<TMap>>(type: K, data: TMap[K]): ShellEvent<TMap> {
      sequence += 1;
      const event = {
        id: String(sequence),
        type,
        data,
      } as ShellEvent<TMap>;
      for (const listener of [...listeners]) {
        listener(event);
      }
      return event;
    },
    subscribe(listener: ShellEventListener<TMap>): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    listenerCount(): number {
      return listeners.size;
    },
  };
}
