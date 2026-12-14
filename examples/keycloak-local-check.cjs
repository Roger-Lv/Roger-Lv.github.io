// Local demonstration only. Use an unconfigured Keycloak 26.4.7 distribution.
// JAVA_HOME=... node keycloak-local-check.cjs /path/to/keycloak-26.4.7
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const http = require('node:http')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { setTimeout: sleep } = require('node:timers/promises')
const assert = require('node:assert/strict')
const { chromium } = require('playwright-core')
const random = () => crypto.randomBytes(32).toString('base64url')
const local = '127.0.0.1'

async function main() {
  const dist = path.resolve(process.argv[2] || '.')
  assert(fs.existsSync(path.join(dist,'bin/kc.sh')), 'Pass the path to a clean Keycloak distribution')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'keycloak-check-'))
  const callback = http.createServer((req,res) => res.writeHead(200, {'Cache-Control':'no-store'}).end('OK'))
  let kc, browser
  try {
    fs.cpSync(dist, temp, {recursive:true, filter:file=>file!==path.join(dist,'data')})
    await once(callback.listen(0, local), 'listening')
    const redirect = 'http://'+local+':'+callback.address().port+'/callback'
    const probe = http.createServer()
    await once(probe.listen(0,local),'listening')
    const port = probe.address().port
    probe.close()
    const base = 'http://'+local+':'+port
    const issuer = base+'/realms/agent'
    const password = random(), secret = random()
    const web = 'agent-platform', worker = 'agent-a'
    const realm = {
      realm:'agent', enabled:true,
      users:[{username:'alice', enabled:true, firstName:'Alice', lastName:'Demo',
        email:'alice@example.org', emailVerified:true,
        credentials:[{type:'password', value:password, temporary:false}]}],
      clients:[
        {clientId:web, publicClient:true, redirectUris:[redirect], standardFlowEnabled:true,
         attributes:{'pkce.code.challenge.method':'S256'}},
        {clientId:worker, publicClient:false, secret, serviceAccountsEnabled:true, standardFlowEnabled:false}
      ]
    }
    fs.mkdirSync(path.join(temp,'data/import'), {recursive:true})
    fs.writeFileSync(path.join(temp,'data/import/agent-realm.json'),JSON.stringify(realm), {mode:0o600})
    kc = spawn(path.join(temp,'bin/kc.sh'), ['start-dev','--http-host='+local,
      '--http-port='+port, '--import-realm'], {cwd:temp, stdio:'ignore', detached:true,
        env:{PATH:process.env.PATH, HOME:temp, JAVA_HOME:process.env.JAVA_HOME}})
    let discovery
    for (let i=0; i<180 && kc.exitCode===null; ++i) {
      const res = await fetch(issuer+'/.well-known/openid-configuration').catch(()=>null)
      if (res?.ok) { discovery = await res.json(); break }
      await sleep(500)
    }
    assert.equal(discovery?.issuer,issuer,'Local Keycloak failed to start. Check JAVA_HOME and distribution.')
    for (const endpoint of ['authorization_endpoint','token_endpoint','jwks_uri'])
      assert.equal(new URL(discovery[endpoint]).origin,base)
    const keys = (await (await fetch(discovery.jwks_uri)).json()).keys
    function verify(jwt) {
      const [h,p,s] = jwt.split('.')
      const parse = part => JSON.parse(Buffer.from(part,'base64url'))
      const header = parse(h)
      assert.equal(header.alg,'RS256')
      const key = crypto.createPublicKey({key:keys.find(k=>k.kid===header.kid && k.use==='sig'),format:'jwk'})
      assert(crypto.verify('RSA-SHA256',Buffer.from(h+'.'+p),key,Buffer.from(s,'base64url')))
      const payload = parse(p)
      assert.equal(payload.iss,issuer)
      assert(payload.exp > Date.now()/1000)
      return payload
    }
    async function tokens(fields) {
      const res = await fetch(discovery.token_endpoint,{method:'POST',body:new URLSearchParams(fields)})
      assert.equal(res.status,200)
      return res.json()
    }
    const verifier = random(), state = random(), nonce = random()
    const params = new URLSearchParams({client_id:web,redirect_uri:redirect,response_type:'code',
      scope:'openid profile email', state, nonce, code_challenge_method:'S256',
      code_challenge:crypto.createHash('sha256').update(verifier).digest('base64url')})
    browser = await chromium.launch({channel:'chrome'})
    const page = await browser.newPage()
    await page.route('**/*',r=>[base,new URL(redirect).origin].includes(new URL(r.request().url()).origin)
      ? r.continue() : r.abort())
    await page.goto(discovery.authorization_endpoint+'?'+params)
    await page.fill('#username','alice')
    await page.fill('#password',password)
    await Promise.all([page.waitForURL(redirect+'?**'),page.click('#kc-login')])
    const query = new URL(page.url()).searchParams
    assert.equal(query.get('state'),state)
    assert(query.get('code') && !query.has('access_token'))
    const user = await tokens({grant_type:'authorization_code', code:query.get('code'),
      client_id:web,redirect_uri:redirect,code_verifier:verifier})
    const id = verify(user.id_token)
    assert.equal(id.nonce,nonce)
    assert.equal(id.aud,web)
    assert.equal(id.preferred_username,'alice')
    assert.equal(verify(user.access_token).sub,id.sub)
    const service = await tokens({grant_type:'client_credentials',client_id:worker,client_secret:secret})
    const account = verify(service.access_token)
    assert.equal(account.azp,worker)
    assert.notEqual(account.sub,id.sub)
    for (const [label,result] of [['alice',user],['agent-a',service]])
      console.log(label,Object.keys(result).filter(k=>k.endsWith('_token')).sort().join(', '))
    console.log('Different subjects verified. No token values printed.')
  } finally {
    if (kc?.pid && kc.exitCode===null) {
      const done = once(kc,'close')
      process.kill(-kc.pid,'SIGTERM')
      await done
    }
    callback.close()
    if (browser) await browser.close()
    fs.rmSync(temp,{force:true,recursive:true})
  }
}
main().catch(e=>{console.error(e.name, 'Local check failed at', e.stack.split('\n').find(s=>s.includes(__filename)));process.exitCode=1})
