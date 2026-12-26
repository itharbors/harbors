import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAgentUsage } from '../../state-agents/index.js'
import { useI18n } from '../../design-system/index.js'

const DAY = 86400000
const empty = () => ({ input: 0, output: 0, cache: 0, turns: 0, unknown: 0, total: 0, cachedTurns: 0 })
type Counts = ReturnType<typeof empty>
type Metric = 'total' | 'input' | 'output' | 'cache' | 'turns'
function add(to: Counts, from: Counts) {
  for (const key of Object.keys(from) as (keyof Counts)[]) to[key] += from[key]
}

export function UsageStats({ host, names, kind, onSelect, utc, setUtc }: {
  utc: boolean; setUtc: (value: boolean) => void
  host: string; names: ReadonlyMap<string, string>; kind?: string; onSelect: (id: string) => void
}) {
  const { locale } = useI18n()
  const zh = locale === 'zh'
  const [period, setPeriod] = useState('year')
  const [metric, setMetric] = useState<Metric>('total')
  const [selected, select] = useState<number>()
  const scroller = useRef<HTMLDivElement>(null)
  const now = new Date()
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  // UTC here encodes a calendar label only, not the real time of local midnight.
  const today = utc ? Math.floor(now.getTime() / DAY) * DAY
    : Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const year = new Date(today).getUTCFullYear()
  const start = period === 'year' ? today - 364 * DAY : Date.UTC(Number(period), 0, 1)
  const end = period === 'year' ? today : Math.min(today, Date.UTC(Number(period) + 1, 0, 1) - DAY)
  const offset = new Date(start).getUTCDay()
  const length = (end - start) / DAY + 1
  const bounds = useMemo(() => {
    if (utc || zone === 'UTC') return undefined
    const first = new Date(start)
    return Array.from({ length: length + 1 }, (_, i) =>
      new Date(first.getUTCFullYear(), first.getUTCMonth(), first.getUTCDate() + i).getTime())
  }, [start, length, zone, utc])
  const snapshot = useAgentUsage(host, start / DAY, length, bounds, kind)
  const data = snapshot?.data
  const { days, totals, agents } = useMemo(() => {
    const byAgent = new Map<string | null, Counts>()
    const totals = empty()
    const days = Array.from({length: (end-start)/DAY + 1}, (_, i) => ({ date: start+i*DAY, ...empty() }))
    for (const row of data?.rows ?? []) {
      const day = days[row.day - start / DAY]
      if (!day) continue
      const input = row.input ?? 0
      const output = row.output ?? 0
      const counts = { input, output, total: input + output, cache: row.cache ?? 0,
        turns: row.turns, unknown: row.unknown, cachedTurns: row.cache === null ? 0 : row.turns }
      const agent = byAgent.get(row.agentKind) ?? empty()
      add(agent, counts)
      byAgent.set(row.agentKind, agent)
      add(day, counts)
      add(totals, counts)
    }
    return { days, totals, agents: Array.from(byAgent, ([id, counts]) => ({ id, counts })) }
  }, [data, start, end])
  useLayoutEffect(() => {
    const el = scroller.current
    if (el) el.scrollLeft = el.scrollWidth
    select(undefined)
  }, [period, !!data, utc, zone])
  const metrics = { total: zh ? '总 Token' : 'Total tokens', input: zh ? '输入' : 'Input',
    output: zh ? '输出' : 'Output', cache: zh ? '缓存读取' : 'Cache reads', turns: zh ? '对话轮次' : 'Turns' }
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
  const missing = (row: Counts, key: Metric) => key !== 'turns' && row.turns > 0 &&
    (key === 'cache' ? !row.cachedTurns : row.unknown === row.turns)
  const max = Math.max(1, ...days.map(day => day[metric]))
  const weeks = Math.ceil((days.length + offset) / 7)
  const day = selected === undefined ? undefined : days[selected]
  const info = (row: typeof days[number]) => new Date(row.date).toISOString().slice(0, 10) + ' · ' +
    (['input','output','cache','turns'] as const).map(key => metrics[key] + ' ' + (missing(row, key) ? '—' : row[key].toLocaleString())).join(' · ')
  const stats = [
    [metrics.total, missing(totals, 'total') ? null : totals.total],
    [kind ? (zh ? '活跃会话' : 'Active sessions') : (zh ? '新建会话' : 'New sessions'), data?.sessions],
    [metrics.turns, totals.turns], [zh ? '活跃天数' : 'Active days', days.filter(d => d.turns).length]
  ] as const
  return <section className="hb-usage">
    <header><h3>{zh ? '使用统计' : 'Usage'}</h3>
      {zone !== 'UTC' && <v-select className="hb-select hb-usage__zone" aria-label={zh ? '统计时区' : 'Time zone'}
        value={utc ? 'utc' : 'local'} options={[{value: 'local', label: zone}, {value: 'utc', label: 'UTC'}]}
        onchange={e => setUtc(e.detail.value === 'utc')} />}
      <v-select className="hb-select" aria-label={zh ? '统计周期' : 'Period'} value={period}
        options={[{ value: 'year', label: zh ? '过去一年' : 'Past year' }, ...[year, year-1, year-2].map(y => ({ value: String(y), label: String(y) }))]}
        onchange={e => setPeriod(e.detail.value)} />
    </header>
    {!data ? <p role="status">{!snapshot?.error ? (zh ? '正在读取用量…' : 'Loading usage…')
      : snapshot.error === 'UNAUTHORIZED' ? (zh ? '没有权限查看此主机用量。' : 'Usage access denied.')
      : (zh ? '暂时无法读取统计，请检查主机连接及服务版本。' : 'Usage unavailable. Check host connection and version.')}</p> : <>
    {data.backfilling && <p role="status">{zh ? '正在回填历史，统计将自动更新。' : 'Backfilling history…'}</p>}
    {data.deferredSessions > 0 && <p>{zh ? '部分会话尚未完成回填。' : 'Some sessions could not be processed.'}</p>}
    <div className="hb-usage__stats">{stats.map(([label, value]) => <div key={label}>
      <span>{label}</span><strong title={value?.toLocaleString()}>{value == null ? '—' : compact.format(value)}</strong>
    </div>)}</div>
    {!totals.turns && !data.backfilling && <p>{zh ? '此期间没有已结束的回合。' : 'No finished turns in this period.'}</p>}
    {totals.unknown > 0 && <p>{zh ? `有 ${totals.unknown} 个回合未完整上报 Token，合计仅含已上报用量。` : `${totals.unknown} turns with incomplete token reports. Totals include reported usage only.`}</p>}
    <div className="hb-usage__chart">
      <header><b>{zh ? '每日用量' : 'Daily usage'}</b>
        <v-select className="hb-select" aria-label={zh ? '统计指标' : 'Metric'} value={metric}
          options={Object.entries(metrics).map(([value,label]) => ({ value, label }))}
          onchange={e => setMetric(e.detail.value as Metric)} />
      </header>
      <div className="hb-usage__scroll" ref={scroller}>
        <div className="hb-usage__grid" style={{gridTemplateColumns: '32px repeat(' + Math.max(weeks, 53) + ', minmax(8px,1fr))'}}>
          {(zh ? ['一','三','五'] : ['Mon','Wed','Fri']).map((label,i) =>
            <span key={label} style={{gridRow: i*2+3, gridColumn: 1}}>{label}</span>)}
          {days.map(({date},i) => {
            const d = new Date(date)
            if (d.getUTCDate() !== 1 || days.length-i < 15) return null
            return <span key={date} style={{gridRow: 1, gridColumn: (2+Math.floor((i+offset)/7))+' / span 3'}}>
              {zh ? (d.getUTCMonth()+1)+'月' : d.toLocaleString('en',{month:'short', timeZone:'UTC'})}
            </span>
          })}
          {days.map((row,i) => <button type="button" key={row.date} aria-label={info(row)}
            tabIndex={i === (selected ?? days.length-1) ? 0 : -1}
            className="hb-usage__day" data-level={Math.ceil(4*Math.sqrt(row[metric]/max))}
            style={{ gridRow: 2+(i+offset)%7, gridColumn: 2+Math.floor((i+offset)/7) }}
            onPointerEnter={() => select(i)} onClick={() => select(i)} onFocus={() => select(i)}
            onKeyDown={e => {
              const delta = ({ArrowUp:-1,ArrowDown:1,ArrowLeft:-7,ArrowRight:7} as Record<string,number>)[e.key]
              if (!delta) return
              e.preventDefault()
              scroller.current?.querySelectorAll('button')[i+delta]?.focus()
            }} />)}
        </div>
      </div>
      <div className="hb-usage__legend">{utc ? 'UTC' : zone} · {metrics[metric]}<span>{zh ? '少' : 'Less'}</span>
        {[0,1,2,3,4].map(n => <i key={n} className="hb-usage__day" data-level={n} />)}{zh ? '多' : 'More'}
      </div>
      <div className="hb-usage__detail">{day ? info(day) : (zh ? '悬停或点按方格查看当日明细' : 'Hover or tap a day for details')}</div>
    </div>
    {!kind && agents.length > 0 && <div className="hb-usage__agents">
      <h3>{zh ? '按 Agent 分布' : 'By agent'} · {metrics[metric]}</h3>
      {[...agents].sort((a,b) => b.counts[metric]-a.counts[metric]).map(({id, counts}) => {
        const pct = totals[metric] ? 100*counts[metric]/totals[metric] : 0
        return <v-button type="button" key={JSON.stringify(id)} disabled={!id || !names.has(id)} onClick={() => { if (id && names.has(id)) onSelect(id) }}>
          <span>{id ? names.get(id) ?? id : (zh ? '未知 Agent' : 'Unknown agent')}</span><i><i style={{width:pct+'%'}} /></i>
          <b>{missing(counts, metric) ? '—' : compact.format(counts[metric])}</b><small>{!totals[metric] || missing(counts, metric) ? '—' : pct.toFixed(1)+'%'}</small>
        </v-button>
      })}
    </div>}
    </>}
  </section>
}
