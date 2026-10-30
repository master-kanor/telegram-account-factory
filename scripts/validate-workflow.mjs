import { readFileSync } from 'node:fs';

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

const file = process.argv[2] || 'n8n/telegram-account-factory.json';
const workflow = JSON.parse(readFileSync(file, 'utf8'));
const errors = [];
const warnings = [];

const fail = (message) => errors.push(message);
const warn = (message) => warnings.push(message);

if (!workflow.name) fail('workflow.name is missing');
if (!Array.isArray(workflow.nodes) || workflow.nodes.length === 0) fail('workflow.nodes is missing or empty');
if (!workflow.connections || typeof workflow.connections !== 'object') fail('workflow.connections is missing');

const knownTypes = new Set([
  'n8n-nodes-base.manualTrigger',
  'n8n-nodes-base.scheduleTrigger',
  'n8n-nodes-base.webhook',
  'n8n-nodes-base.code',
  'n8n-nodes-base.httpRequest',
  'n8n-nodes-base.if',
  'n8n-nodes-base.wait',
  'n8n-nodes-base.noOp',
  'n8n-nodes-base.stickyNote',
]);

const nodes = workflow.nodes || [];
const byName = new Map();
const ids = new Set();

for (const node of nodes) {
  if (!node.name) fail('node without a name');
  if (byName.has(node.name)) fail(`duplicate node name: ${node.name}`);
  byName.set(node.name, node);
  if (!node.id) fail(`node ${node.name} has no id`);
  if (ids.has(node.id)) fail(`duplicate node id: ${node.id}`);
  ids.add(node.id);
  if (!knownTypes.has(node.type)) fail(`node ${node.name} has unknown type ${node.type}`);
  if (!Array.isArray(node.position) || node.position.length !== 2) fail(`node ${node.name} has invalid position`);
  if (node.type === 'n8n-nodes-base.code') {
    if (typeof node.parameters?.jsCode !== 'string' || !node.parameters.jsCode.trim()) {
      fail(`code node ${node.name} has no jsCode`);
    } else {
      try {
        new AsyncFunction('$input', '$', '$env', node.parameters.jsCode);
      } catch (error) {
        fail(`code node ${node.name} does not compile: ${error.message}`);
      }
    }
  }
}

const triggers = nodes.filter((node) =>
  ['n8n-nodes-base.manualTrigger', 'n8n-nodes-base.scheduleTrigger', 'n8n-nodes-base.webhook'].includes(node.type),
);
if (!triggers.length) fail('workflow has no manual, schedule or webhook trigger');

const adjacency = new Map();
for (const [from, spec] of Object.entries(workflow.connections || {})) {
  if (!byName.has(from)) fail(`connection from unknown node: ${from}`);
  const mains = spec.main || [];
  mains.forEach((targets, outputIndex) => {
    for (const connection of targets || []) {
      if (!byName.has(connection.node)) fail(`connection ${from}[${outputIndex}] points to unknown node: ${connection.node}`);
      if (!adjacency.has(from)) adjacency.set(from, []);
      adjacency.get(from).push(connection.node);
    }
  });
}

for (const node of nodes) {
  if (node.onError === 'continueErrorOutput') {
    const outputs = workflow.connections?.[node.name]?.main || [];
    if (!outputs[1]?.length) fail(`node ${node.name} uses continueErrorOutput but has no output 1 connection`);
  }
}

const reachable = new Set();
const queue = triggers.map((node) => node.name);
while (queue.length) {
  const name = queue.shift();
  if (reachable.has(name)) continue;
  reachable.add(name);
  for (const next of adjacency.get(name) || []) queue.push(next);
}
for (const node of nodes) {
  if (node.type === 'n8n-nodes-base.stickyNote') continue;
  if (!reachable.has(node.name)) fail(`node ${node.name} is not reachable from a trigger`);
}

const nodeRef = /\$\('([^']+)'\)/g;
const envRef = /\$env\.([A-Z0-9_]+)/g;
const envHelperRef = /\benv\('([A-Z0-9_]+)'/g;
const envNames = new Set();
const serialized = JSON.stringify(workflow);
let match;
while ((match = nodeRef.exec(serialized))) {
  if (!byName.has(match[1])) fail(`expression references unknown node: ${match[1]}`);
}
while ((match = envRef.exec(serialized))) {
  envNames.add(match[1]);
}
while ((match = envHelperRef.exec(serialized))) {
  envNames.add(match[1]);
}

const envExample = readFileSync('.env.example', 'utf8');
for (const name of envNames) {
  if (!new RegExp(`^${name}=`, 'm').test(envExample)) fail(`$env.${name} is used by the workflow but missing from .env.example`);
}

for (const node of nodes) {
  if (node.type !== 'n8n-nodes-base.httpRequest') continue;
  for (const header of node.parameters?.headerParameters?.parameters || []) {
    if (/^(authorization|api[-_]?key|x-api-key)$/i.test(header.name) && !String(header.value).includes('{{')) {
      fail(`node ${node.name} has a hardcoded ${header.name} header`);
    }
  }
  if (String(node.parameters?.url).includes('http://') && !String(node.parameters?.url).includes('127.0.0.1') && !String(node.parameters?.url).includes('localhost')) {
    warn(`node ${node.name} uses a plain http URL`);
  }
}

const failedOutputs = nodes.filter((node) => workflow.connections?.[node.name]?.main?.length > 1);
if (!failedOutputs.length) warn('no node routes to a second output');

console.log(`Validated ${file}: ${nodes.length} nodes, ${reachable.size} reachable, ${envNames.size} env vars.`);
if (warnings.length) {
  console.log('Warnings:');
  for (const message of warnings) console.log(`  - ${message}`);
}
if (errors.length) {
  console.error('Errors:');
  for (const message of errors) console.error(`  - ${message}`);
  process.exit(1);
}
console.log('Workflow structure OK.');
