import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:net';
import { readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isPortFree, releasePorts, reservationOwners, reservePorts } from '../src/services/ports.js';
import { temporaryFolder } from '../test-support/repo.js';

const A = 'cdcrew-aaaaaaaa-m1';
const B = 'cdcrew-aaaaaaaa-m2';
let folder;
beforeEach(() => { folder = temporaryFolder(); });
afterEach(() => folder.remove());
const free = async () => true;
const first = () => 0;

describe('port allocation', () => {
  it('gives ports from 20000 to 29999 and never one that another live member holds', async () => {
    expect(await reservePorts(folder.root, A, 2, { isFree: free, random: first })).toEqual([20000, 20001]);
    expect(await reservePorts(folder.root, B, 2, { isFree: free, random: first })).toEqual([20002, 20003]);
    expect(await reservePorts(folder.root, A, 1, { isFree: free, random: () => 0.99999 })).toEqual([29999]);
    expect(await reservePorts(folder.root, B, 1, { isFree: free, random: () => 0.99999 })).toEqual([20004]);
  });

  it('does not repeat between members that ask at the same moment', async () => {
    const all = await Promise.all(Array.from({ length: 8 }, (_, i) => reservePorts(folder.root, `cdcrew-aaaaaaaa-m${i}`, 3, { isFree: free, random: first })));
    expect(new Set(all.flat()).size).toBe(24);
  });

  it('skips a port that is in use', async () => {
    expect(await reservePorts(folder.root, A, 2, { isFree: async port => port !== 20000, random: first })).toEqual([20001, 20002]);
    expect(readdirSync(folder.root).sort()).toEqual(['20001', '20002']);
  });

  it('gives a released port again, and keeps the ones asked for', async () => {
    await reservePorts(folder.root, A, 3, { isFree: free, random: first });
    releasePorts(folder.root, A, [20001]);
    expect(await reservePorts(folder.root, B, 2, { isFree: free, random: first })).toEqual([20000, 20002]);
    expect(reservationOwners(folder.root)).toEqual([A, B]);
    releasePorts(folder.root, B);
    expect(readdirSync(folder.root)).toEqual(['20001']);
  });

  it('fails, holding nothing, when no port is left', async () => {
    await expect(reservePorts(folder.root, A, 1, { isFree: async () => false, random: first })).rejects.toThrow(/no free port/);
    expect(readdirSync(folder.root)).toEqual([]);
  });

  it('refuses a reservation it cannot read', () => {
    writeFileSync(path.join(folder.root, '20000'), 'someone');
    expect(() => reservationOwners(folder.root)).toThrow(/20000.*Compose project/);
  });

  it('refuses a bad owner or count', async () => {
    await expect(reservePorts(folder.root, 'x', 1)).rejects.toThrow(/Compose project/);
    await expect(reservePorts(folder.root, A, -1)).rejects.toThrow(/count/);
    await expect(reservePorts('relative', A, 1)).rejects.toThrow(/folder/);
  });

  it.each(['127.0.0.1', '0.0.0.0'])('sees a port held on %s as taken', async (host) => {
    const server = createServer();
    await new Promise(done => server.listen(0, host, done));
    const { port } = server.address();
    expect(await isPortFree(port)).toBe(false);
    await new Promise(done => server.close(done));
    expect(await isPortFree(port)).toBe(true);
  });
});
