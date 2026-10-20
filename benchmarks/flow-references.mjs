export const FLOW_REFERENCES = {
  pagination: { 'module.mjs': `export function page(items,p,n){if(!Number.isInteger(p)||p<=0||!Number.isInteger(n)||n<=0)throw new RangeError('invalid page');return items.slice((p-1)*n,p*n);}` },
  'path-validation': { 'module.mjs': `import path from 'node:path'; export function resolveInside(root,p){const r=path.resolve(root,p),d=path.relative(path.resolve(root),r);if(path.isAbsolute(p)||!d||d==='..'||d.startsWith('..'+path.sep)||path.isAbsolute(d))throw new Error('outside');return r;}` },
  'partial-telemetry': { 'module.mjs': `export function parseUsage(e){const n=v=>Number.isSafeInteger(v)&&v>=0?v:null;return {inputTokens:n(e?.usage?.input_tokens),outputTokens:n(e?.usage?.output_tokens)};}` },
  'cli-text-json': {
    'module.mjs': `export function renderReport(d,f='text'){if(f==='json')return d;if(f!=='text')throw new Error('format');return 'status='+d.status+' inputTokens='+(d.inputTokens??'unavailable')+' outputTokens='+(d.outputTokens??'unavailable');}`,
    'cli.mjs': `import {renderReport}from './module.mjs';const format=process.argv[3]??'text',value=renderReport(JSON.parse(process.argv[2]),format);console.log(format==='json'?JSON.stringify(value):value);`
  },
  'caller-contract': { 'module.mjs': `export function total(items){return {amount:items.reduce((s,i)=>s+i.price*i.quantity,0),currency:'USD'};}export function invoice(i){return 'USD '+total(i).amount.toFixed(2);}export function receipt(i){return 'Paid '+total(i).amount.toFixed(2)+' USD';}` },
  'alias-refactor': { 'module.mjs': `function normalize(c){if(c==='list'||c==='ls')return 'list';if(c==='show'||c==='get')return 'show';throw new Error('unknown');}export function runCommand(c){return normalize(c);}export function describeCommand(c){return normalize(c)==='list'?'List items':'Show item';}` }
};

// A pure refactor's starting implementation already passes behavioral tests.
// This mutant checks that the suite still detects a lost alias in either caller.
export const FLOW_REGRESSIONS = {
  'alias-refactor': { 'module.mjs': `export function runCommand(c){if(c==='list'||c==='ls')return 'list';if(c==='show')return 'show';throw new Error('unknown');}export function describeCommand(c){if(c==='list'||c==='ls')return 'List items';if(c==='show'||c==='get')return 'Show item';throw new Error('unknown');}` }
};
