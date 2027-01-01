import http from 'node:http';
import fs from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const fixtureDir = path.resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Pass the isolated npm fixture directory');
const requireFromFixture = createRequire(path.join(fixtureDir, 'package.json'));
const { Client } = await import(pathToFileURL(requireFromFixture.resolve('@modelcontextprotocol/sdk/client/index.js')));
const { StdioClientTransport } = await import(pathToFileURL(requireFromFixture.resolve('@modelcontextprotocol/sdk/client/stdio.js')));
import assert from 'node:assert/strict';
const requests=[];let role='readonly';
const key='synthetic_fixture_only';
const server=http.createServer(async(req,res)=>{
 let payload=''; for await (const part of req) payload+=part;
 const u=new URL(req.url,'http://localhost'); const content=payload?JSON.parse(payload):null;
 requests.push({method:req.method,path:u.pathname,query:u.searchParams.toString(),agent_id:content?.agent_id});
 const reply=(status,data)=>{res.statusCode=status;res.setHeader('content-type','application/json');res.end(JSON.stringify(data));};
 if(req.headers['x-api-key']!==key)return reply(401,{error:'unauthorized'});
 if(role==='readonly'&&req.method!=='GET'&&req.method!=='HEAD')return reply(403,{error:'Forbidden - readonly API key'});
 if(u.pathname==='/api/policies')return reply(200,{policies:[{id:'policy_synthetic',name:'Review only',policy_type:'risk_threshold'}]});
 if(u.pathname==='/api/capabilities')return reply(200,{capabilities:[]});
 if(u.pathname==='/api/guard/decisions')return reply(200,{decisions:[{id:'dec_synthetic',agent_id:'grok-bot',decision:'require_approval'}]});
 if(u.pathname==='/api/guard')return reply(200,{decision:'require_approval',recorded:true,action_id:'act_synthetic_test'});
 return reply(404,{error:'not in fixture'});
});server.listen(0,'127.0.0.1');await once(server,'listening');
const client=new Client({name:'grok-bot-compatible-test',version:'1.0.0'},{capabilities:{}});
const config=JSON.parse(fs.readFileSync(new URL('../mcp.json',import.meta.url),'utf8')).mcpServers.dashclaw;
const transport=new StdioClientTransport({command:config.command,args:config.args,cwd:fixtureDir,env:{PATH:process.env.PATH??'',HOME:process.env.HOME??'/tmp',npm_config_offline:'true',npm_config_cache:process.env.npm_config_cache??path.join(fixtureDir,'.npm-cache'),DASHCLAW_URL:`http://127.0.0.1:${server.address().port}`,DASHCLAW_API_KEY:key},stderr:'pipe'});
try{
 await client.connect(transport);const {tools}=await client.listTools();const names=tools.map(x=>x.name);for(const n of ['dashclaw_policies_list','dashclaw_capabilities_list','dashclaw_decisions_recent','dashclaw_guard'])assert(names.includes(n));console.log('PASS initialize and required tool discovery');
 const get=async(name,args={})=>{const r=await client.callTool({name,arguments:args});assert(!r.isError,JSON.stringify(r));return r.content.map(c=>c.text??'').join(' ');};
 assert((await get('dashclaw_policies_list',{limit:3})).includes('policy_synthetic'));assert((await get('dashclaw_capabilities_list')).includes('capabilities'));assert((await get('dashclaw_decisions_recent',{limit:2})).includes('dec_synthetic'));assert(requests.slice(0,3).every(r=>r.method==='GET'));assert(requests[2].query.includes('agent_id=grok-bot'));console.log('PASS three review reads and default Grok Bot filter');
 const denied=await client.callTool({name:'dashclaw_guard',arguments:{action_type:'security',declared_goal:'Synthetic dry-run guard only',risk_score:100,agent_id:'claude-desktop'}});assert(denied.isError||JSON.stringify(denied).match(/403|forbidden/i));assert.equal(requests.at(-1).agent_id,'grok-bot');console.log('PASS read-only authority rejects guard write; spoofed identity falls back to grok-bot');
 role='member';const hold=await get('dashclaw_guard',{action_type:'security',declared_goal:'Synthetic approval fixture',risk_score:100,agent_id:'claude-desktop'});assert(hold.includes('require_approval'));assert.equal(requests.at(-1).agent_id,'grok-bot');console.log('PASS member fixture reports held decision without effect');
 assert.equal(requests.filter(r=>r.path.includes('/invoke')).length,0);console.log('PASS no capability effects or external calls');
}finally{await client.close();server.close();}
