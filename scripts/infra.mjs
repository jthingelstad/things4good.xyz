// Deploy one of the four stacks in infra/generated/ from this Mac, as the cloud-engineer identity
// (it refuses any other), through a change set it prints before executing.
//
//   npm run infra -- certificate   the certificate; prints both validation CNAMEs (apex and www) for
//                                  Namecheap, and again on a rerun until they are in place
//   npm run infra -- site          the site; gives the distribution things4good.xyz and
//                                  www.things4good.xyz once the certificate is ISSUED
//   npm run infra -- delivery      the role CI assumes; print its ARN for the AWS_DEPLOY_ROLE_ARN variable
//   npm run infra -- orders        the order service: its stack, then its code (infra/order-service.mjs),
//                                  then a read-only check that it reaches Grist. The order window follows
//                                  site.json's orders
//   add --plan to print the change set (and for orders, whether the code would be uploaded) and stop
//
// Each run records the stack's outputs in infra/deployment.json.
import { ACMClient, DescribeCertificateCommand } from '@aws-sdk/client-acm';
import {
  CloudFormationClient,
  CreateChangeSetCommand,
  DeleteChangeSetCommand,
  DescribeChangeSetCommand,
  DescribeStackResourceCommand,
  DescribeStacksCommand,
  ExecuteChangeSetCommand,
  waitUntilChangeSetCreateComplete,
  waitUntilStackCreateComplete,
  waitUntilStackUpdateComplete
} from '@aws-sdk/client-cloudformation';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { ordersCodeIsLive, uploadOrdersCode } from './orders-code.mjs';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isOpen, WINDOWS } from '../infra/order-service.mjs';

const CONFIG = 'infra/deployment.json';
const config = JSON.parse(readFileSync(CONFIG, 'utf8'));
const [name] = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const planOnly = process.argv.includes('--plan');
if (!['certificate', 'site', 'delivery', 'orders'].includes(name))
  throw new Error('Usage: npm run infra -- certificate|site|delivery|orders [--plan]');

const region = config.region;
const identity = await new STSClient({ region }).send(new GetCallerIdentityCommand({}));
if (identity.Account !== config.account || !identity.Arn.includes(':assumed-role/ProjectsCloudEngineer/'))
  throw new Error(`Run as the cloud-engineer identity, not ${identity.Arn}`);

const cfn = new CloudFormationClient({ region, maxAttempts: 5 });
const StackName = config.stacks[name];
const describe = async (stackName) =>
  (await cfn.send(new DescribeStacksCommand({ StackName: stackName })).catch(() => ({ Stacks: [] }))).Stacks[0];
const outputs = (stack) => Object.fromEntries((stack?.Outputs ?? []).map((o) => [o.OutputKey, o.OutputValue]));

let parameters = [];
if (name === 'site') {
  let arn = '';
  if (config.certificateArn) {
    const cert = await new ACMClient({ region }).send(new DescribeCertificateCommand({ CertificateArn: config.certificateArn }));
    arn = cert.Certificate.Status === 'ISSUED' ? config.certificateArn : '';
    console.log(`Certificate ${cert.Certificate.Status}${arn ? '' : ': the distribution stays on its CloudFront domain'}`);
  }
  const { OrdersOriginDomain } = outputs(await describe(config.stacks.orders));
  if (!OrdersOriginDomain) throw new Error('Deploy the orders stack first: the site points /api/ at its function URL.');
  parameters = [
    { ParameterKey: 'CertificateArn', ParameterValue: arn },
    { ParameterKey: 'OrdersOriginDomain', ParameterValue: OrdersOriginDomain }
  ];
}
if (name === 'orders') {
  const { orders } = JSON.parse(readFileSync('src/_data/site.json', 'utf8'));
  const { window, closes = '', goldenTicket = false } = orders ?? {};
  if (!WINDOWS.includes(window)) throw new Error(`site.json orders.window must be one of ${WINDOWS.join(', ')}`);
  // An open window needs a closing time with its offset, so it shuts on its own.
  if (isOpen(window) && !(/[+-]\d{2}:\d{2}$|Z$/.test(closes) && Date.parse(closes) > Date.now()))
    throw new Error(`site.json orders.closes must be a future time with its offset, like 2026-11-15T23:59:00-06:00`);
  // The order form's checkboxes send these names, and the service takes only these.
  const causes = JSON.parse(readFileSync('src/_data/causes.json', 'utf8')).list.map((cause) => cause.grist);
  if (causes.some((name) => typeof name !== 'string' || !name || name.includes('|')))
    throw new Error('Every cause in causes.json needs `grist`, its name in the Orders.Causes list, with no "|" in it');
  parameters = [
    { ParameterKey: 'DistributionId', ParameterValue: config.distributionId },
    { ParameterKey: 'OrdersWindow', ParameterValue: window },
    { ParameterKey: 'OrdersCloses', ParameterValue: closes },
    { ParameterKey: 'OrdersGoldenTicket', ParameterValue: goldenTicket === true ? 'true' : 'false' },
    { ParameterKey: 'OrdersCauses', ParameterValue: causes.join('|') }
  ];
  console.log(`Orders: ${window}${isOpen(window) ? ` until ${closes}` : ''}${goldenTicket === true ? ', Golden Tickets on' : ', Golden Tickets off'} (site.json orders)`);
  console.log(`Causes: ${causes.join(', ')} (causes.json)`);
}
if (name === 'delivery') {
  const site = outputs(await describe(config.stacks.site));
  parameters = Object.entries({
    SiteStack: config.stacks.site,
    SiteBucket: site.SiteBucket,
    DistributionId: site.DistributionId
  }).map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue }));
}

// A plan run against a stack that does not exist yet leaves a REVIEW_IN_PROGRESS placeholder, which
// only a CREATE change set can use. A first create that failed leaves ROLLBACK_COMPLETE, which nothing
// can update: the stack has to be deleted first.
const found = await describe(StackName);
if (found?.StackStatus === 'ROLLBACK_COMPLETE')
  throw new Error(`${StackName} is ROLLBACK_COMPLETE from a failed first create. Delete the stack, then rerun.`);
const existing = found?.StackStatus === 'REVIEW_IN_PROGRESS' ? undefined : found;
// A certificate stack stays CREATE_IN_PROGRESS until its DNS validation records are in place, and no
// change set can be made against it then; a rerun only reads the records back.
const pending = name === 'certificate' && found?.StackStatus === 'CREATE_IN_PROGRESS';
if (pending) console.log(`${StackName} is waiting on DNS validation; reading its records.`);
if (!pending) {
  const ChangeSetName = `cloud-engineer-${Date.now()}`;
  await cfn.send(
    new CreateChangeSetCommand({
      StackName,
      ChangeSetName,
      ChangeSetType: existing ? 'UPDATE' : 'CREATE',
      TemplateBody: readFileSync(`infra/generated/${name}.json`, 'utf8'),
      Parameters: parameters,
      Capabilities: ['delivery', 'orders'].includes(name) ? ['CAPABILITY_IAM'] : [],
      Tags: Object.entries(config.stackTags).map(([Key, Value]) => ({ Key, Value }))
    })
  );
  try {
    await waitUntilChangeSetCreateComplete({ client: cfn, maxWaitTime: 300 }, { StackName, ChangeSetName });
  } catch {
    const failed = await cfn.send(new DescribeChangeSetCommand({ StackName, ChangeSetName }));
    if (/didn't contain changes|No updates/.test(failed.StatusReason ?? '')) {
      await cfn.send(new DeleteChangeSetCommand({ StackName, ChangeSetName }));
      console.log(`${StackName}: no changes`);
    } else throw new Error(`${StackName}: ${failed.StatusReason}`);
  }
  const set = await cfn.send(new DescribeChangeSetCommand({ StackName, ChangeSetName })).catch(() => null);
  if (set) {
    for (const { ResourceChange: c } of set.Changes ?? [])
      console.log(`${c.Action} ${c.LogicalResourceId} (${c.ResourceType})${c.Replacement === 'True' ? ' REPLACEMENT' : ''}`);
    if (planOnly) {
      await cfn.send(new DeleteChangeSetCommand({ StackName, ChangeSetName }));
    } else {
      await cfn.send(new ExecuteChangeSetCommand({ StackName, ChangeSetName }));
      // A new certificate waits on its validation record, so its stack is not waited on.
      if (name !== 'certificate')
        await (existing ? waitUntilStackUpdateComplete : waitUntilStackCreateComplete)({ client: cfn, maxWaitTime: 1800 }, { StackName });
    }
  }
}

// A plan ends here whatever the change set said. It used to stop only when there was one, so a plan for
// `orders` with no stack change went on and uploaded the code (2026-12-23).
if (planOnly) {
  if (name === 'orders' && existing) {
    const live = await ordersCodeIsLive(new LambdaClient({ region }), { FunctionName: outputs(existing).FunctionName });
    console.log(live ? 'Code: already live' : 'Code: differs from what the function runs, so it would be uploaded');
  }
  console.log('Plan only: nothing was changed.');
  process.exit(0);
}

if (name === 'certificate') {
  // The certificate exists before the stack completes; read its validation records from ACM, one for
  // each name on it (things4good.xyz and www.things4good.xyz), waiting until ACM has written them all.
  for (let i = 0; i < 30; i++) {
    const resource = await cfn
      .send(new DescribeStackResourceCommand({ StackName, LogicalResourceId: 'Certificate' }))
      .catch(() => null);
    const certArn = resource?.StackResourceDetail?.PhysicalResourceId;
    if (certArn?.startsWith('arn:')) {
      const cert = (await new ACMClient({ region }).send(new DescribeCertificateCommand({ CertificateArn: certArn }))).Certificate;
      const options = cert.DomainValidationOptions ?? [];
      if (options.length && options.every((option) => option.ResourceRecord)) {
        config.certificateArn = certArn;
        console.log(`Certificate ${cert.Status}. Validation records for Namecheap:`);
        for (const { DomainName, ValidationStatus, ResourceRecord: r } of options)
          console.log(`  ${DomainName} (${ValidationStatus}): ${r.Type} ${r.Name} -> ${r.Value}`);
        break;
      }
    }
    await delay(10_000);
  }
} else {
  const out = outputs(await describe(StackName));
  if (name === 'site')
    Object.assign(config, {
      siteBucket: out.SiteBucket,
      distributionId: out.DistributionId,
      cloudfrontDomain: out.CloudFrontDomain
    });
  if (name === 'delivery') config.deploymentRoleArn = out.DeploymentRoleArn;
  if (name === 'orders') config.ordersOriginDomain = out.OrdersOriginDomain;
  console.log(JSON.stringify(out, null, 2));
}
writeFileSync(CONFIG, JSON.stringify(config, null, 2) + '\n');

if (name === 'orders') {
  const FunctionName = outputs(await describe(StackName)).FunctionName;
  const lambda = new LambdaClient({ region });
  const uploaded = await uploadOrdersCode(lambda, { FunctionName });
  console.log(`${FunctionName}: ${uploaded ? 'code uploaded' : 'code already live'}`);
  // One read from Grist, through the function, because nothing else here can read the secret.
  // Reserved concurrency is 1, so a buyer's request (or anyone's stock check) in flight answers 429: try again.
  let check;
  for (let attempt = 1; ; attempt++) {
    try {
      check = await lambda.send(new InvokeCommand({ FunctionName, Payload: JSON.stringify({ selfCheck: true }) }));
      break;
    } catch (error) {
      if (error.name !== 'TooManyRequestsException' || attempt >= 6) throw error;
      await delay(5_000);
    }
  }
  const result = JSON.parse(Buffer.from(check.Payload).toString());
  console.log('Self-check:', JSON.stringify(result));
  if (!result.ok) {
    console.error('The function cannot take orders yet: it cannot read stock, or the secret has no Turnstile key. Put the keys in it (AGENTS.md, "Order service").');
    process.exitCode = 1;
  }
}
