// The order service's code upload (scripts/orders-code.mjs) against a stand-in for Lambda: it uploads
// only when the function runs something other than infra/order-service.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ORDERS_SOURCE, ordersCodeIsLive, ordersZip, uploadOrdersCode } from '../scripts/orders-code.mjs';

const fakeLambda = (liveZip) => {
  const calls = [];
  return {
    calls,
    send: async (command) => {
      const name = command.constructor.name;
      calls.push(name);
      if (name === 'GetFunctionCommand')
        return {
          Code: { Location: `data:application/zip;base64,${liveZip.toString('base64')}` },
          Configuration: { State: 'Active', LastUpdateStatus: 'Successful' }
        };
      if (name === 'GetFunctionConfigurationCommand') return { State: 'Active', LastUpdateStatus: 'Successful' };
      if (name === 'UpdateFunctionCodeCommand') return {};
      throw new Error(`unexpected ${name}`);
    }
  };
};

test('code already live is not uploaded again', async () => {
  const lambda = fakeLambda(ordersZip());
  assert.equal(await uploadOrdersCode(lambda), false, 'the same code is not uploaded again');
  assert.deepEqual(lambda.calls, ['GetFunctionCommand']);
});

test('different live code is replaced', async () => {
  const lambda = fakeLambda(ordersZip('package.json'));
  assert.equal(await uploadOrdersCode(lambda), true);
  assert.ok(lambda.calls.includes('UpdateFunctionCodeCommand'));
  assert.ok(readFileSync(ORDERS_SOURCE, 'utf8').length > 0);
});

test('a plan can ask whether the code is live without uploading it', async () => {
  const same = fakeLambda(ordersZip());
  const other = fakeLambda(ordersZip('package.json'));
  assert.equal(await ordersCodeIsLive(same), true);
  assert.equal(await ordersCodeIsLive(other), false);
  assert.deepEqual([...same.calls, ...other.calls], ['GetFunctionCommand', 'GetFunctionCommand']);
});

test('a plan stops before anything is uploaded or recorded', () => {
  const script = readFileSync('scripts/infra.mjs', 'utf8');
  const stop = script.indexOf('\nif (planOnly) {');
  assert.ok(stop > 0, 'the stop is at the top level, not inside the change set branch');
  assert.ok(stop < script.indexOf('writeFileSync(CONFIG'), 'before deployment.json is written');
  assert.ok(stop < script.indexOf('await uploadOrdersCode('), 'before the code is uploaded');
});

test('code that cannot be read back is uploaded', async () => {
  const lambda = fakeLambda(Buffer.from('not a zip'));
  assert.equal(await uploadOrdersCode(lambda), true);
});
