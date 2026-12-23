// The order service's code: one file, infra/order-service.mjs, shipped as index.mjs in a zip. Used by
// `npm run infra -- orders` on Otto and by the deploy job on every push to main, so a merged change to the
// service goes live like the site does (Jamie, 2026-12-10: "this needs a fix so you can deploy all this stuff").
//
// It compares the source with what the function runs now, read back from Lambda, and uploads only when
// they differ: zips made on different machines differ byte for byte, so their hashes can't be compared.
import { GetFunctionCommand, UpdateFunctionCodeCommand, waitUntilFunctionUpdatedV2 } from '@aws-sdk/client-lambda';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ORDERS_FUNCTION = 'things4good-orders';
export const ORDERS_SOURCE = 'infra/order-service.mjs';

export function ordersZip(source = ORDERS_SOURCE) {
  const dir = mkdtempSync(join(tmpdir(), 't4g-orders-'));
  try {
    copyFileSync(source, join(dir, 'index.mjs'));
    execFileSync('zip', ['-q', '-X', 'code.zip', 'index.mjs'], { cwd: dir });
    return readFileSync(join(dir, 'code.zip'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// index.mjs as the function runs it now, or null when it can't be read back.
async function liveSource(lambda, FunctionName) {
  const { Code } = await lambda.send(new GetFunctionCommand({ FunctionName }));
  const response = await fetch(Code.Location);
  if (!response.ok) return null;
  const dir = mkdtempSync(join(tmpdir(), 't4g-orders-live-'));
  try {
    const zip = join(dir, 'live.zip');
    writeFileSync(zip, Buffer.from(await response.arrayBuffer()));
    return execFileSync('unzip', ['-p', zip, 'index.mjs'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Whether the function already runs this source. Reads only.
export async function ordersCodeIsLive(lambda, { FunctionName = ORDERS_FUNCTION, source = ORDERS_SOURCE } = {}) {
  return (await liveSource(lambda, FunctionName)) === readFileSync(source, 'utf8');
}

// Uploads the code when it differs from what the function runs. Returns true when it uploaded.
export async function uploadOrdersCode(lambda, { FunctionName = ORDERS_FUNCTION, source = ORDERS_SOURCE } = {}) {
  if (await ordersCodeIsLive(lambda, { FunctionName, source })) return false;
  await lambda.send(new UpdateFunctionCodeCommand({ FunctionName, ZipFile: ordersZip(source) }));
  await waitUntilFunctionUpdatedV2({ client: lambda, maxWaitTime: 120 }, { FunctionName });
  return true;
}
