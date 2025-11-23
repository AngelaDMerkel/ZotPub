import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { openLibrary, object, collections, createCollection, listItems, readItem, saveItem, RequestError } from './library.ts';
import { connector } from './connector.ts';

const dataDir = resolve(process.env.APP_DATA || './data');
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const token = process.env.LIBRARY_TOKEN || (process.env.TOKEN_FILE && readFileSync(process.env.TOKEN_FILE,'utf8').trim());
if (!token || token.length < 32) throw new Error('Configure a randomly generated LIBRARY_TOKEN or TOKEN_FILE of at least 32 characters.');
const digest = (text: string) => createHash('sha256').update(text).digest();
const keyDigest = digest(token);
const db = openLibrary(dataDir);
const configuredOrigin = process.env.APP_ORIGIN ? new URL(process.env.APP_ORIGIN).origin : undefined;
const maxSize = 128 * 1024 * 1024;

function isAuthorized(value: string | undefined, connectorOnly: boolean) {
  if (!value) return false;
  let candidate: string;
  if (value.startsWith('Bearer ')) candidate = value.slice(7);
  else if (!connectorOnly && value.startsWith('Basic ')) {
    const login = Buffer.from(value.slice(6), 'base64').toString();
    if (!login.startsWith('library:')) return false;
    candidate = login.slice(8);
  } else return false;
  return timingSafeEqual(digest(candidate),keyDigest);
}
async function body(req: IncomingMessage, limit: number) {
  if (Number(req.headers['content-length'] || 0) > limit) throw new RequestError(413,'Body exceeds the size limit.');
  const chunks: Buffer[]=[]; let size=0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size>limit) throw new RequestError(413,'Body exceeds the size limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
  res.end(JSON.stringify(value));
}
function attachment(req: IncomingMessage,res: ServerResponse,id: string) {
  const row=db.prepare('SELECT name,mime,path FROM attachments WHERE id=?').get(id);
  if (!row) throw new RequestError(404,'Attachment not found.');
  const root=realpathSync(resolve(dataDir,'files'))+sep;
  let file:string;
  try { file=realpathSync(resolve(dataDir,String(row.path))); } catch {throw new RequestError(404,'Attachment file is missing.');}
  if (!file.startsWith(root)) throw new RequestError(403,'Invalid attachment path.');
  const size=statSync(file).size;
  const pdf=row.mime==='application/pdf';
  res.setHeader('Content-Type',pdf ? 'application/pdf':'application/octet-stream');
  const filename=encodeURIComponent(String(row.name)).replace(/'/g,'%27');
  res.setHeader('Content-Disposition',(pdf?'inline':'attachment')+"; filename*=UTF-8''"+filename);
  res.setHeader('Accept-Ranges','bytes');
  let start=0, end=size-1;
  if(req.headers.range){
    const match=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if(match && (match[1] || match[2])){
      if(match[1]){ start=Number(match[1]); if(match[2])end=Math.min(end,Number(match[2])); }
      else start=Math.max(0,size-Number(match[2]));
    }else start=size;
    if(start>end || !Number.isSafeInteger(start)||!Number.isSafeInteger(end)){
      res.setHeader('Content-Range','bytes */'+size);res.writeHead(416);res.end();return;
    }
    res.statusCode=206;res.setHeader('Content-Range','bytes '+start+'-'+end+'/'+size);
  }
  res.setHeader('Content-Length',Math.max(0,end-start+1));
  if(req.method==='HEAD'||size===0){res.end();return;}
  return pipeline(createReadStream(file,{start,end}),res);
}
const assets: Record<string,string>={'/':'index.html','/app.js':'app.js','/app.css':'app.css'};
const types: Record<string,string>={html:'text/html; charset=utf-8',js:'text/javascript; charset=utf-8',css:'text/css; charset=utf-8',svg:'image/svg+xml',png:'image/png'};

const server=createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  try {
    const url=new URL(req.url || '/', 'http://library.internal');
    const path=url.pathname, method=req.method || 'GET', isConnector=path.startsWith('/connector/');
    if(path==='/health' && method==='GET'){db.prepare('SELECT 1').get();return json(res,200,{status:'ok'});}
    if(isConnector){
      res.setHeader('X-Zotero-Version','NAS-1'); res.setHeader('X-Zotero-Connector-API-Version','3');
    }
    if(!isAuthorized(req.headers.authorization,isConnector)){
      if(!isConnector)res.setHeader('WWW-Authenticate','Basic realm="Research library", charset="UTF-8"');
      return json(res,401,{error:'Library credentials required.'});
    }
    if(!['GET','HEAD'].includes(method) && !req.headers.authorization?.startsWith('Bearer ')){
      const origin=req.headers.origin;
      if(!origin || (configuredOrigin? origin!==configuredOrigin : !['http://'+req.headers.host,'https://'+req.headers.host].includes(origin))){
        throw new RequestError(403,'Request origin does not match this library.');
      }
    }
    if(isConnector){
      const headers=new Headers();
      for(const [name,value] of Object.entries(req.headers))if(typeof value==='string') headers.set(name,value);
      const options:RequestInit={method,headers};
      if(!['GET','HEAD'].includes(method)) options.body=new Uint8Array(await body(req,maxSize));
      const result=await connector(new Request(url,options),db,dataDir);
      for(const [name,value] of result.headers)res.setHeader(name,value);
      res.writeHead(result.status);res.end(Buffer.from(await result.arrayBuffer()));return;
    }
    if((method==='GET'||method==='HEAD') && (assets[path] || /^\/icons\/[\w-]+\.svg$/.test(path))){
      const name=assets[path]||path.slice(1);
      let bytes:Buffer;try{bytes=readFileSync(resolve(publicDir,name));}catch{throw new RequestError(404,'Asset not found.');}
      res.setHeader('Content-Type',types[name.split('.').pop()!] || 'application/octet-stream');
      res.end(method==='HEAD'?undefined:bytes);return;
    }
    const file=/^\/files\/([^/]+)$/.exec(path);
    if(file && ['GET','HEAD'].includes(method)){await attachment(req,res,file[1]);return;}
    if(path==='/api/collections' && method==='GET')return json(res,200,collections(db));
    if(path==='/api/items' && method==='GET')return json(res,200,listItems(db,url.searchParams));
    const item=/^\/api\/items\/([^/]+)$/.exec(path);
    if(item && method==='GET')return json(res,200,readItem(db,item[1]));
    if((method==='POST' && ['/api/collections','/api/items'].includes(path))||(item && method==='PATCH')){
      if(!req.headers['content-type']?.startsWith('application/json'))throw new RequestError(415,'Send JSON.');
      const raw=await body(req,1048576);
      let input;try {input=object(JSON.parse(raw.toString()));}catch{throw new RequestError(400,'Invalid JSON object.');}
      if(path==='/api/collections')return json(res,201,createCollection(db,input));
      return json(res,item?200:201,saveItem(db,input,item?.[1]));
    }
    throw new RequestError(404,'Route not found.');
  }catch(err){
    if(res.headersSent || res.destroyed){res.destroy();return;}
    const known=err instanceof RequestError;
    if(!known)console.error('Library request failed',err instanceof Error?err.name:'Error');
    json(res,known?err.status:500,{error:known?err.message:'Library request failed.'});
  }
});
server.requestTimeout=180000;
const port=Number(process.env.PORT || 8080);
server.listen(port,process.env.BIND_HOST || '127.0.0.1',()=>console.log('Library ready on port '+port));
function stop(){server.close(()=>{db.close();process.exit(0);});}
process.once('SIGTERM',stop);process.once('SIGINT',stop);
