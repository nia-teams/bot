import { quoteShell } from './shell-quote.js';
import type { CommandOptions, CommandResult, Sandbox } from './types.js';

export const ACS_OUTPUT_LIMIT = 1024 * 1024;
/** Process guardrails, NOT another filesystem/network sandbox. ACS + CSI is the isolation boundary. */
export const ACS_COMMAND_RUNNER = `import os,sys,json,subprocess,selectors,time,signal
p=json.loads(sys.argv[1])
cwd=os.path.realpath(p['cwd'])
roots=[os.path.realpath('/workspace'),os.path.realpath('/agent')]
if not any(os.path.commonpath([cwd,root])==root for root in roots):
 raise ValueError('cwd outside permitted mount')
# Pin the directory as this one-shot runner's cwd and validate what was
# opened. The shell inherits the same directory without resolving a path again.
fd=os.open(cwd,os.O_RDONLY|os.O_DIRECTORY)
try: os.fchdir(fd)
finally: os.close(fd)
cwd=os.getcwd()
if not any(os.path.commonpath([cwd,root])==root for root in roots):
 raise ValueError('cwd outside permitted mount')
proc=subprocess.Popen(['/bin/sh','-c',p['command']],
 env={'PATH':'/usr/bin:/bin','HOME':'/workspace'},stdin=subprocess.DEVNULL,
 stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
sel=selectors.DefaultSelector()
sel.register(proc.stdout,selectors.EVENT_READ,1);sel.register(proc.stderr,selectors.EVENT_READ,2)
deadline=time.monotonic()+p['timeoutMs']/1000
size=0
limit=p.get('maxOutputBytes',1048576)
try:
 while sel.get_map():
  remaining=deadline-time.monotonic()
  if remaining<=0: raise TimeoutError('Sandbox command timed out')
  for key,_ in sel.select(min(remaining,0.1)):
   data=os.read(key.fileobj.fileno(),65536)
   if not data: sel.unregister(key.fileobj);continue
   size+=len(data)
   if size>limit: raise ValueError('Output exceeds 1 MiB' if limit==1048576 else f'Output exceeds {limit} bytes')
   view=memoryview(data)
   while view: view=view[os.write(key.data,view):]
 remaining=deadline-time.monotonic()
 if remaining<=0: raise TimeoutError('Sandbox command timed out')
 code=proc.wait(timeout=remaining)
except (TimeoutError,subprocess.TimeoutExpired,ValueError) as error:
 sys.stderr.write(str(error)+'\\n');code=124 if isinstance(error,(TimeoutError,subprocess.TimeoutExpired)) else 125
finally:
 # Also stop descendants that outlive their shell (including on success).
 try:
  try: os.killpg(proc.pid,signal.SIGKILL)
  except ProcessLookupError: pass
  except PermissionError as error:
   # Darwin may stop counting the leader as signalable before it's waitable.
   # Allow bounded time to reap it, then require the whole group to be gone.
   try: proc.wait(timeout=1)
   except subprocess.TimeoutExpired: raise error from None
   try: os.killpg(proc.pid,0)
   except ProcessLookupError: pass
   else: raise
  proc.wait()
 finally: sel.close()
sys.exit(code if code>=0 else 128-code)`;

export function commandOutputLimit(options: CommandOptions = {}): number {
  const limit = options.maxOutputBytes ?? ACS_OUTPUT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > Math.ceil(20 * 1024 * 1024 / 3) * 4 + 1024) throw new Error('Invalid output limit');
  return limit;
}

export function acsCommandOptions(options: CommandOptions = {}): Required<Pick<CommandOptions, 'cwd' | 'timeoutMs'>> {
  const cwd = options.cwd ?? '/workspace', timeoutMs = options.timeoutMs ?? 60_000;
  if (typeof cwd !== 'string' || cwd.includes('\0') || cwd.includes('\\') || cwd.split('/').includes('..') ||
      !['/workspace', '/agent'].some(root => cwd === root || cwd.startsWith(`${root}/`))) throw new Error('Invalid sandbox cwd');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000) throw new Error('Invalid timeoutMs (1..60000)');
  return { cwd, timeoutMs };
}

export function nativeAcsCommand(command: string, options: CommandOptions = {}): string {
  if (typeof command !== 'string' || command.includes('\0')) throw new Error('Invalid sandbox command');
  const { cwd, timeoutMs } = acsCommandOptions(options);
  // Clear the launcher's environment too, before Python/user code can load anything from it.
  return `/usr/bin/env -i PATH=/usr/bin:/bin HOME=/workspace /usr/bin/python3 -I -c ${quoteShell(ACS_COMMAND_RUNNER)} ${quoteShell(JSON.stringify({ command, cwd, timeoutMs, ...(options.maxOutputBytes === undefined ? {} : { maxOutputBytes: commandOutputLimit(options) }) }))}`;
}

export async function runNativeAcsCommand(raw: Sandbox, command: string, options: CommandOptions = {}): Promise<CommandResult> {
  const validated = acsCommandOptions(options);
  options.signal?.throwIfAborted();
  const result = await raw.commands.run(nativeAcsCommand(command, { ...options, ...validated }), { ...options, ...validated });
  const limit = commandOutputLimit(options);
  if (Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > limit) throw new Error(limit === ACS_OUTPUT_LIMIT ? 'Output exceeds 1 MiB' : `Output exceeds ${limit} bytes`);
  return result;
}
