import { useEffect, useState, type ReactNode } from 'react'
import { ChevronLeft, ChevronRight, Search } from 'lucide-react'
import { api } from './api'

type Segment = {
  UUID: string
  videoID: string
  cid: string
  title: string | null
  part: number | null
  startTime: number
  endTime: number
  category: string
  actionType: string
  votes: number
  locked: boolean
  hidden?: boolean
  shadowHidden?: boolean
  userID?: string
  timeSubmitted?: number
  views?: number
}

type User = {
  userID: string
  userName: string | null
  submissions: number
  lastSubmission: number | null
  vip: boolean
  shadowBanned: boolean
}

type Page<T> = { items: T[]; page: number; hasMore: boolean }
type Save = (label: string, target: string, body: Record<string, unknown>) => void

type ListProps<T> = {
  route: 'videos' | 'users'
  searchLabel: string
  filters: Record<string, string>
  options?: ReactNode
  itemKey: (item: T) => string
  render: (item: T, save: Save, busy: boolean) => ReactNode
}

function ContentList<T>({ route, searchLabel, filters, options, itemKey, render }: ListProps<T>) {
  const [draft, setDraft] = useState('')
  const [query, setQuery] = useState({ q: '', filter: '', page: 1 })
  const [data, setData] = useState<Page<T>>()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const busy = loading || saving

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const params = new URLSearchParams({ ...query, page: String(query.page) })
    setLoading(true)
    setError('')
    api<Page<T>>(`${route}?${params}`, undefined, signal).then(page => {
      if (signal.aborted) return
      if (!page.items.length && page.page > 1) {
        setQuery({ ...query, page: query.page - 1 })
        return
      }
      setData(page)
      setLoading(false)
    }).catch((err: Error) => {
      if (signal.aborted) return
      setData(undefined)
      setError(err.message)
      setLoading(false)
    })
    return () => controller.abort()
  }, [route, query])

  function search(q: string, filter: string, page = 1) {
    setNotice('')
    setQuery({ q: q.trim(), filter, page })
  }

  async function save(label: string, target: string, body: Record<string, unknown>) {
    if (busy || !window.confirm(`确认${label}？\n${target}`)) return
    setSaving(true)
    setNotice('')
    setError('')
    try {
      await api(route === 'videos' ? 'segment' : 'user', body)
      setNotice(`已${label}`)
      setQuery({ ...query })
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  function pagination(page: Page<T>) {
    return <nav className="pagination" aria-label="结果翻页">
      <button className="small" disabled={busy || page.page === 1}
        onClick={() => search(query.q, query.filter, page.page - 1)}>
        <ChevronLeft size={16} aria-hidden="true" />上一页
      </button>
      <span className="muted">第 {page.page} 页 · {page.items.length} 条</span>
      <button className="small" disabled={busy || !page.hasMore}
        onClick={() => search(query.q, query.filter, page.page + 1)}>
        下一页<ChevronRight size={16} aria-hidden="true" />
      </button>
    </nav>
  }

  return <div className="stack">
    <section className="panel stack" aria-label="搜索与筛选">
      <form role="search" className="toolbar" onSubmit={event => {
        event.preventDefault()
        search(draft, query.filter)
      }}>
        <input type="search" maxLength={128} aria-label={searchLabel} placeholder={searchLabel}
          style={{ flex: '1 1 16rem', minWidth: 0 }} value={draft} disabled={saving}
          onChange={event => setDraft(event.target.value)} />
        <select aria-label="筛选状态" value={query.filter} disabled={saving}
          onChange={event => search(draft, event.target.value)}>
          {Object.entries(filters).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        <button className="primary" disabled={saving} type="submit"><Search size={16} aria-hidden="true" />搜索</button>
        <button type="button" disabled={saving} onClick={() => { setDraft(''); search('', '') }}>重置</button>
      </form>
      {options}
    </section>
    {error && <div className="error" role="alert">{error} <button className="small" disabled={busy}
      onClick={() => search(query.q, query.filter, query.page)}>重新加载</button></div>}
    {notice && <div className="notice" role="status">{notice}</div>}
    {busy && <div className="muted" role="status">{saving ? '正在保存…' : '正在加载…'}</div>}
    {data && <section className="panel stack" aria-label="搜索结果" aria-busy={busy}>
      {data.items.length === 0 ? <div className="empty">没有符合条件的记录</div> : <>
        {pagination(data)}
        {data.items.map(item => <article key={itemKey(item)} style={{
          display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 16rem), 1fr))',
          alignItems: 'center', gap: '0.75rem 1.25rem', borderTop: '1px solid #899ba533',
          paddingTop: '1rem', overflowWrap: 'anywhere',
        }}>{render(item, save, busy)}</article>)}
        {data.items.length > 5 && pagination(data)}
      </>}
    </section>}
  </div>
}

const categories: Record<string, string> = {
  sponsor: '赞助广告', selfpromo: '自我推广', interaction: '互动提醒', intro: '片头',
  outro: '片尾', preview: '预告', music_offtopic: '非音乐部分', filler: '无关内容',
  poi_highlight: '精彩时刻', exclusive_access: '专属内容', padding: '空白片段', jumpscare: '惊吓内容',
  aigc_voiceover: 'AI 配音', aigc_script: 'AI 文案', aigc_video: 'AI 视频', aigc_overall: 'AI 生成',
}
const actions: Record<string, string> = { skip: '跳过', mute: '静音', poi: '定位', full: '整段标记' }

function range(s: Segment) {
  if (s.actionType === 'full') return '整个视频'
  const seconds = (n: number) => `${Number(n.toFixed(3))} 秒`
  if (s.actionType === 'poi') return seconds(s.startTime)
  return `${seconds(s.startTime)} – ${seconds(s.endTime)}`
}

function submitted(at: number) {
  return new Date(at).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
}

export function Videos({ mirror }: { mirror: boolean }) {
  const filters: Record<string, string> = { '': '全部片段', locked: '已锁定' }
  if (!mirror) filters.hidden = '已隐藏或低票'
  return <ContentList<Segment> route="videos" searchLabel="视频 ID、完整片段 UUID 或标题关键词"
    filters={filters} itemKey={s => s.UUID}
    options={<span className="muted">{mirror ? '镜像站只读，仅显示公开片段。' : '按投稿时间倒序排列。恢复手动隐藏后，影子隐藏或低票片段仍不会公开。'}</span>}
    render={(s, save, busy) => {
      const target = `${s.videoID} · ${range(s)}\nUUID ${s.UUID}`
      return <>
        <div>
          <strong>{s.title || s.videoID}</strong>
          <div className="muted mono">{s.title && s.videoID} {s.part ? `P${s.part}` : ''} {s.cid && `CID ${s.cid}`}</div>
          <details>
            <summary style={{ cursor: 'pointer' }}>片段 UUID{!mirror && ' 与投稿信息'}</summary>
            <div className="mono">{s.UUID}</div>
            {!mirror && <>
              <div>公开用户 ID <span className="mono">{s.userID}</span></div>
              {s.timeSubmitted != null && <div className="muted">{submitted(s.timeSubmitted)} 投稿</div>}
            </>}
          </details>
        </div>
        <div>
          <strong>{range(s)}</strong>
          <div>{categories[s.category] ?? s.category} · {actions[s.actionType] ?? s.actionType}</div>
          <div className="muted">得票 {s.votes}{!mirror && ` · 观看 ${s.views}`}</div>
          <div className="toolbar">
            {s.locked && <span className="badge warn">已锁定</span>}
            {s.hidden && <span className="badge bad">手动隐藏</span>}
            {s.shadowHidden && <span className="badge bad">影子隐藏</span>}
            {s.votes <= -2 && <span className="badge bad">低票</span>}
            {!s.hidden && !s.shadowHidden && s.votes > -2 && <span className="badge good">可见</span>}
          </div>
        </div>
        {!mirror && <div className="toolbar">
          <button className={s.hidden ? 'small' : 'small danger'} disabled={busy}
            onClick={() => save(s.hidden ? '恢复片段' : '隐藏片段', target, { UUID: s.UUID, field: 'hidden', enabled: !s.hidden })}>
            {s.hidden ? '恢复片段' : '隐藏片段'}
          </button>
          <button className="small" disabled={busy}
            onClick={() => save(s.locked ? '解锁片段' : '锁定片段', target, { UUID: s.UUID, field: 'locked', enabled: !s.locked })}>
            {s.locked ? '解锁' : '锁定'}
          </button>
        </div>}
      </>
    }} />
}

export function Users() {
  const [includeExisting, setIncludeExisting] = useState(true)
  return <ContentList<User> route="users" searchLabel="完整公开用户 ID 或用户名关键词"
    filters={{ '': '全部用户', vip: 'VIP 用户', shadowBanned: '已影子封禁' }} itemKey={u => u.userID}
    options={<label className="toolbar">
      <input type="checkbox" style={{ width: 'auto' }} checked={includeExisting}
        onChange={event => setIncludeExisting(event.target.checked)} />
      影子封禁或解封时同步历史投稿
      <span className="muted">仅处理已启用且未锁定的分类，单次最多 500 条。</span>
    </label>}
    render={(u, save, busy) => {
      const target = `${u.userName || '未设置用户名'}\n公开用户 ID ${u.userID}`
      const scope = includeExisting ? '同步处理符合条件的历史投稿。' : '保留历史投稿当前状态。'
      const banLabel = u.shadowBanned ? '解除影子封禁' : '影子封禁'
      return <>
        <div>
          <div className="toolbar">
            <strong>{u.userName || '未设置用户名'}</strong>
            {u.vip && <span className="badge good">VIP</span>}
            {u.shadowBanned && <span className="badge bad">已影子封禁</span>}
          </div>
          <div className="muted mono">{u.userID}</div>
        </div>
        <div>
          <strong>{u.submissions.toLocaleString('zh-CN')} 条投稿</strong>
          <div className="muted">{u.lastSubmission ? `最近投稿 ${submitted(u.lastSubmission)}` : '暂无投稿记录'}</div>
        </div>
        <div className="toolbar">
          <button className="small" disabled={busy}
            onClick={() => save(u.vip ? '取消 VIP' : '授予 VIP', target, { userID: u.userID, field: 'vip', enabled: !u.vip })}>
            {u.vip ? '取消 VIP' : '授予 VIP'}
          </button>
          <button className={u.shadowBanned ? 'small' : 'small danger'} disabled={busy}
            onClick={() => save(banLabel, `${target}\n${scope}`, { userID: u.userID, field: 'shadowBanned', enabled: !u.shadowBanned, includeExisting })}>
            {banLabel}
          </button>
        </div>
      </>
    }} />
}
