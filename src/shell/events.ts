export interface ShellEvent {
  readonly id: string;
  readonly type: string;
  readonly data: unknown;
}

export type ShellEventListener = (event: ShellEvent) => void;

/**
 * In-process event fan-out owned by the Assistant Shell feeding `/api/events` SSE (ADR-0003).
 */
export interface ShellEventBus {
  emit(type: string, data: unknown): ShellEvent;
  subscribe(listener: ShellEventListener): () => void;
  listenerCount(): number;
}

export function formatSseEvent(event: ShellEvent): string {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

export function createShellEventBus(): ShellEventBus {
  const listeners = new Set<ShellEventListener>();
  let sequence = 0;

  return {
    emit(type: string, data: unknown): ShellEvent {
      sequence += 1;
      const event: ShellEvent = {
        id: String(sequence),
        type,
        data,
      };
      for (const listener of [...listeners]) {
        listener(event);
      }
      return event;
    },
    subscribe(listener: ShellEventListener): () => void {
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
