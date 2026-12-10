// Run by the deploy job after the site is published: puts infra/order-service.mjs live when it differs
// from what the function runs. The function's settings (window, causes, secret) stay with
// `npm run infra -- orders` on Otto. See scripts/orders-code.mjs.
import { LambdaClient } from '@aws-sdk/client-lambda';
import { ORDERS_FUNCTION, uploadOrdersCode } from './orders-code.mjs';

const lambda = new LambdaClient({ region: 'us-east-1' });
const uploaded = await uploadOrdersCode(lambda);
console.log(`${ORDERS_FUNCTION}: ${uploaded ? 'code uploaded' : 'code already live'}`);
