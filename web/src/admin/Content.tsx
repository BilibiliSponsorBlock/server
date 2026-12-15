import { useEffect, useState, type ReactNode } from 'react'
import { ChevronRight, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardDescription } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Item, ItemActions, ItemContent, ItemGroup } from '@/components/ui/item'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ConfirmDialog, Feedback, Loading, Pager, StatusBadge, type Confirmation } from './shared'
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
  render: (items: T[], save: Save, busy: boolean) => ReactNode
}

function ContentList<T>({ route, searchLabel, filters, options, render }: ListProps<T>) {
  const [draft, setDraft] = useState('')
  const [query, setQuery] = useState({ q: '', filter: '', page: 1, limit: '20' })
  const [data, setData] = useState<Page<T>>()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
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

  function search(q: string, filter: string, page = 1, limit = query.limit) {
    setNotice('')
    setQuery({ q: q.trim(), filter, page, limit })
  }

  const requestSave: Save = (label, target, body) => {
    if (busy) return
    setConfirmation({
      action: label,
      description: target,
      destructive: body.field === 'vip' ? body.enabled === false : body.enabled === true,
      confirm: () => void save(label, body),
    })
  }

  async function save(label: string, body: Record<string, unknown>) {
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

  const pager = data && <Pager page={data.page} hasMore={data.hasMore} busy={busy}
    onPage={page => search(query.q, query.filter, page)}>
    第 {data.page} 页 · {data.items.length} 条
  </Pager>

  return <div className="space-y-3">
    <ConfirmDialog request={confirmation} close={() => setConfirmation(null)} />
    <Card className="space-y-3 p-4" aria-label="搜索与筛选">
      <form role="search" className="flex flex-wrap gap-2" onSubmit={event => {
        event.preventDefault()
        search(draft, query.filter)
      }}>
        <Input type="search" maxLength={128} aria-label={searchLabel} placeholder={searchLabel}
          className="basis-full sm:flex-1 sm:basis-56" value={draft} disabled={saving}
          onChange={event => setDraft(event.target.value)} />
        <Select value={query.filter || 'all'} disabled={saving} onValueChange={value => search(draft, value === 'all' ? '' : value)}>
          <SelectTrigger aria-label="筛选状态" className="flex-1 sm:flex-none"><SelectValue /></SelectTrigger>
          <SelectContent>
            {Object.entries(filters).map(([key, label]) => <SelectItem key={key} value={key || 'all'}>{label}</SelectItem>)}
          </SelectContent>
        </Select>
        {route === 'videos' && <Select value={query.limit} disabled={busy} onValueChange={value => search(query.q, query.filter, 1, value)}>
          <SelectTrigger aria-label="每页条数" className="flex-1 sm:flex-none"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="20">20 条 / 页</SelectItem>
            <SelectItem value="50">50 条 / 页</SelectItem>
          </SelectContent>
        </Select>}
        <div className="flex basis-full gap-2 min-[520px]:basis-auto">
          <Button className="flex-1" disabled={saving} type="submit"><Search aria-hidden />搜索</Button>
          <Button variant="outline" type="button" disabled={saving} onClick={() => { setDraft(''); search('', '') }}>重置</Button>
        </div>
      </form>
      {options}
    </Card>
    {error && <Feedback kind="error">{error} <Button size="sm" variant="outline" disabled={busy}
      onClick={() => search(query.q, query.filter, query.page)}>重新加载</Button></Feedback>}
    {notice && <Feedback kind="success">{notice}</Feedback>}
    {busy && <Loading>{saving ? '正在保存…' : '正在加载…'}</Loading>}
    {data && <Card key={JSON.stringify(query)} className="@container overflow-hidden" aria-label="搜索结果" aria-busy={busy}>
      {data.items.length === 0 ? <CardDescription className="p-10 text-center">没有符合条件的记录</CardDescription> : <>
        {route === 'users' && pager}
        {render(data.items, requestSave, busy)}
        {(route === 'videos' || data.items.length > 5) && pager}
      </>}
    </Card>}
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
  const seconds = (n: number) => Number(n.toFixed(3))
  if (s.actionType === 'poi') return `${seconds(s.startTime)} 秒`
  return `${seconds(s.startTime)}–${seconds(s.endTime)} 秒`
}

function submitted(at: number) {
  return new Date(at).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
}

function VideoRow({ segment: s, mirror, save, busy }: {
  segment: Segment; mirror: boolean; save: Save; busy: boolean
}) {
  const [open, setOpen] = useState(false)
  const target = `${s.videoID} · ${range(s)}\nUUID ${s.UUID}`
  const category = `${categories[s.category] ?? s.category} · ${actions[s.actionType] ?? s.actionType}`
  const controls = !mirror && <div className="flex flex-wrap gap-1">
    <Button size="sm" variant="outline" className={s.hidden ? 'h-8 px-2' : 'h-8 px-2 text-destructive hover:text-destructive'} disabled={busy}
      onClick={() => save(s.hidden ? '恢复片段' : '隐藏片段', target, { UUID: s.UUID, field: 'hidden', enabled: !s.hidden })}>
      {s.hidden ? '恢复' : '隐藏'}
    </Button>
    <Button size="sm" variant="outline" className="h-8 px-2" disabled={busy}
      onClick={() => save(s.locked ? '解锁片段' : '锁定片段', target, { UUID: s.UUID, field: 'locked', enabled: !s.locked })}>
      {s.locked ? '解锁' : '锁定'}
    </Button>
  </div>
  return <>
    <TableRow className={open ? 'bg-muted/60' : undefined}>
      <TableCell>
        <Button variant="ghost" size="sm" className="h-8 w-full min-w-0 justify-start gap-1 px-0 text-[13px] [&[aria-expanded=true]>svg]:rotate-90" aria-expanded={open} onClick={() => setOpen(!open)}
          title={s.title ? `${s.title} · ${s.videoID}` : s.videoID} aria-label={`${open ? '收起' : '展开'}片段详情：${s.title || s.videoID} ${range(s)}`}>
          <ChevronRight size={15} aria-hidden="true" />
          <span className="truncate">{s.title || s.videoID}</span>
          {s.part && s.part > 1 ? <small>P{s.part}</small> : null}
        </Button>
      </TableCell>
      <TableCell>{range(s)}</TableCell>
      <TableCell className="secondary-col">{category}</TableCell>
      <TableCell className="secondary-col text-right">{s.votes}</TableCell>
      {!mirror && <TableCell className="secondary-col text-right">{s.views?.toLocaleString('zh-CN')}</TableCell>}
      <TableCell><div className="flex flex-wrap gap-1">
        {s.locked && <StatusBadge tone="warn">已锁定</StatusBadge>}
        {s.hidden && <StatusBadge tone="bad">手动隐藏</StatusBadge>}
        {s.shadowHidden && <StatusBadge tone="bad">影子隐藏</StatusBadge>}
        {s.votes <= -2 && <StatusBadge tone="bad">低票</StatusBadge>}
        {!s.hidden && !s.shadowHidden && s.votes > -2 && <StatusBadge tone="good">可见</StatusBadge>}
      </div></TableCell>
      {!mirror && <TableCell className="secondary-col">{controls}</TableCell>}
    </TableRow>
    {open && <TableRow className="segment-details bg-muted/50"><TableCell colSpan={mirror ? 5 : 7}>
      <strong>{s.title || s.videoID}</strong>
      <div>{s.videoID}{s.part ? ` · P${s.part}` : ''}{s.cid && ` · CID ${s.cid}`}</div>
      <div className="compact-only">{category} · 得票 {s.votes}{!mirror && ` · 观看 ${s.views}`}</div>
      <div>片段 UUID　<span className="font-mono">{s.UUID}</span></div>
      {!mirror && <>
        <div>公开用户 ID　<span className="font-mono">{s.userID}</span></div>
        {s.timeSubmitted != null && <div>投稿时间　{submitted(s.timeSubmitted)}</div>}
        <div className="compact-only">{controls}</div>
      </>}
    </TableCell></TableRow>}
  </>
}

export function Videos({ mirror }: { mirror: boolean }) {
  const filters: Record<string, string> = { '': '全部片段', locked: '已锁定' }
  if (!mirror) filters.hidden = '已隐藏或低票'
  return <ContentList<Segment> route="videos" searchLabel="视频 ID、片段 UUID 或标题"
    filters={filters}
    options={<CardDescription className="text-xs">{mirror ? '镜像站只读，仅显示公开片段。' : '最新投稿在前。'}点击视频标题展开详情{!mirror && '和管理操作'}。</CardDescription>}
    render={(items, save, busy) => <div className="segment-scroll">
      <Table aria-label="视频片段" className="table-fixed text-[13px] tabular-nums">
        <TableHeader className="sticky top-0 z-10 bg-muted"><TableRow>
          <TableHead scope="col">视频</TableHead><TableHead scope="col">时间段</TableHead>
          <TableHead scope="col" className="secondary-col">分类 · 动作</TableHead>
          <TableHead scope="col" className="secondary-col text-right">得票</TableHead>
          {!mirror && <TableHead scope="col" className="secondary-col text-right">观看</TableHead>}
          <TableHead scope="col" className="w-[140px]">状态</TableHead>
          {!mirror && <TableHead scope="col" className="secondary-col w-[122px]">操作</TableHead>}
        </TableRow></TableHeader>
        <TableBody>{items.map(s => <VideoRow key={s.UUID} segment={s} mirror={mirror} save={save} busy={busy} />)}</TableBody>
      </Table>
    </div>} />
}

export function Users() {
  const [includeExisting, setIncludeExisting] = useState(true)
  return <ContentList<User> route="users" searchLabel="完整公开用户 ID 或用户名关键词"
    filters={{ '': '全部用户', vip: 'VIP 用户', shadowBanned: '已影子封禁' }}
    options={<div className="flex flex-wrap items-center gap-2">
      <Checkbox id="include-existing" checked={includeExisting} onCheckedChange={checked => setIncludeExisting(checked === true)} />
      <Label htmlFor="include-existing">影子封禁或解封时同步历史投稿</Label>
      <CardDescription className="text-xs">仅处理已启用且未锁定的分类，单次最多 500 条。</CardDescription>
    </div>}
    render={(items, save, busy) => <ItemGroup className="border-y">{items.map(u => {
      const target = `${u.userName || '未设置用户名'}\n公开用户 ID ${u.userID}`
      const scope = includeExisting ? '同步处理符合条件的历史投稿。' : '保留历史投稿当前状态。'
      const banLabel = u.shadowBanned ? '解除影子封禁' : '影子封禁'
      return <Item className="grid gap-3 px-5 @3xl:grid-cols-[minmax(0,1fr)_auto_auto]" key={u.userID}>
        <ItemContent>
          <div className="flex flex-wrap items-center gap-2">
            <strong>{u.userName || '未设置用户名'}</strong>
            {u.vip && <StatusBadge tone="good">VIP</StatusBadge>}
            {u.shadowBanned && <StatusBadge tone="bad">已影子封禁</StatusBadge>}
          </div>
          <div className="font-mono text-xs text-muted-foreground">{u.userID}</div>
        </ItemContent>
        <ItemContent>
          <strong>{u.submissions.toLocaleString('zh-CN')} 条投稿</strong>
          <div className="text-xs text-muted-foreground">{u.lastSubmission ? `最近投稿 ${submitted(u.lastSubmission)}` : '暂无投稿记录'}</div>
        </ItemContent>
        <ItemActions>
          <Button size="sm" variant="outline" className="h-8 px-2" disabled={busy}
            onClick={() => save(u.vip ? '取消 VIP' : '授予 VIP', target, { userID: u.userID, field: 'vip', enabled: !u.vip })}>
            {u.vip ? '取消 VIP' : '授予 VIP'}
          </Button>
          <Button size="sm" variant={u.shadowBanned ? 'outline' : 'destructive'} className="h-8" disabled={busy}
            onClick={() => save(banLabel, `${target}\n${scope}`, { userID: u.userID, field: 'shadowBanned', enabled: !u.shadowBanned, includeExisting })}>
            {banLabel}
          </Button>
        </ItemActions>
      </Item>
    })}</ItemGroup>} />
}
