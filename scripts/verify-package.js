import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const npm = process.env.npm_execpath;
if (!npm) throw new Error('Run this check with npm run test:package');

const directory = mkdtempSync(join(tmpdir(), 'swagger-mcp-package-'));
try {
  const [artifact] = process.argv.slice(2);
  let tarball = artifact && resolve(artifact);
  if (!tarball) {
    const packed = execFileSync(process.execPath, [
      npm, 'pack', '--json', '--pack-destination', directory,
    ], { encoding: 'utf8' });
    const [{ filename }] = JSON.parse(packed);
    tarball = join(directory, filename);
  }
  execFileSync(process.execPath, [
    npm, 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', directory, tarball,
  ], { stdio: 'inherit' });

  const executable = process.platform === 'win32' ? 'swagger-mcp.cmd' : 'swagger-mcp';
  execFileSync(process.execPath, ['--test'], {
    env: { ...process.env, SWAGGER_MCP_ENTRY: join(directory, 'node_modules', '.bin', executable) },
    stdio: 'inherit',
  });
} finally {
  rmSync(directory, { force: true, recursive: true });
}
