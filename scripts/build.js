import { chmod, cp, rm } from 'node:fs/promises';

const source = new URL('../src/', import.meta.url);
const dist = new URL('../dist/', import.meta.url);
await rm(dist, { recursive: true, force: true });
await cp(source, dist, { recursive: true });
await chmod(new URL('server.js', dist), 0o755);
