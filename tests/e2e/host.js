import { test as base, expect } from '@playwright/test';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../../', import.meta.url));
const exec = promisify(execFile);
export const captures = path.join(root, 'artifacts', 'qa');

async function newTemp(prefix) {
  return mkdtemp(path.join(tmpdir(), 'daymark-e2e-' + prefix + '-'));
}

// Only remove directories created by this suite. Ledger and credential files stay in temp.
async function removeTemp(dir) {
  if (path.dirname(dir) !== tmpdir() || !path.basename(dir).startsWith('daymark-e2e-')) {
    throw Error('Unexpected test cleanup path');
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
}

export const test = base.extend({
  browserErrors: [async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await use(errors);
    expect(errors, 'Unhandled exceptions in the desktop view').toEqual([]);
  }, { auto: true }],
  hostBinary: [async ({}, use) => {
    const dir = await newTemp('build');
    try {
      const binary = path.join(dir, process.platform === 'win32' ? 'daymark.exe' : 'daymark');
      await exec('go', ['build', '-o', binary, '.'], { cwd: root, windowsHide: true });
      const help = await exec(binary, ['-h'], { windowsHide: true });
      if (!(help.stdout + help.stderr).includes('-sync-bind')) throw Error('Daymark tests require a loopback-only sync listener.');
      await mkdir(captures, { recursive: true });
      await use(binary);
    } finally {
      await removeTemp(dir);
    }
  }, { scope: 'worker', timeout: 120_000 }],

  host: isolatedHost,
  secondHost: isolatedHost
});

async function isolatedHost({hostBinary}, use) {
    const dir = await newTemp('ledger');
    const child = spawn(hostBinary, ['-no-open', '-data-dir', dir, '-port', '0', '-sync-port', '0', '-sync-bind', '127.0.0.1'],
      { cwd: root, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let hostError = '';
    const stopped = new Promise((resolve) => {
      child.once('error', err => { hostError = err.message; resolve(); });
      child.once('exit', resolve);
    });
    child.stderr.on('data', data => { hostError += data.toString(); });
    try {
      const deadline = Date.now() + 15_000;
      let info;
      while (Date.now() < deadline) {
        if (child.exitCode !== null || !child.pid) throw Error('Test host stopped: ' + hostError);
        try {
          info = JSON.parse(await readFile(path.join(dir, 'runtime.json'), 'utf8'));
          if (info.url && info.origin) break;
        } catch (err) {
          if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
        }
        await delay(60);
      }
      if (!info?.url || !info?.origin) throw Error('Isolated test host failed to start: ' + hostError);
      if (new URL(info.origin).hostname !== '127.0.0.1') throw Error('The test host must be bound to loopback.');
      if (info.syncPort !== 0) throw Error('A fresh profile must start with phone sync closed.');
      info.verifyListeners = async expected => {
        if (process.platform !== 'win32') return;
        const { stdout } = await exec('netstat.exe', ['-ano'], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
        const rows = stdout.split(/\r?\n/).map(line =>
          /^\s*TCP\s+(\S+)\s+(?:0\.0\.0\.0:0|\[::\]:0)\s+\S+\s+(\d+)\s*$/.exec(line)
        ).filter(match => match && Number(match[2]) === child.pid).map(match => match[1]);
        expect(rows).toEqual(expect.arrayContaining(expected.map(port => '127.0.0.1:' + port)));
        expect(rows).toHaveLength(expected.length);
      };
      await use(info);
    } finally {
      child.kill();
      await stopped;
      await removeTemp(dir);
    }
}

export { expect };

export async function capture(page, name, { fullPage = false } = {}) {
  await page.evaluate(() => document.fonts.ready);
  const visibleCopy = await page.evaluate(() => document.title + '\n' + document.body.innerText);
  expect(visibleCopy, 'Visible copy must retain its UTF-8 punctuation').not.toMatch(/Â·|Ã—|â(?:€™|€“|€¦)/);
  await page.waitForFunction(() => {
    const notice = document.querySelector('#notice');
    return !notice || getComputedStyle(notice).opacity === '0';
  }, null, { timeout: 8_000 });
  await page.screenshot({ path: path.join(captures, name + '.png'), animations: 'disabled', fullPage });
}

export async function ledgerState(page) {
  return page.evaluate(async () => (await import('/client.js')).client.request('GET', '/api/state'));
}
