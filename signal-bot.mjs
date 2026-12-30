// Signal Desk bot: runs the same rules as the app and pushes BUY / SELL HALF / SELL alerts to your phone.
// v10.1: TREND SCORE, 85% cutoff. Pre-market to after hours, no limit on options signals. BOT CHECK health report. SPY and QQQ dip alert (paper), practice BUY signals, SPY and QQQ backtest.
// v3.5: ready for live options data. Uses the live bid/ask when the plan sends it, and the test push says LIVE or DELAYED.
// v3.3: option prices are moved from 15 minutes ago to now, using the live stock price.
// v3.2: $500 account setup. Lower-priced stocks, 1 contract, $250 most per trade, one automatic trade open at a time, $100 planned loss a day.
// v3.1: no new trades before 10:00 ET (options data is 15 min late), and a signal without a contract no longer uses up a trade.
// v3: optional automatic orders through TradersPost.
// v2: contract on every BUY without bid/ask data, contract count, early warnings, trailing stop, missed-exit catch-up, market holidays.
// Phone: install the free "ntfy" app and subscribe to the same topic name.
import fs from 'node:fs';
import {execSync} from 'node:child_process';

const env = process.env;
const CFG = {
  key: env.POLYGON_KEY || '',
  rest: (env.REST_URL || 'https://api.polygon.io').replace(/\/$/, ''),
  topic: env.NTFY_TOPIC || '',
  watch: (env.WATCHLIST || 'INTC,UBER,BAC,PFE,SOFI,F,HOOD,WFC,DAL,GM').split(',').map(s => s.trim().toUpperCase()).filter(Boolean),
  tf: env.TF || '15m',          // 5m | 15m | 1h | 1D
  min: +(env.MIN_SCORE || 65),
  maxT: +(env.MAX_TRADES || 3),
  maxL: +(env.MAX_LOSSES || 2),
  state: env.STATE_FILE || './signal-bot-state.json',
  dry: env.DRY_RUN === '1',     // print alerts instead of pushing
  // Unusual options activity (high volume + high open interest)
  uoa: env.UOA !== '0',
  uoaWatch: (env.UOA_WATCHLIST || 'SPY,QQQ,IWM,AAPL,NVDA,TSLA,AMD,META,AMZN,MSFT,GOOGL,PLTR,HOOD,INTC,MU,AVGO').split(',').map(s => s.trim().toUpperCase()).filter(Boolean),
  uoaVol: +(env.UOA_MIN_VOLUME || 2000),
  uoaOI: +(env.UOA_MIN_OI || 1000),
  uoaRatio: +(env.UOA_MIN_RATIO || 1),
  uoaPrem: +(env.UOA_MIN_PREMIUM || 250000),
  uoaDte: +(env.UOA_MAX_DTE || 45),
  uoaMax: +(env.UOA_MAX_PER_TICKER || 5),
  uoaMaxScan: +(env.UOA_MAX_PER_SCAN || 4),
  // Market movers: pumping / dumping stocks incl. penny stocks (free Alpaca screener + FINRA short volume)
  alpKey: env.ALPACA_KEY || '', alpSecret: env.ALPACA_SECRET || '',
  movPct: +(env.MOVER_MIN_PCT || 15),
  movMinPrice: +(env.MOVER_MIN_PRICE || 0.5),
  movMinVol: +(env.MOVER_MIN_AVG_VOLUME || 300000),
  // 0DTE lotto: cheap same-day calls/puts on confirmed morning breakouts, hard daily budget
  lotto: env.LOTTO !== '0',
  lottoBudget: +(env.LOTTO_BUDGET || 500),
  lottoTickets: +(env.LOTTO_TICKETS || 2),
  lottoWatch: (env.LOTTO_WATCHLIST || 'SPY,QQQ,IWM,TSLA,NVDA,AAPL,AMZN,META,AMD,MSFT,GOOGL').split(',').map(s => s.trim().toUpperCase()).filter(Boolean),
  lottoMin: +(env.LOTTO_MIN_PRICE || 0.10),
  lottoMax: +(env.LOTTO_MAX_PRICE || 0.80),
  // v2 options plan
  risk: +(env.RISK_PER_TRADE || 100),        // most dollars to lose at the stop, used for the contract count
  maxCost: +(env.MAX_COST || 250) ,          // most dollars to pay for one trade
  minOpt: +(env.OPT_MIN_PRICE || 0.5),       // skip options so cheap that spread and fees eat the trade
  dteMin: +(env.OPT_DTE_MIN || 0), dteMax: +(env.OPT_DTE_MAX || 0), // 0 = automatic: 7-30 days for 5m/15m charts, 28-60 for 1h/1D
  optOI: +(env.OPT_MIN_OI || 500), optVol: +(env.OPT_MIN_VOLUME || 50),
  // v3 automatic orders through TradersPost. Off unless the TRADERSPOST_WEBHOOK secret exists. Use a PAPER subscription first.
  tp: (env.TRADERSPOST_WEBHOOK || '').trim(),
  start: +(env.TRADE_START_MIN || 600),      // minutes after midnight ET, 600 = 10:00 AM ET = 7:00 AM PT
  autoQty: +(env.AUTO_MAX_CONTRACTS || 1),   // most contracts per order
  autoDay: +(env.AUTO_DAILY_LOSS || 100),    // no new orders once today's planned losses would pass this
  autoStop: +(env.AUTO_STOP_PCT || 35),      // stop order on the option itself, a backup to the stock-based exits
  early: env.EARLY_EXIT !== '0',             // 0 = send early warnings but never SELL ALL on them
};
const S = { min: CFG.min };
const TF = { '5m': { min: 5, days: 10, mult: 5, span: 'minute', swing: false }, '15m': { min: 15, days: 20, mult: 15, span: 'minute', swing: false }, '1h': { min: 60, days: 60, mult: 1, span: 'hour', swing: true }, '1D': { min: 1440, days: 420, mult: 1, span: 'day', swing: true } };
if (!TF[CFG.tf]) throw new Error('TF must be 5m, 15m, 1h or 1D');

/* ---------- engine (identical rules to the app) ---------- */
const ema=(a,n)=>{const k=2/(n+1),o=[a[0]];for(let i=1;i<a.length;i++)o[i]=a[i]*k+o[i-1]*(1-k);return o};
const sma=(a,n)=>{const o=[];let s=0;for(let i=0;i<a.length;i++){s+=a[i];if(i>=n)s-=a[i-n];o[i]=i>=n-1?s/n:a[i]}return o};
function rsi(c,n=14){const o=Array(c.length).fill(50);let g=0,l=0;for(let i=1;i<c.length;i++){const d=c[i]-c[i-1],up=Math.max(d,0),dn=Math.max(-d,0);if(i<=n){g+=up/n;l+=dn/n}else{g=(g*(n-1)+up)/n;l=(l*(n-1)+dn)/n}if(i>=n)o[i]=l===0?100:100-100/(1+g/l)}return o}
function atr(h,l,c,n=14){const o=[h[0]-l[0]];for(let i=1;i<c.length;i++){const tr=Math.max(h[i]-l[i],Math.abs(h[i]-c[i-1]),Math.abs(l[i]-c[i-1]));o[i]=i<n?(o[i-1]*i+tr)/(i+1):(o[i-1]*(n-1)+tr)/n}return o}
function adx(h,l,c,n=14){const L=c.length,pd=Array(L).fill(0),md=Array(L).fill(0),ax=Array(L).fill(0);let tr=0,p=0,m=0,a=0;for(let i=1;i<L;i++){const u=h[i]-h[i-1],d=l[i-1]-l[i],t=Math.max(h[i]-l[i],Math.abs(h[i]-c[i-1]),Math.abs(l[i]-c[i-1]));const P=u>d&&u>0?u:0,M=d>u&&d>0?d:0;tr=tr-tr/n+t;p=p-p/n+P;m=m-m/n+M;pd[i]=tr?100*p/tr:0;md[i]=tr?100*m/tr:0;const dx=pd[i]+md[i]?100*Math.abs(pd[i]-md[i])/(pd[i]+md[i]):0;a=i<n*2?(a*(i-1)+dx)/i:(a*(n-1)+dx)/n;ax[i]=a}return{pd,md,ax}}
const nyDay=t=>new Date(t).toLocaleDateString('en-US',{timeZone:'America/New_York'});
function vwap(B){const o=[];let pv=0,v=0,d='';B.forEach((b,i)=>{const dd=nyDay(b.t);if(dd!==d){pv=0;v=0;d=dd}const tp=(b.h+b.l+b.c)/3;pv+=tp*b.v;v+=b.v;o[i]=v?pv/v:b.c});return o}
const erf=x=>{const s=Math.sign(x);x=Math.abs(x);const t=1/(1+.3275911*x);return s*(1-(((((1.061405429*t-1.453152027)*t)+1.421413741)*t-.284496736)*t+.254829592)*t*Math.exp(-x*x))};
const N=x=>.5*(1+erf(x/Math.SQRT2));
function bs(S0,K,T,v,call,r=.045){T=Math.max(T,1/365/24);const d1=(Math.log(S0/K)+(r+v*v/2)*T)/(v*Math.sqrt(T)),d2=d1-v*Math.sqrt(T);const p=call?S0*N(d1)-K*Math.exp(-r*T)*N(d2):K*Math.exp(-r*T)*N(-d2)-S0*N(-d1);return{p:Math.max(p,0),d:call?N(d1):N(d1)-1}}
function analyze(B,swing){
  const c=B.map(b=>b.c),h=B.map(b=>b.h),l=B.map(b=>b.l),o=B.map(b=>b.o),v=B.map(b=>b.v);
  const e9=ema(c,9),e21=ema(c,21),e50=ema(c,50),R=rsi(c),A=atr(h,l,c),D=adx(h,l,c);
  const m=ema(c,12).map((x,i)=>x-ema(c,26)[i]),sg=ema(m,9),hist=m.map((x,i)=>x-sg[i]);
  const ref=swing?sma(c,20):vwap(B),va=sma(v,20);
  const obv=[0];for(let i=1;i<c.length;i++)obv[i]=obv[i-1]+(c[i]>c[i-1]?v[i]:c[i]<c[i-1]?-v[i]:0);
  const factors=(i,dir)=>{const L=dir>0;return[
    ['Trend: price vs 50 EMA',20,L?c[i]>e50[i]:c[i]<e50[i]],
    ['Momentum: 9 EMA vs 21 EMA',20,L?e9[i]>e21[i]:e9[i]<e21[i]],
    ['MACD histogram building',15,L?hist[i]>0&&hist[i]>hist[i-1]:hist[i]<0&&hist[i]<hist[i-1]],
    ['RSI in thrust zone',15,L?R[i]>=50&&R[i]<=70:R[i]<=50&&R[i]>=30],
    [swing?'Price vs 20 SMA':'Price vs VWAP',10,L?c[i]>ref[i]:c[i]<ref[i]],
    ['Volume >= 1.5x 20-bar avg',10,v[i]>=1.5*va[i]],
    ['ADX > 20 with direction',10,D.ax[i]>20&&(L?D.pd[i]>D.md[i]:D.md[i]>D.pd[i])]]};
  const bounceF=(i,dir)=>{const L=dir>0,lo=Math.min(...R.slice(i-5,i+1)),hi=Math.max(...R.slice(i-5,i+1));return[
    [L?'RSI was < 30 in last 5 bars':'RSI was > 70 in last 5 bars',30,L?lo<30:hi>70],
    [L?'Close above prior bar high':'Close below prior bar low',20,L?c[i]>h[i-1]:c[i]<l[i-1]],
    [L?'Green candle':'Red candle',10,L?c[i]>o[i]:c[i]<o[i]],
    ['Volume >= 1.5x 20-bar avg',20,v[i]>=1.5*va[i]],
    ['MACD histogram turning',20,L?hist[i]>hist[i-1]:hist[i]<hist[i-1]]]};
  const sc=f=>f.reduce((s,x)=>s+(x[2]?x[1]:0),0);
  const sigs=[];let lastL=-99,lastS=-99;
  for(let i=60;i<B.length;i++){
    const up=(e9[i]>e21[i]&&e9[i-1]<=e21[i-1])||(hist[i]>0&&hist[i-1]<=0&&e9[i]>e21[i]);
    const dn=(e9[i]<e21[i]&&e9[i-1]>=e21[i-1])||(hist[i]<0&&hist[i-1]>=0&&e9[i]<e21[i]);
    const cands=[];
    if(up)cands.push([1,'Trend',factors(i,1)]);if(dn)cands.push([-1,'Trend',factors(i,-1)]);
    const bl=bounceF(i,1),bs_=bounceF(i,-1);if(bl[0][2]&&bl[1][2])cands.push([1,'Bounce',bl]);if(bs_[0][2]&&bs_[1][2])cands.push([-1,'Fade',bs_]);
    for(const [dir,kind,f] of cands){const s=sc(f);if(s<S.min)continue;if(dir>0&&i-lastL<5)continue;if(dir<0&&i-lastS<5)continue;
      const e=c[i],r=1.5*A[i];sigs.push({i,t:B[i].t,dir,kind,score:s,f,entry:e,stop:e-dir*r,t1:e+dir*r,t2:e+dir*2*r,rvol:va[i]?v[i]/va[i]:1,obvOk:dir>0?obv[i]>obv[i-10]:obv[i]<obv[i-10]});if(dir>0)lastL=i;else lastS=i}
  }
  const n=B.length-1;return{sigs,now:{long:sc(factors(n,1)),short:sc(factors(n,-1))},atr:A[n]};
}

/* ---------- data ---------- */
const ymd=d=>d.toLocaleDateString('en-CA',{timeZone:'America/New_York'});
async function api(path,q={},tries=3){const u=new URL(CFG.rest+path);Object.entries({...q,apiKey:CFG.key}).forEach(([k,v])=>u.searchParams.set(k,v));const r=await fetch(u);if(r.status===429&&tries>0){await sleep(13000);return api(path,q,tries-1)}if(!r.ok)throw new Error(`${r.status} ${(await r.text()).slice(0,140)}`);return r.json()}
const ALP_TF={'1m':'1Min','5m':'5Min','15m':'15Min','1h':'1Hour','1D':'1Day'};
async function alpBars(tk,tfKey,days){const start=new Date(Date.now()-days*864e5).toISOString();let out=[],token=null,pages=0;
  do{const q={symbols:tk,timeframe:ALP_TF[tfKey],start,limit:10000,adjustment:'split',feed:'iex'};if(token)q.page_token=token;
    const j=await alp('/v2/stocks/bars',q);for(const b of ((j.bars||{})[tk]||[]))out.push({t:new Date(b.t).getTime(),o:b.o,h:b.h,l:b.l,c:b.c,v:b.v});token=j.next_page_token}while(token&&++pages<10);
  return out}
async function bars(tk){if(CFG.alpKey){try{const B=await alpBars(tk,CFG.tf,TF[CFG.tf].days);if(B.length>=70)return B}catch(e){console.error('alpaca bars',tk,e.message)}}
  return polyBars(tk)}
async function polyBars(tk){const c=TF[CFG.tf],to=new Date(),fr=new Date(Date.now()-c.days*864e5);
  const j=await api(`/v2/aggs/ticker/${encodeURIComponent(tk)}/range/${c.mult}/${c.span}/${ymd(fr)}/${ymd(to)}`,{adjusted:'true',sort:'asc',limit:50000});
  return(j.results||[]).map(r=>({t:r.t,o:r.o,h:r.h,l:r.l,c:r.c,v:r.v}))}
const closedOnly=B=>{const now=Date.now();if(CFG.tf==='1D')return B.filter(b=>nyDay(b.t)!==nyDay(now));const step=TF[CFG.tf].min*60000;return B.filter(b=>b.t+step<=now)};
const optPrice=r=>{seeLive(r);const q=r.last_quote||{},lt=r.last_trade||{},day=r.day||{};if(q.bid>0&&q.ask>0)return{mid:(q.bid+q.ask)/2,sp:(q.ask-q.bid)/((q.bid+q.ask)/2)};
  return{mid:day.volume>0?(lt.price||day.close||0):0,sp:null}};// plans without quotes still return the last trade
const dteDays=e=>Math.round((new Date(e+'T12:00:00Z')-new Date(ymd(new Date())+'T12:00:00Z'))/864e5);
async function pickContract(tk,s){try{const swing=TF[CFG.tf].swing,now=Date.now(),lo=CFG.dteMin||(swing?28:7),hi=CFG.dteMax||(swing?60:30),call=s.dir>0;
  let j=await api(`/v3/snapshot/options/${encodeURIComponent(tk)}`,{'expiration_date.gte':ymd(new Date(now+lo*864e5)),'expiration_date.lte':ymd(new Date(now+hi*864e5)),'strike_price.gte':(s.entry*(s.itm?.85:.92)).toFixed(2),'strike_price.lte':(s.entry*(s.itm?1.15:1.08)).toFixed(2),limit:250});
  const all=[...(j.results||[])];let pages=0;while(j.next_url&&++pages<12){j=await getUrl(j.next_url);all.push(...(j.results||[]))}
  const flow={c:0,p:0,tot:0};for(const r of all){const vv=(r.day||{}).volume||0,ty=(r.details||{}).contract_type;if(ty==='call')flow.c+=vv;else if(ty==='put')flow.p+=vv;flow.tot+=vv}
  // The last option trade is about 15 minutes old. Move it to now by the stock's move since that trade.
  let M=[];if(CFG.alpKey)try{M=await alpBars(tk,'1m',1)}catch(e){console.error('live price',tk,e.message)}
  const fresh=M.length>1&&Date.now()-M.at(-1).t<6*60000,sNow=fresh?M.at(-1).c:s.entry;
  const toNow=(r,mid,sp)=>{if(sp!=null||!fresh||!(mid>0))return mid;const d=r.details,ts=(r.last_trade||{}).sip_timestamp/1e6||Date.now()-15*60000,x=M.filter(b=>b.t<=ts).at(-1);if(!x)return mid;
    const T=Math.max(dteDays(d.expiration_date),.5)/365,f=S=>bs(S,d.strike_price,T,r.implied_volatility,call).p;return Math.max(.01,Math.round(100*(mid+f(sNow)-f(x.c)))/100)};
  const mid0=(lo+hi)/2,rows=all.filter(r=>(r.details||{}).contract_type===(call?'call':'put')&&r.implied_volatility>0).map(r=>{const d=r.details,{mid:last,sp}=optPrice(r),mid=toNow(r,last,sp),T=Math.max(dteDays(d.expiration_date),.5)/365,dl=(r.greeks||{}).delta??bs(s.entry,d.strike_price,T,r.implied_volatility,call).d,vol=(r.day||{}).volume||0,oi=r.open_interest||0;
    return{d,dl,mid,last,sp,vol,oi,T,iv:r.implied_volatility,rank:Math.abs(Math.abs(dl)-(s.itm?.75:.55))*8+(sp||0)*20+Math.abs(dteDays(d.expiration_date)-mid0)/(hi-lo+1)-Math.log10(oi+1)-Math.log10(vol+1)}})
    .filter(x=>Math.abs(x.dl)>=(s.itm?.65:.45)&&Math.abs(x.dl)<=(s.itm?.85:.7)&&x.mid>=CFG.minOpt&&x.mid*100<=CFG.maxCost&&x.oi>=CFG.optOI&&x.vol>=CFG.optVol&&(x.sp==null||x.sp<=.1)).sort((a,b)=>a.rank-b.rank);
  const b=rows[0];if(!b){const side=all.filter(r=>(r.details||{}).contract_type===(call?'call':'put'));
    return{none:`${all.length} contracts loaded, ${side.length} ${call?'calls':'puts'}, ${side.filter(r=>r.implied_volatility>0).length} with IV, ${side.filter(r=>optPrice(r).mid>0).length} with a price, ${side.filter(r=>optPrice(r).mid>=CFG.minOpt&&optPrice(r).mid*100<=CFG.maxCost).length} costing $${CFG.minOpt*100}-$${CFG.maxCost}, ${side.filter(r=>((r.day||{}).volume||0)>=CFG.optVol).length} with volume ${CFG.optVol}+, ${side.filter(r=>(r.open_interest||0)>=CFG.optOI).length} with open interest ${CFG.optOI}+`}}
  const K=b.d.strike_price,hold=(swing?3:.25)/365,base=Math.max(bs(sNow,K,b.T,b.iv,call).p,.01),v=x=>b.mid*bs(x,K,b.T-hold,b.iv,call).p/base;
  const o={label:`${fmtExp(b.d.expiration_date)} $${K} ${call?'Call':'Put'}`,sym:b.d.ticker,K,dte:dteDays(b.d.expiration_date),iv:b.iv,exp:b.d.expiration_date,mid:b.mid,last:b.last,live:b.sp!=null||fresh,sNow,sp:b.sp,v1:v(s.t1),v2:v(s.t2),vs:v(s.stop),delta:b.dl,oi:b.oi,vol:b.vol,flow};
  const fee=b.mid*(b.sp??.05),loss=100*Math.max(b.mid-o.vs+fee,b.mid*.25);// spread included, and never assume a loss under 25%
  o.lossEach=loss;o.qty=Math.min(Math.floor(CFG.risk/loss),Math.floor(CFG.maxCost/(b.mid*100)));o.rr=(o.v2-b.mid-fee)/(b.mid-o.vs+fee);return o}catch(e){console.error('contract',tk,e.message);return{none:'options data error: '+e.message.replace(/apiKey=[^&\s]+/g,'').slice(0,90)}}}
function volCheck(s,o){let pts=0;const parts=[`${tkName(s)}volume ${s.rvol.toFixed(1)}x avg`];if(s.rvol>=1.5)pts++;
  parts.push(`OBV ${s.obvOk?'confirms':'disagrees'}`);if(s.obvOk)pts++;
  if(o&&o.flow&&o.flow.tot>0){const pct=Math.round(100*(s.dir>0?o.flow.c:o.flow.p)/o.flow.tot);parts.push(`${s.dir>0?'calls':'puts'} ${pct}% of options volume`);if(pct>=55)pts++;
    parts.push(`strike vol ${o.vol.toLocaleString()} / OI ${o.oi.toLocaleString()}`);if(o.oi>0&&o.vol>=.5*o.oi)pts++}
  const max=o&&o.flow&&o.flow.tot>0?4:2,g=pts>=max-1&&pts>=2?'STRONG':pts>=Math.ceil(max/2)?'OK':'WEAK';
  return `Volume: ${g} (${parts.join(', ')})`+(g==='WEAK'?'\nWeak volume: skip it or use half size.':'')}
const tkName=s=>'stock ';
const fmtExp=e=>new Date(e+'T12:00:00Z').toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC'});
const $$=x=>'$'+(+x).toFixed(2);
/* ---------- trade plan: buy price, stop loss, profit % ---------- */
const fp=x=>(+x)<1?(+x).toFixed(4):(+x).toFixed(2);
const pctTxt=x=>(x>=0?'+':'')+x.toFixed(0)+'%';
async function dailyATR(tk){try{const D=await alpBars(tk,'1D',60);if(D.length<15)return null;const A=atr(D.map(b=>b.h),D.map(b=>b.l),D.map(b=>b.c));return A[A.length-1]}catch(e){return null}}
function stockPlan(px,dir,atrV,maxPct=12){let r=1.5*(atrV||0);if(!r||!isFinite(r))r=px*.05;r=Math.min(r,px*maxPct/100);return{entry:px,stop:px-dir*r,t1:px+dir*r,t2:px+dir*2*r,riskPct:100*r/px}}
function optPlan(o,pl,call){// o: {K,exp,iv,mid}; option values at the stock's stop/targets, ~1 day of time decay
  if(!o||!o.mid)return null;const iv=o.iv||.6,T=Math.max(dteOf(o.exp),.3)/365,hold=Math.min(1,Math.max(dteOf(o.exp)-.3,0))/365,base=Math.max(bs(pl.entry,o.K,T,iv,call).p,.01),v=x=>o.mid*bs(x,o.K,T-hold,iv,call).p/base;
  const vs=v(pl.stop),v1=v(pl.t1),v2=v(pl.t2);return{mid:o.mid,vs,v1,v2,loss:100*(vs/o.mid-1),g1:100*(v1/o.mid-1),g2:100*(v2/o.mid-1)}}
function planLines(tk,pl,dir,op,label){if(op&&op.loss<=-60)return`NO TRADE PLAN: ${label} is too close to expiration. A normal pullback to ${fp(pl.stop)} would cost about ${Math.abs(op.loss).toFixed(0)}% of it.`;const L=[`TRADE PLAN (${dir>0?'bullish':'bearish'}):`];
  if(op){L.push(`Buy ${label} at: ~$${op.mid.toFixed(2)}`,`Stop loss: ~$${op.vs.toFixed(2)} (${pctTxt(op.loss)}) if ${tk} hits ${fp(pl.stop)}`,`Target 1: ~$${op.v1.toFixed(2)} (${pctTxt(op.g1)}) at ${tk} ${fp(pl.t1)}, sell half`,`Target 2: ~$${op.v2.toFixed(2)} (${pctTxt(op.g2)}) at ${tk} ${fp(pl.t2)}, sell the rest`,`Reward/risk: ${op.loss<0?(op.g2/Math.abs(op.loss)).toFixed(1):'–'} to 1`)}
  L.push(`${op?'Stock levels':'Stock'}: ${dir>0?'buy':'short'} near $${fp(pl.entry)} · stop $${fp(pl.stop)} (-${pl.riskPct.toFixed(1)}% loss) · T1 $${fp(pl.t1)} (+${pl.riskPct.toFixed(1)}%) · T2 $${fp(pl.t2)} (+${(2*pl.riskPct).toFixed(1)}%)`);
  return L.join('\n')}
function buyMsg(tk,s,o){const rp=100*Math.abs(s.entry-s.stop)/s.entry;
  if(!o)return`No option contract passed the checks. Stock levels only.\n${tk} is near $${fp(s.entry)}\nStop loss: $${fp(s.stop)} (-${rp.toFixed(1)}%)\nSell half at: $${fp(s.t1)} (+${rp.toFixed(1)}%)\nSell the rest at: $${fp(s.t2)} (+${(2*rp).toFixed(1)}%)\nReward/risk: 2 to 1\n(${s.kind} setup, score ${s.score})\n${volCheck(s,null)}`;
  const l=100*(o.vs/o.mid-1),g1=100*(o.v1/o.mid-1),g2=100*(o.v2/o.mid-1);
  return`${o.label} (expires in ${o.dte} days)\nBuy: ${o.qty?`${o.qty} contract${o.qty>1?'s':''}`:'SKIP, one contract is over your limits,'} at about $${o.mid.toFixed(2)}, never above $${(o.mid*1.03).toFixed(2)}\nCost: about $${Math.round(o.mid*100*(o.qty||1))} · plan to risk up to $${Math.round(o.lossEach*(o.qty||1))} (your limit is $${CFG.risk})\n${o.sp!=null?'':o.live?`Price is an estimate for right now, with the stock at ${f2(o.sNow)}. Last trade was $${o.last.toFixed(2)} about 15 min ago. Check the live bid/ask and skip if it is over 10% wide.\n`:'Price is the last trade, 15 min old. Check the live bid/ask first.\n'}Stop loss: ~$${o.vs.toFixed(2)} (${pctTxt(l)}) if ${tk} hits ${fp(s.stop)}\nSell half at: ~$${o.v1.toFixed(2)} (${pctTxt(g1)}) when ${tk} hits ${fp(s.t1)}\nSell the rest at: ~$${o.v2.toFixed(2)} (${pctTxt(g2)}) at ${tk} ${fp(s.t2)}\nReward/risk after the spread: ${o.rr.toFixed(1)} to 1${o.rr<1?'. Too small, skip it':''} · stock risk ${rp.toFixed(1)}%\n(${s.kind} setup, score ${s.score}, delta ${o.delta.toFixed(2)})\n${volCheck(s,o)}`}

let LIVE=false;// set when the options plan sends a bid/ask
const seeLive=r=>{if(!LIVE&&r&&r.last_quote&&r.last_quote.ask>0&&!/DELAY/i.test(r.last_quote.timeframe||''))LIVE=true};
/* ---------- automatic orders (TradersPost) ---------- */
const TP_OK=/^https:\/\/webhooks\.traderspost\.io\/trading\/webhook\/[\w-]+\/[\w-]+$/.test(CFG.tp);
const occ=sym=>{const m=/^O:([A-Z]+)(\d{6})([CP])(\d{8})$/.exec(sym||'');return m?`${m[1]} ${m[2]}${m[3]}${+m[4]/1000}`:null};
async function tpSend(body,tries=1){let msg='';for(let i=0;i<tries;i++){if(i)await sleep(3000*i);
    try{const r=await fetch(CFG.tp,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});const j=await r.json().catch(()=>({}));
      if(r.ok&&j.success)return{ok:true};msg=`${r.status} ${j.messageCode||j.message||''}`.trim();if(r.status<500&&r.status!==429)break}catch(e){msg=e.name==='TimeoutError'?'timed out':'no connection'}}// never print the webhook address
  return{ok:false,msg}}
const autoUsed=()=>plans().filter(p=>p.auto&&!(p.st==='closed'&&p.r>=0)).reduce((a,p)=>a+p.auto.risk,0);
// Places one limit buy, or says why not. Entries are sent once and never retried, so a slow reply cannot buy twice.
async function autoBuy(p,o,rec){if(!CFG.tp)return'';if(!TP_OK)return'AUTO: no order. The TRADERSPOST_WEBHOOK secret is not a TradersPost webhook link.';
  if(fs.existsSync('STOP'))return'AUTO: no order. A file named STOP is in your repo.';
  const sym=o&&occ(o.sym);if(!sym)return'AUTO: no order. No contract passed the checks.';if(o.qty<1)return'AUTO: no order. One contract is over your limits.';
  if(!(o.rr>=1))return'AUTO: no order. Reward is smaller than risk after the spread.';if(/has been losing/.test(rec))return'AUTO: no order. This setup has been losing on this ticker.';
  if(activePlans().some(q=>q!==p&&q.auto))return'AUTO: no order. Another automatic trade is still open.';
  if(etMin(Date.now())>=CLOSE-45)return'AUTO: no order. Too close to the market close.';
  const n=Math.min(o.qty,Math.max(1,Math.floor(CFG.autoQty))),lim=Math.floor(o.mid*1.03*100)/100,risk=Math.round(n*lim*CFG.autoStop),left=CFG.autoDay-autoUsed();
  if(risk>left)return`AUTO: no order. It could lose $${risk} and only $${Math.max(0,Math.round(left))} of today's $${CFG.autoDay} loss limit is left.`;
  const gain=p.mode==='bank'?Math.round(100*BANK):p.mode==='run'||p.mode==='eod'?300:Math.max(15,Math.round(100*(o.v2/o.mid-1)));p.auto={sym,n,lim,risk,at:Date.now()};saveSt();
  const now=new Date(),res=CFG.dry?{ok:true}:await tpSend({ticker:sym,action:'buy',orderType:'limit',limitPrice:lim,quantity:n,quantityType:'fixed_quantity',timeInForce:'day',cancelAfter:180,time:now.toISOString(),expiresAt:new Date(+now+60000).toISOString(),stopLoss:{type:'stop',percent:CFG.autoStop},takeProfit:{percent:gain}});
  if(!res.ok){if(/^4/.test(res.msg)){delete p.auto;saveSt()}return`AUTO: order problem (${res.msg}). Check TradersPost before doing anything by hand.`}
  return`AUTO: sent buy ${n} ${sym}, limit $${lim.toFixed(2)}, cancels in 3 minutes if not filled. Backup stop -${CFG.autoStop}%, ${p.mode!=='bank'?'no profit cap, the bot sells it':`limit sell at +${gain}%`}. Planned risk $${risk}, $${Math.round(CFG.autoDay-autoUsed())} left today.`}
// Exits are safe to repeat: closing something already closed does nothing.
async function autoSell(p){if(!p.auto||p.auto.out)return'';if(!TP_OK){return'\nAUTO: could not send the exit because the webhook is missing. Close it by hand.'}
  const res=CFG.dry?{ok:true}:await tpSend({ticker:p.auto.sym,action:'exit',orderType:'market',cancel:true,time:new Date().toISOString()},4);if(res.ok){p.auto.out=Date.now();saveSt();return`\nAUTO: sent exit for ${p.auto.sym}.`}
  return`\nAUTO: EXIT NOT CONFIRMED (${res.msg}). Check TradersPost and your broker now. It may already be closed by the stop, or you may need to close it by hand.`}

/* ---------- alerts + state ---------- */
let st={seen:{},days:{},sent:{}};try{st={...st,...JSON.parse(fs.readFileSync(CFG.state,'utf8'))}}catch(e){}
const saveSt=()=>{try{fs.writeFileSync(CFG.state,JSON.stringify(st))}catch(e){console.error('state save failed',e.message)}};
const today=()=>ymd(new Date()),plans=()=>(st.days[today()]=st.days[today()]||[]);
const f2=x=>(+x).toFixed(2);
let lastPush=0;const tagFor=title=>/^PREMARKET/.test(title)?'sunrise':/^PUMPING/.test(title)?'rocket':/^DUMPING/.test(title)?'chart_with_downwards_trend':/^UNUSUAL/.test(title)?'fire':/^BUY/.test(title)?'green_circle':/^SELL HALF/.test(title)?'moneybag':/^SELL/.test(title)?'red_circle':/^WARNING/.test(title)?'warning':'no_entry';
async function push(title,msg,up){const line=`[${new Date().toLocaleTimeString('en-US',{timeZone:'America/New_York'})} ET] ${title}: ${msg}`;console.log(line);
  st.alerts=st.alerts||[];st.alerts.push({id:'b'+Date.now().toString(36)+Math.random().toString(36).slice(2,6),time:Math.floor(Date.now()/1000),title,message:msg});st.alerts=st.alerts.slice(-120);// backup copy the app can read
  const me=st.alerts.at(-1),extra=/^(PREMARKET|PUMPING|DUMPING)/.test(title);if(extra){const k='x'+today();st.sent[k]=(st.sent[k]||0)+1;if(st.sent[k]>10){me.push='not sent, daily limit for extra alerts';return}}
  if(CFG.dry||!CFG.topic)return;
  for(let tries=0;tries<(extra?1:4);tries++){const wait=lastPush+11000-Date.now();if(wait>0)await sleep(wait);lastPush=Date.now();// ntfy allows ~1 message per 10 s per IP once its burst is used up
    try{const h={Title:title,Priority:'urgent',Tags:tagFor(title)};if(env.NTFY_TOKEN)h.Authorization='Bearer '+env.NTFY_TOKEN;
      const r=await fetch('https://ntfy.sh/'+encodeURIComponent(CFG.topic),{method:'POST',body:msg,headers:h});
      me.push=r.ok?'delivered to ntfy':'ntfy error '+r.status;if(r.ok)return;const ra=+(r.headers.get('retry-after')||0);console.error(`push ${title}: ntfy ${r.status}, retry ${tries+1}`);if(r.status!==429&&r.status<500)return;await sleep(Math.max(ra*1000,15000*(tries+1)))}
    catch(e){console.error('push failed',e.message);await sleep(10000)}}
  console.error('push gave up:',title)}
const gate=()=>{const L=plans(),C=TP_OK?L.filter(p=>p.auto):L,losses=C.filter(p=>p.r!=null&&p.r<0).length;// with automatic orders on, only trades that were really sent use up the daily limit
  return{L,losses,locked:C.length>=CFG.maxT||losses>=CFG.maxL||L.length>=10}};
async function exitPlan(p,px,why,r){const part=p.st==='t1'?'the rest':'the full position';p.st='closed';p.exit=px;p.why=why;
  if(r!=null)p.r=r;else{const m=(px-p.entry)*p.dir/Math.abs(p.entry-(p.stop0??p.stop));p.r=Math.round((p.half?.5+m/2:m)*100)/100}
  if(isDay(p)&&p.gain!=null){book().push({t:Date.now(),tk:p.tk,dir:p.dir,g:Math.round(1000*p.gain)/1000,auto:!!p.auto});st.book=st.book.slice(-300)}
  saveSt();const au=await autoSell(p);await push(`SELL ALL ${p.tk} ${p.dir>0?'CALL':'PUT'}`,`Sell ${part}${p.opt?' of your '+p.opt.label:''} now. ${p.tk} is near ${f2(px)}\nWhy: ${why}\nTrade result: ${p.r>0?'+':''}${p.r}R${p.gain!=null?`, option ${p.gain>=0?'+':''}${Math.round(100*p.gain)}%`:''}${au}`,false)}
/* ---------- early warnings on the stock's own chart ---------- */
const WARN=[['on the wrong side of VWAP',30],['9 EMA crossed 21 EMA against you',25],['heavy bar against you (2x volume)',25],['last 6 bars weaker than the 6 before',10],['no new best price in 12 bars',10]];
function warnAt(B,i,p,X){const D=p.dir,b=B[i],n=B.findIndex(x=>x.t>p.t);if(n<0||i<n+1)return{score:0,why:[]};// needs two bars after entry
  const best=(a,z)=>Math.max(...B.slice(Math.max(0,a),z).map(x=>D>0?x.h:-x.l)),av=B.slice(Math.max(0,i-20),i).reduce((s,x)=>s+x.v,0)/20,rg=b.h-b.l||1;
  const on=[D*(b.c-X.ref[i])<0,D*(X.e9[i]-X.e21[i])<0,D*(b.c-b.o)<0&&b.v>=2*av&&(D>0?b.c-b.l:b.h-b.c)<=rg*.33,i-n>=11&&best(i-5,i+1)<best(i-11,i-5),i-n>=12&&best(i-11,i+1)<best(n,i-11)];
  return{score:WARN.reduce((s,w,k)=>s+(on[k]?w[1]:0),0),why:WARN.filter((w,k)=>on[k]).map(w=>w[0])}}
async function earlyWarn(p,all){const B=closedOnly(all);if(B.length<30)return;const c=B.map(b=>b.c),X={e9:ema(c,9),e21:ema(c,21),ref:TF[CFG.tf].swing?sma(c,20):vwap(B)},n=B.length-1;
  if(B[n].t<=p.t||p.warnT===B[n].t)return;p.warnT=B[n].t;const w=warnAt(B,n,p,X),w0=warnAt(B,n-1,p,X);p.warn=w.score;
  if(CFG.early&&w.score>=55&&w0.score>=55){await exitPlan(p,B[n].c,`Early warning ${w.score}/100 on two bars in a row: ${w.why.join(', ')}`);return}
  const lvl=w.score>=55?2:w.score>=35?1:0;if(lvl>(p.lvl||0)){const m=(B[n].c-p.entry)*p.dir/Math.abs(p.entry-p.stop0),be=m>=.5&&p.dir*(p.entry-p.stop)>0;if(be){p.stop=p.entry;p.beAt=B[n].t}
    p.lvl=lvl;saveSt();await push(`WARNING ${p.tk} ${p.dir>0?'CALL':'PUT'}`,`Early warning ${w.score}/100${p.opt?' on your '+p.opt.label:''}. ${p.tk} is at ${f2(B[n].c)} (${m>=0?'+':''}${m.toFixed(1)}R)\nWhy: ${w.why.join(', ')}\n${be?'Move your stop to breakeven: ':'Your stop stays at: '}${p.tk} ${f2(p.stop)}\n${CFG.early&&lvl===2?'If the next bar looks the same you will get SELL ALL.':'Do not add to this trade.'}`,false)}
  else if(lvl<(p.lvl||0)){p.lvl=lvl;saveSt()}}
const OLD=env.OLD_SIGNALS==='1';// the 15-minute trend setups lost money, so they are off
const activePlans=()=>Object.entries(st.days).filter(([d])=>d>=ymd(new Date(Date.now()-60*864e5))).flatMap(([d,L])=>L.filter(p=>p.st!=='closed').map(p=>Object.assign(p,{day:d})));
async function checkPlans(tk,B){const b=B.at(-1);if(!b)return;const swing=TF[CFG.tf].swing;
  for(const p of activePlans()){if(p.tk!==tk||isDay(p))continue;const old=!swing&&p.day!==today(),after=B.filter(x=>x.t>p.t&&(swing||nyDay(x.t)===nyDay(p.t))&&(swing||(etMin(x.t)>=570&&etMin(x.t)<960)));
    if(!after.length){if(old)await exitPlan(p,p.entry,'Missed exit from '+p.day+': no later prices that day, counted as flat',0);continue}
    const L=p.dir>0;p.stop0=p.stop0??p.stop;const R=Math.abs(p.entry-p.stop0);
    for(const x of after){ if(p.st==='closed')break;if(x.t<(p.cur||0))continue;
      const again=x.t===p.cur;p.cur=x.t;// resume where we left off; the forming bar is re-read each minute
      const sl=p.beAt!=null&&x.t<=p.beAt?p.stop0:p.stop;// a stop moved to breakeven only counts on later bars
      if(p.st==='open'){if(L?x.l<=sl:x.h>=sl){await exitPlan(p,sl,sl===p.entry?'Breakeven stop hit':'Stop hit');break}
        if(L?x.h>=p.t1:x.l<=p.t1){p.st='t1';p.half=true;p.t1At=x.t;p.best=p.t1;p.trail=p.entry;saveSt();if(!old)await push(`SELL HALF ${p.tk} ${p.dir>0?'CALL':'PUT'}`,`Sell half${p.opt?` of your ${p.opt.label} (about ${$$(p.opt.v1)})`:''} now.\n${p.tk} hit target 1 (${f2(p.t1)}).\nMove your stop to: ${p.tk} ${f2(p.entry)} (breakeven). It now follows the price.\nSell the rest at: ${p.tk} ${f2(p.t2)}${p.opt?` (~${$$(p.opt.v2)})`:''}${p.auto?'\nAUTO: nothing sold. Automatic trades exit all at once.':''}`,true)}}
      if(p.st==='t1'){if(L?x.h>=p.t2:x.l<=p.t2){await exitPlan(p,p.t2,'T2 hit',1.5);break}
        const tr=p.trail??p.entry;if(x.t>p.t1At&&(L?x.l<=tr:x.h>=tr)){await exitPlan(p,tr,tr===p.entry?'Breakeven stop hit':'Trailing stop hit');break}
        p.pend=again&&p.pend!=null?(L?Math.max(p.pend,x.h):Math.min(p.pend,x.l)):(L?x.h:x.l);
        if(x.t+TF[CFG.tf].min*60000<=Date.now()){// raise the trail only after the bar has closed
          p.best=L?Math.max(p.best??p.t1,p.pend):Math.min(p.best??p.t1,p.pend);const nt=p.best-p.dir*R;if(p.dir*(nt-tr)>0)p.trail=nt}}}
    if(p.st==='closed')continue;saveSt();
    if(old){await exitPlan(p,after.at(-1).c,`Missed exit: this trade was still open after ${p.day}. Intraday trades end the same day`);continue}
    if(after.length>20){await exitPlan(p,b.c,'Time stop (20 bars, no follow-through)');continue}
    if(!swing&&etMin(Date.now())>=CLOSE-15){await exitPlan(p,b.c,'End of day exit (no overnight on intraday trades)');continue}
    await earlyWarn(p,B)}}
/* ---------- market calendar ---------- */
let CLOSE=960;const HOL=['2027-01-01','2027-01-18','2027-02-15','2027-03-26','2027-05-31','2027-06-18','2027-07-05','2027-09-06','2027-11-25','2027-12-24'];
async function marketOpen(){const d=today();if(!st.cal||st.cal.d!==d){let c={d,open:!HOL.includes(d),close:960};
    if(CFG.alpKey)try{const j=await alpTrade('/v2/calendar',{start:d,end:d}),x=(Array.isArray(j)?j:[]).find(y=>y.date===d);c=x?{d,open:true,close:+x.close.slice(0,2)*60+ +x.close.slice(-2)}:{d,open:false,close:960}}catch(e){console.error('calendar',e.message)}
    st.cal=c;saveSt()}
  CLOSE=st.cal.close;return st.cal.open}
/* ---------- how this setup did lately on this ticker ---------- */
async function pastLine(tk,s){try{const c=TF[CFG.tf];let B=CFG.alpKey?await alpBars(tk,CFG.tf,c.swing?c.days*2:90):await polyBars(tk);if(!c.swing)B=B.filter(b=>etMin(b.t)>=570&&etMin(b.t)<960);
  if(B.length<150)return'';const res=[];for(const g of analyze(B,c.swing).sigs){if(g.dir!==s.dir||g.kind!==s.kind||g.t>=s.t)continue;const F=[];for(let i=g.i+1;i<B.length&&F.length<20;i++){if(!c.swing&&nyDay(B[i].t)!==nyDay(g.t))break;F.push(B[i])}
    if(!F.length)continue;const R=Math.abs(g.entry-g.stop);let half=false,out=null;for(const x of F){const lo=g.dir>0?x.l-g.entry:g.entry-x.h,hi=g.dir>0?x.h-g.entry:g.entry-x.l;if(!half){if(lo<=-R){out=-1;break}if(hi>=R){half=true;if(hi>=2*R){out=1.5;break}}}else{if(lo<=0){out=.5;break}if(hi>=2*R){out=1.5;break}}}
    if(out==null){const m=(F.at(-1).c-g.entry)*g.dir/R;out=half?.5+m/2:m}res.push(out)}
  if(!res.length)return'Track record: no earlier signal like this one';const a=res.reduce((x,y)=>x+y,0)/res.length,w=Math.round(100*res.filter(x=>x>0).length/res.length);
  return`Track record: last ${res.length} ${s.kind} ${s.dir>0?'calls':'puts'} on ${tk} averaged ${a>=0?'+':''}${a.toFixed(2)}R, ${w}% winners${res.length<20?' (small sample)':''}${a<0?'\nThis setup has been losing here. Skip it or use half size.':''}`}catch(e){console.error('track record',tk,e.message);return''}}
async function onSignal(tk,s,test){if(!test&&etMin(Date.now())<CFG.start)return;const id=`${tk}|${CFG.tf}|${s.t}|${s.dir}`;if(st.seen[id])return;st.seen[id]=1;
  const g=gate(),open=activePlans().find(p=>p.tk===tk);
  if(open){if(open.dir===s.dir){saveSt();return}await exitPlan(open,s.entry,'Opposite signal fired')}
  const nm=`${tk} ${s.dir>0?'CALL':'PUT'}`;
  if(gate().locked){saveSt();return push('NO TRADE',`Skip ${nm}.\nYou already hit today's limit.\nNo more trades today.`,false)}
  const cr=await chartReview(tk,s.dir);
  if(cr&&cr.against===2&&env.CHART_FILTER!=='0'){console.log('skip',nm,'against daily+1h trend');saveSt();return}// wrong direction: skip
  let o=await pickContract(tk,s);
  if(o&&o.none){const why=o.none;console.log('no contract',nm,why);o=null;// an options trade needs a contract, so this one does not count toward the daily limit
    if(!test){saveSt();const k='noc'+today();if(!st.sent[k]){st.sent[k]=1;saveSt();await push('NO CONTRACT',`Skipped ${nm}. No option passed the checks.\n${why}\nOnly the first skip each day is sent.`,false)}return}}
  const pl={tk,dir:s.dir,kind:s.kind,score:s.score,entry:s.entry,stop:s.stop,stop0:s.stop,t1:s.t1,t2:s.t2,t:s.t,st:'open',r:null,opt:o};g.L.push(pl);saveSt();
  const ctx=await context(tk,o&&o.exp),rec=await pastLine(tk,s),au=await autoBuy(pl,o,rec);
  await push(`BUY ${nm}`,[buyMsg(tk,s,o),au,rec,chartLines(cr,s.dir),ctx].filter(Boolean).join('\n'),true)}

/* ---------- chart review, news, earnings ---------- */
const agoTxt=t=>{const m=(Date.now()-t)/60000;return m<60?Math.max(1,Math.round(m))+'m ago':m<1440?Math.round(m/60)+'h ago':Math.round(m/1440)+'d ago'};
const trendWord=x=>x>0?'UP':x<0?'DOWN':'SIDEWAYS';
async function chartReview(tk,dir){if(!CFG.alpKey)return null;try{
  const[H,D]=await Promise.all([alpBars(tk,'1h',60).catch(()=>[]),alpBars(tk,'1D',420)]);if(D.length<60)return null;
  const c=D.map(b=>b.c),n=c.length-1,s50=sma(c,50),e20=ema(c,20);
  const daily=c[n]>s50[n]&&e20[n]>e20[n-5]?1:c[n]<s50[n]&&e20[n]<e20[n-5]?-1:0;
  let hourly=0;if(H.length>60){const hc=H.map(b=>b.c),a=ema(hc,21),b=ema(hc,50),m=hc.length-1;hourly=a[m]>b[m]?1:-1}
  const prev=D.slice(-21,-1),hi=Math.max(...prev.map(b=>b.h)),lo=Math.min(...prev.map(b=>b.l)),R=rsi(c)[n],px=c[n];
  const agree=(daily===dir)+(hourly===dir),against=(daily===-dir)+(hourly===-dir);
  const verdict=agree===2?'STRONG, daily and 1-hour trends agree':against===2?'AGAINST THE TREND, daily and 1-hour both point the other way':'MIXED, bigger timeframes not fully aligned';
  const room=dir>0?(hi/px-1)*100:(1-lo/px)*100;
  return{daily,hourly,hi,lo,R,px,agree,against,verdict,room}}catch(e){console.error('chart',tk,e.message);return null}}
function chartLines(cr,dir){if(!cr)return'';const L=[`Chart review: ${cr.verdict}`,`Daily trend ${trendWord(cr.daily)} · 1-hour trend ${trendWord(cr.hourly)} · daily RSI ${cr.R.toFixed(0)}`,`20-day support ${f2(cr.lo)} · resistance ${f2(cr.hi)}`];
  if(cr.room>=0&&cr.room<1)L.push(dir>0?'Right under resistance: little room to run.':'Right above support: little room to fall.');
  if(dir>0&&cr.R>75)L.push('Daily RSI very high: stretched, chasing is risky.');if(dir<0&&cr.R<25)L.push('Daily RSI very low: oversold, bounce risk.');
  return L.join('\n')}
async function news(tk,n=2){if(!CFG.alpKey)return[];try{const j=await alp('/v1beta1/news',{symbols:tk,limit:n,start:new Date(Date.now()-3*864e5).toISOString(),sort:'desc'});
  return(j.news||[]).map(x=>({h:String(x.headline||'').replace(/\s+/g,' ').trim(),t:new Date(x.created_at).getTime()})).filter(x=>x.h)}catch(e){return[]}}
const newsLines=a=>a.length?'News:\n'+a.map(x=>`• ${agoTxt(x.t)}: ${x.h.length>95?x.h.slice(0,92)+'...':x.h}`).join('\n'):'News: no headlines in the last 3 days';
let EARN=null;
async function loadEarnings(){const d=today();if(st.earn&&st.earn.d===d){EARN=st.earn.m;return EARN}const m={};let ok=0;
  for(let i=0;i<16;i++){const day=new Date(Date.now()+i*864e5),wd=day.toLocaleDateString('en-US',{timeZone:'America/New_York',weekday:'short'});if(wd==='Sat'||wd==='Sun')continue;const ds=ymd(day);
    try{const r=await fetch(`https://api.nasdaq.com/api/calendar/earnings?date=${ds}`,{headers:{'User-Agent':'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15','Accept':'application/json, text/plain, */*'},signal:AbortSignal.timeout(8000)});
      if(!r.ok)continue;const j=await r.json();ok++;for(const row of ((j.data||{}).rows||[]))if(row.symbol&&!m[row.symbol])m[row.symbol]=[ds,/pre/i.test(row.time||'')?'before the open':/after/i.test(row.time||'')?'after the close':'time not set']}catch(e){}}
  if(ok){st.earn={d,m};saveSt()}EARN=m;return m}
async function earnLine(tk,optExp){try{const m=EARN||await loadEarnings();const e=m[tk];if(!e)return'';const days=Math.round((new Date(e[0]+'T12:00:00Z')-new Date(ymd(new Date())+'T12:00:00Z'))/864e5);
  return`Earnings: ${fmtExp(e[0])} (${e[1]})${days===0?', TODAY':days===1?', TOMORROW':`, in ${days} days`}${optExp&&e[0]<=optExp?'. That is before your option expires, so expect a big move and an IV drop afterwards.':''}`}catch(e){return''}}
async function context(tk,optExp,nNews=2){const[nw,el]=await Promise.all([news(tk,nNews),earnLine(tk,optExp)]);return[el,newsLines(nw)].filter(Boolean).join('\n')}

/* ---------- unusual options activity ---------- */
async function getUrl(u,tries=3){u=new URL(u);u.searchParams.set('apiKey',CFG.key);const r=await fetch(u);if(r.status===429&&tries>0){await sleep(13000);return getUrl(u,tries-1)}if(!r.ok)throw new Error(`${r.status} ${(await r.text()).slice(0,140)}`);return r.json()}
async function chainAll(tk){const now=new Date(),q={'expiration_date.gte':ymd(now),'expiration_date.lte':ymd(new Date(now.getTime()+CFG.uoaDte*864e5)),limit:250};
  const first=await api(`/v3/snapshot/options/${encodeURIComponent(tk)}`,{...q,limit:10});const px=(((first.results||[])[0]||{}).underlying_asset||{}).price||null;
  if(px){q['strike_price.gte']=(px*.85).toFixed(2);q['strike_price.lte']=(px*1.15).toFixed(2)}
  let j=await api(`/v3/snapshot/options/${encodeURIComponent(tk)}`,q),rows=[...(j.results||[])],pages=0;
  while(j.next_url&&++pages<15){j=await getUrl(j.next_url);rows.push(...(j.results||[]))}
  return{px,rows}}
const money=x=>x>=1e6?'$'+(x/1e6).toFixed(1)+'M':'$'+Math.round(x/1e3)+'K';
function uoaHits(tk,px,rows,now=Date.now()){const out=[],chainVol=rows.reduce((a,r)=>a+((r.day||{}).volume||0),0);
  for(const r of rows){const d=r.details||{},day=r.day||{},q=r.last_quote||{},lt=r.last_trade||{},g=r.greeks||{};
    const vol=day.volume||0,oi=r.open_interest||0;if(!d.ticker||vol<CFG.uoaVol||oi<CFG.uoaOI||vol<CFG.uoaRatio*oi)continue;
    const idx=['SPY','QQQ','IWM','DIA','SPX','XSP'].includes(tk),dte0=Math.round((new Date(d.expiration_date+'T16:00:00-05:00')-now)/864e5);if(idx&&dte0<1)continue;// same-day index flow is constant noise
    const px1=day.vwap||lt.price||day.close||0,prem=vol*px1*100;if(prem<CFG.uoaPrem*(idx?4:1))continue;
    const call=d.contract_type==='call',dte=Math.max(0,Math.round((new Date(d.expiration_date+'T16:00:00-05:00')-now)/864e5));
    const last=lt.price||day.close||0,bid=q.bid||0,ask=q.ask||0,sp=ask-bid;let side='side unknown',dirn=0;
    if(ask>0&&last>0){if(last>=ask-.25*sp){side='at the ask (buyers)';dirn=call?1:-1}else if(last<=bid+.25*sp){side='at the bid (sellers)';dirn=call?-1:1}else side='near mid'}
    const read=dirn>0?'Bullish: aggressive call buying':dirn<0?(call?'Bearish: calls being sold':'Bearish: aggressive put buying'):(call?'Heavy call activity, direction unconfirmed':'Heavy put activity, direction unconfirmed');
    out.push({tk,sym:d.ticker,call,K:d.strike_price,exp:d.expiration_date,dte,vol,oi,ratio:vol/oi,prem,px1,mid:bid>0&&ask>0?(bid+ask)/2:(last||px1),iv:r.implied_volatility||0,delta:g.delta,side,read,upx:px,share:chainVol?vol/chainVol:0})}
  return out.sort((a,b)=>b.prem-a.prem)}
function uoaMsg(h){const mny=h.upx?((h.call?h.K/h.upx-1:1-h.K/h.upx)*100):null;
  return`${fmtExp(h.exp)} $${h.K} ${h.call?'Call':'Put'} (${h.dte===0?'expires today':`expires in ${h.dte}d`})\nVolume ${h.vol.toLocaleString()} vs OI ${h.oi.toLocaleString()} (${h.ratio.toFixed(1)}x)\nVolume analysis: ${h.ratio>=5?'VERY HEAVY':h.ratio>=2?'HEAVY':'ABOVE NORMAL'}, ${h.ratio.toFixed(1)}x open interest${h.share?`, ${(h.share*100).toFixed(0)}% of all ${h.tk} options volume today`:''}\nPremium ~${money(h.prem)} · avg price $${h.px1.toFixed(2)}${h.iv?` · IV ${Math.round(h.iv*100)}%`:''}${h.delta!=null?` · delta ${(+h.delta).toFixed(2)}`:''}\n${h.upx?`${h.tk} ${f2(h.upx)} · strike ${Math.abs(mny).toFixed(1)}% ${mny>=0?'out of':'in'} the money\n`:''}Traded ${h.side}\nRead: ${h.read}\n(${LIVE?'Live options data. ':'Options data 15 min delayed. '}Not a trade signal by itself.)`}
async function scanUOA(){const d=today();st.uoa=st.uoa||{};const pick=[];
  for(const tk of CFG.uoaWatch){try{const{px,rows}=await chainAll(tk);let n=0;
      for(const h of uoaHits(tk,px,rows)){if(n>=CFG.uoaMax)break;const key=d+'|'+h.sym,prev=st.uoa[key];if(prev&&h.vol<prev*2)continue;n++;pick.push(h)}}
    catch(e){console.error('UOA',tk,e.message)}}
  pick.sort((a,b)=>b.prem-a.prem);let sent=0;
  for(const h of pick){st.uoa[d+'|'+h.sym]=h.vol;sent++;const d0=/^Bull/.test(h.read)?1:/^Bear/.test(h.read)?-1:0;(st.flow=st.flow||[]).push({k:h.sym,prem:h.prem,d:d0,line:`${d0>0?'▲':d0<0?'▼':'•'} ${h.tk} ${fmtExp(h.exp)} $${h.K} ${h.call?'Call':'Put'} · vol ${h.vol.toLocaleString()} / OI ${h.oi.toLocaleString()} · ${money(h.prem)} at $${h.px1.toFixed(2)} · ${h.side.replace(/ \(.*/,'')}`})}
  for(const k of Object.keys(st.uoa))if(!k.startsWith(d))delete st.uoa[k];saveSt();return sent}

/* ---------- market movers: pumping / dumping ---------- */
async function alp(path,q={}){const u=new URL('https://data.alpaca.markets'+path);Object.entries(q).forEach(([k,v])=>u.searchParams.set(k,v));
  const r=await fetch(u,{headers:{'APCA-API-KEY-ID':CFG.alpKey,'APCA-API-SECRET-KEY':CFG.alpSecret}});if(!r.ok)throw new Error(`Alpaca ${r.status} ${(await r.text()).slice(0,140)}`);return r.json()}
async function finraShort(){// previous trading day's FINRA consolidated short volume (free public file)
  for(let back=1;back<=5;back++){const d=new Date(Date.now()-back*864e5),key=d.toLocaleDateString('en-CA',{timeZone:'America/New_York'}).replace(/-/g,'');
    try{const r=await fetch(`https://cdn.finra.org/equity/regsho/daily/CNMSshvol${key}.txt`);if(!r.ok)continue;const m=new Map();
      for(const ln of (await r.text()).split('\n').slice(1)){const f=ln.split('|');if(f.length>=5&&+f[4]>0)m.set(f[1],{pct:100*(+f[2])/(+f[4]),day:key})}if(m.size)return m}catch(e){}}
  return new Map()}
const dteOf=e=>Math.max(0,Math.round((new Date(e+'T16:00:00-05:00')-Date.now())/864e5));
const volGrade=x=>x>=5?'VERY HEAVY':x>=2?'HEAVY':x>=1?'NORMAL':'LIGHT';
function bestContract(px,rows,call){// most active near-the-money contract, 2-45 days out
  const c=rows.map(r=>{const d=r.details||{},day=r.day||{},q=r.last_quote||{},lt=r.last_trade||{};return{exp:d.expiration_date,K:d.strike_price,call:d.contract_type==='call',vol:day.volume||0,oi:r.open_interest||0,iv:r.implied_volatility||0,mid:q.bid>0&&q.ask>0?(q.bid+q.ask)/2:(lt.price||day.close||0)}})
    .filter(x=>x.exp&&x.call===call&&dteOf(x.exp)>=2&&dteOf(x.exp)<=45&&(!px||Math.abs(x.K/px-1)<=.2)&&(x.vol>0||x.oi>0))
    .sort((a,b)=>b.vol-a.vol||b.oi-a.oi);return c[0]||null}
async function attachOption(m,call){if(!CFG.key){m.optLine='Option contract: add POLYGON_KEY to see one';return}
  if(m.price<1){m.optLine='Option contract: none (stock under $1 has no listed options)';return}
  try{const{px,rows}=await chainAll(m.sym);if(!rows.length){m.optLine='Option contract: no listed options for this stock';return}
    const u=uoaHits(m.sym,px||m.price,rows),h=u.filter(h=>h.call===call)[0]||u[0];
    if(h){m.opt={K:h.K,exp:h.exp,iv:h.iv,mid:h.mid,call:h.call,label:`${fmtExp(h.exp)} $${h.K} ${h.call?'Call':'Put'}`};m.optLine=`Unusual option: ${fmtExp(h.exp)} $${h.K} ${h.call?'Call':'Put'} (expires in ${h.dte}d) · vol ${h.vol.toLocaleString()} vs OI ${h.oi.toLocaleString()} (${h.ratio.toFixed(1)}x) · ~${money(h.prem)}, traded ${h.side}`;return}
    const b=bestContract(px||m.price,rows,call);if(b)m.opt={K:b.K,exp:b.exp,iv:b.iv,mid:b.mid,call:b.call,label:`${fmtExp(b.exp)} $${b.K} ${b.call?'Call':'Put'}`};
    m.optLine=b?`Option to watch: ${fmtExp(b.exp)} $${b.K} ${b.call?'Call':'Put'} (expires in ${dteOf(b.exp)}d) · ${b.vol?`most active today: vol ${b.vol.toLocaleString()} vs OI ${b.oi.toLocaleString()}`:`highest open interest: OI ${b.oi.toLocaleString()}`}`:'Option contract: none near the current price'}
  catch(e){m.optLine=/40[13]/.test(e.message)?'Option contract: unavailable (check POLYGON_KEY or options plan)':'Option contract: could not load options data'}}
const fmtVol=x=>x>=1e9?(x/1e9).toFixed(1)+'B':x>=1e6?(x/1e6).toFixed(1)+'M':x>=1e3?Math.round(x/1e3)+'K':String(x);
function moverMsg(m){const L=[];L.push(`Price $${m.price<1?m.price.toFixed(4):m.price.toFixed(2)}${m.price<5?' (penny stock)':''} · ${m.pct>0?'up':'down'} $${Math.abs(m.change).toFixed(2)} today`);
  if(m.vol)L.push(m.avg?`Volume analysis: ${volGrade(m.vol/m.avg)}, ${fmtVol(m.vol)} shares today = ${(m.vol/m.avg).toFixed(1)}x normal`:`Volume: ${fmtVol(m.vol)} shares today`);else if(m.avg)L.push(`Volume: normal day is ${fmtVol(m.avg)} shares (today's total not out yet)`);
  if(m.short)L.push(`Short volume (${m.short.day.slice(4,6)}/${m.short.day.slice(6)}): ${m.short.pct.toFixed(0)}% of trades${m.short.pct>=60?' (heavy shorting)':m.short.pct<=30?' (light shorting)':''}`);
  if(m.optLine)L.push(m.optLine);
  if(m.pct>0&&m.short&&m.short.pct>=60)L.push('Possible short squeeze: price ripping while shorting is heavy.');
  L.push(m.price<5?'Caution: penny stocks can reverse 30-50% in minutes. Not a buy signal.':'Not a buy signal by itself. Check news and the chart.');
  return L.join('\n')}
async function scanMovers(){if(!CFG.alpKey)return 0;const d=today();st.mov=st.mov||{};
  const[mv,ma]=await Promise.all([alp('/v1beta1/screener/stocks/movers',{top:50}),alp('/v1beta1/screener/stocks/most-actives',{by:'volume',top:100}).catch(()=>({most_actives:[]}))]);
  const volMap=new Map((ma.most_actives||[]).map(x=>[x.symbol,x.volume]));
  const cands=[...(mv.gainers||[]),...(mv.losers||[])].filter(x=>Math.abs(x.percent_change)>=CFG.movPct&&x.price>=CFG.movMinPrice);
  const fresh=cands.filter(x=>{const k=d+'|'+x.symbol+'|'+Math.sign(x.percent_change),p=st.mov[k];return p==null||Math.abs(x.percent_change)>=Math.abs(p)+15});
  if(!fresh.length)return 0;
  let avg={};try{const end=new Date(Date.now()-864e5).toISOString().slice(0,10),start=new Date(Date.now()-45*864e5).toISOString().slice(0,10);
    const b=await alp('/v2/stocks/bars',{symbols:fresh.map(x=>x.symbol).join(','),timeframe:'1Day',start,end,limit:10000,adjustment:'split',feed:'sip'});
    for(const[sym,arr]of Object.entries(b.bars||{})){const v=arr.slice(-20).map(x=>x.v);if(v.length)avg[sym]=v.reduce((a,c)=>a+c,0)/v.length}}catch(e){console.error('bars',e.message)}
  const shorts=await finraShort();let sent=0;
  for(const x of fresh.sort((a,b)=>Math.abs(b.percent_change)-Math.abs(a.percent_change)).slice(0,5)){
    const m={sym:x.symbol,pct:x.percent_change,price:x.price,change:x.change,vol:volMap.get(x.symbol)||0,avg:avg[x.symbol]||0,short:shorts.get(x.symbol)};
    if(m.avg&&m.avg<CFG.movMinVol&&m.vol<1e6)continue;// skip illiquid junk
    await attachOption(m,m.pct>0);
    st.mov[d+'|'+m.sym+'|'+Math.sign(m.pct)]=m.pct;sent++;
    const dir=m.pct>0?1:-1,a=await dailyATR(m.sym),pl=stockPlan(m.price,dir,a,m.price<5?15:10),plan=planLines(m.sym,pl,dir,m.opt&&m.opt.call===(dir>0)?optPlan(m.opt,pl,m.opt.call):null,m.opt&&m.opt.label);
    const ctx=await context(m.sym,null,2);const mm=moverMsg(m).split('\n'),last=mm.pop();mm.push(plan);
    await push(`${m.pct>0?'PUMPING':'DUMPING'} ${m.sym} ${m.pct>0?'+':''}${m.pct.toFixed(1)}%`,[...mm,ctx,last].join('\n'),m.pct>0)}
  for(const k of Object.keys(st.mov))if(!k.startsWith(d))delete st.mov[k];saveSt();return sent}

/* ---------- pre-market gappers (penny stocks incl.) ---------- */
async function alpTrade(path,q={}){for(const host of['https://paper-api.alpaca.markets','https://api.alpaca.markets']){const u=new URL(host+path);Object.entries(q).forEach(([k,v])=>u.searchParams.set(k,v));
    const r=await fetch(u,{headers:{'APCA-API-KEY-ID':CFG.alpKey,'APCA-API-SECRET-KEY':CFG.alpSecret}});if(r.ok)return r.json();if(r.status!==401&&r.status!==403)throw new Error(`Alpaca trading ${r.status}`)}
  throw new Error('Alpaca keys not accepted')}
let snapFeed=null;
async function snapshots(syms){const feeds=snapFeed?[snapFeed]:['delayed_sip','iex'];let last;
  for(const feed of feeds){try{const j=await alp('/v2/stocks/snapshots',{symbols:syms.join(','),feed});snapFeed=feed;return j}catch(e){last=e}}throw last}
async function scanPremarket(){if(!CFG.alpKey)return 0;const d=today();st.pre=st.pre||{};
  const assets=(await alpTrade('/v2/assets',{status:'active',asset_class:'us_equity'})).filter(a=>a.tradable&&['NASDAQ','NYSE','AMEX','ARCA','BATS'].includes(a.exchange)&&/^[A-Z]{1,5}$/.test(a.symbol)).map(a=>a.symbol);
  const hits=[];
  for(let i=0;i<assets.length;i+=400){let j;try{j=await snapshots(assets.slice(i,i+400))}catch(e){console.error('snap',e.message);continue}
    for(const[sym,sn]of Object.entries(j.snapshots||j||{})){const prev=sn&&sn.prevDailyBar,lt=sn&&sn.latestTrade;if(!prev||!lt||!prev.c)continue;
      const px=lt.p,pct=(px/prev.c-1)*100,age=(Date.now()-new Date(lt.t).getTime())/60000;
      if(Math.abs(pct)<CFG.movPct||pct>300||px<Math.max(2,CFG.movMinPrice)||age>45||(prev.v||0)<CFG.movMinVol)continue;
      hits.push({sym,pct,price:px,prevClose:prev.c,prevVol:prev.v,preVol:(sn.dailyBar&&nyDay(new Date(sn.dailyBar.t))===nyDay(Date.now()))?sn.dailyBar.v:0})}}
  const fresh=hits.filter(h=>{const p=st.pre[d+'|'+h.sym];return p==null||Math.abs(h.pct)>=Math.abs(p)+15}).sort((a,b)=>Math.abs(b.pct)-Math.abs(a.pct)).slice(0,3);
  const shorts=fresh.length?await finraShort():new Map();let sent=0;
  for(const h of fresh){st.pre[d+'|'+h.sym]=h.pct;sent++;const sh=shorts.get(h.sym);
    const L=[`Pre-market price $${h.price<1?h.price.toFixed(4):h.price.toFixed(2)}${h.price<5?' (penny stock)':''} · yesterday's close $${h.prevClose<1?h.prevClose.toFixed(4):h.prevClose.toFixed(2)}`,
      h.preVol?`Volume analysis: ${volGrade(h.preVol/h.prevVol*4)}, ${fmtVol(h.preVol)} shares pre-market = ${Math.round(100*h.preVol/h.prevVol)}% of yesterday's full day (${fmtVol(h.prevVol)})`:`Volume: yesterday ${fmtVol(h.prevVol)} shares (pre-market total not out yet)`];
    await attachOption(h,h.pct>0);if(h.optLine)L.push(h.optLine);
    if(sh)L.push(`Short volume (${sh.day.slice(4,6)}/${sh.day.slice(6)}): ${sh.pct.toFixed(0)}% of trades${sh.pct>=60?' (heavy shorting)':''}`);
    if(h.pct>0&&sh&&sh.pct>=60)L.push('Possible squeeze setup: gapping up with heavy shorting.');
    L.push('Pre-market gaps often fade at the 9:30 open. Wait for the first 5-15 minutes before acting. Not a buy signal.');
    const dir=h.pct>0?1:-1,a=await dailyATR(h.sym),pl=stockPlan(h.price,dir,a,h.price<5?15:10);
    const ctx=await context(h.sym,null,2),lastL=L.pop();L.push(planLines(h.sym,pl,dir,h.opt&&h.opt.call===(dir>0)?optPlan(h.opt,pl,h.opt.call):null,h.opt&&h.opt.label).replace('TRADE PLAN','TRADE PLAN if it holds after the open'),ctx,lastL);
    await push(`PREMARKET ${h.sym} ${h.pct>0?'+':''}${h.pct.toFixed(1)}%`,L.join('\n'),h.pct>0)}
  for(const k of Object.keys(st.pre))if(!k.startsWith(d))delete st.pre[k];saveSt();return sent}

/* ---------- 0DTE lotto: cheap same-day calls/puts, $ budget per day ---------- */
const etMin=t=>{const x=new Date(t).toLocaleTimeString('en-GB',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit'});return +x.slice(0,2)*60+ +x.slice(3)};
const ptTime=t=>new Date(t).toLocaleTimeString('en-US',{timeZone:'America/Los_Angeles',hour:'numeric',minute:'2-digit'});
const closeMs=()=>{const n=Date.now();return n+(CLOSE-etMin(n))*60000};// today's close, early closes included
const lotBook=()=>{st.lotto=st.lotto||{};for(const k of Object.keys(st.lotto))if(k<ymd(new Date(Date.now()-10*864e5)))delete st.lotto[k];return(st.lotto[today()]=st.lotto[today()]||[])};
const lotUsed=()=>lotBook().reduce((a,x)=>a+x.cost,0);
const yrs=ms=>Math.max(ms,60000)/(365*864e5);
function solveS(target,K,Tms,iv,call,lo,hi){for(let i=0;i<60;i++){const m=(lo+hi)/2,v=bs(m,K,yrs(Tms),iv,call).p;if((v<target)===call)lo=m;else hi=m}return(lo+hi)/2}
async function lottoSignal(tk){const now=Date.now(),B=(await alpBars(tk,'5m',6)).filter(b=>b.t+300000<=now);if(B.length<40)return null;
  const T=B.filter(b=>nyDay(b.t)===nyDay(now)&&etMin(b.t)>=570&&etMin(b.t)<960);if(T.length<7)return null;
  const OR=T.filter(b=>etMin(b.t)<600),orHi=Math.max(...OR.map(b=>b.h)),orLo=Math.min(...OR.map(b=>b.l));
  let pv=0,vv=0;for(const b of T){pv+=(b.h+b.l+b.c)/3*b.v;vv+=b.v}const vw=vv?pv/vv:T.at(-1).c;
  const c=B.map(b=>b.c),e9=ema(c,9).at(-1),e21=ema(c,21).at(-1),L=B.at(-1),P=B.at(-2),avg=B.slice(-21,-1).reduce((a,b)=>a+b.v,0)/20,rvol=avg?L.v/avg:1;
  if(etMin(L.t)<600)return null;
  let dir=0;if(L.c>orHi&&P.c<=orHi&&L.c>vw&&e9>e21&&rvol>=1.5)dir=1;else if(L.c<orLo&&P.c>=orLo&&L.c<vw&&e9<e21&&rvol>=1.5)dir=-1;if(!dir)return null;
  try{const H=await alpBars(tk,'1h',30),hc=H.map(b=>b.c);if(hc.length>60){const a=ema(hc,21).at(-1),b2=ema(hc,50).at(-1);if((a>b2?1:-1)===-dir)return null}}catch(e){}
  return{dir,px:L.c,t:L.t,rvol,orHi,orLo,vw}}
async function pickLotto(tk,g){const d0=ymd(new Date()),call=g.dir>0;
  const j=await api(`/v3/snapshot/options/${encodeURIComponent(tk)}`,{expiration_date:d0,contract_type:call?'call':'put','strike_price.gte':(g.px*.96).toFixed(2),'strike_price.lte':(g.px*1.04).toFixed(2),limit:250});
  const c=(j.results||[]).map(r=>{const d=r.details||{},q=r.last_quote||{},day=r.day||{},gr=r.greeks||{};return{sym:d.ticker,K:d.strike_price,exp:d.expiration_date,call,bid:q.bid||0,ask:q.ask||0,iv:r.implied_volatility||0,delta:gr.delta,vol:day.volume||0,oi:r.open_interest||0}})
    .filter(x=>x.sym&&x.exp===d0&&(call?x.K>g.px:x.K<g.px)&&x.bid>0&&x.ask>0&&(x.ask-x.bid)/((x.ask+x.bid)/2)<=.25&&x.oi>=500&&x.vol>=300&&x.iv>0)
    .map(x=>({...x,fair:bs(g.px,x.K,yrs(closeMs()-Date.now()),x.iv,call).p}))
    .filter(x=>x.fair>=CFG.lottoMin&&x.fair<=CFG.lottoMax&&(x.delta==null||(Math.abs(x.delta)>=.1&&Math.abs(x.delta)<=.4)))
    .sort((a,b)=>Math.abs(Math.abs(a.delta??.25)-.25)-Math.abs(Math.abs(b.delta??.25)-.25)||b.vol-a.vol);
  return c[0]||null}
async function scanLotto(){const L=lotBook();let sent=0;
  for(const tk of CFG.lottoWatch){const left=CFG.lottoBudget-lotUsed();if(L.length>=CFG.lottoTickets||left<CFG.lottoMin*100)break;if(L.some(x=>x.tk===tk))continue;
    let g;try{g=await lottoSignal(tk)}catch(e){console.error('lotto bars',tk,e.message);continue}if(!g)continue;
    let o;try{o=await pickLotto(tk,g)}catch(e){console.error('lotto chain',tk,e.message);continue}if(!o){console.log('lotto: no 0DTE contract fits for',tk);continue}
    const maxP=Math.round(o.fair*1.15*100)/100,ticket=Math.min(left,CFG.lottoBudget/CFG.lottoTickets),n=Math.floor(ticket/(maxP*100));if(n<1)continue;
    const cost=Math.round(n*maxP*100),Tn=closeMs()-Date.now(),Tq=Math.max(Tn-20*60000,60000),call=o.call,span=g.px*.06;
    const t1S=solveS(o.fair*2,o.K,Tq,o.iv,call,g.px-span,g.px+span),t2S=solveS(o.fair*4,o.K,Tq,o.iv,call,g.px-span,g.px+span),stopS=solveS(o.fair*.5,o.K,Tn,o.iv,call,g.px-span,g.px+span);
    const tStop=Math.min(Date.now()+45*60000,closeMs()-30*60000);
    const x={tk,sym:o.sym,K:o.K,exp:o.exp,call,iv:o.iv,n,maxP,fair:o.fair,cost,entryPx:g.px,t1S,t2S,stopS,tStop,t:Date.now(),st:'open',mult:null};L.push(x);saveSt();sent++;
    const label=`${fmtExp(o.exp)} $${o.K} ${call?'Call':'Put'}`,used=lotUsed();
    await push(`LOTTO ${tk} ${call?'CALL':'PUT'}`,[`${label} · 0DTE, expires today at 1:00 PM PT`,
      `Buy: ${n} contract${n>1?'s':''} at up to $${maxP.toFixed(2)} (about $${cost})`,
      `Lotto budget: $${used} of $${CFG.lottoBudget} used today${L.length<CFG.lottoTickets&&CFG.lottoBudget-used>=CFG.lottoMin*100?` · ${CFG.lottoTickets-L.length} ticket left`:' · DONE for today'}`,
      `Why: ${tk} ${call?'broke above':'broke below'} the opening range (${fp(call?g.orHi:g.orLo)}) on ${g.rvol.toFixed(1)}x volume, ${call?'above':'below'} VWAP ${fp(g.vw)}, 1-hour trend not against it`,
      `Sell half at ~$${(o.fair*2).toFixed(2)} (2x, +100%) when ${tk} hits ${fp(t1S)}`,
      `Sell the rest at ~$${(o.fair*4).toFixed(2)} (4x, +300%) when ${tk} hits ${fp(t2S)}`,
      `Cut at ~$${(o.fair*.5).toFixed(2)} (-50%) if ${tk} ${call?'drops':'rises'} to ${fp(stopS)}`,
      `Time stop: sell by ${ptTime(tStop)} PT if it hasn't worked (time decay)`,
      `Volume: breakout bar ${g.rvol.toFixed(1)}x avg · contract vol ${o.vol.toLocaleString()} vs OI ${o.oi.toLocaleString()} · spread ${Math.round(100*(o.ask-o.bid)/((o.ask+o.bid)/2))}% · IV ${Math.round(o.iv*100)}%${o.delta!=null?` · delta ${Math.abs(o.delta).toFixed(2)}`:''}`,
      `Options quotes are 15 min delayed: check the live ask and use a limit order at or below $${maxP.toFixed(2)}.`,
      `Most lottos expire worthless. Only money you can afford to lose.`].join('\n'),true)}
  return sent}
async function checkLotto(){const L=lotBook().filter(x=>x.st!=='closed');if(!L.length)return;
  let snap={};try{const j=await alp('/v2/stocks/snapshots',{symbols:[...new Set(L.map(x=>x.tk))].join(','),feed:'iex'});snap=j.snapshots||j||{}}catch(e){console.error('lotto price',e.message);return}
  const hm=etMin(Date.now());
  for(const x of L){const px=snap[x.tk]&&snap[x.tk].latestTrade&&snap[x.tk].latestTrade.p;if(!px)continue;const D=x.call?1:-1,label=`${fmtExp(x.exp)} $${x.K} ${x.call?'Call':'Put'}`;
    const est=()=>bs(px,x.K,yrs(closeMs()-Date.now()),x.iv,x.call).p/x.fair;
    const close=async(why,m)=>{const wasHalf=x.st==='half';x.mult=wasHalf?(2+m)/2:m;x.st='closed';x.out=Date.now();saveSt();const pl=Math.round(x.cost*(x.mult-1));
      await push(`LOTTO SELL ALL ${x.tk}`,`Sell ${wasHalf?'the rest':'all'} of your ${label} now (${x.tk} ${fp(px)})\nWhy: ${why}\nEstimated result: ${x.mult.toFixed(1)}x, ${pl>=0?'+':'-'}$${Math.abs(pl)} on $${x.cost}\nLotto budget used today: $${lotUsed()} of $${CFG.lottoBudget}`,m>=1)};
    if(x.st==='open'){if(D*(px-x.stopS)<=0){await close('stop hit, the breakout failed (-50%)',Math.max(.05,Math.min(est(),.6)));continue}
      if(D*(px-x.t1S)>=0){x.st='half';saveSt();await push(`LOTTO SELL HALF ${x.tk}`,`Sell HALF of your ${label} now, it's about 2x (~$${(x.fair*2).toFixed(2)})\n${x.tk} hit ${fp(x.t1S)}\nLet the rest run to ~$${(x.fair*4).toFixed(2)} (${x.tk} ${fp(x.t2S)}). If ${x.tk} falls back to ${fp(x.entryPx)}, sell the rest.`,true);continue}
      if(Date.now()>=x.tStop){await close("time stop: the move didn't come and time decay is eating it",Math.max(.05,est()));continue}}
    else if(x.st==='half'){if(D*(px-x.t2S)>=0){await close('target 2 hit (4x)',4);continue}if(D*(px-x.entryPx)<=0){await close('price fell back to your entry, lock in the half you sold',Math.max(.05,est()));continue}}
    if(hm>=CLOSE-30&&x.st!=='closed')await close('hard exit 30 minutes before the close, never hold a lotto into the close',Math.max(.05,est()))}}

/* ---------- v4 strategy: stocks in play (news + unusual volume + breakout), same-day only ---------- */
const UNI=(env.UNIVERSE||'AAL,AAPL,ABBV,ABNB,ABT,ACN,ADBE,ADI,AFRM,AI,ALB,AMAT,AMC,AMD,AMGN,AMZN,ANET,APA,APP,ARM,ASML,ASTS,AVGO,AXP,AZN,BA,BABA,BAC,BBY,BIDU,BILI,BMY,BP,BSX,BX,C,CAT,CCL,CELH,CHWY,CLF,CLSK,CMCSA,CMG,COIN,COP,COST,CRM,CRWD,CSCO,CVNA,CVS,CVX,DAL,DASH,DDOG,DE,DELL,DG,DIS,DKNG,DLTR,DOCU,DOW,DVN,EBAY,ENPH,ETSY,EXPE,F,FCX,FDX,FSLR,FUTU,GAP,GE,GILD,GIS,GM,GME,GOOGL,GS,HAL,HD,HIMS,HOOD,HPE,HPQ,IBM,INTC,IONQ,JD,JNJ,JPM,KHC,KO,KSS,KVUE,LI,LLY,LOW,LRCX,LULU,LUV,LVS,LYFT,M,MA,MARA,MCD,MDB,META,MGM,MO,MRK,MRNA,MRVL,MS,MSFT,MSTR,MU,NCLH,NEE,NEM,NET,NFLX,NIO,NKE,NOW,NVDA,NVO,OKTA,ON,ORCL,OXY,PANW,PATH,PBR,PDD,PEP,PFE,PG,PINS,PLTR,PLUG,PM,PYPL,QCOM,RBLX,RCL,RDDT,RIOT,RIVN,RKLB,ROKU,RTX,SBUX,SCHW,SHOP,SLB,SMCI,SNAP,SNOW,SOFI,SOUN,T,TGT,TLRY,TSLA,TSM,TTD,TXN,U,UAL,UBER,ULTA,UNH,UPS,UPST,V,VALE,VZ,W,WBD,WDAY,WFC,WMT,XOM,XPEV,ZM,ZS').split(',').map(s=>s.trim().toUpperCase()).filter(Boolean);
const BASE_P={or:30,rv:1.5,opt:'atm',exit:'mix',stopAtr:.4,chart:true},T2R=4;
// profit rules, in % of what the option cost, after the spread. bank: sell at +20%. run: once up 30% never give back below +20%, and keep two thirds of the best gain, with no cap.
const BANK=.2,ARM=.3,KEEP=.65,floorOf=pk=>pk>=ARM?Math.max(BANK,pk*KEEP):null,runs=(P,g)=>P.exit==='run'||(P.exit==='mix'&&g.open>=3);//// T2R: profit target in units of the first risk
const proof=()=>{try{const p=JSON.parse(fs.readFileSync('backtest.json','utf8'));return p.v===6.2?p:null}catch(e){return null}},proven=()=>{const p=proof();return!!p&&p.pass===true},P4=()=>{const p=proof();return p&&p.params?{...BASE_P,...p.params}:BASE_P};
const offC=new Map();// New York clock without a slow date call per bar
function nyT(t){const k=Math.floor(t/864e5);let o=offC.get(k);if(o==null){const n=k*864e5+72e6,p=new Date(n).toLocaleTimeString('en-GB',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit'});o=(+p.slice(0,2)-20)*36e5;offC.set(k,o)}const x=new Date(t+o);return{day:x.toISOString().slice(0,10),min:x.getUTCHours()*60+x.getUTCMinutes()}}
const BULL=/\b(beats?|tops?|raises?|raised|upgrades?d?|surges?|soars?|jumps?|rall(?:y|ies)|gains?|higher|record|approv(?:al|es|ed)|wins?|awarded|partnership|buyback|to acquire|outperform|bullish)\b/gi;
const BEAR=/\b(miss(?:es|ed)?|cuts?|lowers?|lowered|lower|downgrades?d?|plunges?|falls?|falling|drops?|slides?|sinks?|tumbles?|probe|investigat\w+|lawsuit|sues?|recalls?|halts?|offering|dilution|bankrupt\w*|warns?|weak|layoffs?|reject(?:s|ed)?|fraud|underperform|bearish)\b/gi;
const newsDir=h=>Math.sign((h.match(BULL)||[]).length-(h.match(BEAR)||[]).length);
// 15-minute chart: bars from the last 6 days plus today, with the current price as the bar still forming
const to15=T=>{const o=[];let k=null;for(const b of T){const q=Math.floor(b.t/9e5);if(q!==k){k=q;o.push(b.c)}else o[o.length-1]=b.c}return o},h15Of=(days,k)=>days.slice(Math.max(0,k-6),k).flatMap(d=>to15(d.T));
function chart15(h,T,dir){const c=[...(h||[]),...to15(T)];if(c.length<60)return null;const n=c.length-1,L=dir>0,e9=ema(c,9),e21=ema(c,21),e50=ema(c,50),a=ema(c,12),b=ema(c,26),m=c.map((_,i)=>a[i]-b[i]),sg=ema(m,9),H=i=>m[i]-sg[i],r=rsi(c)[n];
  const on={ema:L?e9[n]>e21[n]:e9[n]<e21[n],trend:L?c[n]>e50[n]:c[n]<e50[n],macd:L?H(n)>0&&H(n)>H(n-1):H(n)<0&&H(n)<H(n-1),rsi:L?r>=50&&r<=75:r<=50&&r>=25};
  return{ok:on.ema&&on.trend&&(on.macd||on.rsi),on,rsi:r}}// both EMA checks are required, plus MACD or RSI
// T: today's finished 5-minute bars (with .min). c: {atr,avgOpen,prevClose,news,spy}. Uses only what was known at the end of the last bar.
function readSetup(T,c,P){const n=T.length-1,b=T[n],a=T[n-1],oe=570+P.or,avg=P.or===5?c.av5:c.avgOpen;if(n<1||b.min<Math.max(oe,P.from||0)||b.min>900||!(c.atr>0)||!(avg>0))return null;
  const OR=T.filter(x=>x.min<(P.or===60?600:oe));if(OR.length<(P.or===5?1:5)||T[0].min!==570)return null;const box=P.or===60?T.slice(Math.max(0,n-12),n):OR;if(P.or===60&&box.length<12)return null;// 60 = break of the last hour's range, any time of day
  const hi=Math.max(...box.map(x=>x.h)),lo=Math.min(...box.map(x=>x.l)),dir=b.c>hi&&a.c<=hi?1:b.c<lo&&a.c>=lo?-1:0;if(!dir)return null;
  const end=b.t+3e5,N=c.news.filter(x=>x.t<end);if(P.news!==false&&(!N.length||Math.sign(N.reduce((s,x)=>s+x.d,0))!==dir))return null;// news must agree
  let pv=0,vv=0;for(const x of T){pv+=(x.h+x.l+x.c)/3*x.v;vv+=x.v}if(dir*(b.c-(vv?pv/vv:b.c))<=0)return null;
  const rv=OR.reduce((s,x)=>s+x.v,0)/avg;if(rv<P.rv)return null;
  const ch=chart15(c.h15,T,dir);if(P.chart&&(!ch||!ch.ok))return null;
  const chg=(b.c/c.prevClose-1)*100,h=N.filter(x=>x.d===dir).at(-1)||N.at(-1),av=T.slice(Math.max(0,n-12),n).reduce((s,x)=>s+x.v,0)/Math.min(12,n),bv=av?b.v/av:1;
  const why=[h?`news agrees: ${h.h.length>90?h.h.slice(0,87)+'...':h.h}`:'',`first ${P.or===5?5:30} minutes had ${rv.toFixed(1)}x normal volume`,`broke ${dir>0?'above':'below'} its ${P.or===60?"last hour's":'opening'} range, ${chg>=0?'up':'down'} ${Math.abs(chg).toFixed(1)}% today`,ch?`15-minute chart: 9 EMA ${dir>0?'above':'below'} 21 EMA, price ${dir>0?'above':'below'} 50 EMA and VWAP, MACD ${ch.on.macd?'agrees':'not yet'}, RSI ${ch.rsi.toFixed(0)}`:'',c.spy===dir?'SPY moving the same way':c.spy===-dir?'SPY moving the other way':''].filter(Boolean);
  return{dir,score:Math.min(100,Math.round(50+10*Math.min(rv,3)+(c.spy===dir?20:0))),why,rvol:bv,open:rv,ok:true,R:P.stopAtr*c.atr,or:P.or,from:P.from||0,level:dir>0?hi:lo}}
function spyDir(T){if(!T||T.length<2)return 0;let pv=0,vv=0;for(const x of T){pv+=(x.h+x.l+x.c)/3*x.v;vv+=x.v}const v=pv/(vv||1),c=T.at(-1).c;return c>v?1:c<v?-1:0}
function dayCtx(days,k){// what is known before day k opens: average range, normal opening volume, last close, volatility
  if(k<21)return null;const D=days.slice(k-21,k),tr=[],lr=[];for(let i=1;i<D.length;i++){tr.push(Math.max(D[i].h,D[i-1].c)-Math.min(D[i].l,D[i-1].c));lr.push(Math.log(D[i].c/D[i-1].c))}
  const m=lr.reduce((s,x)=>s+x,0)/lr.length,sd=Math.sqrt(lr.reduce((s,x)=>s+(x-m)**2,0)/(lr.length-1)),L=D.slice(-14);
  return{atr:tr.slice(-14).reduce((s,x)=>s+x,0)/14,avgOpen:L.reduce((s,x)=>s+x.ov,0)/14,av5:L.reduce((s,x)=>s+x.o5,0)/14,prevClose:D.at(-1).c,prevEnd:D.at(-1).end,iv:Math.min(1.5,Math.max(.2,sd*Math.sqrt(252)*1.15))}}
function toDays(B){const out=[];let d=null;for(const b of B){const x=nyT(b.t);if(x.min<570||x.min>=960)continue;b.min=x.min;b.day=x.day;if(!d||d.day!==x.day){d={day:x.day,T:[],h:-1e9,l:1e9,ov:0,o5:0};out.push(d)}d.T.push(b);d.h=Math.max(d.h,b.h);d.l=Math.min(d.l,b.l);d.c=b.c;d.end=b.t+3e5;if(x.min<600)d.ov+=b.v;if(x.min<575)d.o5+=b.v}return out}
async function multiBars(syms,start,end,log){const out={};syms.forEach(s=>out[s]=[]);
  for(let i=0;i<syms.length;i+=25){let token=null,n=0;do{const q={symbols:syms.slice(i,i+25).join(','),timeframe:'5Min',start,limit:10000,adjustment:'split',feed:'iex'};if(end)q.end=end;if(token)q.page_token=token;
      let j;for(let k=0;;k++)try{j=await alp('/v2/stocks/bars',q);break}catch(e){if(k>=4)throw e;await sleep(/429/.test(e.message)?20000:3000*(k+1))}
      for(const[s,a]of Object.entries(j.bars||{}))for(const b of a)out[s].push({t:Date.parse(b.t),o:b.o,h:b.h,l:b.l,c:b.c,v:b.v});token=j.next_page_token;if(log&&++n%20===0)console.log('bars',i,n);if(log)await sleep(310)}while(token)}
  return out}
// Benzinga through Massive ($99 add-on). If the key has no access, Alpaca's free news is used and Benzinga is tried again after an hour.
let bzOff=0,newsSrc='Alpaca';
async function bzNews(syms,start,end,size=50){const out={};syms.forEach(s=>out[s]=[]);for(let i=0;i<syms.length;i+=size){const q={'tickers.any_of':syms.slice(i,i+size).join(','),'published.gte':start,fields:'published,title,tickers',sort:'published.asc',limit:10000};if(end)q['published.lte']=end;
    let j=await api('/benzinga/v2/news',q);for(let p=0;p<200;p++){for(const x of j.results||[]){const y=x.tickers||[];if(!x.title||!y.length||y.length>4)continue;const h=String(x.title).replace(/&#39;|&rsquo;/g,"'").replace(/&amp;/g,'&').replace(/\s+/g,' ').trim(),r={t:Date.parse(x.published),h,d:newsDir(h)};if(!(r.t>0))continue;for(const s of y)if(out[s])out[s].push(r)}if(!j.next_url)break;j=await getUrl(j.next_url)}if(end)console.log('Benzinga',Math.min(i+size,syms.length),'of',syms.length)}
  for(const s in out)out[s].sort((a,b)=>a.t-b.t);return out}
async function multiNews(syms,start,end,log){if(CFG.key&&!end&&Date.now()>bzOff)try{const o=await bzNews(syms,start);newsSrc='Benzinga';return o}catch(e){newsSrc='Alpaca';const no=/^(401|403|404)/.test(e.message);bzOff=Date.now()+(no?36e5:60000);console.error('Benzinga',e.message.replace(/apiKey=[^&\s]+/g,'').slice(0,120))}
  const out={};syms.forEach(s=>out[s]=[]);
  for(let i=0;i<syms.length;i+=10){let token=null,n=0;do{const q={symbols:syms.slice(i,i+10).join(','),start,limit:50,sort:'asc'};if(end)q.end=end;if(token)q.page_token=token;
      let j;for(let k=0;;k++)try{j=await alp('/v1beta1/news',q);break}catch(e){if(k>=4)throw e;await sleep(/429/.test(e.message)?20000:3000*(k+1))}
      for(const x of j.news||[]){const y=x.symbols||[];if(y.length>4||!x.headline)continue;const h=String(x.headline).replace(/\s+/g,' ').trim(),r={t:Date.parse(x.created_at),h,d:newsDir(h)};for(const s of y)if(out[s])out[s].push(r)}
      token=j.next_page_token;if(log&&++n%50===0)console.log('news',i,n);if(log)await sleep(310)}while(token&&n<4000)}
  return out}
/* ---------- backtest: node signal-bot.mjs --backtest ---------- */
const FEES=2.4,SPR={atm:.05,itm:.035},strikeFor=(E,dir,iv,opt)=>opt==='itm'?E*Math.exp(-dir*.675*iv*Math.sqrt(17/365)):E;// dollars per contract round trip; estimated spread
function playOut(T,i,s,c,P){// estimated option prices, worst case first inside each bar
  const e=T[i+1];if(!e)return null;const E=e.o,R=s.R,D=s.dir,K=strikeFor(E,D,c.iv,P.opt),Y=17/365,S=SPR[P.opt],p0=bs(E,K,Y,c.iv,D>0).p,val=(x,m)=>bs(x,K,Y-m/1440/365,c.iv,D>0).p,gain=(x,m)=>val(x,m)*(1-S/2)/(p0*(1+S/2))-1,run=runs(P,s),bank=!run&&P.exit!=='eod';if(!(p0>0))return null;
  let stop=E-D*R,pk=0,j=i+1;const done=(g,x,w)=>({ret:g-FEES/(p0*100),r:D*(x-E)/R,why:w,j,p0,E});
  for(;j<T.length;j++){const b=T[j],lo=D>0?b.l:b.h,hi=D>0?b.h:b.l,m=(b.t-e.t)/6e4+5,fl=run?floorOf(pk):null;
    if(fl!=null&&gain(lo,m)<=fl)return done(Math.min(fl,gain(b.o,m)),lo,'profit lock');
    if(D*(lo-stop)<=0){const x=D*(b.o-stop)<0?b.o:stop;return done(gain(x,m),x,stop===E?'breakeven':'stop')}
    if(gain(lo,m)<=-.35)return done(Math.min(-.35,gain(b.o,m)),lo,'option -35%');
    const g=gain(hi,m);if(bank&&g>=BANK)return done(BANK,hi,'+20%');pk=Math.max(pk,g);if(P.exit!=='eod'&&D*(hi-E)>=1.5*R)stop=E;
    if(j===T.length-1||(b.min>=940&&T[j+1].day===b.day&&T.at(-1).day===b.day))return done(gain(b.c,m),b.c,'end of day')}
  return null}
const mean=a=>a.reduce((s,x)=>s+x,0)/(a.length||1);
function stat(a,k='ret'){const n=a.length,by=new Map();for(const x of a){if(!by.has(x.day))by.set(x.day,[]);by.get(x.day).push(x[k])}const d=[...by.values()].map(mean),m=mean(d),sd=d.length>1?Math.sqrt(d.reduce((s,x)=>s+(x-m)**2,0)/(d.length-1)):0;// t is per day, because trades on one day move together
  return{n,days:d.length,avg:100*mean(a.map(x=>x[k])),win:n?100*a.filter(x=>x[k]>0).length/n:0,h20:n?100*a.filter(x=>x[k]>=.17).length/n:0,h100:a.filter(x=>x[k]>=1).length,t:sd?m/(sd/Math.sqrt(d.length)):0,r:mean(a.map(x=>x.r))}}
function findTrades(C,P,hold){const out=[];for(const x of C){for(let i=1;i<x.T.length-1;i++){const g=readSetup(x.T.slice(0,i+1),{...x.c,news:x.news,spy:0},P);if(!g)continue;const r=playOut(hold?[...x.T,...x.next]:x.T,i,g,x.c,P);if(r)out.push({day:x.day,s:x.s,dir:g.dir,at:x.T[i+1].t,open:g.open,R:g.R,i,x,...r});break}}return out}
/* the same trades again with real recorded bid and ask prices */
async function quoteAt(sym,t){for(let k=0;;k++)try{const q=((await api(`/v3/quotes/${sym}`,{'timestamp.lte':String(Math.round(t))+'000000',order:'desc',sort:'timestamp',limit:1})).results||[])[0];return q&&q.bid_price>0&&q.ask_price>=q.bid_price&&t-q.sip_timestamp/1e6<30*6e4?{bid:q.bid_price,ask:q.ask_price}:null}catch(e){if(k>=2)throw e;await sleep(2000)}}
async function realTrade(x,P){const T=x.x.T,D=x.dir,E=x.E,K0=strikeFor(E,D,x.x.c.iv,P.opt),d=n=>new Date(Date.parse(x.day+'T12:00:00Z')+n*864e5).toISOString().slice(0,10);
  const L=((await api('/v3/reference/options/contracts',{underlying_ticker:x.s,contract_type:D>0?'call':'put',as_of:x.day,'expiration_date.gte':d(7),'expiration_date.lte':d(30),'strike_price.gte':(K0*.93).toFixed(2),'strike_price.lte':(K0*1.07).toFixed(2),limit:1000})).results||[]).filter(o=>(o.shares_per_contract||100)===100);if(!L.length)return{skip:'no contract'};
  const gap=o=>Math.abs((Date.parse(o.expiration_date)-Date.parse(x.day))/864e5-17),exps=[...new Set(L.map(o=>o.expiration_date))].sort((a,b)=>gap({expiration_date:a})-gap({expiration_date:b}));let o=null,q=null;
  for(const ex of exps.slice(0,2)){o=L.filter(z=>z.expiration_date===ex).sort((a,b)=>Math.abs(a.strike_price-K0)-Math.abs(b.strike_price-K0))[0];q=await quoteAt(o.ticker,x.at+20000);if(q&&(q.ask-q.bid)/((q.ask+q.bid)/2)<=.1)break;q=null}
  if(!q)return{skip:'spread over 10%'};const paid=q.ask,run=runs(P,x),bank=!run&&P.exit!=='eod';let stop=E-D*x.R,pk=0;const fin=(bid,why)=>({ret:bid/paid-1-FEES/(paid*100),why,paid,sp:(q.ask-q.bid)/((q.ask+q.bid)/2),sym:o.ticker});let last=q.bid;
  for(let j=x.i+1;j<T.length;j++){const b=T[j],lo=D>0?b.l:b.h,hi=D>0?b.h:b.l,z=await quoteAt(o.ticker,b.t+3e5);if(z)last=z.bid;const g=last/paid-1,fl=run?floorOf(pk):null;
    if(D*(lo-stop)<=0)return fin(last,'stop');if(g<=-.35)return fin(last,'option -35%');if(bank&&g>=BANK)return fin(paid*(1+BANK),'+20%');if(fl!=null&&g<=fl)return fin(last,'profit lock');
    pk=Math.max(pk,g);if(P.exit!=='eod'&&D*(hi-E)>=1.5*x.R)stop=E;if(b.min>=940||j===T.length-1)return fin(last,'end of day')}
  return{skip:'no later prices'}}
async function realCheck(tr,P){const out=[],skip={};let k=0,bad=0;await Promise.all(Array.from({length:8},async()=>{while(k<tr.length&&bad<20){const x=tr[k++];try{const r=await realTrade(x,P);if(r.skip)skip[r.skip]=(skip[r.skip]||0)+1;else out.push({day:x.day,s:x.s,dir:x.dir,est:x.ret,...r,r:x.r})}catch(e){if(++bad===1)console.error('real prices',e.message.replace(/apiKey=[^&\s]+/g,''))}if(k%50===0)console.log('real prices',k,'of',tr.length)}}));return{out,skip,bad}}
async function oldNews(syms,start,end){const out={};let calls=0,bad=0;for(const s of syms){out[s]=[];try{let j=await api('/v2/reference/news',{ticker:s,'published_utc.gte':start.slice(0,10),'published_utc.lte':end.slice(0,10),order:'asc',sort:'published_utc',limit:1000},8);for(let p=0;;p++){calls++;for(const x of j.results||[]){if(!x.title||(x.tickers||[]).length>4)continue;const h=String(x.title).replace(/\s+/g,' ').trim();out[s].push({t:Date.parse(x.published_utc),h,d:newsDir(h)})}if(!j.next_url||p>=15)break;j=await getUrl(j.next_url,8)}}catch(e){if(++bad<=3)console.error('old news',s,e.message.replace(/apiKey=[^&\s]+/g,''));if(bad>=10&&!calls)break}
    if(Object.keys(out).length%20===0)console.log('news',Object.keys(out).length,'of',syms.length,'calls',calls)}return{out,calls,bad}}
async function candidates(days){const end=new Date(Date.now()-864e5).toISOString(),start=new Date(Date.now()-days*864e5).toISOString(),syms=UNI.filter(s=>s!=='SPY');console.log('loading news for',syms.length,'stocks');let W=null,newsFrom='Massive';if(CFG.key)try{const b=await bzNews(syms,start,end,10);if(Object.values(b).reduce((a,x)=>a+x.length,0)>500||process.env.ANYNEWS){W=b;newsFrom='Benzinga'}}catch(e){console.error('Benzinga history',e.message.replace(/apiKey=[^&\s]+/g,'').slice(0,120))}if(CFG.key&&!W){const o=await oldNews(syms,start,end);if(Object.values(o.out).reduce((a,x)=>a+x.length,0)>500||process.env.ANYNEWS)W=o.out;console.log('old news',o.calls,'calls',o.bad,'errors')}if(!W){newsFrom='Alpaca';W=await multiNews(syms,start,end,true)}const C=[],all=new Set();
  for(let i=0;i<syms.length;i+=20){const part=syms.slice(i,i+20),B=await multiBars(part,start,end,false).catch(e=>{console.error('price history',part[0],e.message);return{}});for(const s of part){const D=toDays(B[s]||[]);D.forEach((d,k)=>{all.add(d.day);const c=dayCtx(D,k);if(!c||!d.T.length||Math.max(d.ov/(c.avgOpen||1e9),d.o5/(c.av5||1e9))<1.5)return;const N=(W[s]||[]).filter(n=>n.t>=c.prevEnd&&n.t<d.end);if(!N.some(n=>n.d)&&Math.max(d.ov/(c.avgOpen||1e9),d.o5/(c.av5||1e9))<3)return;c.h15=h15Of(D,k);C.push({s,day:d.day,T:d.T,c,news:N,next:D.slice(k+1,k+3).flatMap(z=>z.T)})})}
    console.log('stocks',Math.min(i+20,syms.length),'of',syms.length,'days in play',C.length)}
  return{newsFrom,C,all:[...all].sort(),headlines:Object.values(W).reduce((a,x)=>a+x.length,0)}}
/* ---------- the same signals, trading the shares instead of options ---------- */
const SLIP=.0005;// 0.05% lost on each side, 0.1% on stops
function shareOut(T,i,s,P){const e=T[i+1];if(!e)return null;const D=s.dir,E=e.o*(1+D*SLIP),R=s.R;let stop=E-D*R,best=E;const fin=(x,why,k=SLIP)=>{const X=x*(1-D*k);return{ret:D*(X/E-1),r:D*(X-E)/R,why}};
  for(let j=i+1;j<T.length;j++){const b=T[j],lo=D>0?b.l:b.h,hi=D>0?b.h:b.l;if(D*(lo-stop)<=0)return fin(D*(b.o-stop)<0?b.o:stop,'stop',2*SLIP);if(P.exit==='2R'&&D*(hi-E)>=2*R)return fin(E+D*2*R,'target',0);
    if(P.exit==='trail'){if(D*(hi-best)>0)best=hi;if(D*(best-E)>=R)stop=D>0?Math.max(stop,best-R):Math.min(stop,best+R)}if(b.min>=940||j===T.length-1)return fin(b.c,'end of day')}return null}
function findShares(C,P){const out=[];for(const x of C)for(let i=1;i<x.T.length-1;i++){const g=readSetup(x.T.slice(0,i+1),{...x.c,news:x.news,spy:0},P);if(!g)continue;const r=shareOut(x.T,i,g,P);if(r)out.push({day:x.day,s:x.s,dir:g.dir,...r});break}return out}
function sharesTest(C,cut){const G=[];for(const [news,rv] of[[true,1.5],[true,3],[false,3]])for(const or of[5,30,60])for(const exit of['eod','2R','trail'])for(const stopAtr of[.15,.4]){const P={news,rv,or,exit,stopAtr,chart:true},tr=findShares(C,P),L=tr.filter(x=>x.dir>0),S=tr.filter(x=>x.dir<0);G.push({params:P,train:stat(L.filter(x=>x.day<cut)),test:stat(L.filter(x=>x.day>=cut)),shorts:stat(S)})}
  // buys only: shorting needs a margin account
  const ok=G.filter(g=>g.train.n>=100),b=ok.slice().sort((x,y)=>y.train.t-x.train.t)[0];if(!b)return{pass:false,why:'fewer than 100 trades in the older period',grid:G};return{pass:b.train.avg>0&&b.test.n>=60&&b.test.avg>0&&b.test.t>=2,params:b.params,train:b.train,test:b.test,shorts:b.shorts,grid:G}}
async function backtest(){const{C,all,headlines,newsFrom}=await candidates(+(env.BT_DAYS||1100));if(all.length<60)throw new Error('not enough price history');const cut=all[Math.floor(all.length*.6)],grid=[],SH=sharesTest(C,cut),q={};for(const x of C)if(x.news.some(n=>n.d)){const k=x.day.slice(0,4)+' Q'+Math.ceil(+x.day.slice(5,7)/3);q[k]=(q[k]||0)+1}console.log('news days by quarter',JSON.stringify(q));
  for(const [or,from] of[[5,0],[30,0],[60,0],[60,720]])for(const rv of[1.5,3])for(const opt of['atm','itm'])for(const exit of['bank','run','eod']){const P={or,from,rv,opt,exit,stopAtr:.4,chart:true},tr=findTrades(C,P);grid.push({params:P,train:stat(tr.filter(x=>x.day<cut)),test:stat(tr.filter(x=>x.day>=cut)),tr})}
  // choose on the older 60% only. The newer 40% is then judged once, with real option prices.
  const ok=grid.filter(g=>g.train.n>=60),best=(ok.length?ok:grid).slice().sort((a,b)=>b.train.t-a.train.t)[0],P=best.params,newer=best.tr.filter(x=>x.day>=cut);let step=Math.max(1,Math.ceil(newer.length/400));const rc=CFG.key?await realCheck(newer.filter((_,i)=>i%step===0),P):{out:[],skip:{},bad:0};
  const real=stat(rc.out),cheap=stat(rc.out.filter(x=>x.paid*100<=CFG.maxCost&&x.paid>=CFG.minOpt)),est=stat(rc.out,'est'),pass=real.n>=40&&real.avg>0&&real.t>=2&&cheap.n>=20&&cheap.avg>0&&best.train.n>=60&&best.train.avg>0,hold=stat(findTrades(C,P,true)),noChart=stat(findTrades(C,{...P,chart:false}));
  const tr60=findTrades(C,{...P,or:60,from:0}),pm60=findTrades(C,{...P,or:60,from:720}),TM={settings:'chosen option and exit',firstThirtyMinuteBreakout:stat(findTrades(C,{...P,or:30,from:0})),hourBreakoutMorning:stat(tr60.filter(x=>nyT(x.at).min<720)),hourBreakoutAfternoon:stat(pm60)};const R={v:6.2,made:new Date().toISOString(),pass,params:P,from:all[0],cut,to:all.at(-1),stocks:UNI.length,headlines,newsFrom,newsDaysByQuarter:q,shares:SH,train:best.train,test:real,testEstimated:best.test,sameTradesEstimated:est,affordable:cheap,realSpread:100*mean(rc.out.map(x=>x.sp)),skipped:rc.skip,errors:rc.bad,hold3days:hold,allEstimated:stat(best.tr),withoutChartCheck:noChart,byTime:TM,grid:grid.map(({params,train,test})=>({params,train,test})),last:rc.out.sort((a,b)=>a.day<b.day?-1:1).slice(-60).map(x=>({day:x.day,sym:x.sym,paid:x.paid,ret:Math.round(1000*x.ret)/10,why:x.why}))};fs.writeFileSync('backtest.json',JSON.stringify(R,null,1));
  const f=x=>`${x.n} trades, ${x.win.toFixed(0)}% winners, average ${x.avg>=0?'+':''}${x.avg.toFixed(1)}%`;
  const thin=best.train.n<60,p2=x=>`${x.n} trades, ${x.win.toFixed(0)}% winners, average ${x.avg>=0?'+':''}${x.avg.toFixed(2)}%`;
  const msg=[thin?`INCOMPLETE TEST. The older period has only ${best.train.n} option trades, so the settings could not be chosen properly.`:'',SH.params?`SHARES ${SH.pass?'PASSED':'NOT PROVEN'}, buys only\nOlder 60%: ${p2(SH.train)}\nNewer 40%: ${p2(SH.test)}\nSettings: ${SH.params.news?'with news':'volume only'}, ${SH.params.or===60?'1-hour breakout':`first ${SH.params.or} minutes`}, ${SH.params.rv}x volume, ${SH.params.exit==='eod'?'hold to the end of the day':SH.params.exit==='2R'?'sell at 2x the risk':'trailing stop'}, stop ${SH.params.stopAtr} of the daily range`:`SHARES: ${SH.why}`,'OPTIONS',pass?'PASSED with real option prices. Paper trade it before using real money.':'NOT PROVEN. Alerts only, no automatic orders.',`${R.from} to ${R.to}, ${R.stocks} stocks, ${headlines.toLocaleString()} headlines from ${newsFrom}, plus 15-minute chart`,`Older 60%, estimated prices: ${f(R.train)}`,`Newer 40%, REAL option prices: ${f(real)}`,`Of those, contracts up to $${CFG.maxCost}: ${f(cheap)}`,`${real.h20.toFixed(0)}% reached about +20%, ${real.h100} passed +100%`,`Real spread: ${R.realSpread.toFixed(1)}%`,`Whole period, estimated: with the 15-minute chart check ${f(R.allEstimated)}; without it ${f(noChart)}`,`Held up to 3 days instead, estimated: ${f(hold)}`,`All-day setup, estimated: before noon ET ${f(TM.hourBreakoutMorning)}; after ${f(TM.hourBreakoutAfternoon)}`,`Best settings: ${P.or===60?(P.from?'1-hour breakout after noon ET':'1-hour breakout, any time'):`first ${P.or} minutes`}, ${P.rv}x volume, ${P.opt==='itm'?'in-the-money':'at-the-money'} option, ${P.exit==='bank'?'sell at +20%':P.exit==='run'?'let winners run':'sell at the stop or end of day'}`].filter(Boolean).join('\n');
  console.log(msg);await push('BACKTEST',msg,pass)}
/* ---------- trend score: 0-100, the share of chart checks that are bullish. 85+ = calls, 15 or less = puts ---------- */
const SCORE_UP=85,SCORE_LIST=(env.SCORE_LIST||'SPY,QQQ,NVDA,TSLA,AAPL,AMD,META,AMZN,MSFT,GOOGL').split(',').map(x=>x.trim().toUpperCase()).filter(Boolean);
function trendScore(T,h15,closes){if(!T||T.length<3||T[0].min!==570||closes.length<200)return null;const c15=[...h15,...to15(T)];if(c15.length<60)return null;const p=T.at(-1).c,n=c15.length-1,avg=k=>closes.slice(-k).reduce((a,b)=>a+b,0)/k,e9=ema(c15,9)[n],e21=ema(c15,21)[n],e50=ema(c15,50)[n],a=ema(c15,12),b=ema(c15,26),m=c15.map((_,i)=>a[i]-b[i]),sg=ema(m,9)[n],r=rsi(c15)[n];
  let pv=0,vv=0;for(const x of T){pv+=(x.h+x.l+x.c)/3*x.v;vv+=x.v}const OR=T.filter(x=>x.min<580),hi=Math.max(...OR.map(x=>x.h)),lo=Math.min(...OR.map(x=>x.l));
  const C=[['200-day trend',10,p>avg(200)],['20-day trend',10,p>avg(20)],['9 over 21 EMA',15,e9>e21],['50 EMA',10,p>e50],['MACD',10,m[n]>sg],['RSI over 50',10,r>50],['VWAP',15,p>pv/(vv||1)],['opening range',10,p>hi?1:p<lo?0:.5],['above yesterday',10,p>closes.at(-1)]];
  return{score:Math.round(C.reduce((s,[,w,v])=>s+w*Number(v),0)),p,up:C.filter(x=>Number(x[2])===1).map(x=>x[0]),dn:C.filter(x=>Number(x[2])===0).map(x=>x[0])}}
const scoreBand=s=>s>=85?'85+':s>=60?'60-84':s>40?'41-59':s>15?'16-40':'0-15',scoreWord=s=>s>=SCORE_UP?`${s}% BULLISH, calls`:s<=100-SCORE_UP?`${100-s}% BEARISH, puts`:s>=50?`${s}% bullish, WAIT`:`${100-s}% bearish, WAIT`;
let SPREP=null;
async function scorePrep(){const d=today();if(SPREP&&SPREP.d===d)return SPREP;const B=await multiBars(SCORE_LIST,new Date(Date.now()-12*864e5).toISOString()),m={};for(const s of SCORE_LIST){const D=toDays(B[s]||[]).filter(x=>x.day<d),day=(await alpBars(s,'1D',420)).filter(b=>ymd(new Date(b.t))<d).map(b=>b.c);m[s]={h15:h15Of(D,D.length),closes:day}}return SPREP={d,m}}
async function scanScore(){const now=Date.now(),m=etMin(now),d=today();if(m<586||m>=CLOSE-30)return;const bk=Math.floor((now-20000)/900000);if(st.scB===bk)return;st.scB=bk;const P=await scorePrep(),B=await multiBars(SCORE_LIST,new Date(now-9*36e5).toISOString()),R=[];
  for(const s of SCORE_LIST){const D=toDays((B[s]||[]).filter(b=>b.t+3e5<=now)).at(-1);if(!D||D.day!==d)continue;const x=trendScore(D.T,P.m[s].h15,P.m[s].closes);if(x)R.push({s,...x})}
  if(!R.length)return;const side=x=>x>=SCORE_UP?1:x<=100-SCORE_UP?-1:0,old=st.scores&&st.scores.d===d?st.scores.v:{},flip=R.filter(x=>['SPY','QQQ'].includes(x.s)&&old[x.s]!=null&&side(x.score)&&side(old[x.s])!==side(x.score));st.scores={d,v:Object.fromEntries(R.map(x=>[x.s,x.score]))};
  const slot=[[870,'d'],[750,'c'],[645,'b'],[0,'a']].find(z=>m>=z[0])[1]+d,due=!st.sent['sc'+slot];if(due)st.sent['sc'+slot]=1;saveSt();if(!due&&!flip.length)return;
  let cal=null;try{const j=JSON.parse(fs.readFileSync('backtest.json','utf8'));if(j.v===10.1)cal=j.bands}catch(e){}
  const L=[];for(const x of due?R:flip){L.push(`${x.s} ${f2(x.p)}: ${scoreWord(x.score)}`);if(!['SPY','QQQ'].includes(x.s))continue;L.push(`  Bullish: ${x.up.join(', ')||'none'}`,`  Bearish: ${x.dn.join(', ')||'none'}`);const k=side(x.score);
    if(k){const b=cal&&cal[scoreBand(x.score)];if(b&&b.n>=30)L.push(`  In testing, scores like this were right ${Math.round(k>0?b.up:100-b.up)}% of the time (${b.n} days)`);try{const c=await extContract(x.s,x.p,k);if(c)L.push(`  To watch: ${fmtExp(c.exp)} $${c.K} ${k>0?'Call':'Put'}, bid $${c.bid.toFixed(2)} ask $${c.ask.toFixed(2)}`)}catch(e){console.error('score contract',e.message.replace(/apiKey=[^&\s]+/g,''))}}}
  await push(`TREND SCORE${due?'':' CHANGED'}`,`${L.join('\n')}\nThe score is the share of chart checks that agree, not the chance of profit. ${cal?'':'Not tested yet. '}Not a buy signal by itself.`,(R.find(x=>x.s==='SPY')||R[0]).score>=50)}

/* ---------- SPY and QQQ test: every trade priced with recorded option bids and asks ---------- */
const LAB={syms:['SPY','QQQ'],from:env.ETF_START||'2022-03-08',leg:1.5,width:5,cwidth:3,cheap:2.5};// leg: fees per contract, round trip
function labDays(B){return toDays(B).filter(d=>d.T.length>=30).map(d=>{const last=d.T.at(-1),full=last.min>=940,e=full?d.T.filter(b=>b.min<=940).at(-1):d.T.at(-4),m=new Map(d.T.map(b=>[b.min+5,b.c]));return{day:d.day,T:d.T,o:d.T[0].o,c:last.c,p:e.c,pt:e.t+3e5,m}})}
const BANDS=[];
function labSignals(sym,D){const out=[],sma=(a,n)=>mean(a.slice(-n)),add=(name,k,dir,t,px,x)=>out.push({name,sym,day:D[k].day,dir,t0:t,px,...x});
  for(let k=200;k<D.length;k++){const d=D[k];if(d.day<LAB.from)continue;const prev=D[k-1].c;// same day: price leaves the range that is normal for that time of day, last 14 days
    let pos=null;let pv=0,vv=0;for(const b of d.T){pv+=(b.h+b.l+b.c)/3*b.v;vv+=b.v;const min=b.min+5;if(b.t+3e5>d.pt)break;if(min%30||min<600)continue;const w=[];for(let q=k-14;q<k;q++){const c=D[q].m.get(min);if(c)w.push(Math.abs(c/D[q].o-1))}if(w.length<10)continue;
      const s=mean(w),up=Math.max(d.o,prev)*(1+s),dn=Math.min(d.o,prev)*(1-s),vw=vv?pv/vv:b.c;if(!pos){if(min>900)break;const dir=b.c>up?1:b.c<dn?-1:0;if(dir)pos={dir,t:b.t+3e5,px:b.c}}else if(pos.dir*(b.c-(pos.dir>0?Math.max(up,vw):Math.min(dn,vw)))<0){pos.x=b.t+3e5;break}}
    if(pos)add('sameday',k,pos.dir,pos.t,pos.px,{t1:pos.x||d.pt,dte:7})}
  // trend score at 9:45 and 10:45 AM ET, held to 15 minutes before the close
  for(let k=200;k<D.length;k++){const d=D[k];if(d.day<LAB.from)continue;const cl=D.slice(k-200,k).map(x=>x.c),h=h15Of(D,k);for(const [min,nm] of[[585,'945'],[645,'1045']]){const T=d.T.filter(b=>b.min+5<=min),x=trendScore(T,h,cl);if(!x||T.at(-1).min+5!==min)continue;const t=T.at(-1).t+3e5;if(t>=d.pt)continue;if(nm==='1045')BANDS.push({day:d.day,band:scoreBand(x.score),up:d.p>x.p});
      const dir=x.score>=60?1:x.score<=40?-1:0,q={t1:d.pt,dte:7};if(dir)add('score'+nm,k,dir,t,x.p,q);if(x.score>=SCORE_UP||x.score<=100-SCORE_UP)add('strong'+nm,k,dir,t,x.p,q);if(nm==='1045')add('nosignal',k,1,t,x.p,q)}}
  if(env.LAB_ALL!=='1')return out.filter(x=>/^score|^strong|^nosignal/.test(x.name));
  const hist=k=>[...D.slice(Math.max(0,k-220),k).map(x=>x.c),D[k].p],swing=(name,entry,exit,max)=>{for(let k=205;k<D.length-1;k++){if(D[k].day<LAB.from)continue;const dir=entry(k,hist(k));if(!dir)continue;let j=k+1;while(j<D.length-1&&j-k<max&&!exit(hist(j),dir))j++;if(j-k<max&&!exit(hist(j),dir))break;add(name,k,dir,D[k].pt,D[k].p,{t1:D[j].pt,held:j-k,dte:21});k=j-1}};
  swing('dip',(k,h)=>h.at(-1)>sma(h,200)&&rsi(h,2).at(-1)<10?1:0,h=>h.at(-1)>sma(h,5),5);
  swing('breakout',(k,h)=>{const p=h.at(-1),w=h.slice(-21,-1);return p>Math.max(...w)?1:p<Math.min(...w)&&p<sma(h,200)?-1:0},(h,dir)=>dir*(h.at(-1)-sma(h,10))<0,5);
  swing('nosignal',()=>1,()=>false,5);return out}
const qCache=new Map(),qGet=(s,t)=>{const k=s+t;if(!qCache.has(k))qCache.set(k,quoteAt(s,t));return qCache.get(k)};
async function labPrice(x){const D=x.dir,d=n=>new Date(Date.parse(x.day+'T12:00:00Z')+n*864e5).toISOString().slice(0,10),put=o=>o.contract_type==='put';
  const list=async(type,a,b)=>((await api('/v3/reference/options/contracts',{underlying_ticker:x.sym,contract_type:type,as_of:x.day,'expiration_date.gte':d(x.dte-3),'expiration_date.lte':d(x.dte+4),'strike_price.gte':a.toFixed(2),'strike_price.lte':b.toFixed(2),limit:1000})).results||[]).filter(o=>(o.shares_per_contract||100)===100);
  const near=(L,k)=>L.slice().sort((a,b)=>Math.abs(a.strike_price-k)-Math.abs(b.strike_price-k))[0],one=L=>{const g=o=>Math.abs((Date.parse(o.expiration_date)-Date.parse(x.day))/864e5-x.dte),e=L.slice().sort((a,b)=>g(a)-g(b))[0];return e?L.filter(o=>o.expiration_date===e.expiration_date):[]};
  const L=one(await list(D>0?'call':'put',x.px*(D>0?.985:.92),x.px*(D>0?1.08:1.015))),S=one(await list(D>0?'put':'call',x.px*(D>0?.94:.99),x.px*(D>0?1.01:1.06))),t0=x.t0+20000,t1=x.t1+20000,res={};if(!L.length)return res;
  const ok=q=>q&&(q.ask-q.bid)/((q.ask+q.bid)/2)<=.15||q&&q.ask-q.bid<=.05,mid=q=>(q.bid+q.ask)/2,A=near(L,x.px),qa=await qGet(A.ticker,t0),qb=await qGet(A.ticker,t1);
  const single=(o,a,b)=>({pnl:100*(b.bid-a.ask)-LAB.leg,mid:100*(mid(b)-mid(a)),risk:100*a.ask+LAB.leg,sp:(a.ask-a.bid)/mid(a),sym:o.ticker});
  if(ok(qa)&&qb)res.atm=single(A,qa,qb);
  // the closest strike to the price that costs $250 or less
  {const O=L.filter(o=>D*(o.strike_price-x.px)>=0).sort((a,b)=>D*(a.strike_price-b.strike_price));let lo=0,hi=O.length-1,best=null;while(lo<=hi){const m=(lo+hi)>>1,q=await qGet(O[m].ticker,t0);if(q&&q.ask<=LAB.cheap){best=[O[m],q];hi=m-1}else lo=m+1}if(best&&best[1].ask>=.3&&ok(best[1])){const e=await qGet(best[0].ticker,t1);if(e)res.cheap=single(best[0],best[1],e)}}
  const pair=async(b,s,credit)=>{if(!b||!s||b.ticker===s.ticker)return null;const[b0,s0,b1,s1]=await Promise.all([qGet(b.ticker,t0),qGet(s.ticker,t0),qGet(b.ticker,t1),qGet(s.ticker,t1)]);if(!ok(b0)||!ok(s0)||!b1||!s1)return null;const w=Math.abs(b.strike_price-s.strike_price),net=b0.ask-s0.bid;if(credit?net>=0:net<=0||net>=w)return null;
    const end=credit?Math.min(0,Math.max(-w,b1.bid-s1.ask)):Math.max(0,Math.min(w,b1.bid-s1.ask));// a spread is never worth less than nothing or more than its width
    return{pnl:100*(end-net)-2*LAB.leg,mid:100*((mid(b1)-mid(s1))-(mid(b0)-mid(s0))),risk:100*(credit?w+net:net)+2*LAB.leg,sp:((b0.ask-b0.bid)+(s0.ask-s0.bid))/Math.max(.01,Math.abs(net)),sym:`${b.ticker} / ${s.ticker}`}};
  const f=near(L,A.strike_price+D*LAB.width);const p=await pair(A,f,false);if(p)res.debit=p;
  if(S.length){const s=near(S,x.px*(1-D*.01)),b=near(S,s.strike_price-D*LAB.cwidth),c=await pair(b,s,true);if(c)res.credit=c}
  return res}
function labStat(a){const by=new Map();for(const x of a){if(!by.has(x.day))by.set(x.day,[]);by.get(x.day).push(x.ret)}const d=[...by.values()].map(mean),m=mean(d),sd=d.length>1?Math.sqrt(d.reduce((s,x)=>s+(x-m)**2,0)/(d.length-1)):0,r=a.map(x=>x.risk).sort((p,q)=>p-q);let eq=0,pk=0,dd=0;for(const x of a.slice().sort((p,q)=>p.t0-q.t0)){eq+=x.pnl;pk=Math.max(pk,eq);dd=Math.max(dd,pk-eq)}
  return{n:a.length,win:a.length?100*a.filter(x=>x.pnl>0).length/a.length:0,avg:100*mean(a.map(x=>x.ret)),avgMid:100*mean(a.map(x=>x.mid/x.risk)),dollars:mean(a.map(x=>x.pnl)),total:eq,drawdown:dd,risk:r[Math.floor(r.length/2)]||0,spread:100*mean(a.map(x=>x.sp)),t:sd?m/(sd/Math.sqrt(d.length)):0}}
const LNAME={score945:'Trend score 60% or more at 6:45 AM PT',strong945:'Trend score 85% or more at 6:45 AM PT',score1045:'Trend score 60% or more at 7:45 AM PT',strong1045:'Trend score 85% or more at 7:45 AM PT',nosignal:'Buy a call every day, no score'},KNAME={atm:'single option at the money',cheap:'single option under $250',debit:'debit spread, $5 wide',credit:'credit spread, $3 wide'};
async function labBacktest(){const B=await multiBars(LAB.syms,'2021-04-01T00:00:00Z',new Date(Date.now()-864e5).toISOString(),true),X=[];for(const s of LAB.syms){const D=labDays(B[s]);console.log(s,D.length,'days',D[0]&&D[0].day,'to',D.length?D.at(-1).day:'');X.push(...labSignals(s,D))}
  if(X.length<100)throw new Error('not enough SPY and QQQ history');console.log('trades to price',X.length);const rows=[];let k=0,bad=0,none=0,why='';
  await Promise.all(Array.from({length:8},async()=>{while(k<X.length&&bad<60){const x=X[k++];try{const r=await labPrice(x);if(!Object.keys(r).length)none++;for(const kind in r)rows.push({...x,kind,...r[kind],ret:r[kind].pnl/r[kind].risk})}catch(e){bad++;why=why||e.message.replace(/apiKey=[^&\s]+/g,'').slice(0,120);if(bad<4)console.error('lab',x.sym,x.day,why)}if(k%100===0)console.log('priced',k,'of',X.length)}}));
  const days=[...new Set(X.map(x=>x.day))].sort(),cut=days[Math.floor(days.length*.6)],G=[];for(const name of Object.keys(LNAME))for(const kind of Object.keys(KNAME)){const a=rows.filter(r=>r.name===name&&r.kind===kind);G.push({name,kind,train:labStat(a.filter(r=>r.day<cut)),test:labStat(a.filter(r=>r.day>=cut)),years:Object.fromEntries([...new Set(a.map(r=>r.day.slice(0,4)))].sort().map(y=>{const s=labStat(a.filter(r=>r.day.startsWith(y)));return[y,{n:s.n,avg:s.avg,total:s.total}]}))})}
  // chosen on the older 60%, among trades a small account can afford, then judged once on the newer 40%
  const can=G.filter(g=>g.name!=='nosignal'&&g.train.n>=40&&g.train.risk<=320),best=can.slice().sort((a,b)=>b.train.t-a.train.t)[0],base=best&&G.find(g=>g.name==='nosignal'&&g.kind===best.kind),pass=!!best&&best.train.avg>0&&best.test.n>=25&&best.test.avg>0&&best.test.t>=2&&best.test.avg>base.test.avg;
  const bands={};for(const b of BANDS){const z=bands[b.band]=bands[b.band]||{n:0,u:0};z.n++;if(b.up)z.u++}for(const k in bands)bands[k].up=100*bands[k].u/bands[k].n;const R={v:10.1,bands,made:new Date().toISOString(),pass,best:best&&{name:best.name,kind:best.kind},from:days[0],cut,to:days.at(-1),trades:X.length,noPrices:none,errors:bad,firstError:why,grid:G,last:rows.filter(r=>best&&r.name===best.name&&r.kind===best.kind).slice(-40).map(r=>({day:r.day,sym:r.sym,dir:r.dir,risk:Math.round(r.risk),pnl:Math.round(r.pnl)}))};fs.writeFileSync('backtest.json',JSON.stringify(R,null,1));
  const f=s=>`${s.n} trades, ${s.win.toFixed(0)}% winners, ${s.dollars>=0?'+':'-'}$${Math.abs(s.dollars).toFixed(0)} per trade`,msg=[bad>=60||none>X.length/2?`INCOMPLETE TEST: ${none} of ${X.length} trades had no prices, ${bad} errors. ${why}`:'',pass?'TREND SCORE: PASSED. No orders yet, send the result to Claude first.':'TREND SCORE: NOT PROVEN. No automatic orders.',`${R.from} to ${R.to}, real option prices on every trade`,best?`Best: ${LNAME[best.name]}, ${KNAME[best.kind]}`:'No version had enough trades',best?`Older 60%: ${f(best.train)}`:'',best?`Newer 40%: ${f(best.test)}, worst drop $${best.test.drawdown.toFixed(0)}`:'',best?`Buying a call every day: ${f(base.test)}`:'',best?`Typical risk per trade: $${best.test.risk.toFixed(0)}`:'','How often SPY or QQQ finished higher after 7:45 AM PT:',...['85+','60-84','41-59','16-40','0-15'].filter(k=>bands[k]).map(k=>`Score ${k}: ${bands[k].up.toFixed(0)}% (${bands[k].n} days)`)].filter(Boolean).join('\n');
  console.log(msg);await push('BACKTEST',msg,pass)}
/* ---------- live side ---------- */
let PREP=null,LISTED=null;
async function prep(){const d=today();if(PREP&&PREP.d===d)return PREP;const syms=[...new Set([...UNI,'SPY'])],B=await multiBars(syms,new Date(Date.now()-40*864e5).toISOString()),m={};
  for(const s of syms){const D=toDays(B[s]).filter(x=>x.day<d);D.push({});const c=dayCtx(D,D.length-1);if(c){c.h15=h15Of(D,D.length-1);m[s]=c}}PREP={d,m};console.log('prepared',Object.keys(m).length,'stocks');return PREP}
const holdSet=()=>{try{return new Set(fs.readFileSync('HOLD','utf8').toUpperCase().split(/[^A-Z]+/).filter(Boolean))}catch(e){return new Set()}};
/* option sweeps: one order split across exchanges in the same instant (Massive unusual-trades, condition 219) */
const SW={min:+(env.SWEEP_MIN_PREMIUM||200000),share:.75,mins:10};
function bursts(rows){const g=[];for(const r of rows.filter(r=>(r.flags||[]).includes('iso')).sort((a,b)=>a.ticker<b.ticker?-1:a.ticker>b.ticker?1:a.sip_timestamp-b.sip_timestamp)){const t=r.sip_timestamp/1e6,l=g.at(-1),v=r.price*r.size*100;
    if(l&&l.sym===r.ticker&&t-l.t1<=1000){l.t1=t;l.usd+=v;l.n+=r.size;l.ex.add(r.exchange);l.px=r.price}else g.push({sym:r.ticker,t0:t,t1:t,ts:r.sip_timestamp,usd:v,n:r.size,px:r.price,ex:new Set([r.exchange])})}return g}
async function sweepRows(tk,from,to){const q={'ticker.gte':`O:${tk}2`,'ticker.lt':`O:${tk}3`,'sip_timestamp.gte':new Date(from).toISOString(),limit:10000,sort:'sip_timestamp.desc'};if(to)q['sip_timestamp.lt']=new Date(to).toISOString();return(await api('/options/v1/unusual-trades',q)).results||[]}
async function sweeps(tk,mins=SW.mins,since=0){try{const G=bursts(await sweepRows(tk,Math.max(since,Date.now()-mins*60000))).filter(x=>x.usd>=20000).sort((a,b)=>b.usd-a.usd).slice(0,8);let up=0,dn=0;const L=[];
    for(const x of G){const q=((await api(`/v3/quotes/${x.sym}`,{'timestamp.lte':new Date(x.t0).toISOString(),order:'desc',sort:'timestamp',limit:1})).results||[])[0];if(!q||!(q.bid_price>0)||!(q.ask_price>q.bid_price))continue;
      const pos=(x.px-q.bid_price)/(q.ask_price-q.bid_price),call=/\d{6}C\d{8}$/.test(x.sym),side=pos>=.7?1:pos<=.3?-1:0;if(!side)continue;const d=call?side:-side;if(d>0)up+=x.usd;else dn+=x.usd;L.push({...x,d,side,call})}
    const t=up+dn;return{ok:true,usd:t,up:t?up/t:.5,L,dir:t>=SW.min?(up/t>=SW.share?1:up/t<=1-SW.share?-1:0):0}}catch(e){console.error('sweeps',tk,e.message.replace(/apiKey=[^&\s]+/g,''));return{ok:false,usd:0,up:.5,L:[],dir:0}}}
const sweepTxt=x=>{const m=/(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(x.sym);return`${x.side>0?'bought':'sold'} ${x.n.toLocaleString()} of the ${fmtExp(`20${m[1]}-${m[2]}-${m[3]}`)} $${+m[5]/1000} ${m[4]==='C'?'Call':'Put'}, ${money(x.usd)}, ${agoTxt(x.t1)}`};
const RUN0=Date.now();
const DAYK=['InPlay','Sweep'],isDay=p=>DAYK.includes(p.kind);
const autoOn=()=>TP_OK&&!fs.existsSync('STOP')&&(fs.existsSync('PAPER')||proven()),lim=()=>autoOn()?{t:CFG.maxT,l:CFG.maxL}:{t:Infinity,l:Infinity};// practice signals have no limit. Real orders keep theirs
const dayFull=()=>{const L=plans().filter(isDay),m=lim();return L.length>=m.t||L.filter(p=>p.r!=null&&p.r<0).length>=m.l};
const setups=()=>{const p=P4(),L=[p];if(p.or!==30)L.push({...p,or:30,from:0});if(p.or!==60||p.from)L.push({...p,or:60,from:0});return L};const ENTRY_END=()=>Math.min(906,CLOSE-54);
// plain reason a busy stock is not a signal right now, checked in the same order as readSetup
function whyNot(T,c){const n=T.length-1,b=T[n],nd=Math.sign(c.news.reduce((s,x)=>s+x.d,0));if(!c.news.length)return'no news today';if(!nd)return'news has no clear direction';const L=nd>0,W=L?'up':'down';if(T[0].min!==570||T.filter(x=>x.min<600).length<5)return'opening prices are missing';if(n<12)return`good news ${W}, still too early`;
  const box=T.slice(n-12,n),lv=L?Math.max(...box.map(x=>x.h)):Math.min(...box.map(x=>x.l)),out=nd*(b.c-lv)>0;let pv=0,vv=0;for(const x of T){pv+=(x.h+x.l+x.c)/3*x.v;vv+=x.v}const vw=nd*(b.c-pv/(vv||1))>0,ch=chart15(c.h15,T,nd),miss=[];
  if(!out)miss.push(`needs ${L?'above':'below'} ${f2(lv)}, now ${f2(b.c)}`);if(!vw)miss.push(`${L?'below':'above'} VWAP`);if(!ch)miss.push('chart history missing');else if(!ch.ok)miss.push('15-minute chart disagrees');return`news points ${W}, ${miss.length?miss.join(', '):'all checks pass'}`}
async function scanInPlay(){if(fs.existsSync('NOBUY'))return;const now=Date.now(),d=today();const PS=setups(),P=PS[0],rvOf=(x,m)=>Math.max(...PS.map(q=>{const a=q.or===5?m.av5:m.avgOpen;return a>0?(q.or===5?x.o5:x.ov)/a:0}));if(etMin(now)<Math.min(...PS.map(q=>570+q.or))||etMin(now)>=ENTRY_END())return;const pr=await prep(),B=await multiBars(Object.keys(pr.m),new Date(now-9*36e5).toISOString()),X={};
  for(const s in B){const D=toDays(B[s].filter(b=>b.t+3e5<=now)).at(-1);if(D&&D.day===d)X[s]=D}
  const sd=spyDir(X.SPY&&X.SPY.T),hot=Object.keys(X).filter(s=>s!=='SPY').map(s=>({s,rv:rvOf(X[s],pr.m[s])})).filter(x=>x.rv>=P.rv).sort((a,b)=>b.rv-a.rv);
  st.hot={d,L:hot.slice(0,12).map(x=>x.s)};const H=st.health={v:'10.1',t:now,started:RUN0,loaded:Object.keys(X).length,ready:Object.keys(pr.m).length,busy:hot.length};if(!hot.length){console.log('in play: none');return}
  const W=await multiNews(hot.slice(0,50).map(x=>x.s),new Date(Math.min(...hot.map(x=>pr.m[x.s].prevEnd))).toISOString()),get=s=>(W[s]||[]).filter(n=>n.t>=pr.m[s].prevEnd);
  H.news=newsSrc;H.headlines=hot.slice(0,50).reduce((a,x)=>a+get(x.s).length,0);H.why=Object.fromEntries(hot.slice(0,12).map(x=>[x.s,`${x.rv.toFixed(1)}x volume, ${whyNot(X[x.s].T,{...pr.m[x.s],news:get(x.s)})}`]));
  const slot=[[780,'c'],[660,'b'],[0,'a']].find(z=>etMin(now)>=z[0])[1]+d;if(!st.sent['hp'+slot]){st.sent['hp'+slot]=1;saveSt();await push('BOT CHECK',`Working. ${H.loaded} stocks checked, ${H.busy} busy, ${H.headlines} headlines from ${H.news}.\nSignals so far today: ${plans().filter(isDay).length}\n${Object.entries(H.why).slice(0,6).map(([k,v])=>`${k}: ${v}`).join('\n')}`,true)}
  if(!st.sent['play'+d]){st.sent['play'+d]=1;saveSt();await push('STOCKS IN PLAY',hot.slice(0,6).map(x=>{const n=get(x.s).at(-1),c=X[x.s].c;return`${x.s} ${f2(c)} (${c>=pr.m[x.s].prevClose?'+':''}${((c/pr.m[x.s].prevClose-1)*100).toFixed(1)}%) opening volume ${x.rv.toFixed(1)}x${n?`\n  ${n.h.slice(0,90)}`:''}`}).join('\n')+'\nWaiting for a breakout with news and volume behind it. Not a buy signal yet.',true)}
  const S=[];for(const{s}of hot){const c={...pr.m[s],news:get(s),spy:sd},g=PS.map(q=>readSetup(X[s].T,c,q)).find(Boolean),b=X[s].T.at(-1);if(!g||now-(b.t+3e5)>4*60000)continue;console.log('setup',s,g.dir,g.score,g.why.join(' | '));if(g.ok)S.push({s,g,b})}
  for(const{s,g,b}of S.sort((a,c)=>c.g.score-a.g.score)){const id=autoOn()?`${s}|play|${d}`:`${s}|play|${d}|${g.dir}`;if(st.seen[id]||st.seen[`${s}|sweep|${d}`])continue;if(autoOn()&&activePlans().some(isDay)||dayFull())break;st.seen[id]=1;saveSt();if(await openPlay(s,g,b)&&autoOn())break}}
async function scanSweeps(){const now=Date.now(),d=today();if(etMin(now)<CFG.start||etMin(now)>=846||!st.hot||st.hot.d!==d||!CFG.key||env.SWEEP_TRADES!=='1')return;if(activePlans().some(isDay)||dayFull())return;const pr=await prep();
  for(const s of st.hot.L){const id=`${s}|sweep|${d}`;if(st.seen[id]||st.seen[`${s}|play|${d}`]||!pr.m[s])continue;const w=await sweeps(s);if(!w.dir)continue;const last=Math.max(...w.L.filter(x=>x.d===w.dir).map(x=>x.t1));if(now-last>4*60000)continue;
    const T=(toDays((await multiBars([s],new Date(now-9*36e5).toISOString()))[s]).at(-1)||{});if(T.day!==d||T.T.length<7)continue;const b=T.T.at(-1);if(now-b.t>9*60000||spyDir(T.T)!==w.dir)continue;// price must be on the sweep's side of VWAP
    st.seen[id]=1;saveSt();const big=w.L.filter(x=>x.d===w.dir)[0];
    if(await openPlay(s,{dir:w.dir,kind:'Sweep',score:Math.round(100*(w.dir>0?w.up:1-w.up)),rvol:1,R:.4*pr.m[s].atr,why:[`${money(w.usd)} in sweeps in ${SW.mins} minutes, ${Math.round(100*(w.dir>0?w.up:1-w.up))}% ${w.dir>0?'bullish':'bearish'}`,`biggest: ${sweepTxt(big)}`,`${s} is ${w.dir>0?'above':'below'} VWAP on heavy opening volume`]},b,w))break}}
/* scorecard and automatic shut-off: only trades that were really sent count */
const book=()=>st.book=st.book||[],score=(L=book().filter(x=>x.auto))=>{let run=0;for(const x of [...L].reverse()){if(x.g<0)run++;else break}const l=L.slice(-20);return{n:L.length,last:l.length,avg:100*mean(l.map(x=>x.g)),win:l.length?100*l.filter(x=>x.g>0).length/l.length:0,run}};
function paused(){const since=fs.existsSync('RESUME')?st.resumed||(st.resumed=Date.now()):(st.resumed=0,0),s=score(book().filter(x=>x.auto&&x.t>since));return s.run>=5?'5 losses in a row':s.n>=20&&s.avg<0?`the last 20 trades averaged ${s.avg.toFixed(1)}%`:''}
const scoreLine=()=>{const s=score(),a=score(book());return a.n?`Scorecard, last ${a.last} alerts: ${a.win.toFixed(0)}% winners, average ${a.avg>=0?'+':''}${a.avg.toFixed(1)}% per option${s.n?`\nSent orders, last ${s.last}: ${s.win.toFixed(0)}% winners, average ${s.avg>=0?'+':''}${s.avg.toFixed(1)}%`:''}${paused()?`\nAUTO IS PAUSED: ${paused()}.`:''}`:''};
function autoGate(p,o){if(!CFG.tp)return'';const pz=paused();if(pz)return`AUTO: paused, because of ${pz}. Add a file named RESUME to start again.`;if(o.sp==null)return'AUTO: no order. There is no live bid and ask for this contract.';if(fs.existsSync('PAPER')||(p.kind==='InPlay'&&proven()&&p.or===P4().or&&etMin(Date.now())>=(P4().from||0)))return autoBuy(p,o,'');
  return p.kind==='Sweep'?'AUTO: no order. Sweep trades are paper only for now (needs the PAPER file).':proven()?'AUTO: no order. Alert only, the backtest passed a different setup.':'AUTO: no order. This setup has not passed the backtest.'}
async function openPlay(tk,g,b,w){const kind=g.kind||'InPlay',sw=kind==='Sweep',TR=sw?3:T2R,E=b.c,D=g.dir,sig={dir:D,kind,score:g.score,entry:E,stop:E-D*g.R,t1:E+D*g.R,t2:E+D*TR*g.R,t:b.t,rvol:g.rvol,obvOk:true,itm:!sw&&P4().opt==='itm'},nm=`${tk} ${D>0?'CALL':'PUT'}`;
  const once=async(k,t,m)=>{k+=today();if(!st.sent[k]){st.sent[k]=1;saveSt();await push(t,m,false)}return false};
  w=w||(CFG.key?await sweeps(tk,20):{ok:false,dir:0,usd:0,up:.5,L:[]});if(w.dir===-D)return once('flow'+tk,'NO TRADE',`Skipped ${nm}. Big option sweeps are going the other way (${money(w.usd)}).`);
  const o=await pickContract(tk,sig);if(!o||o.none){console.log('no contract',nm,o&&o.none);return once('noc','NO CONTRACT',`Skipped ${nm}. No option passed the checks.\n${o&&o.none}\nOnly the first skip each day is sent.`)}
  const p={tk,dir:D,kind,or:g.or,score:g.score,entry:E,stop:sig.stop,stop0:sig.stop,t1:sig.t1,t2:sig.t2,t:Date.now(),mode:sw?'bank':P4().exit==='eod'?'eod':runs(P4(),g)?'run':'bank',paid:o.mid*(1+(o.sp??.05)/2),st:'open',r:null,opt:o};if(sw)p.until=Date.now()+60*60000;plans().push(p);saveSt();
  const pf=proof(),au=await autoGate(p,o),n=o.qty,pc=x=>pctTxt(100*(x/o.mid-1));
  await push(`BUY ${nm}${pf&&pf.pass?'':' (practice)'}`,[pf&&pf.pass?'':'PRACTICE SIGNAL. This setup lost money in testing, so do not use real money.',`${sw?'SWEEP TRADE: ':''}${o.label} (expires in ${o.dte} days)`,`Buy: ${n?`${n} contract${n>1?'s':''}`:'SKIP, one contract is over your limits,'} at about $${o.mid.toFixed(2)}, never above $${(o.mid*1.03).toFixed(2)}`,`Cost: about $${Math.round(o.mid*100*(n||1))}${o.sp!=null?` · spread ${Math.round(o.sp*100)}%`:' · check the live bid/ask'}`,
    `Sell if ${tk} hits ${f2(p.stop)}: option about $${o.vs.toFixed(2)} (${pc(o.vs)})`,p.mode==='run'?`LOTTO DAY: no cap. Once it is up 30% the bot locks in at least +20% ($${(p.paid*1.2).toFixed(2)}) and follows it up. +100% would be $${(p.paid*2).toFixed(2)}`:p.mode==='eod'?'No profit cap: sells at the stop, on bad news, or at the end of the day':`Sell all with a limit at $${(p.paid*1.2).toFixed(2)} (+20%)`,`Closes by ${ptTime(sw?p.until:closeMs()-15*60000)} PT today${sw?' if it has not reached the target':', unless you hold it'}`,
    `Why, score ${g.score}: ${g.why.join('; ')}`,sw?'':w.ok?(w.usd?`Sweeps, last 20 min: ${money(w.usd)}, ${Math.round(100*w.up)}% bullish`:'Sweeps, last 20 min: none that show a side'):'Sweeps: no data',
    sw?'Backtest: none. Sweep trades have no proof yet.':pf?`Backtest: ${pf.pass?'passed':'NOT PROVEN'}, ${pf.test.n} recent trades averaged ${pf.test.avg>=0?'+':''}${pf.test.avg.toFixed(1)}%`:'',au].filter(Boolean).join('\n'),true);return true}
// live bid of the contract we hold; ignored when the quote is missing or very wide
async function optNow(p){if(!CFG.key||!p.opt||!p.opt.sym||!p.paid)return null;try{const r=(await api(`/v3/snapshot/options/${encodeURIComponent(p.tk)}/${p.opt.sym}`)).results||{},q=r.last_quote||{};return q.bid>0&&q.ask>q.bid&&(q.ask-q.bid)/((q.ask+q.bid)/2)<=.25?q.bid:null}catch(e){console.error('option price',e.message.replace(/apiKey=[^&\s]+/g,''));return null}}
/* sell side: price and news every 20 seconds, sweeps every minute */
const URGENT=/\b(halt(?:s|ed)?|offering|probe|investigat\w+|lawsuit|fraud|bankrupt\w*|recalls?|downgrad\w+|(?:cuts?|lowers?|slash\w*|withdraws?) (?:\w+ ){0,3}(?:outlook|guidance|forecast))\b/i;
async function managePlays(){const L=activePlans().filter(isDay);if(!L.length)return;const hm=etMin(Date.now());if(hm<570)return;const held=holdSet();
  const sn=await alp('/v2/stocks/snapshots',{symbols:[...new Set(L.map(p=>p.tk))].join(','),feed:'iex'}).catch(e=>{console.error('prices',e.message);return null});
  for(const p of L){const D=p.dir,R=Math.abs(p.entry-p.stop0),x=sn&&(sn.snapshots||sn)[p.tk],lt=x&&x.latestTrade,fresh=lt&&Date.parse(lt.t)>p.t&&Date.now()-Date.parse(lt.t)<15*60000;if(fresh)p.px=lt.p;const px=p.px??p.entry,hold=held.has(p.tk);
    if(p.day!==today()&&!p.held){await exitPlan(p,px,`This trade was still open after ${p.day}. Same-day trades should not stay open`);continue}
    if(fresh){const m=x.minuteBar,mt=m?Date.parse(m.t):0,lo=mt>p.t?(D>0?Math.min(px,m.l):Math.max(px,m.h)):px,hi=mt>p.t?(D>0?Math.max(px,m.h):Math.min(px,m.l)):px;
      if(D*((mt>(p.stopT||0)?lo:px)-p.stop)<=0){await exitPlan(p,px,p.stop===p.stop0?'Stop hit':D*(p.stop-p.entry)>0?'Trailing stop hit, profit locked in':'Breakeven stop hit');continue}
      if(p.mode!=='eod'&&D*(hi-p.entry)>=1.5*R&&D*(p.entry-p.stop)>0){p.stop=p.entry;p.stopT=Date.now();saveSt();await push(`MOVE STOP ${p.tk}`,`${p.tk} reached ${f2(px)}. Move your stop to breakeven: ${p.tk} ${f2(p.entry)}.${p.auto?'\nAUTO: the bot sends the exit itself.':''}`,true)}}
    const q=await optNow(p);if(q){const g=q/p.paid-1,pk=p.pk=Math.max(p.pk||0,g),fl=p.mode==='run'?floorOf(pk):null,T=x=>`${x>=0?'+':''}${Math.round(100*x)}%`;p.gain=g;
      if(g<=-CFG.autoStop/100){await exitPlan(p,px,`Option stop: ${T(g)}, bid $${q.toFixed(2)}`);continue}
      if(p.mode==='bank'&&g>=BANK){await exitPlan(p,px,`Profit target reached: option ${T(g)}, bid $${q.toFixed(2)}`);continue}
      if(fl!=null&&g<=fl){await exitPlan(p,px,`Profit locked in: option ${T(g)}, best was ${T(pk)}`);continue}
      const lv=pk>=1?Math.floor(pk):pk>=ARM?.3:0;if(p.mode==='run'&&lv>(p.lv||0)){p.lv=lv;saveSt();await push(`${lv>=1?'LOTTO':'PROFIT LOCKED'} ${p.tk} ${T(pk)}`,`Your ${p.opt.label} is up ${T(g)}, bid $${q.toFixed(2)}.\nIt sells if the option falls to $${(p.paid*(1+floorOf(pk))).toFixed(2)} (${T(floorOf(pk))}). No cap above.`,true)}}
    if(hm>=CLOSE-15){if(hold){if(p.held!==today()){p.held=today();p.until=0;saveSt();await push(`HOLDING ${p.tk}`,`You asked to hold ${p.tk} overnight${p.opt?`: ${p.opt.label}`:''}.\nThe bot cannot sell while the market is closed, so a gap can jump past your stop.\nRemove ${p.tk} from the HOLD file and it closes tomorrow.`,false)}}else await exitPlan(p,px,'End of day. Same-day trades never stay open overnight');continue}
    if(p.until&&!hold&&Date.now()>=p.until){await exitPlan(p,px,'Time is up for this quick trade');continue}
    // news: every pass, about 20 seconds apart. One new headline against the trade is enough to sell
    if(!p.newsSeen)p.newsSeen=[];const from=Math.max(p.t-120000,Date.now()-6*36e5),N=((await multiNews([p.tk],new Date(from).toISOString()).catch(e=>{console.error('live news',e.message);return{}}))[p.tk]||[]).filter(n=>n.t>=from&&!p.newsSeen.includes(n.h));
    if(N.length){p.newsSeen=[...p.newsSeen,...N.map(n=>n.h)].slice(-30);saveSt();const bad=N.filter(n=>(D>0&&URGENT.test(n.h))||n.d===-D);if(bad.length){const b=bad.at(-1);await exitPlan(p,px,`News against the trade, ${agoTxt(b.t)}: ${b.h.slice(0,120)}`);continue}}
    if(Date.now()-(p.nCk||p.t)<60000)continue;p.nCk=Date.now();
    if(CFG.key&&env.SWEEP!=='0'){const w=await sweeps(p.tk,SW.mins,p.t);if(w.dir===-D)await exitPlan(p,px,`Big option sweeps turned against the trade (${money(w.usd)})`)}}
  saveSt()}

/* ---------- dip alert: SPY and QQQ, same rules as the test. Alerts only, never sends an order ---------- */
const DIPS=['SPY','QQQ'],dips=()=>st.dips=st.dips||[],dipBook=()=>st.dipBook=st.dipBook||[];
const occTxt=o=>`${fmtExp(o.exp)} $${o.K} Call`;
async function dipRead(tk){const D=(await alpBars(tk,'1D',420)).map(b=>({day:ymd(new Date(b.t)),c:b.c})).filter(b=>b.day<today()),j=await alp('/v2/stocks/snapshots',{symbols:tk,feed:'iex'}),x=(j.snapshots||j)[tk],lt=x&&x.latestTrade;
  if(D.length<200||!lt||Date.now()-Date.parse(lt.t)>10*60000)throw new Error(`${tk}: ${D.length} days, no fresh price`);const h=[...D.slice(-220).map(b=>b.c),lt.p],avg=n=>h.slice(-n).reduce((a,b)=>a+b,0)/n;return{tk,D,p:lt.p,s200:avg(200),s5:avg(5),r:rsi(h,2).at(-1)}}
const isDip=x=>x.p>x.s200&&x.r<10;
async function dipContract(tk,p){const d=n=>ymd(new Date(Date.now()+n*864e5));let j=await api(`/v3/snapshot/options/${tk}`,{contract_type:'call','expiration_date.gte':d(18),'expiration_date.lte':d(25),'strike_price.gte':p.toFixed(2),'strike_price.lte':(p*1.09).toFixed(2),limit:250});const all=[...(j.results||[])];for(let k=0;j.next_url&&k<12;k++){j=await getUrl(j.next_url);all.push(...(j.results||[]))}
  const R=all.map(r=>({sym:r.details.ticker,K:r.details.strike_price,exp:r.details.expiration_date,bid:(r.last_quote||{}).bid||0,ask:(r.last_quote||{}).ask||0,vol:(r.day||{}).volume||0,oi:r.open_interest||0})).filter(o=>o.bid>0&&o.ask>=.3&&o.ask<=2.5&&(o.ask-o.bid)/((o.ask+o.bid)/2)<=.15),gap=o=>Math.abs(dteDays(o.exp)-21);
  return R.sort((a,b)=>gap(a)-gap(b)||a.K-b.K)[0]||null}// expiration nearest 21 days, then the closest strike that costs $250 or less
const dipScore=()=>{const B=dipBook();return B.length?`Dip score: ${B.length} closed, ${Math.round(100*B.filter(x=>x.pnl>0).length/B.length)}% winners, ${B.reduce((a,x)=>a+x.pnl,0)>=0?'+':'-'}$${Math.abs(Math.round(B.reduce((a,x)=>a+x.pnl,0)))} total, 1 contract each`:'Dip score: no closed trades yet'};
async function scanDip(){const m=etMin(Date.now()),d=today();if(m>=CLOSE-90&&m<CLOSE-15&&!st.sent['dipw'+d]){st.sent['dipw'+d]=1;saveSt();const L=[];for(const tk of DIPS){try{const x=await dipRead(tk);if(isDip(x)&&!dips().some(o=>o.tk===tk))L.push(`${tk} ${f2(x.p)}: 2-day RSI ${x.r.toFixed(0)}, above its 200-day average`)}catch(e){console.error('dip',e.message)}}
    if(L.length)await push('DIP WATCH',`${L.join('\n')}\nThis could become a buy at ${ptTime(closeMs()-15*60000)} PT. Do not buy yet. The rule is checked again then.`,true)}
  if(m<CLOSE-15)return;st.dipDone=st.dipDone||{};
  for(const tk of DIPS){const k=tk+d;if(st.dipDone[k]>=1||(st.dipDone[k+'e']||0)>=8)continue;let x;try{x=await dipRead(tk)}catch(e){st.dipDone[k+'e']=(st.dipDone[k+'e']||0)+1;console.error('dip',e.message);continue}
    const o=dips().find(q=>q.tk===tk);
    if(o){const held=x.D.filter(b=>b.day>o.day).length+1;if(o.day<d&&(x.p>x.s5||held>=5)){let bid=null;try{const r=(await api(`/v3/snapshot/options/${tk}/${o.sym}`)).results||{};bid=(r.last_quote||{}).bid??null}catch(e){}
        if(bid==null){st.dipDone[k+'e']=(st.dipDone[k+'e']||0)+1;if(st.dipDone[k+'e']<8)continue}
        const pnl=bid==null?null:Math.round(100*(bid-o.paid)-1.5);st.dips=dips().filter(q=>q!==o);if(pnl!=null)dipBook().push({tk,sym:o.sym,day:o.day,out:d,paid:o.paid,bid,pnl});st.dipDone[k]=1;saveSt();
        await push(`SELL DIP ${tk}`,[`Sell your ${tk} ${occTxt(o)} before ${ptTime(closeMs())} PT.`,bid==null?'No live price came through. Use a limit order near the bid.':`Limit: about $${bid.toFixed(2)} (you paid about $${o.paid.toFixed(2)})`,`Why: ${x.p>x.s5?`${tk} is back above its 5-day average`:'5 days are up'}, held ${held} day${held>1?'s':''}`,pnl==null?'':`Result: ${pnl>=0?'+':'-'}$${Math.abs(pnl)} per contract (${pnl>=0?'+':''}${Math.round(pnl/o.paid)}%)`,dipScore()].filter(Boolean).join('\n'),false)}else{st.dipDone[k]=1;saveSt()}continue}
    if(isDip(x)){let c=null;try{c=await dipContract(tk,x.p)}catch(e){console.error('dip contract',e.message.replace(/apiKey=[^&\s]+/g,''))}
      if(!c){st.dipDone[k+'e']=(st.dipDone[k+'e']||0)+1;if(st.dipDone[k+'e']>=8){st.dipDone[k]=1;saveSt();await push(`NO CONTRACT`,`${tk} made a dip signal, but no call under $250 had a fair price. Skip it.`,false)}continue}
      dips().push({tk,sym:c.sym,K:c.K,exp:c.exp,paid:c.ask,day:d,px:x.p});st.dipDone[k]=1;saveSt();
      await push(`BUY DIP ${tk} CALL (paper)`,[`${tk} ${occTxt(c)} (expires in ${dteDays(c.exp)} days)`,`Buy: 1 contract, limit $${c.ask.toFixed(2)}, before ${ptTime(closeMs())} PT`,`Bid $${c.bid.toFixed(2)}, ask $${c.ask.toFixed(2)} · volume ${c.vol.toLocaleString()} · open interest ${c.oi.toLocaleString()}`,`Cost and most you can lose: $${Math.round(c.ask*100)}`,`Sell: you will get SELL DIP when ${tk} closes back above its 5-day average (now ${f2(x.s5)}), or after 5 trading days`,`HOLDS OVERNIGHT. There is no stop, so a bad gap can take the whole $${Math.round(c.ask*100)}.`,`Why: 2-day RSI ${x.r.toFixed(0)}, ${tk} ${f2(x.p)} is above its 200-day average ${f2(x.s200)}`,'Test, Jan 2025 on: 40 trades, 50% winners, +$8 each. Not proven, so use paper money.',dipScore()].join('\n'),true)}
    else{st.dipDone[k]=1;st.dipLast={...(st.dipLast||{}),[tk]:`${tk} 2-day RSI ${x.r.toFixed(0)}${x.p>x.s200?'':', below its 200-day average'}`};saveSt()}}
  for(const k of Object.keys(st.dipDone))if(!k.includes(d))delete st.dipDone[k]}
const dipLine=()=>{const o=dips();return o.length?`Dip trades open: ${o.map(q=>`${q.tk} ${occTxt(q)} from ${q.day.slice(5)}`).join(', ')}`:`No dip trade open.${st.dipLast?` ${Object.values(st.dipLast).join(', ')} (a dip needs under 10)`:''}`};

/* ---------- pre-market 1:00-6:25 AM PT and after hours 1:05-5:00 PM PT: news and movers ---------- */
const GTH=new Set('AAPL,AMD,AMZN,AVGO,BABA,BAC,F,GOOG,GOOGL,HOOD,INTC,META,MRVL,MSFT,MU,NFLX,NOK,NVDA,ORCL,PFE,PLTR,SNDK,TSLA,TSM,GLD,IWM,QQQ,SPY,XLF'.split(','));// options that also trade 4:30-6:25 AM and 1:00-1:15 PM PT
async function extContract(tk,px,dir){if(!CFG.key)return null;const d=n=>ymd(new Date(Date.now()+n*864e5)),call=dir>0;const j=await api(`/v3/snapshot/options/${tk}`,{contract_type:call?'call':'put','expiration_date.gte':d(7),'expiration_date.lte':d(30),'strike_price.gte':(px*(call?.99:.9)).toFixed(2),'strike_price.lte':(px*(call?1.1:1.01)).toFixed(2),limit:250});
  return(j.results||[]).map(r=>{const q=r.last_quote||{};return{K:r.details.strike_price,exp:r.details.expiration_date,bid:q.bid||0,ask:q.ask||0,at:(q.last_updated||0)/1e6,oi:r.open_interest||0,iv:r.implied_volatility||0}}).filter(o=>o.ask>=CFG.minOpt&&o.ask*100<=CFG.maxCost&&o.bid>0&&o.oi>=200).sort((a,b)=>Math.abs(a.K-px)-Math.abs(b.K-px)||a.exp.localeCompare(b.exp))[0]||null}
async function scanExt(){const m=etMin(Date.now()),pre=m>=240&&m<565,post=m>=CLOSE+5&&m<CLOSE+240;if(!pre&&!post||!CFG.alpKey)return;const bk=Math.floor(Date.now()/3e5);if(st.extB===bk)return;st.extB=bk;const d=today(),key=d+(pre?'a':'p');if(!st.ext||st.ext.key!==key)st.ext={key,seen:{}};
  const syms=[...new Set([...UNI,...GTH])],S={};for(let i=0;i<syms.length;i+=100){const j=await snapshots(syms.slice(i,i+100));Object.assign(S,j.snapshots||j)}
  const M=[];for(const s of syms){const x=S[s],lt=x&&x.latestTrade,db=x&&x.dailyBar,pb=x&&x.prevDailyBar;if(!lt||!db)continue;const base=pre?(ymd(new Date(db.t))===d?pb&&pb.c:db.c):db.c;if(!base||Date.now()-Date.parse(lt.t)>40*60000)continue;M.push({s,p:lt.p,pct:(lt.p/base-1)*100})}
  const mon=etParts().wd==='Mon',close0=pre?Date.now()-(m+8*60+(mon?2880:0))*60000:closeMs(),W=await multiNews(syms,new Date(close0).toISOString()).catch(e=>{console.error('ext news',e.message);return{}}),big=[];
  for(const x of M){const N=(W[x.s]||[]).filter(n=>n.t>=close0),nd=Math.sign(N.reduce((a,n)=>a+n.d,0)),dir=Math.sign(x.pct),h=(N.filter(n=>n.d===dir).at(-1)||N.at(-1)),ok=Math.abs(x.pct)>=3||(nd&&nd===dir&&Math.abs(x.pct)>=1);if(!ok)continue;const p=st.ext.seen[x.s];if(p!=null&&Math.abs(x.pct-p)<3)continue;big.push({...x,dir,nd,h})}
  st.extHealth={t:Date.now(),pre,prices:M.length,news:newsSrc,headlines:Object.values(W).reduce((a,x)=>a+x.length,0),found:big.length};if(!big.length){saveSt();return}
  big.sort((a,b)=>(b.nd===b.dir)-(a.nd===a.dir)||Math.abs(b.pct)-Math.abs(a.pct));const open=pre?m>=450:m<CLOSE+15,L=[];let q=0;
  for(const x of big.slice(0,8)){st.ext.seen[x.s]=x.pct;const g=GTH.has(x.s);let c=null;if(g&&open&&q<4){q++;try{c=await extContract(x.s,x.p,x.dir)}catch(e){console.error('ext contract',x.s,e.message.replace(/apiKey=[^&\s]+/g,''))}}
    L.push(`${x.s} ${f2(x.p)} (${x.pct>=0?'+':''}${x.pct.toFixed(1)}%)${x.h?`\n  ${x.nd===x.dir?'News agrees':'News'}: ${x.h.h.slice(0,90)}`:'\n  No news found'}${c?`\n  To watch: ${fmtExp(c.exp)} $${c.K} ${x.dir>0?'Call':'Put'}, bid $${c.bid.toFixed(2)} ask $${c.ask.toFixed(2)}`:g?(pre&&m<450?'\n  Its options open 4:30 AM PT':''):`\n  Its options open 6:30 AM PT${pre?'':' next market day'}`}`)}
  saveSt();await push(pre?'PRE-MARKET OPTIONS WATCH':'AFTER-HOURS OPTIONS WATCH',`${L.join('\n')}\nStock prices can be 15 minutes old. Outside regular hours use limit orders only, and expect wide spreads. Untested, so not a buy signal.`,true)}
/* ---------- every unusual options trade, one message each 15 minutes, no limit ---------- */
async function flowDigest(force){const F=st.flow||[];if(!F.length||(!force&&Date.now()-(st.flowAt||0)<15*60000))return;st.flowAt=Date.now();st.flow=[];saveSt();const best=new Map();for(const x of F)best.set(x.k,x);const A=[...best.values()].sort((a,b)=>b.prem-a.prem),up=A.filter(x=>x.d>0).reduce((s,x)=>s+x.prem,0),dn=A.filter(x=>x.d<0).reduce((s,x)=>s+x.prem,0);
  for(let i=0;i<A.length;i+=22)await push(`OPTIONS FLOW ${A.length>22?`(${i/22+1} of ${Math.ceil(A.length/22)}) `:''}${A.length} trades`,`${i?'':`Bullish ${money(up)} · Bearish ${money(dn)}\n`}${A.slice(i,i+22).map(x=>x.line).join('\n')}${i+22>=A.length?'\nThis shows what others traded. Not a buy signal.':''}`,true)}

/* ---------- schedule ---------- */
const etParts=()=>{const d=new Date(),wd=d.toLocaleDateString('en-US',{timeZone:'America/New_York',weekday:'short'}),hm=d.toLocaleTimeString('en-GB',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit'});return{wd,hm,weekday:!['Sat','Sun'].includes(wd)}};
const cache=new Map();
async function tick(){const {hm,weekday}=etParts();if(!weekday||!await marketOpen())return;const d=today(),end=`${String(Math.floor(CLOSE/60)).padStart(2,'0')}:${String(CLOSE%60).padStart(2,'0')}`;
  if(hm>='09:00'&&hm<'09:30'&&!st.sent['pre'+d]){st.sent['pre'+d]=1;saveSt();
    const pf=proof(),au=!CFG.tp?'off, alerts only':fs.existsSync('STOP')?'stopped by the STOP file':paused()?`paused, ${paused()}`:fs.existsSync('PAPER')?'on, paper test':pf&&pf.pass?'on, backtest passed':'off until the backtest passes';
    await push('GOOD MORNING',`Bot is on. Watching ${UNI.length} stocks. It only trades a breakout when the news and the 15-minute chart agree.\nSignals: ${P4().or===5?'6:40':'7:05'} AM to ${ptTime(Date.now()+(ENTRY_END()-1-etMin(Date.now()))*60000)} PT. Everything closes the same day unless you hold it.\nProfit: ${{bank:'sell at +20%',run:'lock in +20% and let winners run',eod:'let it run to the end of the day',mix:'sell at +20%, or lock +20% and run on a lotto day'}[P4().exit]}.\n${autoOn()?`Order limits: ${CFG.maxT} trades, done after ${CFG.maxL} losses, one at a time.`:'No limit on signals.'} Also on: pre-market watch from 1:00 AM, options flow every 15 minutes, after-hours watch to 5:00 PM PT.\nAutomatic orders: ${au}\nBUY signals are practice. BUY DIP comes at ${ptTime(closeMs()-15*60000)} PT, only on dip days.\n${dipLine()}\nNo alert = no trade.`,true)}
  if(hm>='16:05'&&hm<'16:30'&&!st.sent['eod'+d]){st.sent['eod'+d]=1;saveSt();const L=plans(),tot=L.filter(p=>p.r!=null).reduce((a,p)=>a+p.r,0);
    const X=lotBook(),lpl=X.reduce((a,x)=>a+(x.mult!=null?x.cost*(x.mult-1):-x.cost),0),lline=X.length?`\nLotto: ${X.length} ticket${X.length>1?'s':''}, $${lotUsed()} used, estimated ${lpl>=0?'+':'-'}$${Math.abs(Math.round(lpl))}`:'';
    await push('MARKET CLOSED',(L.length?`Today: ${L.length} trades\n${L.map(p=>`${p.tk} ${p.r==null?'still open':(p.r>0?'+':'')+p.r+'R'}`).join('\n')}\nTotal: ${tot>=0?'+':''}${tot.toFixed(2)}R`:'No trades today. Waiting was the right call.')+lline+(scoreLine()?'\n'+scoreLine():'')+'\n'+dipLine()+(dipBook().length?'\n'+dipScore():''),true)}
  const scanDue=Date.now()-(st.lastScan||0)>=4*60000;if(scanDue&&hm>='08:00'&&hm<end)st.lastScan=Date.now();
  if(scanDue&&hm>='08:00'&&hm<'09:26'){try{await scanPremarket()}catch(e){console.error('Premarket',e.message)}}
  try{await scanExt()}catch(e){console.error('extended',e.message);st.lastError={t:Date.now(),m:'extended: '+e.message.replace(/apiKey=[^&\s]+/g,'').slice(0,160)}}
  if(CFG.uoa)try{await flowDigest(hm>=end)}catch(e){console.error('flow',e.message)}
  if(hm<'09:30'||hm>=end)return;
  if(CFG.alpKey)try{await scanScore()}catch(e){console.error('score',e.message);st.lastError={t:Date.now(),m:'score: '+e.message.replace(/apiKey=[^&\s]+/g,'').slice(0,160)}}
  if(CFG.alpKey&&CFG.key)try{await scanDip()}catch(e){console.error('dip',e.message)}
  if(CFG.alpKey){try{await managePlays()}catch(e){console.error('manage',e.message)}
    const pb=Math.floor((Date.now()-20000)/300000);if(hm>='09:35'&&pb!==st.playBucket){st.playBucket=pb;try{await scanInPlay()}catch(e){console.error('in play',e.message);st.lastError={t:Date.now(),m:e.message.replace(/apiKey=[^&\s]+/g,'').slice(0,200)};if(!st.sent['err'+d]){st.sent['err'+d]=1;saveSt();await push('BOT PROBLEM',`The stock scan failed: ${st.lastError.m}\nSend this to Claude.`,false)}}}
    try{await scanSweeps()}catch(e){console.error('sweep scan',e.message)}}
  if(CFG.lotto&&CFG.key&&CFG.alpKey){try{await checkLotto()}catch(e){console.error('lotto check',e.message)}
    const lb=Math.floor((Date.now()-20000)/300000);if(hm>='10:05'&&hm<'13:30'&&lb!==st.lottoBucket){st.lottoBucket=lb;try{await scanLotto()}catch(e){console.error('lotto scan',e.message)}}}
  if(scanDue&&hm>='09:35'&&hm<'16:00'){try{await scanMovers()}catch(e){console.error('Movers',e.message)}}
  if(scanDue&&CFG.uoa&&hm>='09:45'&&hm<'16:10'){try{await scanUOA()}catch(e){console.error('UOA',e.message)}}
  const step=TF[CFG.tf].min*60000,bucket=CFG.tf==='1D'?(hm>='09:31'?d:-1):Math.floor((Date.now()-20000)/step);
  const newBar=bucket!==st.lastBucket&&bucket!==-1;
  const openTk=new Set(activePlans().filter(p=>!isDay(p)).map(p=>p.tk));
  for(const tk of new Set([...(OLD?CFG.watch:[]),...openTk])){if(!newBar&&!openTk.has(tk))continue;
    try{const all=await bars(tk);cache.set(tk,all);await checkPlans(tk,all);
      if(OLD&&newBar&&CFG.watch.includes(tk)){const B=closedOnly(all);if(B.length<70)continue;const r=analyze(B,TF[CFG.tf].swing),s=r.sigs.at(-1);if(s&&s.i===B.length-1)await onSignal(tk,s)}}
    catch(e){console.error(tk,e.message)}await sleep(250)}
  if(newBar){st.lastBucket=bucket;saveSt()}}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

/* ---------- self-test: node signal-bot.mjs --test ---------- */
if(process.argv.includes('--test')){let x=7;const rnd=()=>{x=(x*16807)%2147483647;return x/2147483647};const B=[];let p=100,dr=0;
  for(let i=0;i<1500;i++){if(i%60===0)dr=(rnd()-.5)*.0015;const o=p,c=Math.max(1,o*(1+dr+(rnd()-.5)*.005));B.push({t:Date.UTC(2026,0,5)+i*9e5,o,h:Math.max(o,c)+p*rnd()*.002,l:Math.min(o,c)-p*rnd()*.002,c,v:1e5*(.5+rnd()*(rnd()<.08?4:1.2))});p=c}
  const fake=[{details:{ticker:'O:NVDA261226C00190000',contract_type:'call',strike_price:190,expiration_date:'2026-12-26'},day:{volume:12400,vwap:2.5},open_interest:3100,last_quote:{bid:2.45,ask:2.55},last_trade:{price:2.55},implied_volatility:.48,greeks:{delta:.42}},
    {details:{ticker:'O:NVDA261226P00170000',contract_type:'put',strike_price:170,expiration_date:'2026-12-26'},day:{volume:900,vwap:1.1},open_interest:5000}];
  const hs=uoaHits('NVDA',186.2,fake,Date.UTC(2026,11,15,17));console.log('UOA hits',hs.length);if(hs[0])console.log(uoaMsg(hs[0]));
  console.log('---');console.log(moverMsg({sym:'ABCD',pct:48.2,price:2.31,change:.75,vol:85.2e6,avg:6.9e6,short:{pct:63,day:'20261211'},opt:null}));
  const r=analyze(B,false);console.log('signals',r.sigs.length,'last',r.sigs.at(-1)&&{dir:r.sigs.at(-1).dir,kind:r.sigs.at(-1).kind,score:r.sigs.at(-1).score},'now',r.now);process.exit(0)}

if(process.argv.includes('--ping')){const L=['Signal bot is connected.'];
  if(CFG.key){try{await api('/v3/snapshot/options/SPY',{limit:1});L.push('Options data (Polygon): OK')}catch(e){L.push('Options data (Polygon): ERROR '+e.message.slice(0,60))}
    try{await api('/v2/aggs/ticker/SPY/range/1/day/'+ymd(new Date(Date.now()-10*864e5))+'/'+ymd(new Date()),{limit:5});L.push('Stock bars (Polygon): OK')}catch(e){L.push('Stock bars (Polygon): ERROR '+e.message.slice(0,60))}}else L.push('Polygon key: MISSING');
  if(CFG.alpKey){try{const m=await alp('/v1beta1/screener/stocks/movers',{top:3});L.push('Movers (Alpaca): OK, top gainer now '+((m.gainers||[])[0]?m.gainers[0].symbol+' '+m.gainers[0].percent_change.toFixed(1)+'%':'none'))}catch(e){L.push('Movers (Alpaca): ERROR '+e.message.slice(0,60))}
    try{const a=await alpTrade('/v2/assets',{status:'active',asset_class:'us_equity'});L.push('Pre-market scan (Alpaca): OK, '+a.length+' stocks')}catch(e){L.push('Pre-market scan (Alpaca): ERROR '+e.message.slice(0,60))}}
  else L.push('Alpaca keys: MISSING (no PUMPING/DUMPING/PREMARKET alerts)');
  if(CFG.key)try{const r=await sweepRows('SPY',Date.now()-4*864e5);L.push(`Option sweeps: OK, ${bursts(r).length} loaded`)}catch(e){L.push('Option sweeps: ERROR '+e.message.replace(/apiKey=\S+/g,'').slice(0,60))}
  if(CFG.alpKey)try{const n=await multiNews(['AAPL'],new Date(Date.now()-4*864e5).toISOString());L.push(`News: OK from ${newsSrc}, ${n.AAPL.length} Apple headlines`)}catch(e){L.push('News: ERROR '+e.message.slice(0,60))}
  {const p=proof();L.push(p?`Backtest: ${p.pass?'passed':'not proven'}`:'Backtest: not run yet');L.push(`Paper test file: ${fs.existsSync('PAPER')?'yes':'no'}`)}
  try{const j=await api('/v3/snapshot/options/SPY',{limit:20,'expiration_date.gte':ymd(new Date(Date.now()+7*864e5))}),R=j.results||[],q=R.find(x=>x.last_quote),tf=q&&(q.last_quote.timeframe||(q.underlying_asset||{}).timeframe||'');
    L.push(!q?'Options prices: DELAYED 15 min, no bid/ask on this plan':/DELAY/i.test(tf)?'Options prices: bid/ask OK but DELAYED':'Options prices: LIVE bid/ask')}catch(e){L.push('Options prices: ERROR '+e.message.slice(0,60))}
  if(!CFG.tp)L.push('Auto orders (TradersPost): OFF, no webhook secret');else if(!TP_OK)L.push('Auto orders (TradersPost): ERROR, the secret is not a TradersPost webhook link');
  else{let sym='SPY';try{const j=await api('/v3/snapshot/options/SPY',{limit:1,contract_type:'call','expiration_date.gte':ymd(new Date(Date.now()+7*864e5))});sym=occ(j.results[0].details.ticker)||sym}catch(e){}
    const t=await tpSend({ticker:sym,action:'buy',orderType:'limit',limitPrice:.01,quantity:1,test:true});L.push(t.ok?`Auto orders (TradersPost): OK, test signal accepted, no order placed`:`Auto orders (TradersPost): ERROR ${t.msg}`);L.push(`Auto limits: ${CFG.autoQty} contract, $${CFG.autoDay} a day`)}
  await push('TEST ALERT',L.join('\n'),true);process.exit(0)}
if(process.argv.includes('--backtest')){if(!CFG.alpKey){console.error('Set ALPACA_KEY');process.exit(1)}if(!CFG.key){console.error('Set POLYGON_KEY');process.exit(1)}await (env.OLD_BT==='1'?backtest():labBacktest());process.exit(0)}
if(process.argv.includes('--test-buy')){CFG.tp='';// never sends an order
  const tk=process.argv[process.argv.indexOf('--test-buy')+1]||'SPY';const B=await bars(tk);const r=analyze(B,TF[CFG.tf].swing);const n=B.length-1,A=r.sigs.at(-1);
  const dir=A?A.dir:1,e=B[n].c,rr=1.5*(A?Math.abs(A.entry-A.stop)/1.5:e*.01);await onSignal(tk,{i:n,t:Date.now(),dir,kind:'Test',score:80,entry:e,stop:e-dir*rr,t1:e+dir*rr,t2:e+dir*2*rr,rvol:1.8,obvOk:true},true);process.exit(0)}
if(process.argv.includes('--premarket')){const n=await scanPremarket();console.log('Premarket alerts sent:',n);process.exit(0)}
if(!CFG.key){console.error('Set POLYGON_KEY');process.exit(1)}
if(process.argv.includes('--lotto')){const n=await scanLotto();console.log('Lotto alerts sent:',n);await checkLotto();saveSt();process.exit(0)}
if(process.argv.includes('--movers')){const n=await scanMovers();console.log('Mover alerts sent:',n);process.exit(0)}
if(process.argv.includes('--uoa')){const n=await scanUOA();console.log('UOA alerts sent:',n);process.exit(0)}
function gitSave(){try{execSync('git add signal-bot-state.json && (git diff --cached --quiet || git commit -qm "bot state") && git pull -q --rebase && git push -q',{stdio:'ignore'})}catch(e){console.error('git save failed')}}
if(process.argv.includes('--loop')){// one run covers the whole session: checks every minute, saves state every 5 min
  try{execSync('git config user.name "signal-bot" && git config user.email "signal-bot@users.noreply.github.com"')}catch(e){}
  const end=Date.now()+5.75*3600e3;let lastSave=Date.now();console.log('All-day mode until',new Date(end).toISOString());
  while(Date.now()<end){const{hm,weekday}=etParts();if(!weekday||etMin(Date.now())>=1205)break;
    try{await tick()}catch(e){console.error(e)}saveSt();if(Date.now()-lastSave>5*60000){gitSave();lastSave=Date.now()}
    const next=Date.now()+60000-(Date.now()%60000)+2000;while(Date.now()<next){await sleep(Math.min(20000,Math.max(0,next-Date.now())));if(next-Date.now()>5000&&CFG.alpKey&&st.cal&&st.cal.open&&etMin(Date.now())<CLOSE)try{await managePlays()}catch(e){console.error('manage',e.message)}}}
  saveSt();gitSave();const p=etParts();if(p.weekday&&etMin(Date.now())<1190&&env.GITHUB_OUTPUT)fs.appendFileSync(env.GITHUB_OUTPUT,'chain=1\n');// more of today is left: start the next run
  process.exit(0)}
if(process.argv.includes('--once')){await tick();saveSt();process.exit(0)}// GitHub Actions mode
if(!CFG.topic&&!CFG.dry)console.warn('NTFY_TOPIC not set: alerts print to console only');
console.log(`Signal bot: ${CFG.watch.join(',')} on ${CFG.tf}, min score ${CFG.min}. Checking every minute during market hours (ET).`);
await tick();setInterval(()=>tick().catch(e=>console.error(e)),60000);
