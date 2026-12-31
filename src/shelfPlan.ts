/**
 * [INPUT]: 书籍摘要、微信读书编号和 shelf_lists 的增量回执。
 * [OUTPUT]: 书单、排序、筛选、多选、版本关联和条件撤销。
 * [POS]: 两端共用同一份书架规则。界面只保存本次选择。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { signal, computed } from 'nsh'
export const planValues = signal<Record<string, string>>({})
export type Volume = {
  key: string
  id: string
  title: string
  author: string
  info: string
  added: number
  wx?: boolean
  cloud?: boolean
  done?: boolean
  image?: string
}
type Values = Record<string, string>
export type Receipt = { values: Values; undo: Values; rev: string; keys?: Record<string, { hash: string; added: number }> }
export type Mode =
  | 'home'
  | 'want'
  | 'lists'
  | 'members'
  | 'pick'
  | 'add'
  | 'assign'
  | 'name'
  | 'action'
  | 'local'
  | 'authors'
  | 'delete'
  | 'wx'
  | 'search'
export const privateKey = (id: string) => 'wr-' + encodeURIComponent(id)
export const localKey = (id: string, hash?: string) =>
  hash && /^[a-f0-9]{64}$/.test(hash) ? hash : 'local-' + encodeURIComponent(id)
export const newList = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12)
export const listIds = (v: Values) =>
  Object.keys(v)
    .filter((k) => k.startsWith('list:') && v[k])
    .map((k) => k.slice(5))
export const has = (v: Values, id: string, k: string) => !!v['in:' + id + ':' + k]
export const norm = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[\s《》]/g, '')
export const baseTitle = (s: string) => norm(s.split(/[（(：:—]/)[0])
export function groups(v: Values) {
  const counts = new Map<string, Set<string>>(),
    filed = new Set<string>()
  for (const id of listIds(v)) counts.set(id, new Set())
  for (const key of Object.keys(v)) {
    if (!key.startsWith('in:') || !v[key]) continue
    const [, id, book] = key.split(':')
    if (counts.has(id)) {
      counts.get(id)!.add(book)
      filed.add(book)
    }
  }
  return { counts, filed }
}
export function organize(rpc: (body: Record<string, unknown>) => Promise<Receipt>, catalog: (r: Receipt) => Volume[]) {
  const data = signal<Receipt>({ values: {}, undo: {}, rev: '' })
  const v = () => data().values
  const all = computed(() => catalog(data()))
  const index = computed(() => new Map(all().map((b) => [b.key, b])))
  const group = computed(() => groups(v()))
  const lists = computed(() => listIds(v()))
  const mode = signal<Mode>('home'),
    target = signal(''),
    focus = signal(''),
    query = signal(''),
    draft = signal('')
  const selected = signal<string[]>([]),
    choices = signal<string[]>([]),
    free = signal(false),
    author = signal(''),
    batch = signal('')
  const error = signal(''),
    busy = signal(false),
    undo = signal<Receipt | null>(null)
  const current = computed(() => index().get(focus()))
  const rank = (key: string) => Math.abs(Number(v()['want:' + key]) || 0)
  const wanted = computed(() =>
    all()
      .filter((b) => v()['want:' + b.key])
      .sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key)),
  )
  function unique(rows: Volume[]) {
    const keys = new Set(rows.map((b) => b.key))
    return rows.filter((b) => !b.wx || !keys.has(v()['link:' + b.key]))
  }
  function linked(b: Volume) {
    return index().get(v()['link:' + b.key])
  }
  function members(id: string) {
    const keys = group().counts.get(id)
    return unique(
      Array.from(keys || [])
        .map((k) => index().get(k))
        .filter((b): b is Volume => !!b),
    )
  }
  let chain = Promise.resolve(),
    timer: ReturnType<typeof setTimeout> | undefined
  function load() {
    chain = chain.then(async () => {
      try {
        const r = await rpc({})
        if (!r?.values) return
        data.set(r)
        planValues.set(r.values)
      } catch (e) {
        error.set(String(e))
      }
    })
    return chain
  }
  async function save(changes: Values, only?: string) {
    if (busy() || !Object.keys(changes).length) return false
    busy.set(true)
    error.set('')
    let ok = false
    chain = chain.then(async () => {
      try {
        const r = await rpc({ changes, only })
        if (!r?.values) throw new Error('shelfLists')
        data.set(r)
        planValues.set(r.values)
        ok = true
        if (timer) clearTimeout(timer)
        undo.set(!only && Object.keys(r.undo).length ? r : null)
        timer = setTimeout(() => undo.set(null), 6500)
      } catch (e) {
        error.set(String(e))
      } finally {
        busy.set(false)
      }
    })
    await chain
    return ok
  }
  async function restore() {
    const r = undo()
    if (!r || !(await save(r.undo, r.rev))) return
    if (mode() === 'members' && !v()['list:' + target()]) show('lists')
  }
  // 负序号表示已读后再次加入。只在重新开始阅读时解除该标记。
  async function settle() {
    const changes: Values = {}
    for (const b of wanted()) {
      const key = 'want:' + b.key,
        order = Number(v()[key])
      const local = linked(b)
      if (order > 0 && (b.done || local?.done)) changes[key] = ''
      if (order < 0 && b.done === false && !local?.done && !b.cloud) changes[key] = String(-order)
    }
    if (Object.keys(changes).length) await save(changes)
  }
  const previous = signal<Mode>('home')
  const priorQuery = signal('')
  const priorAuthor = signal('')
  function show(next: Mode) {
    if (next === 'home' || next === 'lists' || next === 'want' || next === 'wx') {
      selected.set([])
      choices.set([])
    }
    query.set('')
    free.set(false)
    author.set('')
    batch.set('')
    error.set('')
    mode.set(next)
  }
  function select(b: Volume) {
    if (mode() !== 'action') {
      previous.set(mode())
      priorQuery.set(query())
      priorAuthor.set(author())
    }
    focus.set(b.key)
    show('action')
  }
  function closeDetail() {
    show(previous())
    query.set(priorQuery())
    author.set(priorAuthor())
  }
  function assign(keys: string[]) {
    selected.set(keys)
    choices.set([])
    show('assign')
  }
  function pick(list = '') {
    target.set(list)
    selected.set([])
    show(list ? 'add' : 'pick')
  }
  function newName(id = '') {
    target.set(id)
    draft.set(v()['list:' + id] || '')
    show('name')
  }
  async function name() {
    const title = draft().trim(),
      id = target() || newList()
    if (!title || title.length > 100) return
    if (await save({ ['list:' + id]: title })) {
      target.set(id)
      if (selected().length) {
        choices.set([...choices(), id])
        show('assign')
      } else show('members')
    }
  }
  async function add(ids: string[], books: string[]) {
    const changes: Values = {}
    for (const id of ids) for (const key of books) if (!has(v(), id, key)) changes['in:' + id + ':' + key] = '1'
    if (!Object.keys(changes).length || (await save(changes))) {
      target.set(ids[0])
      selected.set([])
      show('members')
    }
  }
  async function remove(id: string, key: string) {
    const changes: Values = { ['in:' + id + ':' + key]: '' }
    for (const b of all()) if (b.wx && v()['link:' + b.key] === key && has(v(), id, b.key)) changes['in:' + id + ':' + b.key] = ''
    await save(changes)
  }
  function queue(keys: string[], remove = false) {
    const changes: Values = {}
    let n = Math.max(Date.now(), rank(wanted().at(-1)?.key || ''))
    for (const k of keys) {
      const book = index().get(k)
      if (remove || !v()['want:' + k])
        changes['want:' + k] = remove ? '' : String(++n * (book && (book.done || linked(book)?.done) ? -1 : 1))
    }
    if (remove) {
      const removed = new Set(keys)
      for (const b of wanted()) if (b.wx && removed.has(v()['link:' + b.key])) changes['want:' + b.key] = ''
    }
    if (!Object.keys(changes).length) return Promise.resolve(true)
    return save(changes)
  }
  function move(key: string, delta: number) {
    const rows = unique(wanted()),
      i = rows.findIndex((b) => b.key === key),
      other = rows[i + delta]
    if (!other || i < 0) return
    const a = 'want:' + key,
      b = 'want:' + other.key
    const next = rank(other.key),
      prev = rank(key)
    return save({
      [a]: String(next * Math.sign(Number(v()[a]))),
      [b]: String((next === prev ? prev - delta : prev) * Math.sign(Number(v()[b]))),
    })
  }
  async function bind(wr: string, local: string) {
    if (!wr.startsWith('wr-') || local.startsWith('wr-')) return false
    const changes: Values = { ['link:' + wr]: local }
    if (local)
      for (const k of Object.keys(v())) if (k.startsWith('link:') && v()[k] === local && k !== 'link:' + wr) changes[k] = ''
    return save(changes)
  }
  function day(b: Volume) {
    if (!(b.added > 0)) return ''
    const date = new Date(b.added < 1e11 ? b.added * 1000 : b.added)
    if (!Number.isFinite(date.getTime())) return ''
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
  }
  const newestBatch = computed(() =>
    Object.keys(v()).reduce((n, k) => (k.startsWith('batch:') ? Math.max(n, Number(v()[k]) || 0) : n), 0),
  )
  const matches = (b: Volume, q: string) => !q || norm(b.title + ' ' + b.author + ' ' + b.info).includes(q)
  const related = computed(() => {
    const pairs = new Map<string, string>()
    for (const b of all()) {
      if (!b.wx) continue
      const target = linked(b)
      if (target) {
        pairs.set(target.key, b.key)
        pairs.set(b.key, target.key)
      }
    }
    return pairs
  })
  const results = computed(() => {
    const m = mode(),
      q = norm(query()),
      book = current()
    const base = m === 'want' ? unique(wanted()) : m === 'members' ? members(target()) : all()
    const rows = base.filter(
      (b) =>
        (m !== 'wx' || b.wx) &&
        (m !== 'authors' || !b.wx) &&
        (m !== 'local' || !b.wx) &&
        (!free() || (!group().filed.has(b.key) && !group().filed.has(related().get(b.key) || ''))) &&
        (!author() || b.author === author()) &&
        (!batch() || (batch() === 'latest' ? Number(v()['batch:' + b.key]) === newestBatch() : day(b) === batch())) &&
        matches(b, q),
    )
    if (m === 'local' && book)
      rows.sort(
        (a, b) => Number(baseTitle(b.title) === baseTitle(book.title)) - Number(baseTitle(a.title) === baseTitle(book.title)),
      )
    return rows
  })
  const outside = computed(() => {
    const q = norm(query())
    if (!q || !['want', 'members', 'wx', 'authors'].includes(mode())) return []
    const seen = new Set(results().map((b) => b.key))
    return unique(all().filter((b) => !seen.has(b.key) && !seen.has(related().get(b.key) || '') && matches(b, q)))
  })
  const picked = computed(() => new Set(selected()))
  const locked = (b: Volume) => mode() === 'add' && (has(v(), target(), b.key) || has(v(), target(), related().get(b.key) || ''))
  const available = computed(() => results().filter((b) => !locked(b)))
  function toggle(keys: string[]) {
    const next = new Set(selected()),
      remove = keys.every((k) => next.has(k))
    for (const k of keys)
      if (remove) next.delete(k)
      else next.add(k)
    selected.set([...next])
  }
  return {
    data,
    v,
    all,
    index,
    group,
    lists,
    mode,
    target,
    focus,
    current,
    query,
    draft,
    selected,
    choices,
    free,
    author,
    batch,
    error,
    busy,
    undo,
    wanted,
    unique,
    linked,
    members,
    load,
    save,
    restore,
    show,
    select,
    assign,
    pick,
    newName,
    name,
    add,
    remove,
    settle,
    newestBatch,
    closeDetail,
    outside,
    queue,
    move,
    bind,
    day,
    results,
    picked,
    locked,
    available,
    toggle,
  }
}
export type Organizer = ReturnType<typeof organize>
