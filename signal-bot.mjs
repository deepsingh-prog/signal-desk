// Signal Desk bot: runs the same rules as the app and pushes BUY / SELL HALF / SELL alerts to your phone.
// v12: runs 4:30 AM to 5:00 PM PT by itself, pre-market and after-hours options with live contracts, candle lessons. Candle chart pictures of the stock and the exact option with every trade alert, and charts on request. TREND SCORE, 85% cutoff. Pre-market to after hours, no limit on options signals. BOT CHECK health report. SPY and QQQ dip alert (paper), practice BUY signals, SPY and QQQ backtest.
// v3.5: ready for live options data. Uses the live bid/ask when the plan sends it, and the test push says LIVE or DELAYED.
// v3.3: option prices are moved from 15 minutes ago to now, using the live stock price.
// v3.2: $500 account setup. Lower-priced stocks, 1 contract, $250 most per trade, one automatic trade open at a time, $100 planned loss a day.
// v3.1: no new trades before 10:00 ET (options data is 15 min late), and a signal without a contract no longer uses up a trade.
// v3: optional automatic orders through TradersPost.
// v2: contract on every BUY without bid/ask data, contract count, early warnings, trailing stop, missed-exit catch-up, market holidays.
// Phone: install the free "ntfy" app and subscribe to the same topic name.
import fs from 'node:fs';
import zlib from 'node:zlib';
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
let lastPush=0;const tagFor=title=>/^PREMARKET/.test(title)?'sunrise':/^PUMPING/.test(title)?'rocket':/^CANDLE/.test(title)?'bar_chart':/^DUMPING/.test(title)?'chart_with_downwards_trend':/^UNUSUAL/.test(title)?'fire':/^BUY/.test(title)?'green_circle':/^SELL HALF/.test(title)?'moneybag':/^SELL/.test(title)?'red_circle':/^WARNING/.test(title)?'warning':'no_entry';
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
  saveSt();const au=await autoSell(p);await push(`SELL ALL ${p.tk} ${p.dir>0?'CALL':'PUT'}`,`Sell ${part}${p.opt?' of your '+p.opt.label:''} now. ${p.tk} is near ${f2(px)}\nWhy: ${why}\nTrade result: ${p.r>0?'+':''}${p.r}R${p.gain!=null?`, option ${p.gain>=0?'+':''}${Math.round(100*p.gain)}%`:''}${au}`,false);playChart(p,1)}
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
      `Most lottos expire worthless. Only money you can afford to lose.`].join('\n'),true);queueChart(tk,o.sym,{title:`LOTTO ${tk} ${call?'CALL':'PUT'}`,label,dir:call?1:-1,entry:g.px,stop:stopS,target:t1S,t:Date.now(),paid:o.fair,optStop:o.fair*.5,optTarget:o.fair*2,note:'Most lottos expire worthless.'},true)}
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
  await push(`TREND SCORE${due?'':' CHANGED'}`,`${L.join('\n')}\nThe score is the share of chart checks that agree, not the chance of profit. ${cal?'':'Not tested yet. '}Not a buy signal by itself.`,(R.find(x=>x.s==='SPY')||R[0]).score>=50)
  const want=(due?R:flip).filter(x=>side(x.score)).sort((a,b)=>['SPY','QQQ'].includes(b.s)-['SPY','QQQ'].includes(a.s)||Math.abs(b.score-50)-Math.abs(a.score-50)).slice(0,4);
  for(const x of want){const k=side(x.score);let c=null;try{c=await extContract(x.s,x.p,k)}catch(e){}queueChart(x.s,c&&occSym(x.s,c.exp,c.K,k),{title:`${x.s} ${scoreWord(x.score)}. To watch, not a buy`,label:c?`${fmtExp(c.exp)} $${c.K} ${k>0?'Call':'Put'}`:'',dir:k,optNow:c?`bid $${c.bid.toFixed(2)} ask $${c.ask.toFixed(2)}`:''})}}

/* ---------- v11 chart pictures: 5-minute candles of the stock and of the exact option, drawn here with no extra packages ---------- */
const GLYPH={"s":{"h":29,"g":{" ":[6,0,0,0,0,0],"!":[7,1,6,5,17,0],"\"":[11,2,6,8,7,43],"#":[15,0,6,15,17,71],"$":[15,1,3,13,23,199],"%":[23,2,6,19,17,349],"&":[15,1,6,14,17,511],"'":[7,2,6,3,7,630],"(":[8,2,5,6,21,641],")":[8,1,5,6,21,704],"*":[12,1,6,10,10,767],"+":[15,2,10,12,12,817],",":[7,1,20,5,7,889],"-":[11,1,14,9,3,907],".":[7,1,19,5,4,921],"/":[8,0,5,8,21,931],"0":[15,1,6,13,17,1015],"1":[10,1,6,7,17,1126],"2":[14,1,6,12,17,1186],"3":[14,1,6,13,17,1288],"4":[15,1,6,13,17,1399],"5":[14,1,6,12,17,1510],"6":[14,1,6,13,17,1612],"7":[13,1,6,12,17,1723],"8":[14,1,6,13,17,1825],"9":[14,1,6,13,17,1936],":":[7,1,11,5,12,2047],";":[7,1,11,5,17,2077],"<":[15,1,10,12,13,2120],"=":[15,2,12,11,8,2198],">":[15,2,10,12,13,2242],"?":[12,0,6,11,17,2320],"@":[23,1,7,21,21,2414],"A":[16,0,6,16,17,2635],"B":[15,1,6,13,17,2771],"C":[17,1,6,15,17,2882],"D":[17,1,6,15,17,3010],"E":[14,1,6,12,17,3138],"F":[14,1,6,12,17,3240],"G":[17,1,6,15,17,3342],"H":[17,1,6,15,17,3470],"I":[6,1,6,4,17,3598],"J":[13,0,6,12,17,3632],"K":[16,1,6,15,17,3734],"L":[13,1,6,11,17,3862],"M":[21,1,6,19,17,3956],"N":[17,1,6,15,17,4118],"O":[18,1,6,16,17,4246],"P":[15,1,6,13,17,4382],"Q":[18,1,6,16,19,4493],"R":[15,1,6,14,17,4645],"S":[15,1,6,13,18,4764],"T":[15,1,6,13,17,4881],"U":[17,1,6,15,17,4992],"V":[16,0,6,16,17,5120],"W":[23,0,6,23,17,5256],"X":[16,0,6,16,17,5452],"Y":[16,0,6,16,17,5588],"Z":[15,1,6,13,17,5724],"[":[8,2,5,6,21,5835],"\\":[8,0,5,8,21,5898],"]":[8,1,5,6,21,5982],"^":[11,0,7,11,8,6045],"_":[11,0,23,11,3,6089],"`":[8,1,5,5,4,6106],"a":[13,0,10,12,13,6116],"b":[14,1,6,13,17,6194],"c":[13,1,10,12,13,6305],"d":[14,1,6,12,17,6383],"e":[14,1,10,12,13,6485],"f":[9,0,5,9,18,6563],"g":[14,1,10,12,18,6644],"h":[14,1,6,12,17,6752],"i":[6,1,5,4,18,6854],"j":[6,-1,5,6,23,6890],"k":[13,1,6,12,17,6959],"l":[6,1,6,4,17,7061],"m":[20,1,10,18,13,7095],"n":[14,1,10,12,13,7212],"o":[14,1,10,12,13,7290],"p":[14,1,10,13,18,7368],"q":[14,1,10,12,18,7485],"r":[9,1,10,8,13,7593],"s":[12,1,10,11,13,7645],"t":[8,0,7,8,16,7717],"u":[14,1,10,12,13,7781],"v":[13,0,10,13,13,7859],"w":[19,0,10,19,13,7944],"x":[13,0,10,13,13,8068],"y":[13,0,10,13,18,8153],"z":[13,1,10,11,13,8270],"{":[10,1,5,8,21,8342],"|":[8,2,1,4,28,8426],"}":[10,1,5,8,21,8482],"~":[15,1,14,13,5,8566]}},"m":{"h":36,"g":{" ":[7,0,0,0,0,0],"!":[9,2,8,5,21,8599],"\"":[15,2,8,11,9,8652],"#":[19,0,8,19,21,8702],"$":[19,1,5,17,27,8902],"%":[29,2,8,25,22,9132],"&":[19,1,8,18,21,9407],"'":[9,2,8,5,9,9596],"(":[11,2,6,8,27,9619],")":[11,1,6,8,27,9727],"*":[16,2,8,12,12,9835],"+":[20,2,13,15,15,9907],",":[9,1,26,6,9,10020],"-":[14,1,18,11,4,10047],".":[9,2,24,5,5,10069],"/":[11,0,7,11,26,10082],"0":[19,1,8,17,21,10225],"1":[12,1,8,10,21,10404],"2":[18,1,8,16,21,10509],"3":[18,1,8,16,21,10677],"4":[19,1,8,17,21,10845],"5":[18,1,8,16,21,11024],"6":[19,1,8,17,21,11192],"7":[17,1,8,15,21,11371],"8":[19,1,8,17,21,11529],"9":[19,1,8,17,21,11708],":":[9,2,13,5,16,11887],";":[10,1,14,7,21,11927],"<":[20,2,13,15,16,12001],"=":[20,2,15,15,11,12121],">":[20,3,13,15,16,12204],"?":[16,1,8,14,21,12324],"@":[29,1,8,27,27,12471],"A":[21,0,8,21,21,12836],"B":[19,2,8,16,21,13057],"C":[21,1,8,19,21,13225],"D":[21,2,8,18,21,13425],"E":[18,2,8,14,21,13614],"F":[17,2,8,14,21,13761],"G":[22,1,8,20,21,13908],"H":[22,2,8,18,21,14118],"I":[8,2,8,4,21,14307],"J":[17,1,8,14,21,14349],"K":[20,2,8,18,21,14496],"L":[16,2,8,14,21,14685],"M":[27,2,8,23,21,14832],"N":[22,2,8,18,21,15074],"O":[22,1,8,20,21,15263],"P":[19,2,8,16,21,15473],"Q":[22,1,8,20,23,15641],"R":[19,2,8,17,21,15871],"S":[19,1,8,17,21,16050],"T":[19,1,8,17,21,16229],"U":[21,2,8,18,21,16408],"V":[21,0,8,21,21,16597],"W":[30,0,8,29,21,16818],"X":[21,0,8,21,21,17123],"Y":[21,0,8,20,21,17344],"Z":[19,1,8,17,21,17554],"[":[11,2,7,8,26,17733],"\\":[11,0,7,11,26,17837],"]":[11,1,7,8,26,17980],"^":[14,1,8,12,10,18084],"_":[14,0,29,14,3,18144],"`":[10,2,6,6,5,18165],"a":[17,1,13,14,16,18180],"b":[18,1,8,16,21,18292],"c":[17,1,13,15,16,18460],"d":[18,1,8,16,21,18580],"e":[17,1,13,15,16,18748],"f":[11,0,6,11,23,18868],"g":[18,1,13,16,22,18995],"h":[18,1,8,15,21,19171],"i":[8,1,6,5,23,19329],"j":[8,-1,6,7,29,19387],"k":[17,1,8,16,21,19489],"l":[8,1,8,5,21,19657],"m":[26,1,13,24,16,19710],"n":[18,1,13,15,16,19902],"o":[18,1,13,16,16,20022],"p":[18,1,13,16,22,20150],"q":[18,1,13,16,22,20326],"r":[12,1,13,10,16,20502],"s":[16,1,13,14,16,20582],"t":[10,0,9,10,20,20694],"u":[18,1,13,15,16,20794],"v":[17,0,13,17,16,20914],"w":[24,0,13,24,16,21050],"x":[16,0,13,16,16,21242],"y":[17,0,13,17,22,21370],"z":[16,1,13,14,16,21557],"{":[13,1,6,11,27,21669],"|":[10,3,1,4,35,21818],"}":[13,1,7,11,26,21888],"~":[20,2,17,16,7,22031]}},"l":{"h":67,"g":{" ":[12,0,0,0,0,0],"$":[35,1,8,33,51,22087],"%":[51,3,14,45,39,22929],"+":[35,4,24,28,28,23807],",":[13,1,46,10,15,24199],"-":[24,3,34,18,7,24274],".":[13,2,44,10,9,24337],"0":[35,1,14,33,39,24382],"1":[21,1,14,18,39,25026],"2":[32,1,14,30,39,25377],"3":[33,1,14,31,39,25962],"4":[35,1,14,33,39,26567],"5":[32,1,14,30,39,27211],"6":[33,1,14,31,39,27796],"7":[30,1,14,28,39,28401],"8":[33,1,14,31,39,28947],"9":[33,1,14,31,39,29552],":":[13,2,25,10,28,30157],"/":[20,0,11,20,48,30297],"A":[39,0,14,39,39,30777],"B":[35,2,14,32,39,31538],"C":[39,1,14,37,39,32162],"D":[38,2,14,35,39,32884],"E":[33,2,14,30,39,33567],"F":[31,2,14,29,39,34152],"G":[40,1,14,37,39,34718],"H":[39,2,14,34,39,35440],"I":[14,2,14,10,39,36103],"J":[30,1,14,27,39,36298],"K":[37,2,14,35,39,36825],"L":[30,2,14,27,39,37508],"M":[48,2,14,44,39,38035],"N":[39,2,14,35,39,38893],"O":[40,1,14,38,39,39576],"P":[34,2,14,31,39,40317],"Q":[40,1,14,38,42,40922],"R":[35,2,14,32,39,41720],"S":[35,1,14,33,39,42344],"T":[34,1,14,33,39,42988],"U":[38,2,14,34,39,43632],"V":[38,0,14,38,39,44295],"W":[54,0,14,54,39,45036],"X":[38,0,14,38,39,46089],"Y":[37,0,14,37,39,46830],"Z":[34,1,14,32,39,47552]}}},GPIX=zlib.inflateSync(Buffer.from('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','base64'));
const INK={bg:[16,20,24],panel:[22,27,33],grid:[38,45,53],mut:[139,149,160],txt:[232,237,242],up:[24,178,155],dn:[224,70,79],vwap:[201,133,0],e9:[57,135,229],e21:[213,81,129],lvl:[110,121,133]};
function canvas(W,H){const D=Buffer.alloc(W*H*3);for(let i=0;i<W*H;i++){D[i*3]=INK.bg[0];D[i*3+1]=INK.bg[1];D[i*3+2]=INK.bg[2]}
  const dot=(x,y,c,a=1)=>{x|=0;y|=0;if(x<0||y<0||x>=W||y>=H||a<=0)return;const i=(y*W+x)*3;for(let k=0;k<3;k++)D[i+k]=Math.round(D[i+k]*(1-a)+c[k]*a)};
  const rect=(x,y,w,h,c,a=1)=>{x=Math.round(x);y=Math.round(y);w=Math.round(w);h=Math.round(h);for(let j=y;j<y+h;j++)for(let i=x;i<x+w;i++)dot(i,j,c,a)};
  const line=(x0,y0,x1,y1,c,w=2.5)=>{const dx=x1-x0,dy=y1-y0,L=dx*dx+dy*dy||1,r=w/2+1;for(let y=Math.floor(Math.min(y0,y1)-r);y<=Math.max(y0,y1)+r;y++)for(let x=Math.floor(Math.min(x0,x1)-r);x<=Math.max(x0,x1)+r;x++){const t=Math.max(0,Math.min(1,((x-x0)*dx+(y-y0)*dy)/L)),d=Math.hypot(x-x0-t*dx,y-y0-t*dy);dot(x,y,c,Math.min(1,w/2+.5-d))}};
  const dash=(x0,x1,y,c,on=10,off=8,h=2)=>{for(let x=x0;x<x1;x+=on+off)rect(x,y-h/2,Math.min(on,x1-x),h,c)};
  const width=(s,f='s')=>[...s].reduce((a,ch)=>a+((GLYPH[f].g[ch]||GLYPH[f].g[' '])[0]),0);
  const text=(s,x,y,c=INK.txt,f='s',al='l')=>{s=ascii(s);if(al!=='l')x-=width(s,f)/(al==='c'?2:1);x=Math.round(x);for(const ch of s){const g=GLYPH[f].g[ch]||GLYPH[f].g[' '];for(let j=0;j<g[4];j++)for(let i=0;i<g[3];i++){const k=j*g[3]+i,b=GPIX[g[5]+(k>>1)],v=k&1?b&15:b>>4;if(v)dot(x+g[1]+i,Math.round(y)+g[2]+j,c,v/15)}x+=g[0]}return x};
  const png=()=>{const raw=Buffer.alloc((W*3+1)*H);for(let y=0;y<H;y++)D.copy(raw,y*(W*3+1)+1,y*W*3,(y+1)*W*3);const ch=(t,d)=>{const b=Buffer.alloc(d.length+12);b.writeUInt32BE(d.length,0);b.write(t,4,'latin1');d.copy(b,8);b.writeUInt32BE(crc(b.subarray(4,8+d.length)),8+d.length);return b},h=Buffer.alloc(13);h.writeUInt32BE(W,0);h.writeUInt32BE(H,4);h[8]=8;h[9]=2;return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),ch('IHDR',h),ch('IDAT',zlib.deflateSync(raw,{level:9})),ch('IEND',Buffer.alloc(0))])};
  return{W,H,rect,line,dash,text,width,png}}
const CRCT=Array.from({length:256},(_,n)=>{for(let k=0;k<8;k++)n=n&1?0xEDB88320^(n>>>1):n>>>1;return n>>>0}),crc=b=>{let c=0xFFFFFFFF;for(const x of b)c=CRCT[(c^x)&255]^(c>>>8);return(c^0xFFFFFFFF)>>>0};
const ascii=s=>String(s).replace(/[\u2013\u2014]/g,'-').replace(/\u00b7/g,'-').replace(/[^\x20-\x7e]/g,'');
// names of common candle shapes on the last finished 15-minute candles
function candleName(T){const B=[];for(const b of T){const q=Math.floor(b.t/9e5),z=B.at(-1);if(!z||z.q!==q)B.push({q,o:b.o,h:b.h,l:b.l,c:b.c,n:1});else{z.h=Math.max(z.h,b.h);z.l=Math.min(z.l,b.l);z.c=b.c;z.n++}}
  if(B.length&&B.at(-1).n<3)B.pop();if(B.length<3)return null;const b=B.at(-1),a=B.at(-2),body=Math.abs(b.c-b.o),rg=b.h-b.l||1e-9,top=b.h-Math.max(b.o,b.c),bot=Math.min(b.o,b.c)-b.l,av=mean(B.slice(-8).map(x=>x.h-x.l)),up=b.c>b.o,aUp=a.c>a.o,ab=Math.abs(a.c-a.o);
  if(up&&!aUp&&b.c>=a.o&&b.o<=a.c&&body>ab&&rg>=av*.8)return['bullish engulfing, buyers took over',1];
  if(!up&&aUp&&b.c<=a.o&&b.o>=a.c&&body>ab&&rg>=av*.8)return['bearish engulfing, sellers took over',-1];
  if(bot>=2*body&&bot>=rg*.55&&top<=rg*.2&&rg>=av*.8)return['hammer, buyers pushed back from the low',1];
  if(top>=2*body&&top>=rg*.55&&bot<=rg*.2&&rg>=av*.8)return['shooting star, sellers pushed back from the high',-1];
  if(b.h<=a.h&&b.l>=a.l)return['inside candle, waiting for a move',0];
  if(body>=rg*.7&&rg>=av*1.2)return[up?'strong green candle':'strong red candle',up?1:-1];
  return body<=rg*.12?['doji, no clear side',0]:[up?'small green candle':'small red candle',0]}
async function chartData(tk,sym,ext){const now=Date.now(),raw=ext?await sipBars(tk):(await multiBars([tk],new Date(now-12*864e5).toISOString()))[tk]||[];if(ext)return extData(tk,sym,raw);const D=toDays(raw.map(b=>({...b})).filter(b=>b.t+3e5<=now)),cur=D.at(-1),prev=D.at(-2);if(!cur||!prev)throw new Error('no price history for '+tk);
  const pre=raw.map(b=>({...b,...nyT(b.t)})).filter(b=>b.day===cur.day&&b.min<570),daily=(await alpBars(tk,'1D',420)).filter(b=>ymd(new Date(b.t))<cur.day).map(b=>b.c),OR=cur.T.filter(b=>b.min<580),hi=a=>Math.max(...a.map(b=>b.h)),lo=a=>Math.min(...a.map(b=>b.l));
  const lv=[['Prior day high',prev.h],['Prior day low',prev.l]];if(pre.length>2)lv.push(['Pre-market high',hi(pre)],['Pre-market low',lo(pre)]);if(OR.length)lv.push(['Opening high',hi(OR)],['Opening low',lo(OR)]);
  const A=D.flatMap(d=>d.T),c=A.map(b=>b.c),e9=ema(c,9),e21=ema(c,21),vw=vwap(A),B=A.slice(-84).map((b,i)=>{const k=A.length-Math.min(84,A.length)+i;return{...b,e9:e9[k],e21:e21[k],vw:vw[k]}});
  const O=await optBars(sym,B);
  const k=D.length-1;return{tk,B,O,lv,day:cur.day,px:cur.c,chg:100*(cur.c/prev.c-1),sc:trendScore(cur.T,h15Of(D,k),daily),cd:candleName(cur.T)}}
// the all-exchange feed has early and late trades, but the free plan shows it 15 minutes late
async function sipBars(tk){const out=[];let token=null;do{const q={symbols:tk,timeframe:'5Min',start:new Date(Date.now()-7*864e5).toISOString(),end:new Date(Date.now()-16*60000).toISOString(),limit:10000,adjustment:'split',feed:'sip'};if(token)q.page_token=token;const j=await alp('/v2/stocks/bars',q);for(const b of(j.bars||{})[tk]||[])out.push({t:Date.parse(b.t),o:b.o,h:b.h,l:b.l,c:b.c,v:b.v});token=j.next_page_token}while(token);return out}
async function optBars(sym,B){if(!sym||!CFG.key)return[];try{const j=await api(`/v2/aggs/ticker/${sym}/range/5/minute/${B[0].t}/${Date.now()}`,{sort:'asc',limit:50000}),ix=new Map(B.map((b,i)=>[b.t,i]));return(j.results||[]).filter(b=>ix.has(b.t)).map(b=>({i:ix.get(b.t),...b}))}catch(e){console.error('option candles',e.message.replace(/apiKey=[^&\s]+/g,''));return[]}}
async function extData(tk,sym,raw){const all=raw.map(b=>({...b,...nyT(b.t)})).filter(b=>b.min>=240&&b.min<1200),D=toDays(raw.map(b=>({...b})));if(all.length<90||!D.length)throw new Error('no early or late prices for '+tk);const last=D.at(-1),day=all.at(-1).day,pre=day!==last.day,T=all.filter(b=>b.day===day&&(pre?b.min<570:b.min>=CLOSE)),hi=a=>Math.max(...a.map(b=>b.h)),lo=a=>Math.min(...a.map(b=>b.l)),c=all.map(b=>b.c),e9=ema(c,9),e21=ema(c,21),vw=vwap(all),n=Math.min(84,all.length),B=all.slice(-n).map((b,i)=>({...b,e9:e9[all.length-n+i],e21:e21[all.length-n+i],vw:vw[all.length-n+i]}));
  const lv=pre?[['Prior day high',last.h],['Prior day low',last.l]]:[['Today high',last.h],['Today low',last.l]];if(T.length>2)lv.push(pre?['Pre-market high',hi(T)]:['After-hours high',hi(T)],pre?['Pre-market low',lo(T)]:['After-hours low',lo(T)]);
  return{tk,B,O:await optBars(sym,B),lv,day,px:B.at(-1).c,chg:100*(B.at(-1).c/last.c-1),sc:null,ext:pre?'Pre-market':'After hours',cd:candleName(all.slice(-40))}}
function drawChart(d,x){// x: {title,label,dir,entry,stop,target,t,exitT,paid,optStop,optTarget,optNow,note}
  const C=canvas(1080,1380),L=26,R=836,n=Math.max(d.B.length,60),sw=(R-L)/n,X=i=>L+(i+.5)*sw,bw=Math.max(3,Math.round(sw*.64)),P=v=>v>=1000?v.toFixed(1):v.toFixed(2);
  const z=C.text(d.tk,L,20,INK.txt,'l');C.text(P(d.px),z+22,20,INK.txt,'l');C.text(`${d.chg>=0?'+':''}${d.chg.toFixed(2)}%`,z+40+C.width(P(d.px),'l'),42,d.chg>=0?INK.up:INK.dn,'m');
  C.text(x.title,L,92,INK.txt,'m');C.text(`${new Date(d.day+'T12:00:00Z').toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric',timeZone:'UTC'})}, ${ptTime(d.B.at(-1).t+3e5)} PT`,1054,44,INK.mut,'s','r');
  const panel=(y0,y1,S,lines,marks,head)=>{let lo=Math.min(...S.map(b=>b.l)),hi=Math.max(...S.map(b=>b.h));const sp=hi-lo||hi*.02;for(const m of lines)if(m.must||(m.v>lo-sp*.25&&m.v<hi+sp*.25)){if(m.must&&(m.v<lo-sp*1.5||m.v>hi+sp*1.5))continue;lo=Math.min(lo,m.v);hi=Math.max(hi,m.v)}
    const pad=(hi-lo)*.05||hi*.01;lo=Math.max(0,lo-pad);hi+=pad;const Y=v=>y1-(v-lo)/(hi-lo)*(y1-y0);C.rect(L-8,y0-8,R-L+16,y1-y0+16,INK.panel);
    const st0=10**Math.floor(Math.log10((hi-lo)/4)),step=[1,2,2.5,5,10].map(k=>k*st0).find(s=>(hi-lo)/s<=6);const tick=[];for(let v=Math.ceil(lo/step)*step;v<hi;v+=step){C.rect(L-8,Y(v),R-L+16,1,INK.grid);tick.push(v)}
    d.B.forEach((b,i)=>{if(i&&d.B[i-1].day!==b.day)C.rect(L+i*sw,y0-8,2,y1-y0+16,INK.lvl,.6)});
    for(const b of S){const c=b.c>=b.o?INK.up:INK.dn,xx=Math.round(X(b.i));C.rect(xx-1,Y(b.h),2,Math.max(1,Y(b.l)-Y(b.h)),c);const t=Y(Math.max(b.o,b.c)),h=Math.max(2,Y(Math.min(b.o,b.c))-t);C.rect(xx-(bw>>1),t,bw,h,c)}
    const lab=lines.filter(m=>m.v>lo&&m.v<hi).sort((a,b)=>b.v-a.v).map(m=>({...m,y:Y(m.v)}));for(const m of lab)m.must?C.dash(L-8,R+8,m.y,m.c,16,7,3):C.dash(L-8,R+8,m.y,INK.lvl,5,7,2);
    // labels on the right never sit on top of each other
    const G=27,Q=lab.map(m=>m.y-13);for(let r=0;r<60;r++)for(let i=1;i<Q.length;i++){const o=Q[i-1]+G-Q[i];if(o>0){Q[i-1]-=o/2;Q[i]+=o/2}}for(let i=Q.length-1,m=y1-18;i>=0;i--){if(Q[i]>m)Q[i]=m;m=Q[i]-G}
    lab.forEach((m,i)=>{if(Math.abs(Q[i]+13-m.y)>4)C.line(R+8,m.y,R+18,Q[i]+13,INK.lvl,1.5);if(m.must)C.rect(R+20,Q[i]+4,5,20,m.c);C.text(`${P(m.v)} ${m.s}`,R+(m.must?30:20),Q[i],m.must?INK.txt:INK.mut)});
    for(const v of tick)if(!Q.some(q=>Math.abs(q+13-Y(v))<25))C.text(P(v),R+20,Y(v)-13,INK.grid.map(k=>k+70));
    for(const m of marks){const i=d.B.findIndex((b,k)=>m.t>=b.t&&(k===d.B.length-1?m.t<b.t+36e5:m.t<d.B[k+1].t));if(i<0)continue;const xx=X(i),b=S.find(q=>q.i===i)||{l:m.v,h:m.v},up=m.up,yy=up?Math.min(y1-20,Y(b.l)+8):Math.max(y0+20,Y(b.h)-8);for(let k=0;k<16;k++)C.rect(xx-k*.6,up?yy+k:yy-k,k*1.2+1,1,INK.txt);const ly=up?yy+17:yy-44;if(ly>y0-6&&ly<y1-20){const tx=Math.max(L+24,Math.min(R-30,xx)),tw=C.width(m.s);C.rect(tx-tw/2-4,ly+3,tw+8,24,INK.panel,.8);C.text(m.s,tx,ly,INK.txt,'s','c')}}
    head(y0-46);return Y};
  const key=(y,it)=>{let q=L;for(const[s,c]of it){if(c){C.rect(q,y+12,22,4,c);q+=30}q=C.text(s,q,y,c?INK.mut:INK.txt,c?'s':'m')+22}};
  const tl=[];if(x.entry)tl.push({v:x.entry,s:'entry',c:INK.txt,must:1});if(x.stop)tl.push({v:x.stop,s:'stop',c:INK.dn,must:1});if(x.target)tl.push({v:x.target,s:'target',c:INK.up,must:1});
  const nick={'Prior day high':'prior high','Prior day low':'prior low','Pre-market high':'pre high','Pre-market low':'pre low','Opening high':'open high','Opening low':'open low','Today high':'day high','Today low':'day low','After-hours high':'late high','After-hours low':'late low'},mk=[];if(x.t)mk.push({t:x.t,v:x.entry||d.px,up:true,s:'BUY'});if(x.exitT)mk.push({t:x.exitT,v:d.px,up:false,s:'SELL'});
  const hasO=!!x.label,b1=hasO?690:990,S=d.B.map((b,i)=>({...b,i})),Y=panel(194,b1,S,[...d.lv.map(([s,v])=>({v,s:nick[s]})),...tl],mk,y=>key(y,[[`${d.tk}, 5-minute`],['VWAP',INK.vwap],['9 EMA',INK.e9],['21 EMA',INK.e21]]));
  for(const[k,c]of[['vw',INK.vwap],['e21',INK.e21],['e9',INK.e9]])for(let i=1;i<S.length;i++){const a=Y(S[i-1][k]),b=Y(S[i][k]);if((k!=='vw'||S[i].day===S[i-1].day)&&Math.min(a,b)>186&&Math.max(a,b)<b1+8)C.line(X(i-1),a,X(i),b,c)}
  const vt=b1+18,vh=60,vm=Math.max(...S.map(b=>b.v),1);for(const b of S)C.rect(Math.round(X(b.i))-(bw>>1),vt+vh*(1-b.v/vm),bw,Math.max(1,vh*b.v/vm),b.c>=b.o?INK.up:INK.dn,.55);C.text('volume',R+20,vt+28,INK.mut);
  let last=-99;const axis=y=>S.forEach((b,i)=>{if(b.min%60===0&&X(i)-last>95&&X(i)>L+40&&X(i)<R-30){last=X(i);C.text(ptTime(b.t).replace(':00',''),X(i),y,INK.mut,'s','c')}});
  let y=vt+vh+8;axis(y);y+=92;if(hasO){const q=y,e=q+290,ol=[];if(x.paid)ol.push({v:x.paid,s:x.paidName||'paid',c:INK.txt,must:1});if(x.optStop)ol.push({v:x.optStop,s:'stop',c:INK.dn,must:1});if(x.optTarget)ol.push({v:x.optTarget,s:'target',c:INK.up,must:1});
    const hd=yy=>key(yy,[[`${d.tk} ${x.label}, 5-minute`],...(x.optNow?[[x.optNow,INK.txt]]:[])]);if(d.O.length)panel(q,e,d.O,ol,mk.map(m=>({...m,v:x.paid})),hd);else{C.rect(L-8,q-8,R-L+16,e-q+16,INK.panel);hd(q-46);C.text('No candles for this contract yet',(L+R)/2,(q+e)/2-14,INK.mut,'s','c')}y=e+30}else y+=20;
  for(const s of chartText(d)){C.text(s,L,y);y+=34}C.text(x.note||'Chart only. Not a buy signal by itself.',L,y,INK.mut);return C.png()}
function chartText(d){const dn=d.lv.filter(l=>l[1]<d.px).sort((a,b)=>b[1]-a[1])[0],up=d.lv.filter(l=>l[1]>d.px).sort((a,b)=>a[1]-b[1])[0],v=d.B.at(-1).vw;return[d.ext?`${d.ext}: ${d.chg>=0?'+':''}${d.chg.toFixed(1)}% from the close. Candles are 15 minutes behind`:`Trend score: ${d.sc?scoreWord(d.sc.score):'not enough data yet'}. Price is ${d.px>v?'above':'below'} VWAP ${f2(v)}`,`Last 15-minute candle: ${d.cd?d.cd[0]:'too early'}`,teach(d),`Next level up: ${up?`${f2(up[1])} (${up[0].toLowerCase()})`:'none, above them all'}. Down: ${dn?`${f2(dn[1])} (${dn[0].toLowerCase()})`:'none, below them all'}`].filter(Boolean)}
// charts go out one at a time in the background, always after the text alert, so a slow picture can never hold up a signal
let chartQ=Promise.resolve(),chartN=0;
function queueChart(tk,sym,x,must){if(env.CHARTS==='0'||!CFG.alpKey)return;const k='ch'+today();if(!must){if((st.sent[k]||0)>=40||chartN>=6)return;st.sent[k]=(st.sent[k]||0)+1}chartN++;x={...x};chartQ=chartQ.then(()=>Promise.race([sendChart(tk,sym,x),sleep(90000).then(()=>{throw new Error('took too long')})])).catch(e=>{const m=e.message.replace(/apiKey=[^&\s]+/g,'').slice(0,160);console.error('chart',tk,m);st.lastChartError={t:Date.now(),tk,m}}).finally(()=>chartN--)}
async function sendChart(tk,sym,x){const d=await chartData(tk,sym,x.ext);if(x.px){d.px=x.px;d.chg=x.pct}const img=drawChart(d,x),title=ascii(`CHART ${tk}${x.label?' '+x.label:''}`),msg=[x.title,...chartText(d)].map(ascii);return sendPic(title,msg,img,`${tk}-${d.day}.png`)}
async function sendPic(title,msg,img,file){title=ascii(title);msg=msg.map(ascii);if(CFG.dry||!CFG.topic){console.log(title,'|',msg.join(' / '),'|',img.length,'bytes');if(env.CHART_DIR)fs.writeFileSync(`${env.CHART_DIR}/${title.replace(/[^A-Za-z0-9]+/g,'-')}.png`,img);return}
  for(let i=0;i<3;i++){const w=lastPush+11000-Date.now();if(w>0)await sleep(w);lastPush=Date.now();const h={Title:title,Filename:file,Message:msg.join('\\n'),Priority:'default',Tags:'bar_chart'};if(env.NTFY_TOKEN)h.Authorization='Bearer '+env.NTFY_TOKEN;
    const r=await fetch('https://ntfy.sh/'+encodeURIComponent(CFG.topic),{method:'PUT',body:img,headers:h});if(r.ok){st.charts={d:today(),n:((st.charts||{}).d===today()?st.charts.n:0)+1,last:title,t:Date.now()};console.log('picture sent',title,img.length);return}if(r.status!==429&&r.status<500)throw new Error('ntfy '+r.status);await sleep(15000)}throw new Error('ntfy busy')}
const occSym=(tk,exp,K,dir)=>`O:${tk}${exp.slice(2).replace(/-/g,'')}${dir>0?'C':'P'}${String(Math.round(K*1000)).padStart(8,'0')}`;
const playChart=(p,sell)=>{const o=p.opt||{};queueChart(p.tk,o.sym,{title:sell?`SELL ALL: ${p.why}`.slice(0,62):`BUY ${p.tk} ${p.dir>0?'CALL':'PUT'}${(proof()||{}).pass?'':' (practice)'}`,label:o.label,dir:p.dir,entry:p.entry,stop:sell?null:p.stop,t:p.t,exitT:sell?Date.now():0,paid:p.paid||o.mid,optStop:sell?null:o.vs,optTarget:!sell&&p.mode==='bank'&&p.paid?p.paid*1.2:null,note:sell?'This trade is closed.':(proof()||{}).pass?'':'Practice signal. This setup lost money in testing.'},true)};
// charts on request: "NVDA", "NVDA 140C", "SPY 715P 1/7"
async function askedCharts(txt){for(const w of txt.toUpperCase().split(/[,;\n]+/).map(s=>s.trim()).filter(Boolean).slice(0,6)){if(w==='LEARN'){await sendPic('CANDLE GUIDE',['All the candle lessons in one picture. Save it, ntfy deletes pictures after about 3 hours.'],guidePic(),'candle-guide.png');continue}const m=/^\$?([A-Z]{1,5})(?:\s+\$?(\d+(?:\.\d+)?)\s*(C|P|CALLS?|PUTS?))?(?:\s+(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?)?$/.exec(w);if(!m){await push('CHART',`I could not read "${w.slice(0,30)}". Type it like NVDA, or NVDA 140C, or SPY 715P 1/7.`,false);continue}
    const tk=m[1];try{let c=null,dir=1;if(m[2]&&CFG.key){dir=m[3][0]==='C'?1:-1;const q={contract_type:dir>0?'call':'put',strike_price:m[2],'expiration_date.gte':today(),limit:250,sort:'expiration_date',order:'asc'};if(m[4]){let y=+today().slice(0,4);const md=`${m[4].padStart(2,'0')}-${m[5].padStart(2,'0')}`;if(`${y}-${md}`<today())y++;delete q['expiration_date.gte'];q.expiration_date=`${y}-${md}`}
        const r=((await api(`/v3/snapshot/options/${tk}`,q)).results||[])[0];if(!r){await push('CHART',`No ${tk} $${m[2]} ${dir>0?'call':'put'} found${m[4]?' for that date':''}. Sending the stock only.`,false)}else c={K:r.details.strike_price,exp:r.details.expiration_date,bid:(r.last_quote||{}).bid,ask:(r.last_quote||{}).ask}}
      else{const d=await chartData(tk);dir=d.sc&&d.sc.score<50?-1:1;try{c=await extContract(tk,d.px,dir)}catch(e){console.error('contract',e.message.replace(/apiKey=[^&\s]+/g,''))}}
      queueChart(tk,c&&occSym(tk,c.exp,c.K,dir),{title:`${tk} chart you asked for`,label:c?`${fmtExp(c.exp)} $${c.K} ${dir>0?'Call':'Put'}`:'',dir,paid:0,optNow:c&&c.ask?`bid $${(c.bid||0).toFixed(2)} ask $${c.ask.toFixed(2)}`:''},true)}catch(e){await push('CHART',`${tk}: no chart. ${e.message.replace(/apiKey=[^&\s]+/g,'').slice(0,90)}`,false)}}
  await chartQ;if(st.lastChartError&&Date.now()-st.lastChartError.t<6e5)await push('CHART PROBLEM',`${st.lastChartError.tk}: ${st.lastChartError.m}\nSend this to Claude.`,false)}
/* ---------- v12 candle lessons: one picture each market morning, and the whole guide when LEARN is typed in the chart box ---------- */
// candles are [open, high, low, close] on a 0-100 scale; hi marks the candles the lesson is about
const LESSONS=[
  {n:'How to read one candle',c:[[25,92,8,75]],hi:[0],parts:1,t:['Each candle is one slice of time, like 5 minutes.','Green: price closed higher than it opened. Red: lower.','Thick part = open to close. Thin lines = highest and lowest price.'],w:'Long body: one side is in control. Long thin line: price was pushed back.'},
  {n:'Hammer',side:1,c:[[88,92,70,73],[73,76,52,55],[52,58,8,57],[58,80,55,78]],hi:[2],t:['After a drop, sellers push price down hard,','then buyers bring it back near the top.'],w:'Wait for the next candle to close above the hammer. Wrong if price breaks its low.'},
  {n:'Shooting star',side:-1,c:[[12,32,8,29],[29,50,26,47],[48,92,43,44],[43,46,20,23]],hi:[2],t:['After a rise, buyers push price up,','then sellers slam it back down.'],w:'Wait for the next candle to close below the star. Wrong if price breaks its high.'},
  {n:'Bullish engulfing',side:1,c:[[85,88,66,69],[69,72,50,53],[53,56,36,39],[36,74,33,71]],hi:[2,3],t:['A big green body covers the whole red body before it.','Buyers took over from sellers.'],w:'Strongest at a key level like the prior low or VWAP. Wrong below the green low.'},
  {n:'Bearish engulfing',side:-1,c:[[15,34,12,31],[31,50,28,47],[47,64,44,61],[64,67,26,29]],hi:[2,3],t:['A big red body covers the whole green body before it.','Sellers took over from buyers.'],w:'Strongest at the prior high or VWAP. Wrong above the red high.'},
  {n:'Doji',side:0,c:[[18,40,15,37],[37,62,34,59],[60,82,38,61],[60,64,42,46]],hi:[2],t:['Opens and closes at almost the same price.','Nobody won. The move may be getting tired.'],w:'Not a trade. Let the next candle show the direction first.'},
  {n:'Inside candle',side:0,c:[[22,45,18,42],[40,86,36,80],[72,78,52,60],[62,97,60,94]],hi:[2],t:['The whole candle fits inside the one before it.','Price is resting before its next move.'],w:'Trade the side that breaks: above the big candle for calls, below it for puts.'},
  {n:'Breakout',side:1,line:60,c:[[30,59,26,52],[52,60,38,42],[42,59,36,54],[54,60,44,50],[50,93,48,90]],hi:[4],t:['A strong candle closes past a level that held before.','Look for higher volume under it.'],w:'Wait for the close, not the first touch. Wrong if it closes back under the line.'},
  {n:'Fake breakout',side:-1,line:60,c:[[30,58,26,52],[52,60,38,44],[44,59,40,56],[56,90,46,48],[48,50,20,24]],hi:[3],t:['Price pokes above the level, then closes back under it.','Early buyers are trapped and start selling.'],w:'This is why you wait for the close. Chasing the poke is the common mistake.'},
  {n:'Break and retest',side:1,line:50,c:[[28,49,24,45],[45,74,42,71],[71,73,55,57],[57,62,49,60],[60,92,58,89]],hi:[3],t:['Price breaks a level, comes back to touch it,','holds, and goes again.'],w:'Often a calmer entry than the first break. Wrong if it closes back under the line.'}];
function miniChart(C,x,y,w,h,Lz,big){C.rect(x,y,w,h,INK.panel);const n=Lz.c.length,sw=w/(n+1),Y=v=>y+h-14-v/100*(h-28),bw=Math.min(sw*.5,big?110:54);if(Lz.line!=null)C.dash(x+10,x+w-10,Y(Lz.line),INK.txt,14,8,3);
  Lz.c.forEach((k,i)=>{const[o,hi,lo,c]=k,col=c>=o?INK.up:INK.dn,a=Lz.hi.includes(i)?1:.4,X=x+sw*(i+1);C.rect(X-2,Y(hi),4,Y(Math.max(o,c))-Y(hi),col,a);C.rect(X-2,Y(Math.min(o,c)),4,Y(lo)-Y(Math.min(o,c)),col,a);C.rect(X-bw/2,Y(Math.max(o,c)),bw,Math.max(4,Y(Math.min(o,c))-Y(Math.max(o,c))),col,a)});return Y}
const sideTxt=z=>z.side==null?'':z.side>0?'Points up (calls)':z.side<0?'Points down (puts)':'No side yet',sideCol=z=>z.side>0?INK.up:z.side<0?INK.dn:INK.mut;
const wrapTo=(C,s,w)=>{const o=[''];for(const k of s.split(' ')){const q=o.at(-1)?o.at(-1)+' '+k:k;if(C.width(q)>w)o.push(k);else o[o.length-1]=q}return o};
const partLabels=(C,x,Y)=>{const tx=x+150;[[92,'High: the top price'],[75,'Close: where it ended'],[25,'Open: where it started'],[8,'Low: the bottom price']].forEach(([v,s])=>{C.line(x+(v>75||v<25?6:60),Y(v),tx-10,Y(v),INK.lvl,2);C.text(s,tx,Y(v)-14,INK.txt)})};
function lessonPic(i){const z=LESSONS[i%LESSONS.length],C=canvas(1080,1000);C.text(`Candle lesson ${i%LESSONS.length+1} of ${LESSONS.length}`,40,30,INK.mut);C.text(z.n,40,62,INK.txt,'m');if(z.side!=null)C.text(sideTxt(z),1040,62,sideCol(z),'m','r');const Y=miniChart(C,40,118,1000,560,z,1);if(z.parts)partLabels(C,540,Y);
  let y=712;for(const s of z.t){C.text(s,40,y);y+=36}y+=14;C.text(z.parts?'Remember':'What to wait for',40,y,INK.txt,'m');y+=44;for(const s of wrapTo(C,z.w,1000)){C.text(s,40,y);y+=36}C.text('A candle alone is a clue, not a reason to trade.',40,952,INK.mut);return{z,img:C.png()}}
function guidePic(){const R=Math.ceil((LESSONS.length-1)/2),C=canvas(1080,500+R*462+50),z=LESSONS[0];C.text('Candle guide',30,24,INK.txt,'m');const Y=miniChart(C,30,74,1020,290,z,1);partLabels(C,540,Y);let y=376;for(const s of z.t){C.text(s,30,y);y+=32}
  LESSONS.slice(1).forEach((q,i)=>{const x=i%2?555:30,y0=500+(i>>1)*462;C.text(q.n,x,y0,INK.txt,'m');C.text(sideTxt(q),x+495,y0+4,sideCol(q),'s','r');miniChart(C,x,y0+42,495,210,q);let yy=y0+262;for(const s of wrapTo(C,q.t.join(' '),495)){C.text(s,x,yy);yy+=30}yy+=4;for(const s of wrapTo(C,q.w,495)){C.text(s,x,yy,INK.mut);yy+=30}});C.text('Grey text: what to wait for. A candle alone is a clue, not a reason to trade.',30,C.H-44,INK.mut);return C.png()}
// one plain sentence for the candle on the chart
const TEACH=[[/^bullish eng/,'Learn: the green body covered the red one. It counts once the next candle stays above it.'],[/^bearish eng/,'Learn: the red body covered the green one. It counts once the next candle stays below it.'],[/^hammer/,'Learn: a long lower line means buyers stepped in. Wait for a close above it.'],[/^shooting/,'Learn: a long upper line means sellers stepped in. Wait for a close below it.'],[/^inside/,'Learn: price is resting. The break of the candle before it shows the side.'],[/^strong green/,'Learn: a long green body means buyers are in control. Do not chase far above VWAP.'],[/^strong red/,'Learn: a long red body means sellers are in control. Do not chase far below VWAP.'],[/^doji/,'Learn: open and close are almost equal. Nobody is winning, so wait.'],[/^small/,'Learn: a small body means little conviction. Wait for a bigger candle.']],teach=d=>d.cd?(TEACH.find(t=>t[0].test(d.cd[0]))||[])[1]:'';
async function scanLesson(){const m=etMin(Date.now()),d=today();if(m<525||m>=565||st.sent['les'+d])return;st.sent['les'+d]=1;const i=st.lesson||0;st.lesson=(i+1)%LESSONS.length;saveSt();chartQ=chartQ.then(()=>{const{z,img}=lessonPic(i);return sendPic(`CANDLE LESSON: ${z.n}`,[z.t.join(' '),z.w],img,`lesson-${i+1}.png`)}).catch(e=>console.error('lesson',e.message))}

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
  st.hot={d,L:hot.slice(0,12).map(x=>x.s)};const H=st.health={v:'12',t:now,started:RUN0,loaded:Object.keys(X).length,ready:Object.keys(pr.m).length,busy:hot.length};if(!hot.length){console.log('in play: none');return}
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
    sw?'Backtest: none. Sweep trades have no proof yet.':pf?`Backtest: ${pf.pass?'passed':'NOT PROVEN'}, ${pf.test.n} recent trades averaged ${pf.test.avg>=0?'+':''}${pf.test.avg.toFixed(1)}%`:'',au].filter(Boolean).join('\n'),true);playChart(p);return true}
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
        await push(`SELL DIP ${tk}`,[`Sell your ${tk} ${occTxt(o)} before ${ptTime(closeMs())} PT.`,bid==null?'No live price came through. Use a limit order near the bid.':`Limit: about $${bid.toFixed(2)} (you paid about $${o.paid.toFixed(2)})`,`Why: ${x.p>x.s5?`${tk} is back above its 5-day average`:'5 days are up'}, held ${held} day${held>1?'s':''}`,pnl==null?'':`Result: ${pnl>=0?'+':'-'}$${Math.abs(pnl)} per contract (${pnl>=0?'+':''}${Math.round(pnl/o.paid)}%)`,dipScore()].filter(Boolean).join('\n'),false);queueChart(tk,o.sym,{title:`SELL DIP ${tk}`,label:occTxt(o),dir:1,exitT:Date.now(),paid:o.paid},true)}else{st.dipDone[k]=1;saveSt()}continue}
    if(isDip(x)){let c=null;try{c=await dipContract(tk,x.p)}catch(e){console.error('dip contract',e.message.replace(/apiKey=[^&\s]+/g,''))}
      if(!c){st.dipDone[k+'e']=(st.dipDone[k+'e']||0)+1;if(st.dipDone[k+'e']>=8){st.dipDone[k]=1;saveSt();await push(`NO CONTRACT`,`${tk} made a dip signal, but no call under $250 had a fair price. Skip it.`,false)}continue}
      dips().push({tk,sym:c.sym,K:c.K,exp:c.exp,paid:c.ask,day:d,px:x.p});st.dipDone[k]=1;saveSt();
      await push(`BUY DIP ${tk} CALL (paper)`,[`${tk} ${occTxt(c)} (expires in ${dteDays(c.exp)} days)`,`Buy: 1 contract, limit $${c.ask.toFixed(2)}, before ${ptTime(closeMs())} PT`,`Bid $${c.bid.toFixed(2)}, ask $${c.ask.toFixed(2)} · volume ${c.vol.toLocaleString()} · open interest ${c.oi.toLocaleString()}`,`Cost and most you can lose: $${Math.round(c.ask*100)}`,`Sell: you will get SELL DIP when ${tk} closes back above its 5-day average (now ${f2(x.s5)}), or after 5 trading days`,`HOLDS OVERNIGHT. There is no stop, so a bad gap can take the whole $${Math.round(c.ask*100)}.`,`Why: 2-day RSI ${x.r.toFixed(0)}, ${tk} ${f2(x.p)} is above its 200-day average ${f2(x.s200)}`,'Test, Jan 2025 on: 40 trades, 50% winners, +$8 each. Not proven, so use paper money.',dipScore()].join('\n'),true);queueChart(tk,c.sym,{title:`BUY DIP ${tk} CALL (paper)`,label:occTxt(c),dir:1,t:Date.now(),entry:x.p,paid:c.ask,note:'Paper trade. Holds overnight, no stop.'},true)}
    else{st.dipDone[k]=1;st.dipLast={...(st.dipLast||{}),[tk]:`${tk} 2-day RSI ${x.r.toFixed(0)}${x.p>x.s200?'':', below its 200-day average'}`};saveSt()}}
  for(const k of Object.keys(st.dipDone))if(!k.includes(d))delete st.dipDone[k]}
const dipLine=()=>{const o=dips();return o.length?`Dip trades open: ${o.map(q=>`${q.tk} ${occTxt(q)} from ${q.day.slice(5)}`).join(', ')}`:`No dip trade open.${st.dipLast?` ${Object.values(st.dipLast).join(', ')} (a dip needs under 10)`:''}`};

/* ---------- pre-market 1:00-6:25 AM PT and after hours 1:05-5:00 PM PT: news and movers ---------- */
const GTH=new Set('AAPL,AMD,AMZN,AVGO,BABA,BAC,F,GOOG,GOOGL,HOOD,INTC,META,MRVL,MSFT,MU,NFLX,NOK,NVDA,ORCL,PFE,PLTR,SNDK,TSLA,TSM,GLD,IWM,QQQ,SPY,XLF'.split(','));// options that also trade 4:30-6:25 AM and 1:00-1:15 PM PT
async function extContract(tk,px,dir){if(!CFG.key)return null;const d=n=>ymd(new Date(Date.now()+n*864e5)),call=dir>0;const j=await api(`/v3/snapshot/options/${tk}`,{contract_type:call?'call':'put','expiration_date.gte':d(7),'expiration_date.lte':d(30),'strike_price.gte':(px*(call?.99:.9)).toFixed(2),'strike_price.lte':(px*(call?1.1:1.01)).toFixed(2),limit:250});
  return(j.results||[]).map(r=>{const q=r.last_quote||{};return{K:r.details.strike_price,exp:r.details.expiration_date,bid:q.bid||0,ask:q.ask||0,at:(q.last_updated||0)/1e6,oi:r.open_interest||0,iv:r.implied_volatility||0}}).filter(o=>o.ask>=CFG.minOpt&&o.ask*100<=CFG.maxCost&&o.bid>0&&o.oi>=200).sort((a,b)=>Math.abs(a.K-px)-Math.abs(b.K-px)||a.exp.localeCompare(b.exp))[0]||null}
/* pre-market 4:30-6:25 AM PT and after hours 1:00-1:15 PM PT: only names whose options trade then, each with its live contract */
async function extPrices(syms){const S={};for(const feed of['delayed_sip','iex'])for(let i=0;i<syms.length;i+=100)try{const j=await alp('/v2/stocks/snapshots',{symbols:syms.slice(i,i+100).join(','),feed}),q=j.snapshots||j;for(const s in q){const x=q[s],o=S[s];if(!x||!x.latestTrade)continue;if(!o)S[s]=x;else if(Date.parse(x.latestTrade.t)>Date.parse(o.latestTrade.t))S[s]={...o,latestTrade:x.latestTrade}}}catch(e){if(feed==='delayed_sip'&&!i)console.error('ext prices',e.message)}return S}// IEX is live but quiet, the other feed is 15 minutes old. The newer trade wins
async function scanExt(){const m=etMin(Date.now()),pre=m>=450&&m<565,post=m>=CLOSE+1&&m<CLOSE+240;if(!pre&&!post||!CFG.alpKey)return;const bk=Math.floor(Date.now()/3e5);if(st.extB===bk)return;st.extB=bk;const d=today(),key=d+(pre?'a':'p');if(!st.ext||st.ext.key!==key)st.ext={key,seen:{}};const first=!st.ext.hello;
  const open=pre||m<CLOSE+15,syms=[...new Set([...UNI,...GTH])],S=await extPrices(syms),M=[];
  for(const s of syms){const x=S[s],lt=x&&x.latestTrade,db=x&&x.dailyBar,pb=x&&x.prevDailyBar;if(!lt||!db)continue;const base=pre?(ymd(new Date(db.t))===d?pb&&pb.c:db.c):db.c;if(!base||Date.now()-Date.parse(lt.t)>40*60000)continue;M.push({s,p:lt.p,age:Date.now()-Date.parse(lt.t),pct:(lt.p/base-1)*100,g:GTH.has(s)})}
  const mon=etParts().wd==='Mon',close0=pre?Date.now()-(m+8*60+(mon?2880:0))*60000:closeMs(),W=await multiNews(syms,new Date(close0).toISOString()).catch(e=>{console.error('ext news',e.message);return{}}),big=[];
  for(const x of M){const N=(W[x.s]||[]).filter(n=>n.t>=close0),nd=Math.sign(N.reduce((a,n)=>a+n.d,0)),dir=Math.sign(x.pct),h=(N.filter(n=>n.d===dir).at(-1)||N.at(-1)),min=x.g&&open?1.5:3,ok=Math.abs(x.pct)>=min||(nd&&nd===dir&&Math.abs(x.pct)>=1);Object.assign(x,{dir,nd,h});if(!ok)continue;const p=st.ext.seen[x.s];if(p!=null&&Math.abs(x.pct-p)<(x.g&&open?2:3))continue;big.push(x)}
  st.extHealth={t:Date.now(),pre,prices:M.length,news:newsSrc,headlines:Object.values(W).reduce((a,x)=>a+x.length,0),found:big.length};
  big.sort((a,b)=>(open?b.g-a.g:0)||(b.nd===b.dir)-(a.nd===a.dir)||Math.abs(b.pct)-Math.abs(a.pct));const now=open?big.filter(x=>x.g).slice(0,4):[],later=big.filter(x=>!now.includes(x)).slice(0,open?4:8);
  const head=s=>{const x=M.find(y=>y.s===s);return x?`${s} ${f2(x.p)} (${x.pct>=0?'+':''}${x.pct.toFixed(1)}%)`:''},top=(x,more)=>`${x.s} ${f2(x.p)} (${x.pct>=0?'+':''}${x.pct.toFixed(1)}%)${x.h?`\n  ${x.nd===x.dir?'News agrees':'News'}: ${x.h.h.slice(0,90)}`:'\n  No news found'}${more||''}`;
  if(first&&M.length){st.ext.hello=1;saveSt();await push(pre?'PRE-MARKET OPTIONS OPEN':'AFTER-HOURS OPTIONS OPEN',`${pre?'Tradeable now until 6:25 AM PT':`Tradeable until ${ptTime(closeMs()+15*60000)} PT`}: ${[...GTH].slice(0,24).join(', ')}${pre?', SPY, QQQ, IWM, GLD, XLF':', and SPY, QQQ, IWM, GLD, XLF'}.\n${['SPY','QQQ'].map(head).filter(Boolean).join(', ')}\n${now.length?`Moving: ${now.map(x=>`${x.s} ${x.pct>=0?'+':''}${x.pct.toFixed(1)}%`).join(', ')}. Details follow.`:'Nothing is moving enough yet. I keep checking every 5 minutes.'}\nLimit orders only. All other options open 6:30 AM PT.`,true)}
  if(!big.length){saveSt();return}
  const skips=[];for(const x of now){st.ext.seen[x.s]=x.pct;let c=null,er='';try{c=await extContract(x.s,x.p,x.dir)}catch(e){er='Option price did not load';console.error('ext contract',x.s,e.message.replace(/apiKey=[^&\s]+/g,''))}
    const k=x.dir>0?'Call':'Put',mid=c?(c.bid+c.ask)/2:0,sp=c?(c.ask-c.bid)/mid:0,old=c&&c.at&&Date.now()-c.at>5*60000,bad=!c||sp>.15||old,lab=c?`${fmtExp(c.exp)} $${c.K} ${k}`:'';saveSt();if(bad){skips.push(`${x.s} ${x.pct>=0?'+':''}${x.pct.toFixed(1)}%: ${!c?er||'no contract under $250 with a live price':old?`no fresh price on the ${lab}`:`${lab} spread is ${Math.round(100*sp)}%, too wide`}`);continue}
    await push(`${pre?'PRE-MARKET':'AFTER-HOURS'} ${x.s} ${k.toUpperCase()} (watch)`,[top(x),`${lab} (expires in ${dteDays(c.exp)} days)\nBid $${c.bid.toFixed(2)}, ask $${c.ask.toFixed(2)}, spread ${Math.round(100*sp)}%`,`If you trade it: limit near $${mid.toFixed(2)}, never above $${c.ask.toFixed(2)}. +20% would be $${(mid*1.2).toFixed(2)}.`,x.age>12*60000?'The stock price is about 15 minutes old. Check it first.':'',`Options close at ${pre?'6:25 AM PT and open again at 6:30':ptTime(closeMs()+15*60000)+' PT, then you hold overnight'}.`,'Untested, so not a buy signal.'].filter(Boolean).join('\n'),true);
    queueChart(x.s,c&&occSym(x.s,c.exp,c.K,x.dir),{title:`${pre?'PRE-MARKET':'AFTER-HOURS'}: ${x.pct>=0?'+':''}${x.pct.toFixed(1)}%. To watch, not a buy`,label:lab,dir:x.dir,ext:1,px:x.p,pct:x.pct,optNow:c?`bid $${c.bid.toFixed(2)} ask $${c.ask.toFixed(2)}`:''},true)}
  if(later.length||skips.length){for(const x of later)st.ext.seen[x.s]=x.pct;saveSt();await push(pre?'MOVING BEFORE THE OPEN':'AFTER-HOURS MOVERS',`${skips.length?`Skipped, not safe to trade now:\n${skips.join('\n')}\n`:''}${later.length?`${later.map(x=>top(x)).join('\n')}\nOptions on these open at 6:30 AM PT${pre?'':' next market day'}. Plan now, trade then.`:''}\nStock prices can be 15 minutes old.`,true)}
  saveSt()}
/* ---------- the clock: works 4:30 AM to 5:00 PM PT every market day, and waits by itself in between ---------- */
const DAY0=440,DAY1=1205;// 4:20 AM and 5:05 PM PT, in minutes after midnight in New York
const tradeDay=s=>{const w=new Date(s+'T12:00:00Z').getUTCDay();return w>0&&w<6&&!HOL.includes(s)};
function waitMs(){const n=Date.now(),m=etMin(n);for(let k=0;k<9;k++){const s=ymd(new Date(n+k*864e5));if(!tradeDay(s))continue;if(k===0){if(m<DAY0)return(DAY0-m)*60000;if(m<DAY1)return 0;continue}return k*864e5-(m-DAY0)*60000}return 9*864e5}
/* ---------- every unusual options trade, one message each 15 minutes, no limit ---------- */
async function flowDigest(force){const F=st.flow||[];if(!F.length||(!force&&Date.now()-(st.flowAt||0)<15*60000))return;st.flowAt=Date.now();st.flow=[];saveSt();const best=new Map();for(const x of F)best.set(x.k,x);const A=[...best.values()].sort((a,b)=>b.prem-a.prem),up=A.filter(x=>x.d>0).reduce((s,x)=>s+x.prem,0),dn=A.filter(x=>x.d<0).reduce((s,x)=>s+x.prem,0);
  for(let i=0;i<A.length;i+=22)await push(`OPTIONS FLOW ${A.length>22?`(${i/22+1} of ${Math.ceil(A.length/22)}) `:''}${A.length} trades`,`${i?'':`Bullish ${money(up)} · Bearish ${money(dn)}\n`}${A.slice(i,i+22).map(x=>x.line).join('\n')}${i+22>=A.length?'\nThis shows what others traded. Not a buy signal.':''}`,true)}

/* ---------- schedule ---------- */
const etParts=()=>{const d=new Date(),wd=d.toLocaleDateString('en-US',{timeZone:'America/New_York',weekday:'short'}),hm=d.toLocaleTimeString('en-GB',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit'});return{wd,hm,weekday:!['Sat','Sun'].includes(wd)}};
const cache=new Map();
async function tick(){const {hm,weekday}=etParts();if(!weekday||!await marketOpen())return;const d=today(),end=`${String(Math.floor(CLOSE/60)).padStart(2,'0')}:${String(CLOSE%60).padStart(2,'0')}`;
  if(hm>='07:28'&&hm<'09:30'&&!st.sent['pre'+d]){st.sent['pre'+d]=1;saveSt();
    const pf=proof(),au=!CFG.tp?'off, alerts only':fs.existsSync('STOP')?'stopped by the STOP file':paused()?`paused, ${paused()}`:fs.existsSync('PAPER')?'on, paper test':pf&&pf.pass?'on, backtest passed':'off until the backtest passes';
    await push('GOOD MORNING',`Bot is on. Watching ${UNI.length} stocks. It only trades a breakout when the news and the 15-minute chart agree.\nSignals: ${P4().or===5?'6:40':'7:05'} AM to ${ptTime(Date.now()+(ENTRY_END()-1-etMin(Date.now()))*60000)} PT. Everything closes the same day unless you hold it.\nProfit: ${{bank:'sell at +20%',run:'lock in +20% and let winners run',eod:'let it run to the end of the day',mix:'sell at +20%, or lock +20% and run on a lotto day'}[P4().exit]}.\n${autoOn()?`Order limits: ${CFG.maxT} trades, done after ${CFG.maxL} losses, one at a time.`:'No limit on signals.'} \nToday, PT:\n4:30 AM pre-market options (29 names)\n5:45 AM candle lesson\n6:30 AM market opens, trend score 6:46\n1:00 PM after-hours options, 15 minutes\nUntil 5:00 PM late movers and news\nAutomatic orders: ${au}\nBUY signals are practice. BUY DIP comes at ${ptTime(closeMs()-15*60000)} PT, only on dip days.\n${dipLine()}\nNo alert = no trade.`,true)}
  if(hm>='16:05'&&hm<'16:30'&&!st.sent['eod'+d]){st.sent['eod'+d]=1;saveSt();const L=plans(),tot=L.filter(p=>p.r!=null).reduce((a,p)=>a+p.r,0);
    const X=lotBook(),lpl=X.reduce((a,x)=>a+(x.mult!=null?x.cost*(x.mult-1):-x.cost),0),lline=X.length?`\nLotto: ${X.length} ticket${X.length>1?'s':''}, $${lotUsed()} used, estimated ${lpl>=0?'+':'-'}$${Math.abs(Math.round(lpl))}`:'';
    await push('MARKET CLOSED',(L.length?`Today: ${L.length} trades\n${L.map(p=>`${p.tk} ${p.r==null?'still open':(p.r>0?'+':'')+p.r+'R'}`).join('\n')}\nTotal: ${tot>=0?'+':''}${tot.toFixed(2)}R`:'No trades today. Waiting was the right call.')+lline+(scoreLine()?'\n'+scoreLine():'')+'\n'+dipLine()+(dipBook().length?'\n'+dipScore():''),true)}
  const scanDue=Date.now()-(st.lastScan||0)>=4*60000;if(scanDue&&hm>='08:00'&&hm<end)st.lastScan=Date.now();
  if(scanDue&&hm>='08:00'&&hm<'09:26'){try{await scanPremarket()}catch(e){console.error('Premarket',e.message)}}
  try{await scanLesson()}catch(e){console.error('lesson',e.message)}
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
  const T0=Date.now(),end=T0+5.75*3600e3,LEAD=14*3600e3;let lastSave=T0,idle=0,next='';console.log('All-day mode until',new Date(end).toISOString());
  while(Date.now()<end){const w=waitMs();
    if(w>LEAD){console.log('next market day is',Math.round(w/36e5),'hours away, nothing to do');if(env.MANUAL==='true')await push('BOT IS SET',`The market is closed. The bot starts by itself ${new Date(Date.now()+w+6e5).toLocaleDateString('en-US',{timeZone:'America/Los_Angeles',weekday:'long',month:'short',day:'numeric'})} at 4:30 AM PT. You do not need to tap anything.`,true);next='stop';break}
    if(w>0){if(!idle){idle=1;console.log('waiting',Math.round(w/60000),'minutes for 4:20 AM PT')}if(Date.now()-lastSave>30*60000||!st.beat||st.beat.day){st.beat={t:Date.now(),day:0};saveSt();gitSave();lastSave=Date.now()}if(w<=10*60000&&Date.now()-T0>45*60000)break;// a fresh run takes over before 4:30, so no handover falls in pre-market
      await sleep(Math.min(60000,w));continue}
    st.beat={t:Date.now(),day:1};try{await tick()}catch(e){console.error(e)}saveSt();if(Date.now()-lastSave>5*60000){gitSave();lastSave=Date.now()}
    const nx=Date.now()+60000-(Date.now()%60000)+2000;while(Date.now()<nx){await sleep(Math.min(20000,Math.max(0,nx-Date.now())));if(nx-Date.now()>5000&&CFG.alpKey&&st.cal&&st.cal.open&&etMin(Date.now())<CLOSE)try{await managePlays()}catch(e){console.error('manage',e.message)}}}
  await Promise.race([chartQ,sleep(120000)]);if(next!=='stop'){saveSt();gitSave();if(env.GITHUB_OUTPUT&&waitMs()<=LEAD)fs.appendFileSync(env.GITHUB_OUTPUT,'chain=1\n')}// the next run starts at once
  process.exit(0)}
if(process.argv.includes('--chart')){await askedCharts(env.CHART||process.argv[process.argv.indexOf('--chart')+1]||'SPY');process.exit(0)}
if(process.argv.includes('--once')){await tick();await chartQ;saveSt();process.exit(0)}// GitHub Actions mode
if(!CFG.topic&&!CFG.dry)console.warn('NTFY_TOPIC not set: alerts print to console only');
console.log(`Signal bot: ${CFG.watch.join(',')} on ${CFG.tf}, min score ${CFG.min}. Checking every minute during market hours (ET).`);
await tick();setInterval(()=>tick().catch(e=>console.error(e)),60000);
