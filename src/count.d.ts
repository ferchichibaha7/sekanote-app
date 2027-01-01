export function counter(o: {
  url: string; app: string; on: string; version?: string; from?: string; allowed?: boolean;
}): { start(): void; did(name: string, n?: number): void; off: boolean };
