// Deployment-specific values stay on the machine, outside distributable assets.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';

const directory = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
let local;
try {
  local = JSON.parse(readFileSync(join(directory, 'tmux-agent-workbench', 'web-local.json'), 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') console.warn('Unable to read web-local.json. Local integrations are disabled.');
}

export const modelRouteFile = typeof local?.modelRouteFile === 'string' && isAbsolute(local.modelRouteFile)
  ? local.modelRouteFile : undefined;

export function traexLoginHosts() {
  const hosts = process.env.WORKBENCH_TRAEX_LOGIN_HOSTS?.split(',') ?? local?.traexLoginHosts;
  if (!Array.isArray(hosts)) return [];
  return hosts.filter((host) => typeof host === 'string' && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(host))
    .map((host) => host.toLowerCase());
}
