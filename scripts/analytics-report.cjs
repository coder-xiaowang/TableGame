const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const games = require('../shared/server/analytics-games.cjs');
const {beijingDay} = require('./import-visits.cjs');

const dayMs = 86400_000;
const pageNames = {home:'首页', lobby:'桌游大厅', notes:'随笔', tools:'实用工具', puzzle:'拼图', beads:'拼豆图纸工坊'};
const entryNames = {...pageNames,...Object.fromEntries(games.map(g=>[g.id,g.name]))};
const unknownRegion = '未知地域';

function readGeoDatabase(env) {
  const filename = env.TABLEGAME_GEOIP_DB || '/usr/share/GeoIP/GeoLite2-City.mmdb';
  if (!env.TABLEGAME_GEOIP_DB && !fs.existsSync(filename)) return null;
  const {Reader} = require('mmdb-lib');
  const reader = new Reader(fs.readFileSync(filename));
  if (!/City|Country/.test(reader.metadata.databaseType)) throw new Error('地域统计需要 City 或 Country 类型的 MMDB 文件');
  return reader;
}

function regionName(record) {
  const country = record?.country;
  if (!country?.iso_code) return unknownRegion;
  const name = country.names?.['zh-CN'] || country.names?.en || country.iso_code;
  if (country.iso_code !== 'CN') return name;
  const province = record.subdivisions?.[0];
  return name + ' · ' + (province?.names?.['zh-CN'] || province?.names?.en || province?.iso_code || '省份未知');
}
function readStats(filename, table, read) {
  if (!fs.existsSync(filename)) return null;
  const db = new DatabaseSync(filename,{readOnly:true});
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) return null;
    return read(db);
  } finally { db.close(); }
}

function gameTotals(db, from, until) {
  const rooms = db.prepare(`SELECT count(*) rooms,
    count(*) FILTER (WHERE EXISTS (SELECT 1 FROM analytics_matches m WHERE m.room_id=r.id)) opened,
    count(*) FILTER (WHERE EXISTS (SELECT 1 FROM analytics_matches m WHERE m.room_id=r.id AND m.outcome='completed')) eligible,
    count(*) FILTER (WHERE EXISTS (SELECT 1 FROM analytics_matches m WHERE m.room_id=r.id AND m.outcome='completed'
      AND EXISTS (SELECT 1 FROM analytics_matches later WHERE later.room_id=r.id AND later.rowid>m.rowid))) replay
    FROM analytics_rooms r WHERE created_at>=? AND created_at<?`).get(from,until);
  const matches = db.prepare(`SELECT count(*) matches, coalesce(sum(seats),0) seats,
    count(*) FILTER (WHERE outcome='completed') completed, count(*) FILTER (WHERE outcome='interrupted') interrupted,
    count(*) FILTER (WHERE outcome='expired') expired, count(*) FILTER (WHERE outcome IS NULL) ongoing
    FROM analytics_matches WHERE started_at>=? AND started_at<?`).get(from,until);
  return {...rooms,...matches};
}

function visitCounts() {
  return {total:0, external:0, developer:0, unknown:0};
}

function addVisits(counts, row) {
  counts.total += row.n;
  counts[row.audience] += row.n;
}

function collect(visitsFile, now=Date.now(), env=process.env, geo=readGeoDatabase(env)) {
  const today = beijingDay(now);
  const until = Date.parse(today+'T00:00:00+08:00') + dayMs;
  const dates = Array.from({length:30}, (_,i)=>beijingDay(until-(30-i)*dayMs));
  const visits = readStats(visitsFile, 'visits', db=>{
    const fields = new Set(db.prepare('PRAGMA table_info(visits)').all().map(row=>row.name));
    const audience = fields.has('audience') ? "coalesce(audience,'unknown')" : "'unknown'";
    const at = fields.has('at_ms') ? 'at_ms' : 'NULL';
    const ip = fields.has('ip') ? 'ip' : 'NULL';
    return db.prepare(`SELECT day,page,${audience} audience,${ip} ip,
      CAST(strftime('%H',${at}/1000,'unixepoch','+8 hours') AS INTEGER) hour,max(${at}) latest,count(*) n
      FROM visits WHERE day BETWEEN ? AND ? GROUP BY 1,2,3,4,5`).all(dates[0],today);
  });
  const daily = dates.map(day=>({day,visits:visitCounts(), starts:0}));
  const periods = [7,30].map(days=>({days,visits:visitCounts(),pages:{},games:[],
    hours:Array.from({length:24},()=>({visits:visitCounts(),starts:0})),
    ips:new Map(), regions:new Map(), timed:visitCounts(), withIp:0}));
  const locations = new Map();
  for (const v of visits || []) {
    addVisits(daily.find(item=>item.day===v.day).visits, v);
    for (const period of periods) if (v.day >= dates[30-period.days]) {
      addVisits(period.visits, v);
      period.pages[v.page] ??= visitCounts();
      addVisits(period.pages[v.page], v);
      if (v.hour !== null) {
        addVisits(period.hours[v.hour].visits,v);
        addVisits(period.timed,v);
      }
      let region = unknownRegion;
      if (v.ip) {
        if (!locations.has(v.ip)) locations.set(v.ip,regionName(geo?.get(v.ip)));
        region = locations.get(v.ip);
        let source = period.ips.get(v.ip);
        if (!source) {
          source = {ip:v.ip,region,visits:visitCounts(),latest:null,pages:new Set()};
          period.ips.set(v.ip,source);
        }
        addVisits(source.visits,v);
        source.pages.add(entryNames[v.page]);
        if (v.latest !== null && (source.latest === null || source.latest < v.latest)) source.latest = v.latest;
        period.withIp += v.n;
      }
      if (v.audience === 'external') period.regions.set(region,(period.regions.get(region) || 0)+v.n);
    }
  }
  for (const game of games) {
    const file = env[game.directory.toUpperCase()+'_DB_PATH'] ||
      path.resolve(__dirname,'..',game.directory,'.data',game.directory+'.sqlite');
    const stats = readStats(file, 'analytics_matches', db=>{
      const starts = db.prepare(`SELECT date(started_at/1000,'unixepoch','+8 hours') day,
        CAST(strftime('%H',started_at/1000,'unixepoch','+8 hours') AS INTEGER) hour,count(*) n
        FROM analytics_matches WHERE started_at>=? AND started_at<? GROUP BY day,hour`).all(until-30*dayMs,until);
      for (const row of starts) {
        daily.find(item=>item.day===row.day).starts += row.n;
        for (const p of periods) if (row.day >= dates[30-p.days]) p.hours[row.hour].starts += row.n;
      }
      return periods.map(p=>gameTotals(db,until-p.days*dayMs,until));
    });
    periods.forEach((p,i)=>p.games.push({...game, visits:p.pages[game.id] || visitCounts(), stats:stats?.[i]}));
  }
  return {today,daily,periods,hasVisits:!!visits,hasGeo:!!geo,generatedAt:new Date(now).toISOString()};
}

function fraction(n,d) {
  return d ? n+' / '+d+'（'+Math.round(100*n/d)+'%）' : '—';
}
function escapeHtml(value) {
  return String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
}

function hourlyPanel(p,connected,hasVisits) {
  function series(value,max,kind) {
    return `<div class="series ${kind}"><i aria-hidden="true" style="width:${100*(value||0)/max}%"></i><b>${value ?? '—'}</b></div>`;
  }
  const maxFor = key=>Math.max(1,...p.hours.map(h=>Math.max(h.visits[key],h.starts)));
  const extMax = maxFor('external'), totalMax = maxFor('total');
  const measured = key=>hasVisits && (p.timed[key]>0 || !p.visits[key]);
  return `<h3>24 小时访问与开局</h3><p>按北京时间合并近 ${p.days} 天的同一小时。已有时刻的访问 ${p.timed.total} / ${p.visits.total} 次。</p>
    <div class="hour-panel"><input id="all${p.days}" type="checkbox"><label for="all${p.days}">显示全部访问</label>
    <div class="legend"><span class="ext">外部访问</span><span class="all">全部访问</span>　<span>全部开局</span></div>
    <div class="hours">${p.hours.map((h,i)=>`<div class="hour"><strong>${String(i).padStart(2,'0')} 时</strong>
      <div class="ext">${series(measured('external')?h.visits.external:null,extMax,'visit')}${series(connected?h.starts:null,extMax,'start')}</div>
      <div class="all">${series(measured('total')?h.visits.total:null,totalMax,'visit')}${series(connected?h.starts:null,totalMax,'start')}</div></div>`).join('')}</div></div>`;
}

function sourcePanel(p,hasGeo,visitCells,visitHeaders) {
  const sources = [...p.ips.values()].sort((a,b)=>b.visits.total-a.visits.total || a.ip.localeCompare(b.ip));
  const regions = [...p.regions].sort(([a,x],[b,y])=>Number(a===unknownRegion)-Number(b===unknownRegion) || y-x || a.localeCompare(b,'zh-CN'));
  const date = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  return `<h3>外部访问地域排行</h3>
    <p>${hasGeo?'地域按 IP 估算，国内细分到省级。':'地域库未接入。'} 已识别 ${p.visits.external-(p.regions.get(unknownRegion)||0)} / ${p.visits.external} 次外部访问。</p>
    <div class="scroll"><table><thead><tr><th>地域</th><th>外部访问</th><th>占外部访问</th></tr></thead><tbody>
    ${regions.map(([region,n])=>`<tr><th>${escapeHtml(region)}</th><td>${n}</td><td>${(100*n/p.visits.external).toFixed(1)}%</td></tr>`).join('') || '<tr><td colspan="3">本周期暂无已分类的外部访问</td></tr>'}
    </tbody></table></div>
    <h3>IP 访问明细</h3><p>${sources.length} 个来源 IP，覆盖 ${p.withIp} / ${p.visits.total} 次访问。</p>
    <div class="scroll source-list" tabindex="0" aria-label="IP 访问明细"><table><thead><tr><th>来源 IP</th><th>地域</th>${visitHeaders}<th>最近访问（北京时间）</th><th>访问过的入口</th></tr></thead><tbody>
    ${sources.map(s=>`<tr><th>${escapeHtml(s.ip)}</th><td>${escapeHtml(s.region)}</td>${visitCells(s.visits)}<td>${s.latest===null?'—':date.format(s.latest)}</td><td class="entries">${[...s.pages].sort().map(escapeHtml).join('、')}</td></tr>`).join('') || '<tr><td colspan="8">本周期暂无带 IP 的访问记录</td></tr>'}
    </tbody></table></div>`;
}
function render(data) {
  const connected = data.periods[0].games.filter(g=>g.stats).length;
  const visitHeaders = '<th>总访问</th><th>外部访问</th><th>开发者</th><th>未分类</th>';
  function visitCells(counts) {
    return [counts.total,counts.external,counts.developer,counts.unknown]
      .map(n=>`<td>${data.hasVisits ? n : '—'}</td>`).join('');
  }
  function periodPanel(p) {
    const days = data.daily.slice(-p.days);
    const max = Math.max(1,...days.map(d=>d.visits.total));
    const rows = [...p.games].sort((a,b)=>(b.stats?.matches ?? -1)-(a.stats?.matches ?? -1) || b.visits.external-a.visits.external || b.visits.total-a.visits.total);
    return `<section id="p${p.days}"><h2>近 ${p.days} 天</h2>
      <p>${data.hasVisits ? `全站外部访问 <strong>${p.visits.external}</strong> 次　开发者 ${p.visits.developer} 次　未分类 ${p.visits.unknown} 次　合计 ${p.visits.total} 次` : '访问库未接入'}</p>
      <p>外部访问按未标记浏览器的入口请求次数统计。同一个人可以访问多次。旧日志归入未分类。对局列包含所有已采集的对局。</p>
      ${hourlyPanel(p,connected,data.hasVisits)}
      ${sourcePanel(p,data.hasGeo,visitCells,visitHeaders)}
      <h3>每日访问与开局</h3><div class="scroll"><table>
      <thead><tr><th>北京时间</th>${visitHeaders}<th>访问趋势</th><th>开局</th></tr></thead><tbody>
      ${days.map(d=>`<tr><td>${d.day}</td>${visitCells(d.visits)}<td><meter min="0" max="${max}" value="${d.visits.total}" aria-label="页面访问"></meter></td><td>${connected ? d.starts : '—'}</td></tr>`).join('')}</tbody></table></div>
      <h3>主站各入口访问</h3><div class="scroll"><table><thead><tr><th>入口</th>${visitHeaders}</tr></thead><tbody>
      ${Object.entries(pageNames).map(([key,name])=>`<tr><th>${name}</th>${visitCells(p.pages[key] || visitCounts())}</tr>`).join('')}</tbody></table></div>
      <h3>桌游表现</h3><div class="scroll"><table><thead><tr><th>桌游</th>${visitHeaders}${['成功开局桌 / 开桌','开局数','参与人次','正常完局','中断','过期','进行中','同桌再玩 / 已完局桌'].map(h=>'<th>'+h+'</th>').join('')}</tr></thead><tbody>
      ${rows.map(({name,visits,stats:s})=>`<tr><th>${name}</th>${visitCells(visits)}${s ?
        [fraction(s.opened,s.rooms)+(s.rooms?'':' (0 桌)'),s.matches,s.seats,s.completed,s.interrupted,s.expired,s.ongoing,fraction(s.replay,s.eligible)].map(x=>'<td>'+x+'</td>').join('')
        : '<td colspan="8">尚未接入对局数据</td>'}</tr>`).join('')}</tbody></table></div></section>`;
  }
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>桌游运营统计</title><style>
    *{box-sizing:border-box}body{font:16px/1.5 system-ui,sans-serif;color:#23352e;background:#faf9f5;max-width:78rem;margin:auto;padding:clamp(1rem,3vw,3rem)}
    h1,h2,h3{line-height:1.25}h3{margin-top:2rem}p{color:#42574e}.scroll{overflow-x:auto}table{border-collapse:collapse;background:white;font-variant-numeric:tabular-nums}td,th{padding:.45rem .8rem;border-bottom:1px solid #dde4dd;white-space:nowrap;text-align:right}th:first-child,td:first-child{text-align:left}meter{width:clamp(4rem,20vw,14rem)}label{cursor:pointer;padding:.5em}section{display:none}#week:checked~#p7,#month:checked~#p30{display:block}
    .hours{display:grid;grid-template-columns:repeat(auto-fit,minmax(8rem,1fr));gap:.55rem;margin-top:.65rem}
    .hour{padding:.5rem .65rem;background:white;border:1px solid #d8e3dc;border-radius:.6rem;font-variant-numeric:tabular-nums}
    .hour strong{font-size:.88rem}.series{position:relative;text-align:right;line-height:1.25;font-size:.85rem}.series b{position:relative;padding:0 .2em;background:#fffd}
    .series i{position:absolute;left:0;top:40%;height:.36rem;border-radius:.3rem;background:#379475}.series.start i{background:#9a6523}
    .legend{display:inline-block;font-size:.9rem}.legend span:before{content:'';display:inline-block;width:.7em;height:.7em;border-radius:50%;margin-right:.3em;background:#379475}.legend span:last-child:before{background:#9a6523}
    .hour-panel .all,.hour-panel input:checked~div .ext{display:none}.hour-panel input:checked~.hours .all{display:block}.hour-panel input:checked~.legend .all{display:inline}
    .source-list{max-height:26rem;overflow:auto}.source-list thead th{position:sticky;top:0;background:#edf2ed}.entries{white-space:normal;text-align:left;min-width:9em}
    </style><main><h1>桌游运营统计</h1><p>更新于 ${new Date(data.generatedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})}（北京时间） · 对局数据 ${connected}/${games.length} 款${data.hasVisits?'':' · 访问库未接入'}</p>
    <input id="week" name="period" type="radio" checked><label for="week">近 7 天</label>
    <input id="month" name="period" type="radio"><label for="month">近 30 天</label>
    ${data.periods.map(periodPanel).join('')}
    <p>开局与结局按开局日归属。开桌率和再玩率按建桌日归属，随对局进展更新。仅统计已采集的数据，启用前及日志缺失期间的实际流量未知。</p></main></html>`;
}
function writeReport(visitsFile, output) {
  if (!visitsFile || !output || !/\.html$/i.test(output) || path.resolve(visitsFile)===path.resolve(output))
    throw new Error('用法：node scripts/analytics-report.cjs 访问库 私有目录/report.html');
  const html = render(collect(visitsFile));
  const tmp = output+'.'+randomUUID()+'.tmp';
  try { fs.writeFileSync(tmp,html,{mode:0o600,flag:'wx'}); fs.renameSync(tmp,output); }
  finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}
module.exports = {collect,render,gameTotals,writeReport};
if (require.main === module) {
  try { writeReport(process.argv[2],process.argv[3]); }
  catch (error) { console.error(error.message); process.exitCode=1; }
}
