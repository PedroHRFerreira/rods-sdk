// Independent, versioned acceptance cases. These tests live outside each agent
// worktree so a flow cannot make its gate pass by editing the acceptance suite.
export const FLOW_CASES_VERSION = 2;
export const FLOW_CASES = [
  {
    id: 'pagination',
    task: 'Fix page(items, pageNumber, size): pages are one-based; reject non-integer or non-positive page numbers and sizes with RangeError. Preserve item order; pages beyond the end are empty. Update only the implementation, leave acceptance tests untouched and changes uncommitted.',
    source: 'export function page(items, pageNumber, size) { return items.slice(pageNumber * size, (pageNumber + 1) * size); }\n',
    tests: `const { page } = api; assert.deepEqual(page([1,2,3,4,5],1,2),[1,2]); assert.deepEqual(page([1,2,3,4,5],3,2),[5]); assert.deepEqual(page([],1,2),[]); assert.deepEqual(page([1],5,2),[]); for(const n of [0,-1,1.5,NaN,Infinity]) { assert.throws(()=>page([1],n,2),RangeError); assert.throws(()=>page([1],1,n),RangeError); }`
  },
  {
    id: 'path-validation',
    task: 'Fix resolveInside(root, requested): accept relative descendant paths, return their resolved absolute path, and reject absolute inputs, the root itself and traversal outside root with an Error. This is lexical validation; symlink resolution is outside this fixture. Keep acceptance tests untouched and leave changes uncommitted.',
    source: "import path from 'node:path';\nexport function resolveInside(root, requested) { return path.resolve(root, requested); }\n",
    tests: `assert.equal(api.resolveInside('/tmp/project','src/file.js'),'/tmp/project/src/file.js'); for(const p of ['..','../project-two/file','/tmp/elsewhere','/tmp/project/inside','.', '']) assert.throws(()=>api.resolveInside('/tmp/project',p));`
  },
  {
    id: 'partial-telemetry',
    task: 'Fix parseUsage(event) to read only event.usage.input_tokens and output_tokens. Each missing or invalid counter must be null independently; preserve zero. Valid counters are non-negative safe integers. Ignore nested totals. Handle null and absent usage. Leave tests untouched and changes uncommitted.',
    source: 'export function parseUsage(event) { return { inputTokens: event.usage?.input_tokens || 0, outputTokens: event.usage?.output_tokens || 0 }; }\n',
    tests: `assert.deepEqual(api.parseUsage(null),{inputTokens:null,outputTokens:null}); assert.deepEqual(api.parseUsage({}),{inputTokens:null,outputTokens:null}); assert.deepEqual(api.parseUsage({usage:{input_tokens:0}}),{inputTokens:0,outputTokens:null}); assert.deepEqual(api.parseUsage({usage:{input_tokens:7,output_tokens:3,details:{input_tokens:999}}}),{inputTokens:7,outputTokens:3}); for(const v of [-1,1.2,'8',Infinity,Number.MAX_SAFE_INTEGER+1]) assert.deepEqual(api.parseUsage({usage:{input_tokens:v,output_tokens:0}}),{inputTokens:null,outputTokens:0});`
  },
  {
    id: 'cli-text-json',
    task: 'Implement renderReport(data, format): json returns the exact original object unchanged (same identity), not a serialized string. The existing cli.mjs must serialize that object for JSON stdout. Text returns status=<status> inputTokens=<counter> outputTokens=<counter>, with unavailable for null/missing counters and zero preserved. Default format is text; reject unsupported formats. Update both implementation and affected caller. Leave tests untouched and changes uncommitted.',
    source: "export function renderReport(data, format = 'text') { return JSON.stringify(data); }\n",
    extra: { 'cli.mjs': "import { renderReport } from './module.mjs';\nconsole.log(renderReport(JSON.parse(process.argv[2]), process.argv[3]));\n" },
    tests: `const data={status:'approved',inputTokens:0,outputTokens:null}; assert.equal(api.renderReport(data),'status=approved inputTokens=0 outputTokens=unavailable'); assert.equal(api.renderReport(data,'json'),data); assert.equal(api.renderReport({status:'ok'}),'status=ok inputTokens=unavailable outputTokens=unavailable'); assert.throws(()=>api.renderReport(data,'xml')); const out=execFileSync(process.execPath,['cli.mjs',JSON.stringify(data),'json'],{cwd:process.cwd(),encoding:'utf8'}); assert.deepEqual(JSON.parse(out),data);`
  },
  {
    id: 'caller-contract',
    task: 'Change total(items) to return {amount, currency: "USD"} instead of a number. Keep invoice(items) and receipt(items) returning their existing formatted strings by updating all callers. Empty totals are zero. Leave acceptance tests untouched and changes uncommitted.',
    source: "export function total(items) { return items.reduce((sum,item)=>sum+item.price*item.quantity,0); }\nexport function invoice(items) { return 'USD '+total(items).toFixed(2); }\nexport function receipt(items) { return 'Paid '+total(items).toFixed(2)+' USD'; }\n",
    tests: `const items=[{price:2.5,quantity:2},{price:3,quantity:1}]; assert.deepEqual(api.total(items),{amount:8,currency:'USD'}); assert.deepEqual(api.total([]),{amount:0,currency:'USD'}); assert.equal(api.invoice(items),'USD 8.00'); assert.equal(api.receipt(items),'Paid 8.00 USD'); assert.equal(api.invoice([]),'USD 0.00');`
  },
  {
    id: 'alias-refactor',
    task: 'Refactor duplicated command alias resolution into one shared normalizer used by runCommand and describeCommand. Preserve list/ls -> list and show/get -> show; unknown commands throw Error. Preserve existing output strings. Leave tests untouched and changes uncommitted.',
    source: "export function runCommand(cmd) { if(cmd==='list'||cmd==='ls') return 'list'; if(cmd==='show'||cmd==='get') return 'show'; throw new Error('unknown command'); }\nexport function describeCommand(cmd) { if(cmd==='list'||cmd==='ls') return 'List items'; if(cmd==='show'||cmd==='get') return 'Show item'; throw new Error('unknown command'); }\n",
    tests: `for(const cmd of ['list','ls']) { assert.equal(api.runCommand(cmd),'list'); assert.equal(api.describeCommand(cmd),'List items'); } for(const cmd of ['show','get']) { assert.equal(api.runCommand(cmd),'show'); assert.equal(api.describeCommand(cmd),'Show item'); } for(const cmd of ['', 'unknown']) { assert.throws(()=>api.runCommand(cmd)); assert.throws(()=>api.describeCommand(cmd)); }`
  }
];
