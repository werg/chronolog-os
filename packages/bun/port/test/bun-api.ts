// What these programs use of Bun. They run inside Bun on Chronolog OS; the repository has no types of it, so each
// declares the global `Bun` as `BunApi`.
export interface Child {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  readonly killed: boolean;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly stdin: { write(data: string): number; end(): number | Promise<number> };
  readonly terminal?: { write(data: string): number; close(): void };
  kill(signal?: number): void;
}
export interface SpawnOptions {
  cwd?: string;
  env?: Record<string, string>;
  stdin?: "pipe" | Blob;
  stdout?: "pipe";
  stderr?: "pipe";
  onExit?: (child: Child, code: number | null, signal: number | undefined) => void;
  terminal?: { cols: number; rows: number; data?: (terminal: unknown, data: Uint8Array) => void };
}
interface Shell extends Promise<{ readonly exitCode: number }> {
  text(): Promise<string>;
  nothrow(): Shell;
  quiet(): Shell;
}
export interface BunApi {
  spawn(command: string[], options?: SpawnOptions): Child;
  spawnSync(command: string[]): { readonly stdout: Buffer; readonly exitCode: number; readonly success: boolean };
  sleep(milliseconds: number): Promise<void>;
  $(strings: TemplateStringsArray, ...values: unknown[]): Shell;
}
