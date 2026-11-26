import { spawn } from 'node:child_process';
import { ACS_OUTPUT_LIMIT, commandOutputLimit } from './acs-command.js';
import type { CommandOptions, CommandResult } from './types.js';

/** The workspace provider chooses confinement and environment; this owns child lifetime. */
export async function runLocalCommand(command: string, cwd: string, env: NodeJS.ProcessEnv, opts: CommandOptions): Promise<CommandResult> {
  opts.signal?.throwIfAborted();
  const timeoutMs = opts.timeoutMs ?? 60_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid timeoutMs');
  const outputLimit = commandOutputLimit(opts);
  const signal = opts.signal;
  return new Promise<CommandResult>((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', command], {
      env, cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let size = 0, failure: Error | undefined, cleanupFailure: NodeJS.ErrnoException | undefined;
    const kill = (error: Error) => {
      failure ??= error;
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (e) {
        const groupError = e as NodeJS.ErrnoException;
        if (groupError.code !== 'ESRCH' && (!cleanupFailure || cleanupFailure.code === 'EPERM')) cleanupFailure = groupError;
      }
    };
    const cancel = () => kill(new Error('Sandbox command aborted', { cause: signal?.reason }));
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    const timer = setTimeout(() => kill(new Error('Sandbox command timed out')), timeoutMs);
    for (const [stream, chunks] of [[child.stdout, stdout], [child.stderr, stderr]] as const) stream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > outputLimit) kill(new Error(outputLimit === ACS_OUTPUT_LIMIT ? 'Output exceeds 1 MiB' : `Output exceeds ${outputLimit} bytes`));
      else chunks.push(chunk);
    });
    child.on('error', error => { failure ??= error; });
    child.on('close', (code, terminated) => {
      clearTimeout(timer); signal?.removeEventListener('abort', cancel);
      // Darwin can report EPERM while the leader is exiting. At close it has
      // been reaped; suppress that error only if the group no longer exists.
      if (cleanupFailure?.code === 'EPERM' && child.pid) {
        try { process.kill(-child.pid, 0); }
        catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') cleanupFailure = undefined; }
      }
      if (failure) reject(cleanupFailure ? new AggregateError([failure, cleanupFailure], failure.message, { cause: failure }) : failure);
      else if (terminated) reject(new Error(`Sandbox command terminated: ${terminated}`));
      else resolve({ stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(), exitCode: code ?? 1 });
    });
  });
}
