import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DEFAULT_HOST_SCRIPT = fileURLToPath(new URL('./host.mjs', import.meta.url));
const URL_LINE_PATTERN = /^(https?:\/\/127\.0\.0\.1:\d+\/\S*)$/;

function detectPiCliPath() {
  if (process.env.PI_CLI) return process.env.PI_CLI;
  const entry = process.argv[1];
  if (typeof entry === 'string' && entry.includes('pi-coding-agent') && existsSync(entry)) {
    return entry;
  }
  return undefined;
}

/**
 * Manages launching and cleanly stopping an interactive Stage web cockpit host
 * child process from inside a Pi TUI extension command.
 */
export function createStageLauncher({
  hostScript = DEFAULT_HOST_SCRIPT,
  spawnFn = spawn,
  startupTimeoutMs = 10_000,
  shutdownTimeoutMs = 2_500,
} = {}) {
  let child = null;
  let liveUrl = null;
  let liveCwd = null;
  let starting = null;

  function clear() {
    child = null;
    liveUrl = null;
    liveCwd = null;
  }

  function status() {
    return {
      running: Boolean(child && liveUrl),
      url: liveUrl || null,
      pid: child?.pid ?? null,
      cwd: liveCwd || null,
    };
  }

  async function terminateChild(target) {
    if (!target) return;
    if (target.exitCode !== null || target.signalCode !== null) return;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      target.once('exit', done);
      const timer = setTimeout(() => {
        try { target.kill(); } catch { /* process already gone */ }
        done();
      }, shutdownTimeoutMs);
      try {
        if (target.connected && typeof target.send === 'function') {
          target.send({ type: 'shutdown' });
        } else {
          target.kill();
        }
      } catch {
        try { target.kill(); } catch { /* process already gone */ }
      }
    });
  }

  async function open({ cwd = process.cwd(), env = {} } = {}) {
    if (child && liveUrl) {
      return { url: liveUrl, pid: child.pid ?? null, cwd: liveCwd, alreadyRunning: true };
    }
    if (starting) return starting;

    const detectedPiCli = detectPiCliPath();
    const mergedEnv = {
      ...process.env,
      ...(detectedPiCli ? { PI_CLI: detectedPiCli } : {}),
      STAGE_CWD: cwd,
      ...env,
    };

    const spawned = spawnFn(process.execPath, [hostScript], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: mergedEnv,
    });
    child = spawned;
    liveCwd = cwd;

    starting = new Promise((resolve, reject) => {
      let settled = false;
      let stdoutBuf = '';
      let stderrText = '';

      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        starting = null;
        if (err) {
          if (child === spawned) clear();
          reject(err);
        } else {
          resolve(result);
        }
      };

      const onLine = (line) => {
        const match = URL_LINE_PATTERN.exec(line.trim());
        if (!match) return;
        liveUrl = match[1];
        // Detach IPC channel reference once startup succeeds? Keep IPC for clean /stage stop.
        finish(null, { url: liveUrl, pid: spawned.pid ?? null, cwd, alreadyRunning: false });
      };

      spawned.stdout?.setEncoding('utf8');
      spawned.stdout?.on('data', (chunk) => {
        stdoutBuf += chunk;
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) onLine(line);
      });

      spawned.stderr?.setEncoding('utf8');
      spawned.stderr?.on('data', (chunk) => {
        if (stderrText.length < 4096) stderrText += chunk;
      });

      spawned.once('error', (error) => {
        finish(error instanceof Error ? error : new Error(String(error)));
      });

      spawned.on('exit', (code, signal) => {
        const wasSame = child === spawned;
        if (wasSame) clear();
        if (!settled) {
          const detail = stderrText.trim();
          finish(new Error(detail || `STAGE_LAUNCH_FAILED (exit=${code ?? signal ?? 'unknown'})`));
        }
      });

      const timer = setTimeout(() => {
        const detail = stderrText.trim();
        void terminateChild(spawned);
        finish(new Error(detail || 'STAGE_LAUNCH_TIMEOUT'));
      }, startupTimeoutMs);
    });

    return starting;
  }

  async function stop() {
    const activeStarting = starting;
    if (activeStarting) {
      try { await activeStarting; } catch { /* failed startup already cleaned up */ }
    }
    const target = child;
    if (!target) return { stopped: false };
    clear();
    await terminateChild(target);
    return { stopped: true };
  }

  return { open, stop, status };
}
