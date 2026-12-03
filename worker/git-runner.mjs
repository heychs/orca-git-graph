// Runs git for a workspace: directly on this machine, or over SSH on the host that owns it.
// Orca's plugin workers always run on the desktop, so a workspace served by `orca serve` (or an
// SSH host) is reached with the user's own `ssh` and its keys/agent.
import { execFile, spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'

const GIT_CONFIG = [
  '--no-pager',
  '-c', 'color.ui=never',
  '-c', 'core.quotepath=false',
  '-c', 'log.showSignature=false',
  '-c', 'advice.detachedHead=false'
]

const MAX_OUTPUT = 48 * 1024 * 1024
const MARK = '@@ORCAGG:'
const ERR_END = '@@ORCAGG-END@@'

/** POSIX single-quote; also safe for zsh/bash, and fish via `sh -c`. */
export function shq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/** Splits extra ssh options ("-p 2222 -i '~/my key'") into argv words. */
export function splitArgs(text) {
  const out = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(text || ''))) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

/**
 * @typedef {{ kind: 'local', cwd: string } |
 *   { kind: 'ssh', host: string, cwd: string, sshOptions: string[], multiplex: boolean }} GitTarget
 * @typedef {{ code: number, out: string, err: string }} GitResult
 */

/** Runs several git commands (argv arrays without `git`) and returns one result per command. */
export async function runGit(target, commands, { timeoutMs = 60000, signal, stopOnError = false } = {}) {
  if (target.kind === 'local') return runLocal(target, commands, { timeoutMs, signal, stopOnError })
  return runSsh(target, commands, { timeoutMs, signal, stopOnError })
}

async function runLocal(target, commands, { timeoutMs, signal, stopOnError }) {
  const results = []
  for (const args of commands) {
    const res = await new Promise((resolve) => {
      execFile(
        'git',
        [...GIT_CONFIG, ...args],
        {
          cwd: target.cwd,
          maxBuffer: MAX_OUTPUT,
          timeout: timeoutMs,
          signal,
          windowsHide: true,
          env: childEnv({ GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' })
        },
        (error, stdout, stderr) => {
          const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
          resolve({ code, out: String(stdout), err: String(stderr || (error && !stderr ? error.message : '')) })
        }
      )
    })
    results.push(res)
    if (stopOnError && res.code !== 0) break
  }
  return results
}

/** Builds the POSIX script run remotely: for each command, its stdout, a marker with the exit
 *  code, its stderr, and an end marker. */
export function buildRemoteScript(cwd, commands, stopOnError) {
  const lines = [
    'export GIT_TERMINAL_PROMPT=0 GIT_EDITOR=true GIT_MERGE_AUTOEDIT=no',
    `cd ${shq(cwd)} 2>/dev/null || { printf '%s97@@\\n%s\\n' ${shq(MARK)} ${shq(ERR_END)}; exit 0; }`,
    'e=$(mktemp 2>/dev/null || echo "/tmp/orca-gg.$$"); trap \'rm -f "$e"\' EXIT'
  ]
  for (const args of commands) {
    const call = ['git', ...GIT_CONFIG, ...args].map((a, i) => (i === 0 ? a : shq(a))).join(' ')
    lines.push(
      `${call} </dev/null 2>"$e"; rc=$?; printf '\\n%s%s@@\\n' ${shq(MARK)} "$rc"; cat "$e"; printf '\\n%s\\n' ${shq(ERR_END)}`
    )
    if (stopOnError) lines.push('[ "$rc" -eq 0 ] || exit 0')
  }
  return lines.join('\n')
}

/**
 * Orca starts plugin workers with a trimmed environment. On Windows that drops PROGRAMDATA and
 * friends, and Windows OpenSSH stops before printing anything (exit 255) when it cannot find
 * %PROGRAMDATA%\\ssh. Fill the standard, non-secret Windows folders back in for child programs.
 */
export function childEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  if (process.platform !== 'win32') return env
  const has = (k) => Object.keys(env).some((key) => key.toUpperCase() === k)
  const set = (k, v) => {
    if (!has(k.toUpperCase()) && v) env[k] = v
  }
  const drive = env.SYSTEMDRIVE || env.SystemDrive || 'C:'
  set('ProgramData', `${drive}\\ProgramData`)
  set('ALLUSERSPROFILE', `${drive}\\ProgramData`)
  set('ProgramFiles', `${drive}\\Program Files`)
  set('ProgramFiles(x86)', `${drive}\\Program Files (x86)`)
  set('ProgramW6432', `${drive}\\Program Files`)
  set('CommonProgramFiles', `${drive}\\Program Files\\Common Files`)
  set('PUBLIC', `${drive}\\Users\\Public`)
  if (env.USERPROFILE) set('HOME', env.USERPROFILE)
  return env
}

/** Every `ssh` program on PATH, in the order a plain `ssh` lookup would try them. */
export function sshCandidatesOnPath() {
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean)
  const names = process.platform === 'win32' ? ['ssh.exe', 'ssh.com', 'ssh.cmd', 'ssh.bat', 'ssh'] : ['ssh']
  const found = []
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name)
      try {
        if (existsSync(full) && statSync(full).isFile()) found.push(full)
      } catch {}
    }
  }
  return found
}

/**
 * The ssh program to run: the `sshPath` setting, else on Windows the system OpenSSH (a shim or
 * another ssh earlier on PATH can fail silently there), else `ssh` from PATH.
 */
export function resolveSshProgram(configured) {
  const setting = String(configured || '').trim()
  if (setting) return setting
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows'
    const system = path.join(root, 'System32', 'OpenSSH', 'ssh.exe')
    if (existsSync(system)) return system
  }
  return 'ssh'
}

/** ssh options shared by every call: no prompts, short connect timeout, optional multiplexing. */
export function sshBaseArgs(target) {
  return [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    ...(target.multiplex && process.platform !== 'win32'
      ? ['-o', 'ControlMaster=auto', '-o', 'ControlPath=~/.ssh/orca-gg-%C', '-o', 'ControlPersist=180']
      : []),
    ...target.sshOptions,
    target.host
  ]
}

/** Runs a raw command (for diagnostics): ssh with the plugin's options, or a local program. */
export function runRaw(program, args, timeoutMs = 20000, stdin = null, env = childEnv()) {
  return new Promise((resolve) => {
    const started = Date.now()
    let child
    try {
      child = spawn(program, args, { windowsHide: true, env, stdio: [stdin == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
      if (stdin != null) {
        child.stdin.on('error', () => {})
        child.stdin.end(stdin)
      }
    } catch (e) {
      return resolve({ code: null, out: '', err: String(e.message), ms: 0 })
    }
    let out = ''
    let err = ''
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs)
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: null, out, err: err + String(e.message), ms: Date.now() - started })
    })
    child.on('close', (code, sig) => {
      clearTimeout(timer)
      resolve({ code: sig ? `signal ${sig}` : code, out, err, ms: Date.now() - started })
    })
  })
}

function runSsh(target, commands, { timeoutMs, signal, stopOnError }) {
  const script = buildRemoteScript(target.cwd, commands, stopOnError)
  // The script goes in on stdin to `sh -s`: no quoting through the local command line (Windows
  // ssh.exe re-parses it) or the remote login shell (bash, zsh, fish). Every git call inside reads
  // </dev/null so none of them eats the rest of the script.
  const args = [...sshBaseArgs(target), 'sh -s']
  return new Promise((resolve, reject) => {
    const child = spawn(target.sshProgram || 'ssh', args, { windowsHide: true, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] })
    child.stdin.on('error', () => {})
    child.stdin.end(`${script}\nexit 0\n`)
    let out = ''
    let err = ''
    let size = 0
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs)
    const onAbort = () => child.kill('SIGTERM')
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d) => {
      size += d.length
      if (size > MAX_OUTPUT) child.kill('SIGTERM')
      else out += d
    })
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(new SshError(`Could not start ssh: ${e.message}`, 'ssh_missing'))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      const parsed = splitRemoteOutput(out)
      if (parsed.length === 0) {
        const message = err.trim() || (code === 255 ? `${target.sshProgram || 'ssh'} exited with code 255 and printed nothing. Run Diagnostics to check which ssh program is used.` : '')
        return reject(
          new SshError(message || `ssh exited with code ${code} and no output`, code === 255 ? 'ssh_failed' : 'remote_failed')
        )
      }
      if (parsed.length === 1 && parsed[0].code === 97 && parsed[0].out === '') {
        return reject(new SshError(`The folder ${target.cwd} does not exist on ${target.host}`, 'remote_path'))
      }
      resolve(parsed)
    })
  })
}

export class SshError extends Error {
  constructor(message, kind) {
    super(message)
    this.kind = kind
  }
}

/** Splits marked stdout into per-command results. */
export function splitRemoteOutput(out) {
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`\\n?${esc(MARK)}(\\d+)@@\\n([\\s\\S]*?)\\n?${esc(ERR_END)}\\n`, 'g')
  const results = []
  let last = 0
  let m
  while ((m = re.exec(out))) {
    results.push({ code: Number(m[1]), out: out.slice(last, m.index), err: m[2].trim() })
    last = re.lastIndex
  }
  return results
}

/** Runs a POSIX shell script on an SSH target (sent on stdin to `sh -s`). */
export function runShellScript(target, script, { timeoutMs = 60000 } = {}) {
  return runRaw(target.sshProgram || 'ssh', [...sshBaseArgs(target), 'sh -s'], timeoutMs, `${script}\nexit 0\n`)
}
