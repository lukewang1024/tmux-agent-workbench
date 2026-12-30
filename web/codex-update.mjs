import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { codexUpdatePrompt, compareCodexVersions } from './codex.mjs';
import { processEnvironment, sameProcess } from './history.mjs';
import { Failure, secret, workbenchState } from './state.mjs';

const run = promisify(execFile);
const installOrigin = 'https://releases.openai.com/codex';
const toolsPath = '/usr/bin:/bin';
const targetPlatform = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
const networkKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE'];
const activeStates = new Set(['checking', 'installing']);
const retryStates = new Set(['failed', 'cancelled', 'busy']);
const lifetime = 15 * 60_000;
export const validCodexUpdateTicket = (ticket) => typeof ticket === 'string' && /^[A-Za-z0-9_-]{43}$/.test(ticket);

async function ownedJson(path, uid) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const details = await file.stat();
    if (!details.isFile() || details.uid !== uid || details.mode & 0o022) return null;
    const data = Buffer.alloc(4097);
    const { bytesRead } = await file.read(data);
    return bytesRead < data.length ? JSON.parse(data.toString('utf8', 0, bytesRead)) : null;
  } finally { await file.close(); }
}

async function standalonePackage(release, root, uid) {
  if (dirname(release) !== join(root, 'releases')) return null;
  const binary = join(release, 'bin/codex');
  const [manifest, info] = await Promise.all([ownedJson(join(release, 'codex-package.json'), uid), lstat(binary)]);
  const target = targetPlatform + '-unknown-linux-musl';
  if (manifest?.layoutVersion !== 1 || manifest.variant !== 'codex' || manifest.entrypoint !== 'bin/codex'
      || manifest.target !== target || compareCodexVersions(manifest.version, manifest.version) !== 0
      || basename(release) !== manifest.version + '-' + target || !info.isFile() || info.uid !== uid
      || info.mode & 0o022 || !(info.mode & 0o100)) return null;
  return { release, binary, version: manifest.version, inode: info.ino, device: info.dev };
}

async function selectedPackage(installation) {
  const { root, launcher, uid } = installation;
  const current = join(root, 'current');
  const link = await readlink(launcher);
  if (await realpath(dirname(resolve(dirname(launcher), link))) !== await realpath(join(current, 'bin'))) return null;
  // The visible launcher must follow the installer's selection, including on
  // a later update. A link directly to one version is a pinned binary.
  const visible = resolve(dirname(launcher), link);
  if (basename(visible) !== 'codex' || basename(dirname(visible)) !== 'bin'
      || basename(dirname(dirname(visible))) !== 'current'
      || await realpath(dirname(dirname(dirname(visible)))) !== root) return null;
  const selected = await standalonePackage(await realpath(current), root, uid);
  return selected?.binary === await realpath(launcher) ? selected : null;
}

async function inspectInstallation({ identity, screen }, prompt) {
  if (process.platform !== 'linux' || !targetPlatform || !prompt.standalone || !identity
      || !screen.tty?.startsWith('/dev/pts/') || !await sameProcess(identity)) return null;
  const uid = process.getuid();
  const proc = '/proc/' + identity.pid;
  const [actualTty, status, executable, running, env] = await Promise.all([
    readlink(proc + '/fd/0'), readFile(proc + '/stat', 'utf8'), readlink(proc + '/exe'),
    stat(proc + '/exe'), processEnvironment(identity.pid, {}),
  ]);
  const [state, , group, , tty, foreground] = status.slice(status.lastIndexOf(')') + 1).trim().split(/\s+/);
  if (running.uid !== uid || actualTty !== screen.tty || !tty || tty === '0'
      || group !== foreground || ['T', 't', 'Z'].includes(state) || !env('HOME')) return null;
  const home = await realpath(env('HOME'));
  if (home !== await realpath(homedir())) return null;
  const profile = await realpath(env('CODEX_HOME') || join(home, '.codex'));
  if (!profile.startsWith(home + sep)) return null;
  const root = join(profile, 'packages/standalone');
  const bin = join(home, '.local/bin');
  const launcher = join(bin, 'codex');
  if (await realpath(root) !== root || await realpath(join(root, 'releases')) !== join(root, 'releases')
      || await realpath(bin) !== bin) return null;
  const installation = { profile, root, bin, launcher, uid };
  const [pkg, selected, cached] = await Promise.all([
    standalonePackage(dirname(dirname(executable)), root, uid),
    selectedPackage(installation),
    ownedJson(join(profile, 'version.json'), uid).catch(() => null),
    access('/usr/bin/flock', constants.X_OK),
  ]);
  if (pkg?.binary !== executable || pkg.inode !== running.ino || pkg.device !== running.dev
      || pkg.version !== prompt.current || !selected || !await sameProcess(identity)) return null;
  if (selected.version === prompt.current && (cached?.latest_version !== prompt.target
      || cached.dismissed_version === prompt.target)) return null;
  return { ...installation, pkg, selected };
}

function installationId(installation) {
  const { root, pkg } = installation;
  return JSON.stringify([root, pkg.release, pkg.device, pkg.inode]);
}

function result(offer, job) {
  const { current, target, ticket } = offer;
  const retry = retryStates.has(job?.phase) ? (job.retry ||= secret()) : undefined;
  return { current, target, ticket: retry || ticket, phase: job?.phase || 'available', ...(job?.installed && { installed: job.installed }) };
}

async function vendorFile(url, env, signal, output) {
  const { stdout } = await run('/usr/bin/curl', ['-q', '-fsS', '--proto', '=https', '--max-time', '25',
    '--max-filesize', '1048576', ...(output ? ['-o', output] : []), url], { env, signal, maxBuffer: 1048576 });
  return stdout;
}

async function confirmedVersion(installation, env) {
  const selected = await selectedPackage(installation).catch(() => null);
  if (!selected) return null;
  const { stdout } = await run(selected.binary, ['--version'], { env, cwd: '/', timeout: 4000, maxBuffer: 1024 }).catch(() => ({}));
  return stdout?.trim() === 'codex-cli ' + selected.version ? selected.version : null;
}

export class CodexUpdates {
  offers = new Map();
  jobs = new Map();

  async observe(key, context) {
    const previous = this.offers.get(key);
    const job = previous && this.jobs.get(previous.installation.root);
    if (job && job.offer.ticket === previous.ticket && job.phase !== 'busy') {
      if (job.phase !== 'installed' || (await selectedPackage(previous.installation).catch(() => null))?.version === job.installed) {
        return result(previous, job);
      }
      if (this.jobs.get(previous.installation.root) === job) this.jobs.delete(previous.installation.root);
    }
    const prompt = codexUpdatePrompt(context.screen);
    if (!prompt || context.entry.kind !== 'codex' || context.entry.thread) return null;
    const installation = await inspectInstallation(context, prompt).catch(() => null);
    const { current, target } = prompt;
    if (!installation) return { current, target, phase: 'manual' };
    if (compareCodexVersions(installation.selected.version, target) >= 0) {
      const installed = await confirmedVersion(installation, { PATH: toolsPath, CODEX_HOME: installation.profile });
      return installed ? { current, target, installed, phase: 'installed' } : { current, target, phase: 'unconfirmed' };
    }
    if (installation.selected.version !== current) return { current, target, phase: 'stale' };
    if (activeStates.has(this.jobs.get(installation.root)?.phase)) return { current, target, phase: 'busy' };
    if (job?.phase === 'busy' && job.offer.ticket === previous.ticket) return result(previous, job);
    const binding = installationId(installation);
    const ticket = previous?.binding === binding && previous.current === current && previous.target === target
      ? previous.ticket : secret();
    const offer = { current, target, ticket, installation, binding, touched: Date.now() };
    this.offers.set(key, offer);
    return result(offer);
  }

  async change(key, ticket, action, read) {
    const changed = () => new Failure(409, 'The Codex update prompt or installation changed.', 'codex_update_changed');
    let offer = this.offers.get(key);
    if (!offer || !['start', 'cancel'].includes(action)) throw changed();
    const { root } = offer.installation;
    const existing = this.jobs.get(root);
    const sameJob = existing?.offer.ticket === offer.ticket;
    if (action === 'cancel') {
      if (ticket !== offer.ticket || !sameJob || existing.phase !== 'checking') throw changed();
      existing.phase = 'cancelled';
      existing.abort.abort();
      return result(offer, existing);
    }
    if (sameJob && ticket === offer.ticket) return result(offer, existing);
    if (ticket !== (sameJob ? existing.retry : offer.ticket) || !validCodexUpdateTicket(ticket)) throw changed();
    const valid = async () => {
      const context = await read();
      const prompt = codexUpdatePrompt(context.screen);
      if (context.entry.thread || prompt?.current !== offer.current || prompt?.target !== offer.target) return false;
      const installation = await inspectInstallation(context, prompt).catch(() => null);
      return installation && installationId(installation) === offer.binding && installation.selected.version === offer.current;
    };
    if (!await valid() || this.offers.get(key)?.ticket !== offer.ticket) throw changed();
    const latest = this.jobs.get(root);
    if (latest && (latest !== existing || activeStates.has(latest.phase))) {
      return latest.offer.ticket === ticket ? result(latest.offer, latest)
        : { current: offer.current, target: offer.target, phase: 'busy' };
    }
    offer = { ...offer, ticket, touched: Date.now() };
    this.offers.set(key, offer);
    const job = { offer, phase: 'checking', abort: new AbortController(), finished: 0 };
    this.jobs.set(root, job);
    void this.install(job, valid).catch(() => {
      if (job.phase !== 'cancelled') job.phase = job.phase === 'installing' ? 'unconfirmed' : 'failed';
    }).finally(() => { job.finished = Date.now(); });
    return result(offer, job);
  }

  async install(job, valid) {
    const { offer, abort } = job;
    const { installation, target } = offer;
    const scratch = await mkdtemp(join(tmpdir(), 'workbench-codex-updater-'));
    try {
      const env = Object.fromEntries(networkKeys.flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
      Object.assign(env, { HOME: scratch, PATH: toolsPath + ':' + installation.bin, CODEX_HOME: installation.profile,
        CODEX_INSTALL_DIR: installation.bin, CODEX_NON_INTERACTIVE: '1', CODEX_INSTALL_IF_CURRENT: '1',
        CODEX_UPDATE_FROM_RELEASE: basename(installation.pkg.release) });
      // The native updater follows the stable channel. Check that the version
      // offered by this pane still matches it before allowing any install.
      const latest = JSON.parse(await vendorFile(installOrigin + '/channels/latest', env, abort.signal)).tag_name;
      if (latest !== 'rust-v' + target) { job.phase = 'stale'; return; }
      const installer = join(scratch, 'install.sh');
      await vendorFile(installOrigin + '/install.sh', env, abort.signal, installer);
      const lockDirectory = join(workbenchState, 'codex-updates');
      await mkdir(lockDirectory, { recursive: true, mode: 0o700 });
      const lock = join(lockDirectory, createHash('sha256').update(installation.root).digest('hex') + '.lock');
      if (!await valid()) { if (!abort.signal.aborted) job.phase = 'stale'; return; }
      if (abort.signal.aborted) return;
      job.phase = 'installing';
      const command = run('/usr/bin/flock', ['--no-fork', '-n', '-E', '75', lock, '/bin/sh', installer, '--release', 'latest'],
        { env, cwd: '/', timeout: 10 * 60_000, maxBuffer: 128 * 1024 });
      command.child.stdin.on('error', () => {});
      command.child.stdin.end();
      const error = await command.then(() => null, (error) => error);
      if (error?.code === 75) { job.phase = 'busy'; return; }
      const installed = await confirmedVersion(installation, env);
      if (!error && compareCodexVersions(installed, target) >= 0) {
        job.phase = 'installed';
        job.installed = installed;
      } else job.phase = error && !error.killed && installed === offer.current ? 'failed' : 'unconfirmed';
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }

  cleanup() {
    const expiration = Date.now() - lifetime;
    for (const [root, job] of this.jobs) if (job.finished && job.finished < expiration) this.jobs.delete(root);
    for (const [key, offer] of this.offers) if (offer.touched < expiration && !this.jobs.has(offer.installation.root)) this.offers.delete(key);
  }

  close() {
    for (const job of this.jobs.values()) {
      if (job.phase === 'checking') {
        job.phase = 'cancelled';
        job.abort.abort();
      }
    }
  }
}
