export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}
export interface CommandOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Internal bounded binary inspection only; tools never expose this option. */
  maxOutputBytes?: number;
  /** Provider transport cancellation; remote execution termination is provider-specific. */
  signal?: AbortSignal;
}
export interface WorkspaceMounts {
  readonly agentDir: string;
  readonly workspaceDir: string;
}
/** Commands start with a scrubbed environment; isolation is provider-specific. */
export interface Sandbox {
  readonly sandboxId: string;
  /** Trusted direct host paths; omitted for command-only, namespaced sandboxes. */
  readonly mounts?: WorkspaceMounts;
  readonly commands: {
    run(cmd: string, opts?: CommandOptions): Promise<CommandResult>;
  };
}
export interface WorkspaceSession {
  readonly userId: string;
  readonly sandbox: Sandbox;
  readonly metadata?: Record<string, unknown>;
}
export interface WorkspaceProvider {
  readonly name: string;
  /** Provision persistent storage and the provider’s command runtime. */
  ensure(userId: string): Promise<WorkspaceSession>;
  /** Release runtime resources without deleting persistent workspace data. */
  release?(userId: string): Promise<void>;
  close?(): Promise<void>;
}
