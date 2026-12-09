const { chromium } = require('playwright');
const AxeBuilder = require('@axe-core/playwright').default;
const B='http://localhost:3000',W='http://localhost:3002',A='http://localhost:3003';
(async()=>{
 const br=await chromium.launch({executablePath:'/opt/pw-browsers/chromium',args:['--no-sandbox']});
 const mk=async(vp)=>{const c=await br.newContext({viewport:vp});await c.addInitScript(()=>{localStorage.setItem('oja_buyer_tour_completed','true');localStorage.setItem('oja_worker_tour_completed','true')});return c.newPage();};
 const scan=async(p,label)=>{await p.waitForTimeout(1200);const r=await new AxeBuilder({page:p}).withTags(['wcag2a','wcag2aa','wcag21aa']).analyze();
  const v=r.violations.filter(x=>['serious','critical'].includes(x.impact));
  console.log(label, v.length?'':'ok'); for(const x of v){ console.log('   -',x.impact,x.id,x.nodes.length); for(const n of x.nodes.slice(0,3)){ const d=(n.any[0]&&n.any[0].data)||{}; console.log('       ',d.fgColor||'',d.bgColor||'',d.contrastRatio||'',d.fontSize||'',(n.html||'').slice(0,110).replace(/\n/g,' ')); } }};
 const email=process.env.BE, wemail=process.env.WE;
 const b=await mk({width:420,height:900});
 await b.goto(B+'/'); await scan(b,'buyer gateway');
 await b.fill('#si-email',email);await b.fill('#si-password','Passw0rdTest1');await b.click('button:has-text("Sign in")');
 // 2FA is on for the buyer in the suite
 await b.waitForSelector('#si-code',{timeout:8000}).then(async()=>{const {totp}=require('./lib');}).catch(()=>{});
 await b.close();
 const w=await mk({width:420,height:900});
 await w.goto(W+'/'); await scan(w,'worker gateway');
 await w.fill('#email',wemail);await w.fill('#password','Passw0rdTest1');await w.click('button:has-text("Sign in")');await w.waitForSelector('text=Booking requests');
 for(const r of ['/','/jobs','/earnings','/payouts','/messages','/calendar','/profile','/settings','/help']){await w.goto(W+r);await scan(w,'worker '+r);}
 const a=await mk({width:1280,height:900});
 await a.goto(A+'/'); await scan(a,'admin login');
 await a.fill('input[type=email]','admin@oja.test');await a.fill('input[type=password]','Admin12345pass');await a.click('button:has-text("Sign in")');await a.waitForSelector('text=Overview');
 for(const r of ['/','/users','/verification','/transactions','/disputes','/reports','/categories','/analytics','/settings']){await a.goto(A+r);await scan(a,'admin '+r);}
 await br.close();
})();
