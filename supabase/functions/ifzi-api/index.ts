// IFZI production API: TON address-only sessions, mining rewards, pool accounting and admin registry.
import { Hono } from 'npm:hono@4.7.7';
import { cors } from 'npm:hono@4.7.7/cors';
import { Address, Cell, beginCell, loadMessage } from 'npm:@ton/core@0.62.0';



import postgres from 'npm:postgres@3.4.7';

type D1RunResult = { meta: { changes: number } };
type D1AllResult<T> = { results: T[] };
type D1PreparedStatement = {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1AllResult<T>>;
  run(): Promise<D1RunResult>;
};
type D1DatabaseCompat = {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<D1RunResult[]>;
};
type PgResult = { count: number };
type PgRunner = { unsafe(query: string, values?: unknown[]): Promise<any> };

let activeRunner: PgRunner | null = null;
class PgStatement implements D1PreparedStatement {
  query: string;
  values: unknown[] = [];
  constructor(query: string) { this.query = query; }
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const rows = await executePg<T>(this.query, this.values);
    return rows[0] ?? null;
  }
  async all<T = Record<string, unknown>>(): Promise<D1AllResult<T>> {
    return { results: await executePg<T>(this.query, this.values) };
  }
  async run(): Promise<D1RunResult> {
    const result = await executePg(this.query, this.values);
    return { meta: { changes: result.count } };
  }
}
class PgD1Compat implements D1DatabaseCompat {
  private client: ReturnType<typeof postgres>;
  constructor(connectionString: string) {
    if (!connectionString) throw new Error('Supabase database connection URL is not available (SUPABASE_DB_URL / DB_CONNECTION_URL)');
    this.client = postgres(connectionString, {
      max: 1, idle_timeout: 20, connect_timeout: 10, prepare: false,
      max_lifetime: 60, ssl: 'require'
    });
    activeRunner = this.client as unknown as PgRunner;
  }
  prepare(query: string) { return new PgStatement(query); }
  async batch(statements: D1PreparedStatement[]): Promise<D1RunResult[]> {
    return await this.client.begin(async (tx: any) => {
      const results: D1RunResult[] = [];
      let previousChanges = 0;
      for (const statement of statements as PgStatement[]) {
        const result = await executePg(statement.query, statement.values, tx, previousChanges);
        previousChanges = result.count;
        results.push({ meta: { changes: result.count } });
      }
      return results;
    });
  }
}
async function executePg<T = Record<string, unknown>>(
  rawQuery: string, values: unknown[], tx?: PgRunner, previousChanges = 0
): Promise<(T[] & PgResult)> {
  let query = rawQuery.trim().replace(/;\s*$/, '');
  const ignoreInsert = /^INSERT OR IGNORE INTO/i.test(query);
  if (ignoreInsert) query = query.replace(/^INSERT OR IGNORE INTO/i, 'INSERT INTO');
  query = query.replace(/\bAS\s+INTEGER\b/gi, 'AS BIGINT');
  query = query.replace(/changes\(\)\s*=\s*1/gi, previousChanges === 1 ? 'TRUE' : 'FALSE');
  if (ignoreInsert) query += ' ON CONFLICT DO NOTHING';
  let index = 0;
  query = query.replace(/\?/g, () => '$' + (++index));
  const runner = tx ?? activeRunner;
  if (!runner) throw new Error('PostgreSQL connection is not initialized');
  const rows: any = await runner.unsafe(query, values);
  const count = Number(rows.count ?? rows.length ?? 0);
  return Object.assign(rows, { count });
}

type Bindings = {
  DB: D1DatabaseCompat; SITE_ORIGIN: string; SITE_DOMAIN: string; JWT_SECRET: string;
  ADMIN_SECRET: string; TELEGRAM_BOT_TOKEN?: string; JETTON_MASTER: string; JETTON_DECIMALS: string;
  MINING_POOL_IFZI: string; MIN_WITHDRAW_IFZI: string; TONAPI_BASE: string;
  TON_BOOST_RECEIVER: string; TON_BOOST_AMOUNT_NANO: string; TON_BOOST_REWARD_IFZI?: string;
  TASK_REWARD_IFZI: string; DAILY_CHECKIN_REWARD_IFZI: string;
  PRESALE_TREASURY: string; RESEND_API_KEY: string; PRESALE_NOTIFY_EMAIL: string; PRESALE_FROM_EMAIL: string;
};
type User = { id:string; wallet_raw:string; wallet_friendly?:string|null; wallet_status:string; network:string; referred_by:string|null; telegram_id:string|null; telegram_username?:string|null; telegram_first_name?:string|null; telegram_last_name?:string|null };
const app = new Hono<{Bindings:Bindings}>();
app.onError((error,c)=>{
  const requestId=c.req.header('cf-ray')||crypto.randomUUID();
  console.error('IFZI Supabase Edge Function request exception',{requestId,method:c.req.method,path:new URL(c.req.url).pathname,error});
  // Hono's CORS middleware cannot append headers after a downstream route throws.
  // Set them directly on the error response so browsers can read the real HTTP
  // status/body instead of masking the Worker exception as a Network/CORS failure.
  c.header('Access-Control-Allow-Origin','*');
  c.header('Access-Control-Allow-Methods','GET, POST, OPTIONS');
  c.header('Access-Control-Allow-Headers','Content-Type, Authorization, X-Telegram-Init-Data, x-admin-secret');
  c.header('Access-Control-Expose-Headers','cf-ray, x-ifzi-request-id');
  c.header('Access-Control-Max-Age','86400');
  c.header('Cache-Control','no-store');
  c.header('X-IFZI-Request-ID',requestId);
  return c.json({error:'Internal server error',request_id:requestId},500);
});
const DAY = 86400;
const DECIMALS = 9;
const UNIT = 10n ** 9n;
// Historical 0.05 TON payments retain '+rewardTokens+' IFZI; new confirmations receive 5,000.
const BOOST_REWARD_EFFECTIVE_AT = 9999999999;

// Daily rewards are intentionally stepped to make higher balance tiers meaningfully attractive.
const levels = [
  [0n,250n],[10_000n,1_000n],[25_000n,5_000n],[50_000n,6_500n],[100_000n,8_000n],
  [200_000n,10_000n],[350_000n,15_000n],[500_000n,22_000n],[750_000n,30_000n],
  [1_000_000n,50_000n],[2_000_000n,60_000n]
] as const;

app.use('*', cors({
  // Public mining API: allow browser requests from GitHub Pages and wallet
  // in-app browsers even when they report a different HTTPS origin.
  // User/admin authorization is enforced by JWT/admin secrets, not CORS.
  origin: '*',
  allowMethods:['GET','POST','OPTIONS'],
  allowHeaders:['Content-Type','Authorization','X-Telegram-Init-Data','x-admin-secret'],
  maxAge:86400
}));
app.get('/health', c => c.json({ok:true, service:'ifzi-mining-api', ts:Date.now()}));
app.get('/health/ready',async c=>{
  try{
    // Probe every production table/column used by public mining, tasks and payouts.
    // LIMIT 0 validates the schema without reading or changing user records.
    await c.env.DB.prepare('SELECT total_raw,distributed_raw,reserved_raw FROM pool_state WHERE id=1').first();
    await c.env.DB.prepare('SELECT referral_code,telegram_id FROM auth_challenges LIMIT 0').all();
    await c.env.DB.prepare('SELECT wallet_status,network,referral_code,telegram_id,task_boost_multiplier FROM users LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,level,daily_rate_raw,gross_reward_raw,started_at,ends_at,status,holding_bonus_percent,balance_snapshot_raw,holding_snapshot_at FROM mining_cycles LIMIT 0').all();
    await c.env.DB.prepare('SELECT available_raw,total_earned_raw,total_referral_raw FROM reward_balances LIMIT 0').all();
    await c.env.DB.prepare('SELECT cycle_id,user_id,gross_raw,user_raw,referral_raw,referral_user_id,created_at FROM claims LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,user_id,wallet_raw,amount_raw,status,tx_hash,review_note,request_level,wallet_ifzi_balance_raw,created_at,updated_at FROM withdrawals LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,user_id,task_key,proof_url,status,created_at,reviewed_at FROM task_submissions LIMIT 0').all();
    await c.env.DB.prepare('SELECT user_id,checkin_date,created_at FROM daily_checkins LIMIT 0').all();
    await c.env.DB.prepare('SELECT user_id,cycle_start_date,milestone_day,reward_raw,created_at FROM streak_rewards LIMIT 0').all();
    await c.env.DB.prepare('SELECT user_id,cycle_start_date,badge_code,awarded_at FROM monthly_badges LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,event_type,user_id,amount_raw,reference_id,created_at FROM pool_ledger LIMIT 0').all();
    await c.env.DB.prepare('SELECT user_id,reward_date,rewarded_count,last_rewarded_at FROM adsgram_reward_days LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,user_id,amount_raw,created_at,verified_at,consumed_at,withdrawal_id FROM withdrawal_ad_challenges LIMIT 0').all();
    await c.env.DB.prepare('SELECT month_key,spin_budget_raw,spin_distributed_raw,jackpot_reserved_raw,jackpot_awarded_user_id FROM wheel_months LIMIT 0').all();
    await c.env.DB.prepare('SELECT month_key,user_id,created_at FROM wheel_entries LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,user_id,month_key,reward_tokens,reward_raw,spin_at FROM wheel_spins LIMIT 0').all();
    await c.env.DB.prepare('SELECT user_id,next_spin_at,last_spin_at FROM wheel_cooldowns LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,user_id,referred_user_id,credited_at,consumed_at,used_spin_id FROM wheel_bonus_spins LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,user_id,event_key,kind,title,body,amount_tokens,created_at,shown_at FROM user_notifications LIMIT 0').all();
    await c.env.DB.prepare('SELECT telegram_id,event_key,chat_id,created_at FROM telegram_bot_events LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,user_id,tx_hash,sender_raw,destination_raw,amount_nano,network,status,verified_at,created_at,payout_tx_hash FROM ton_boost_payments LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,user_id,wallet_raw,target,target_type,amount_nano,status,tx_hash,created_at,paid_at,expires_at FROM ad_campaigns LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,advertiser_user_id,advertiser_wallet_raw,title,description,task_type,target_url,reward_raw,total_budget_raw,funded_raw,remaining_raw,max_completions,completed_count,status,funding_tx_hash,created_at,expires_at FROM mission_campaigns LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,campaign_id,user_id,proof_url,proof_note,reward_raw,status,created_at,reviewed_at FROM mission_submissions LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,campaign_id,advertiser_user_id,user_id,event_type,amount_raw,reference_id,tx_hash,created_at FROM mission_budget_ledger LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,action,target_type,target_id,details,created_at FROM admin_audit LIMIT 0').all();
    await c.env.DB.prepare('SELECT cycle_id,user_id,opened_at,expires_at,claimed_at FROM daily_task_windows LIMIT 0').all();
    await c.env.DB.prepare('SELECT cycle_id,user_id,original_gross_raw,expected_gross_raw,adjustment_raw,created_at FROM mining_rate_adjustments LIMIT 0').all();
    await c.env.DB.prepare('SELECT card_number,loyalty_level_floor FROM ifzi_season_profiles LIMIT 0').all();
    await c.env.DB.prepare('SELECT user_id,balance_raw,verified_at FROM ifzi_season_balance_cache LIMIT 0').all();
    await c.env.DB.prepare('SELECT key,value,updated_at FROM ifzi_runtime_config LIMIT 0').all();
    await c.env.DB.prepare('SELECT user_id,balls_remaining,next_refill_at,best_score,updated_at FROM arcade_players LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,user_id,shots_used,knocked_ids,shots_json,reward_raw,reserved_raw,status,last_shot_no,last_result,expires_at,created_at,completed_at FROM arcade_rounds LIMIT 0').all();
    await c.env.DB.prepare('SELECT fee_raw,payout_raw FROM withdrawals LIMIT 0').all();
    await c.env.DB.prepare('SELECT id,withdrawal_id,user_id,fee_raw,payout_raw,status,distribution_tx_hash,created_at,updated_at FROM withdrawal_fee_ledger LIMIT 0').all();
    const jwtSecretConfigured=!!c.env.JWT_SECRET&&c.env.JWT_SECRET.length>=32;
    const adminSecretConfigured=!!c.env.ADMIN_SECRET&&c.env.ADMIN_SECRET.length>=32;
    let boostReceiverConfigured=false;
    try{Address.parse(c.env.TON_BOOST_RECEIVER);boostReceiverConfigured=true}catch{}
    const ready=jwtSecretConfigured&&adminSecretConfigured;
    return c.json({ok:ready,service:'ifzi-mining-api',database:true,migrations:'ready',jwt_secret_configured:jwtSecretConfigured,admin_secret_configured:adminSecretConfigured,boost_receiver_configured:boostReceiverConfigured,telegram_bot_configured:!!normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||''),ts:Date.now()},ready?200:503);
  }catch(e){
    return c.json({ok:false,service:'ifzi-mining-api',database:false,error:e instanceof Error?e.message:'PostgreSQL readiness check failed',ts:Date.now()},503);
  }
});

function jsonError(c:any, message:string, status=400) { return c.json({error:message},status); }
function b64url(data:Uint8Array|string) {
  const bytes=typeof data==='string'?new TextEncoder().encode(data):data;
  let binary=''; for(const b of bytes) binary+=String.fromCharCode(b);
  return btoa(binary).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
}
function fromB64(value:string):Uint8Array {
  const raw=atob(value); return Uint8Array.from(raw,c=>c.charCodeAt(0));
}
function rawAddress(input:string){return Address.parse(input).toRawString();}
function parseAmount(value:unknown):bigint {
  if(typeof value!=='string' && typeof value!=='number') throw new Error('amount must be a decimal number');
  const s=String(value).trim();
  if(!/^\d{1,12}(\.\d{1,9})?$/.test(s)) throw new Error('invalid IFZI amount');
  const [whole,frac='']=s.split('.');
  return BigInt(whole)*UNIT+BigInt((frac+'000000000').slice(0,9));
}
function fmt(raw:string|bigint){const n=BigInt(raw);return (Number(n)/1e9).toLocaleString('en-US',{maximumFractionDigits:9});}
function nowSec(){return Math.floor(Date.now()/1000);}
async function getBoostRewardTokens(c:any,paidAt:number):Promise<number>{
  const oldRule=await c.env.DB.prepare("SELECT value FROM ifzi_runtime_config WHERE key='boost_task_reward_effective_at'").first() as any;
  const newRule=await c.env.DB.prepare("SELECT value FROM ifzi_runtime_config WHERE key='boost_task_reward_15000_effective_at'").first() as any;
  const oldEffectiveAt=Number(oldRule?.value||BOOST_REWARD_EFFECTIVE_AT);
  const newEffectiveAt=Number(newRule?.value||1798409575);
  // Preserve the exact historic reward schedule for payments made before the 15,000 IFZI rollout.
  if(paidAt>=newEffectiveAt)return 15_000;
  return paidAt<oldEffectiveAt?2_500:5_000;
}

const ARCADE_MAX_BALLS=7;
const ARCADE_REFILL_SECONDS=3*60*60;
const ARCADE_ROUND_TTL_SECONDS=24*60*60;
const ARCADE_ROUND_RESERVE=2350n*UNIT;
const ARCADE_CAN_LAYOUT=[
 {id:0,x:157,y:422,w:34,h:45},{id:1,x:199,y:422,w:34,h:45},{id:2,x:241,y:422,w:34,h:45},{id:3,x:283,y:422,w:34,h:45},
 {id:4,x:325,y:422,w:34,h:45},{id:5,x:367,y:422,w:34,h:45},{id:6,x:409,y:422,w:34,h:45}
];
function segmentHitsExpandedCan(x0:number,y0:number,x1:number,y1:number,can:any,radius=14){
 const left=can.x-radius,right=can.x+can.w+radius,top=can.y-radius,bottom=can.y+can.h+radius;
 const dx=x1-x0,dy=y1-y0;let tMin=0,tMax=1;
 const clip=(p:number,q:number)=>{
  if(Math.abs(p)<1e-9)return q>=0;
  const t=q/p;
  if(p<0){if(t>tMax)return false;if(t>tMin)tMin=t;}
  else{if(t<tMin)return false;if(t<tMax)tMax=t;}
  return true;
 };
 return clip(-dx,x0-left)&&clip(dx,right-x0)&&clip(-dy,y0-top)&&clip(dy,bottom-y0);
}
function arcadeInitialCanStates(knocked:number[]=[]){
 return ARCADE_CAN_LAYOUT.map(can=>{const down=knocked.includes(can.id),angle=down?(can.id%2?.82:-.82):0,halfY=(can.w*Math.abs(Math.sin(angle))+can.h*Math.abs(Math.cos(angle)))/2;return{id:can.id,x:can.x+can.w/2+(down?(can.id%2?7:-7):0),y:down?467-halfY:can.y+can.h/2,vx:0,vy:0,angle,omega:0,knocked:down}});
}
function parseArcadeShotHistory(value:any):any[]{
 try{const parsed=Array.isArray(value)?value:JSON.parse(String(value||'[]'));return Array.isArray(parsed)?parsed:[];}catch{return [];}
}
function simulateArcadeShot(dx:number,dy:number,already:number[],previousStates:any[]=[]){
 const len=Math.hypot(dx,dy),pull=Math.max(0,Math.min(1,len/112));
 const speed=95+Math.pow(pull,1.55)*405,dt=1/120,steps=420;
 const prior=new Map((Array.isArray(previousStates)?previousStates:[]).map(s=>[Number(s.id),s]));
 const cans=ARCADE_CAN_LAYOUT.map(layout=>{
  const saved=prior.get(layout.id);
  return {id:layout.id,w:layout.w,h:layout.h,x:Number(saved?.x??(layout.x+layout.w/2)),y:Number(saved?.y??(layout.y+layout.h/2)),vx:Number(saved?.vx||0),vy:Number(saved?.vy||0),angle:Number(saved?.angle||0),omega:Number(saved?.omega||0),knocked:already.includes(layout.id)||!!saved?.knocked};
 });
 const knocked=new Set<number>(already),newly:number[]=[],canImpulses:any[]=[],hitThisShot=new Set<number>(),contactedPairs=new Set<string>();
 let bx=604,by=455,bvx=-dx/(len||1)*speed,bvy=-dy/(len||1)*speed;
 const clamp=(v:number,a:number,b:number)=>Math.max(a,Math.min(b,v));
 const updateImpulse=(c:any,time:number)=>{const event=canImpulses.find((e:any)=>e.id===c.id);if(event){event.x=Math.round(c.x*100)/100;event.y=Math.round(c.y*100)/100;event.vx=Math.round(c.vx*100)/100;event.vy=Math.round(c.vy*100)/100;event.omega=Math.round(c.omega*1000)/1000;event.angle=Math.round(c.angle*1000)/1000;event.t=Math.round(time*1000)/1000}};
 const mark=(c:any,time:number)=>{
  if(c.knocked){updateImpulse(c,time);return}c.knocked=true;knocked.add(c.id);newly.push(c.id);
  canImpulses.push({id:c.id,x:Math.round(c.x*100)/100,y:Math.round(c.y*100)/100,vx:Math.round(c.vx*100)/100,vy:Math.round(c.vy*100)/100,omega:Math.round(c.omega*1000)/1000,angle:Math.round(c.angle*1000)/1000,t:Math.round(time*1000)/1000});
 };
 for(let step=0;step<steps;step++){
  const time=step*dt;
  bvy+=690*dt;bx+=bvx*dt;by+=bvy*dt;
  for(const c of cans){
   c.vy+=690*dt;c.x+=c.vx*dt;c.y+=c.vy*dt;c.angle=clamp(c.angle+c.omega*dt,-1.48,1.48);
   c.vx*=.996;c.vy*=.996;c.omega*=.994;
   const co=Math.abs(Math.cos(c.angle)),si=Math.abs(Math.sin(c.angle));
   const halfY=(c.w*si+c.h*co)/2;
   if(c.y+halfY>467){
    c.y=467-halfY;if(c.vy>0)c.vy=-c.vy*.12;else c.vy*=.18;
    c.vx*=.965;c.omega*=.965;
    if(Math.abs(c.vy)<8)c.vy=0;if(Math.abs(c.omega)<.025)c.omega=0;
   }
  }
  // Swept-in-time ball contact. A ball can strike each can only once per throw.
  for(const c of cans){
   if(hitThisShot.has(c.id))continue;
   const dxBall=bx-c.x,dyBall=by-c.y,dist=Math.hypot(dxBall,dyBall),limit=14+20;
   if(dist>limit)continue;
   const nx=dxBall/(dist||1),ny=dyBall/(dist||1),vn=(bvx-c.vx)*nx+(bvy-c.vy)*ny;
   if(vn>=0)continue;
   const impulse=Math.min(520,-vn*.76),ix=-nx*impulse,iy=-ny*impulse;
   c.vx+=ix/1.25;c.vy+=iy/1.25;
   const offsetY=clamp(by-c.y,-19,19);
   c.omega=clamp(c.omega-(offsetY*ix)/820,-6,6);
   if(impulse>22)mark(c,time);
   bvx+=nx*impulse/.62;bvy+=ny*impulse/.62;
   bx=c.x+nx*(limit+1);by=c.y+ny*(limit+1);hitThisShot.add(c.id);
  }
  // Actual can-to-can contact: rotated can footprints must overlap. A nearby can
  // is never marked down merely because it is close; it needs a real push.
  for(let i=0;i<cans.length;i++)for(let j=i+1;j<cans.length;j++){
   const a=cans[i],b=cans[j],dxPair=b.x-a.x,dyPair=b.y-a.y;
   const ax=(a.w*Math.abs(Math.cos(a.angle))+a.h*Math.abs(Math.sin(a.angle)))/2;
   const ay=(a.w*Math.abs(Math.sin(a.angle))+a.h*Math.abs(Math.cos(a.angle)))/2;
   const bxh=(b.w*Math.abs(Math.cos(b.angle))+b.h*Math.abs(Math.sin(b.angle)))/2;
   const byh=(b.w*Math.abs(Math.sin(b.angle))+b.h*Math.abs(Math.cos(b.angle)))/2;
   const overlapX=ax+bxh-Math.abs(dxPair),overlapY=ay+byh-Math.abs(dyPair);
   if(overlapX<=0||overlapY<=0)continue;
   const horizontal=overlapX<overlapY,nx=horizontal?(dxPair>=0?1:-1):0,ny=horizontal?0:(dyPair>=0?1:-1);
   const closing=(b.vx-a.vx)*nx+(b.vy-a.vy)*ny,pairKey=a.id+':'+b.id,firstContact=!contactedPairs.has(pairKey);
   const driveA=horizontal&&a.angle*nx>.28?Math.abs(a.omega)*18+Math.abs(a.vx)*.28:0;
   const driveB=horizontal&&b.angle*nx<-.28?Math.abs(b.omega)*18+Math.abs(b.vx)*.28:0;
   const impulse=firstContact?Math.max(closing<0?-closing*.72:0,driveA,driveB):0;
   const penetration=horizontal?overlapX:overlapY;
   if(penetration>0){const shift=penetration*.51;if(horizontal){a.x-=nx*shift;b.x+=nx*shift}else{a.y-=ny*shift;b.y+=ny*shift}}
   if(impulse>8){
    contactedPairs.add(pairKey);
    if(driveA>=driveB&&driveA>0){
     b.vx+=nx*impulse/1.25;b.vy+=ny*impulse/1.25;b.omega=clamp(b.omega+nx*impulse*.009,-6,6);
     a.vx-=nx*impulse*.16;a.vy-=ny*impulse*.16;updateImpulse(a,time);
     if(impulse>19)mark(b,time);
    }else if(driveB>0){
     a.vx-=nx*impulse/1.25;a.vy-=ny*impulse/1.25;a.omega=clamp(a.omega-nx*impulse*.009,-6,6);
     b.vx+=nx*impulse*.16;b.vy+=ny*impulse*.16;updateImpulse(b,time);
     if(impulse>19)mark(a,time);
    }else{
     a.vx-=nx*impulse*.48;a.vy-=ny*impulse*.48;b.vx+=nx*impulse*.48;b.vy+=ny*impulse*.48;
     a.omega=clamp(a.omega-nx*impulse*.012,-6,6);b.omega=clamp(b.omega+nx*impulse*.012,-6,6);
     if(impulse>25){mark(a,time);mark(b,time)}
    }
   }
  }
  if(bx<-35||bx>760||by>640||by<-50)break;
 }
 const canStates=cans.map(c=>({id:c.id,x:Math.round(c.x*100)/100,y:Math.round(c.y*100)/100,vx:Math.round(c.vx*100)/100,vy:Math.round(c.vy*100)/100,angle:Math.round(c.angle*1000)/1000,omega:Math.round(c.omega*1000)/1000,knocked:c.knocked}));
 return {newly_knocked:newly,knocked_ids:[...knocked].sort((a,b)=>a-b),can_impulses:canImpulses,can_states:canStates,speed};
}
function arcadeStatePayload(round:any,player:any){
 const knocked=Array.isArray(round?.knocked_ids)?round.knocked_ids:[],history=parseArcadeShotHistory(round?.shots_json),lastShot=history.length?history[history.length-1]:null;
 return {ok:true,status:round?'active':Number(player?.balls_remaining||0)>0?'ready':'empty',round_id:round?.id||null,shots_used:Number(round?.shots_used||0),cans_down:knocked.length,knocked_ids:knocked,can_states:lastShot?.can_states||arcadeInitialCanStates(knocked),reward_total:round?.reward_raw?fmt(round.reward_raw):'0',reward_total_raw:(BigInt(round?.reward_raw||'0')/UNIT).toString(),balls_remaining:Number(player?.balls_remaining??ARCADE_MAX_BALLS),next_refill_at:Number(player?.next_refill_at||0),best_score:Number(player?.best_score||0),expires_at:Number(round?.expires_at||0)};
}
async function expireArcadeRound(c:any,round:any,now:number){
 const reserve=BigInt(round.reserved_raw||'0');
 const results=await c.env.DB.batch([
  c.env.DB.prepare("UPDATE arcade_rounds SET status='expired',reserved_raw='0',completed_at=? WHERE id=? AND status='active' AND expires_at<=?").bind(now,round.id,now),
  c.env.DB.prepare("UPDATE pool_state SET reserved_raw=GREATEST(0,CAST(reserved_raw AS NUMERIC)-CAST(? AS NUMERIC))::text WHERE id=1 AND changes()=1").bind(reserve.toString())
 ]);return results[0]?.meta?.changes===1;
}
async function expireOldArcadeRounds(c:any,now:number){
 await c.env.DB.prepare("WITH expired AS (SELECT COALESCE(SUM(CAST(reserved_raw AS NUMERIC)),0) AS reserve_raw FROM arcade_rounds WHERE status='active' AND expires_at<=?), marked AS (UPDATE arcade_rounds SET status='expired',reserved_raw='0',completed_at=? WHERE status='active' AND expires_at<=? RETURNING id) UPDATE pool_state SET reserved_raw=GREATEST(0,CAST(reserved_raw AS NUMERIC)-(SELECT reserve_raw FROM expired))::text WHERE id=1 AND EXISTS(SELECT 1 FROM marked)").bind(now,now,now).run();
 // Keep only 30 days of round telemetry. Reward balances and the permanent pool ledger remain untouched.
 await c.env.DB.prepare("DELETE FROM arcade_rounds WHERE status IN ('completed','expired') AND created_at<?").bind(now-30*DAY).run();
}
app.get('/api/arcade/state',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);const now=nowSec();
 const [player,round]=await Promise.all([
  c.env.DB.prepare('SELECT balls_remaining,next_refill_at,best_score FROM arcade_players WHERE user_id=?').bind(user.id).first() as Promise<any>,
  c.env.DB.prepare("SELECT id,shots_used,knocked_ids,shots_json,reward_raw,reserved_raw,status,last_shot_no,last_result,expires_at FROM arcade_rounds WHERE user_id=? AND status='active' ORDER BY created_at DESC LIMIT 1").bind(user.id).first() as Promise<any>
 ]);
 if(round&&Number(round.expires_at)<=now){await expireArcadeRound(c,round,now);return c.json(arcadeStatePayload(null,player));}
 return c.json(arcadeStatePayload(round,player));
});
app.post('/api/arcade/start',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);const now=nowSec();
 await expireOldArcadeRounds(c,now);
 await c.env.DB.prepare("INSERT INTO arcade_players(user_id,balls_remaining,next_refill_at,best_score,updated_at) VALUES(?,7,0,0,?) ON CONFLICT(user_id) DO NOTHING").bind(user.id,now).run();
 let player=await c.env.DB.prepare('SELECT balls_remaining,next_refill_at,best_score FROM arcade_players WHERE user_id=?').bind(user.id).first() as any;
 if(Number(player?.balls_remaining||0)===0&&Number(player?.next_refill_at||0)>0&&Number(player.next_refill_at)<=now){
  await c.env.DB.prepare('UPDATE arcade_players SET balls_remaining=7,next_refill_at=0,updated_at=? WHERE user_id=? AND balls_remaining=0 AND next_refill_at<=?').bind(now,user.id,now).run();
  player=await c.env.DB.prepare('SELECT balls_remaining,next_refill_at,best_score FROM arcade_players WHERE user_id=?').bind(user.id).first() as any;
 }
 let round=await c.env.DB.prepare("SELECT id,shots_used,knocked_ids,shots_json,reward_raw,reserved_raw,status,last_shot_no,last_result,expires_at FROM arcade_rounds WHERE user_id=? AND status='active' ORDER BY created_at DESC LIMIT 1").bind(user.id).first() as any;
 if(round&&Number(round.expires_at)<=now){await expireArcadeRound(c,round,now);round=null;}
 if(round)return c.json(arcadeStatePayload(round,player));
 if(Number(player?.balls_remaining||0)<=0)return c.json(arcadeStatePayload(null,player));
 const id=crypto.randomUUID(),expires=now+ARCADE_ROUND_TTL_SECONDS;
 try{
  const results=await c.env.DB.batch([
   c.env.DB.prepare("UPDATE pool_state SET reserved_raw=(CAST(reserved_raw AS NUMERIC)+?)::text WHERE id=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=?").bind(ARCADE_ROUND_RESERVE.toString(),ARCADE_ROUND_RESERVE.toString()),
   c.env.DB.prepare("INSERT INTO arcade_rounds(id,user_id,shots_used,knocked_ids,shots_json,reward_raw,reserved_raw,status,expires_at,created_at) SELECT ?,?,0,ARRAY[]::integer[],'[]'::jsonb,'0',?,'active',?,? WHERE changes()=1").bind(id,user.id,ARCADE_ROUND_RESERVE.toString(),expires,now)
  ]);
  if(results[0]?.meta?.changes!==1||results[1]?.meta?.changes!==1)return jsonError(c,'Arcade rewards are temporarily unavailable. Please try again later.',503);
 }catch(error){
  const raced=await c.env.DB.prepare("SELECT id,shots_used,knocked_ids,shots_json,reward_raw,reserved_raw,status,last_shot_no,last_result,expires_at FROM arcade_rounds WHERE user_id=? AND status='active' ORDER BY created_at DESC LIMIT 1").bind(user.id).first() as any;
  if(raced)return c.json(arcadeStatePayload(raced,player));console.error('IFZI arcade round creation failed',error);return jsonError(c,'Could not safely start an arcade round. Please retry.',503);
 }
 round=await c.env.DB.prepare("SELECT id,shots_used,knocked_ids,reward_raw,reserved_raw,status,last_shot_no,last_result,expires_at FROM arcade_rounds WHERE id=? AND user_id=?").bind(id,user.id).first() as any;
 return c.json(arcadeStatePayload(round,player));
});
app.post('/api/arcade/shot',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);const body=await c.req.json().catch(()=>({}));
 const roundId=String(body.roundId||''),shotNo=Number(body.shotNo),dx0=Number(body.dx),dy0=Number(body.dy);
 if(!roundId||roundId.length>80||!Number.isInteger(shotNo)||shotNo<1||shotNo>ARCADE_MAX_BALLS||!Number.isFinite(dx0)||!Number.isFinite(dy0))return jsonError(c,'Invalid arcade shot.',400);
 const rawLen=Math.hypot(dx0,dy0),scale=rawLen>112?112/rawLen:1,dx=dx0*scale,dy=dy0*scale,len=Math.hypot(dx,dy);if(len<13)return jsonError(c,'Pull the ball farther back before releasing.',400);
 const round=await c.env.DB.prepare('SELECT * FROM arcade_rounds WHERE id=? AND user_id=?').bind(roundId,user.id).first() as any;
 if(!round)return jsonError(c,'Arcade round not found. Start a new round.',404);
 if(Number(round.last_shot_no||0)===shotNo&&round.last_result)return c.json({...round.last_result,replayed:true});
 if(round.status!=='active'||Number(round.expires_at)<=nowSec())return jsonError(c,'This arcade round has expired. Start a new round.',409);
 if(shotNo!==Number(round.shots_used||0)+1)return jsonError(c,'Shot number is out of date. Refresh the game state before continuing.',409);
 const player=await c.env.DB.prepare('SELECT balls_remaining,next_refill_at,best_score FROM arcade_players WHERE user_id=?').bind(user.id).first() as any;
 if(!player||Number(player.balls_remaining)<=0)return jsonError(c,'No arcade balls remain. Wait for the next refill.',409);
 const previous=Array.isArray(round.knocked_ids)?round.knocked_ids.map(Number):[],history=parseArcadeShotHistory(round.shots_json),previousStates=history.length?history[history.length-1]?.can_states||arcadeInitialCanStates(previous):arcadeInitialCanStates(previous),sim=simulateArcadeShot(dx,dy,previous,previousStates),allDown=sim.knocked_ids.length===ARCADE_CAN_LAYOUT.length;
 const ballsRemaining=Math.max(0,Number(player.balls_remaining)-1),completed=allDown||shotNo>=ARCADE_MAX_BALLS||ballsRemaining===0;
 const rewardDelta=BigInt(sim.newly_knocked.length*50+(allDown?2000:0))*UNIT,oldReserve=BigInt(round.reserved_raw||'0');
 if(rewardDelta>oldReserve)return jsonError(c,'Arcade reward reservation is inconsistent. Contact support; no duplicate reward was issued.',409);
 const release=completed?oldReserve-rewardDelta:0n,reserveDecrease=rewardDelta+release,rewardTotal=BigInt(round.reward_raw||'0')+rewardDelta;
 const down=sim.knocked_ids.length,nextRefill=ballsRemaining===0?(Number(player.next_refill_at)||nowSec()+ARCADE_REFILL_SECONDS):Number(player.next_refill_at||0);
 let shotHistory:any[]=[];try{shotHistory=Array.isArray(round.shots_json)?round.shots_json:JSON.parse(String(round.shots_json||'[]'));}catch{}
 shotHistory.push({n:shotNo,dx:Math.round(dx*100)/100,dy:Math.round(dy*100)/100,hits:sim.newly_knocked,can_states:sim.can_states,t:nowSec()});
 const resultPayload={ok:true,round_id:roundId,shot_no:shotNo,newly_knocked:sim.newly_knocked,can_impulses:sim.can_impulses,can_states:sim.can_states,knocked_ids:sim.knocked_ids,cans_down:down,balls_remaining:ballsRemaining,next_refill_at:nextRefill,best_score:Math.max(Number(player.best_score||0),down),reward_delta:fmt(rewardDelta),reward_total:fmt(rewardTotal),reward_delta_raw:(rewardDelta/UNIT).toString(),reward_total_raw:(rewardTotal/UNIT).toString(),completed,cleared:allDown,shots_used:shotNo};
 const statements=[
  c.env.DB.prepare("SELECT id FROM arcade_rounds WHERE id=? AND user_id=? AND status='active' AND shots_used=? FOR UPDATE").bind(roundId,user.id,shotNo-1),
  c.env.DB.prepare("SELECT user_id FROM arcade_players WHERE user_id=? AND balls_remaining>0 FOR UPDATE").bind(user.id),
  c.env.DB.prepare("UPDATE arcade_rounds SET shots_used=?,knocked_ids=?::integer[],shots_json=?::jsonb,reward_raw=(CAST(reward_raw AS NUMERIC)+CAST(? AS NUMERIC))::text,reserved_raw=(CAST(reserved_raw AS NUMERIC)-CAST(? AS NUMERIC))::text,status=?,last_shot_no=?,last_result=?::jsonb,expires_at=?,completed_at=? WHERE id=? AND user_id=? AND status='active' AND shots_used=? AND changes()=1")
   .bind(shotNo,'{'+sim.knocked_ids.join(',')+'}',JSON.stringify(shotHistory),rewardDelta.toString(),reserveDecrease.toString(),completed?'completed':'active',shotNo,JSON.stringify(resultPayload),nowSec()+ARCADE_ROUND_TTL_SECONDS,completed?nowSec():null,roundId,user.id,shotNo-1),
  c.env.DB.prepare("UPDATE arcade_players SET balls_remaining=balls_remaining-1,next_refill_at=CASE WHEN balls_remaining=1 THEN ? ELSE next_refill_at END,best_score=GREATEST(best_score,?),updated_at=? WHERE user_id=? AND balls_remaining>0 AND changes()=1").bind(nextRefill,down,nowSec(),user.id),
  c.env.DB.prepare("UPDATE pool_state SET distributed_raw=(CAST(distributed_raw AS NUMERIC)+CAST(? AS NUMERIC))::text,reserved_raw=GREATEST(0,CAST(reserved_raw AS NUMERIC)-CAST(? AS NUMERIC))::text WHERE id=1 AND changes()=1 AND CAST(reserved_raw AS NUMERIC)>=CAST(? AS NUMERIC)").bind(rewardDelta.toString(),reserveDecrease.toString(),reserveDecrease.toString())
 ];
 if(rewardDelta>0n){
  statements.push(c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'arcade_reward',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),user.id,rewardDelta.toString(),roundId+':'+shotNo,nowSec()));
  statements.push(c.env.DB.prepare("INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT ?,?,?,'0' WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='arcade_reward' AND reference_id=?) ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS NUMERIC)+CAST(EXCLUDED.available_raw AS NUMERIC))::text,total_earned_raw=(CAST(reward_balances.total_earned_raw AS NUMERIC)+CAST(EXCLUDED.total_earned_raw AS NUMERIC))::text").bind(user.id,rewardDelta.toString(),rewardDelta.toString(),roundId+':'+shotNo));
 }
 const results=await c.env.DB.batch(statements);
 if(results[0]?.meta?.changes!==1||results[1]?.meta?.changes!==1||results[2]?.meta?.changes!==1||results[3]?.meta?.changes!==1||results[4]?.meta?.changes!==1||(rewardDelta>0n&&(results[5]?.meta?.changes!==1||results[6]?.meta?.changes!==1))){
  const latest=await c.env.DB.prepare('SELECT last_shot_no,last_result FROM arcade_rounds WHERE id=? AND user_id=?').bind(roundId,user.id).first() as any;
  if(Number(latest?.last_shot_no||0)===shotNo&&latest?.last_result)return c.json({...latest.last_result,replayed:true});
  return jsonError(c,'The shot was not committed. Refresh the arcade state before trying again.',409);
 }
 return c.json(resultPayload);
});

app.post('/api/session/refresh',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Session expired; reconnect the TON wallet to continue',401);
  return c.json({ok:true,token:await issueJWT(c.env,user),wallet_address:user.wallet_raw,wallet_status:user.wallet_status,expires_in:30*DAY});
});
app.post('/api/session/telegram-restore',async c=>{
  const body=await c.req.json().catch(()=>({}));
  const botToken=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
  if(!botToken)return jsonError(c,'Telegram bot token is not configured on the server',503);
  let telegramId:string;
  try{telegramId=await validateTelegramInitData(String(body.telegramInitData||''),botToken)}
  catch(e){return jsonError(c,e instanceof Error?e.message:'Telegram identity verification failed',401)}
  const user=await c.env.DB.prepare('SELECT id,wallet_raw,wallet_status,network,referred_by,telegram_id FROM users WHERE telegram_id=? LIMIT 1').bind(telegramId).first() as User|null;
  if(!user)return jsonError(c,'No existing IFZI account is linked to this Telegram ID. Connect the wallet previously used for this account.',404);
  if(user.wallet_status!=='approved')return jsonError(c,'This IFZI account is not approved for mining. Contact support before changing its wallet.',403);
  // Telegram identity restores the existing account only. This endpoint never changes
  // wallet_raw, balances, mining cycles, claims, referrals, or withdrawal records.
  return c.json({ok:true,token:await issueJWT(c.env,user),wallet_address:user.wallet_raw,wallet_status:user.wallet_status,telegram_id:user.telegram_id,restored:true});
});
async function getUser(c:any):Promise<User|null>{
  // The JWT is issued only after Telegram initData has been verified during
  // wallet connection. It is signed, expires after 30 days and is bound to the
  // Telegram ID + wallet stored on the account. Do not revalidate the one-hour
  // Telegram initData on every request: Telegram does not refresh it in-place.
  const h=c.req.header('Authorization'); if(!h?.startsWith('Bearer '))return null;
  const p=await verifyJWT(c.env,h.slice(7)); if(!p)return null;
  const user=await c.env.DB.prepare('SELECT id,wallet_raw,wallet_status,network,referred_by,telegram_id,telegram_username,telegram_first_name,telegram_last_name FROM users WHERE id=?').bind(p.sub).first() as User|null;
  if(!user||!user.telegram_id||p.tg!==user.telegram_id||p.wallet!==user.wallet_raw)return null;
  return user;
}
async function issueJWT(env:Bindings,user:User){
  if(!env.JWT_SECRET || env.JWT_SECRET.length < 32) throw new Error('JWT_SECRET must be configured as a strong server secret (at least 32 characters)');
  const head=b64url(JSON.stringify({alg:'HS256',typ:'JWT'}));
  if(!user.telegram_id)throw new Error('A verified Telegram account is required before issuing an IFZI session');
  const body=b64url(JSON.stringify({sub:user.id,wallet:user.wallet_raw,tg:user.telegram_id,iat:nowSec(),exp:nowSec()+30*DAY}));
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.JWT_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const sig=new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(head+'.'+body)));
  return head+'.'+body+'.'+b64url(sig);
}
async function verifyJWT(env:Bindings,token:string):Promise<{sub:string;wallet:string;tg:string}|null>{
  try{
    if(!env.JWT_SECRET||token.length>4096)return null;
    const parts=token.split('.');if(parts.length!==3)return null;
    const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.JWT_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
    const sig=new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(parts[0]+'.'+parts[1])));
    if(b64url(sig)!==parts[2])return null;
    const p=JSON.parse(new TextDecoder().decode(fromB64(parts[1])));
    if(!p.sub||!p.wallet||!/^[0-9]{5,20}$/.test(String(p.tg||''))||p.exp<nowSec())return null;
    return {sub:p.sub,wallet:p.wallet,tg:String(p.tg)};
  }catch{return null;}
}
async function getVerifiedIfziBalanceRaw(env:Bindings,walletRaw:string):Promise<bigint>{
  const master=Address.parse(env.JETTON_MASTER).toString({urlSafe:true,bounceable:true,testOnly:false});
  const wallet=Address.parse(walletRaw).toString({urlSafe:true,bounceable:true,testOnly:false});
  const base=(env.TONAPI_BASE||'https://tonapi.io').replace(/\/$/,'');
  const response=await fetch(base+'/v2/accounts/'+encodeURIComponent(wallet)+'/jettons/'+encodeURIComponent(master),{signal:AbortSignal.timeout(8000)});
  if(response.status===404)return 0n;
  if(!response.ok)throw new Error('Unable to verify IFZI balance from TON mainnet (HTTP '+response.status+')');
  const data=await response.json() as any;
  if(!data||data.jetton?.address===undefined)throw new Error('IFZI jetton balance response is incomplete');
  return BigInt(data.balance||'0');
}

const IFZI_LP_PILOT_ADMIN_TELEGRAM_ID = '297930454';
const IFZI_LP_PILOT_TREASURY = 'UQAzPsvm5wnLdBiVqNV07mJvDEDZEfT1fQb08tw0oE4Lb40D';
const IFZI_LP_PILOT_TREASURY_RAW = Address.parse(IFZI_LP_PILOT_TREASURY).toRawString();
const IFZI_LP_PILOT_MASTER_RAW = '0:6301ed611baaa2ec0a9211747b07ab6e780bd8e6e38d1c30086bc7c9b97fc1eb';
const IFZI_LP_PILOT_POOL = 'EQBjAe1hG6qi7AqSEXR7B6tueAvY5uONHDAIa8fJuX_B64f8';
const IFZI_LP_PILOT_STEP_TON_NANO = '1000000000';

async function getVerifiedJettonBalanceRaw(env:Bindings,walletRaw:string,jettonMasterRaw:string):Promise<bigint>{
  const wallet=Address.parse(walletRaw).toString({urlSafe:true,bounceable:true,testOnly:false});
  const master=Address.parse(jettonMasterRaw).toString({urlSafe:true,bounceable:true,testOnly:false});
  const base=(env.TONAPI_BASE||'https://tonapi.io').replace(/\/$/,'');
  const response=await fetch(base+'/v2/accounts/'+encodeURIComponent(wallet)+'/jettons/'+encodeURIComponent(master),{signal:AbortSignal.timeout(10000)});
  if(response.status===404)return 0n;
  if(!response.ok)throw new Error('Unable to verify LP Jetton balance from TON Mainnet (HTTP '+response.status+')');
  const data=await response.json() as any;
  if(!data?.jetton?.address)throw new Error('TONAPI returned an incomplete LP Jetton balance response');
  if(Address.parse(String(data.jetton.address)).toRawString()!==Address.parse(jettonMasterRaw).toRawString())throw new Error('TONAPI returned a different Jetton master; LP balance verification stopped');
  if(Number(data.jetton.decimals)!==9)throw new Error('Unexpected LP Jetton decimals; LP verification stopped');
  return BigInt(data.balance||'0');
}
async function getIfziLpPoolData(env:Bindings):Promise<any>{
  const response=await fetch('https://api.ston.fi/v1/pools/by_market/'+encodeURIComponent('EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c')+'/'+encodeURIComponent('EQB9KGhnd0PA00ml_eXZoVrQKWrcxRv3NN3LNWoQp_RqDaA0'),{signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw new Error('STON.fi IFZI/TON pool lookup unavailable (HTTP '+response.status+')');
  const payload=await response.json() as any;
  const pools=payload?.pool_list||payload?.poolList||[];
  const pool=pools.find((candidate:any)=>{
    try{return Address.parse(String(candidate.address||'')).toRawString()===Address.parse(IFZI_LP_PILOT_POOL).toRawString()}catch{return false}
  });
  if(!pool)throw new Error('STON.fi did not return the configured IFZI/TON pool for the exact asset pair');
  if(Address.parse(String(pool.token0_address||'')).toRawString()!==Address.parse('EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c').toRawString()||Address.parse(String(pool.token1_address||'')).toRawString()!==Address.parse('EQB9KGhnd0PA00ml_eXZoVrQKWrcxRv3NN3LNWoQp_RqDaA0').toRawString())throw new Error('IFZI/TON LP pair changed; LP valuation stopped');
  return pool;
}
async function getLpMiningBoostFromBalance(env:Bindings,lpBalanceRaw:bigint):Promise<{tonEquivalentRaw:bigint,bonusPercent:number}>{
  if(lpBalanceRaw<=0n)return {tonEquivalentRaw:0n,bonusPercent:0};
  const pool=await getIfziLpPoolData(env);
  const reserveTon=BigInt(String(pool.reserve0||'0'));
  const totalSupply=BigInt(String(pool.lp_total_supply||'0'));
  if(reserveTon<=0n||totalSupply<=0n)throw new Error('STON.fi LP reserve or total supply is unavailable');
  // A balanced LP share contains the TON-side reserve and its equal-value
  // IFZI side. Multiply the TON reserve share by two to estimate total TON value.
  const tonEquivalentRaw=(2n*reserveTon*lpBalanceRaw)/totalSupply;
  const wholeTon=tonEquivalentRaw/1_000_000_000n;
  const bonusPercent=Number(wholeTon*3n>30n?30n:wholeTon*3n);
  return {tonEquivalentRaw,bonusPercent};
}


async function getLpDailyPriceQuote(env:Bindings){
  const key='ifzi_lp_daily_price_quote_v1';
  const cached=await env.DB.prepare('SELECT value FROM ifzi_runtime_config WHERE key=?').bind(key).first() as any;
  if(cached?.value){
    try{
      const quote=JSON.parse(String(cached.value));
      if(Number(quote.fetched_at)>0&&nowSec()-Number(quote.fetched_at)<DAY&&Number(quote.fetched_at)<=nowSec()+60)return quote;
    }catch{}
  }
  const pool=await getIfziLpPoolData(env);
  const reserveTon=BigInt(String(pool.reserve0||'0'));
  const reserveIfzi=BigInt(String(pool.reserve1||'0'));
  if(reserveTon<=0n||reserveIfzi<=0n)throw new Error('The IFZI/TON pool has no usable reserves for a price quote');
  const ifziAmountRaw=(reserveIfzi*1_000_000_000n+reserveTon-1n)/reserveTon;
  const quote={ifzi_amount_raw:ifziAmountRaw.toString(),fetched_at:nowSec(),pool_address:IFZI_LP_PILOT_POOL,source:'STON.fi pool reserves',target_ton_nano:'1000000000'};
  await env.DB.prepare('INSERT INTO ifzi_runtime_config (key,value,updated_at) VALUES (?,?,EXTRACT(EPOCH FROM now())::bigint) ON CONFLICT (key) DO UPDATE SET value=excluded.value,updated_at=EXCLUDED.updated_at').bind(key,JSON.stringify(quote)).run();
  return quote;
}

async function getLpPilotSnapshot(c:any,user:User){
  const telegramId=String(user.telegram_id||'');
  const current=await getVerifiedJettonBalanceRaw(c.env,IFZI_LP_PILOT_TREASURY_RAW,IFZI_LP_PILOT_MASTER_RAW);
  let lpMiningBoost={tonEquivalentRaw:0n,bonusPercent:0};
  try{lpMiningBoost=await getLpMiningBoostFromBalance(c.env,current)}catch(error){console.warn('IFZI LP bonus display unavailable; no bonus applied.',error)}
  await c.env.DB.prepare(
    'INSERT INTO ifzi_lp_pilot_state (telegram_id,treasury_wallet_raw,lp_jetton_master_raw,baseline_lp_raw) VALUES (?,?,?,?) ON CONFLICT (telegram_id) DO NOTHING'
  ).bind(telegramId,IFZI_LP_PILOT_TREASURY_RAW,IFZI_LP_PILOT_MASTER_RAW,current.toString()).run();
  const state=await c.env.DB.prepare(
    'SELECT telegram_id,treasury_wallet_raw,lp_jetton_master_raw,baseline_lp_raw,created_at,updated_at FROM ifzi_lp_pilot_state WHERE telegram_id=?'
  ).bind(telegramId).first() as any;
  if(!state||state.treasury_wallet_raw!==IFZI_LP_PILOT_TREASURY_RAW||state.lp_jetton_master_raw!==IFZI_LP_PILOT_MASTER_RAW)throw new Error('LP pilot treasury configuration does not match the protected server configuration');
  const result=await c.env.DB.prepare(
    'SELECT tier,step_min_lp_raw,cumulative_min_lp_raw,deposit_ton_nano,deposit_mode,deposit_amount_raw,quote_ifzi_per_ton_raw,quote_updated_at,status,created_at,confirmed_at FROM ifzi_lp_pilot_steps WHERE telegram_id=? ORDER BY tier ASC'
  ).bind(telegramId).all() as any;
  const steps=(result.results||[]) as any[];
  const baseline=BigInt(state.baseline_lp_raw||'0');
  const delta=current>baseline?current-baseline:0n;
  let unlockedTier=0;
  for(const step of steps){
    const tier=Number(step.tier);
    if(tier!==unlockedTier+1||delta<BigInt(step.cumulative_min_lp_raw||'0'))break;
    unlockedTier=tier;
    if(step.status!=='confirmed'){
      // Credit the 5,000 IFZI Gold reward exactly once after TON Mainnet
      // verifies the LP balance increase. The unique ledger key makes retries safe.
      // Credit first, then mark the step confirmed: a transient DB failure cannot
      // leave a confirmed level without its reward.
      const rewardRaw=(5_000n*UNIT).toString();
      const rewardRef='ifzi-gold-lp:'+telegramId+':'+tier;
      await c.env.DB.prepare(`
        WITH inserted AS (
          INSERT INTO pool_ledger (id,event_type,user_id,amount_raw,reference_id,created_at)
          VALUES (?, 'task_reward', ?, ?, ?, ?)
          ON CONFLICT (event_type,reference_id) DO NOTHING
          RETURNING amount_raw
        )
        INSERT INTO reward_balances (user_id,available_raw,total_earned_raw,total_referral_raw)
        SELECT ?,amount_raw,amount_raw,'0' FROM inserted
        ON CONFLICT (user_id) DO UPDATE SET
          available_raw=(COALESCE(NULLIF(reward_balances.available_raw,''),'0')::numeric+EXCLUDED.available_raw::numeric)::text,
          total_earned_raw=(COALESCE(NULLIF(reward_balances.total_earned_raw,''),'0')::numeric+EXCLUDED.total_earned_raw::numeric)::text
      `).bind(crypto.randomUUID(),user.id,rewardRaw,rewardRef,nowSec(),user.id).run();
      await c.env.DB.prepare(
        "UPDATE ifzi_lp_pilot_steps SET status='confirmed',confirmed_at=COALESCE(confirmed_at,now()) WHERE telegram_id=? AND tier=?"
      ).bind(telegramId,tier).run();
      step.status='confirmed';
      step.confirmed_at=step.confirmed_at||new Date().toISOString();
    }
  }
  const pendingStep=steps.find(step=>Number(step.tier)===unlockedTier+1&&step.status==='pending'&&delta<BigInt(step.cumulative_min_lp_raw||'0'));
  return {
    telegram_id:telegramId,
    treasury_wallet:IFZI_LP_PILOT_TREASURY,
    pool_address:IFZI_LP_PILOT_POOL,
    lp_jetton_master:IFZI_LP_PILOT_MASTER_RAW,
    lp_decimals:9,
    baseline_lp_raw:baseline.toString(),
    current_lp_raw:current.toString(),
    eligible_lp_raw:delta.toString(),
    unlocked_tier:unlockedTier,
    next_tier:unlockedTier<5?unlockedTier+1:null,
    pending_tier:pendingStep?Number(pendingStep.tier):null,
    can_add_next:unlockedTier<5&&!pendingStep,
    lp_ton_equivalent:fmt(lpMiningBoost.tonEquivalentRaw),
    lp_bonus_percent:lpMiningBoost.bonusPercent,
    steps:steps.map(step=>({
      tier:Number(step.tier),
      step_min_lp_raw:String(step.step_min_lp_raw),
      cumulative_min_lp_raw:String(step.cumulative_min_lp_raw),
      deposit_ton_nano:String(step.deposit_ton_nano),
      deposit_mode:String(step.deposit_mode||'TON'),
      deposit_amount_raw:step.deposit_amount_raw===null?null:String(step.deposit_amount_raw),
      quote_ifzi_per_ton_raw:step.quote_ifzi_per_ton_raw===null?null:String(step.quote_ifzi_per_ton_raw),
      quote_updated_at:step.quote_updated_at||null,
      status:step.status,
      created_at:step.created_at,
      confirmed_at:step.confirmed_at||null
    }))
  };
}

const MINING_RATE_EFFECTIVE_AT = 1797222586;
function holdingBonusPercent(balanceRaw:bigint):bigint{
  const whole=balanceRaw/UNIT;if(whole<=2_000_000n)return 0n;
  const steps=(whole-2_000_000n)/100_000n;return steps>100n?100n:steps;
}
async function getMiningBalanceSnapshot(c:any,user:User){
  let chainBalanceRaw=0n,balanceVerified=true,cacheUsed=false;
  try{chainBalanceRaw=await getVerifiedIfziBalanceRaw(c.env,user.wallet_raw)}
  catch(error){
    balanceVerified=false;
    const cached=await c.env.DB.prepare('SELECT balance_raw,verified_at FROM ifzi_season_balance_cache WHERE user_id=?').bind(user.id).first() as any;
    if(cached?.verified_at&&nowSec()-Number(cached.verified_at)<=DAY&&nowSec()>=Number(cached.verified_at)){chainBalanceRaw=BigInt(cached.balance_raw||'0');cacheUsed=true;}
    console.warn('IFZI live balance lookup unavailable; using recent verified cache plus internal rewards balance.',error);
  }
  const site=await c.env.DB.prepare('SELECT available_raw FROM reward_balances WHERE user_id=?').bind(user.id).first() as any;
  const siteBalanceRaw=BigInt(site?.available_raw||'0');
  let lpTonEquivalentRaw=0n,lpBonusPercent=0;
  // Private pilot only: do not activate LP mining boosts for public accounts yet.
  if(user.wallet_raw){
    try{
      const lpRaw=await getVerifiedJettonBalanceRaw(c.env,user.wallet_raw,IFZI_LP_PILOT_MASTER_RAW);
      const boost=await getLpMiningBoostFromBalance(c.env,lpRaw);
      lpTonEquivalentRaw=boost.tonEquivalentRaw;lpBonusPercent=boost.bonusPercent;
    }catch(error){console.warn('IFZI LP mining boost could not be verified; no LP bonus applied.',error);}
  }
  return {chainBalanceRaw,siteBalanceRaw,levelBalanceRaw:chainBalanceRaw>siteBalanceRaw?chainBalanceRaw:siteBalanceRaw,balanceVerified,cacheUsed,lpTonEquivalentRaw,lpBonusPercent};
}
function getWithdrawalPolicy(miningLevel:number,walletBalanceRaw:bigint){
 const whole=walletBalanceRaw/UNIT;let walletLevel=whole===0n?0:1;
 for(let i=1;i<levels.length;i++){if(whole>=levels[i][0])walletLevel=i+1}
 const level=whole===0n?0:Math.max(1,Math.min(11,Number(miningLevel||1),walletLevel));
 const minimumTokens=10_000;
 const baseMaximumTokens=level===0?10_000:level<=2?20_000:level*10_000;
 const extraHolding=whole>2_000_000n?whole-2_000_000n:0n;
 const holdingBonus=level>=11?extraHolding/100_000n:0n;
 const maximumTokens=Number(BigInt(baseMaximumTokens)*(100n+holdingBonus)/100n);
 return {level,walletLevel,minimum:BigInt(minimumTokens)*UNIT,maximum:BigInt(maximumTokens)*UNIT,minimumTokens,maximumTokens,holding_bonus_percent:Number(holdingBonus)};
}
async function ensureCycleHoldingSnapshot(c:any,user:User,cycle:any){
  if(cycle.status!=='running'||Number(cycle.level)<11||Number(cycle.started_at)<MINING_RATE_EFFECTIVE_AT||Number(cycle.holding_snapshot_at||0)>0)return cycle;
  const snapshot=await getMiningBalanceSnapshot(c,user);
  const usable=snapshot.balanceVerified||snapshot.cacheUsed||snapshot.siteBalanceRaw>=2_000_000n*UNIT;
  const baseRate=60_000n*UNIT,current=BigInt(cycle.daily_rate_raw||'0');
  if(!usable){
    if(current<baseRate){
      const repaired=await c.env.DB.prepare("UPDATE mining_cycles SET daily_rate_raw=?,gross_reward_raw=? WHERE id=? AND status='running' AND CAST(daily_rate_raw AS NUMERIC)<CAST(? AS NUMERIC)").bind(baseRate.toString(),baseRate.toString(),cycle.id,baseRate.toString()).run();
      if(repaired.meta.changes===1){cycle.daily_rate_raw=baseRate.toString();cycle.gross_reward_raw=baseRate.toString();}
    }
    return cycle;
  }
  const holdingBonus=holdingBonusPercent(snapshot.levelBalanceRaw);
  const lpBonus=BigInt(cycle.lp_bonus_percent||0);
  const calculated=(60_000n*(100n+holdingBonus+lpBonus)/100n)*UNIT;
  const finalRate=calculated>current?calculated:current;
  const finalBonus=Number(holdingBonus);
  const checkedAt=nowSec();
  const updated=await c.env.DB.prepare("UPDATE mining_cycles SET daily_rate_raw=?,gross_reward_raw=?,holding_bonus_percent=?,balance_snapshot_raw=?,holding_snapshot_at=? WHERE id=? AND status='running' AND holding_snapshot_at=0").bind(finalRate.toString(),finalRate.toString(),finalBonus,snapshot.levelBalanceRaw.toString(),checkedAt,cycle.id).run();
  if(updated.meta.changes===1){
    cycle.daily_rate_raw=finalRate.toString();cycle.gross_reward_raw=finalRate.toString();
    cycle.holding_bonus_percent=finalBonus;cycle.balance_snapshot_raw=snapshot.levelBalanceRaw.toString();cycle.holding_snapshot_at=checkedAt;
  }else{
    const latest=await c.env.DB.prepare("SELECT daily_rate_raw,gross_reward_raw,holding_bonus_percent,balance_snapshot_raw,holding_snapshot_at FROM mining_cycles WHERE id=?").bind(cycle.id).first() as any;
    if(latest)Object.assign(cycle,latest);
  }
  return cycle;
}
async function telegramWebhookSecret(botToken:string):Promise<string>{
  const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('IFZI Telegram webhook v1:'+botToken)));
  return [...bytes].map(x=>x.toString(16).padStart(2,'0')).join('');
}
async function ensureTelegramWebhook(botToken:string):Promise<void>{
  const secret=await telegramWebhookSecret(botToken);
  const url='https://ujaohrvinlqyicnkqjwi.supabase.co/functions/v1/ifzi-api/api/telegram/webhook';
  // Avoid racing duplicate setWebhook calls: wallet/connect and the Mini App
  // both used to configure the same webhook at once, triggering Telegram 429s.
  const infoResponse=await fetch('https://api.telegram.org/bot'+botToken+'/getWebhookInfo',{
    signal:AbortSignal.timeout(8000)
  });
  const info=await infoResponse.json().catch(()=>({}));
  if(!infoResponse.ok||info?.ok!==true)throw new Error(info?.description||'Telegram webhook status check failed');
  if(String(info.result?.url||'')===url)return;
  const response=await fetch('https://api.telegram.org/bot'+botToken+'/setWebhook',{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({url,secret_token:secret,allowed_updates:['message']}),
    signal:AbortSignal.timeout(8000)
  });
  const result=await response.json().catch(()=>({}));
  if(!response.ok||result?.ok!==true)throw new Error(result?.description||'Telegram webhook setup failed');
}
app.get('/health/telegram',async c=>{
  const botToken=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
  if(!botToken)return c.json({ok:false,webhook_configured:false,error:'Telegram bot token is not configured'},503);
  try{
    await ensureTelegramWebhook(botToken);
    const response=await fetch('https://api.telegram.org/bot'+botToken+'/getWebhookInfo',{signal:AbortSignal.timeout(8000)});
    const info=await response.json().catch(()=>({}));
    if(!response.ok||info?.ok!==true)throw new Error('Telegram webhook status check failed');
    const expected='https://ujaohrvinlqyicnkqjwi.supabase.co/functions/v1/ifzi-api/api/telegram/webhook';
    const configured=String(info.result?.url||'')===expected;
    return c.json({ok:configured,webhook_configured:configured,pending_updates:Number(info.result?.pending_update_count||0)},configured?200:503);
  }catch{
    return c.json({ok:false,webhook_configured:false,error:'Telegram webhook could not be verified or repaired'},503);
  }
});

async function localizeIfziTelegramMessage(db:D1DatabaseCompat|undefined,chatId:string,message:string):Promise<string>{
 if(!db)return message;
 try{
  const preference=await db.prepare('SELECT preferred_language FROM telegram_user_preferences WHERE telegram_id=?').bind(String(chatId)).first() as any;
  if(String(preference?.preferred_language||'en')!=='fa')return message;
  const pairs:[string,string][]=[
   ['You have been invited to an IFZI community campaign. Tap below to open the campaign and view its reward.','شما به یک کمپین اجتماعی IFZI دعوت شده‌اید. برای مشاهده پاداش، دکمه زیر را بزنید.'],
   ['Your invitation was received. Tap below to open IFZI and complete referral registration.','دعوت شما دریافت شد. برای ورود به IFZI و تکمیل ثبت دعوت، دکمه زیر را بزنید.'],
   ['Inviter code:','کد دعوت‌کننده:'],['Your numeric IFZI referral code:','کد عددی دعوت IFZI شما:'],
   ['Your personal invitation link:','لینک دعوت اختصاصی شما:'],['Open IFZI','باز کردن IFZI'],
   ['🎉 Successful invite!','🎉 دعوت موفق!'],['A new user joined IFZI using your referral link.','یک کاربر جدید با لینک دعوت شما به IFZI پیوست.'],
   ['+1,000 IFZI signup bonus credited.','۱٬۰۰۰ IFZI پاداش ثبت‌نام به موجودی شما اضافه شد.'],
   ['Time to grow your IFZI snowball!','زمان رشد پاداش IFZI شماست!'],
   ['Start mining before it is too late.','قبل از اینکه فرصت امروز را از دست بدهی، استخراج را شروع کن.'],
   ['Open IFZI, restart your mining cycle and keep building your community rewards.','وارد IFZI شو، چرخه استخراج را دوباره شروع کن و پاداش جامعه‌ات را افزایش بده.'],
   ['Your IFZI withdrawal request has been received.','درخواست برداشت IFZI شما دریافت شد.'],
   ['Amount:','مقدار:'],['Request ID:','شناسه درخواست:'],['Status: UNDER REVIEW','وضعیت: در حال بررسی'],
   ['Your request is waiting for admin review. We will notify you after payout confirmation.','درخواست شما در انتظار بررسی مدیر است. پس از تأیید تراکنش پرداخت به شما اطلاع می‌دهیم.'],
   ['IFZI withdrawal request approved','درخواست برداشت IFZI تأیید شد'],
   ['Your request ','درخواست شما '],[' has been approved.',' تأیید شد.'],
   [' was rejected and the reserved IFZI rewards balance has been returned to your account.',' رد شد و موجودی IFZI رزروشده به حساب شما بازگردانده شد.'],
   ['Your earlier 0.05 TON payment was found and verified. ','پرداخت قبلی ۰٫۰۵ TON شما پیدا و تأیید شد. '],
   ['Your 0.05 TON payment was verified. ','پرداخت ۰٫۰۵ TON شما تأیید شد. '],
   [' IFZI has now been credited automatically.',' IFZI به‌صورت خودکار به موجودی شما اضافه شد.'],
   [' IFZI has been credited to your in-app balance and the required task is complete.',' IFZI به موجودی داخل ربات شما اضافه شد و تسک الزامی تکمیل شد.'],
   ['Thank you for being part of IFZI.','از همراهی شما با IFZI سپاسگزاریم.'],
   ['OPEN IFZI · START MINING','باز کردن IFZI · شروع استخراج'],
   ["⛏️ Your IFZI vault is full!\n\nYour 24-hour mining cycle has ended. Your previous claimed balance is safe. Open IFZI to claim the new reward and add it to your existing balance:\nhttps://t.me/ifzi_bot","⛏️ مخزن IFZI شما پر شده است!\n\nچرخه استخراج ۲۴ ساعته شما به پایان رسیده است. موجودی دریافت‌شده قبلی شما محفوظ است. وارد IFZI شوید و پاداش جدید را دریافت کنید تا به موجودی قبلی‌تان اضافه شود:\nhttps://t.me/ifzi_bot"]
  ];
  let output=message;
  for(const [english,persian] of pairs)output=output.split(english).join(persian);
  return output;
 }catch{return message}
}
async function sendIfziTelegramMessage(botToken:string,chatId:string,message:string,db?:D1DatabaseCompat,replyMarkup?:{inline_keyboard:Array<Array<{text:string;url:string}>>}):Promise<boolean>{
 if(!/^\d{5,20}$/.test(String(chatId)))return false;
 try{
  const localized=await localizeIfziTelegramMessage(db,String(chatId),message);
  const r=await fetch('https://api.telegram.org/bot'+botToken+'/sendMessage',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:String(chatId),text:localized,disable_web_page_preview:true,...(replyMarkup?{reply_markup:replyMarkup}:{})}),signal:AbortSignal.timeout(7000)});
  const d=await r.json().catch(()=>({}));if(!r.ok||d?.ok!==true){console.warn('IFZI Telegram notice failed:',d?.description||r.status);return false}return true;
 }catch(e){console.warn('IFZI Telegram notice error:',e instanceof Error?e.message:String(e));return false}
}
app.post('/api/cron/mining-ready-reminders',async c=>{
  try{
    const provided=c.req.header('x-ifzi-cron-secret')||'';
    const secretRow=await c.env.DB.prepare("SELECT value FROM ifzi_runtime_config WHERE key='telegram_daily_reminder_secret'").first() as any;
    if(!secretRow?.value||provided!==String(secretRow.value))return jsonError(c,'Unauthorized scheduled mining reminder request.',401);
    const bot=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
    if(!bot)return jsonError(c,'Telegram bot token is not configured.',503);
    const now=nowSec();
    const rows=await c.env.DB.prepare("SELECT m.id AS cycle_id,m.gross_reward_raw,u.id AS user_id,u.telegram_id FROM mining_cycles m JOIN users u ON u.id=m.user_id WHERE m.status='running' AND m.ends_at<=? AND u.telegram_id IS NOT NULL AND u.telegram_id<>'' AND NOT EXISTS(SELECT 1 FROM telegram_bot_events e WHERE e.telegram_id=u.telegram_id AND e.event_key='mining-ready:'||m.id) ORDER BY m.ends_at ASC LIMIT 100").bind(now).all() as any;
    let sent=0,failed=0,skipped=0;
    const message="⛏️ Your IFZI vault is full!\n\nYour 24-hour mining cycle has ended. Your previous claimed balance is safe. Open IFZI to claim the new reward and add it to your existing balance:\nhttps://t.me/ifzi_bot";
    for(const row of (rows.results||[]) as any[]){
      const telegramId=String(row.telegram_id||''),cycleId=String(row.cycle_id||''),userId=String(row.user_id||''),eventKey='mining-ready:'+cycleId;
      if(!/^[0-9]{5,20}$/.test(telegramId)||!cycleId||!userId){skipped++;continue;}
      const rewardTokens=fmt(row.gross_reward_raw||'0');
      const preference=await c.env.DB.prepare('SELECT preferred_language FROM telegram_user_preferences WHERE telegram_id=?').bind(telegramId).first() as any;
      const isFa=String(preference?.preferred_language||'en')==='fa';
      const title=isFa?'پاداش استخراج IFZI آماده است':'IFZI mining reward is ready';
      const body=isFa
        ? 'چرخه استخراج ۲۴ ساعته شما به پایان رسیده است. مخزن پاداش شما پر است؛ '+rewardTokens+' IFZI را دریافت کنید و چرخه بعدی را شروع کنید. https://t.me/ifzi_bot'
        : 'Your 24-hour mining cycle has ended. Your reward vault is full: '+rewardTokens+' IFZI. Claim it and start the next cycle: https://t.me/ifzi_bot';
      await c.env.DB.prepare("INSERT INTO user_notifications(id,user_id,event_key,kind,title,body,amount_tokens,created_at) VALUES(?,?,?,'mining_ready',?,?,?,?) ON CONFLICT DO NOTHING").bind(crypto.randomUUID(),userId,eventKey,title,body,rewardTokens,now).run();
      const reserved=await c.env.DB.prepare('INSERT INTO telegram_bot_events(telegram_id,event_key,chat_id,created_at) VALUES(?,?,?,?) ON CONFLICT(telegram_id,event_key) DO NOTHING').bind(telegramId,eventKey,telegramId,now).run();
      if(reserved.meta.changes!==1){skipped++;continue;}
      const keyboard={inline_keyboard:[[{text:isFa?'ورود به ربات · دریافت پاداش':'Open IFZI · Claim reward',url:'https://t.me/ifzi_bot'}]]};
      if(await sendIfziTelegramMessage(bot,telegramId,body,c.env.DB,keyboard)){sent++;}
      else{
        // Keep the event reservation: the in-app notification is already saved,
        // and repeated Telegram attempts would spam logs for blocked/non-started chats.
        failed++;
      }
    }
    return c.json({ok:true,checked:(rows.results||[]).length,sent,failed,skipped});
  }catch(error){
    console.error('IFZI mining-ready Telegram reminders failed:',error);
    return jsonError(c,'Mining completion reminders could not be processed.',503);
  }
});
app.post('/api/user/language',async c=>{
  const body=await c.req.json().catch(()=>({}));
  const language=String(body.language||'en').toLowerCase();
  if(!['en','fa','ar','ru','es','fr','de','zh','tr'].includes(language))return jsonError(c,'Unsupported language.',400);
  let telegramId='',initData=String(body.telegramInitData||'');
  if(initData){
    const bot=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
    if(!bot)return jsonError(c,'Telegram bot token is not configured.',503);
    try{telegramId=await validateTelegramInitData(initData,bot)}catch{return jsonError(c,'Telegram language preference could not be verified.',401)}
  }
  if(!telegramId){
    const user=await getUser(c);if(!user||!user.telegram_id)return jsonError(c,'Open IFZI inside Telegram or connect your linked wallet to save your language.',401);
    telegramId=String(user.telegram_id);
  }
  try{
    await c.env.DB.prepare("INSERT INTO telegram_user_preferences(telegram_id,preferred_language,updated_at) VALUES(?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET preferred_language=EXCLUDED.preferred_language,updated_at=EXCLUDED.updated_at").bind(telegramId,language,nowSec()).run();
    return c.json({ok:true,language});
  }catch(error){
    console.warn('IFZI Telegram language preference table is not ready:',error instanceof Error?error.message:String(error));
    return jsonError(c,'Language preference sync is not available until the Telegram preferences migration is applied.',503);
  }
});
app.post('/api/admin/telegram/broadcast',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const body=await c.req.json().catch(()=>({}));
  const target=String(body.target||'all');
  if(!['all','approved'].includes(target))return jsonError(c,'Choose all bot users or approved-wallet users.',400);
  const messageEn=safeText(body.messageEn,3500).trim();
  const messageFa=safeText(body.messageFa,3500).trim();
  if(!messageEn)return jsonError(c,'An English message is required.',400);
  if(!c.env.TELEGRAM_BOT_TOKEN)return jsonError(c,'Telegram bot token is not configured.',503);
  const id=crypto.randomUUID(),now=nowSec();
  try{
    const total=await c.env.DB.prepare("SELECT COUNT(*) AS count FROM users u WHERE u.telegram_id IS NOT NULL AND u.telegram_id<>'' AND (?='all' OR u.wallet_status='approved')").bind(target).first() as any;
    const totalTarget=Number(total?.count||0);
    await c.env.DB.prepare("INSERT INTO telegram_broadcast_jobs(id,target,message_en,message_fa,status,total_target,sent_count,failed_count,created_at,updated_at) VALUES(?,?,?,?,'queued',?,0,0,?,?)").bind(id,target,messageEn,messageFa||null,totalTarget,now,now).run();
    await c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) VALUES(?,'telegram_broadcast_created','telegram_broadcast',?,?,?)").bind(crypto.randomUUID(),id,'target='+target+'; total='+totalTarget,now).run();
    return c.json({ok:true,id,total_target:totalTarget,status:totalTarget?'queued':'completed'});
  }catch(error){
    console.error('IFZI broadcast job creation failed:',error);
    return jsonError(c,'Broadcast tables are not ready. Apply the user-preferences and Telegram-broadcast migration first.',503);
  }
});
app.get('/api/admin/telegram/broadcast/:id',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  try{
    const job=await c.env.DB.prepare('SELECT id,target,status,total_target,sent_count,failed_count,created_at,updated_at FROM telegram_broadcast_jobs WHERE id=?').bind(c.req.param('id')).first() as any;
    if(!job)return jsonError(c,'Broadcast job not found.',404);
    return c.json({ok:true,...job,done:job.status==='completed'});
  }catch(error){return jsonError(c,'Broadcast tables are not ready. Apply the broadcast migration first.',503)}
});
app.post('/api/admin/telegram/broadcast/:id/process',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const id=c.req.param('id'),bot=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
  if(!bot)return jsonError(c,'Telegram bot token is not configured.',503);
  try{
    const job=await c.env.DB.prepare('SELECT * FROM telegram_broadcast_jobs WHERE id=?').bind(id).first() as any;
    if(!job)return jsonError(c,'Broadcast job not found.',404);
    if(job.status==='completed')return c.json({ok:true,id,done:true,total_target:Number(job.total_target||0),sent_count:Number(job.sent_count||0),failed_count:Number(job.failed_count||0)});
    const rows=await c.env.DB.prepare("SELECT u.telegram_id,COALESCE(p.preferred_language,'en') AS preferred_language FROM users u LEFT JOIN telegram_user_preferences p ON p.telegram_id=u.telegram_id WHERE u.telegram_id IS NOT NULL AND u.telegram_id<>'' AND (?='all' OR u.wallet_status='approved') AND NOT EXISTS(SELECT 1 FROM telegram_bot_events e WHERE e.telegram_id=u.telegram_id AND e.event_key=?) ORDER BY u.created_at ASC LIMIT 30").bind(job.target,'broadcast:'+id).all();
    const recipients=(rows.results||[]) as any[];
    if(!recipients.length){
      await c.env.DB.prepare("UPDATE telegram_broadcast_jobs SET status='completed',updated_at=? WHERE id=?").bind(nowSec(),id).run();
      const final=await c.env.DB.prepare('SELECT total_target,sent_count,failed_count FROM telegram_broadcast_jobs WHERE id=?').bind(id).first() as any;
      return c.json({ok:true,id,done:true,...final});
    }
    let sent=0,failed=0;
    for(let i=0;i<recipients.length;i++){
      const recipient=recipients[i],telegramId=String(recipient.telegram_id||'');
      const reservation=await c.env.DB.prepare('INSERT INTO telegram_bot_events(telegram_id,event_key,chat_id,created_at) VALUES(?,?,?,?) ON CONFLICT(telegram_id,event_key) DO NOTHING').bind(telegramId,'broadcast:'+id,telegramId,nowSec()).run();
      if(Number(reservation?.meta?.changes||0)===1){
        const language=String(recipient.preferred_language||'en');
        const message=language==='fa'&&job.message_fa?String(job.message_fa):String(job.message_en);
        if(await sendIfziTelegramMessage(bot,telegramId,message,c.env.DB))sent++;else failed++;
      }
      if(i<recipients.length-1)await new Promise(resolve=>setTimeout(resolve,45));
    }
    const remaining=await c.env.DB.prepare("SELECT COUNT(*) AS count FROM users u WHERE u.telegram_id IS NOT NULL AND u.telegram_id<>'' AND (?='all' OR u.wallet_status='approved') AND NOT EXISTS(SELECT 1 FROM telegram_bot_events e WHERE e.telegram_id=u.telegram_id AND e.event_key=?)").bind(job.target,'broadcast:'+id).first() as any;
    const done=Number(remaining?.count||0)===0,now=nowSec();
    await c.env.DB.prepare("UPDATE telegram_broadcast_jobs SET sent_count=sent_count+?,failed_count=failed_count+?,status=?,updated_at=? WHERE id=?").bind(sent,failed,done?'completed':'sending',now,id).run();
    const progress=await c.env.DB.prepare('SELECT total_target,sent_count,failed_count,status FROM telegram_broadcast_jobs WHERE id=?').bind(id).first() as any;
    return c.json({ok:true,id,done,...progress,batch_sent:sent,batch_failed:failed,remaining:Number(remaining?.count||0)});
  }catch(error){
    console.error('IFZI broadcast batch failed:',error);
    return jsonError(c,'Broadcast batch failed. Check that the broadcast migration is applied and retry.',503);
  }
});
app.post('/api/cron/telegram/daily-reminder',async c=>{
  try{
    const provided=c.req.header('x-ifzi-cron-secret')||'';
    const secretRow=await c.env.DB.prepare("SELECT value FROM ifzi_runtime_config WHERE key='telegram_daily_reminder_secret'").first() as any;
    if(!secretRow?.value||provided!==String(secretRow.value))return jsonError(c,'Unauthorized scheduled reminder request.',401);
    const now=nowSec(),iso=new Date(now*1000).toISOString(),today=iso.slice(0,10);
    if(iso.slice(11,16)<'14:30')return c.json({ok:true,waiting_for_daily_time:true});
    const bot=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
    if(!bot)return jsonError(c,'Telegram bot token is not configured.',503);
    let job=await c.env.DB.prepare("SELECT * FROM telegram_broadcast_jobs WHERE job_key LIKE 'daily-reminder:%' AND status!='completed' ORDER BY created_at ASC LIMIT 1").first() as any;
    if(!job){
      const jobKey='daily-reminder:'+today,jobId=crypto.randomUUID();
      const total=await c.env.DB.prepare("SELECT COUNT(*) AS count FROM users WHERE telegram_id IS NOT NULL AND telegram_id<>''").first() as any;
      const messageEn='⛏️ Don’t miss today’s IFZI mining!\n\nYour mining power can change over time. Start mining today, invite friends and earn 10% of their mining rewards.\n\n• Claim your daily check-in.\n• Complete your daily tasks.\n• Spin the reward wheel.\n• Claim available rewards every 24 hours.\n\nIFZI — Mine Today, Build Tomorrow.';
      const messageFa='⛏️ استخراج امروز IFZI را از دست نده!\n\nقدرت استخراج ممکن است با گذشت زمان تغییر کند. امروز استخراج را شروع کن، دوستانت را دعوت کن و ۱۰٪ از پاداش استخراج آن‌ها را دریافت کن.\n\n• دیلی‌چک روزانه را ثبت کن.\n• تسک‌های روزانه را انجام بده.\n• گردونه جایزه را بچرخان.\n• پاداش‌های آماده را هر ۲۴ ساعت Claim کن.\n\nIFZI — امروز استخراج کن، فردا رشد کن.';
      await c.env.DB.prepare("INSERT INTO telegram_broadcast_jobs(id,job_key,target,message_en,message_fa,status,total_target,sent_count,failed_count,created_at,updated_at) VALUES(?,?,'all',?,?,'queued',?,0,0,?,?) ON CONFLICT(job_key) DO NOTHING").bind(jobId,jobKey,messageEn,messageFa,Number(total?.count||0),now,now).run();
      job=await c.env.DB.prepare("SELECT * FROM telegram_broadcast_jobs WHERE job_key=?").bind(jobKey).first() as any;
    }
    if(!job)return jsonError(c,'Could not create or load the daily reminder job.',503);
    if(job.status==='completed')return c.json({ok:true,done:true,id:job.id,sent_count:Number(job.sent_count||0),failed_count:Number(job.failed_count||0)});
    const rows=await c.env.DB.prepare("SELECT u.telegram_id,COALESCE(p.preferred_language,'en') AS preferred_language FROM users u LEFT JOIN user_preferences p ON p.user_id=u.id WHERE u.telegram_id IS NOT NULL AND u.telegram_id<>'' AND NOT EXISTS(SELECT 1 FROM telegram_bot_events e WHERE e.telegram_id=u.telegram_id AND e.event_key=?) ORDER BY u.created_at ASC LIMIT 100").bind('broadcast:'+job.id).all();
    const recipients=(rows.results||[]) as any[];
    if(!recipients.length){
      await c.env.DB.prepare("UPDATE telegram_broadcast_jobs SET status='completed',updated_at=? WHERE id=?").bind(now,job.id).run();
      return c.json({ok:true,done:true,id:job.id,sent_count:Number(job.sent_count||0),failed_count:Number(job.failed_count||0)});
    }
    let sent=0,failed=0;
    for(let i=0;i<recipients.length;i++){
      const recipient=recipients[i],telegramId=String(recipient.telegram_id||'');
      const reservation=await c.env.DB.prepare('INSERT INTO telegram_bot_events(telegram_id,event_key,chat_id,created_at) VALUES(?,?,?,?) ON CONFLICT(telegram_id,event_key) DO NOTHING').bind(telegramId,'broadcast:'+job.id,telegramId,nowSec()).run();
      if(Number(reservation?.meta?.changes||0)===1){
        const language=String(recipient.preferred_language||'en');
        const message=language==='fa'&&job.message_fa?String(job.message_fa):String(job.message_en);
        if(await sendIfziTelegramMessage(bot,telegramId,message))sent++;else failed++;
      }
      if(i<recipients.length-1)await new Promise(resolve=>setTimeout(resolve,25));
    }
    const remaining=await c.env.DB.prepare("SELECT COUNT(*) AS count FROM users u WHERE u.telegram_id IS NOT NULL AND u.telegram_id<>'' AND NOT EXISTS(SELECT 1 FROM telegram_bot_events e WHERE e.telegram_id=u.telegram_id AND e.event_key=?)").bind('broadcast:'+job.id).first() as any;
    const done=Number(remaining?.count||0)===0;
    await c.env.DB.prepare("UPDATE telegram_broadcast_jobs SET sent_count=sent_count+?,failed_count=failed_count+?,status=?,updated_at=? WHERE id=?").bind(sent,failed,done?'completed':'sending',nowSec(),job.id).run();
    const progress=await c.env.DB.prepare('SELECT total_target,sent_count,failed_count,status FROM telegram_broadcast_jobs WHERE id=?').bind(job.id).first() as any;
    return c.json({ok:true,id:job.id,done,...progress,batch_sent:sent,batch_failed:failed,remaining:Number(remaining?.count||0)});
  }catch(error){
    console.error('IFZI scheduled Telegram reminder failed:',error);
    return jsonError(c,'Scheduled reminder failed. Verify the cron migration and broadcast tables are installed.',503);
  }
});
function normalizeTelegramBotToken(value:string):string{
  let token=String(value||'').trim();
  // Accept either the raw BotFather token or the commonly pasted `bot<TOKEN>` form.
  if(token.startsWith('bot')&&/^\d+:[A-Za-z0-9_-]{20,}$/.test(token.slice(3)))token=token.slice(3);
  return token;
}
async function validateTelegramInitData(raw:string,botToken:string):Promise<string>{
  if(!raw||raw.length>8192)throw new Error('Telegram Mini App initData is missing or too large');
  const params=new URLSearchParams(raw),hash=params.get('hash');
  if(!hash||!/^[0-9a-f]{64}$/i.test(hash))throw new Error('Telegram initData signature is missing');
  const authDate=Number(params.get('auth_date'));
  if(!Number.isInteger(authDate)||Math.abs(nowSec()-authDate)>3600)throw new Error('Telegram login expired. Reopen IFZI from Telegram.');
  const userText=params.get('user');if(!userText)throw new Error('Telegram user identity is missing');
  let tgUser:any;try{tgUser=JSON.parse(userText)}catch{throw new Error('Telegram user identity is invalid');}
  const telegramId=String(tgUser?.id??'');
  if(!/^[0-9]{5,20}$/.test(telegramId))throw new Error('Telegram numeric user ID is invalid');
  const encoder=new TextEncoder();
  const normalizedBotToken=botToken.trim();
  if(!normalizedBotToken)throw new Error('Telegram bot token is empty');
  // Keep the canonical Telegram HMAC check first. Some Telegram clients/SDK
  // versions include the newer Ed25519 "signature" field in initData while
  // others expose the HMAC-compatible payload without it. Try both layouts;
  // neither bypasses the bot-token HMAC verification.
  const secretKey=await crypto.subtle.importKey('raw',encoder.encode('WebAppData'),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const secret=new Uint8Array(await crypto.subtle.sign('HMAC',secretKey,encoder.encode(normalizedBotToken)));
  const dataKey=await crypto.subtle.importKey('raw',secret,{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const actual=Uint8Array.from(hash.match(/../g)!,x=>parseInt(x,16));
  const candidates=[
    [...params.entries()].filter(([key])=>key!=='hash'),
    [...params.entries()].filter(([key])=>key!=='hash'&&key!=='signature')
  ];
  let valid=false;
  for(const entries of candidates){
    const checkString=entries.sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,value])=>key+'='+value).join(String.fromCharCode(10));
    const expected=new Uint8Array(await crypto.subtle.sign('HMAC',dataKey,encoder.encode(checkString)));
    if(actual.length===expected.length&&actual.every((byte,i)=>byte===expected[i])){valid=true;break}
  }
  if(!valid)throw new Error('Telegram initData signature is invalid. Confirm TELEGRAM_BOT_TOKEN is the current token for @ifzi_bot.');
  return telegramId;
}
function telegramProfileFromInitData(raw:string,expectedId:string){
  const userText=new URLSearchParams(raw).get('user');
  if(!userText)throw new Error('Telegram user profile is missing from initData');
  const profile=JSON.parse(userText);
  if(String(profile?.id??'')!==expectedId)throw new Error('Telegram profile ID does not match the verified account');
  const clean=(value:any,max:number)=>typeof value==='string'?value.trim().replace(/[<>\u0000-\u001f]/g,'').slice(0,max)||null:null;
  const rawUsername=clean(profile.username,32);
  const username=rawUsername&&/^[A-Za-z0-9_]{5,32}$/.test(rawUsername)?rawUsername:null;
  return {username,firstName:clean(profile.first_name,64),lastName:clean(profile.last_name,64)};
}
app.post('/api/telegram/setup',async c=>{
  const botToken=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');if(!botToken)return jsonError(c,'Telegram bot token is not configured or has an invalid format',503);
  const body=await c.req.json().catch(()=>({}));
  let telegramId:string;
  try{telegramId=await validateTelegramInitData(String(body.telegramInitData||''),botToken)}
  catch(e){return jsonError(c,e instanceof Error?e.message:'Telegram identity verification failed',401)}
  let telegramProfile:any;try{telegramProfile=telegramProfileFromInitData(String(body.telegramInitData||''),telegramId)}catch(e){return jsonError(c,e instanceof Error?e.message:'Telegram profile is invalid',401)}
  await c.env.DB.prepare('UPDATE users SET telegram_username=?,telegram_first_name=?,telegram_last_name=?,updated_at=? WHERE telegram_id=?')
    .bind(telegramProfile.username,telegramProfile.firstName,telegramProfile.lastName,nowSec(),telegramId).run();
  try{await ensureTelegramWebhook(botToken)}catch(e){return jsonError(c,'Could not activate @ifzi_bot referral replies: '+(e instanceof Error?e.message:''),503)}
  return c.json({ok:true,telegram_id:telegramId,webhook:'active'});
});
app.post('/api/wallet/connect',async c=>{
  const body=await c.req.json().catch(()=>({}));
  const botToken=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
  if(!botToken)return jsonError(c,'Telegram bot token is not configured on the server',503);
  let telegramId:string;
  try{telegramId=await validateTelegramInitData(String(body.telegramInitData||''),botToken)}
  catch(e){return jsonError(c,e instanceof Error?e.message:'Telegram identity verification failed',401)}
  let telegramProfile:any;try{telegramProfile=telegramProfileFromInitData(String(body.telegramInitData||''),telegramId)}catch(e){return jsonError(c,e instanceof Error?e.message:'Telegram profile is invalid',401)}
  let wallet:string,walletFriendly:string;try{wallet=rawAddress(String(body.address||''));walletFriendly=Address.parse(wallet).toString({urlSafe:true,bounceable:true,testOnly:false})}catch{return jsonError(c,'Invalid TON wallet address');}
  if(String(body.network)!=='-239')return jsonError(c,'Only TON Mainnet wallets are accepted',400);
  const referralCode=typeof body.referralCode==='string'&&/^[A-Z0-9]{5,20}$/i.test(body.referralCode)?body.referralCode.toUpperCase():null;

  // Telegram numeric ID is the account identity. Wallet addresses are linked
  // payout destinations. Check collisions before creating or changing any row:
  // a wallet already tied to another Telegram identity may contain old rewards.
  const walletMatchesQuery=await c.env.DB.prepare(
    'SELECT id,wallet_raw,wallet_status,network,referred_by,telegram_id FROM users WHERE wallet_raw=? ORDER BY created_at ASC LIMIT 20'
  ).bind(wallet).all() as any;
  const walletMatches=(walletMatchesQuery?.results||[]) as User[];
  let user=await c.env.DB.prepare('SELECT id,wallet_raw,wallet_status,network,referred_by,telegram_id FROM users WHERE telegram_id=?').bind(telegramId).first() as User|null;
  if(user){
    const conflictingWalletRows=walletMatches.filter(row=>row.id!==user!.id);
    if(conflictingWalletRows.length){
      return jsonError(c,'This TON wallet already has another IFZI account with saved history. No account was changed; recovery/linking review is required before continuing.',409);
    }
  }else{
    const legacyRows=walletMatches.filter(row=>!row.telegram_id);
    const otherTelegramRows=walletMatches.filter(row=>!!row.telegram_id&&row.telegram_id!==telegramId);
    if(legacyRows.length>1){
      return jsonError(c,'More than one older wallet-only account matches this wallet. No account was changed; administrator recovery is required.',409);
    }
    if(otherTelegramRows.length){
      return jsonError(c,'This wallet is already linked to another Telegram account. No new empty account was created; use the original Telegram account or request account recovery.',409);
    }
    // Adopt a single legacy wallet-only account in place to preserve its history.
    const legacy=legacyRows[0] as User|undefined;
    if(legacy){
      const codeOwner=await c.env.DB.prepare('SELECT id FROM users WHERE referral_code=? AND id<>?').bind(telegramId,legacy.id).first() as any;
      const code=codeOwner?crypto.randomUUID().replace(/-/g,'').slice(0,12).toUpperCase():telegramId;
      await c.env.DB.prepare('UPDATE users SET telegram_id=?,wallet_friendly=?,telegram_username=?,telegram_first_name=?,telegram_last_name=?,referral_code=?,updated_at=? WHERE id=? AND telegram_id IS NULL').bind(telegramId,walletFriendly,telegramProfile.username,telegramProfile.firstName,telegramProfile.lastName,code,nowSec(),legacy.id).run();
      user=await c.env.DB.prepare('SELECT id,wallet_raw,wallet_status,network,referred_by,telegram_id FROM users WHERE telegram_id=?').bind(telegramId).first() as User|null;
    }
  }
  if(user&&(user.wallet_status==='suspended'||user.wallet_status==='under_review'))return jsonError(c,'This account is restricted and requires administrator review.',403);
  if(!user){
    const id=crypto.randomUUID(),now=nowSec();
    const codeOwner=await c.env.DB.prepare('SELECT id FROM users WHERE referral_code=? LIMIT 1').bind(telegramId).first() as any;
    const newCode=codeOwner?crypto.randomUUID().replace(/-/g,'').slice(0,12).toUpperCase():telegramId;
    // Leave referred_by empty here. The common attribution block below sets it once and credits the inviter's signup bonus for both new and legacy accounts.
    await c.env.DB.prepare("INSERT INTO users(id,wallet_raw,wallet_friendly,referred_by,created_at,network,wallet_status,updated_at,referral_code,telegram_id,telegram_username,telegram_first_name,telegram_last_name) VALUES(?,?,?,NULL,?,'-239','approved',?,?,?,?,?,?) ON CONFLICT (telegram_id) DO NOTHING").bind(id,wallet,walletFriendly,now,now,newCode,telegramId,telegramProfile.username,telegramProfile.firstName,telegramProfile.lastName).run();
    user=await c.env.DB.prepare('SELECT id,wallet_raw,wallet_status,network,referred_by,telegram_id FROM users WHERE telegram_id=?').bind(telegramId).first() as User|null;
  }
  if(user){
    const current=await c.env.DB.prepare('SELECT referral_code FROM users WHERE id=?').bind(user.id).first() as any;
    let referralForUser=current?.referral_code||telegramId;
    const codeOwner=await c.env.DB.prepare('SELECT id FROM users WHERE referral_code=? AND id<>?').bind(telegramId,user.id).first() as any;
    if(codeOwner&&!current?.referral_code)referralForUser=crypto.randomUUID().replace(/-/g,'').slice(0,12).toUpperCase();
    await c.env.DB.prepare("UPDATE users SET wallet_raw=?,wallet_friendly=?,telegram_id=?,telegram_username=?,telegram_first_name=?,telegram_last_name=?,referral_code=?,network='-239',wallet_status='approved',updated_at=? WHERE id=?")
      .bind(wallet,walletFriendly,telegramId,telegramProfile.username,telegramProfile.firstName,telegramProfile.lastName,referralForUser,nowSec(),user.id).run();
    let newlyReferredBy:string|null=null;
    if(referralCode&&!user.referred_by){
      const inviter=await c.env.DB.prepare('SELECT id FROM users WHERE telegram_id=? OR referral_code=? LIMIT 1').bind(referralCode,referralCode).first() as any;
      if(inviter&&inviter.id!==user.id){
        const linked=await c.env.DB.prepare('UPDATE users SET referred_by=? WHERE id=? AND referred_by IS NULL').bind(inviter.id,user.id).run();
        if(linked.meta.changes===1)newlyReferredBy=inviter.id;
      }
    }
    user=await c.env.DB.prepare('SELECT id,wallet_raw,wallet_status,network,referred_by,telegram_id FROM users WHERE id=?').bind(user.id).first() as User|null;
    // One-time 1,000 IFZI invite bonus funded from the pool.
    if(newlyReferredBy&&user){
      const bonus=1_000n*UNIT,ref='signup:'+user.id,now=nowSec();
      await c.env.DB.batch([
        c.env.DB.prepare("UPDATE pool_state SET distributed_raw=CAST(distributed_raw AS INTEGER)+? WHERE id=1 AND CAST(total_raw AS INTEGER)-CAST(distributed_raw AS INTEGER)-CAST(reserved_raw AS INTEGER)>=? AND NOT EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='referral_signup' AND reference_id=?)").bind(bonus.toString(),bonus.toString(),ref),
        c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'referral_signup',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),newlyReferredBy,bonus.toString(),ref,now),
        c.env.DB.prepare("UPDATE reward_balances SET available_raw=CAST(available_raw AS INTEGER)+?,total_earned_raw=CAST(total_earned_raw AS INTEGER)+?,total_referral_raw=CAST(total_referral_raw AS INTEGER)+? WHERE user_id=? AND changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='referral_signup' AND reference_id=?)").bind(bonus.toString(),bonus.toString(),bonus.toString(),newlyReferredBy,ref)
      ]);
      const signupLedger=await c.env.DB.prepare("SELECT id FROM pool_ledger WHERE event_type='referral_signup' AND reference_id=? LIMIT 1").bind(ref).first() as any;
      const signupCredited=!!signupLedger;
      const inviterProfile=await c.env.DB.prepare('SELECT telegram_id FROM users WHERE id=?').bind(newlyReferredBy).first() as any;
      // The users.referred_by database trigger already creates the single
      // in-app activity notification and bonus wheel spin. Send one separate
      // Telegram chat message here; do not insert a duplicate app notification.
      if(inviterProfile?.telegram_id){
        const botMessage=await localizeIfziTelegramMessage(c.env.DB,String(inviterProfile.telegram_id),'🎉 Successful invite!\nA new user joined IFZI using your referral link.'+(signupCredited?'\n+1,000 IFZI signup bonus credited.':''));
        try{
          const telegramNotice=await fetch('https://api.telegram.org/bot'+botToken+'/sendMessage',{
            method:'POST',headers:{'content-type':'application/json'},
            body:JSON.stringify({chat_id:String(inviterProfile.telegram_id),text:botMessage,disable_web_page_preview:true}),
            signal:AbortSignal.timeout(6000)
          });
          const telegramResult=await telegramNotice.json().catch(()=>({}));
          if(!telegramNotice.ok||telegramResult?.ok!==true)console.warn('IFZI referral notification could not be delivered:',telegramResult?.description||telegramNotice.status);
        }catch(error){console.warn('IFZI referral notification delivery failed:',error instanceof Error?error.message:String(error))}
      }
    }
  }
  if(!user)return jsonError(c,'Could not create or load the Telegram IFZI account',500);
  await c.env.DB.prepare("INSERT OR IGNORE INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) VALUES(?,'0','0','0')").bind(user.id).run();
  // The Mini App calls /api/telegram/setup after wallet connection; do not race it here.
  return c.json({ok:true,token:await issueJWT(c.env,user),wallet_status:user.wallet_status,ownership_verified:false,account_identity:'telegram'});
});
app.get('/api/user',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  await c.env.DB.prepare("INSERT OR IGNORE INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) VALUES(?,'0','0','0')").bind(user.id).run();
  const bal=await c.env.DB.prepare('SELECT available_raw,total_earned_raw,total_referral_raw FROM reward_balances WHERE user_id=?').bind(user.id).first() as any;
  const totals=await c.env.DB.prepare("SELECT COALESCE(SUM(CAST(gross_raw AS INTEGER)),0) AS gross FROM claims WHERE user_id=?").bind(user.id).first() as any;
  const claimedTotals=await c.env.DB.prepare("SELECT COALESCE(SUM(CAST(user_raw AS NUMERIC)),0)::text AS claimed_raw,COUNT(*) AS claim_count FROM claims WHERE user_id=?").bind(user.id).first() as any;
  const profile=await c.env.DB.prepare('SELECT referral_code,telegram_id,telegram_username FROM users WHERE id=?').bind(user.id).first() as any;
  const telegramId=profile?.telegram_id?String(profile.telegram_id):null;
  const referralCode=telegramId;
  // Standard bot deep link triggers /start ref_<numeric-id>; the webhook
  // then opens the Mini App with the same startapp payload for attribution.
  const botLink=telegramId?'https://t.me/ifzi_bot?start=ref_'+encodeURIComponent(telegramId):'https://t.me/ifzi_bot';
  return c.json({address:user.wallet_raw,wallet_friendly:user.wallet_friendly||(()=>{try{return Address.parse(user.wallet_raw).toString({urlSafe:true,bounceable:true,testOnly:false})}catch{return user.wallet_raw}})(),wallet_status:user.wallet_status,referral_code:referralCode,telegram_id:telegramId,telegram_username:profile?.telegram_username?String(profile.telegram_username):null,referral_bot:'@ifzi_bot',referral_link:botLink,mining_rewards:fmt(totals?.gross||'0'),claimed_mining_rewards:fmt(claimedTotals?.claimed_raw||'0'),mining_claim_count:Number(claimedTotals?.claim_count||0),available_rewards:fmt(bal?.available_raw||'0'),available_raw:bal?.available_raw||'0',lifetime_mined:fmt(bal?.total_earned_raw||'0'),referral_rewards:fmt(bal?.total_referral_raw||'0')});
});




const IFZI_LP_USER_TIER_THRESHOLDS=[1_000_000_000n,2_000_000_000n,3_000_000_000n,5_000_000_000n] as const;
const IFZI_LP_USER_LEVEL_RATES=[0n,70_000n,80_000n,95_000n,115_000n] as const;
function getIfziLpTier(tonEquivalentRaw:bigint):number{
  let tier=0;
  for(let i=0;i<IFZI_LP_USER_TIER_THRESHOLDS.length;i++)if(tonEquivalentRaw>=IFZI_LP_USER_TIER_THRESHOLDS[i])tier=i+1;
  return tier;
}
async function getIfziPublicUserCode(userId:string):Promise<string>{
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(userId)));
  return 'IFZI-'+Array.from(digest.slice(0,5)).map(x=>x.toString(16).padStart(2,'0')).join('').toUpperCase();
}
async function findRecentIfziLpEventHash(env:Bindings,walletRaw:string,since:number):Promise<string|null|undefined>{
  try{
    const wallet=Address.parse(walletRaw).toRawString();
    const router=Address.parse('EQBigMnbY4NU1uwdvzertV5mv_yI7282R-ffW7XZFWPEVRDG').toRawString();
    const base=(env.TONAPI_BASE||'https://tonapi.io').replace(/\/$/,'');
    const response=await fetch(base+'/v2/accounts/'+encodeURIComponent(wallet)+'/events?limit=30&start_date='+Math.max(0,since-20),{signal:AbortSignal.timeout(10000)});
    if(!response.ok)return undefined;
    const payload=await response.json() as any;
    for(const event of (payload?.events||[])){
      if(Number(event.timestamp||0)<since-20||event.in_progress)continue;
      for(const action of (event.actions||[])){
        if(action.status!=='ok')continue;
        const transfer=action.TonTransfer||action.JettonTransfer;
        if(!transfer)continue;
        let sender='',recipient='';
        try{sender=Address.parse(String(transfer.sender?.address||'')).toRawString()}catch{}
        try{recipient=Address.parse(String(transfer.recipient?.address||'')).toRawString()}catch{}
        if(sender===wallet&&recipient===router&&/^[0-9a-f]{64}$/i.test(String(event.event_id||'')))return String(event.event_id);
      }
    }
  }catch(error){console.warn('IFZI LP public transaction hash lookup is waiting for TONAPI indexing.',error);return undefined}
  return null;
}
async function addIfziLpPublicFeedRow(c:any,deposit:any,eventHash:string){
  const wallet=Address.parse(String(deposit.wallet_raw)).toRawString();
  const ton=BigInt(String(deposit.ton_amount_raw||'0'));
  const ifzi=BigInt(String(deposit.ifzi_amount_raw||'0'));
  const label=[ton>0n?fmt(ton)+' TON':'',ifzi>0n?fmt(ifzi)+' IFZI':''].filter(Boolean).join(' + ');
  await c.env.DB.prepare("INSERT INTO ifzi_public_deposit_feed(id,user_id,user_code,category,wallet_raw,tx_hash,amount_label,verified_at) VALUES(?,?,?,'LP',?,?,?,now()) ON CONFLICT(tx_hash) DO NOTHING").bind(crypto.randomUUID(),deposit.user_id,deposit.user_code,wallet,eventHash,label).run();
  await c.env.DB.prepare("UPDATE ifzi_lp_user_deposits SET tx_hash=? WHERE id=? AND status='confirmed' AND tx_hash IS NULL").bind(eventHash,deposit.id).run();
}
async function getIfziLpPrepareBaseline(c:any,userId:string,walletRaw:string):Promise<bigint>{
  const cached=await c.env.DB.prepare('SELECT verified_lp_balance_raw,balance_verified_at FROM ifzi_lp_user_positions WHERE user_id=? AND wallet_raw=? AND lp_jetton_master_raw=?').bind(userId,walletRaw,IFZI_LP_PILOT_MASTER_RAW).first() as any;
  const verifiedAt=cached?.balance_verified_at?Math.floor(new Date(String(cached.balance_verified_at)).getTime()/1000):0;
  if(cached?.verified_lp_balance_raw!==null&&cached?.verified_lp_balance_raw!==undefined&&verifiedAt>0&&nowSec()>=verifiedAt&&nowSec()-verifiedAt<=45){
    return BigInt(String(cached.verified_lp_balance_raw));
  }
  const current=await getVerifiedJettonBalanceRaw(c.env,walletRaw,IFZI_LP_PILOT_MASTER_RAW);
  await c.env.DB.prepare('UPDATE ifzi_lp_user_positions SET verified_lp_balance_raw=?,balance_verified_at=now(),updated_at=now() WHERE user_id=? AND wallet_raw=?').bind(current.toString(),userId,walletRaw).run();
  return current;
}
async function getIfziLpUserSnapshot(c:any,user:User){
  if(user.wallet_status!=='approved')throw new Error('Your IFZI wallet account must be approved before using LP levels.');
  const telegramId=String(user.telegram_id||'');
  if(!telegramId)throw new Error('A verified Telegram account is required for LP ownership records.');
  const registeredWallet=Address.parse(String(user.wallet_raw||'')).toRawString();
  // During the private owner-only pilot, use the fixed treasury wallet that
  // actually holds the test LP tokens. Public users remain bound to wallet_raw.
  const walletRaw=telegramId===IFZI_LP_PILOT_ADMIN_TELEGRAM_ID?IFZI_LP_PILOT_TREASURY_RAW:registeredWallet;
  const current=await getVerifiedJettonBalanceRaw(c.env,walletRaw,IFZI_LP_PILOT_MASTER_RAW);
  const boost=await getLpMiningBoostFromBalance(c.env,current);
  const userCode=await getIfziPublicUserCode(String(user.id));
  await c.env.DB.prepare('INSERT INTO ifzi_lp_user_positions(user_id,telegram_id,wallet_raw,lp_jetton_master_raw) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET telegram_id=EXCLUDED.telegram_id,wallet_raw=EXCLUDED.wallet_raw,lp_jetton_master_raw=EXCLUDED.lp_jetton_master_raw,updated_at=now()').bind(String(user.id),telegramId,walletRaw,IFZI_LP_PILOT_MASTER_RAW).run();
  await c.env.DB.prepare('UPDATE ifzi_lp_user_positions SET verified_lp_balance_raw=?,balance_verified_at=now(),updated_at=now() WHERE user_id=?').bind(current.toString(),String(user.id)).run();
  const pendingResult=await c.env.DB.prepare("SELECT id,user_id,user_code,wallet_raw,deposit_mode,ton_amount_raw,ifzi_amount_raw,min_lp_raw,lp_balance_before_raw,status,tx_hash,created_at,confirmed_at FROM ifzi_lp_user_deposits WHERE user_id=? AND status='pending' ORDER BY created_at DESC LIMIT 1").bind(String(user.id)).all() as any;
  const pending=(pendingResult.results||[])[0]||null;
  if(pending){
    const before=BigInt(String(pending.lp_balance_before_raw||'0')),minLp=BigInt(String(pending.min_lp_raw||'0'));
    if(current>=before+minLp){
      await c.env.DB.prepare("UPDATE ifzi_lp_user_deposits SET status='confirmed',confirmed_at=COALESCE(confirmed_at,now()) WHERE id=? AND status='pending'").bind(pending.id).run();
      pending.status='confirmed';pending.confirmed_at=new Date().toISOString();
    }else{
      const createdAt=pending.created_at?Math.floor(new Date(String(pending.created_at)).getTime()/1000):nowSec();
      // A stale request is released only after 15 minutes, a fresh verified
      // LP balance still equals its pre-request baseline, and TONAPI cannot
      // find a successful wallet-to-router event. A real on-chain request
      // remains pending and is never cleared by this recovery path.
      if(!pending.tx_hash&&nowSec()-createdAt>=15*60){
        const eventHash=await findRecentIfziLpEventHash(c.env,walletRaw,createdAt);
        if(eventHash){
          await c.env.DB.prepare("UPDATE ifzi_lp_user_deposits SET tx_hash=? WHERE id=? AND status='pending' AND tx_hash IS NULL").bind(eventHash,pending.id).run();
        }else if(eventHash===null){
          await c.env.DB.prepare("UPDATE ifzi_lp_user_deposits SET status='rejected' WHERE id=? AND status='pending' AND tx_hash IS NULL").bind(pending.id).run();
          pending.status='rejected';
        }
      }
    }
  }
  const confirmedResult=await c.env.DB.prepare("SELECT id,user_id,user_code,wallet_raw,ton_amount_raw,ifzi_amount_raw,created_at,confirmed_at,tx_hash FROM ifzi_lp_user_deposits WHERE user_id=? AND status='confirmed' AND tx_hash IS NULL ORDER BY confirmed_at DESC LIMIT 10").bind(String(user.id)).all() as any;
  for(const deposit of (confirmedResult.results||[])){
    const createdAt=deposit.created_at?Math.floor(new Date(String(deposit.created_at)).getTime()/1000):nowSec()-120;
    const eventHash=await findRecentIfziLpEventHash(c.env,walletRaw,createdAt);
    if(eventHash)await addIfziLpPublicFeedRow(c,deposit,eventHash);
  }
  const tonEquivalentRaw=boost.tonEquivalentRaw,unlockedTier=getIfziLpTier(tonEquivalentRaw);
  const position=await c.env.DB.prepare('SELECT rewarded_tier FROM ifzi_lp_user_positions WHERE user_id=?').bind(String(user.id)).first() as any;
  let rewardedTier=Number(position?.rewarded_tier||0);
  for(let tier=rewardedTier+1;tier<=unlockedTier;tier++){
    const rewardRaw=(5_000n*UNIT).toString(),rewardRef='ifzi-lp-user:'+String(user.id)+':'+tier;
    const rewardResults=await c.env.DB.batch([
      c.env.DB.prepare("UPDATE pool_state SET distributed_raw=CAST(distributed_raw AS INTEGER)+? WHERE id=1 AND CAST(total_raw AS INTEGER)-CAST(distributed_raw AS INTEGER)-CAST(reserved_raw AS INTEGER)>=? AND NOT EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='task_reward' AND reference_id=?)").bind(rewardRaw,rewardRaw,rewardRef),
      c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'task_reward',?,?,?,? WHERE changes()=1 ON CONFLICT(event_type,reference_id) DO NOTHING").bind(crypto.randomUUID(),String(user.id),rewardRaw,rewardRef,nowSec()),
      c.env.DB.prepare("INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT ?,?,?,'0' WHERE changes()=1 ON CONFLICT(user_id) DO UPDATE SET available_raw=(COALESCE(NULLIF(reward_balances.available_raw,''),'0')::numeric+EXCLUDED.available_raw::numeric)::text,total_earned_raw=(COALESCE(NULLIF(reward_balances.total_earned_raw,''),'0')::numeric+EXCLUDED.total_earned_raw::numeric)::text").bind(String(user.id),rewardRaw,rewardRaw),
      c.env.DB.prepare('UPDATE ifzi_lp_user_positions SET rewarded_tier=GREATEST(rewarded_tier,?),updated_at=now() WHERE user_id=? AND changes()=1').bind(tier,String(user.id))
    ]);
    if(rewardResults.every((result:D1RunResult)=>result.meta.changes===1))rewardedTier=tier;
    else{
      console.warn('IFZI LP tier unlocked but 5,000 IFZI reward is waiting for available reward-pool allocation.',{userId:String(user.id),tier});
      break;
    }
  }
  const latestPending=await c.env.DB.prepare("SELECT id,deposit_mode,ton_amount_raw,ifzi_amount_raw,created_at FROM ifzi_lp_user_deposits WHERE user_id=? AND status='pending' ORDER BY created_at DESC LIMIT 1").bind(String(user.id)).first() as any;
  const latestDeposit=await c.env.DB.prepare("SELECT id,status,tx_hash,created_at,confirmed_at FROM ifzi_lp_user_deposits WHERE user_id=? ORDER BY created_at DESC LIMIT 1").bind(String(user.id)).first() as any;
  const levels=IFZI_LP_USER_TIER_THRESHOLDS.map((threshold,index)=>({tier:index+1,level:12+index,threshold_ton:fmt(threshold),unlocked:unlockedTier>=index+1}));
  return {telegram_id:telegramId,wallet_raw:walletRaw,lp_jetton_master:IFZI_LP_PILOT_MASTER_RAW,current_lp_raw:current.toString(),lp_ton_equivalent:fmt(tonEquivalentRaw),lp_bonus_percent:boost.bonusPercent,unlocked_tier:unlockedTier,next_tier:unlockedTier<4?unlockedTier+1:null,rewarded_tier:rewardedTier,reward_pending:rewardedTier<unlockedTier,pending_deposit:latestPending?{id:String(latestPending.id),deposit_mode:String(latestPending.deposit_mode),ton_amount:fmt(latestPending.ton_amount_raw),ifzi_amount:fmt(latestPending.ifzi_amount_raw),created_at:latestPending.created_at}:null,latest_deposit:latestDeposit?{id:String(latestDeposit.id),status:String(latestDeposit.status),tx_hash:latestDeposit.tx_hash||null}:null,levels};
}


app.get('/api/lp/user/status',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  if(String(user.telegram_id)!==IFZI_LP_PILOT_ADMIN_TELEGRAM_ID)return jsonError(c,'The private LP pilot is not available for this account.',403);
  try{return c.json(await getIfziLpUserSnapshot(c,user))}
  catch(error){console.error('IFZI user LP status failed:',error);return jsonError(c,error instanceof Error?error.message:'Could not verify this wallet LP position on TON Mainnet.',503)}
});
app.post('/api/lp/user/prepare',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  if(String(user.telegram_id)!==IFZI_LP_PILOT_ADMIN_TELEGRAM_ID)return jsonError(c,'The private LP pilot is not available for this account.',403);
  if(user.wallet_status!=='approved')return jsonError(c,'Your IFZI wallet account must be approved before preparing an LP deposit.',403);
  const body=await c.req.json().catch(()=>({}));
  let walletRaw='';try{walletRaw=Address.parse(String(body.walletAddress||'')).toRawString()}catch{return jsonError(c,'Connect your registered TON wallet before preparing an LP deposit.',400)}
  const isAdminPilot=String(user.telegram_id)===IFZI_LP_PILOT_ADMIN_TELEGRAM_ID;
  const registeredWallet=isAdminPilot?'':Address.parse(String(user.wallet_raw||'')).toRawString();
  if(isAdminPilot&&walletRaw!==IFZI_LP_PILOT_TREASURY_RAW)return jsonError(c,'The private LP pilot can only use the fixed IFZI treasury wallet. No transaction was prepared.',403);
  if(!isAdminPilot&&walletRaw!==registeredWallet)return jsonError(c,'The connected wallet does not match this IFZI account. No transaction was prepared.',403);
  const depositWallet=isAdminPilot?IFZI_LP_PILOT_TREASURY_RAW:registeredWallet;
  const mode=String(body.depositMode||''),tonRaw=String(body.tonAmountRaw||'0'),ifziRaw=String(body.ifziAmountRaw||'0'),minLpRaw=String(body.minLpUnits||'');
  if(!['TON','IFZI','BOTH'].includes(mode)||!(/^[0-9]{1,78}$/.test(tonRaw))||!(/^[0-9]{1,78}$/.test(ifziRaw))||!(/^[0-9]{1,78}$/.test(minLpRaw)))return jsonError(c,'Choose a valid deposit mode and positive amounts.',400);
  const ton=BigInt(tonRaw),ifzi=BigInt(ifziRaw),minLp=BigInt(minLpRaw);
  if(minLp<=0n||(mode==='TON'&&(ton<=0n||ifzi!==0n))||(mode==='IFZI'&&(ifzi<=0n||ton!==0n))||(mode==='BOTH'&&(ton<=0n||ifzi<=0n)))return jsonError(c,'The selected deposit mode and asset amounts do not match.',400);
  if(ton>10n**30n||ifzi>10n**38n)return jsonError(c,'The deposit amount is above the supported safe range.',400);
  try{
    const pending=await c.env.DB.prepare("SELECT id FROM ifzi_lp_user_deposits WHERE user_id=? AND status='pending' LIMIT 1").bind(String(user.id)).first() as any;
    if(pending)return jsonError(c,'A previous LP deposit is still awaiting on-chain verification. Refresh its status before trying again.',409);
    const current=await getIfziLpPrepareBaseline(c,String(user.id),depositWallet),userCode=await getIfziPublicUserCode(String(user.id)),id=crypto.randomUUID();
    await c.env.DB.prepare("INSERT INTO ifzi_lp_user_deposits(id,user_id,telegram_id,wallet_raw,deposit_mode,ton_amount_raw,ifzi_amount_raw,min_lp_raw,lp_balance_before_raw,status,user_code,created_at) VALUES(?,?,?,?,?,?,?,?,?,'pending',?,now())").bind(id,String(user.id),String(user.telegram_id),depositWallet,mode,ton.toString(),ifzi.toString(),minLp.toString(),current.toString(),userCode).run();
    return c.json({ok:true,id,deposit_mode:mode,ton_amount_raw:ton.toString(),ifzi_amount_raw:ifzi.toString(),min_lp_raw:minLp.toString(),lp_balance_before_raw:current.toString()});
  }catch(error){console.error('IFZI user LP prepare failed:',error);return jsonError(c,'Could not prepare this LP deposit safely. No wallet transaction was sent.',503)}
});
app.post('/api/lp/user/verify',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  if(String(user.telegram_id)!==IFZI_LP_PILOT_ADMIN_TELEGRAM_ID)return jsonError(c,'The private LP pilot is not available for this account.',403);
  try{return c.json(await getIfziLpUserSnapshot(c,user))}
  catch(error){console.error('IFZI user LP verification failed:',error);return jsonError(c,error instanceof Error?error.message:'The wallet request may still be processing. Refresh LP status shortly.',503)}
});
app.post('/api/lp/user/cancel',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  if(String(user.telegram_id)!==IFZI_LP_PILOT_ADMIN_TELEGRAM_ID)return jsonError(c,'The private LP pilot is not available for this account.',403);
  const body=await c.req.json().catch(()=>({}));
  if(body.confirmNotBroadcast!==true)return jsonError(c,'Explicit confirmation is required before clearing a rejected wallet request.',400);
  try{
    const pending=await c.env.DB.prepare("SELECT id,wallet_raw,min_lp_raw,lp_balance_before_raw FROM ifzi_lp_user_deposits WHERE user_id=? AND status='pending' ORDER BY created_at DESC LIMIT 1").bind(String(user.id)).first() as any;
    if(!pending)return jsonError(c,'There is no pending LP request to clear.',409);
    const current=await getVerifiedJettonBalanceRaw(c.env,String(pending.wallet_raw),IFZI_LP_PILOT_MASTER_RAW);
    if(current>=BigInt(String(pending.lp_balance_before_raw||'0'))+BigInt(String(pending.min_lp_raw||'0')))return jsonError(c,'LP tokens are already visible on-chain. Refresh verification instead of clearing this request.',409);
    await c.env.DB.prepare("UPDATE ifzi_lp_user_deposits SET status='rejected' WHERE id=? AND status='pending'").bind(String(pending.id)).run();
    return c.json({ok:true,cleared:true});
  }catch(error){console.error('IFZI user LP cancel failed:',error);return jsonError(c,'Could not safely clear the pending LP request.',503)}
});
app.get('/api/deposits/public',async c=>{
  try{
    const result=await c.env.DB.prepare("SELECT category,user_code,left(wallet_raw,8)||'…'||right(wallet_raw,6) AS wallet_short,tx_hash,amount_label,verified_at FROM ifzi_public_deposit_feed ORDER BY verified_at DESC LIMIT 50").all() as any;
    return c.json({ok:true,items:result.results||[]});
  }catch(error){console.error('IFZI public deposit feed unavailable:',error);return jsonError(c,'Public deposit history is temporarily unavailable.',503)}
});

app.get('/api/lp/pilot/price',async c=>{
  const user=await getUser(c);
  if(!user)return jsonError(c,'Unauthorized',401);
  if(String(user.telegram_id)!==IFZI_LP_PILOT_ADMIN_TELEGRAM_ID)return jsonError(c,'The Gold LP pilot is not available for this account.',403);
  try{return c.json(await getLpDailyPriceQuote(c.env))}
  catch(error){console.error('IFZI LP daily price refresh failed:',error);return jsonError(c,'Could not obtain a safe daily IFZI/TON price quote. No transaction was prepared.',503)}
});
app.get('/api/lp/pilot/status',async c=>{
  const user=await getUser(c);
  if(!user)return jsonError(c,'Unauthorized',401);
  if(String(user.telegram_id)!==IFZI_LP_PILOT_ADMIN_TELEGRAM_ID)return jsonError(c,'The Gold LP pilot is not available for this account.',403);
  try{return c.json(await getLpPilotSnapshot(c,user))}
  catch(error){console.error('IFZI LP pilot status verification failed:',error);return jsonError(c,'Could not verify the treasury LP position from TON Mainnet. No level was changed.',503)}
});
app.post('/api/lp/pilot/prepare',async c=>{
  const user=await getUser(c);
  if(!user)return jsonError(c,'Unauthorized',401);
  if(String(user.telegram_id)!==IFZI_LP_PILOT_ADMIN_TELEGRAM_ID)return jsonError(c,'The Gold LP pilot is not available for this account.',403);
  const body=await c.req.json().catch(()=>({}));
  let walletRaw='';
  try{walletRaw=Address.parse(String(body.walletAddress||'')).toRawString()}catch{return jsonError(c,'Connect the exact IFZI treasury wallet before preparing an LP step.',400)}
  if(walletRaw!==IFZI_LP_PILOT_TREASURY_RAW)return jsonError(c,'Only the protected IFZI treasury wallet can perform the pilot LP transaction.',403);
  const depositMode=String(body.depositMode||'');
  const depositAmountRaw=String(body.depositAmountRaw||'');
  if(!['TON','IFZI'].includes(depositMode)||!/^[0-9]{1,78}$/.test(depositAmountRaw)||BigInt(depositAmountRaw)<=0n)return jsonError(c,'Choose exactly one valid deposit asset and amount.',400);
  let quote:any=null;
  try{
    if(depositMode==='TON'){
      if(depositAmountRaw!==IFZI_LP_PILOT_STEP_TON_NANO)return jsonError(c,'The TON deposit must be exactly 1 TON.',400);
    }else{
      quote=await getLpDailyPriceQuote(c.env);
      if(depositAmountRaw!==String(quote.ifzi_amount_raw)||String(body.quoteIfziPerTonRaw||'')!==String(quote.ifzi_amount_raw)||Number(body.quoteUpdatedAt)!==Number(quote.fetched_at))return jsonError(c,'The daily IFZI price quote changed or expired. Refresh the preview before continuing.',409);
    }
  }catch(error){console.error('IFZI LP prepare price validation failed:',error);return jsonError(c,'The daily IFZI/TON price could not be verified. No transaction was prepared.',503)}
  const minLpRaw=String(body.minLpUnits||'');
  if(!/^[0-9]{1,78}$/.test(minLpRaw)||BigInt(minLpRaw)<=0n)return jsonError(c,'The STON.fi simulation did not return a valid minimum LP output.',400);
  try{
    const stale=await c.env.DB.prepare("SELECT tier,created_at FROM ifzi_lp_pilot_steps WHERE telegram_id=? AND status='pending' ORDER BY tier DESC LIMIT 1").bind(String(user.telegram_id)).first() as any;
    if(stale){
      const createdAt=new Date(String(stale.created_at||'')).getTime();
      if(Number.isFinite(createdAt)&&Date.now()-createdAt>15*60*1000){
        const staleSnapshot=await getLpPilotSnapshot(c,user);
        const staleStep=(staleSnapshot.steps||[]).find((step:any)=>Number(step.tier)===Number(stale.tier));
        if(staleStep&&staleStep.status==='pending'&&BigInt(staleSnapshot.eligible_lp_raw||'0')<BigInt(staleStep.cumulative_min_lp_raw||'0')){
          await c.env.DB.prepare("DELETE FROM ifzi_lp_pilot_steps WHERE telegram_id=? AND tier=? AND status='pending'").bind(String(user.telegram_id),Number(stale.tier)).run();
        }
      }
    }
    const snapshot=await getLpPilotSnapshot(c,user);
    if(snapshot.unlocked_tier>=5)return jsonError(c,'All five Gold levels are already unlocked.',409);
    if(snapshot.pending_tier)return jsonError(c,'A previous LP transaction is still awaiting on-chain confirmation. Refresh its status; do not send another deposit yet.',409);
    const tier=Number(snapshot.unlocked_tier)+1;
    const balanceBeforeStep=BigInt(snapshot.eligible_lp_raw||'0');
    const cumulative=balanceBeforeStep+BigInt(minLpRaw);
    await c.env.DB.prepare('DELETE FROM ifzi_lp_pilot_steps WHERE telegram_id=? AND tier>?').bind(String(user.telegram_id),tier).run();
    await c.env.DB.prepare(
      "INSERT INTO ifzi_lp_pilot_steps (telegram_id,tier,step_min_lp_raw,cumulative_min_lp_raw,deposit_ton_nano,deposit_mode,deposit_amount_raw,quote_ifzi_per_ton_raw,quote_updated_at,status,created_at,confirmed_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',now(),NULL) ON CONFLICT (telegram_id,tier) DO UPDATE SET step_min_lp_raw=EXCLUDED.step_min_lp_raw,cumulative_min_lp_raw=EXCLUDED.cumulative_min_lp_raw,deposit_ton_nano=EXCLUDED.deposit_ton_nano,deposit_mode=EXCLUDED.deposit_mode,deposit_amount_raw=EXCLUDED.deposit_amount_raw,quote_ifzi_per_ton_raw=EXCLUDED.quote_ifzi_per_ton_raw,quote_updated_at=EXCLUDED.quote_updated_at,status='pending',created_at=now(),confirmed_at=NULL"
    ).bind(String(user.telegram_id),tier,minLpRaw,cumulative.toString(),IFZI_LP_PILOT_STEP_TON_NANO,depositMode,depositAmountRaw,quote?String(quote.ifzi_amount_raw):null,quote?new Date(Number(quote.fetched_at)*1000).toISOString():null).run();
    await c.env.DB.prepare('UPDATE ifzi_lp_pilot_state SET updated_at=now() WHERE telegram_id=?').bind(String(user.telegram_id)).run();
    return c.json({ok:true,tier,deposit_ton_nano:IFZI_LP_PILOT_STEP_TON_NANO,step_min_lp_raw:minLpRaw,cumulative_min_lp_raw:cumulative.toString()});
  }catch(error){console.error('IFZI LP pilot prepare failed:',error);return jsonError(c,'Could not prepare the protected LP pilot step. No wallet transaction was sent.',503)}
});
app.post('/api/lp/pilot/verify',async c=>{
  const user=await getUser(c);
  if(!user)return jsonError(c,'Unauthorized',401);
  if(String(user.telegram_id)!==IFZI_LP_PILOT_ADMIN_TELEGRAM_ID)return jsonError(c,'The Gold LP pilot is not available for this account.',403);
  try{return c.json(await getLpPilotSnapshot(c,user))}
  catch(error){console.error('IFZI LP pilot verification failed:',error);return jsonError(c,'The wallet request may still be processing. Refresh the on-chain LP status before trying again.',503)}
});
app.post('/api/lp/pilot/cancel',async c=>{
  const user=await getUser(c);
  if(!user)return jsonError(c,'Unauthorized',401);
  if(String(user.telegram_id)!==IFZI_LP_PILOT_ADMIN_TELEGRAM_ID)return jsonError(c,'The Gold LP pilot is not available for this account.',403);
  const body=await c.req.json().catch(()=>({}));
  if(body.confirmNotBroadcast!==true)return jsonError(c,'Explicit confirmation is required before clearing a rejected wallet request.',400);
  try{
    const snapshot=await getLpPilotSnapshot(c,user);
    const tier=Number(snapshot.pending_tier||0);
    if(!tier)return jsonError(c,'There is no pending LP request to clear.',409);
    const pending=snapshot.steps.find((step:any)=>step.tier===tier);
    if(!pending||BigInt(snapshot.eligible_lp_raw)>=BigInt(pending.cumulative_min_lp_raw))return jsonError(c,'LP tokens are already visible on-chain. Refresh verification instead of clearing this request.',409);
    await c.env.DB.prepare("DELETE FROM ifzi_lp_pilot_steps WHERE telegram_id=? AND tier=? AND status='pending'").bind(String(user.telegram_id),tier).run();
    return c.json({ok:true,cleared_tier:tier});
  }catch(error){console.error('IFZI LP pilot cancel failed:',error);return jsonError(c,'Could not clear the pending LP request.',503)}
});

const IFZI_WHEEL_PRIZES = [
  {tokens:10,weight:4000,probability:40},
  {tokens:20,weight:2500,probability:25},
  {tokens:50,weight:1500,probability:15},
  {tokens:100,weight:1000,probability:10},
  {tokens:1000,weight:600,probability:6},
  {tokens:10000,weight:250,probability:2.5},
  {tokens:50000,weight:100,probability:1},
  {tokens:100000,weight:50,probability:0.5}
];
function pickIfziWheelPrize(){
  const total=10000,limit=Math.floor(0x100000000/total)*total;
  let value=0;
  do{const bytes=new Uint32Array(1);crypto.getRandomValues(bytes);value=bytes[0]}while(value>=limit);
  let ticket=value%total;
  for(const prize of IFZI_WHEEL_PRIZES){if(ticket<prize.weight)return prize;ticket-=prize.weight;}
  return IFZI_WHEEL_PRIZES[0];
}
function ifziUtcMonthKey(ts:number){
  const d=new Date(ts*1000);
  return d.getUTCFullYear()+'-'+String(d.getUTCMonth()+1).padStart(2,'0');
}
app.get('/api/leaderboard',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const rows=await c.env.DB.prepare(`
    WITH mining_activity AS (
      SELECT user_id,COUNT(*) AS mining_claims,MAX(created_at) AS last_mined_at
      FROM claims GROUP BY user_id
    ), current_levels AS (
      SELECT DISTINCT ON (user_id) user_id,level
      FROM mining_cycles
      ORDER BY user_id,started_at DESC
    ), ranked AS (
      SELECT
        ROW_NUMBER() OVER (
          ORDER BY COALESCE(cl.level,1) DESC,
                   COALESCE(CAST(rb.available_raw AS NUMERIC),0) DESC,
                   u.created_at ASC,
                   u.telegram_id ASC
        ) AS leaderboard_rank,
        u.id AS user_id,
        u.telegram_id,
        COALESCE(NULLIF(u.telegram_username,''),'') AS telegram_username,
        COALESCE(NULLIF(u.telegram_first_name,''),'IFZI Player') AS display_name,
        COALESCE(CAST(rb.available_raw AS NUMERIC),0)::text AS bot_balance_raw,
        COALESCE(CAST(rb.total_earned_raw AS NUMERIC),0)::text AS total_earned_raw,
        COALESCE(ma.mining_claims,0) AS mining_claims,
        COALESCE(cl.level,1) AS level,
        COALESCE(ma.last_mined_at,0) AS last_mined_at
      FROM users u
      LEFT JOIN reward_balances rb ON rb.user_id=u.id
      LEFT JOIN mining_activity ma ON ma.user_id=u.id
      LEFT JOIN current_levels cl ON cl.user_id=u.id
      WHERE u.wallet_status='approved' AND u.telegram_id IS NOT NULL
    )
    SELECT * FROM ranked
    WHERE leaderboard_rank<=100 OR user_id=?
    ORDER BY leaderboard_rank
  `).bind(user.id).all() as any;
  const total=await c.env.DB.prepare("SELECT COUNT(*) AS count FROM users WHERE wallet_status='approved' AND telegram_id IS NOT NULL").first() as any;
  const items=(rows.results||[]).map((x:any)=>{
    const level=Math.max(1,Math.min(11,Number(x.level||1)));
    return {
      rank:Number(x.leaderboard_rank),
      user_id:String(x.user_id),
      telegram_id:String(x.telegram_id),
      telegram_username:String(x.telegram_username||''),
      display_name:String(x.display_name||'IFZI Player').slice(0,32),
      bot_balance:fmt(x.bot_balance_raw||'0'),
      bot_balance_raw:String(x.bot_balance_raw||'0'),
      total_earned:fmt(x.total_earned_raw||'0'),
      mining_claims:Number(x.mining_claims||0),
      level,
      league:level>=9?'GOLD':level>=5?'SILVER':'BRONZE',
      last_mined_at:Number(x.last_mined_at||0),
      is_me:String(x.user_id)===String(user.id)
    };
  });
  const mine=items.find((x:any)=>x.is_me);
  return c.json({
    ok:true,items,total_users:Number(total?.count||0),my_rank:mine?.rank??null,
    my_telegram_id:user.telegram_id,updated_at:nowSec()*1000,refresh_seconds:15
  });
});
app.get('/api/notifications',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const rows=await c.env.DB.prepare("UPDATE user_notifications SET shown_at=? WHERE id IN (SELECT id FROM user_notifications WHERE user_id=? AND shown_at IS NULL ORDER BY created_at ASC LIMIT 5 FOR UPDATE SKIP LOCKED) RETURNING id,kind,title,body,amount_tokens,created_at").bind(nowSec(),user.id).all() as any;
  const items=(rows.results||[]) as any[];
  return c.json({ok:true,items:items.map((item:any)=>({id:String(item.id),kind:String(item.kind),title:String(item.title),body:String(item.body),amount_tokens:item.amount_tokens==null?null:String(item.amount_tokens),created_at:Number(item.created_at||0)}))});
});
app.get('/api/wheel/state',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const now=nowSec(),monthKey=ifziUtcMonthKey(now);
  const [month,entry,entryCount,lastSpin,bonusRow,lastWinner]=await Promise.all([
    c.env.DB.prepare('SELECT spin_budget_raw,spin_distributed_raw,jackpot_reserved_raw,jackpot_awarded_user_id,jackpot_awarded_at FROM wheel_months WHERE month_key=?').bind(monthKey).first() as Promise<any>,
    c.env.DB.prepare('SELECT user_id FROM wheel_entries WHERE month_key=? AND user_id=?').bind(monthKey,user.id).first() as Promise<any>,
    c.env.DB.prepare('SELECT COUNT(*) AS count FROM wheel_entries WHERE month_key=?').bind(monthKey).first() as Promise<any>,
    c.env.DB.prepare('SELECT reward_tokens,spin_at FROM wheel_spins WHERE user_id=? ORDER BY spin_at DESC LIMIT 1').bind(user.id).first() as Promise<any>,
    c.env.DB.prepare('SELECT COUNT(*) AS count FROM wheel_bonus_spins WHERE user_id=? AND consumed_at IS NULL').bind(user.id).first() as Promise<any>,
    c.env.DB.prepare(`
      SELECT wm.month_key,wm.jackpot_awarded_at,u.telegram_id,u.telegram_username
      FROM public.wheel_months wm
      LEFT JOIN public.users u ON u.id=wm.jackpot_awarded_user_id
      WHERE wm.jackpot_awarded_user_id IS NOT NULL
      ORDER BY wm.jackpot_awarded_at DESC LIMIT 1
    `).first() as Promise<any>
  ]);
  // The spin ledger is the source of truth. Never let a stale cooldown row
  // override the latest successful spin and make the UI show a false timer.
  const lastSpinAt=Number(lastSpin?.spin_at||0),bonusCount=Number(bonusRow?.count||0);
  // A normal or referral spin always starts a fresh three-hour cooldown.
  const next=lastSpinAt>0?lastSpinAt+10800:0;
  const reserved=BigInt(month?.jackpot_reserved_raw||'0')>0n;
  const budget=BigInt(month?.spin_budget_raw||'400000000000000');
  const spent=BigInt(month?.spin_distributed_raw||'0');
  return c.json({
    ok:true,month_key:monthKey,server_now:now,can_spin:!next||next<=now||bonusCount>0,next_spin_at:next,
    cooldown_seconds:Math.max(0,next-now),bonus_spins_available:bonusCount,bonus_spin_ready:!!(next>now&&bonusCount>0),last_spin_at:Number(lastSpin?.spin_at||0),
    last_reward_tokens:Number(lastSpin?.reward_tokens||0),monthly_jackpot:100000,
    monthly_jackpot_status:reserved?'OPEN':month?'NOT_RESERVED':'OPENS_ON_FIRST_SPIN',
    monthly_jackpot_reserved:reserved,monthly_entries:Number(entryCount?.count||0),
    my_month_entry:!!entry,
    monthly_spin_budget_remaining:fmt(budget>spent?budget-spent:0n),
    last_jackpot_winner:lastWinner?{
      month_key:String(lastWinner.month_key),telegram_id:lastWinner.telegram_id?String(lastWinner.telegram_id):null,
      username:lastWinner.telegram_username?String(lastWinner.telegram_username):null,
      awarded_at:Number(lastWinner.jackpot_awarded_at||0)
    }:null,
    prizes:IFZI_WHEEL_PRIZES.map(p=>({tokens:p.tokens,probability_percent:p.probability}))
  });
});
app.post('/api/wheel/spin',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  // The wheel is available to every authenticated IFZI account; wallet approval is only required for withdrawals.
  const now=nowSec(),monthKey=ifziUtcMonthKey(now),prize=pickIfziWheelPrize(),spinId=crypto.randomUUID();
  // Rebuild legacy cooldowns from the authoritative spin ledger before checking
  // eligibility. This repairs rows whose last_spin_at was NULL/0 and avoids
  // preserving an old 24-hour next_spin_at value.
  await c.env.DB.prepare(`
    INSERT INTO wheel_cooldowns(user_id,last_spin_at,next_spin_at)
    SELECT ?,COALESCE(MAX(spin_at),0),
           CASE WHEN MAX(spin_at) IS NULL THEN 0 ELSE MAX(spin_at)+10800 END
    FROM wheel_spins WHERE user_id=?
    ON CONFLICT(user_id) DO UPDATE SET
      last_spin_at=excluded.last_spin_at,
      next_spin_at=excluded.next_spin_at
    WHERE wheel_cooldowns.last_spin_at IS NULL
       OR wheel_cooldowns.last_spin_at=0
       OR wheel_cooldowns.next_spin_at IS DISTINCT FROM excluded.next_spin_at
  `).bind(user.id,user.id).run();
  try{
    const row=await c.env.DB.prepare('SELECT private.ifzi_spin_wheel_with_bonus(?,?,?,?,?) AS result')
      .bind(user.id,prize.tokens,spinId,now,monthKey).first() as any;
    const result=typeof row?.result==='string'?JSON.parse(row.result):row?.result;
    if(!result?.ok)return jsonError(c,'Wheel result was not confirmed. No reward was credited.',503);
    return c.json({...result,probability_percent:prize.probability});
  }catch(error){
    const message=error instanceof Error?error.message:String(error);
    const cooldown=message.match(/WHEEL_COOLDOWN:(\d+)/);
    if(cooldown)return c.json({error:'You can spin again after the 3-hour cooldown.',next_spin_at:Number(cooldown[1])},429);
    if(message.includes('WHEEL_MONTHLY_BUDGET_EXHAUSTED'))return jsonError(c,'The monthly wheel reward budget has been used. New spins unlock next month.',409);
    if(message.includes('WHEEL_POOL_EXHAUSTED'))return jsonError(c,'The IFZI community reward pool cannot cover this prize right now.',409);
    console.error('IFZI wheel spin failed',message);
    return jsonError(c,'Wheel spin could not be completed. No reward was charged; please retry.',503);
  }
});

async function getSeasonMetrics(c:any, userId:string){
  const row=await c.env.DB.prepare(`
    SELECT
      (SELECT COUNT(*) FROM claims WHERE user_id=? AND created_at>=s.starts_at) AS claims_count,
      (SELECT COUNT(*) FROM daily_checkins WHERE user_id=? AND created_at>=s.starts_at) AS checkins_count,
      ((SELECT COUNT(*) FROM task_submissions WHERE user_id=? AND status='approved' AND reviewed_at>=s.starts_at)+(SELECT COUNT(*) FROM mission_submissions WHERE user_id=? AND status='approved' AND reviewed_at>=s.starts_at)) AS tasks_count,
      ((SELECT COUNT(*) FROM task_submissions WHERE user_id=? AND status='approved')+(SELECT COUNT(*) FROM mission_submissions WHERE user_id=? AND status='approved')) AS lifetime_tasks,
      (SELECT COUNT(*) FROM users r WHERE r.referred_by=? AND r.created_at>=s.starts_at AND EXISTS
        (SELECT 1 FROM claims cl WHERE cl.user_id=r.id AND cl.created_at>=s.starts_at)) AS active_referrals
    FROM ifzi_season_config s WHERE s.id=1
  `).bind(userId,userId,userId,userId,userId,userId,userId).first() as any;
  const claims=Number(row?.claims_count||0),checkins=Number(row?.checkins_count||0),tasks=Number(row?.tasks_count||0),lifetimeTasks=Number(row?.lifetime_tasks||0),referrals=Number(row?.active_referrals||0);
  return {claims,checkins,tasks,lifetime_tasks:lifetimeTasks,referrals};
}
function seasonTier(level:number){return level>=9?'GOLD':level>=5?'SILVER':'BRONZE';}
function seasonScore(balanceRaw:bigint,purchasesRaw:bigint,tasks:number,referrals:number){
  const holdRatio=Math.min(1,Number(balanceRaw)/Number(UNIT*2_000_000n));
  const purchaseRatio=Math.min(1,Number(purchasesRaw)/Number(UNIT*2_000_000n));
  const taskRatio=Math.min(1,Math.max(0,tasks)/10);
  const referralRatio=Math.min(1,Math.max(0,referrals)/5);
  const holdingPoints=holdRatio*75;
  const purchasePoints=purchaseRatio*20;
  const taskPoints=taskRatio*2.5;
  const referralPoints=referralRatio*2.5;
  const score=Math.min(100,holdingPoints+purchasePoints+taskPoints+referralPoints);
  return {score,holdingPoints,purchasePoints,taskPoints,referralPoints,holdRatio,purchaseRatio,taskRatio,referralRatio};
}
function seasonLevel(score:number,floor=1){
  return Math.max(Math.max(1,Math.min(11,Math.ceil(score/100*11))),Math.max(1,Math.min(11,Number(floor)||1)));
}
async function getVerifiedSeasonPurchases(c:any,walletRaw:string):Promise<bigint>{
  const row=await c.env.DB.prepare("SELECT COALESCE(SUM(CAST(amount_raw AS NUMERIC)),0) AS amount_raw FROM presale_orders WHERE buyer_wallet_raw=? AND status='delivered' AND COALESCE(outgoing_tx_hash,'')<>''").bind(walletRaw).first() as any;
  try{return BigInt(String(row?.amount_raw||'0').split('.')[0]);}catch{return 0n;}
}
app.get('/api/season/profile',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const now=nowSec();
  await c.env.DB.prepare('INSERT INTO ifzi_season_profiles(user_id,assigned_at) VALUES(?,?) ON CONFLICT(user_id) DO NOTHING').bind(user.id,now).run();
  const [profile,season,metrics]=await Promise.all([
    c.env.DB.prepare('SELECT card_number,is_founder,loyalty_level_floor FROM ifzi_season_profiles WHERE user_id=?').bind(user.id).first() as Promise<any>,
    c.env.DB.prepare('SELECT season_name,starts_at,ends_at,nft_collection,nft_limit FROM ifzi_season_config WHERE id=1').first() as Promise<any>,
    getSeasonMetrics(c,user.id)
  ]);
  if(!profile||!season)return jsonError(c,'PixelHell season is not configured',503);
  const legacyMining=await c.env.DB.prepare("SELECT COALESCE(MAX(level),1) AS level FROM mining_cycles WHERE user_id=?").bind(user.id).first() as any;
  const levelFloor=Math.max(Number(profile.loyalty_level_floor||1),Number(legacyMining?.level||1));
  if(levelFloor>Number(profile.loyalty_level_floor||1)){
    await c.env.DB.prepare('UPDATE ifzi_season_profiles SET loyalty_level_floor=? WHERE user_id=?').bind(levelFloor,user.id).run();
  }
  let balanceRaw=0n,balanceVerified=false;
  const cached=await c.env.DB.prepare('SELECT balance_raw,verified_at FROM ifzi_season_balance_cache WHERE user_id=?').bind(user.id).first() as any;
  if(cached&&now-Number(cached.verified_at||0)<600){
    try{balanceRaw=BigInt(cached.balance_raw||'0');balanceVerified=true}catch{}
  }else{
    try{
      balanceRaw=await getVerifiedIfziBalanceRaw(c.env,user.wallet_raw);
      balanceVerified=true;
      await c.env.DB.prepare('INSERT INTO ifzi_season_balance_cache(user_id,balance_raw,verified_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET balance_raw=excluded.balance_raw,verified_at=excluded.verified_at').bind(user.id,balanceRaw.toString(),now).run();
    }catch(error){
      console.warn('PixelHell balance refresh failed; using last verified cache when available.',error);
      if(cached){try{balanceRaw=BigInt(cached.balance_raw||'0')}catch{}}
    }
  }
  const purchasesRaw=await getVerifiedSeasonPurchases(c,user.wallet_raw);
  const scoreParts=seasonScore(balanceRaw,purchasesRaw,metrics.tasks,metrics.referrals);
  const level=seasonLevel(scoreParts.score,levelFloor);
  const tier=profile.is_founder?'FOUNDER':seasonTier(level);
  const leaderboard=await c.env.DB.prepare(`
    SELECT p.card_number,p.is_founder,p.loyalty_level_floor,u.id,u.wallet_raw,
      COALESCE(NULLIF(u.telegram_username,''),NULLIF(u.telegram_first_name,''),'IFZI Player') AS display_name,
      COALESCE(b.balance_raw,'0') AS balance_raw,
      (SELECT COALESCE(SUM(CAST(po.amount_raw AS NUMERIC)),0) FROM presale_orders po WHERE po.buyer_wallet_raw=u.wallet_raw AND po.status='delivered' AND COALESCE(po.outgoing_tx_hash,'')<>'') AS purchases_raw,
      (SELECT COUNT(*) FROM task_submissions ts WHERE ts.user_id=u.id AND ts.status='approved' AND ts.reviewed_at>=?) +
      (SELECT COUNT(*) FROM mission_submissions ms WHERE ms.user_id=u.id AND ms.status='approved' AND ms.reviewed_at>=?) AS tasks_count,
      (SELECT COUNT(*) FROM users r WHERE r.referred_by=u.id AND r.created_at>=? AND EXISTS
        (SELECT 1 FROM claims rc WHERE rc.user_id=r.id AND rc.created_at>=?)) AS active_referrals,
      COALESCE((SELECT MAX(mc.level) FROM mining_cycles mc WHERE mc.user_id=u.id),1) AS legacy_mining_level
    FROM ifzi_season_profiles p JOIN users u ON u.id=p.user_id
    LEFT JOIN ifzi_season_balance_cache b ON b.user_id=u.id
    WHERE u.wallet_status='approved'
  `).bind(season.starts_at,season.starts_at,season.starts_at,season.starts_at).all() as any;
  const ranked=(leaderboard.results||[]).map((x:any)=>{
    let bal=0n,buy=0n;
    try{bal=BigInt(x.balance_raw||'0')}catch{}
    try{buy=BigInt(String(x.purchases_raw||'0').split('.')[0])}catch{}
    const tasks=Number(x.tasks_count||0),referrals=Number(x.active_referrals||0);
    const parts=seasonScore(bal,buy,tasks,referrals);
    const floor=Math.max(Number(x.loyalty_level_floor||1),Number(x.legacy_mining_level||1));
    const playerLevel=seasonLevel(parts.score,floor);
    return {card_number:Number(x.card_number),display_name:String(x.display_name).slice(0,28),level:playerLevel,score:Math.round(parts.score*100)/100,tier:seasonTier(playerLevel),claims:0,checkins:0,tasks,active_referrals:referrals};
  }).sort((a:any,b:any)=>b.score-a.score||b.level-a.level||a.card_number-b.card_number);
  const globalRank=ranked.findIndex((x:any)=>x.card_number===Number(profile.card_number))+1;
  const tierRows=ranked.filter((x:any)=>x.tier===seasonTier(level));
  const tierRank=tierRows.findIndex((x:any)=>x.card_number===Number(profile.card_number))+1;
  return c.json({
    ok:true,season:season.season_name,starts_at:Number(season.starts_at),ends_at:Number(season.ends_at),
    seconds_remaining:Math.max(0,Number(season.ends_at)-now),collection:season.nft_collection,nft_limit:Number(season.nft_limit),
    card_number:Number(profile.card_number),card_label:'#'+String(profile.card_number).padStart(6,'0'),
    is_founder:!!profile.is_founder,tier,level,score:Math.round(scoreParts.score*100)/100,
    level_progress:Math.round(scoreParts.score*100)/100,level_floor:levelFloor,
    balance:fmt(balanceRaw),balance_tokens:Number(balanceRaw)/1e9,balance_verified:balanceVerified,purchases:fmt(purchasesRaw),purchases_tokens:Number(purchasesRaw)/1e9,
    score_breakdown:{
      holdings_points:Math.round(scoreParts.holdingPoints*100)/100,
      purchases_points:Math.round(scoreParts.purchasePoints*100)/100,
      tasks_points:Math.round(scoreParts.taskPoints*100)/100,
      referrals_points:Math.round(scoreParts.referralPoints*100)/100,
      holdings_percent:Math.round(scoreParts.holdRatio*100),
      purchases_percent:Math.round(scoreParts.purchaseRatio*100),
      tasks_percent:Math.round(scoreParts.taskRatio*100),
      referrals_percent:Math.round(scoreParts.referralRatio*100)
    },
    global_rank:globalRank||null,tier_rank:tierRank||null,
    top_tier_eligible:!!profile.is_founder||(!!tierRank&&tierRank<=33),
    activity:metrics,
    leaderboard:{
      bronze:ranked.filter((x:any)=>x.tier==='BRONZE').slice(0,33),
      silver:ranked.filter((x:any)=>x.tier==='SILVER').slice(0,33),
      gold:ranked.filter((x:any)=>x.tier==='GOLD').slice(0,33)
    }
  });
});
app.get('/api/referrals',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const rows=await c.env.DB.prepare(`
    SELECT u.telegram_id,u.telegram_username,u.telegram_first_name,u.telegram_last_name,u.created_at,
      COALESCE(rb.available_raw,'0') AS available_raw,
      COALESCE(rb.total_earned_raw,'0') AS total_earned_raw,
      COALESCE((SELECT COUNT(*) FROM claims cl WHERE cl.user_id=u.id),0) AS mining_claim_count,
      COALESCE((SELECT SUM(CAST(cl.gross_raw AS INTEGER)) FROM claims cl WHERE cl.user_id=u.id),0) AS gross_claimed_raw,
      COALESCE((SELECT SUM(CAST(cl.referral_raw AS INTEGER)) FROM claims cl WHERE cl.user_id=u.id AND cl.referral_user_id=?),0) AS inviter_share_raw,
      COALESCE((SELECT mc.level FROM mining_cycles mc WHERE mc.user_id=u.id ORDER BY mc.started_at DESC LIMIT 1),1) AS level,
      COALESCE((SELECT mc.daily_rate_raw FROM mining_cycles mc WHERE mc.user_id=u.id ORDER BY mc.started_at DESC LIMIT 1),'0') AS daily_rate_raw
    FROM users u LEFT JOIN reward_balances rb ON rb.user_id=u.id
    WHERE u.referred_by=? ORDER BY u.created_at DESC LIMIT 1000
  `).bind(user.id,user.id).all() as any;
  const rawRows=(rows.results||[]) as any[];
  const countRow=await c.env.DB.prepare('SELECT COUNT(*) AS count FROM users WHERE referred_by=?').bind(user.id).first() as any;
  const activeCount=rawRows.filter((r:any)=>BigInt(r.gross_claimed_raw||'0')>0n).length;
  const totalMiningShareRaw=rawRows.reduce((sum:bigint,r:any)=>sum+BigInt(r.inviter_share_raw||'0'),0n);
  const totalInvitedMinedRaw=rawRows.reduce((sum:bigint,r:any)=>sum+BigInt(r.gross_claimed_raw||'0'),0n);
  const rank=activeCount>=25?'DIAMOND':activeCount>=10?'GOLD':activeCount>=3?'SILVER':activeCount>=1?'BRONZE':'STARTER';
  const nextRankAt=activeCount>=25?null:activeCount<1?1:activeCount<3?3:activeCount<10?10:25;
  const referrals=rawRows.map((r:any)=>({
    telegram_id:r.telegram_id?String(r.telegram_id):null,telegram_username:r.telegram_username?String(r.telegram_username):null,telegram_name:[r.telegram_first_name,r.telegram_last_name].filter(Boolean).join(' ')||null,joined_at:Number(r.created_at||0),
    level:Number(r.level||1),daily_rate:fmt(r.daily_rate_raw||'0'),
    available:fmt(r.available_raw||'0'),total_earned:fmt(r.total_earned_raw||'0'),
    gross_claimed:fmt(r.gross_claimed_raw||'0'),inviter_share:fmt(r.inviter_share_raw||'0'),
    mining_claims:Number(r.mining_claim_count||0),
    activity:BigInt(r.gross_claimed_raw||'0')>0n?'ACTIVE':'REGISTERED'
  }));
  const bonus=await c.env.DB.prepare("SELECT COUNT(*) AS count,COALESCE(SUM(CAST(amount_raw AS INTEGER)),0) AS raw FROM pool_ledger WHERE event_type='referral_signup' AND user_id=?").bind(user.id).first() as any;
  return c.json({
    ok:true,count:Number(countRow?.count||0),listed_count:referrals.length,
    active_count:activeCount,rank,rank_label:rank,
    next_rank_at:nextRankAt,next_rank_remaining:nextRankAt===null?0:Math.max(0,nextRankAt-activeCount),
    total_mining_share:fmt(totalMiningShareRaw),total_invited_mined:fmt(totalInvitedMinedRaw),
    signup_bonus_count:Number(bonus?.count||0),signup_bonus:fmt(bonus?.raw||'0'),referrals
  });
});
app.post('/api/referrals/:telegramId/remind',async c=>{
  const inviter=await getUser(c);if(!inviter)return jsonError(c,'Unauthorized',401);
  const targetId=String(c.req.param('telegramId')||'');
  if(!/^[0-9]{1,20}$/.test(targetId))return jsonError(c,'Invalid Telegram user ID.',400);
  const invitee=await c.env.DB.prepare('SELECT telegram_id,telegram_username FROM users WHERE telegram_id=? AND referred_by=? LIMIT 1').bind(targetId,inviter.id).first() as any;
  if(!invitee?.telegram_id)return jsonError(c,'This user is not in your referral list or has no Telegram account.',404);
  const botToken=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
  if(!botToken)return jsonError(c,'Telegram notifications are not configured.',503);
  const day=new Date().toISOString().slice(0,10).replace(/-/g,'');
  const eventKey='referral_reminder_'+day,now=nowSec();
  const reserved=await c.env.DB.prepare('INSERT INTO telegram_bot_events(telegram_id,event_key,chat_id,created_at) VALUES(?,?,?,?) ON CONFLICT(telegram_id,event_key) DO NOTHING').bind(String(invitee.telegram_id),eventKey,String(invitee.telegram_id),now).run();
  if(Number(reserved?.meta?.changes||0)!==1)return jsonError(c,'A reminder was already sent to this user today. Try again tomorrow.',429);
  const payload={chat_id:String(invitee.telegram_id),text:await localizeIfziTelegramMessage(c.env.DB,String(invitee.telegram_id),'🚀 Time to grow your IFZI snowball! Start mining before it is too late. Open IFZI, restart your mining cycle and keep building your community rewards.'),reply_markup:{inline_keyboard:[[{text:await localizeIfziTelegramMessage(c.env.DB,String(invitee.telegram_id),'OPEN IFZI · START MINING'),url:'https://t.me/ifzi_bot'}]]}};
  try{
    const response=await fetch('https://api.telegram.org/bot'+botToken+'/sendMessage',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(9000)});
    const result=await response.json().catch(()=>({}));
    if(!response.ok||result?.ok!==true){
      await c.env.DB.prepare('DELETE FROM telegram_bot_events WHERE telegram_id=? AND event_key=?').bind(String(invitee.telegram_id),eventKey).run();
      return jsonError(c,'Telegram could not deliver this reminder. The user may not have started @ifzi_bot yet.',502);
    }
  }catch(error){
    await c.env.DB.prepare('DELETE FROM telegram_bot_events WHERE telegram_id=? AND event_key=?').bind(String(invitee.telegram_id),eventKey).run();
    console.error('IFZI referral reminder failed',error);
    return jsonError(c,'Telegram could not deliver this reminder. Try again later.',502);
  }
  return c.json({ok:true,message:'Reminder sent to the invited user in Telegram.'});
});
app.get('/api/mining/status',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  let cycle=await c.env.DB.prepare("SELECT id,level,daily_rate_raw,gross_reward_raw,started_at,ends_at,status,holding_bonus_percent,lp_bonus_percent,balance_snapshot_raw,holding_snapshot_at FROM mining_cycles WHERE user_id=? AND status IN ('running','completed') ORDER BY started_at DESC LIMIT 1").bind(user.id).first() as any;
  if(!cycle)return c.json({status:'idle'});
  cycle=await ensureCycleHoldingSnapshot(c,user,cycle);
  const rateTokens=BigInt(cycle.daily_rate_raw||'0')/UNIT;
  const bonus=Number(Number(cycle.holding_snapshot_at||0)>0?cycle.holding_bonus_percent:(Number(cycle.level)>=11&&rateTokens>60_000n?(rateTokens-60_000n)/600n:0n));
  const gross=BigInt(String(cycle.gross_reward_raw||'0'));
  const splitApplies=Number(cycle.started_at)>=1797446185;
  const referral=splitApplies&&user.referred_by?gross/10n:0n;
  const claimable=gross-referral;
  return c.json({status:cycle.ends_at<=nowSec()?'ready':'active',ends_at:cycle.ends_at*1000,level:cycle.level,reward:fmt(claimable),reward_raw:claimable.toString(),gross_reward:fmt(gross),daily_rate:fmt(cycle.daily_rate_raw),holding_bonus_percent:bonus,lp_bonus_percent:Number(cycle.lp_bonus_percent||0)});
});
app.post('/api/mining/start',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  if(user.wallet_status!=='approved')return jsonError(c,'Wallet account is not active.',403);
  let existing=await c.env.DB.prepare("SELECT id,level,daily_rate_raw,gross_reward_raw,started_at,ends_at,status,holding_bonus_percent,lp_bonus_percent,balance_snapshot_raw,holding_snapshot_at FROM mining_cycles WHERE user_id=? AND status IN ('running','completed') ORDER BY started_at DESC LIMIT 1").bind(user.id).first() as any;
  const existingResponse=(cycle:any)=>c.json({ok:true,already_running:true,status:cycle.ends_at<=nowSec()?'ready':'active',cycle_id:cycle.id,ends_at:cycle.ends_at*1000,reward:fmt(cycle.gross_reward_raw),level:cycle.level,daily_rate:fmt(cycle.daily_rate_raw),holding_bonus_percent:Number(cycle.holding_bonus_percent||0),lp_bonus_percent:Number(cycle.lp_bonus_percent||0)});
  if(existing){
    existing=await ensureCycleHoldingSnapshot(c,user,existing);
    return existingResponse(existing);
  }
  const snapshot=await getMiningBalanceSnapshot(c,user);
  // The server-owned rewards balance is a safe fallback when TONAPI is unavailable.
  // A zero internal balance starts at Level 1 instead of blocking mining.
  const snapshotUsable=true;
  const wholeBalance=snapshot.levelBalanceRaw/UNIT;
  let level=1,baseRateTokens=200n;
  for(let i=0;i<levels.length;i++){if(wholeBalance>=levels[i][0]){level=i+1;baseRateTokens=levels[i][1]}}
  const lpTier=getIfziLpTier(BigInt(snapshot.lpTonEquivalentRaw||0));
  const lpLevel=11+lpTier;
  if(lpTier>0&&lpLevel>level){level=lpLevel;baseRateTokens=IFZI_LP_USER_LEVEL_RATES[lpTier]||0n}
  const holdingBonus=level>=11?holdingBonusPercent(snapshot.levelBalanceRaw):0n;
  const lpBonus=BigInt(snapshot.lpBonusPercent||0);
  const bonus=holdingBonus+lpBonus;
  const rate=baseRateTokens*(100n+bonus)/100n*UNIT,reward=rate,started=nowSec(),ends=started+DAY,id=crypto.randomUUID();
  try{
    const insert=await c.env.DB.prepare("INSERT INTO mining_cycles(id,user_id,level,daily_rate_raw,gross_reward_raw,started_at,ends_at,status,holding_bonus_percent,lp_bonus_percent,balance_snapshot_raw,holding_snapshot_at) VALUES(?,?,?,?,?,?,?,'running',?,?,?,?)").bind(id,user.id,level,rate.toString(),reward.toString(),started,ends,Number(holdingBonus),Number(lpBonus),snapshot.levelBalanceRaw.toString(),snapshotUsable?started:0).run();
    if(insert.meta.changes!==1)return jsonError(c,'Could not start mining cycle',500);
  }catch(error){
    const raced=await c.env.DB.prepare("SELECT id,level,daily_rate_raw,gross_reward_raw,started_at,ends_at,status,holding_bonus_percent,lp_bonus_percent,balance_snapshot_raw,holding_snapshot_at FROM mining_cycles WHERE user_id=? AND status IN ('running','completed') ORDER BY started_at DESC LIMIT 1").bind(user.id).first() as any;
    if(raced)return existingResponse(raced);
    console.error('IFZI mining cycle insert failed',error);return jsonError(c,'Could not start mining cycle. Please retry.',500);
  }
  return c.json({ok:true,already_running:false,status:'active',cycle_id:id,ends_at:ends*1000,reward:fmt(reward),level,daily_rate:fmt(rate),base_daily_rate:fmt(baseRateTokens*UNIT),holding_bonus_percent:Number(holdingBonus),lp_bonus_percent:Number(lpBonus),lp_ton_equivalent:fmt(snapshot.lpTonEquivalentRaw),balance_verified:snapshot.balanceVerified||snapshot.cacheUsed,balance_source:snapshot.balanceVerified?'live':snapshot.cacheUsed?'recent_cache':'internal',verified_balance:fmt(snapshot.chainBalanceRaw),site_rewards_balance:fmt(snapshot.siteBalanceRaw),level_balance:fmt(snapshot.levelBalanceRaw)});
});
app.post('/api/mining/claim',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  if(user.wallet_status!=='approved')return jsonError(c,'Wallet account is not active.',403);
  const cycle=await c.env.DB.prepare("SELECT * FROM mining_cycles WHERE user_id=? AND status='running' ORDER BY started_at DESC LIMIT 1").bind(user.id).first() as any;
  if(!cycle){
    // A second tab or delayed retry can arrive after the first claim committed.
    // Return the existing ledger result instead of a misleading 404; never credit twice.
    const prior=await c.env.DB.prepare('SELECT cycle_id,gross_raw,user_raw,referral_raw FROM claims WHERE user_id=? AND created_at>=? ORDER BY created_at DESC LIMIT 1').bind(user.id,nowSec()-120).first() as any;
    if(prior)return c.json({ok:true,already:true,cycle_id:prior.cycle_id,reward:fmt(prior.user_raw),gross_reward:fmt(prior.gross_raw),referral_reward:fmt(prior.referral_raw)});
    return jsonError(c,'No claimable mining cycle',404);
  }
  const now=nowSec();if(cycle.ends_at>now)return jsonError(c,'Mining cycle is not complete yet',400);
  // Referral split begins only for cycles STARTED after this deployment cutoff.
  // Existing cycles (including already-earned 750 IFZI cycles) keep their full
  // original reward and are never cancelled or rewritten.
  // For new cycles, 90% goes to the miner and 10% to the direct inviter:
  // total distributed from the mining pool remains exactly 100% of gross.
  const REFERRAL_SPLIT_CUTOFF=1797446185;
  const splitApplies=Number(cycle.started_at)>=REFERRAL_SPLIT_CUTOFF;
  const gross=BigInt(cycle.gross_reward_raw);
  const referral=splitApplies&&user.referred_by?gross/10n:0n;
  const own=gross-referral;
  const distributed=gross;
  const pool=await c.env.DB.prepare('SELECT total_raw,distributed_raw,reserved_raw FROM pool_state WHERE id=1').first() as any;
  if(!pool)return jsonError(c,'Mining pool is not initialized',503);
  if(distributed>BigInt(pool.total_raw)-BigInt(pool.distributed_raw)-BigInt(pool.reserved_raw))return jsonError(c,'Mining pool allocation exhausted',409);
  const statements=[
    c.env.DB.prepare("UPDATE pool_state SET distributed_raw=CAST(distributed_raw AS INTEGER)+? WHERE id=1 AND CAST(total_raw AS INTEGER)-CAST(distributed_raw AS INTEGER)-CAST(reserved_raw AS INTEGER)>=? AND EXISTS(SELECT 1 FROM mining_cycles WHERE id=? AND status='running' AND ends_at<=?)").bind(distributed.toString(),distributed.toString(),cycle.id,now),
    c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'mining_claim',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),user.id,distributed.toString(),cycle.id,now),
    c.env.DB.prepare("UPDATE mining_cycles SET status='claimed' WHERE id=? AND status='running' AND ends_at<=? AND changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='mining_claim' AND reference_id=?)").bind(cycle.id,now,cycle.id),
    c.env.DB.prepare("INSERT INTO claims(cycle_id,user_id,gross_raw,user_raw,referral_raw,referral_user_id,created_at) SELECT ?,?,?,?,?,?,? WHERE changes()=1 ON CONFLICT(cycle_id) DO NOTHING").bind(cycle.id,user.id,gross.toString(),own.toString(),referral.toString(),user.referred_by,now),
    c.env.DB.prepare("UPDATE reward_balances SET available_raw=CAST(available_raw AS INTEGER)+?,total_earned_raw=CAST(total_earned_raw AS INTEGER)+? WHERE user_id=? AND changes()=1").bind(own.toString(),own.toString(),user.id)
  ];
  if(user.referred_by){
    statements.push(c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'referral',?,?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='mining_claim' AND reference_id=?)").bind(crypto.randomUUID(),user.referred_by,referral.toString(),cycle.id,now,cycle.id));
    statements.push(c.env.DB.prepare("UPDATE reward_balances SET available_raw=CAST(available_raw AS INTEGER)+?,total_earned_raw=CAST(total_earned_raw AS INTEGER)+?,total_referral_raw=CAST(total_referral_raw AS INTEGER)+? WHERE user_id=? AND changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='referral' AND reference_id=?)").bind(referral.toString(),referral.toString(),referral.toString(),user.referred_by,cycle.id));
  }
  statements.push(c.env.DB.prepare("INSERT INTO daily_task_windows(cycle_id,user_id,opened_at,expires_at) SELECT ?,?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='mining_claim' AND reference_id=?) ON CONFLICT(cycle_id) DO NOTHING").bind(cycle.id,user.id,now,now+DAY,cycle.id));
  const dailyWindowIndex=statements.length-1;

  // Daily streak is now automatic: one entry is recorded when the user claims
  // a completed 24-hour mining cycle. A 12-hour grace period preserves streaks.
  const checkinDate=new Date(now*1000).toISOString().slice(0,10);
  const lastCheckin=await c.env.DB.prepare('SELECT checkin_date,created_at FROM daily_checkins WHERE user_id=? ORDER BY created_at DESC LIMIT 1').bind(user.id).first() as any;
  const lastCheckinAt=Number(lastCheckin?.created_at||0);
  const alreadyCheckedInToday=String(lastCheckin?.checkin_date||'')===checkinDate;
  let autoStreakDays=0,weeklyRewardDue=false,weekStart:string|null=null;
  let dailyRewardStart=-1,weeklyRewardStart=-1;
  if(!alreadyCheckedInToday){
    const streakBefore=await readStreak(c,user.id);
    autoStreakDays=lastCheckinAt&&now-lastCheckinAt<=129600?Number(streakBefore.continuous_days||0)+1:1;
    weeklyRewardDue=autoStreakDays>0&&autoStreakDays%7===0;
    weekStart=weeklyRewardDue?'auto-v1-'+String(streakBefore.cycle_start_date||lastCheckin?.checkin_date||checkinDate):null;
    const dailyAmount=50n*UNIT,dailyRef=user.id+':'+checkinDate;
    dailyRewardStart=statements.length;
    statements.push(
      c.env.DB.prepare("UPDATE pool_state SET distributed_raw=CAST(distributed_raw AS INTEGER)+? WHERE id=1 AND CAST(total_raw AS INTEGER)-CAST(distributed_raw AS INTEGER)-CAST(reserved_raw AS INTEGER)>=? AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='mining_claim' AND reference_id=?) AND NOT EXISTS(SELECT 1 FROM daily_checkins WHERE user_id=? AND checkin_date=?)").bind(dailyAmount.toString(),dailyAmount.toString(),cycle.id,user.id,checkinDate),
      c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'daily_checkin',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),user.id,dailyAmount.toString(),dailyRef,now),
      c.env.DB.prepare("INSERT INTO daily_checkins(user_id,checkin_date,created_at) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='daily_checkin' AND reference_id=?) ON CONFLICT(user_id,checkin_date) DO NOTHING").bind(user.id,checkinDate,now,dailyRef),
      c.env.DB.prepare("UPDATE reward_balances SET available_raw=CAST(available_raw AS INTEGER)+?,total_earned_raw=CAST(total_earned_raw AS INTEGER)+? WHERE user_id=? AND changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='daily_checkin' AND reference_id=?)").bind(dailyAmount.toString(),dailyAmount.toString(),user.id,dailyRef)
    );
    if(weeklyRewardDue&&weekStart){
      const weeklyAmount=5000n*UNIT,weeklyRef='weekly:'+user.id+':'+weekStart;
      weeklyRewardStart=statements.length;
      statements.push(
        c.env.DB.prepare("INSERT OR IGNORE INTO streak_rewards(user_id,cycle_start_date,milestone_day,reward_raw,created_at) SELECT ?,?,7,?,? WHERE EXISTS(SELECT 1 FROM daily_checkins WHERE user_id=? AND checkin_date=?)").bind(user.id,weekStart,weeklyAmount.toString(),now,user.id,checkinDate),
        c.env.DB.prepare("UPDATE pool_state SET distributed_raw=CAST(distributed_raw AS INTEGER)+? WHERE id=1 AND CAST(total_raw AS INTEGER)-CAST(distributed_raw AS INTEGER)-CAST(reserved_raw AS INTEGER)>=? AND EXISTS(SELECT 1 FROM streak_rewards WHERE user_id=? AND cycle_start_date=? AND milestone_day=7 AND CAST(reward_raw AS INTEGER)=?) AND NOT EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='daily_checkin' AND reference_id=?)").bind(weeklyAmount.toString(),weeklyAmount.toString(),user.id,weekStart,weeklyAmount.toString(),weeklyRef),
        c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'daily_checkin',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),user.id,weeklyAmount.toString(),weeklyRef,now),
        c.env.DB.prepare("UPDATE reward_balances SET available_raw=CAST(available_raw AS INTEGER)+?,total_earned_raw=CAST(total_earned_raw AS INTEGER)+? WHERE user_id=? AND changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='daily_checkin' AND reference_id=?)").bind(weeklyAmount.toString(),weeklyAmount.toString(),user.id,weeklyRef)
      );
    }
  }

  const results=await c.env.DB.batch(statements);
  if(results[0]?.meta?.changes!==1 || results[1]?.meta?.changes!==1 || results[2]?.meta?.changes!==1 || results[3]?.meta?.changes!==1 || results[4]?.meta?.changes!==1 || (user.referred_by&&(results[5]?.meta?.changes!==1 || results[6]?.meta?.changes!==1)) || results[dailyWindowIndex]?.meta?.changes!==1)return jsonError(c,'Cycle already claimed, daily task window not created, or mining pool allocation exhausted',409);
  if(!alreadyCheckedInToday&&dailyRewardStart>=0&&(results[dailyRewardStart]?.meta?.changes!==1||results[dailyRewardStart+1]?.meta?.changes!==1||results[dailyRewardStart+2]?.meta?.changes!==1||results[dailyRewardStart+3]?.meta?.changes!==1))return jsonError(c,'Mining reward was claimed but automatic daily streak credit needs support review.',500);
  if(weeklyRewardDue&&weeklyRewardStart>=0&&(results[weeklyRewardStart]?.meta?.changes!==1||results[weeklyRewardStart+1]?.meta?.changes!==1||results[weeklyRewardStart+2]?.meta?.changes!==1||results[weeklyRewardStart+3]?.meta?.changes!==1))return jsonError(c,'Seven-day 5,000 IFZI streak reward could not be credited. Please contact support.',500);
  const updatedBalance=await c.env.DB.prepare('SELECT available_raw,total_earned_raw FROM reward_balances WHERE user_id=?').bind(user.id).first() as any;
  const streakAfter=await readStreak(c,user.id);
  const bot=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
  if(bot&&user.telegram_id){
    const eventKey='mining-claim:'+cycle.id;
    const event=await c.env.DB.prepare("INSERT INTO telegram_bot_events(telegram_id,event_key,chat_id,created_at) VALUES(?,?,?,?) ON CONFLICT(telegram_id,event_key) DO NOTHING").bind(String(user.telegram_id),eventKey,String(user.telegram_id),now).run();
    if(event.meta.changes===1){
      const pref=await c.env.DB.prepare('SELECT preferred_language FROM telegram_user_preferences WHERE telegram_id=?').bind(String(user.telegram_id)).first() as any;
      const isFa=String(pref?.preferred_language||'en')==='fa';
      const claimText=isFa
        ? '🧾 فاکتور دریافت پاداش استخراج IFZI\\n\\nشناسه چرخه: '+String(cycle.id)+'\\nپاداش استخراج: +'+fmt(own)+' IFZI\\nپاداش استمرار روزانه: +'+(!alreadyCheckedInToday?'50':'0')+' IFZI\\nپاداش هفتگی: +'+(weeklyRewardDue?'5,000':'0')+' IFZI\\nمجموع پاداش این دریافت: '+fmt(own+(weeklyRewardDue?5000n*UNIT:0n)+(!alreadyCheckedInToday?50n*UNIT:0n))+' IFZI\\n\\nوضعیت: با موفقیت به موجودی IFZI اضافه شد.'
        : '🧾 IFZI MINING CLAIM RECEIPT\\n\\nCycle: '+String(cycle.id)+'\\nMining reward: +'+fmt(own)+' IFZI\\nDaily streak reward: +'+(!alreadyCheckedInToday?'50':'0')+' IFZI\\n7-day bonus: +'+(weeklyRewardDue?'5,000':'0')+' IFZI\\nTotal credited: '+fmt(own+(weeklyRewardDue?5000n*UNIT:0n)+(!alreadyCheckedInToday?50n*UNIT:0n))+' IFZI\\n\\nStatus: Successfully credited to your IFZI rewards balance.';
      const sent=await sendIfziTelegramMessage(bot,String(user.telegram_id),claimText,c.env.DB,{inline_keyboard:[[{text:isFa?'ورود به ربات IFZI':'OPEN IFZI BOT',url:'https://t.me/ifzi_bot'}]]});
      if(!sent)await c.env.DB.prepare('DELETE FROM telegram_bot_events WHERE telegram_id=? AND event_key=?').bind(String(user.telegram_id),eventKey).run();
    }
  }
  return c.json({ok:true,reward:fmt(own),gross_reward:fmt(gross),referral_reward:fmt(referral),available_rewards:fmt(updatedBalance?.available_raw||'0'),lifetime_mined:fmt(updatedBalance?.total_earned_raw||'0'),daily_checkin_reward:!alreadyCheckedInToday?'50':'0',streak_days:streakAfter.streak_days,weekly_reward_credited:weeklyRewardDue,weekly_reward:weeklyRewardDue?'5000':'0'});
});
app.post('/api/withdrawals/request',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
 if(user.wallet_status!=='approved')return jsonError(c,'Wallet is not approved.',403);
 const approved=await c.env.DB.prepare("SELECT task_key,proof_url FROM task_submissions WHERE user_id=? AND status='approved' AND task_key IN ('telegram','youtube','x')").bind(user.id).all();
 const rows=(approved.results||[]) as any[];
 const tg1=rows.some(x=>String(x.proof_url||'').startsWith('https://t.me/fahwaofficial'));
 const tg2=rows.some(x=>{const p=String(x.proof_url||'');if(!p.includes('IFZI_Token'))return false;try{return new URL(p).searchParams.get('channel')==='ifzi'}catch{return false}});
 const boost=await c.env.DB.prepare("SELECT id FROM ton_boost_payments WHERE user_id=? AND status IN ('verified','paid') LIMIT 1").bind(user.id).first() as any;
 const missing:string[]=[];if(!tg1)missing.push('@fahwaofficial');if(!tg2)missing.push('@IFZI_Token');if(!boost)missing.push('0.05 TON payment');
 if(missing.length)return jsonError(c,'Complete the 3 mandatory tasks first: '+missing.join(', ')+'.',403);
 const profile=await c.env.DB.prepare('SELECT telegram_id,telegram_username,telegram_first_name,telegram_last_name FROM users WHERE id=?').bind(user.id).first() as any;
 const body=await c.req.json().catch(()=>({}));let amount:bigint;
 const adChallengeId=String(body.ad_challenge_id||'');
 if(!/^[0-9a-f-]{36}$/i.test(adChallengeId))return jsonError(c,'Watch the required AdsGram video before submitting this withdrawal.',403);
 try{amount=parseAmount(body.amount)}catch(e){return jsonError(c,e instanceof Error?e.message:'Invalid amount')}
 const lr=await c.env.DB.prepare("SELECT level FROM mining_cycles WHERE user_id=? ORDER BY started_at DESC LIMIT 1").bind(user.id).first() as any;
 const miningLevel=Math.max(1,Math.min(11,Number(lr?.level||1)));
 let walletBalanceRaw:bigint;try{walletBalanceRaw=await getVerifiedIfziBalanceRaw(c.env,user.wallet_raw)}
 catch(error){console.warn('IFZI withdrawal wallet balance verification failed',error);return jsonError(c,'Could not verify IFZI in your connected TON wallet. Please retry; no request was created.',503)}
 const p=getWithdrawalPolicy(miningLevel,walletBalanceRaw);
 const fee=amount/20n,payout=amount-fee;
 if(amount<p.minimum)return jsonError(c,'Minimum for Level '+p.level+' is '+p.minimumTokens.toLocaleString('en-US')+' IFZI.');
 if(amount>p.maximum)return jsonError(c,'Maximum for Level '+p.level+' is '+p.maximumTokens.toLocaleString('en-US')+' IFZI.');
 const pending=await c.env.DB.prepare("SELECT id FROM withdrawals WHERE user_id=? AND status IN ('pending','approved') LIMIT 1").bind(user.id).first() as any;
 if(pending)return jsonError(c,'You already have a withdrawal awaiting admin review.',409);
 const last=await c.env.DB.prepare("SELECT MAX(created_at) AS last_at FROM withdrawals WHERE user_id=? AND status='paid'").bind(user.id).first() as any;
 const now=nowSec(),lastAt=Number(last?.last_at||0),remaining=Math.max(0,DAY-(now-lastAt));
 if(lastAt&&remaining>0)return jsonError(c,'One successful withdrawal is allowed every 24 hours. Wait '+Math.ceil(remaining/3600)+' hours.',429);
 const bal=await c.env.DB.prepare('SELECT available_raw FROM reward_balances WHERE user_id=?').bind(user.id).first() as any;
 if(!bal||BigInt(bal.available_raw)<amount)return jsonError(c,'Insufficient available IFZI rewards balance.',409);
 const id=crypto.randomUUID();
 const q=['WITH reserved AS (','UPDATE reward_balances SET available_raw=(CAST(available_raw AS NUMERIC)-CAST(? AS NUMERIC))::text','WHERE user_id=? AND CAST(available_raw AS NUMERIC)>=CAST(? AS NUMERIC)','AND changes()=1',"AND NOT EXISTS(SELECT 1 FROM withdrawals WHERE user_id=? AND status IN ('pending','approved'))",'RETURNING user_id)',"INSERT INTO withdrawals(id,user_id,wallet_raw,wallet_friendly,amount_raw,status,request_level,wallet_ifzi_balance_raw,fee_raw,payout_raw,created_at,updated_at)","SELECT ?,reserved.user_id,?,?,?, 'pending',?,?,?,?,?,? FROM reserved RETURNING id"].join(' ');
 const reserved=await c.env.DB.batch([
  c.env.DB.prepare("SELECT u.id FROM users u JOIN withdrawal_ad_challenges a ON a.user_id=u.id WHERE u.id=? AND a.id=? AND a.verified_at IS NOT NULL AND a.consumed_at IS NULL AND a.amount_raw=? AND a.created_at>=now()-interval '15 minutes' FOR UPDATE OF u,a").bind(user.id,adChallengeId,amount.toString()),
  c.env.DB.prepare(q).bind(amount.toString(),user.id,amount.toString(),user.id,id,user.wallet_raw,Address.parse(user.wallet_raw).toString({urlSafe:true,bounceable:true,testOnly:false}),amount.toString(),p.level,walletBalanceRaw.toString(),fee.toString(),payout.toString(),now,now),
  c.env.DB.prepare("INSERT INTO withdrawal_fee_ledger(id,withdrawal_id,user_id,fee_raw,payout_raw,status,created_at,updated_at) SELECT ?,?,?,?,?, 'pending',?,? WHERE changes()=1").bind(crypto.randomUUID(),id,user.id,fee.toString(),payout.toString(),now,now),
  c.env.DB.prepare("UPDATE withdrawal_ad_challenges SET consumed_at=now(),withdrawal_id=? WHERE id=? AND user_id=? AND verified_at IS NOT NULL AND consumed_at IS NULL AND changes()=1").bind(id,adChallengeId,user.id)
 ]);
 if(reserved[0]?.meta?.changes!==1||reserved[1]?.meta?.changes!==1||reserved[2]?.meta?.changes!==1||reserved[3]?.meta?.changes!==1)return jsonError(c,'The required AdsGram video was not confirmed, or the request changed. No withdrawal was accepted.',409);
 const fullName=[profile?.telegram_first_name,profile?.telegram_last_name].filter(Boolean).join(' ')||'Not available';
 const username=profile?.telegram_username?'@'+profile?.telegram_username:'Not available';
 const friendly=(()=>{try{return Address.parse(user.wallet_raw).toString({urlSafe:true,bounceable:true,testOnly:false})}catch{return user.wallet_raw}})();
 const emailNotified=await sendPresaleEmail(c.env,'New IFZI withdrawal request · '+fmt(payout)+' IFZI net','<h2>New IFZI withdrawal request</h2><p><b>Requested gross:</b> '+fmt(amount)+' IFZI</p><p><b>5% treasury fee:</b> '+fmt(fee)+' IFZI</p><p><b>Net amount to send:</b> '+fmt(payout)+' IFZI</p><p><b>Request:</b> '+id+'</p><p><b>Level:</b> '+p.level+'</p><p><b>Wallet IFZI holdings:</b> '+fmt(walletBalanceRaw)+'</p><p><b>Name:</b> '+fullName+'</p><p><b>Username:</b> '+username+'</p><p><b>Telegram ID:</b> '+(profile?.telegram_id||'—')+'</p><p><b>Internal ID:</b> '+user.id+'</p><p><b>TON wallet:</b> '+friendly+'</p><p><a href="https://fahwaofficial.github.io/Admin.html">Admin panel</a></p>');
 const bot=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
 if(bot){
  const owner=await c.env.DB.prepare("SELECT telegram_id FROM users WHERE lower(telegram_username)='fahwaam' AND telegram_id IS NOT NULL ORDER BY created_at ASC LIMIT 1").first() as any;
  const adminMsg='🔔 NEW IFZI WITHDRAWAL REQUEST\n\nAmount: '+fmt(amount)+' IFZI\nLevel: '+p.level+' (wallet supports '+p.walletLevel+')\nWallet IFZI: '+fmt(walletBalanceRaw)+'\nName: '+fullName+'\nUsername: '+username+'\nTelegram ID: '+(profile?.telegram_id||'—')+'\nInternal ID: '+user.id+'\nTON wallet: '+friendly+'\nRequest ID: '+id+'\nStatus: UNDER REVIEW\n\nhttps://fahwaofficial.github.io/Admin.html';
  if(owner?.telegram_id)await sendIfziTelegramMessage(bot,String(owner.telegram_id),adminMsg,c.env.DB);
  else console.warn('IFZI admin Telegram ID for @fahwaam was not found.');
  if(profile?.telegram_id)await sendIfziTelegramMessage(bot,String(profile?.telegram_id),'🧾 IFZI WITHDRAWAL RECEIPT\n\nRequest ID: '+id+'\nRequested: '+fmt(amount)+' IFZI\nTreasury fee (5%): '+fmt(fee)+' IFZI\nNet payout: '+fmt(payout)+' IFZI\nStatus: UNDER REVIEW\n\nYour IFZI rewards are reserved while the request is reviewed. We will notify you after payout confirmation.',c.env.DB,{inline_keyboard:[[{text:'OPEN IFZI BOT',url:'https://t.me/ifzi_bot'}]]});
 }
 return c.json({ok:true,id,amount:fmt(amount),gross_amount:fmt(amount),fee:fmt(fee),fee_percent:5,payout:fmt(payout),status:'pending',ad_verified:true,level:p.level,minimum:p.minimumTokens,maximum:p.maximumTokens,holding_bonus_percent:p.holding_bonus_percent,wallet_ifzi_balance:fmt(walletBalanceRaw),cooldown_seconds:DAY,email_notified:emailNotified});
});
app.get('/api/withdrawals/eligibility',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
 const approved=await c.env.DB.prepare("SELECT task_key,proof_url FROM task_submissions WHERE user_id=? AND status='approved' AND task_key IN ('telegram','youtube','x')").bind(user.id).all();
 const rows=(approved.results||[]) as any[];
 const tg1=rows.some(x=>String(x.proof_url||'').startsWith('https://t.me/fahwaofficial'));
 const tg2=rows.some(x=>{const p=String(x.proof_url||'');if(!p.includes('IFZI_Token'))return false;try{return new URL(p).searchParams.get('channel')==='ifzi'}catch{return false}});
 const boost=await c.env.DB.prepare("SELECT id FROM ton_boost_payments WHERE user_id=? AND status IN ('verified','paid') LIMIT 1").bind(user.id).first() as any;
 const pendingBoost=await c.env.DB.prepare("SELECT id FROM ton_boost_payments WHERE user_id=? AND status='pending_manual' LIMIT 1").bind(user.id).first() as any;
 const youtube=rows.some(x=>x.task_key==='youtube'),xTask=rows.some(x=>x.task_key==='x');
 const tasks={telegram_fahwa:tg1,telegram_ifzi:tg2,youtube,x:xTask,ton_payment:!!boost,ton_payment_pending:!!pendingBoost};
 const completed=[tg1,tg2,!!boost].filter(Boolean).length;
 const lr=await c.env.DB.prepare("SELECT level FROM mining_cycles WHERE user_id=? ORDER BY started_at DESC LIMIT 1").bind(user.id).first() as any;
 const miningLevel=Math.max(1,Math.min(11,Number(lr?.level||1)));
 let walletBalanceRaw:bigint,walletBalanceSource='live';
 try{
  // Reuse the same short-lived verified balance cache as the season profile.
  // The actual withdrawal request still performs its own live on-chain check.
  const checkedAt=nowSec();
  const cached=await c.env.DB.prepare('SELECT balance_raw,verified_at FROM ifzi_season_balance_cache WHERE user_id=?').bind(user.id).first() as any;
  const cacheAge=cached?.verified_at?checkedAt-Number(cached.verified_at):Number.MAX_SAFE_INTEGER;
  if(cached?.verified_at&&cacheAge>=0&&cacheAge<600){
   walletBalanceRaw=BigInt(cached.balance_raw||'0');walletBalanceSource='recent_cache';
  }else{
   try{
    walletBalanceRaw=await getVerifiedIfziBalanceRaw(c.env,user.wallet_raw);
    await c.env.DB.prepare('INSERT INTO ifzi_season_balance_cache(user_id,balance_raw,verified_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET balance_raw=excluded.balance_raw,verified_at=excluded.verified_at').bind(user.id,walletBalanceRaw.toString(),checkedAt).run();
   }catch(error){
    // A recent verified snapshot may keep the eligibility screen readable during
    // a TON API 429. This snapshot is display-only: withdrawals still require a
    // fresh on-chain verification in /api/withdrawals/request.
    if(cached?.verified_at&&cacheAge>=0&&cacheAge<=DAY){
     walletBalanceRaw=BigInt(cached.balance_raw||'0');walletBalanceSource='stale_cache';
     console.warn('Using last verified IFZI balance for eligibility display only; live wallet check failed.',error);
    }else throw error;
   }
  }
 }catch(error){console.warn('IFZI withdrawal eligibility verification failed',error);return jsonError(c,'Could not verify IFZI holdings in your connected TON wallet. Please retry shortly.',503)}
 const p=getWithdrawalPolicy(miningLevel,walletBalanceRaw),last=await c.env.DB.prepare("SELECT MAX(created_at) AS last_at FROM withdrawals WHERE user_id=? AND status='paid'").bind(user.id).first() as any;
 const remaining=Math.max(0,DAY-(nowSec()-Number(last?.last_at||0)));
 const b=await c.env.DB.prepare('SELECT available_raw FROM reward_balances WHERE user_id=?').bind(user.id).first() as any;
 const available=BigInt(b?.available_raw||'0'),pending=await c.env.DB.prepare("SELECT id FROM withdrawals WHERE user_id=? AND status IN ('pending','approved') LIMIT 1").bind(user.id).first() as any;
 const can=walletBalanceSource!=='stale_cache'&&user.wallet_status==='approved'&&!pending&&completed===3&&remaining===0&&available>=p.minimum;
 const missing=[!tg1?'telegram_fahwa':null,!tg2?'telegram_ifzi':null,!boost?'ton_payment':null].filter(Boolean);
 return c.json({ok:true,tasks,completed,required:3,missing,mining_level:miningLevel,wallet_level:p.walletLevel,level:p.level,tier:p.level>=9?'GOLD':p.level>=5?'SILVER':'BRONZE',minimum:p.minimumTokens,maximum:p.maximumTokens,daily_cap:p.maximumTokens,fee_percent:5,holding_bonus_percent:p.holding_bonus_percent,cooldown_seconds:DAY,cooldown_remaining_seconds:remaining,available:fmt(available),wallet_ifzi_balance:fmt(walletBalanceRaw),wallet_balance_source:walletBalanceSource,wallet_status:user.wallet_status,pending_withdrawal:!!pending,can_withdraw:can});
});
app.get('/api/withdrawals/history',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const rows=await c.env.DB.prepare('SELECT id,wallet_raw,amount_raw,fee_raw,payout_raw,status,tx_hash,created_at,updated_at,review_note FROM withdrawals WHERE user_id=? ORDER BY created_at DESC LIMIT 100').bind(user.id).all();
  return c.json({items:(rows.results||[]).map((x:any)=>{let wallet_friendly=x.wallet_raw;try{wallet_friendly=Address.parse(x.wallet_raw).toString({urlSafe:true,bounceable:true,testOnly:false});}catch{}return {...x,wallet_friendly,amount:fmt(x.amount_raw),fee:x.fee_raw?fmt(x.fee_raw):null,payout:x.payout_raw?fmt(x.payout_raw):fmt(x.amount_raw)};})});
});
async function requireAdmin(c:any){return !!c.env.ADMIN_SECRET && c.req.header('x-admin-secret')===c.env.ADMIN_SECRET;}
app.get('/api/admin/withdrawal-readiness',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const rows=await c.env.DB.prepare(`
    SELECT u.id AS user_id,u.telegram_id,u.telegram_username,u.wallet_raw,u.wallet_status,
      EXISTS(SELECT 1 FROM task_submissions t WHERE t.user_id=u.id AND t.status='approved' AND t.task_key='telegram' AND t.proof_url LIKE 'https://t.me/fahwaofficial%') AS telegram_fahwa,
      EXISTS(SELECT 1 FROM task_submissions t WHERE t.user_id=u.id AND t.status='approved' AND t.task_key='telegram' AND t.proof_url LIKE 'https://t.me/IFZI_Token%' AND t.proof_url LIKE '%channel=ifzi%') AS telegram_ifzi,
      EXISTS(SELECT 1 FROM task_submissions t WHERE t.user_id=u.id AND t.status='approved' AND t.task_key='youtube') AS youtube,
      EXISTS(SELECT 1 FROM task_submissions t WHERE t.user_id=u.id AND t.status='approved' AND t.task_key='x') AS x_task,
      EXISTS(SELECT 1 FROM ton_boost_payments p WHERE p.user_id=u.id AND p.status IN ('verified','paid')) AS ton_payment,
      COALESCE((SELECT mc.level FROM mining_cycles mc WHERE mc.user_id=u.id ORDER BY mc.started_at DESC LIMIT 1),1) AS level
    FROM users u ORDER BY u.created_at DESC
  `).all();
  return c.json({items:(rows.results||[]).map((x:any)=>({...x,completed_count:[x.telegram_fahwa,x.telegram_ifzi,x.ton_payment].filter(Boolean).length,required_count:3}))});
});
app.get('/api/admin/withdrawals',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const rows=await c.env.DB.prepare("SELECT w.id,w.user_id,w.wallet_raw,w.wallet_friendly,w.amount_raw,w.fee_raw,w.payout_raw,w.status,w.tx_hash,w.request_level,w.wallet_ifzi_balance_raw,w.created_at,w.updated_at,w.review_note,u.telegram_id,u.telegram_username,u.telegram_first_name,u.telegram_last_name FROM withdrawals w LEFT JOIN users u ON u.id=w.user_id ORDER BY w.created_at DESC LIMIT 500").all();
  return c.json({items:(rows.results||[]).map((x:any)=>({...x,wallet_friendly:x.wallet_friendly||(()=>{try{return Address.parse(x.wallet_raw).toString({urlSafe:true,bounceable:true,testOnly:false})}catch{return x.wallet_raw}})(),amount:fmt(x.amount_raw),fee:x.fee_raw?fmt(x.fee_raw):null,payout:x.payout_raw?fmt(x.payout_raw):fmt(x.amount_raw),wallet_ifzi_balance:x.wallet_ifzi_balance_raw?fmt(x.wallet_ifzi_balance_raw):null}))});
});
app.get('/api/admin/withdrawal-fees',async c=>{
 if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
 const summary=await c.env.DB.prepare("SELECT COALESCE(SUM(CASE WHEN status='available' THEN CAST(fee_raw AS NUMERIC) ELSE 0 END),0)::text AS available_raw,COALESCE(SUM(CASE WHEN status='pending' THEN CAST(fee_raw AS NUMERIC) ELSE 0 END),0)::text AS pending_raw,COALESCE(SUM(CASE WHEN status='transferred' THEN CAST(fee_raw AS NUMERIC) ELSE 0 END),0)::text AS transferred_raw,COUNT(*) AS entries FROM withdrawal_fee_ledger").first() as any;
 const rows=await c.env.DB.prepare("SELECT f.id,f.withdrawal_id,f.user_id,f.fee_raw,f.payout_raw,f.status,f.created_at,f.updated_at,f.distribution_tx_hash,u.telegram_id,u.telegram_username,w.wallet_raw FROM withdrawal_fee_ledger f JOIN users u ON u.id=f.user_id JOIN withdrawals w ON w.id=f.withdrawal_id ORDER BY f.created_at DESC LIMIT 500").all();
 return c.json({available:fmt(summary?.available_raw||'0'),pending:fmt(summary?.pending_raw||'0'),transferred:fmt(summary?.transferred_raw||'0'),available_raw:String(summary?.available_raw||'0'),pending_raw:String(summary?.pending_raw||'0'),transferred_raw:String(summary?.transferred_raw||'0'),entries:Number(summary?.entries||0),items:(rows.results||[]).map((x:any)=>({...x,fee:fmt(x.fee_raw),payout:fmt(x.payout_raw)}))});
});
app.post('/api/admin/withdrawal-fees/:id/transferred',async c=>{
 if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
 const id=c.req.param('id'),body=await c.req.json().catch(()=>({})),hash=String(body.txHash||'').trim();
 if(!/^[0-9a-fA-F]{64}$/.test(hash))return jsonError(c,'Enter the complete 64-character TON transaction hash for the treasury-to-airdrop transfer.');
 const result=await c.env.DB.prepare("UPDATE withdrawal_fee_ledger SET status='transferred',distribution_tx_hash=?,updated_at=? WHERE id=? AND status='available'").bind(hash,nowSec(),id).run();
 if(result.meta.changes!==1)return jsonError(c,'Fee record is not available or has already been transferred.',409);
 await c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) VALUES(?,'withdrawal_fee_transferred','withdrawal_fee',?,?,?)").bind(crypto.randomUUID(),id,'distribution_tx='+hash,nowSec()).run();
 return c.json({ok:true,status:'transferred'});
});
app.post('/api/admin/withdrawals/:id/:action',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const {id,action}=c.req.param(),now=nowSec();
  const w=await c.env.DB.prepare('SELECT * FROM withdrawals WHERE id=?').bind(id).first() as any;
  if(!w)return jsonError(c,'Withdrawal not found',404);
  if(action==='approve'){
    if(w.status!=='pending')return jsonError(c,'Only pending requests can be approved',409);
    const approved=await c.env.DB.prepare("UPDATE withdrawals SET status='approved',updated_at=? WHERE id=? AND status='pending'").bind(now,id).run();
    if(approved.meta.changes!==1)return jsonError(c,'Withdrawal was already reviewed',409);
  }else if(action==='reject'){
    if(!['pending','approved'].includes(w.status))return jsonError(c,'Request cannot be rejected',409);
    const results=await c.env.DB.batch([
      c.env.DB.prepare("UPDATE withdrawals SET status='rejected',updated_at=? WHERE id=? AND status IN ('pending','approved')").bind(now,id),
      c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'withdrawal_refund',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),w.user_id,w.amount_raw,id,now),
      c.env.DB.prepare("UPDATE reward_balances SET available_raw=(CAST(available_raw AS NUMERIC)+CAST(? AS NUMERIC))::text WHERE user_id=? AND changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='withdrawal_refund' AND reference_id=?)").bind(w.amount_raw,w.user_id,id),
      c.env.DB.prepare("UPDATE withdrawal_fee_ledger SET status='reversed',updated_at=? WHERE withdrawal_id=? AND status='pending'").bind(now,id)
    ]);
    if(results[0]?.meta?.changes!==1||results[1]?.meta?.changes!==1||results[2]?.meta?.changes!==1)return jsonError(c,'Withdrawal was already reviewed or refund could not be completed',409);
  }else if(action==='paid'){
    const body=await c.req.json().catch(()=>({}));
    if(w.status!=='approved')return jsonError(c,'Only approved requests can be marked paid',409);
    if(typeof body.txHash!=='string'||body.txHash.length<20||body.txHash.length>160)return jsonError(c,'Valid transaction hash required');
    const results=await c.env.DB.batch([
      c.env.DB.prepare("UPDATE withdrawals SET status='paid',tx_hash=?,updated_at=? WHERE id=? AND status='approved'").bind(body.txHash,now,id),
      c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?, 'withdrawal_paid', ?, ?, ?, ? WHERE changes()=1").bind(crypto.randomUUID(),w.user_id,w.payout_raw||w.amount_raw,id,now),
      c.env.DB.prepare("UPDATE withdrawal_fee_ledger SET status='available',updated_at=? WHERE withdrawal_id=? AND status='pending'").bind(now,id)
    ]);
    if(results[0]?.meta?.changes!==1||results[1]?.meta?.changes!==1)return jsonError(c,'Withdrawal was already paid or its ledger record could not be created',409);
  }else return jsonError(c,'Unknown action');
  if(action==='approve'||action==='paid'||action==='reject'){
    const profile=await c.env.DB.prepare('SELECT telegram_id,telegram_first_name,telegram_last_name FROM users WHERE id=?').bind(w.user_id).first() as any;
    const bot=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
    if(bot&&profile?.telegram_id){
      const name=[profile.telegram_first_name,profile.telegram_last_name].filter(Boolean).join(' ')||'there';
      let text='';
      if(action==='approve')text='🟡 IFZI withdrawal approved\n\nHello '+name+', your request for '+fmt(w.amount_raw)+' IFZI (net payout '+fmt(w.payout_raw||w.amount_raw)+' IFZI) has been approved and is awaiting payout.\nRequest ID: '+id;
      if(action==='paid'){
        const tx=(await c.env.DB.prepare('SELECT tx_hash FROM withdrawals WHERE id=?').bind(id).first() as any)?.tx_hash||'recorded';
        text='✅ IFZI withdrawal successful\n\nHello '+name+', your withdrawal of '+fmt(w.payout_raw||w.amount_raw)+' IFZI has been paid.\nRequest ID: '+id+'\nTON transaction: '+tx+'\nThank you for being part of IFZI.';
      }
      if(action==='reject')text='⚠️ IFZI withdrawal request rejected\n\nYour request '+id+' was rejected and the reserved IFZI rewards balance has been returned to your account.';
      if(text)await sendIfziTelegramMessage(bot,String(profile.telegram_id),text,c.env.DB);
    }
  }
  await c.env.DB.prepare('INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) VALUES(?,?,?,?,?,?)').bind(crypto.randomUUID(),'withdrawal_'+action,'withdrawal',id,null,now).run();
  return c.json({ok:true});
});
// Admin recovery: verify a historical 0.05 TON transaction directly on TON Mainnet
// and credit the one registered account whose connected wallet sent it. Hashes are globally unique.
app.post('/api/admin/boost/reconcile-hash',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const body=await c.req.json().catch(()=>({}));
  const hash=String(body.txHash||'').trim().toLowerCase();
  if(!/^[0-9a-f]{64}$/.test(hash))return jsonError(c,'Enter a valid 64-character TON transaction hash.');
  const base=(c.env.TONAPI_BASE||'https://tonapi.io').replace(/\/$/,'');
  let tx:any;
  try{
    const response=await fetch(base+'/v2/blockchain/transactions/'+hash,{signal:AbortSignal.timeout(12000)});
    if(response.status===404)return jsonError(c,'Transaction hash was not found on TON Mainnet.',404);
    if(!response.ok)return jsonError(c,'TON Mainnet lookup unavailable (HTTP '+response.status+').',503);
    tx=await response.json();
  }catch{return jsonError(c,'TON Mainnet lookup failed. Retry later.',503)}
  const incoming=tx?.in_msg||tx?.inMsg;
  if(tx?.success!==true||!incoming?.source||!incoming?.destination)return jsonError(c,'Transaction is not a successful incoming TON payment.');
  let sender:string,destination:string,expected:string;
  try{sender=rawAddress(String(incoming.source));destination=rawAddress(String(incoming.destination));expected=rawAddress(c.env.TON_BOOST_RECEIVER)}catch{return jsonError(c,'Transaction or configured receiver address is invalid.',503)}
  if(destination!==expected)return jsonError(c,'Transaction was not sent to the configured official IFZI boost receiver.',403);
  if(BigInt(String(incoming.value||'0'))!==50000000n)return jsonError(c,'Transaction amount is not exactly 0.05 TON.',403);
  const users=await c.env.DB.prepare("SELECT id,telegram_id,telegram_username,wallet_raw,created_at FROM users WHERE wallet_raw=? AND wallet_status='approved' ORDER BY created_at ASC LIMIT 2").bind(sender).all();
  const matches=users.results||[];
  if(matches.length===0)return jsonError(c,'Payment is valid, but its sender wallet is not linked to an approved IFZI account. Do not credit an unrelated user.',409);
  if(matches.length>1)return jsonError(c,'More than one IFZI account is linked to this sender wallet. Manual identity review is required.',409);
  const user:any=matches[0];
  if(Number(tx.utime||0)<Number(user.created_at||0))return jsonError(c,'Payment predates this IFZI account registration.',403);
  const prior=await c.env.DB.prepare("SELECT id,status FROM ton_boost_payments WHERE tx_hash=? OR (user_id=? AND status IN ('pending_manual','paid','verified')) LIMIT 1").bind(hash,user.id).first() as any;
  if(prior)return c.json({ok:true,status:'already_credited_or_registered',telegram_id:user.telegram_id,telegram_username:user.telegram_username,reward:'0',message:'This transaction or mandatory task is already registered; no duplicate reward was issued.'});
  const rewardTokens=await getBoostRewardTokens(c,Number(tx.utime||0)),reward=BigInt(rewardTokens)*UNIT,now=nowSec(),paymentId=crypto.randomUUID();
  const results=await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO ton_boost_payments(id,user_id,tx_hash,sender_raw,destination_raw,amount_nano,network,status,verified_at,created_at) SELECT ?,?,?,?,?,?,'-239','verified',?,? WHERE NOT EXISTS(SELECT 1 FROM ton_boost_payments WHERE tx_hash=?) AND NOT EXISTS(SELECT 1 FROM ton_boost_payments WHERE user_id=? AND status IN ('pending_manual','paid','verified')) AND EXISTS(SELECT 1 FROM pool_state WHERE id=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=?)").bind(paymentId,user.id,hash,sender,expected,'50000000',now,now,hash,user.id,reward.toString()),
    c.env.DB.prepare("UPDATE pool_state SET distributed_raw=(CAST(distributed_raw AS NUMERIC)+?)::text WHERE id=1 AND changes()=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=? AND EXISTS(SELECT 1 FROM ton_boost_payments WHERE id=? AND status='verified')").bind(reward.toString(),reward.toString(),paymentId),
    c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'boost_task',?,?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM ton_boost_payments WHERE id=? AND status='verified') AND NOT EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?)").bind(crypto.randomUUID(),user.id,reward.toString(),paymentId,now,paymentId,paymentId),
    c.env.DB.prepare("INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT ?,?,?,'0' WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?) ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS NUMERIC)+CAST(EXCLUDED.available_raw AS NUMERIC))::text,total_earned_raw=(CAST(reward_balances.total_earned_raw AS NUMERIC)+CAST(EXCLUDED.total_earned_raw AS NUMERIC))::text").bind(user.id,reward.toString(),reward.toString(),paymentId),
    c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) SELECT ?,'mandatory_boost_recovered','boost_payment',?,?,? WHERE EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?)").bind(crypto.randomUUID(),paymentId,'reward_ifzi='+rewardTokens+';tx='+hash,now,paymentId)
  ]);
  if(results.some((r:any)=>r?.meta?.changes!==1))return jsonError(c,'Payment verified but reward credit did not complete. Check the admin payment queue before retrying.',409);
  return c.json({ok:true,status:'credited',telegram_id:user.telegram_id,telegram_username:user.telegram_username,wallet_raw:user.wallet_raw,reward:String(rewardTokens),tx_hash:hash});
});
app.post('/api/admin/boost/reconcile-all',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  let expected:string;try{expected=rawAddress(c.env.TON_BOOST_RECEIVER)}catch{return jsonError(c,'Boost receiver is not configured',503)}
  const base=(c.env.TONAPI_BASE||'https://tonapi.io').replace(/\/$/,'');
  const users=await c.env.DB.prepare("SELECT u.id,u.wallet_raw,u.telegram_id,u.telegram_username,u.created_at FROM users u WHERE u.wallet_status='approved' AND u.wallet_raw IS NOT NULL AND u.wallet_raw<>'' AND NOT EXISTS(SELECT 1 FROM ton_boost_payments p WHERE p.user_id=u.id AND p.status IN ('pending_manual','paid','verified')) ORDER BY u.created_at ASC LIMIT 1000").all() as any;
  const items:any[]=[];let scanned=0,credited=0,notFound=0,errors=0;
  for(const user of (users.results||[]) as any[]){
    scanned++;
    const wallet=String(user.wallet_raw||'');
    let transactions:any[]=[];let beforeLt='';
    try{
      for(let page=0;page<5;page++){
        const query='?limit=100&archival=true'+(beforeLt?'&before_lt='+encodeURIComponent(beforeLt):'');
        const response=await fetch(base+'/v2/blockchain/accounts/'+encodeURIComponent(wallet)+'/transactions'+query,{signal:AbortSignal.timeout(12000)});
        if(!response.ok)throw new Error('TONAPI HTTP '+response.status);
        const payload:any=await response.json();
        const batch=Array.isArray(payload?.transactions)?payload.transactions:Array.isArray(payload?.data?.transactions)?payload.data.transactions:[];
        transactions.push(...batch);
        if(batch.length<100)break;
        const oldest=batch.reduce((min:number,tx:any)=>{const lt=Number(tx?.lt||tx?.transaction_id?.lt||0);return lt>0&&(min===0||lt<min)?lt:min},0);
        if(!oldest||String(oldest)===beforeLt)break;
        beforeLt=String(oldest);
      }
    }catch(error){errors++;items.push({telegram_id:String(user.telegram_id),username:user.telegram_username||null,status:'scan_error',detail:error instanceof Error?error.message:'TON history unavailable'});continue}
    const earliest=Math.max(Number(user.created_at||0),1795132800);
    let match:any=null;
    for(const tx of transactions){
      if(tx?.success!==true||tx?.aborted===true||Number(tx.utime||0)<earliest)continue;
      for(const output of (Array.isArray(tx.out_msgs)?tx.out_msgs:[])){
        const addr=(v:any)=>typeof v==='string'?v:(v&&typeof v.address==='string'?v.address:'');
        try{
          const sender=rawAddress(addr(output.source)||addr(tx.account)||wallet),destination=rawAddress(addr(output.destination));
          if(sender===wallet&&destination===expected&&output.bounced!==true&&BigInt(String(output.value||'0'))===50_000_000n){match=tx;break}
        }catch{}
      }
      if(match)break;
    }
    if(!match){notFound++;continue}
    const hash=String(match.hash||match.transaction_id?.hash||'').toLowerCase();
    if(!/^[0-9a-f]{64}$/.test(hash)){errors++;items.push({telegram_id:String(user.telegram_id),status:'invalid_hash'});continue}
    const rewardTokens=await getBoostRewardTokens(c,Number(match.utime||0)),reward=BigInt(rewardTokens)*UNIT,now=nowSec(),paymentId=crypto.randomUUID();
    const results=await c.env.DB.batch([
      c.env.DB.prepare("INSERT INTO ton_boost_payments(id,user_id,tx_hash,sender_raw,destination_raw,amount_nano,network,status,verified_at,created_at) SELECT ?,?,?,?,?,?,'-239','verified',?,? WHERE NOT EXISTS(SELECT 1 FROM ton_boost_payments WHERE tx_hash=?) AND NOT EXISTS(SELECT 1 FROM ton_boost_payments WHERE user_id=? AND status IN ('pending_manual','paid','verified')) AND EXISTS(SELECT 1 FROM pool_state WHERE id=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=?)").bind(paymentId,user.id,hash,wallet,expected,'50000000',now,now,hash,user.id,reward.toString()),
      c.env.DB.prepare("UPDATE pool_state SET distributed_raw=(CAST(distributed_raw AS NUMERIC)+?)::text WHERE id=1 AND changes()=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=? AND EXISTS(SELECT 1 FROM ton_boost_payments WHERE id=? AND status='verified')").bind(reward.toString(),reward.toString(),paymentId),
      c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'boost_task',?,?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM ton_boost_payments WHERE id=? AND status='verified') AND NOT EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?)").bind(crypto.randomUUID(),user.id,reward.toString(),paymentId,now,paymentId,paymentId),
      c.env.DB.prepare("INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT ?,?,?,'0' WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?) ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS NUMERIC)+CAST(EXCLUDED.available_raw AS NUMERIC))::text,total_earned_raw=(CAST(reward_balances.total_earned_raw AS NUMERIC)+CAST(EXCLUDED.total_earned_raw AS NUMERIC))::text").bind(user.id,reward.toString(),reward.toString(),paymentId),
      c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) SELECT ?,'mandatory_boost_admin_reconcile','boost_payment',?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?)").bind(crypto.randomUUID(),paymentId,'reward_ifzi=15000;tx='+hash,now,paymentId)
    ]);
    if(results.every((x:any)=>x?.meta?.changes===1)){
      credited++;
      items.push({telegram_id:user.telegram_id?String(user.telegram_id):null,username:user.telegram_username||null,wallet_raw:wallet,reward:String(rewardTokens),tx_hash:hash,status:'credited'});
      const bot=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
      if(bot&&user.telegram_id)try{await sendIfziTelegramMessage(bot,String(user.telegram_id),'✅ Your earlier 0.05 TON payment was found and verified. '+rewardTokens.toLocaleString('en-US')+' IFZI has now been credited automatically.',c.env.DB);}catch{}
    }else{
      const prior=await c.env.DB.prepare("SELECT id FROM ton_boost_payments WHERE tx_hash=? OR (user_id=? AND status IN ('verified','paid')) LIMIT 1").bind(hash,user.id).first();
      items.push({telegram_id:String(user.telegram_id),username:user.telegram_username||null,tx_hash:hash,status:prior?'already_registered':'credit_not_completed'});
    }
  }
  return c.json({ok:true,scanned,credited,not_found:notFound,errors,items});
});
app.get('/api/admin/boost-payments',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const rows=await c.env.DB.prepare("SELECT p.id,p.user_id,p.tx_hash,p.sender_raw,p.destination_raw,p.amount_nano,p.status,p.created_at,p.verified_at,p.payout_tx_hash,u.wallet_raw,u.telegram_id,u.telegram_username,u.telegram_first_name,u.telegram_last_name FROM ton_boost_payments p JOIN users u ON u.id=p.user_id WHERE p.status IN ('pending_manual','paid','verified') ORDER BY p.created_at DESC LIMIT 300").all();
  return c.json({items:(rows.results||[]).map((x:any)=>({...x,wallet_friendly:(()=>{try{return Address.parse(x.wallet_raw).toString({urlSafe:true,bounceable:true,testOnly:false})}catch{return x.wallet_raw}})()}))});
});
app.post('/api/admin/boost-payments/:id/paid',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const id=c.req.param('id'),body=await c.req.json().catch(()=>({})),hash=String(body.payoutTxHash||'').trim();
  if(hash.length<20||hash.length>160)return jsonError(c,'Enter the outgoing IFZI transaction hash from TON Explorer.');
  const result=await c.env.DB.prepare("UPDATE ton_boost_payments SET status='paid',payout_tx_hash=? WHERE id=? AND status='pending_manual'").bind(hash,id).run();
  if(result.meta.changes!==1)return jsonError(c,'Request not found or it has already been processed.',409);
  await c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) VALUES(?,'boost_payout_paid','boost_payment',?,?,?)").bind(crypto.randomUUID(),id,'outgoing_tx='+hash,nowSec()).run();
  return c.json({ok:true,status:'paid'});
});
app.get('/api/pool/status',async c=>{
  const pool=await c.env.DB.prepare('SELECT total_raw,distributed_raw,reserved_raw FROM pool_state WHERE id=1').first() as any;
  if(!pool)return jsonError(c,'Mining pool is not initialized',503);
  const total=BigInt(pool.total_raw),distributed=BigInt(pool.distributed_raw),reserved=BigInt(pool.reserved_raw);
  const remaining=total>distributed+reserved?total-distributed-reserved:0n;
  const percent=total>0n?Number(distributed*10000n/total)/100:0;
  return c.json({total:fmt(total),distributed:fmt(distributed),reserved:fmt(reserved),remaining:fmt(remaining),distributed_percent:percent,total_raw:total.toString(),distributed_raw:distributed.toString(),reserved_raw:reserved.toString(),remaining_raw:remaining.toString()});
});
app.post('/api/admin/telegram/sync-profiles',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const botToken=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
  if(!botToken)return jsonError(c,'Telegram bot token is not configured',503);
  const users=await c.env.DB.prepare("SELECT id,telegram_id FROM users WHERE telegram_id IS NOT NULL AND telegram_id<>'' ORDER BY created_at ASC LIMIT 1000").all() as any;
  let checked=0,updated=0,unavailable=0;const items:any[]=[];
  for(const user of (users.results||[]) as any[]){
    checked++;
    try{
      const response=await fetch('https://api.telegram.org/bot'+botToken+'/getChat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:String(user.telegram_id)}),signal:AbortSignal.timeout(9000)});
      const payload:any=await response.json();
      if(!response.ok||payload?.ok!==true||!payload?.result){unavailable++;items.push({telegram_id:String(user.telegram_id),status:'not_available'});continue}
      const profile=payload.result,clean=(value:any,max:number)=>typeof value==='string'?value.trim().replace(/[<>\u0000-\u001f]/g,'').slice(0,max)||null:null;
      const rawUsername=clean(profile.username,32),username=rawUsername&&/^[A-Za-z0-9_]{5,32}$/.test(rawUsername)?rawUsername:null;
      await c.env.DB.prepare('UPDATE users SET telegram_username=?,telegram_first_name=?,telegram_last_name=?,updated_at=? WHERE id=? AND telegram_id=?')
        .bind(username,clean(profile.first_name,64),clean(profile.last_name,64),nowSec(),user.id,String(user.telegram_id)).run();
      updated++;items.push({telegram_id:String(user.telegram_id),username:username?('@'+username):null,status:'updated'});
    }catch{unavailable++;items.push({telegram_id:String(user.telegram_id),status:'not_available'})}
  }
  return c.json({ok:true,checked,updated,unavailable,items});
});
app.post('/api/admin/wallets/backfill-friendly',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const users=await c.env.DB.prepare("SELECT id,wallet_raw FROM users WHERE wallet_raw IS NOT NULL AND wallet_raw<>'' AND (wallet_friendly IS NULL OR wallet_friendly='')").all() as any;
  const withdrawals=await c.env.DB.prepare("SELECT id,wallet_raw FROM withdrawals WHERE wallet_raw IS NOT NULL AND wallet_raw<>'' AND (wallet_friendly IS NULL OR wallet_friendly='')").all() as any;
  let usersUpdated=0,withdrawalsUpdated=0,invalid=0;
  for(const row of (users.results||[]) as any[]){try{const friendly=Address.parse(row.wallet_raw).toString({urlSafe:true,bounceable:true,testOnly:false});const r=await c.env.DB.prepare('UPDATE users SET wallet_friendly=? WHERE id=? AND (wallet_friendly IS NULL OR wallet_friendly=\'\')').bind(friendly,row.id).run();if(r.meta.changes===1)usersUpdated++}catch{invalid++}}
  for(const row of (withdrawals.results||[]) as any[]){try{const friendly=Address.parse(row.wallet_raw).toString({urlSafe:true,bounceable:true,testOnly:false});const r=await c.env.DB.prepare('UPDATE withdrawals SET wallet_friendly=? WHERE id=? AND (wallet_friendly IS NULL OR wallet_friendly=\'\')').bind(friendly,row.id).run();if(r.meta.changes===1)withdrawalsUpdated++}catch{invalid++}}
  return c.json({ok:true,users_updated:usersUpdated,withdrawals_updated:withdrawalsUpdated,invalid});
});
app.get('/api/admin/wallets/all',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const rows=await c.env.DB.prepare("SELECT u.id,u.wallet_raw,u.wallet_friendly,u.wallet_status,u.network,u.created_at,u.wallet_verified_at,u.telegram_id,u.telegram_username,u.telegram_first_name,u.telegram_last_name,COALESCE(rb.available_raw,'0') AS available_raw,COALESCE(rb.total_earned_raw,'0') AS total_earned_raw FROM users u LEFT JOIN reward_balances rb ON rb.user_id=u.id ORDER BY u.created_at ASC LIMIT 1000").all();
  return c.json({items:(rows.results||[]).map((x:any)=>({...x,wallet_friendly:x.wallet_friendly||Address.parse(x.wallet_raw).toString({urlSafe:true,bounceable:true,testOnly:false})})),total:(rows.results||[]).length});
});
app.get('/api/admin/wallets',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const rows=await c.env.DB.prepare("SELECT id,wallet_raw,wallet_status,network,created_at FROM users WHERE wallet_status IN ('pending','under_review') ORDER BY created_at ASC LIMIT 200").all();
  return c.json({items:rows.results||[]});
});
app.post('/api/admin/wallets/:id/approve',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const id=c.req.param('id');
  const r=await c.env.DB.prepare("UPDATE users SET wallet_status='approved',wallet_verified_at=?,updated_at=? WHERE id=? AND wallet_status IN ('pending','under_review')").bind(nowSec(),nowSec(),id).run();
  if(r.meta.changes!==1)return jsonError(c,'Wallet not found or not pending',409);
  await c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,created_at) VALUES(?,'wallet_approved','user',?,?)").bind(crypto.randomUUID(),id,nowSec()).run();
  return c.json({ok:true});
});

// Community tasks: user submissions are reviewed manually; rewards are server-calculated.
app.post('/api/tasks/submit',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  if(user.wallet_status!=='approved')return jsonError(c,'Wallet approval is required before task rewards.',403);
  const body=await c.req.json().catch(()=>({}));
  const key=body.taskKey;
  if(!['telegram','youtube','x'].includes(key))return jsonError(c,'Unsupported task');
  let proofUrl:string;try{const u=new URL(String(body.proofUrl||''));if(u.protocol!=='https:')throw 0;proofUrl=u.toString()}catch{return jsonError(c,'A valid HTTPS proof link is required');}
  const exists=await c.env.DB.prepare("SELECT id FROM task_submissions WHERE user_id=? AND task_key=? AND status IN ('pending','approved') LIMIT 1").bind(user.id,key).first();
  if(exists)return jsonError(c,'This task has already been submitted or approved.',409);
  const id=crypto.randomUUID();
  await c.env.DB.prepare("INSERT INTO task_submissions(id,user_id,task_key,proof_url,status,created_at) VALUES(?,?,?,?,'pending',?)").bind(id,user.id,key,proofUrl,nowSec()).run();
  return c.json({ok:true,id,status:'pending'});
});
// Telegram membership is checked server-side; the client cannot self-award points.
app.post('/api/tasks/telegram/status',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const botToken=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
  if(!botToken)return jsonError(c,'Telegram verification is not configured yet.',503);
  const body=await c.req.json().catch(()=>({}));
  let telegramId:string;
  try{telegramId=await validateTelegramInitData(String(body.telegramInitData||''),botToken)}
  catch(e){return jsonError(c,e instanceof Error?e.message:'Telegram identity verification failed',401)}
  const profile=await c.env.DB.prepare('SELECT telegram_id FROM users WHERE id=?').bind(user.id).first() as any;
  if(profile?.telegram_id&&String(profile.telegram_id)!==telegramId)return jsonError(c,'This Telegram ID does not match the currently connected IFZI account.',409);
  const owner=await c.env.DB.prepare('SELECT id FROM users WHERE telegram_id=? LIMIT 1').bind(telegramId).first() as any;
  if(owner&&owner.id!==user.id)return jsonError(c,'This Telegram ID is linked to a different TON wallet account. Switch to that exact wallet/account pair; task status was not shared.',409);
  // Both required Telegram channels use task_key='telegram'. Do not collapse them by task_key:
  // completion must be restored independently for each exact channel and Telegram identity.
  const rows=await c.env.DB.prepare("SELECT task_key,status,proof_url FROM task_submissions WHERE user_id=? AND task_key='telegram' AND status IN ('pending','approved') ORDER BY created_at DESC").bind(user.id).all();
  const completed={telegram:false,telegram_ifzi_token:false};
  for(const row of (rows.results||[]) as any[]){
    if(row.status!=='approved')continue;
    try{
      const proof=new URL(String(row.proof_url||''));
      if(proof.searchParams.get('telegram_id')!==telegramId)continue;
      const path=proof.pathname.replace(/\/+$/,'').toLowerCase();
      if(path==='/fahwaofficial')completed.telegram=true;
      if(path==='/ifzi_token'&&proof.searchParams.get('channel')==='ifzi')completed.telegram_ifzi_token=true;
    }catch{}
  }
  // Restore YouTube/X one-time task state from the server on every visit.
  // Pending tasks retain their server timestamp so the client cannot restart
  // the 30-second wait by refreshing or switching screens.
  const socialRows=await c.env.DB.prepare("SELECT task_key,status,created_at FROM task_submissions WHERE user_id=? AND task_key IN ('youtube','x') AND status IN ('pending','approved') ORDER BY created_at DESC").bind(user.id).all();
  const social:any={youtube:{status:'not_started',remaining_seconds:0},x:{status:'not_started',remaining_seconds:0}};
  for(const row of socialRows.results||[]){
    const key=String(row.task_key||'');
    if(!['youtube','x'].includes(key)||social[key].status!=='not_started')continue;
    const status=String(row.status||'');
    social[key]={status,remaining_seconds:status==='pending'?Math.max(0,30-(nowSec()-Number(row.created_at||nowSec()))):0};
  }
  return c.json({ok:true,completed,social});
});
app.post('/api/tasks/telegram/verify',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  // Telegram task points are credited to the internal IFZI balance; wallet approval is only needed for withdrawals.
  const botToken=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
  if(!botToken)return jsonError(c,'Telegram verification is not configured yet.',503);
  const body=await c.req.json().catch(()=>({}));
  const taskKey=String(body.taskKey||'telegram');
  const taskConfig:Record<string,{channel:string;proof:string;storageKey:'telegram';reward:number}> = {
    telegram:{channel:'@fahwaofficial',proof:'https://t.me/fahwaofficial',storageKey:'telegram',reward:1000},
    telegram_ifzi_token:{channel:'@IFZI_Token',proof:'https://t.me/IFZI_Token?channel=ifzi',storageKey:'telegram',reward:1000},
    telegram_reza_hlp1:{channel:'@reza_hlp1',proof:'https://t.me/reza_hlp1?channel=reza_hlp1',storageKey:'telegram',reward:500}
  };
  const task=taskConfig[taskKey];
  if(!task)return jsonError(c,'Unsupported Telegram channel task.');
  let telegramId:string;
  const rawInitData=String(body.telegramInitData||'');
  try{telegramId=await validateTelegramInitData(rawInitData,botToken)}
  catch(e){
    // Safe diagnostics only: never expose initData, its hash/signature, or the bot token.
    const params=new URLSearchParams(rawInitData);
    let botIdentity:any={verified:false,username:null,id:null,api_http_status:null,api_error_code:null,api_error:null};
    try{
      const identityResponse=await fetch('https://api.telegram.org/bot'+botToken+'/getMe',{signal:AbortSignal.timeout(8000)});
      botIdentity.api_http_status=identityResponse.status;
      const identityData=await identityResponse.json().catch(()=>({}));
      if(identityResponse.ok&&identityData?.ok===true){
        botIdentity={verified:true,username:String(identityData.result?.username||''),id:String(identityData.result?.id||''),api_http_status:identityResponse.status,api_error_code:null,api_error:null};
      }else{
        botIdentity.api_error_code=Number(identityData?.error_code)||null;
        botIdentity.api_error=String(identityData?.description||'Telegram getMe rejected the configured bot token').slice(0,180);
      }
    }catch(err){
      botIdentity.api_error=String(err instanceof Error?err.message:'Telegram API request failed').slice(0,180);
    }
    return c.json({
      error:e instanceof Error?e.message:'Telegram identity verification failed',
      diagnostics:{
        bot_identity_verified:botIdentity.verified,
        bot_username:botIdentity.username,
        bot_id:botIdentity.id,
        telegram_api_http_status:botIdentity.api_http_status,
        telegram_api_error_code:botIdentity.api_error_code,
        telegram_api_error:botIdentity.api_error,
        init_data_length:rawInitData.length,
        has_hash:params.has('hash'),
        has_signature:params.has('signature'),
        has_auth_date:params.has('auth_date'),
        has_user:params.has('user')
      }
    },401);
  }
  const profile=await c.env.DB.prepare('SELECT telegram_id FROM users WHERE id=?').bind(user.id).first() as any;
  if(profile?.telegram_id&&String(profile.telegram_id)!==telegramId)return jsonError(c,'This Telegram ID does not match the currently connected IFZI account. No task reward was credited.',409);
  const identityOwner=await c.env.DB.prepare('SELECT id FROM users WHERE telegram_id=? LIMIT 1').bind(telegramId).first() as any;
  if(identityOwner&&identityOwner.id!==user.id)return jsonError(c,'This Telegram ID is already paired with another TON wallet account. Switch to the matching account; no points were moved or credited.',409);
  const rewardUserId=user.id;
  const taskProof=task.proof+(task.proof.includes('?')?'&':'?')+'telegram_id='+encodeURIComponent(telegramId);
  let memberData:any;
  try{
    const memberResponse=await fetch('https://api.telegram.org/bot'+botToken+'/getChatMember?chat_id='+encodeURIComponent(task.channel)+'&user_id='+encodeURIComponent(telegramId),{signal:AbortSignal.timeout(8000)});
    memberData=await memberResponse.json();
    if(!memberResponse.ok||memberData?.ok!==true)throw new Error(memberData?.description||'Telegram membership lookup failed');
  }catch(e){return jsonError(c,'Telegram could not verify membership in '+task.channel+'. Confirm @ifzi_bot is an administrator in that channel and try again. '+(e instanceof Error?e.message:''),503)}
  const member=memberData.result||{};
  const joined=['creator','administrator','member'].includes(String(member.status))||(member.status==='restricted'&&member.is_member===true);
  if(!joined)return jsonError(c,'Join '+task.channel+' first, then return here and verify again.',403);
  try{await ensureTelegramWebhook(botToken)}catch(e){console.error('IFZI Telegram webhook setup failed:',e instanceof Error?e.message:e)}
  // This marker makes each Telegram identity eligible once per channel even if
  // the same Telegram account is opened with a different TON wallet later.
  let existing=await c.env.DB.prepare("SELECT id,status,user_id FROM task_submissions WHERE user_id=? AND task_key=? AND proof_url=? AND status IN ('pending','approved') ORDER BY created_at DESC LIMIT 1").bind(user.id,task.storageKey,taskProof).first() as any;
  if(!existing&&!profile?.telegram_id){
    // Attach the Telegram ID only for a first-time task identity. Never rewrite
    // an existing user's referral code or duplicate an already-used identity.
    const codeOwner=await c.env.DB.prepare('SELECT id FROM users WHERE referral_code=? AND id<>?').bind(telegramId,user.id).first() as any;
    if(!codeOwner)await c.env.DB.prepare('UPDATE users SET telegram_id=?,referral_code=?,updated_at=? WHERE id=? AND telegram_id IS NULL').bind(telegramId,telegramId,nowSec(),user.id).run();
  }
  if(existing?.status==='approved'){
    // A previous deployment could mark a task approved before its reward ledger was committed.
    // If the ledger is absent, reopen only that orphaned task and let the normal atomic payout run.
    const credited=await c.env.DB.prepare("SELECT id FROM pool_ledger WHERE event_type='task_reward' AND user_id=? AND reference_id=? LIMIT 1").bind(rewardUserId,String(existing.id)).first() as any;
    if(!credited){
      await c.env.DB.prepare("UPDATE task_submissions SET status='pending',reviewed_at=NULL,reviewed_by=NULL WHERE id=? AND user_id=? AND status='approved' AND NOT EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='task_reward' AND user_id=? AND reference_id=?)").bind(existing.id,rewardUserId,rewardUserId,String(existing.id)).run();
      existing.status='pending';
    }else{
      const balance=await c.env.DB.prepare('SELECT user_id FROM reward_balances WHERE user_id=?').bind(rewardUserId).first() as any;
      if(!balance){
        const total=await c.env.DB.prepare("SELECT COALESCE(SUM(CAST(amount_raw AS BIGINT)),0)::text AS amount FROM pool_ledger WHERE event_type='task_reward' AND user_id=?").bind(rewardUserId).first() as any;
        const recovered=String(total?.amount||'0');
        await c.env.DB.prepare("INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) VALUES(?,?,?,'0') ON CONFLICT(user_id) DO NOTHING").bind(rewardUserId,recovered,recovered).run();
      }
      return c.json({ok:true,already:true,reward:'0',credited_to_linked_wallet:rewardUserId!==user.id,message:'Membership already verified and the reward is already recorded.'});
    }
  }
  const now=nowSec();
  if(!existing){
    const taskId=crypto.randomUUID();
    const inserted=await c.env.DB.prepare("INSERT OR IGNORE INTO task_submissions(id,user_id,task_key,proof_url,status,created_at) VALUES(?,?,?,?,'pending',?)").bind(taskId,rewardUserId,task.storageKey,taskProof,now).run();
    if(inserted.meta.changes!==1)existing=await c.env.DB.prepare("SELECT id,status,user_id FROM task_submissions WHERE user_id=? AND task_key=? AND proof_url=? AND status IN ('pending','approved') ORDER BY created_at DESC LIMIT 1").bind(rewardUserId,task.storageKey,taskProof).first() as any;
    else existing={id:taskId,status:'pending'};
  }
  if(existing?.status==='approved')return c.json({ok:true,already:true,reward:'0',credited_to_linked_wallet:rewardUserId!==user.id,message:'Telegram membership is already verified in '+task.channel+'.'});
  if(!existing?.id)return jsonError(c,'Could not create or load this Telegram task. Please retry.',409);
  const taskId=String(existing.id);
  const amount=BigInt(task.reward)*UNIT;
  const results=await c.env.DB.batch([
    c.env.DB.prepare("UPDATE pool_state SET distributed_raw=CAST(distributed_raw AS INTEGER)+? WHERE id=1 AND CAST(total_raw AS INTEGER)-CAST(distributed_raw AS INTEGER)-CAST(reserved_raw AS INTEGER)>=? AND EXISTS(SELECT 1 FROM task_submissions WHERE id=? AND status='pending')").bind(amount.toString(),amount.toString(),taskId),
    c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'task_reward',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),rewardUserId,amount.toString(),taskId,now),
    c.env.DB.prepare("UPDATE task_submissions SET status='approved',reviewed_at=?,reviewed_by='telegram_bot' WHERE id=? AND status='pending' AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='task_reward' AND reference_id=?)").bind(now,taskId,taskId),
    c.env.DB.prepare("INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT ?,? ,?,'0' WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='task_reward' AND reference_id=?) ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS BIGINT)+CAST(EXCLUDED.available_raw AS BIGINT))::text,total_earned_raw=(CAST(reward_balances.total_earned_raw AS BIGINT)+CAST(EXCLUDED.total_earned_raw AS BIGINT))::text").bind(rewardUserId,amount.toString(),amount.toString(),taskId)
  ]);
  if(results[0]?.meta?.changes!==1||results[1]?.meta?.changes!==1||results[2]?.meta?.changes!==1||results[3]?.meta?.changes!==1)return jsonError(c,'Task reward could not be allocated. Please retry later.',409);
  await c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) VALUES(?,'telegram_task_auto_approved','task',?,?,?)").bind(crypto.randomUUID(),taskId,'telegram_id='+telegramId+'; reward_user_id='+rewardUserId,now).run();
  return c.json({ok:true,already:false,reward:fmt(amount),credited_to_linked_wallet:rewardUserId!==user.id,message:'Membership in '+task.channel+' verified. IFZI reward credited.'});
});
// YouTube/X social tasks: open the official profile, wait 30 seconds, then claim once.
// This is intentionally a timed honor-system task; no Google/X OAuth or follow check is performed.
const socialTaskConfig:Record<string,{proof:string;label:string;waitSeconds?:number;reward?:string}> = {
 youtube:{proof:'youtube-watch:IY2LyouCsy4',label:'ForsatMahdod audio',waitSeconds:15,reward:'1000'}
};
// YouTube is intentionally reviewed by an admin. A submitted channel ID/handle
// is evidence for review, never an automatic subscription claim.
app.post('/api/tasks/youtube/submit',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const body=await c.req.json().catch(()=>({}));
  const submitted=String(body.account||'').trim().replace(/^@/,'');
  if(!/^(UC[A-Za-z0-9_-]{20,}|[A-Za-z0-9._-]{3,30})$/.test(submitted))return jsonError(c,'Enter a valid YouTube channel ID (UC...) or channel handle.');
  const proof=submitted.startsWith('UC')?'https://www.youtube.com/channel/'+submitted:'https://www.youtube.com/@'+submitted;
  const existing=await c.env.DB.prepare("SELECT id,status FROM task_submissions WHERE user_id=? AND task_key='youtube' AND status IN ('pending','approved') ORDER BY created_at DESC LIMIT 1").bind(user.id).first() as any;
  if(existing?.status==='approved')return c.json({ok:true,status:'approved',already:true,message:'YouTube task already approved.'});
  if(existing?.status==='pending')return c.json({ok:true,status:'pending',already:true,message:'Your YouTube channel is already waiting for admin review.'});
  const id=crypto.randomUUID();
  await c.env.DB.prepare("INSERT INTO task_submissions(id,user_id,task_key,proof_url,status,created_at) VALUES(?,?,'youtube',?,'pending',?)").bind(id,user.id,proof,nowSec()).run();
  return c.json({ok:true,status:'pending',message:'Submitted. The IFZI team reviews YouTube tasks daily and normally within 24 hours.'});
});
app.get('/api/tasks/social/status',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
 const key=String(c.req.query('taskKey')||'youtube'),task=socialTaskConfig[key];
 if(!task)return jsonError(c,'Unsupported social task.');
 const row=await c.env.DB.prepare("SELECT status,created_at FROM task_submissions WHERE user_id=? AND task_key=? AND proof_url=? ORDER BY created_at DESC LIMIT 1").bind(user.id,key,task.proof).first() as any;
 return c.json({completed:row?.status==='approved',pending:row?.status==='pending',status:row?.status||'not_started'});
});
app.post('/api/tasks/social/start',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const body=await c.req.json().catch(()=>({}));
  const key=String(body.taskKey||'');
  const task=socialTaskConfig[key];
  if(!task)return jsonError(c,'Unsupported social task.');
  const existing=await c.env.DB.prepare("SELECT id,status,created_at FROM task_submissions WHERE user_id=? AND task_key=? AND proof_url=? AND status IN ('pending','approved') ORDER BY created_at DESC LIMIT 1").bind(user.id,key,task.proof).first() as any;
  if(existing?.status==='approved')return c.json({ok:true,already:true,completed:true,wait_seconds:0});
  if(existing?.id){
    const elapsed=Math.max(0,nowSec()-Number(existing.created_at||nowSec()));
    return c.json({ok:true,already:false,completed:false,wait_seconds:Math.max(0,(task.waitSeconds||30)-elapsed)});
  }
  const id=crypto.randomUUID();
  await c.env.DB.prepare("INSERT INTO task_submissions(id,user_id,task_key,proof_url,status,created_at) VALUES(?,?,?,?,'pending',?)").bind(id,user.id,key,task.proof,nowSec()).run();
  return c.json({ok:true,already:false,completed:false,wait_seconds:task.waitSeconds||30});
});
app.post('/api/tasks/social/claim',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const body=await c.req.json().catch(()=>({}));
  const key=String(body.taskKey||'');
  const task=socialTaskConfig[key];
  if(!task)return jsonError(c,'Unsupported social task.');
  const existing=await c.env.DB.prepare("SELECT id,status,created_at FROM task_submissions WHERE user_id=? AND task_key=? AND proof_url=? AND status IN ('pending','approved') ORDER BY created_at DESC LIMIT 1").bind(user.id,key,task.proof).first() as any;
  if(!existing?.id)return jsonError(c,'First open the official '+task.label+' page, then return here.',409);
  if(existing.status==='approved')return c.json({ok:true,already:true,reward:'0',completed:true});
  const waitSeconds=task.waitSeconds||30;
  const wait=Math.max(0,waitSeconds-(nowSec()-Number(existing.created_at||nowSec())));
  if(wait>0)return c.json({error:'Please wait '+wait+' more seconds before claiming.',wait_seconds:wait},429);
  const amount=parseAmount(task.reward||c.env.TASK_REWARD_IFZI||'1000');
  if(amount<=0n)return jsonError(c,'Social task reward is not configured.',503);
  const now=nowSec(),taskId=String(existing.id);
  const results=await c.env.DB.batch([
    c.env.DB.prepare("UPDATE pool_state SET distributed_raw=CAST(distributed_raw AS INTEGER)+? WHERE id=1 AND CAST(total_raw AS INTEGER)-CAST(distributed_raw AS INTEGER)-CAST(reserved_raw AS INTEGER)>=? AND EXISTS(SELECT 1 FROM task_submissions WHERE id=? AND user_id=? AND status='pending' AND created_at<=?)").bind(amount.toString(),amount.toString(),taskId,user.id,now-waitSeconds),
    c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'task_reward',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),user.id,amount.toString(),taskId,now),
    c.env.DB.prepare("UPDATE task_submissions SET status='approved',reviewed_at=?,reviewed_by='timed_social_task' WHERE id=? AND user_id=? AND status='pending' AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='task_reward' AND reference_id=? AND user_id=?)").bind(now,taskId,user.id,taskId,user.id),
    c.env.DB.prepare("INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT ?,?,?,'0' WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='task_reward' AND reference_id=? AND user_id=?) ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS BIGINT)+CAST(EXCLUDED.available_raw AS BIGINT))::text,total_earned_raw=(CAST(reward_balances.total_earned_raw AS BIGINT)+CAST(EXCLUDED.total_earned_raw AS BIGINT))::text").bind(user.id,amount.toString(),amount.toString(),taskId,user.id)
  ]);
  if(results[0]?.meta?.changes!==1||results[1]?.meta?.changes!==1||results[2]?.meta?.changes!==1||results[3]?.meta?.changes!==1)return jsonError(c,'Social task reward could not be allocated. Check the pool balance and retry.',409);
  await c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) VALUES(?,'social_task_auto_approved','task',?,?,?)").bind(crypto.randomUUID(),taskId,'task='+key+'; reward_user_id='+user.id,now).run();
  return c.json({ok:true,already:false,completed:true,reward:fmt(amount)});
});
app.post('/api/telegram/webhook',async c=>{
  const botToken=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');if(!botToken)return c.text('Bot not configured',503);
  const expected=await telegramWebhookSecret(botToken),provided=c.req.header('X-Telegram-Bot-Api-Secret-Token')||'';
  if(provided!==expected)return c.text('Unauthorized',401);
  const update=await c.req.json().catch(()=>({}));
  const message=update?.message,from=message?.from,chat=message?.chat;
  const commandText=String(message?.text||'').trim();
  if(!from?.id||!chat?.id||!/^\/(start|invite|id)(?:@ifzi_bot)?(?:\s|$)/i.test(commandText))return c.json({ok:true});
  const telegramId=String(from.id),chatId=String(chat.id);
  const telegramUsername=String(from.username||'').replace(/^@/,'').slice(0,32)||null;
  const telegramFirstName=String(from.first_name||'').slice(0,64)||null;
  const telegramLastName=String(from.last_name||'').slice(0,64)||null;
  await c.env.DB.prepare('UPDATE users SET telegram_username=?,telegram_first_name=?,telegram_last_name=?,updated_at=? WHERE telegram_id=?').bind(telegramUsername,telegramFirstName,telegramLastName,nowSec(),telegramId).run();
  const command=commandText.match(/^\/(start|invite|id)(?:@ifzi_bot)?(?:\s+([A-Za-z0-9_-]+))?/i);
  const commandName=String(command?.[1]||'start').toLowerCase();
  const incomingPayload=command?.[2]||'';
  const invitedBy=/^ref_([0-9]{5,20})$/.exec(incomingPayload)?.[1]||null;
  const campaignId=/^campaign_([A-Za-z0-9_-]{1,100})$/.exec(incomingPayload)?.[1]||null;
  // The approved English welcome is sent once per Telegram account. Campaign
  // and referral deep links still open their target on later visits.
  let welcomeClaimed=false;
  if(commandName==='start'){
    const claimed=await c.env.DB.prepare("INSERT INTO telegram_bot_events(telegram_id,event_key,chat_id,created_at) VALUES(?,'start_welcome',?,?) ON CONFLICT(telegram_id,event_key) DO NOTHING").bind(telegramId,chatId,nowSec()).run();
    welcomeClaimed=Number(claimed?.meta?.changes||0)===1;
    if(!welcomeClaimed&&!invitedBy&&!campaignId)return c.json({ok:true,already_sent:true});
  }
  const appLink=campaignId
    ?'https://t.me/ifzi_bot?startapp=campaign_'+encodeURIComponent(campaignId)
    :invitedBy
      ?'https://t.me/ifzi_bot?startapp=ref_'+encodeURIComponent(invitedBy)
      :'https://t.me/ifzi_bot?startapp';
  const personalLink='https://t.me/ifzi_bot?start=ref_'+encodeURIComponent(telegramId);
  // Keep the existing approved English bot copy. Never translate it from Telegram language_code.
  const reply=campaignId
    ?'You have been invited to an IFZI community campaign. Tap below to open the campaign and view its reward.'
    :invitedBy
      ?'Your invitation was received. Tap below to open IFZI and complete referral registration.\nInviter code: <code>'+invitedBy+'</code>'
      :'Your numeric IFZI referral code:\n<code>'+telegramId+'</code>\n\nYour personal invitation link:\n'+personalLink;
  const localizedReply=await localizeIfziTelegramMessage(c.env.DB,telegramId,reply);
  const localizedOpen=await localizeIfziTelegramMessage(c.env.DB,telegramId,'Open IFZI');
  const payload={chat_id:chatId,text:localizedReply,parse_mode:'HTML',disable_web_page_preview:true,reply_markup:{inline_keyboard:[[{text:localizedOpen,url:appLink}]]}};
  const response=await fetch('https://api.telegram.org/bot'+botToken+'/sendMessage',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(8000)});
  const result=await response.json().catch(()=>({}));
  if(!response.ok||result?.ok!==true){
    console.error('IFZI bot sendMessage failed',result?.description||response.status);
    if(welcomeClaimed)await c.env.DB.prepare("DELETE FROM telegram_bot_events WHERE telegram_id=? AND event_key='start_welcome'").bind(telegramId).run();
  }
  return c.json({ok:true});
});

// Paid community advertising: each 10 TON payment activates one 30-day listing.
// The wallet signs the payment; this API verifies the signed message against TON Mainnet.

/* IFZI MISSION MARKETPLACE. Advertiser-funded only; never draws from mining pool. */
app.get('/api/marketplace/campaigns',async c=>{
 const now=nowSec();
 // Expire unfinished campaigns after 24 hours and return their unused IFZI budget exactly once.
 await c.env.DB.prepare(`
  WITH stale AS (SELECT id,remaining_raw FROM mission_campaigns WHERE status='active' AND created_at+86400<=? FOR UPDATE),
  expired AS (UPDATE mission_campaigns m SET status='expired',remaining_raw='0',updated_at=? FROM stale s WHERE m.id=s.id RETURNING m.id,m.advertiser_user_id,CAST(s.remaining_raw AS BIGINT)::text AS refund_raw),
  ledger AS (INSERT INTO mission_budget_ledger(id,campaign_id,advertiser_user_id,event_type,amount_raw,reference_id,created_at) SELECT gen_random_uuid()::text,id,advertiser_user_id,'refund',refund_raw,'expiry:'||id,? FROM expired WHERE CAST(refund_raw AS BIGINT)>0 RETURNING advertiser_user_id,amount_raw)
  INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT advertiser_user_id,amount_raw,'0','0' FROM ledger
  ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS BIGINT)+CAST(EXCLUDED.available_raw AS BIGINT))::text
 `).bind(now,now,now).run();
 const rows=await c.env.DB.prepare("SELECT m.id,m.title,m.description,m.task_type,m.target_url,m.image_url,m.reward_raw,m.total_budget_raw,m.remaining_raw,m.max_completions,m.completed_count,m.created_at,m.expires_at,m.verification_mode,m.invite_code,u.telegram_username AS advertiser_username FROM mission_campaigns m JOIN users u ON u.id=m.advertiser_user_id WHERE m.status='active' AND m.task_type='telegram' AND m.verification_mode='telegram_auto' AND m.created_at+86400>? AND CAST(m.remaining_raw AS BIGINT)>0 ORDER BY m.created_at DESC LIMIT 100").bind(now).all();
 return c.json({items:(rows.results||[]).map((x:any)=>({...x,reward:fmt(x.reward_raw),remaining:fmt(x.remaining_raw),budget:fmt(x.total_budget_raw),slots_left:Math.max(0,Number(x.max_completions)-Number(x.completed_count))}))});
});

/* Advertiser-owned review queue. Only the campaign owner can approve/reject manual submissions; admin review is read-only for payouts. */

/* Campaign owner can stop a campaign and reclaim its unused, still-reserved IFZI exactly once. */
app.post('/api/marketplace/mine/:id/refund',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
 const id=c.req.param('id'),now=nowSec();
 const q=[
 "WITH candidate AS (SELECT id,advertiser_user_id,remaining_raw FROM mission_campaigns WHERE id=? AND advertiser_user_id=? AND status IN ('active','expired','completed') AND CAST(remaining_raw AS BIGINT)>0 FOR UPDATE)",
 ", campaign_update AS (UPDATE mission_campaigns c SET status=CASE WHEN c.status='completed' THEN 'completed' ELSE 'cancelled' END,remaining_raw='0',updated_at=? FROM candidate x WHERE c.id=x.id RETURNING c.id,c.advertiser_user_id,CAST(x.remaining_raw AS BIGINT)::text AS refund_raw)",
 ", ledger AS (INSERT INTO mission_budget_ledger(id,campaign_id,advertiser_user_id,event_type,amount_raw,reference_id,created_at) SELECT ?,id,advertiser_user_id,'refund',refund_raw,'refund:'||id,? FROM campaign_update WHERE CAST(refund_raw AS BIGINT)>0 RETURNING advertiser_user_id,amount_raw)",
 "INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT advertiser_user_id,amount_raw,'0','0' FROM ledger ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS BIGINT)+CAST(EXCLUDED.available_raw AS BIGINT))::text RETURNING user_id"
 ].join(" ");
 const result=await c.env.DB.prepare(q).bind(id,user.id,now,crypto.randomUUID(),now).run();
 if(result.meta.changes!==1)return jsonError(c,'No refundable campaign balance was found; it may already have been returned.',409);
 return c.json({ok:true,message:'Unused campaign IFZI returned to your available balance.'});
});

app.get('/api/marketplace/mine/:id/submissions',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
 const campaign=await c.env.DB.prepare('SELECT id FROM mission_campaigns WHERE id=? AND advertiser_user_id=?').bind(c.req.param('id'),user.id).first();
 if(!campaign)return jsonError(c,'Campaign not found.',404);
 const rows=await c.env.DB.prepare("SELECT s.id,s.campaign_id,s.user_id,s.proof_url,s.proof_note,s.reward_raw,s.status,s.review_note,s.created_at,s.reviewed_at,u.telegram_id,u.telegram_username FROM mission_submissions s JOIN users u ON u.id=s.user_id WHERE s.campaign_id=? ORDER BY s.created_at DESC LIMIT 500").bind(c.req.param('id')).all();
 return c.json({items:(rows.results||[]).map((x:any)=>({...x,reward:fmt(x.reward_raw)}))});
});
app.post('/api/marketplace/mine/:id/submissions/:submissionId/:action',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
 const campaignId=c.req.param('id'),submissionId=c.req.param('submissionId'),action=c.req.param('action'),now=nowSec(),body=await c.req.json().catch(()=>({}));
 const campaign=await c.env.DB.prepare('SELECT id,verification_mode FROM mission_campaigns WHERE id=? AND advertiser_user_id=?').bind(campaignId,user.id).first() as any;
 if(!campaign)return jsonError(c,'Only the campaign owner can review its submissions.',403);
 if(campaign.verification_mode==='admin_review')return jsonError(c,'This campaign is reviewed by IFZI administrators within the 24-hour review window.',403);
 if(action==='reject'){
  const note=String(body.note||'Rejected by campaign owner').slice(0,500);
  const result=await c.env.DB.prepare("UPDATE mission_submissions SET status='rejected',review_note=?,reviewed_at=? WHERE id=? AND campaign_id=? AND status='pending'").bind(note,now,submissionId,campaignId).run();
  if(result.meta.changes!==1)return jsonError(c,'Submission already reviewed or not found.',409);
  return c.json({ok:true,status:'rejected'});
 }
 if(action!=='approve')return jsonError(c,'Unknown review action.');
 const note=String(body.note||'Approved by campaign owner').slice(0,500);
 const q=[
 "WITH candidate AS (SELECT s.id,s.campaign_id,s.user_id,s.reward_raw FROM mission_submissions s JOIN mission_campaigns c ON c.id=s.campaign_id WHERE s.id=? AND s.campaign_id=? AND c.advertiser_user_id=? AND s.status='pending' AND c.status='active' AND c.expires_at>? AND CAST(c.remaining_raw AS BIGINT)>=CAST(s.reward_raw AS BIGINT) FOR UPDATE OF s,c)",
 ", campaign_update AS (UPDATE mission_campaigns c SET remaining_raw=(CAST(c.remaining_raw AS BIGINT)-CAST(candidate.reward_raw AS BIGINT))::text,completed_count=c.completed_count+1,status=CASE WHEN CAST(c.remaining_raw AS BIGINT)-CAST(candidate.reward_raw AS BIGINT)<=0 OR c.completed_count+1>=c.max_completions THEN 'completed' ELSE 'active' END,updated_at=? FROM candidate WHERE c.id=candidate.campaign_id RETURNING c.id)",
 ", submission_update AS (UPDATE mission_submissions s SET status='approved',review_note=?,reviewed_at=? FROM candidate,campaign_update WHERE s.id=candidate.id AND s.status='pending' RETURNING s.id,s.campaign_id,s.user_id,s.reward_raw)",
 ", ledger AS (INSERT INTO mission_budget_ledger(id,campaign_id,advertiser_user_id,user_id,event_type,amount_raw,reference_id,created_at) SELECT ?,su.campaign_id,mc.advertiser_user_id,su.user_id,'payout',su.reward_raw,su.id,? FROM submission_update su JOIN mission_campaigns mc ON mc.id=su.campaign_id RETURNING user_id,amount_raw)",
 "INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT user_id,amount_raw,amount_raw,'0' FROM ledger ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS BIGINT)+CAST(EXCLUDED.available_raw AS BIGINT))::text,total_earned_raw=(CAST(reward_balances.total_earned_raw AS BIGINT)+CAST(EXCLUDED.total_earned_raw AS BIGINT))::text RETURNING user_id"
 ].join(" ");
 const result=await c.env.DB.prepare(q).bind(submissionId,campaignId,user.id,now,now,note,now,crypto.randomUUID(),now).run();
 if(result.meta.changes!==1)return jsonError(c,'Reward was not issued; the proof may already be reviewed or the campaign budget is exhausted.',409);
 return c.json({ok:true,status:'approved',message:'IFZI reward credited from this campaign budget.'});
});
/* Telegram membership is checked by the IFZI bot, which must be an admin of the campaign target. */
app.post('/api/marketplace/campaigns/:id/verify-telegram',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
 const botToken=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');if(!botToken)return jsonError(c,'Telegram auto-verification is unavailable.',503);
 const campaign=await c.env.DB.prepare("SELECT id,advertiser_user_id,task_type,verification_mode,telegram_chat_id,reward_raw,remaining_raw,status,expires_at FROM mission_campaigns WHERE id=?").bind(c.req.param('id')).first() as any;
 if(!campaign||campaign.task_type!=='telegram'||campaign.verification_mode!=='telegram_auto')return jsonError(c,'This campaign does not support automatic Telegram verification.',400);
 if(campaign.advertiser_user_id===user.id)return jsonError(c,'Campaign owners cannot earn from their own campaign.',403);
 if(!user.telegram_id)return jsonError(c,'Verified Telegram identity is required.',401);
 if(campaign.status!=='active'||Number(campaign.expires_at||0)<=nowSec()||BigInt(campaign.remaining_raw||'0')<BigInt(campaign.reward_raw||'0'))return jsonError(c,'Campaign is no longer available.',409);
 const chat=encodeURIComponent(String(campaign.telegram_chat_id||''));
 const response=await fetch('https://api.telegram.org/bot'+botToken+'/getChatMember?chat_id='+chat+'&user_id='+encodeURIComponent(String(user.telegram_id)),{signal:AbortSignal.timeout(9000)});
 const data=await response.json().catch(()=>({}));
 if(!response.ok||data?.ok!==true)return jsonError(c,'Telegram could not verify membership. The campaign bot may have lost admin access.',503);
 const member=data.result||{},joined=['creator','administrator','member'].includes(String(member.status))||(member.status==='restricted'&&member.is_member===true);
 if(!joined)return jsonError(c,'Join the Telegram channel/group first, then verify again.',403);
 const now=nowSec(),submissionId=crypto.randomUUID();
 const q=[
 "WITH campaign_lock AS (SELECT id,reward_raw,remaining_raw FROM mission_campaigns WHERE id=? AND status='active' AND expires_at>? AND CAST(remaining_raw AS BIGINT)>=CAST(reward_raw AS BIGINT) FOR UPDATE)",
 ", inserted AS (INSERT INTO mission_submissions(id,campaign_id,user_id,proof_url,proof_note,reward_raw,status,review_note,created_at,reviewed_at) SELECT ?,id,?,'telegram://verified','Membership verified by IFZI bot',reward_raw,'approved','Automatic Telegram membership verification',?,? FROM campaign_lock ON CONFLICT(campaign_id,user_id) DO NOTHING RETURNING campaign_id,user_id,reward_raw)",
 ", campaign_update AS (UPDATE mission_campaigns c SET remaining_raw=(CAST(c.remaining_raw AS BIGINT)-CAST(i.reward_raw AS BIGINT))::text,completed_count=c.completed_count+1,status=CASE WHEN CAST(c.remaining_raw AS BIGINT)-CAST(i.reward_raw AS BIGINT)<=0 OR c.completed_count+1>=c.max_completions THEN 'completed' ELSE 'active' END,updated_at=? FROM inserted i WHERE c.id=i.campaign_id RETURNING c.id)",
 ", ledger AS (INSERT INTO mission_budget_ledger(id,campaign_id,advertiser_user_id,user_id,event_type,amount_raw,reference_id,created_at) SELECT ?,i.campaign_id,mc.advertiser_user_id,i.user_id,'payout',i.reward_raw,'telegram:'||i.campaign_id||':'||i.user_id,? FROM inserted i JOIN mission_campaigns mc ON mc.id=i.campaign_id RETURNING user_id,amount_raw)",
 "INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT user_id,amount_raw,amount_raw,'0' FROM ledger ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS BIGINT)+CAST(EXCLUDED.available_raw AS BIGINT))::text,total_earned_raw=(CAST(reward_balances.total_earned_raw AS BIGINT)+CAST(EXCLUDED.total_earned_raw AS BIGINT))::text RETURNING user_id"
 ].join(" ");
 const paid=await c.env.DB.prepare(q).bind(campaign.id,now,submissionId,user.id,now,now,now,crypto.randomUUID(),now).run();
 if(paid.meta.changes!==1)return jsonError(c,'This campaign was already claimed by this account or its budget has changed.',409);
 return c.json({ok:true,status:'approved',reward:fmt(campaign.reward_raw),message:'Membership verified. IFZI reward credited.'});
});

app.get('/api/marketplace/mine',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
 const campaigns=await c.env.DB.prepare("SELECT c.id,c.title,c.description,c.task_type,c.target_url,c.image_url,c.reward_raw,c.total_budget_raw,c.funded_raw,c.remaining_raw,c.max_completions,c.completed_count,c.status,c.funding_tx_hash,c.placement_order_id,c.placement_paid_at,c.created_at,c.expires_at,c.verification_mode,c.invite_code,(SELECT COUNT(*) FROM mission_submissions s WHERE s.campaign_id=c.id) AS participant_count,(SELECT COUNT(*) FROM mission_submissions s WHERE s.campaign_id=c.id AND s.status='pending') AS pending_count,(SELECT COUNT(*) FROM mission_submissions s WHERE s.campaign_id=c.id AND s.status='approved') AS approved_count,(SELECT COUNT(*) FROM mission_submissions s WHERE s.campaign_id=c.id AND s.status='rejected') AS rejected_count FROM mission_campaigns c WHERE c.advertiser_user_id=? ORDER BY c.created_at DESC LIMIT 100").bind(user.id).all();
 const submissions=await c.env.DB.prepare("SELECT s.id,s.campaign_id,s.proof_url,s.proof_note,s.reward_raw,s.status,s.review_note,s.created_at,s.reviewed_at,c.title AS campaign_title FROM mission_submissions s JOIN mission_campaigns c ON c.id=s.campaign_id WHERE s.user_id=? ORDER BY s.created_at DESC LIMIT 100").bind(user.id).all();
 return c.json({campaigns:(campaigns.results||[]).map((x:any)=>({...x,reward:fmt(x.reward_raw),budget:fmt(x.total_budget_raw),funded:fmt(x.funded_raw),remaining:fmt(x.remaining_raw)})),submissions:(submissions.results||[]).map((x:any)=>({...x,reward:fmt(x.reward_raw)}))});
});
app.post('/api/marketplace/images',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
 if(user.wallet_status!=='approved')return jsonError(c,'Wallet approval is required.',403);
 const body=await c.req.json().catch(()=>({}));
 const mime=String(body.mimeType||''),extensions:Record<string,string>={'image/jpeg':'jpg','image/png':'png','image/webp':'webp'};
 if(!extensions[mime])return jsonError(c,'Use a JPG, PNG or WebP image.',400);
 const encoded=String(body.dataBase64||'');
 if(!encoded||encoded.length>2800000)return jsonError(c,'Image must be 2 MB or smaller.',413);
 let binary:string;try{binary=atob(encoded)}catch{return jsonError(c,'Invalid image data.',400)}
 if(binary.length>2097152)return jsonError(c,'Image must be 2 MB or smaller.',413);
 const validImage=mime==='image/jpeg'?(binary.charCodeAt(0)===255&&binary.charCodeAt(1)===216&&binary.charCodeAt(2)===255):mime==='image/png'?(binary.charCodeAt(0)===137&&binary.slice(1,4)==='PNG'&&binary.charCodeAt(4)===13&&binary.charCodeAt(5)===10&&binary.charCodeAt(6)===26&&binary.charCodeAt(7)===10):(binary.slice(0,4)==='RIFF'&&binary.slice(8,12)==='WEBP');
 if(!validImage)return jsonError(c,'Image content does not match its file type.',400);
 const supabaseUrl=requiredEnv('SUPABASE_URL'),serviceKey=requiredEnv('SUPABASE_SERVICE_ROLE_KEY');
 if(!supabaseUrl||!serviceKey)return jsonError(c,'Image storage is not configured.',503);
 const storageBase=supabaseUrl.endsWith('/')?supabaseUrl.slice(0,-1):supabaseUrl;
 const objectPath=user.id+'/'+crypto.randomUUID()+'.'+extensions[mime];
 const upload=await fetch(storageBase+'/storage/v1/object/ifzi-campaign-images/'+objectPath,{
  method:'POST',headers:{Authorization:'Bearer '+serviceKey,apikey:serviceKey,'Content-Type':mime,'x-upsert':'false'},
  body:Uint8Array.from(binary,ch=>ch.charCodeAt(0))
 });
 if(!upload.ok){console.error('IFZI campaign image upload failed',upload.status,await upload.text().catch(()=>'no response'));return jsonError(c,'Image upload failed. Try a smaller JPG, PNG or WebP image.',502)}
 return c.json({ok:true,imageUrl:storageBase+'/storage/v1/object/public/ifzi-campaign-images/'+objectPath});
});

app.post('/api/marketplace/campaigns',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Connect your TON wallet first.',401);
 if(user.wallet_status!=='approved')return jsonError(c,'Wallet approval is required.',403);
 const body=await c.req.json().catch(()=>({}));
 const title=String(body.title||'').trim(),taskType=String(body.taskType||'telegram');
 const verificationMode='telegram_auto';
 const telegramChatId=String(body.telegramChatId||'').trim()||null;
 const customDescription=String(body.description||'').trim().slice(0,500);
 const description=customDescription||'Join '+String(telegramChatId||'the public Telegram channel or group')+' and verify membership automatically in IFZI.';
 if(taskType==='telegram'&&!telegramChatId)return jsonError(c,'Enter the public Telegram @username for the channel or group. Private invite links cannot be verified automatically.');
 if(taskType==='telegram'&&!/^@[A-Za-z0-9_]{5,32}$/.test(telegramChatId||''))return jsonError(c,'For automatic Telegram verification, enter a public @channel_or_group username.');
 if(taskType==='telegram'){
  const botToken=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');if(!botToken)return jsonError(c,'Telegram auto-verification is not configured.',503);
  const telegramApi=async(method:string,params:Record<string,string>)=>{
   try{
    const response=await fetch('https://api.telegram.org/bot'+botToken+'/'+method+'?'+new URLSearchParams(params),{signal:AbortSignal.timeout(9000)});
    const data=await response.json().catch(()=>({}));
    return {httpOk:response.ok,data};
   }catch(error){return {httpOk:false,data:{ok:false,description:error instanceof Error?error.message:'Telegram API request failed'}}}
  };
  const meCheck=await telegramApi('getMe',{});
  if(!meCheck.httpOk||meCheck.data?.ok!==true)return jsonError(c,'Telegram could not validate the configured @ifzi_bot token: '+String(meCheck.data?.description||'unknown Telegram API error').slice(0,180),503);
  const botCheck=await telegramApi('getChatMember',{chat_id:String(telegramChatId),user_id:String(meCheck.data.result.id)});
  const botStatus=String(botCheck.data?.result?.status||'unknown');
  if(!botCheck.httpOk||botCheck.data?.ok!==true)return jsonError(c,'Telegram could not read @ifzi_bot membership in '+telegramChatId+': '+String(botCheck.data?.description||'unknown Telegram API error').slice(0,180)+'. Confirm the bot is added to the public channel/group.',403);
  if(!['administrator','creator'].includes(botStatus))return jsonError(c,'@ifzi_bot is currently '+botStatus+' in '+telegramChatId+', not an administrator. Promote the bot to administrator, then retry.',403);
  const ownerCheck=await telegramApi('getChatMember',{chat_id:String(telegramChatId),user_id:String(user.telegram_id||'')});
  const ownerStatus=String(ownerCheck.data?.result?.status||'unknown');
  const creatorLabel=user.telegram_username?'@'+String(user.telegram_username).replace(/^@/,''):'this connected Telegram account';
  if(!ownerCheck.httpOk||ownerCheck.data?.ok!==true)return jsonError(c,'Telegram could not verify '+creatorLabel+' (ID '+String(user.telegram_id)+') in '+telegramChatId+': '+String(ownerCheck.data?.description||'unknown Telegram API error').slice(0,180)+'. Reopen IFZI with the Telegram account that manages this channel.',403);
  if(!['administrator','creator'].includes(ownerStatus))return jsonError(c,'The connected account '+creatorLabel+' (ID '+String(user.telegram_id)+') is '+ownerStatus+' in '+telegramChatId+', not an administrator. The campaign must be created while signed in to the Telegram account that is an administrator of this channel.',403);
  console.info('IFZI campaign admin verification passed',{chat:telegramChatId,botStatus,creatorTelegramId:user.telegram_id,creatorStatus:ownerStatus});
 }
 if(title.length<5||title.length>80)return jsonError(c,'Campaign title must be 5–80 characters.');
 if(taskType!=='telegram')return jsonError(c,'Only public Telegram channels and groups are supported for automatic campaigns.');
 const targetUrl='https://t.me/'+String(telegramChatId||'').replace(/^@/,'');
 let imageUrl:string|null=null;
 if(body.imageUrl){try{const u=new URL(String(body.imageUrl));if(u.protocol!=='https:'||!u.hostname||u.username||u.password||u.hostname==='localhost'||u.hostname.endsWith('.local'))throw 0;imageUrl=u.toString()}catch{return jsonError(c,'Campaign image must be a public HTTPS image URL.');}}
 let reward:bigint;try{reward=parseAmount(String(body.rewardPerUser||''))}catch{return jsonError(c,'Enter a valid IFZI reward per participant.');}
 const slots=Number(body.maxCompletions);
 if(reward<1000n*UNIT||reward>1_000_000n*UNIT)return jsonError(c,'Reward per user must be between 1,000 and 1,000,000 IFZI.');
 if(!Number.isSafeInteger(slots)||slots<100||slots>10000)return jsonError(c,'Campaign size must be between 100 and 10,000 participants.');
 const budget=reward*BigInt(slots);
 if(budget>100_000_000n*UNIT)return jsonError(c,'Campaign budget cannot exceed 100,000,000 IFZI.');
 const id=crypto.randomUUID(),inviteCode=crypto.randomUUID().replace(/-/g,'').slice(0,10).toUpperCase(),now=nowSec(),expires=now+DAY;
 const created=await c.env.DB.prepare(`
  WITH debit AS (
   UPDATE reward_balances
   SET available_raw=(CAST(available_raw AS BIGINT)-CAST(? AS BIGINT))::text
   WHERE user_id=? AND CAST(available_raw AS BIGINT)>=CAST(? AS BIGINT)
   RETURNING user_id
  ), campaign AS (
   INSERT INTO mission_campaigns(id,advertiser_user_id,advertiser_wallet_raw,title,description,task_type,target_url,image_url,reward_raw,total_budget_raw,funded_raw,remaining_raw,max_completions,completed_count,status,created_at,updated_at,expires_at,verification_mode,telegram_chat_id,invite_code)
   SELECT ?,?,?,?,?,?,?,?,?,?,?,?, ?,0,'active',?,?,?,?,?,? FROM debit
   RETURNING id
  ), ledger AS (
   INSERT INTO mission_budget_ledger(id,campaign_id,advertiser_user_id,event_type,amount_raw,reference_id,created_at)
   SELECT ?,campaign.id,?,'funding',?,'funding:'||campaign.id,? FROM campaign
   RETURNING campaign_id
  )
  SELECT id FROM campaign
 `).bind(budget.toString(),user.id,budget.toString(),id,user.id,user.wallet_raw,title,description,taskType,targetUrl,imageUrl,reward.toString(),budget.toString(),budget.toString(),budget.toString(),slots,now,now,expires,verificationMode,telegramChatId,inviteCode,crypto.randomUUID(),user.id,budget.toString(),now).first() as any;
 if(!created?.id)return jsonError(c,'Insufficient available IFZI balance. Your balance was not changed.',409);
 return c.json({ok:true,id:created.id,title,reward:fmt(reward),slots,budget:fmt(budget),budget_raw:budget.toString(),status:'active',verification_mode:verificationMode,invite_code:inviteCode,expires_at:expires,image_url:imageUrl,share_url:'https://fahwaofficial.github.io/IFZI.html?campaign='+encodeURIComponent(inviteCode||id)});
});

app.post('/api/marketplace/campaigns/:id/placement-order',async c=>jsonError(c,'TON placement fees are no longer used. Create a new IFZI-funded campaign.',410));
app.post('/api/marketplace/campaigns/:id/funding-proof',async c=>jsonError(c,'External TON funding is no longer used. Create a new IFZI-funded campaign.',410));

app.post('/api/marketplace/campaigns/:id/submit',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
 if(user.wallet_status!=='approved')return jsonError(c,'Wallet approval is required before earning mission rewards.',403);
 const id=c.req.param('id'),body=await c.req.json().catch(()=>({}));
 const campaign=await c.env.DB.prepare("SELECT id,advertiser_user_id,advertiser_wallet_raw,reward_raw,status,remaining_raw,expires_at,verification_mode FROM mission_campaigns WHERE id=?").bind(id).first() as any;
 if(!campaign||campaign.status!=='active'||Number(campaign.expires_at||0)<=nowSec()||BigInt(campaign.remaining_raw||'0')<BigInt(campaign.reward_raw||'0'))return jsonError(c,'This mission is no longer available.',409);
 if(campaign.advertiser_user_id===user.id||String(campaign.advertiser_wallet_raw||'').toLowerCase()===String(user.wallet_raw||'').toLowerCase())return jsonError(c,'You cannot complete a campaign from the same account or wallet.',403);
 if(campaign.verification_mode==='telegram_auto')return jsonError(c,'Telegram membership campaigns must use the automatic membership verification button.',400);
 const proofNote=String(body.proofNote||'').trim().slice(0,500);let proofUrl:string|null=null;
 if(body.proofUrl){try{const u=new URL(String(body.proofUrl));if(u.protocol!=='https:'||!u.hostname)throw 0;proofUrl=u.toString()}catch{return jsonError(c,'Proof link must be a valid HTTPS URL.');}}
 if(!proofUrl&&!proofNote)return jsonError(c,'Add a proof link or a short explanation for review.');
 const existing=await c.env.DB.prepare('SELECT s.id,s.status FROM mission_submissions s JOIN users u ON u.id=s.user_id WHERE s.campaign_id=? AND u.wallet_raw=? LIMIT 1').bind(id,user.wallet_raw).first() as any,now=nowSec();
 if(existing&&existing.status!=='rejected')return jsonError(c,'You have already submitted this mission.',409);
 if(existing){await c.env.DB.prepare("UPDATE mission_submissions SET user_id=?,proof_url=?,proof_note=?,status='pending',review_note=NULL,created_at=?,reviewed_at=NULL WHERE id=? AND status='rejected'").bind(user.id,proofUrl,proofNote,now,existing.id).run();if(campaign.verification_mode!=='owner_review')await sendPresaleEmail(c.env,'IFZI sponsored mission proof resubmitted · '+existing.id,'<h2>Mission proof resubmitted</h2><p><b>Submission:</b> '+existing.id+'</p><p><b>Campaign:</b> '+id+'</p><p><b>User account:</b> '+user.id+'</p><p><a href="https://fahwaofficial.github.io/Admin.html">Open IFZI Admin</a> to review the proof.</p>');return c.json({ok:true,id:existing.id,status:'pending',message:campaign.verification_mode==='owner_review'?'Proof resubmitted to the campaign owner for review.':'Proof resubmitted to IFZI administrators for review.'});}
 const submissionId=crypto.randomUUID();
 await c.env.DB.prepare("INSERT INTO mission_submissions(id,campaign_id,user_id,proof_url,proof_note,reward_raw,status,created_at) VALUES(?,?,?,?,?,?,'pending',?)").bind(submissionId,id,user.id,proofUrl,proofNote,campaign.reward_raw,now).run();
 if(campaign.verification_mode!=='owner_review')await sendPresaleEmail(c.env,'IFZI sponsored mission proof needs review · '+submissionId,'<h2>New sponsored mission proof</h2><p><b>Submission:</b> '+submissionId+'</p><p><b>Campaign:</b> '+id+'</p><p><b>User account:</b> '+user.id+'</p><p><a href="https://fahwaofficial.github.io/Admin.html">Open IFZI Admin</a> to review the proof.</p>');
 return c.json({ok:true,id:submissionId,status:'pending',message:campaign.verification_mode==='owner_review'?'Proof submitted to the campaign owner. They can approve or reject it in My Campaigns.':'Proof submitted. IFZI admins review non-Telegram submissions in a 24-hour review cycle; the reward is credited only after approval.'});
});
app.get('/api/admin/marketplace/campaigns',async c=>{
 if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
 const rows=await c.env.DB.prepare("SELECT m.id,m.title,m.description,m.task_type,m.target_url,m.reward_raw,m.total_budget_raw,m.funding_tx_hash,m.placement_paid_at,m.created_at,u.telegram_id,m.advertiser_wallet_raw FROM mission_campaigns m JOIN users u ON u.id=m.advertiser_user_id WHERE m.status='funding_review' ORDER BY m.created_at ASC LIMIT 300").all();
 return c.json({items:(rows.results||[]).map((x:any)=>({...x,reward:fmt(x.reward_raw),budget:fmt(x.total_budget_raw)}))});
});
app.post('/api/admin/marketplace/campaigns/:id/activate',async c=>{
 if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
 const id=c.req.param('id'),body=await c.req.json().catch(()=>({})),now=nowSec();
 const campaign=await c.env.DB.prepare("SELECT * FROM mission_campaigns WHERE id=? AND status='funding_review'").bind(id).first() as any;
 if(!campaign)return jsonError(c,'Campaign is not awaiting funding review.',404);
 if(!campaign.placement_paid_at)return jsonError(c,'The separate $10 USD-equivalent TON placement fee must be confirmed before IFZI budget activation.',409);
 if(String(body.txHash||'').trim()!==String(campaign.funding_tx_hash||''))return jsonError(c,'Confirm the exact submitted transaction hash before activation.',400);
 const result=await c.env.DB.batch([
  c.env.DB.prepare("UPDATE mission_campaigns SET status='active',funded_raw=total_budget_raw,remaining_raw=total_budget_raw,expires_at=?,updated_at=? WHERE id=? AND status='funding_review' AND funding_tx_hash=?").bind(now+30*DAY,now,id,campaign.funding_tx_hash),
  c.env.DB.prepare("INSERT INTO mission_budget_ledger(id,campaign_id,advertiser_user_id,event_type,amount_raw,reference_id,tx_hash,created_at) SELECT ?,?,?,'funding',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),id,campaign.advertiser_user_id,campaign.total_budget_raw,'funding:'+id,campaign.funding_tx_hash,now)
 ]);
 if(result[0]?.meta?.changes!==1||result[1]?.meta?.changes!==1)return jsonError(c,'Campaign could not be activated; refresh the queue.',409);
 await c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) VALUES(?,'mission_campaign_funded','mission_campaign',?,?,?)").bind(crypto.randomUUID(),id,'verified_tx='+campaign.funding_tx_hash,now).run();
 return c.json({ok:true,status:'active',budget:fmt(campaign.total_budget_raw)});
});
app.post('/api/admin/marketplace/campaigns/:id/reject',async c=>{
 if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
 const id=c.req.param('id'),body=await c.req.json().catch(()=>({})),note=String(body.note||'Funding could not be verified').slice(0,500);
 const r=await c.env.DB.prepare("UPDATE mission_campaigns SET status='funding_rejected',funding_note=?,updated_at=? WHERE id=? AND status='funding_review'").bind(note,nowSec(),id).run();
 if(r.meta.changes!==1)return jsonError(c,'Campaign not found or already reviewed.',409);
 await c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) VALUES(?,'mission_funding_rejected','mission_campaign',?,?,?)").bind(crypto.randomUUID(),id,note,nowSec()).run();
 return c.json({ok:true,status:'funding_rejected'});
});
app.get('/api/admin/marketplace/submissions',async c=>{
 if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
 const rows=await c.env.DB.prepare("SELECT s.id,s.campaign_id,s.user_id,s.proof_url,s.proof_note,s.reward_raw,s.created_at,c.title AS campaign_title,c.verification_mode,u.telegram_id,u.wallet_raw FROM mission_submissions s JOIN mission_campaigns c ON c.id=s.campaign_id JOIN users u ON u.id=s.user_id WHERE s.status='pending' ORDER BY s.created_at ASC LIMIT 500").all();
 return c.json({items:(rows.results||[]).map((x:any)=>({...x,reward:fmt(x.reward_raw)}))});
});
app.post('/api/admin/marketplace/submissions/:id/:action',async c=>{
 if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
 const id=c.req.param('id'),action=c.req.param('action'),body=await c.req.json().catch(()=>({})),now=nowSec();
 if(action==='reject'){
  const note=String(body.note||'Proof not accepted').slice(0,500);
  const r=await c.env.DB.prepare("UPDATE mission_submissions SET status='rejected',review_note=?,reviewed_at=? WHERE id=? AND status='pending'").bind(note,now,id).run();
  if(r.meta.changes!==1)return jsonError(c,'Submission not found or already reviewed.',409);
  await c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) VALUES(?,'mission_submission_rejected','mission_submission',?,?,?)").bind(crypto.randomUUID(),id,note,now).run();
  return c.json({ok:true,status:'rejected'});
 }
 if(action!=='approve')return jsonError(c,'Unknown review action.');
 const campaignMode=await c.env.DB.prepare('SELECT c.verification_mode FROM mission_submissions s JOIN mission_campaigns c ON c.id=s.campaign_id WHERE s.id=?').bind(id).first() as any;
 if(campaignMode?.verification_mode==='owner_review')return jsonError(c,'This campaign requires approval by its advertiser. Admin can monitor the submission but cannot release this reward.',403);
 const note=String(body.note||'Approved by IFZI administrator').slice(0,500);
 const q=[
 "WITH candidate AS (SELECT s.id,s.campaign_id,s.user_id,s.reward_raw FROM mission_submissions s JOIN mission_campaigns c ON c.id=s.campaign_id WHERE s.id=? AND s.status='pending' AND c.status='active' AND c.expires_at>? AND CAST(c.remaining_raw AS BIGINT)>=CAST(s.reward_raw AS BIGINT) FOR UPDATE OF s,c)",
 ", campaign_update AS (UPDATE mission_campaigns c SET remaining_raw=(CAST(c.remaining_raw AS BIGINT)-CAST(candidate.reward_raw AS BIGINT))::text,completed_count=c.completed_count+1,status=CASE WHEN CAST(c.remaining_raw AS BIGINT)-CAST(candidate.reward_raw AS BIGINT)<=0 OR c.completed_count+1>=c.max_completions THEN 'completed' ELSE 'active' END,updated_at=? FROM candidate WHERE c.id=candidate.campaign_id RETURNING c.id)",
 ", submission_update AS (UPDATE mission_submissions s SET status='approved',review_note=?,reviewed_at=? FROM candidate,campaign_update WHERE s.id=candidate.id AND s.status='pending' RETURNING s.id,s.campaign_id,s.user_id,s.reward_raw)",
 ", ledger AS (INSERT INTO mission_budget_ledger(id,campaign_id,advertiser_user_id,user_id,event_type,amount_raw,reference_id,created_at) SELECT ?,su.campaign_id,mc.advertiser_user_id,su.user_id,'payout',su.reward_raw,su.id,? FROM submission_update su JOIN mission_campaigns mc ON mc.id=su.campaign_id RETURNING user_id,amount_raw)",
 "INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT user_id,amount_raw,amount_raw,'0' FROM ledger ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS BIGINT)+CAST(EXCLUDED.available_raw AS BIGINT))::text,total_earned_raw=(CAST(reward_balances.total_earned_raw AS BIGINT)+CAST(EXCLUDED.total_earned_raw AS BIGINT))::text RETURNING user_id"
 ].join(" ");
 const result=await c.env.DB.prepare(q).bind(id,now,now,note,now,crypto.randomUUID(),now).run();
 if(result.meta.changes!==1)return jsonError(c,'Reward was not issued. The mission may be out of budget or already reviewed.',409);
 await c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) VALUES(?,'mission_submission_approved','mission_submission',?,?,?)").bind(crypto.randomUUID(),id,'reward credited from advertiser-funded budget',now).run();
 return c.json({ok:true,status:'approved',message:'Advertiser-funded IFZI reward credited to the user.'});
});

app.get('/api/ads',async c=>{
  const now=nowSec();
  const rows=await c.env.DB.prepare("SELECT id,target,target_type,paid_at,expires_at FROM ad_campaigns WHERE status='active' AND target_type='link' AND expires_at>? ORDER BY paid_at DESC,created_at DESC LIMIT 100").bind(now).all();
  return c.json({items:rows.results||[]});
});
const IFZI_AD_TREASURY='UQAzPsvm5wnLdBiVqNV07mJvDEDZEfT1fQb08tw0oE4Lb40D';
const IFZI_AD_AMOUNT_NANO=10_000_000_000n;
const IFZI_AD_ORDER_TTL=30*60;
const IFZI_AD_DURATION=30*DAY;
app.post('/api/ads/order',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
 if(user.wallet_status!=='approved')return jsonError(c,'Wallet approval is required before publishing an advertisement.',403);
 const body=await c.req.json().catch(()=>({})),target=String(body.target||'').trim();
 let parsed:URL;try{parsed=new URL(target)}catch{return jsonError(c,'Enter a valid public HTTPS advertisement link.')}
 if(parsed.protocol!=='https:'||!parsed.hostname||parsed.username||parsed.password||parsed.hostname==='localhost'||parsed.hostname.endsWith('.local')||parsed.pathname==='/')return jsonError(c,'Enter a valid public HTTPS advertisement link.');
 const now=nowSec();
 await c.env.DB.prepare("UPDATE ad_campaigns SET status='expired',updated_at=? WHERE user_id=? AND status='awaiting_payment' AND expires_at<=?").bind(now,user.id,now).run();
 const pending=await c.env.DB.prepare("SELECT id FROM ad_campaigns WHERE user_id=? AND status='awaiting_payment' AND expires_at>? ORDER BY created_at DESC LIMIT 1").bind(user.id,now).first() as any;
 if(pending)return jsonError(c,'You already have an unpaid ad order. Complete it or wait for it to expire before creating another.',409);
 const id=crypto.randomUUID(),expires=now+IFZI_AD_ORDER_TTL;
 await c.env.DB.prepare("INSERT INTO ad_campaigns(id,user_id,wallet_raw,target,target_type,amount_nano,status,created_at,expires_at) VALUES(?,?,?,?,?,?,'awaiting_payment',?,?)").bind(id,user.id,user.wallet_raw,parsed.toString(),'link',IFZI_AD_AMOUNT_NANO.toString(),now,expires).run();
 return c.json({ok:true,id,receiver:IFZI_AD_TREASURY,amount:'10 TON',amountNano:IFZI_AD_AMOUNT_NANO.toString(),network:'TON Mainnet',expiresAt:expires,durationDays:30});
});
app.post('/api/ads/:id/verify-boc',async c=>{
 const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
 const id=c.req.param('id'),body=await c.req.json().catch(()=>({})),boc=String(body.boc||'');
 if(!boc||boc.length>100000)return jsonError(c,'TonConnect signed transaction is missing or invalid.',400);
 const order=await c.env.DB.prepare('SELECT id,target,wallet_raw,amount_nano,status,tx_hash,created_at,expires_at,paid_at FROM ad_campaigns WHERE id=? AND user_id=? LIMIT 1').bind(id,user.id).first() as any;
 if(!order)return jsonError(c,'Advertisement payment order not found.',404);
 if(order.status==='active'&&order.tx_hash)return c.json({ok:true,status:'active',tx_hash:order.tx_hash,expires_at:order.expires_at});
 if(order.status!=='awaiting_payment')return jsonError(c,'This advertisement order is no longer awaiting payment.',409);
 if(Number(order.expires_at)<=nowSec()){await c.env.DB.prepare("UPDATE ad_campaigns SET status='expired',updated_at=? WHERE id=? AND status='awaiting_payment'").bind(nowSec(),id).run();return jsonError(c,'This 10 TON payment order expired. Create a new order; do not send to the old request.',410)}
 if(String(order.amount_nano)!==IFZI_AD_AMOUNT_NANO.toString())return jsonError(c,'Order amount does not match the fixed 10 TON advertising fee.',409);
 let normalizedHash:string;
 try{
  const message=loadMessage(Cell.fromBase64(boc).beginParse());
  if(message.info.type!=='external-in')return jsonError(c,'Wallet payload is not an external TON transfer.',400);
  normalizedHash=beginCell().storeUint(2,2).storeUint(0,2).storeAddress(message.info.dest).storeUint(0,4).storeBit(false).storeBit(true).storeRef(message.body).endCell().hash().toString('hex');
 }catch{return jsonError(c,'Could not decode the signed TON wallet transaction.',400)}
 const base=(c.env.TONAPI_BASE||'https://tonapi.io').replace(/\/$/,'');
 let tx:any;
 try{
  const response=await fetch(base+'/v2/blockchain/messages/'+normalizedHash+'/transaction',{signal:AbortSignal.timeout(12000)});
  if(response.status===404)return c.json({ok:true,status:'pending',message:'Signed payment received. Waiting for TON Mainnet confirmation; press Verify again shortly. Do not pay again.'},202);
  if(!response.ok)return jsonError(c,'TON Mainnet lookup failed (HTTP '+response.status+'). Retry verification; do not pay again.',503);
  tx=await response.json();
 }catch{return jsonError(c,'TON Mainnet lookup failed. Retry verification shortly; do not pay again.',503)}
 if(tx?.success!==true||tx?.aborted===true)return jsonError(c,'TON Mainnet has not confirmed a successful payment yet.',409);
 let expected:string,walletAddress:string;
 try{expected=rawAddress(IFZI_AD_TREASURY);walletAddress=rawAddress(order.wallet_raw)}catch{return jsonError(c,'The IFZI advertising treasury or payer wallet address is invalid.',503)}
 const addressOf=(value:any):string=>typeof value==='string'?value:value&&typeof value==='object'&&typeof value.address==='string'?value.address:'';
 let payment:any=null;
 for(const output of (Array.isArray(tx.out_msgs)?tx.out_msgs:[])){
  try{
   const sender=rawAddress(addressOf(output.source)||addressOf(tx.account)||walletAddress);
   const destination=rawAddress(addressOf(output.destination));
   if(sender===walletAddress&&destination===expected&&output.bounced!==true&&BigInt(String(output.value||'0'))===IFZI_AD_AMOUNT_NANO){payment=output;break}
  }catch{}
 }
 if(!payment)return jsonError(c,'Confirmed transaction does not contain exactly 10 TON from your connected wallet to the official IFZI treasury.',403);
 const paidAt=Number(tx.utime||0),now=nowSec();
 if(!paidAt||paidAt<Number(order.created_at)||paidAt>Number(order.expires_at)+60||paidAt>now+60)return jsonError(c,'This payment is outside the valid order period.',403);
 const txHash=String(tx.hash||tx.transaction_id?.hash||'');
 if(!txHash)return jsonError(c,'Confirmed TON transaction hash is unavailable.',503);
 const duplicate=await c.env.DB.prepare('SELECT id FROM ad_campaigns WHERE tx_hash=? AND id<>? LIMIT 1').bind(txHash,id).first() as any;
 if(duplicate)return jsonError(c,'This TON transaction has already been used for another advertisement.',409);
 const expires=now+IFZI_AD_DURATION;
 try{
  const result=await c.env.DB.prepare("UPDATE ad_campaigns SET status='active',tx_hash=?,paid_at=?,expires_at=?,updated_at=? WHERE id=? AND user_id=? AND status='awaiting_payment' AND tx_hash IS NULL AND amount_nano=?").bind(txHash,paidAt,expires,now,id,user.id,IFZI_AD_AMOUNT_NANO.toString()).run();
  if(result.meta.changes!==1){
   const current=await c.env.DB.prepare("SELECT status,tx_hash,expires_at FROM ad_campaigns WHERE id=? AND user_id=?").bind(id,user.id).first() as any;
   if(current?.status==='active'&&current?.tx_hash===txHash)return c.json({ok:true,status:'active',tx_hash:txHash,expires_at:current.expires_at});
   return jsonError(c,'Advertisement order changed before confirmation. Contact IFZI support with transaction '+txHash+'.',409);
  }
 }catch{return jsonError(c,'TON payment was confirmed but could not be attached to the ad order. Contact IFZI support with transaction '+txHash+'.',409)}
 await c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) VALUES(?,'ad_placement_paid','ad_campaign',?,?,?)").bind(crypto.randomUUID(),id,'exact_ton=10;tx='+txHash,now).run();
 return c.json({ok:true,status:'active',tx_hash:txHash,expires_at:expires,message:'Exactly 10 TON confirmed on TON Mainnet. Your advertisement is active for 30 days.'});
});

app.get('/api/tasks/status',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const rows=await c.env.DB.prepare("SELECT task_key,status,proof_url,created_at,reviewed_at,review_note FROM task_submissions WHERE user_id=? AND task_key IN ('telegram','telegram_ifzi_token','youtube','x') ORDER BY created_at DESC").bind(user.id).all();
  const latest=new Map<string,any>();
  for(const row of (rows.results||[]) as any[]){if(!latest.has(row.task_key))latest.set(row.task_key,row);}
  return c.json({items:['telegram','telegram_ifzi_token','youtube','x'].map(task_key=>({task_key,...(latest.get(task_key)||{status:'not_submitted',proof_url:null,created_at:null,reviewed_at:null,review_note:null})}))});
});
function utcDateOffset(date:string,days:number){const d=new Date(date+'T00:00:00.000Z');d.setUTCDate(d.getUTCDate()+days);return d.toISOString().slice(0,10);}
async function readStreak(c:any,userId:string){
  const today=new Date().toISOString().slice(0,10);
  const now=nowSec(),DAY_SECONDS=86400,GRACE_SECONDS=43200,MAX_GAP=DAY_SECONDS+GRACE_SECONDS;
  const dailyWindow=await c.env.DB.prepare('SELECT cycle_id,expires_at,claimed_at FROM daily_task_windows WHERE user_id=? ORDER BY opened_at DESC LIMIT 1').bind(userId).first() as any;
  const claimReady=!!dailyWindow&&!dailyWindow.claimed_at&&Number(dailyWindow.expires_at)>now;
  const rows=await c.env.DB.prepare('SELECT checkin_date,created_at FROM daily_checkins WHERE user_id=? ORDER BY created_at DESC LIMIT 60').bind(userId).all();
  const entries=(rows.results||[]).map((x:any)=>({date:String(x.checkin_date),at:Number(x.created_at||0)})).filter((x:any)=>x.at>0);
  const dates=entries.map((x:any)=>x.date);
  const dateSet=new Set(dates);
  const lastEntry=entries[0]||null,lastAt=Number(lastEntry?.at||0);
  let raw=0;
  if(lastAt>0&&now-lastAt<=MAX_GAP){
    raw=1;
    let newerAt=lastAt;
    for(let i=1;i<entries.length&&raw<365;i++){
      const olderAt=Number(entries[i].at||0),gap=newerAt-olderAt;
      if(!olderAt||gap<0||gap>MAX_GAP)break;
      raw++;newerAt=olderAt;
    }
  }
  const checkinRemaining=Math.max(0,lastAt+DAY_SECONDS-now);
  const graceRemaining=Math.max(0,lastAt+MAX_GAP-now);
  const canCheckin=!lastAt||checkinRemaining===0;
  const streakDays=raw?((raw-1)%7)+1:0;
  const currentBlockLength=raw%7||7;
  const cycleStart=raw?entries[currentBlockLength-1]?.date||null:null;
  const calendar=Array.from({length:7},(_,i)=>{const date=utcDateOffset(today,i-6);return {date,checked:dateSet.has(date)}});
  const badges=await c.env.DB.prepare('SELECT cycle_start_date,badge_code,awarded_at FROM monthly_badges WHERE user_id=? ORDER BY awarded_at DESC LIMIT 12').bind(userId).all();
  const pendingWeekly=await c.env.DB.prepare("SELECT sr.cycle_start_date,sr.reward_raw FROM streak_rewards sr WHERE sr.user_id=? AND CAST(sr.reward_raw AS INTEGER)>=5000000000000 AND NOT EXISTS(SELECT 1 FROM pool_ledger pl WHERE pl.event_type='daily_checkin' AND pl.reference_id='weekly:'||sr.user_id||':'||sr.cycle_start_date) AND NOT EXISTS(SELECT 1 FROM pool_ledger pl WHERE pl.event_type='daily_checkin' AND pl.reference_id=sr.user_id||':'||sr.cycle_start_date||':7') ORDER BY sr.created_at ASC LIMIT 1").bind(userId).first() as any;
  return {today,claim_ready:claimReady,daily_task_expires_at:Number(dailyWindow?.expires_at||0),daily_task_remaining_seconds:claimReady?Math.max(0,Number(dailyWindow.expires_at)-now):0,daily_task_available:claimReady,streak_days:streakDays,continuous_days:raw,last_checkin:lastEntry?.date||null,last_checkin_at:lastAt,next_checkin_at:lastAt?lastAt+DAY_SECONDS:0,checkin_remaining_seconds:checkinRemaining,grace_expires_at:lastAt?lastAt+MAX_GAP:0,grace_remaining_seconds:graceRemaining,can_checkin:canCheckin,calendar,badges:badges.results||[],badge_count:(badges.results||[]).length,cycle_start_date:cycleStart,next_weekly_milestone:streakDays===0?7:streakDays<7?7:null,weekly_reward_available:!!pendingWeekly,weekly_reward_amount:pendingWeekly?fmt(pendingWeekly.reward_raw):'0'};
}
app.get('/api/adsgram/reward',async c=>{
  // AdsGram Reward URL callback: ?userid=[userId]&key=<private callback key>
  const suppliedKey=String(c.req.query('key')||'');
  const secret=await c.env.DB.prepare("SELECT value FROM ifzi_runtime_config WHERE key='adsgram_reward_callback_key'").first() as any;
  if(!secret?.value||suppliedKey!==String(secret.value))return jsonError(c,'Not found',404);
  const telegramId=String(c.req.query('userid')||'');
  if(!/^[0-9]{5,20}$/.test(telegramId))return jsonError(c,'Invalid AdsGram user id',400);
  const user=await c.env.DB.prepare("SELECT id,telegram_id FROM users WHERE telegram_id=? AND wallet_status='approved' LIMIT 1").bind(telegramId).first() as any;
  if(!user)return jsonError(c,'IFZI account not found',404);
  const now=nowSec(),day=new Date(now*1000).toISOString().slice(0,10),reward=1000n*UNIT;
  const reference='adsgram:'+String(user.id)+':'+day+':'+crypto.randomUUID();
  const results=await c.env.DB.batch([
    // Serialize callbacks for this user so simultaneous callbacks cannot
    // exceed the one-reward-per-24-hour limit.
    c.env.DB.prepare('SELECT id FROM users WHERE id=? FOR UPDATE').bind(String(user.id)),
    // A completed AdsGram video also verifies the most recent pending withdrawal ad.
    c.env.DB.prepare("UPDATE withdrawal_ad_challenges SET verified_at=COALESCE(verified_at,now()) WHERE id=(SELECT id FROM withdrawal_ad_challenges WHERE user_id=? AND verified_at IS NULL AND consumed_at IS NULL AND created_at>=now()-interval '15 minutes' ORDER BY created_at DESC LIMIT 1)").bind(String(user.id)),
    c.env.DB.prepare("UPDATE pool_state SET distributed_raw=CAST(distributed_raw AS INTEGER)+? WHERE id=1 AND CAST(total_raw AS INTEGER)-CAST(distributed_raw AS INTEGER)-CAST(reserved_raw AS INTEGER)>=? AND NOT EXISTS(SELECT 1 FROM adsgram_reward_days WHERE user_id=?)").bind(reward.toString(),reward.toString(),String(user.id)),
    c.env.DB.prepare("INSERT INTO adsgram_reward_days(user_id,reward_date,rewarded_count,last_rewarded_at) SELECT ?,?,1,now() WHERE changes()=1 ON CONFLICT(user_id,reward_date) DO UPDATE SET rewarded_count=adsgram_reward_days.rewarded_count+1,last_rewarded_at=now(),updated_at=now() WHERE adsgram_reward_days.last_rewarded_at IS NULL OR adsgram_reward_days.last_rewarded_at<=now()-interval '24 hours'").bind(String(user.id),day),
    c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'task_reward',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),String(user.id),reward.toString(),reference,now),
    c.env.DB.prepare("INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT ?,?,?,'0' WHERE changes()=1 ON CONFLICT(user_id) DO UPDATE SET available_raw=(COALESCE(NULLIF(reward_balances.available_raw,''),'0')::numeric+EXCLUDED.available_raw::numeric)::text,total_earned_raw=(COALESCE(NULLIF(reward_balances.total_earned_raw,''),'0')::numeric+EXCLUDED.total_earned_raw::numeric)::text").bind(String(user.id),reward.toString(),reward.toString())
  ]);
  const credited=results[2]?.meta?.changes===1&&results[3]?.meta?.changes===1&&results[4]?.meta?.changes===1&&results[5]?.meta?.changes===1;
  if(!credited)console.info('AdsGram callback received; no IFZI reward credited (one-time reward already claimed or reward pool).',{userId:String(user.id),day});
  return c.json({ok:true,credited,reward:credited?'1000':'0'});
});
app.get('/api/adsgram/status',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const row=await c.env.DB.prepare("SELECT rewarded_count,last_rewarded_at FROM adsgram_reward_days WHERE user_id=? ORDER BY last_rewarded_at DESC LIMIT 1").bind(String(user.id)).first() as any;
  const balance=await c.env.DB.prepare('SELECT available_raw FROM reward_balances WHERE user_id=?').bind(String(user.id)).first() as any;
  const rewarded=row?1:0;
  return c.json({ok:true,rewarded_today:rewarded,remaining:Math.max(0,1-rewarded),available_rewards:fmt(balance?.available_raw||'0')});
});
app.post('/api/adsgram/claim',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  if(user.wallet_status!=='approved')return jsonError(c,'Wallet is not approved.',403);
  const body=await c.req.json().catch(()=>({}));
  const challengeId=String(body.withdrawal_ad_challenge_id||'');
  if(challengeId&&!/^[0-9a-f-]{36}$/i.test(challengeId))return jsonError(c,'Invalid withdrawal ad challenge id',400);
  const now=nowSec(),day=new Date(now*1000).toISOString().slice(0,10),reward=1000n*UNIT;
  const reference='adsgram:'+String(user.id)+':'+day+':'+crypto.randomUUID();
  const statements=[c.env.DB.prepare('SELECT id FROM users WHERE id=? FOR UPDATE').bind(String(user.id))];
  if(challengeId)statements.push(c.env.DB.prepare("UPDATE withdrawal_ad_challenges SET verified_at=COALESCE(verified_at,now()) WHERE id=? AND user_id=? AND consumed_at IS NULL AND created_at>=now()-interval '15 minutes'").bind(challengeId,String(user.id)));
  statements.push(
    c.env.DB.prepare("UPDATE pool_state SET distributed_raw=CAST(distributed_raw AS INTEGER)+? WHERE id=1 AND changes()=1 AND CAST(total_raw AS INTEGER)-CAST(distributed_raw AS INTEGER)-CAST(reserved_raw AS INTEGER)>=? AND NOT EXISTS(SELECT 1 FROM adsgram_reward_days WHERE user_id=?)").bind(reward.toString(),reward.toString(),String(user.id)),
    c.env.DB.prepare("INSERT INTO adsgram_reward_days(user_id,reward_date,rewarded_count,last_rewarded_at) SELECT ?,?,1,now() WHERE changes()=1 ON CONFLICT(user_id,reward_date) DO UPDATE SET rewarded_count=adsgram_reward_days.rewarded_count+1,last_rewarded_at=now(),updated_at=now() WHERE adsgram_reward_days.last_rewarded_at IS NULL OR adsgram_reward_days.last_rewarded_at<=now()-interval '24 hours'").bind(String(user.id),day),
    c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'task_reward',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),String(user.id),reward.toString(),reference,now),
    c.env.DB.prepare("INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT ?,?,?,'0' WHERE changes()=1 ON CONFLICT(user_id) DO UPDATE SET available_raw=(COALESCE(NULLIF(reward_balances.available_raw,''),'0')::numeric+EXCLUDED.available_raw::numeric)::text,total_earned_raw=(COALESCE(NULLIF(reward_balances.total_earned_raw,''),'0')::numeric+EXCLUDED.total_earned_raw::numeric)::text").bind(String(user.id),reward.toString(),reward.toString())
  );
  const results=await c.env.DB.batch(statements);
  const offset=challengeId?2:1;
  const withdrawalVerified=challengeId?results[1]?.meta?.changes===1:false;
  if(challengeId&&!withdrawalVerified)return jsonError(c,'The withdrawal ad session expired or could not be verified. No withdrawal was submitted.',409);
  const credited=results[offset]?.meta?.changes===1&&results[offset+1]?.meta?.changes===1&&results[offset+2]?.meta?.changes===1&&results[offset+3]?.meta?.changes===1;
  if(!credited)console.info('AdsGram video completed; reward not credited (one-time reward already claimed or reward pool).',{userId:String(user.id),day,withdrawalVerified});
  return c.json({ok:true,credited,reward:credited?'1000':'0',withdrawal_verified:withdrawalVerified,reason:credited?null:'reward_already_claimed_or_pool_empty'});
});
app.post('/api/withdrawals/ad/start',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  if(user.wallet_status!=='approved')return jsonError(c,'Wallet is not approved.',403);
  const body=await c.req.json().catch(()=>({}));let amount:bigint;
  try{amount=parseAmount(body.amount)}catch(e){return jsonError(c,e instanceof Error?e.message:'Invalid amount')}
  const pending=await c.env.DB.prepare("SELECT id FROM withdrawals WHERE user_id=? AND status IN ('pending','approved') LIMIT 1").bind(user.id).first() as any;
  if(pending)return jsonError(c,'You already have a withdrawal awaiting admin review.',409);
  const existing=await c.env.DB.prepare("SELECT id FROM withdrawal_ad_challenges WHERE user_id=? AND amount_raw=? AND verified_at IS NULL AND consumed_at IS NULL AND created_at>=now()-interval '15 minutes' ORDER BY created_at DESC LIMIT 1").bind(user.id,amount.toString()).first() as any;
  if(existing)return c.json({ok:true,id:String(existing.id),reused:true});
  const id=crypto.randomUUID();
  await c.env.DB.prepare('INSERT INTO withdrawal_ad_challenges(id,user_id,amount_raw,created_at) VALUES(?,?,?,now())').bind(id,user.id,amount.toString()).run();
  return c.json({ok:true,id,reused:false});
});
app.get('/api/withdrawals/ad/status',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const id=String(c.req.query('challenge_id')||'');
  if(!/^[0-9a-f-]{36}$/i.test(id))return jsonError(c,'Invalid ad challenge id',400);
  const row=await c.env.DB.prepare("SELECT verified_at,consumed_at,created_at FROM withdrawal_ad_challenges WHERE id=? AND user_id=?").bind(id,user.id).first() as any;
  if(!row)return jsonError(c,'Withdrawal ad session not found',404);
  const created=Date.parse(String(row.created_at||'')),expired=!Number.isFinite(created)||Date.now()-created>15*60*1000;
  return c.json({ok:true,verified:!!row.verified_at,consumed:!!row.consumed_at,expired});
});
app.get('/api/tasks/streak',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  return c.json(await readStreak(c,user.id));
});
app.post('/api/tasks/daily-checkin',async c=>{
  // Legacy clients cannot manually claim this reward anymore. It is credited
  // automatically with each completed 24-hour mining claim.
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  return jsonError(c,'Daily check-in is automatic. Claim your completed 24-hour mining cycle.',410);
});
app.post('/api/tasks/weekly-claim',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  if(user.wallet_status!=='approved')return jsonError(c,'Wallet approval is required before claiming streak rewards.',403);
  const pending=await c.env.DB.prepare("SELECT sr.cycle_start_date,sr.reward_raw FROM streak_rewards sr WHERE sr.user_id=? AND CAST(sr.reward_raw AS INTEGER)>=5000000000000 AND NOT EXISTS(SELECT 1 FROM pool_ledger pl WHERE pl.event_type='daily_checkin' AND pl.reference_id='weekly:'||sr.user_id||':'||sr.cycle_start_date) AND NOT EXISTS(SELECT 1 FROM pool_ledger pl WHERE pl.event_type='daily_checkin' AND pl.reference_id=sr.user_id||':'||sr.cycle_start_date||':7') ORDER BY sr.created_at ASC LIMIT 1").bind(user.id).first() as any;
  if(!pending)return jsonError(c,'No unclaimed 7-day reward is available yet.',409);
  const reward=BigInt(pending.reward_raw),now=nowSec(),ref='weekly:'+user.id+':'+pending.cycle_start_date;
  const results=await c.env.DB.batch([
    c.env.DB.prepare("UPDATE pool_state SET distributed_raw=CAST(distributed_raw AS INTEGER)+? WHERE id=1 AND CAST(total_raw AS INTEGER)-CAST(distributed_raw AS INTEGER)-CAST(reserved_raw AS INTEGER)>=? AND EXISTS(SELECT 1 FROM streak_rewards WHERE user_id=? AND cycle_start_date=? AND milestone_day=7) AND NOT EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='daily_checkin' AND reference_id=?)").bind(reward.toString(),reward.toString(),user.id,pending.cycle_start_date,ref),
    c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'daily_checkin',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),user.id,reward.toString(),ref,now),
    c.env.DB.prepare("UPDATE reward_balances SET available_raw=CAST(available_raw AS INTEGER)+?,total_earned_raw=CAST(total_earned_raw AS INTEGER)+? WHERE user_id=? AND changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='daily_checkin' AND reference_id=?)").bind(reward.toString(),reward.toString(),user.id,ref)
  ]);
  if(results[0]?.meta?.changes!==1||results[1]?.meta?.changes!==1||results[2]?.meta?.changes!==1)return jsonError(c,'Weekly reward is already claimed or the IFZI reward pool is exhausted.',409);
  return c.json({ok:true,reward:fmt(reward),cycle_start_date:pending.cycle_start_date,status:'claimed'});
});
// Public payment instructions: the receiving wallet is public and the amount is fixed server-side.
app.get('/api/boost/config',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  let receiver:string;try{receiver=Address.parse(c.env.TON_BOOST_RECEIVER).toString({urlSafe:true,bounceable:true,testOnly:false})}catch{return jsonError(c,'Boost receiver is not configured',503)}
  const existing=await c.env.DB.prepare("SELECT id,status FROM ton_boost_payments WHERE user_id=? AND status IN ('pending_manual','paid','verified') ORDER BY CASE WHEN status='pending_manual' THEN 0 ELSE 1 END,created_at DESC LIMIT 1").bind(user.id).first() as any;
  const ledger=await c.env.DB.prepare("SELECT id FROM pool_ledger WHERE event_type='boost_task' AND user_id=? LIMIT 1").bind(user.id).first();
  const isAdminBoostTest=String(user.telegram_id)==='297930454';
  const credited=!isAdminBoostTest&&(existing?.status==='paid'||existing?.status==='verified'||!!ledger);
  const reward=await getBoostRewardTokens(c,nowSec());
  return c.json({receiver,amountNano:'50000000',reward:String(reward),network:'TON Mainnet',mandatory_for_withdrawal:true,claimed:!!credited,pendingVerification:existing?.status==='pending_manual'});
});
app.post('/api/boost/verify-boc',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const isAdminBoostTest=String(user.telegram_id)==='297930454';
  const body=await c.req.json().catch(()=>({})),boc=String(body.boc||'');
  if(!boc||boc.length>100000)return jsonError(c,'TonConnect transaction payload is missing or invalid',400);
  const already=await c.env.DB.prepare("SELECT id,status FROM ton_boost_payments WHERE user_id=? AND status IN ('pending_manual','paid','verified') LIMIT 1").bind(user.id).first() as any;
  if(!isAdminBoostTest&&(already?.status==='paid'||already?.status==='verified'))return c.json({ok:true,status:'already_claimed',reward:'0',message:'The mandatory 0.05 TON task was already completed.'});
  if(already?.status==='pending_manual')return c.json({ok:true,status:'pending',message:'Your previous 0.05 TON payment is being verified automatically. Do not pay again.'},202);
  let normalizedHash:string;
  try{
    const message=loadMessage(Cell.fromBase64(boc).beginParse());
    if(message.info.type!=='external-in')return jsonError(c,'Wallet payload is not an external TON transfer.',400);
    normalizedHash=beginCell().storeUint(2,2).storeUint(0,2).storeAddress(message.info.dest).storeUint(0,4).storeBit(false).storeBit(true).storeRef(message.body).endCell().hash().toString('hex');
  }catch{return jsonError(c,'Could not decode the signed TON wallet transaction.',400)}
  const base=(c.env.TONAPI_BASE||'https://tonapi.io').replace(/\/$/,'');
  let tx:any;
  try{
    const response=await fetch(base+'/v2/blockchain/messages/'+normalizedHash+'/transaction',{signal:AbortSignal.timeout(12000)});
    if(response.status===404)return c.json({ok:true,status:'pending',message:'The wallet signed the payment. Waiting for TON Mainnet confirmation; verification will retry automatically.'},202);
    if(!response.ok)return jsonError(c,'TON Mainnet transaction lookup failed (HTTP '+response.status+').',503);
    tx=await response.json();
  }catch{return jsonError(c,'TON Mainnet lookup failed. Retry verification shortly; do not pay again.',503)}
  if(tx?.success!==true||tx?.aborted===true)return jsonError(c,'TON Mainnet has not confirmed a successful payment yet.',409);
  let expected:string,wallet:string;
  try{expected=rawAddress(c.env.TON_BOOST_RECEIVER);wallet=rawAddress(user.wallet_raw)}
  catch{return jsonError(c,'The official IFZI payment receiver or connected wallet is invalid.',503)}
  const addressOf=(value:any):string=>{
    if(typeof value==='string')return value;
    if(value&&typeof value==='object'&&typeof value.address==='string')return value.address;
    return '';
  };
  const outputs=Array.isArray(tx.out_msgs)?tx.out_msgs:[];
  let payment:any=null;
  for(const output of outputs){
    try{
      const sender=rawAddress(addressOf(output.source)||addressOf(tx.account)||wallet);
      const destination=rawAddress(addressOf(output.destination));
      if(sender===wallet&&destination===expected&&output.bounced!==true&&BigInt(String(output.value||'0'))===50_000_000n){payment=output;break;}
    }catch{}
  }
  if(!payment)return jsonError(c,'Confirmed transaction does not contain the exact 0.05 TON transfer from your connected wallet to the official IFZI receiver.',403);
  const registered=await c.env.DB.prepare('SELECT created_at,wallet_verified_at FROM users WHERE id=?').bind(user.id).first() as any;
  const paidAt=Number(tx.utime||0),earliestEligibleAt=Math.max(Number(registered?.wallet_verified_at||registered?.created_at||0),1795132800);
  if(!paidAt||paidAt<earliestEligibleAt||paidAt>nowSec()+60)return jsonError(c,'This payment is outside the eligible IFZI task period or predates this wallet registration.',403);
  const txHash=String(tx.hash||tx.transaction_id?.hash||'');
  if(!txHash)return jsonError(c,'The confirmed TON transaction has no verifiable hash.',503);
  const prior=isAdminBoostTest
    ?await c.env.DB.prepare('SELECT id FROM ton_boost_payments WHERE tx_hash=? LIMIT 1').bind(txHash).first() as any
    :await c.env.DB.prepare("SELECT id FROM ton_boost_payments WHERE tx_hash=? OR (user_id=? AND status IN ('pending_manual','paid','verified')) LIMIT 1").bind(txHash,user.id).first() as any;
  if(prior)return c.json({ok:true,status:'already_claimed',reward:'0',message:'This transaction or mandatory task was already registered; no duplicate reward was issued.'});
  const rewardTokens=await getBoostRewardTokens(c,Number(tx.utime||0)),reward=BigInt(rewardTokens)*UNIT,now=nowSec(),paymentId=crypto.randomUUID();
  const results=await c.env.DB.batch([
    c.env.DB.prepare(isAdminBoostTest
      ?"INSERT INTO ton_boost_payments(id,user_id,tx_hash,sender_raw,destination_raw,amount_nano,network,status,verified_at,created_at) SELECT ?,?,?,?,?,?,'-239','verified',?,? WHERE NOT EXISTS(SELECT 1 FROM ton_boost_payments WHERE tx_hash=?) AND EXISTS(SELECT 1 FROM pool_state WHERE id=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=?)"
      :"INSERT INTO ton_boost_payments(id,user_id,tx_hash,sender_raw,destination_raw,amount_nano,network,status,verified_at,created_at) SELECT ?,?,?,?,?,?,'-239','verified',?,? WHERE NOT EXISTS(SELECT 1 FROM ton_boost_payments WHERE tx_hash=?) AND NOT EXISTS(SELECT 1 FROM ton_boost_payments WHERE user_id=? AND status IN ('pending_manual','paid','verified')) AND EXISTS(SELECT 1 FROM pool_state WHERE id=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=?)")
      .bind(...(isAdminBoostTest?[paymentId,user.id,txHash,wallet,expected,'50000000',now,now,txHash,reward.toString()]:[paymentId,user.id,txHash,wallet,expected,'50000000',now,now,txHash,user.id,reward.toString()])),
    c.env.DB.prepare("UPDATE pool_state SET distributed_raw=(CAST(distributed_raw AS NUMERIC)+?)::text WHERE id=1 AND changes()=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=? AND EXISTS(SELECT 1 FROM ton_boost_payments WHERE id=? AND status='verified')").bind(reward.toString(),reward.toString(),paymentId),
    c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'boost_task',?,?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM ton_boost_payments WHERE id=? AND status='verified') AND NOT EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?)").bind(crypto.randomUUID(),user.id,reward.toString(),paymentId,now,paymentId,paymentId),
    c.env.DB.prepare("INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT ?,?,?,'0' WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?) ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS NUMERIC)+CAST(EXCLUDED.available_raw AS NUMERIC))::text,total_earned_raw=(CAST(reward_balances.total_earned_raw AS NUMERIC)+CAST(EXCLUDED.total_earned_raw AS NUMERIC))::text").bind(user.id,reward.toString(),reward.toString(),paymentId),
    c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) SELECT ?,'mandatory_boost_verified','boost_payment',?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?)").bind(crypto.randomUUID(),paymentId,'reward_ifzi='+rewardTokens+';tx='+txHash,now,paymentId)
  ]);
  if(results.some((r:any)=>r?.meta?.changes!==1)){
    const completed=await c.env.DB.prepare("SELECT id FROM ton_boost_payments WHERE user_id=? AND status IN ('verified','paid') LIMIT 1").bind(user.id).first() as any;
    if(completed&&!isAdminBoostTest)return c.json({ok:true,status:'already_claimed',reward:'0',message:'The mandatory payment was already credited.'});
    return jsonError(c,'Payment verified but reward credit did not complete. Contact support with transaction '+txHash+'. Do not pay again.',409);
  }
  await sendPresaleEmail(c.env,'IFZI mandatory 0.05 TON task completed · '+rewardTokens+' IFZI','<h2>Mandatory IFZI withdrawal task completed</h2><p><b>Reward:</b> '+rewardTokens+' IFZI credited to internal balance</p><p><b>User wallet:</b> '+wallet+'</p><p><b>TON transaction:</b> '+txHash+'</p><p><b>Task status:</b> verified</p>');
  return c.json({ok:true,status:'verified',reward:fmt(reward),tx_hash:txHash,message:'0.05 TON confirmed on TON Mainnet. '+rewardTokens+' IFZI has been credited to your in-app balance.'});
});

// Recovery path for a payment that was confirmed in the wallet but whose BOC
// callback was interrupted while the user switched back to Telegram.
async function autoCreditLegacyPendingBoost(c:any,user:any,payment:any):Promise<Response>{
  const txHash=String(payment?.tx_hash||'').trim().toLowerCase();
  if(!/^[0-9a-f]{64}$/.test(txHash))return jsonError(c,'The previous payment record has no valid TON transaction hash. Contact support; do not pay again.',409);
  const base=(c.env.TONAPI_BASE||'https://tonapi.io').replace(/\/$/,'');
  let tx:any;
  try{
    const response=await fetch(base+'/v2/blockchain/transactions/'+txHash,{signal:AbortSignal.timeout(12000)});
    if(response.status===404)return c.json({ok:true,status:'pending',message:'Your 0.05 TON transaction is still indexing. The app will retry automatically; do not pay again.'},202);
    if(!response.ok)return jsonError(c,'TON Mainnet lookup unavailable (HTTP '+response.status+').',503);
    tx=await response.json();
  }catch{return jsonError(c,'TON Mainnet lookup failed. Retry shortly and do not pay again.',503)}
  const incoming=tx?.in_msg||tx?.inMsg;
  if(tx?.success!==true||tx?.aborted===true||!incoming?.source||!incoming?.destination)return jsonError(c,'The saved transaction is not a successful incoming TON payment.',403);
  let sender:string,destination:string,expected:string,wallet:string;
  try{sender=rawAddress(String(incoming.source));destination=rawAddress(String(incoming.destination));expected=rawAddress(c.env.TON_BOOST_RECEIVER);wallet=rawAddress(user.wallet_raw)}
  catch{return jsonError(c,'The saved transaction or configured receiver address is invalid.',503)}
  if(sender!==wallet||destination!==expected||BigInt(String(incoming.value||'0'))!==50_000_000n)return jsonError(c,'The saved transaction does not match the exact 0.05 TON payment from your linked wallet to the official IFZI receiver.',403);
  const registered=await c.env.DB.prepare('SELECT created_at,wallet_verified_at FROM users WHERE id=?').bind(user.id).first() as any;
  const paidAt=Number(tx.utime||0),earliestEligibleAt=Math.max(Number(registered?.wallet_verified_at||registered?.created_at||0),1795132800);
  if(!paidAt||paidAt<earliestEligibleAt||paidAt>nowSec()+60)return jsonError(c,'This payment is outside the eligible IFZI task period or predates this wallet registration.',403);
  const rewardTokens=await getBoostRewardTokens(c,paidAt),reward=BigInt(rewardTokens)*UNIT,now=nowSec(),paymentId=String(payment.id);
  const results=await c.env.DB.batch([
    c.env.DB.prepare("UPDATE ton_boost_payments SET status='verified',verified_at=? WHERE id=? AND user_id=? AND status='pending_manual'").bind(now,paymentId,user.id),
    c.env.DB.prepare("UPDATE pool_state SET distributed_raw=(CAST(distributed_raw AS NUMERIC)+?)::text WHERE id=1 AND changes()=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=? AND EXISTS(SELECT 1 FROM ton_boost_payments WHERE id=? AND status='verified')").bind(reward.toString(),reward.toString(),paymentId),
    c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'boost_task',?,?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM ton_boost_payments WHERE id=? AND status='verified') AND NOT EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?)").bind(crypto.randomUUID(),user.id,reward.toString(),paymentId,now,paymentId,paymentId),
    c.env.DB.prepare("INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT ?,?,?,'0' WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?) ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS NUMERIC)+CAST(EXCLUDED.available_raw AS NUMERIC))::text,total_earned_raw=(CAST(reward_balances.total_earned_raw AS NUMERIC)+CAST(EXCLUDED.total_earned_raw AS NUMERIC))::text").bind(user.id,reward.toString(),reward.toString(),paymentId),
    c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) SELECT ?,'mandatory_boost_legacy_auto_credited','boost_payment',?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?)").bind(crypto.randomUUID(),paymentId,'reward_ifzi='+rewardTokens+';legacy_auto_credit=1;tx='+txHash,now,paymentId)
  ]);
  if(results.some((r:any)=>r?.meta?.changes!==1)){
    const credited=await c.env.DB.prepare("SELECT id FROM pool_ledger WHERE event_type='boost_task' AND reference_id=? LIMIT 1").bind(paymentId).first();
    if(credited)return c.json({ok:true,status:'already_claimed',reward:'0',message:'This payment reward was already credited.'});
    return jsonError(c,'Payment verified but automatic reward credit did not complete. Do not pay again; contact support with transaction '+txHash+'.',409);
  }
  await sendPresaleEmail(c.env,'IFZI mandatory 0.05 TON task completed · '+rewardTokens+' IFZI','<h2>Mandatory IFZI payment task completed</h2><p><b>Reward:</b> '+rewardTokens+' IFZI credited automatically to the in-app balance.</p><p><b>TON transaction:</b> '+txHash+'</p>');
  const bot=normalizeTelegramBotToken(c.env.TELEGRAM_BOT_TOKEN||'');
  if(bot&&user.telegram_id)await sendIfziTelegramMessage(bot,String(user.telegram_id),'✅ Your 0.05 TON payment was verified. '+rewardTokens+' IFZI has been credited to your in-app balance and the required task is complete.',c.env.DB);
  return c.json({ok:true,status:'verified',reward:fmt(reward),tx_hash:txHash,message:'0.05 TON confirmed on TON Mainnet. '+rewardTokens+' IFZI has been credited automatically.'});
}
app.post('/api/boost/verify-recent',async c=>{
  const user=await getUser(c);if(!user)return jsonError(c,'Unauthorized',401);
  const isAdminBoostTest=String(user.telegram_id)==='297930454';
  const already=await c.env.DB.prepare("SELECT id,status,tx_hash FROM ton_boost_payments WHERE user_id=? AND status IN ('pending_manual','paid','verified') ORDER BY created_at DESC LIMIT 1").bind(user.id).first() as any;
  if(already?.status==='paid'||already?.status==='verified')return c.json({ok:true,status:'already_claimed',reward:'0',message:'The mandatory 0.05 TON task was already completed.'});
  if(already?.status==='pending_manual')return await autoCreditLegacyPendingBoost(c,user,already);
  let expected:string;try{expected=rawAddress(c.env.TON_BOOST_RECEIVER)}catch{return jsonError(c,'Boost receiver is not configured',503)}
  const base=(c.env.TONAPI_BASE||'https://tonapi.io').replace(/\/$/,'');
  const wallet=user.wallet_raw,requiredAmount=50_000_000n,transactions:any[]=[];
  // Scan several TONAPI pages. A fixed first-page-only scan can miss a real payment
  // when the wallet has been active since the task was introduced.
  const usedRows=await c.env.DB.prepare("SELECT tx_hash FROM ton_boost_payments WHERE user_id=? AND tx_hash IS NOT NULL").bind(user.id).all() as any;
  const usedHashes=new Set((usedRows.results||[]).map((row:any)=>String(row.tx_hash||'').toLowerCase()));
  let beforeLt='';
  try{
    for(let page=0;page<5;page++){
      const query='?limit=100&archival=true'+(beforeLt?'&before_lt='+encodeURIComponent(beforeLt):'');
      const response=await fetch(base+'/v2/blockchain/accounts/'+encodeURIComponent(wallet)+'/transactions'+query,{signal:AbortSignal.timeout(15000)});
      if(!response.ok)return jsonError(c,'TON Mainnet wallet history is temporarily unavailable (HTTP '+response.status+').',503);
      const payload:any=await response.json();
      const batch=Array.isArray(payload?.transactions)?payload.transactions:Array.isArray(payload?.data?.transactions)?payload.data.transactions:[];
      transactions.push(...batch);
      if(batch.length<100)break;
      const oldest=batch.reduce((min:number,tx:any)=>{const lt=Number(tx?.lt||tx?.transaction_id?.lt||0);return lt>0&&(min===0||lt<min)?lt:min},0);
      if(!oldest||String(oldest)===beforeLt)break;
      beforeLt=String(oldest);
    }
  }catch{return jsonError(c,'Could not check the connected wallet transaction history. Please retry when TON Mainnet is available.',503)}
  const registered=await c.env.DB.prepare('SELECT created_at,wallet_verified_at FROM users WHERE id=?').bind(user.id).first() as any;
  // Only accept transfers made after this Telegram account's wallet was registered
  // and after the 0.05 TON task existed; never credit unrelated older treasury transfers.
  const earliestEligibleAt=Math.max(Number(registered?.wallet_verified_at||registered?.created_at||0),1795132800);
  const addressOf=(value:any):string=>{
    if(typeof value==='string')return value;
    if(value&&typeof value==='object'&&typeof value.address==='string')return value.address;
    return '';
  };
  let match:any=null;
  for(const tx of transactions){
    if(tx?.success!==true||tx?.aborted===true||Number(tx.utime||0)<earliestEligibleAt)continue;
    const candidateHash=String(tx.hash||tx.transaction_id?.hash||'').toLowerCase();
    if(isAdminBoostTest&&candidateHash&&usedHashes.has(candidateHash))continue;
    const outputs=Array.isArray(tx.out_msgs)?tx.out_msgs:[];
    for(const output of outputs){
      try{
        const sender=rawAddress(addressOf(output.source)||addressOf(tx.account)||wallet);
        const destination=rawAddress(addressOf(output.destination));
        if(sender!==wallet||destination!==expected||output.bounced===true)continue;
        if(BigInt(String(output.value||'0'))!==requiredAmount)continue;
        match={tx,output};break;
      }catch{}
    }
    if(match)break;
  }
  if(!match)return c.json({ok:true,status:'not_found',message:'No confirmed exact 0.05 TON outgoing payment from this connected wallet to the official IFZI receiver was found yet.'});
  const txHash=String(match.tx.hash||match.tx.transaction_id?.hash||'');
  if(!txHash)return jsonError(c,'The confirmed TON transaction has no verifiable hash.',503);
  const rewardTokens=await getBoostRewardTokens(c,Number(match.tx.utime||0)),reward=BigInt(rewardTokens)*UNIT,now=nowSec(),paymentId=crypto.randomUUID();
  const results=await c.env.DB.batch([
    c.env.DB.prepare(isAdminBoostTest
      ?"INSERT INTO ton_boost_payments(id,user_id,tx_hash,sender_raw,destination_raw,amount_nano,network,status,verified_at,created_at) SELECT ?,?,?,?,?,?,'-239','verified',?,? WHERE NOT EXISTS(SELECT 1 FROM ton_boost_payments WHERE tx_hash=?) AND EXISTS(SELECT 1 FROM pool_state WHERE id=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=?)"
      :"INSERT INTO ton_boost_payments(id,user_id,tx_hash,sender_raw,destination_raw,amount_nano,network,status,verified_at,created_at) SELECT ?,?,?,?,?,?,'-239','verified',?,? WHERE NOT EXISTS(SELECT 1 FROM ton_boost_payments WHERE user_id=? AND status IN ('pending_manual','paid','verified')) AND NOT EXISTS(SELECT 1 FROM ton_boost_payments WHERE tx_hash=?) AND EXISTS(SELECT 1 FROM pool_state WHERE id=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=?)")
      .bind(...(isAdminBoostTest?[paymentId,user.id,txHash,wallet,expected,requiredAmount.toString(),now,now,txHash,reward.toString()]:[paymentId,user.id,txHash,wallet,expected,requiredAmount.toString(),now,now,user.id,txHash,reward.toString()])),
    c.env.DB.prepare("UPDATE pool_state SET distributed_raw=(CAST(distributed_raw AS NUMERIC)+?)::text WHERE id=1 AND changes()=1 AND CAST(total_raw AS NUMERIC)-CAST(distributed_raw AS NUMERIC)-CAST(reserved_raw AS NUMERIC)>=? AND EXISTS(SELECT 1 FROM ton_boost_payments WHERE id=? AND status='verified')").bind(reward.toString(),reward.toString(),paymentId),
    c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'boost_task',?,?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM ton_boost_payments WHERE id=? AND status='verified') AND NOT EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?)").bind(crypto.randomUUID(),user.id,reward.toString(),paymentId,now,paymentId,paymentId),
    c.env.DB.prepare("INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT ?,?,?,'0' WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?) ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS NUMERIC)+CAST(EXCLUDED.available_raw AS NUMERIC))::text,total_earned_raw=(CAST(reward_balances.total_earned_raw AS NUMERIC)+CAST(EXCLUDED.total_earned_raw AS NUMERIC))::text").bind(user.id,reward.toString(),reward.toString(),paymentId),
    c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) SELECT ?,'mandatory_boost_verified','boost_payment',?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='boost_task' AND reference_id=?)").bind(crypto.randomUUID(),paymentId,'reward_ifzi='+rewardTokens+';tx='+txHash,now,paymentId)
  ]);
  if(results[0]?.meta?.changes!==1||results[1]?.meta?.changes!==1||results[2]?.meta?.changes!==1||results[3]?.meta?.changes!==1||results[4]?.meta?.changes!==1){
    const completed=await c.env.DB.prepare("SELECT id FROM ton_boost_payments WHERE user_id=? AND status IN ('verified','paid') LIMIT 1").bind(user.id).first() as any;
    if(completed)return c.json({ok:true,status:'already_claimed',reward:'0',message:'The mandatory payment was already credited.'});
    return jsonError(c,'Payment was found, but the reward could not be credited. Contact support with transaction '+txHash+'. Do not pay again.',409);
  }
  await sendPresaleEmail(c.env,'IFZI mandatory 0.05 TON task completed · '+rewardTokens+' IFZI','<h2>Mandatory IFZI withdrawal task completed</h2><p><b>Reward:</b> '+rewardTokens+' IFZI credited to internal balance</p><p><b>User wallet:</b> '+wallet+'</p><p><b>TON transaction:</b> '+txHash+'</p><p><b>Task status:</b> verified</p>');
  return c.json({ok:true,status:'verified',reward:fmt(reward),tx_hash:txHash,message:'0.05 TON confirmed on TON Mainnet. '+rewardTokens+' IFZI has been credited to your in-app balance.'});
});

app.post('/api/boost/verify',async c=>{return jsonError(c,'Legacy boost verification is disabled. Use the signed TonConnect payment flow.',410);});
app.get('/api/admin/tasks',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const rows=await c.env.DB.prepare("SELECT t.id,t.user_id,t.task_key,t.proof_url,t.created_at,u.wallet_raw,u.telegram_id,u.telegram_username,u.telegram_first_name FROM task_submissions t JOIN users u ON u.id=t.user_id WHERE t.status='pending' ORDER BY t.created_at ASC LIMIT 200").all();
  return c.json({items:rows.results||[]});
});
app.post('/api/admin/tasks/:id/:action',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const id=c.req.param('id'),action=c.req.param('action');
  if(!['approve','reject'].includes(action))return jsonError(c,'Unknown action');
  const task=await c.env.DB.prepare("SELECT t.*,u.task_boost_multiplier FROM task_submissions t JOIN users u ON u.id=t.user_id WHERE t.id=? AND t.status='pending'").bind(id).first() as any;
  if(!task)return jsonError(c,'Pending task not found',404);
  const now=nowSec();
  if(action==='reject'){
    const r=await c.env.DB.prepare("UPDATE task_submissions SET status='rejected',reviewed_at=?,reviewed_by='admin' WHERE id=? AND status='pending'").bind(now,id).run();
    if(r.meta.changes!==1)return jsonError(c,'Task was already reviewed',409);
    await c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,created_at) VALUES(?,'task_rejected','task',?,?)").bind(crypto.randomUUID(),id,now).run();
    return c.json({ok:true});
  }
  // Ordinary social tasks have one fixed reward; the optional TON task is credited separately.
  const multiplier=1;
  const amount=BigInt(c.env.TASK_REWARD_IFZI||'1000')*BigInt(multiplier)*UNIT;
  const results=await c.env.DB.batch([
    c.env.DB.prepare("UPDATE pool_state SET distributed_raw=CAST(distributed_raw AS INTEGER)+? WHERE id=1 AND CAST(total_raw AS INTEGER)-CAST(distributed_raw AS INTEGER)-CAST(reserved_raw AS INTEGER)>=? AND EXISTS(SELECT 1 FROM task_submissions WHERE id=? AND status='pending')").bind(amount.toString(),amount.toString(),id),
    c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'task_reward',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),task.user_id,amount.toString(),id,now),
    c.env.DB.prepare("UPDATE task_submissions SET status='approved',reviewed_at=?,reviewed_by='admin' WHERE id=? AND status='pending' AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='task_reward' AND reference_id=?)").bind(now,id,id),
    c.env.DB.prepare("INSERT INTO reward_balances(user_id,available_raw,total_earned_raw,total_referral_raw) SELECT ?,?,?,'0' WHERE changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='task_reward' AND reference_id=?) ON CONFLICT(user_id) DO UPDATE SET available_raw=(CAST(reward_balances.available_raw AS NUMERIC)+CAST(EXCLUDED.available_raw AS NUMERIC))::text,total_earned_raw=(CAST(reward_balances.total_earned_raw AS NUMERIC)+CAST(EXCLUDED.total_earned_raw AS NUMERIC))::text").bind(task.user_id,amount.toString(),amount.toString(),id),
    c.env.DB.prepare("UPDATE users SET task_boost_multiplier=1 WHERE id=? AND task_boost_multiplier=3 AND changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='task_reward' AND reference_id=?)").bind(task.user_id,id)
  ]);
  if(results[0]?.meta?.changes!==1||results[1]?.meta?.changes!==1||results[2]?.meta?.changes!==1)return jsonError(c,'Task already reviewed or community reward allocation exhausted',409);
  await c.env.DB.prepare('INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) VALUES(?,?,?,?,?,?)').bind(crypto.randomUUID(),'task_approved','task',id,'reward_raw='+amount.toString(),now).run();
  return c.json({ok:true,reward:fmt(amount),multiplier});
});
app.post('/api/admin/bonus',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const body=await c.req.json().catch(()=>({}));
  let amount:bigint;try{amount=parseAmount(body.amount)}catch(e){return jsonError(c,e instanceof Error?e.message:'Invalid amount');}
  let wallet:string;try{wallet=rawAddress(body.wallet)}catch{return jsonError(c,'Invalid wallet address');}
  const user=await c.env.DB.prepare('SELECT id FROM users WHERE wallet_raw=? AND wallet_status=?').bind(wallet,'approved').first() as any;
  if(!user)return jsonError(c,'Approved wallet not found',404);
  const ref=crypto.randomUUID(),now=nowSec();
  const results=await c.env.DB.batch([
    c.env.DB.prepare("UPDATE pool_state SET distributed_raw=CAST(distributed_raw AS INTEGER)+? WHERE id=1 AND CAST(total_raw AS INTEGER)-CAST(distributed_raw AS INTEGER)-CAST(reserved_raw AS INTEGER)>=? AND EXISTS(SELECT 1 FROM users WHERE id=? AND wallet_status='approved')").bind(amount.toString(),amount.toString(),user.id),
    c.env.DB.prepare("INSERT INTO pool_ledger(id,event_type,user_id,amount_raw,reference_id,created_at) SELECT ?,'manual_bonus',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),user.id,amount.toString(),ref,now),
    c.env.DB.prepare("UPDATE reward_balances SET available_raw=CAST(available_raw AS INTEGER)+?,total_earned_raw=CAST(total_earned_raw AS INTEGER)+? WHERE user_id=? AND changes()=1 AND EXISTS(SELECT 1 FROM pool_ledger WHERE event_type='manual_bonus' AND reference_id=?)").bind(amount.toString(),amount.toString(),user.id,ref)
  ]);
  if(results[0]?.meta?.changes!==1||results[1]?.meta?.changes!==1)return jsonError(c,'Mining allocation limit exceeded',409);
  await c.env.DB.prepare("INSERT INTO admin_audit(id,action,target_type,target_id,details,created_at) VALUES(?,'manual_bonus','user',?,?,?)").bind(crypto.randomUUID(),user.id,'reward_raw='+amount.toString(),now).run();
  return c.json({ok:true});
});

async function sendPresaleEmail(env:Bindings,subject:string,html:string){
  if(!env.RESEND_API_KEY||!env.PRESALE_NOTIFY_EMAIL||!env.PRESALE_FROM_EMAIL)return false;
  try{
    const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{'Authorization':'Bearer '+env.RESEND_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({from:env.PRESALE_FROM_EMAIL,to:[env.PRESALE_NOTIFY_EMAIL],subject,html})});
    return r.ok;
  }catch{return false;}
}
function safeText(v:unknown,max=500){return String(v??'').replace(/[<>]/g,'').slice(0,max);}
app.post('/api/presale/orders',async c=>{
  const body=await c.req.json().catch(()=>({}));
  if(body.website)return jsonError(c,'Invalid request',400);
  let amount:bigint;try{amount=BigInt(String(body.amount||''));}catch{return jsonError(c,'Enter a whole IFZI amount',400);}
  if(amount<1n||amount>10000000n)return jsonError(c,'Amount must be between 1 and 10,000,000 IFZI',400);
  let wallet:string;try{wallet=rawAddress(String(body.wallet||''));}catch{return jsonError(c,'Enter a valid TON wallet address',400);}
  const asset=String(body.asset||'TON').toUpperCase();
  if(!['TON','USDT','OTHER'].includes(asset))return jsonError(c,'Unsupported settlement asset',400);
  const offer=safeText(body.offer,900),note=safeText(body.note,700);
  const id=crypto.randomUUID(),now=nowSec();
  const offerText=[offer,note].filter(Boolean).join(' | ').slice(0,900)||null;
  const recent=await c.env.DB.prepare("SELECT COUNT(*) AS n FROM presale_orders WHERE buyer_wallet_raw=? AND created_at>?").bind(wallet,now-86400).first() as any;
  if(Number(recent?.n||0)>=3)return jsonError(c,'Order limit reached for this wallet. Contact the project owner directly.',429);
  await c.env.DB.prepare("INSERT INTO presale_orders(id,amount_raw,buyer_wallet_raw,settlement_asset,offer_text,status,created_at,updated_at) VALUES(?,?,?,?,?,'new',?,?)").bind(id,(amount*UNIT).toString(),wallet,asset,offerText,now,now).run();
  const html='<h2>New IFZI private allocation inquiry</h2><p><b>Order:</b> '+id+'</p><p><b>Amount:</b> '+amount.toString()+' IFZI</p><p><b>Buyer wallet:</b> '+wallet+'</p><p><b>Preferred asset:</b> '+asset+'</p><p><b>Offer / note:</b> '+(offerText||'—')+'</p><p>Open the IFZI Admin page to review this inquiry. Do not treat this email as payment confirmation.</p>';
  const notified=await sendPresaleEmail(c.env,'New IFZI private sale inquiry · '+amount.toString()+' IFZI',html);
  return c.json({ok:true,id,status:'new',email_notified:notified});
});
app.post('/api/presale/orders/:id/payment',async c=>{
  const id=c.req.param('id'),body=await c.req.json().catch(()=>({}));
  const hash=String(body.txHash||'').trim().toLowerCase();
  if(!/^[0-9a-f]{64}$/.test(hash))return jsonError(c,'Transaction hash must be 64 hexadecimal characters');
  const order=await c.env.DB.prepare('SELECT * FROM presale_orders WHERE id=?').bind(id).first() as any;
  if(!order)return jsonError(c,'Order not found',404);
  if(order.status!=='awaiting_payment')return jsonError(c,'This order is not awaiting a TON payment',409);
  if(order.settlement_asset!=='TON')return jsonError(c,'Automatic verification is currently available for TON only. Contact the owner for USDT or other assets.',400);
  if(!order.agreed_amount_nano)return jsonError(c,'The owner has not issued a payment quote yet',409);
  const base=(c.env.TONAPI_BASE||'https://tonapi.io').replace(/\/$/,'');
  let tx:any;try{const r=await fetch(base+'/v2/blockchain/transactions/'+hash);if(!r.ok)return jsonError(c,'Transaction not found on TON Mainnet',404);tx=await r.json();}catch{return jsonError(c,'TON Mainnet lookup failed',503);}
  const msg=tx?.in_msg;
  if(tx?.success!==true||!msg?.source||!msg?.destination)return jsonError(c,'Transaction is not a successful incoming TON payment');
  let sender:string,destination:string,treasury:string;
  try{sender=rawAddress(msg.source);destination=rawAddress(msg.destination);treasury=rawAddress(c.env.PRESALE_TREASURY);}catch{return jsonError(c,'Transaction address data is invalid');}
  if(destination!==treasury)return jsonError(c,'Payment destination does not match the official IFZI treasury');
  if(sender!==order.buyer_wallet_raw)return jsonError(c,'Payment sender does not match the wallet on this order');
  if(BigInt(msg.value||'0')!==BigInt(order.agreed_amount_nano))return jsonError(c,'Payment amount does not exactly match the agreed TON quote');
  if(Number(tx.utime||0)<Number(order.created_at||0))return jsonError(c,'Payment must be made after this order was created');
  try{await c.env.DB.prepare("UPDATE presale_orders SET status='payment_verified',payment_tx_hash=?,payment_amount_nano=?,updated_at=? WHERE id=? AND status='awaiting_payment'").bind(hash,String(msg.value),nowSec(),id).run();
    const check=await c.env.DB.prepare('SELECT payment_tx_hash FROM presale_orders WHERE id=?').bind(id).first() as any;
    if(check?.payment_tx_hash!==hash)return jsonError(c,'Order payment was already updated',409);
  }catch{return jsonError(c,'This transaction may already be linked to another order',409);}
  await sendPresaleEmail(c.env,'IFZI payment verified · order '+id,'<h2>IFZI TON payment verified</h2><p><b>Order:</b> '+id+'</p><p><b>Amount:</b> '+fmt(order.amount_raw)+' IFZI</p><p><b>TON tx:</b> '+hash+'</p><p>Manual approval and token delivery are still required.</p>');
  return c.json({ok:true,status:'payment_verified',message:'TON Mainnet payment verified. The project owner must still approve delivery.'});
});
app.get('/api/admin/presale/orders',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const rows=await c.env.DB.prepare("SELECT * FROM presale_orders WHERE status!='delivered' ORDER BY created_at ASC LIMIT 200").all();
  return c.json({items:(rows.results||[]).map((x:any)=>({...x,amount:fmt(x.amount_raw)}))});
});
app.post('/api/admin/presale/orders/:id/quote',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const id=c.req.param('id'),body=await c.req.json().catch(()=>({}));
  const order=await c.env.DB.prepare('SELECT * FROM presale_orders WHERE id=?').bind(id).first() as any;
  if(!order)return jsonError(c,'Order not found',404);
  if(order.settlement_asset!=='TON')return jsonError(c,'Automated quote verification is only enabled for TON orders. Handle this asset manually and verify on-chain.',400);
  const value=String(body.tonAmount||'');
  if(!/^\d{1,9}(\.\d{1,9})?$/.test(value))return jsonError(c,'Enter a valid TON amount');
  const [whole,frac='']=value.split('.');
  const nano=(BigInt(whole)*1000000000n+BigInt((frac+'000000000').slice(0,9))).toString();
  if(BigInt(nano)<=0n)return jsonError(c,'TON quote must be greater than zero');
  await c.env.DB.prepare("UPDATE presale_orders SET agreed_amount_nano=?,status='awaiting_payment',updated_at=? WHERE id=? AND status='new'").bind(nano,nowSec(),id).run();
  await sendPresaleEmail(c.env,'IFZI quote issued · order '+id,'<h2>IFZI order quote issued</h2><p>Order '+id+' is awaiting '+value+' TON. Share the official treasury address and order ID with the buyer directly.</p>');
  return c.json({ok:true,status:'awaiting_payment',tonAmount:value});
});
app.post('/api/admin/presale/orders/:id/:action',async c=>{
  if(!await requireAdmin(c))return jsonError(c,'Admin unauthorized',401);
  const id=c.req.param('id'),action=c.req.param('action'),body=await c.req.json().catch(()=>({}));
  const order=await c.env.DB.prepare('SELECT * FROM presale_orders WHERE id=?').bind(id).first() as any;
  if(!order)return jsonError(c,'Order not found',404);
  const now=nowSec();
  if(action==='approve'){
    if(order.status!=='payment_verified')return jsonError(c,'Only a verified payment can be approved',409);
    await c.env.DB.prepare("UPDATE presale_orders SET status='approved',updated_at=? WHERE id=? AND status='payment_verified'").bind(now,id).run();
  }else if(action==='manual-verify'){
    if(order.settlement_asset==='TON')return jsonError(c,'TON orders must use automatic on-chain verification',400);
    const hash=safeText(body.txHash,160);
    if(hash.length<20)return jsonError(c,'Enter the externally verified transaction hash');
    await c.env.DB.prepare("UPDATE presale_orders SET status='payment_verified',payment_tx_hash=?,updated_at=? WHERE id=? AND status='new'").bind(hash,now,id).run();
  }else if(action==='deliver'){
    if(order.status!=='approved')return jsonError(c,'Approve the order before recording delivery',409);
    const hash=safeText(body.txHash,160);
    if(hash.length<20)return jsonError(c,'Enter the outgoing IFZI transaction hash');
    await c.env.DB.prepare("UPDATE presale_orders SET status='delivered',outgoing_tx_hash=?,updated_at=? WHERE id=? AND status='approved'").bind(hash,now,id).run();
  }else if(action==='reject'){
    if(['delivered','rejected'].includes(order.status))return jsonError(c,'This order can no longer be rejected',409);
    await c.env.DB.prepare("UPDATE presale_orders SET status='rejected',admin_note=?,updated_at=? WHERE id=?").bind(safeText(body.note,500),now,id).run();
  }else return jsonError(c,'Unknown action');
  await sendPresaleEmail(c.env,'IFZI order status updated · '+id,'<p>Order '+id+' status changed to '+action+'. Check Admin.html for details.</p>');
  return c.json({ok:true});
});


function requiredEnv(name: string, fallback = ''): string {
  return Deno.env.get(name) ?? fallback;
}
const env: Bindings = {
  DB: new PgD1Compat(requiredEnv('SUPABASE_DB_URL') || requiredEnv('DB_CONNECTION_URL')),
  SITE_ORIGIN: requiredEnv('SITE_ORIGIN', 'https://fahwaofficial.github.io'),
  SITE_DOMAIN: requiredEnv('SITE_DOMAIN', 'fahwaofficial.github.io'),
  JWT_SECRET: requiredEnv('JWT_SECRET'),
  ADMIN_SECRET: requiredEnv('ADMIN_SECRET'),
  TELEGRAM_BOT_TOKEN: requiredEnv('TELEGRAM_BOT_TOKEN'),
  JETTON_MASTER: requiredEnv('JETTON_MASTER', 'EQB9KGhnd0PA00ml_eXZoVrQKWrcxRv3NN3LNWoQp_RqDaA0'),
  JETTON_DECIMALS: requiredEnv('JETTON_DECIMALS', '9'),
  MINING_POOL_IFZI: requiredEnv('MINING_POOL_IFZI', '8400000'),
  MIN_WITHDRAW_IFZI: requiredEnv('MIN_WITHDRAW_IFZI', '10000'),
  TONAPI_BASE: requiredEnv('TONAPI_BASE', 'https://tonapi.io'),
  TON_BOOST_RECEIVER: requiredEnv('TON_BOOST_RECEIVER'),
  TON_BOOST_AMOUNT_NANO: requiredEnv('TON_BOOST_AMOUNT_NANO', '50000000'),
  TON_BOOST_REWARD_IFZI: requiredEnv('TON_BOOST_REWARD_IFZI', '5000'),
  TASK_REWARD_IFZI: requiredEnv('TASK_REWARD_IFZI', '1000'),
  DAILY_CHECKIN_REWARD_IFZI: requiredEnv('DAILY_CHECKIN_REWARD_IFZI', '10'),
  PRESALE_TREASURY: requiredEnv('PRESALE_TREASURY'),
  RESEND_API_KEY: requiredEnv('RESEND_API_KEY'),
  PRESALE_NOTIFY_EMAIL: requiredEnv('PRESALE_NOTIFY_EMAIL'),
  PRESALE_FROM_EMAIL: requiredEnv('PRESALE_FROM_EMAIL')
};
Deno.serve(async (request: Request) => {
  try {
    // Normalize pathname variants exposed by Supabase's gateway/runtime.
    // Depending on routing, the function may receive the full gateway path,
    // the function-name prefix, or an already-stripped path.
    const requestUrl = new URL(request.url);
    for (const prefix of ['/functions/v1/ifzi-api', '/ifzi-api']) {
      if (requestUrl.pathname === prefix || requestUrl.pathname.startsWith(prefix + '/')) {
        requestUrl.pathname = requestUrl.pathname.slice(prefix.length) || '/';
        break;
      }
    }
    if (request.method === 'GET' && requestUrl.pathname === '/health') {
      return new Response(JSON.stringify({ok:true,service:'ifzi-mining-api',probe:'edge-bundle',ts:Date.now()}), {
        status:200,
        headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store','access-control-allow-origin':'*'}
      });
    }
    const routedRequest = requestUrl.href === request.url
      ? request
      : new Request(requestUrl, request);
    return await app.fetch(routedRequest, env);
  } catch (error) {
    const requestId = crypto.randomUUID();
    console.error('IFZI Supabase Edge Function uncaught exception', {
      requestId, method: request.method, path: new URL(request.url).pathname, error
    });
    return new Response(JSON.stringify({ error: 'Internal server error', request_id: requestId }), {
      status: 500,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'Content-Type, Authorization, x-admin-secret',
        'access-control-max-age': '86400'
      }
    });
  }
});
