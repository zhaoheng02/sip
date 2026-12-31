/**
 * [INPUT]: shelfHost 提供当前平台的书目、封面、配色、bottomInset 和打开动作。
 * [OUTPUT]: ShelfBar、ShelfDesk 和 ShelfUndo 提供书单目录、想读、选书和关联；双端共享实心选中标、去重元信息与封面锚点，移动端使用单层顶栏与贴底动作坞，桌面端使用居中悬浮命令胶囊。
 * [POS]: 只在用户进入整理界面时挂载列表。日常浏览保留原生书架。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, List, View, Text, Scroll, signal, windowSize, type ListRef } from 'nsh'
import { Input } from 'nsh/base'
import { Icon } from 'nsh-icon'
import { Check, Search, X, Bookmark, FolderOpen, Minus } from 'nsh-icon-lucide'
import {
  desk as d,
  colors as c,
  word as w,
  Jacket,
  openVolume,
  confirmLocal,
  lookup,
  original,
  favoriteBook,
  external,
  compact,
  bottomInset,
} from './shelfHost'
import { norm, baseTitle, type Volume } from './shelfPlan'

type LucideIcon = typeof Check

function Glyph(p: { icon: LucideIcon; size: number; color: string; strokeWidth?: number }) {
  return <Icon class={'text-[' + p.color + ']'} icon={p.icon} size={p.size} strokeWidth={p.strokeWidth ?? 1.9} />
}

function Tap(p: {
  id: string
  text: string
  hit: () => void
  active?: boolean
  off?: boolean
  pill?: boolean
  subtle?: boolean
}) {
  return (
    <View
      testID={'plan-' + p.id}
      role="button"
      accessibilityLabel={p.text}
      accessibilityState={{ disabled: !!p.off, selected: !!p.active }}
      class="justify-center items-center active:opacity-60"
      style={{
        minHeight: compact ? 32 : 40,
        minWidth: compact ? 36 : 40,
        paddingHorizontal: p.pill ? 12 : 9,
        borderRadius: p.pill ? 999 : 8,
        backgroundColor: p.pill ? (p.active ? c().tint : p.subtle ? c().wash : 'transparent') : 'transparent',
        opacity: p.off ? 0.42 : 1,
      }}
      onPress={() => {
        if (!p.off && !d.busy()) p.hit()
      }}
    >
      <Text
        style={{
          color: p.active ? c().accent : c().ink,
          fontWeight: p.active ? 650 : 500,
          fontSize: compact ? 13.5 : 14.5,
        }}
      >
        {p.text}
      </Text>
    </View>
  )
}

function CheckMark(p: { checked: boolean; locked?: boolean }) {
  const size = compact ? 18 : 22
  return (
    <View
      class="items-center justify-center"
      style={{
        width: size,
        height: size,
        borderRadius: compact ? 5 : size / 2,
        borderWidth: p.checked ? 1.5 : 1.6,
        borderColor: p.locked ? c().line : p.checked ? c().accent : c().line,
        backgroundColor: p.locked ? c().wash : p.checked ? c().accent : 'transparent',
      }}
    >
      {p.locked ? (
        <Glyph icon={Minus} size={compact ? 11 : 12} color={c().sub} strokeWidth={2.5} />
      ) : p.checked ? (
        <Glyph icon={Check} size={compact ? 12 : 13} color={c().onButton} strokeWidth={2.8} />
      ) : null}
    </View>
  )
}

function Chip(p: { id: string; text: string; active?: boolean; count?: number; hit: () => void }) {
  return (
    <View
      testID={'plan-' + p.id}
      role="button"
      accessibilityLabel={p.text}
      accessibilityState={{ selected: !!p.active }}
      class="flex-row items-center justify-center active:opacity-65"
      style={{
        minHeight: compact ? 28 : 34,
        paddingHorizontal: compact ? 10 : 12,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: p.active ? c().accent : c().line,
        backgroundColor: p.active ? c().tint : c().paper,
        gap: 5,
      }}
      onPress={() => {
        if (!d.busy()) p.hit()
      }}
    >
      <Text
        style={{
          color: p.active ? c().accent : c().ink,
          fontSize: compact ? 12 : 13,
          fontWeight: p.active ? 600 : 500,
        }}
      >
        {p.text}
      </Text>
      {typeof p.count === 'number' ? (
        <Text
          style={{
            color: p.active ? c().accent : c().sub,
            fontSize: compact ? 11 : 12,
            fontWeight: 500,
            opacity: 0.8,
          }}
        >
          {p.count}
        </Text>
      ) : null}
    </View>
  )
}

function ActionBtn(p: {
  id: string
  text: string
  hit: () => void
  primary?: boolean
  off?: boolean
  icon?: LucideIcon
  flex?: number
}) {
  const fg = p.primary ? c().onButton : c().ink
  return (
    <View
      testID={'plan-' + p.id}
      role="button"
      accessibilityLabel={p.text}
      accessibilityState={{ disabled: !!p.off }}
      class="flex-row items-center justify-center active:opacity-75"
      style={{
        flex: p.flex,
        minHeight: compact ? 32 : 44,
        paddingHorizontal: compact ? 12 : 14,
        borderRadius: compact ? 9 : 11,
        backgroundColor: p.primary ? c().accent : c().wash,
        borderWidth: p.primary ? 0 : 1,
        borderColor: c().line,
        opacity: p.off ? 0.38 : 1,
        gap: 6,
      }}
      onPress={() => {
        if (!p.off && !d.busy()) p.hit()
      }}
    >
      {p.icon ? <Glyph icon={p.icon} size={compact ? 14 : 16} color={fg} strokeWidth={1.9} /> : null}
      <Text
        style={{
          color: fg,
          fontSize: compact ? 12.5 : 14,
          fontWeight: p.primary ? 650 : 600,
          numberOfLines: 1,
        }}
      >
        {p.text}
      </Text>
    </View>
  )
}

function Badge(p: { text: string; tone?: 'accent' | 'neutral' }) {
  return (
    <View
      style={{
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 6,
        backgroundColor: p.tone === 'accent' ? c().tint : c().wash,
      }}
    >
      <Text
        style={{
          fontSize: 10.5,
          fontWeight: 600,
          color: p.tone === 'accent' ? c().accent : c().sub,
        }}
      >
        {p.text}
      </Text>
    </View>
  )
}

export function ShelfBar() {
  return (
    <View class="flex-row items-center flex-wrap" style={{ gap: 4, paddingVertical: compact ? 2 : 4 }}>
      <Tap id="home" text={w('home')} pill active={d.mode() === 'home'} hit={() => d.show('home')} />
      <Tap
        id="want"
        text={w('want') + (d.wanted().length ? ' ' + d.unique(d.wanted()).length : '')}
        pill
        active={d.mode() === 'want'}
        hit={() => d.show('want')}
      />
      <Tap
        id="lists"
        text={w('lists') + (d.lists().length ? ' ' + d.lists().length : '')}
        pill
        active={d.mode() === 'lists' || d.mode() === 'members'}
        hit={() => d.show('lists')}
      />
      {!compact && d.all().some((b) => b.wx) ? (
        <Tap id="wx" text={w('wx')} pill active={d.mode() === 'wx'} hit={() => d.show('wx')} />
      ) : null}
      <View class="flex-1" />
      <Tap id="pick" text={w('pick')} pill subtle active={d.mode() === 'pick'} hit={() => d.pick()} />
    </View>
  )
}

export function ShelfUndo() {
  const count = computed(() => Object.entries(d.undo()?.undo || {}).filter(([k, old]) => k.startsWith('in:') && !old).length)
  return (
    <View style={{ gap: 4 }}>
      {d.error() ? (
        <Text style={{ color: c().accent, fontSize: 13, paddingHorizontal: 4 }}>{d.error()}</Text>
      ) : null}
      {d.undo() ? (
        <View
          class="flex-row items-center justify-between"
          style={{
            backgroundColor: c().wash,
            borderWidth: 1,
            borderColor: c().line,
            borderRadius: 12,
            paddingHorizontal: 12,
            paddingVertical: 4,
            marginVertical: 4,
          }}
        >
          <Text style={{ color: c().ink, fontSize: 13.5, fontWeight: 500 }}>
            {w('saved')}
            {count() ? '  +' + count() : ''}
          </Text>
          <Tap id="undo" text={w('undo')} active hit={() => void d.restore()} />
        </View>
      ) : null}
    </View>
  )
}

function Card(p: { id: string }) {
  const books = computed(() => d.members(p.id))
  const chosen = () => d.mode() === 'assign' && d.choices().includes(p.id)
  return (
    <View
      testID={'plan-list-' + p.id}
      role="button"
      accessibilityLabel={d.v()['list:' + p.id]}
      onPress={() => {
        if (d.mode() === 'assign') {
          d.choices.set(chosen() ? d.choices().filter((i) => i !== p.id) : [...d.choices(), p.id])
        } else {
          d.target.set(p.id)
          d.show('members')
        }
      }}
      class="flex-row items-center active:opacity-70"
      style={{
        gap: 12,
        minHeight: 92,
        paddingHorizontal: 10,
        paddingVertical: 8,
        marginVertical: 2,
        borderRadius: 12,
        backgroundColor: chosen() ? c().tint : 'transparent',
      }}
    >
      <View style={{ width: 76, height: 76 }}>
        {books().length ? (
          books()
            .slice(0, 3)
            .reverse()
            .map((b, i) => (
              <View
                class="absolute"
                style={{ left: (Math.min(3, books().length) - 1 - i) * 11, top: (Math.min(3, books().length) - 1 - i) * 3 }}
              >
                <Jacket b={b} size={48} />
              </View>
            ))
        ) : (
          <View style={{ width: 48, height: 68, borderRadius: 5, backgroundColor: c().wash }} />
        )}
      </View>
      <View class="flex-1" style={{ gap: 5 }}>
        <Text style={{ fontSize: 16, fontWeight: 600, color: c().ink, numberOfLines: 2 }}>{d.v()['list:' + p.id]}</Text>
        <Text style={{ fontSize: 13.5, color: c().sub }}>{books().length}</Text>
      </View>
      {d.mode() === 'assign' ? (
        <CheckMark checked={chosen()} />
      ) : (
        <Text style={{ fontSize: 18, color: c().sub }}>›</Text>
      )}
    </View>
  )
}

function BookLine(p: { b: Volume; outside: boolean }) {
  const picking = () => d.mode() === 'pick' || d.mode() === 'add'
  const checked = () => d.picked().has(p.b.key)
  const locked = () => d.locked(p.b)
  const wanted = () => !!d.v()['want:' + p.b.key]
  const listNames = computed(() =>
    d
      .lists()
      .filter((id) => d.group().counts.get(id)?.has(p.b.key))
      .map((id) => d.v()['list:' + id])
      .filter(Boolean),
  )
  const metaLine = computed(() => {
    const parts: string[] = []
    if (p.b.author) parts.push(p.b.author)
    if (p.b.info && norm(p.b.info) !== norm(p.b.author)) parts.push(p.b.info)
    if (listNames().length > 0) {
      parts.push(listNames()[0] + (listNames().length > 1 ? ' +' + (listNames().length - 1) : ''))
    } else if (picking() && !p.b.wx) {
      parts.push(w('free'))
    }
    return parts.join(' · ')
  })

  function hit() {
    if (picking()) {
      if (!locked()) d.toggle([p.b.key])
      return
    }
    if (d.mode() === 'local') {
      if (!checking()) candidate.set(p.b.key)
      return
    }
    if (p.b.wx && !d.linked(p.b)) d.select(p.b)
    else openVolume(d.linked(p.b) || p.b)
  }

  return (
    <View
      class="flex-row items-center"
      style={{
        minHeight: compact ? 58 : 68,
        paddingHorizontal: 10,
        marginVertical: 2,
        borderRadius: 12,
        backgroundColor: picking() && checked() ? c().tint : 'transparent',
        borderBottomWidth: picking() && checked() ? 0 : 0.5,
        borderColor: c().line,
      }}
    >
      <View
        class="flex-1 flex-row items-center active:opacity-70"
        role="button"
        accessibilityLabel={p.b.title}
        accessibilityState={{ selected: checked(), disabled: locked() }}
        style={{ gap: 11, minHeight: compact ? 54 : 64, paddingVertical: 6, opacity: locked() ? 0.58 : 1 }}
        testID={'plan-volume-' + p.b.id}
        onPress={hit}
        onLongPress={() => {
          if (!picking() && d.mode() !== 'local') d.select(p.b)
        }}
      >
        {picking() ? <CheckMark checked={checked()} locked={locked()} /> : null}
        <Jacket b={p.b} size={compact ? 30 : 34} />
        <View class="flex-1" style={{ gap: 3 }}>
          <View class="flex-row items-center" style={{ gap: 6 }}>
            <Text
              style={{
                flex: 1,
                fontSize: compact ? 14 : 15,
                fontWeight: 600,
                color: c().ink,
                numberOfLines: 1,
              }}
            >
              {p.b.title}
            </Text>
            {locked() ? (
              <Badge text={w('added')} />
            ) : d.linked(p.b) ? (
              <Badge text={w('linked')} />
            ) : wanted() && d.mode() !== 'want' ? (
              <Badge text={w('want')} tone="accent" />
            ) : null}
          </View>
          <Text style={{ fontSize: compact ? 12 : 12.5, color: c().sub, numberOfLines: 1 }}>
            {metaLine()}
          </Text>
        </View>
      </View>
      {!p.outside && d.mode() === 'want' ? (
        <View class="flex-row">
          <Tap id={'up-' + p.b.key} text="↑" hit={() => void d.move(p.b.key, -1)} />
          <Tap id={'down-' + p.b.key} text="↓" hit={() => void d.move(p.b.key, 1)} />
          <Tap id={'skip-' + p.b.key} text={w('out')} hit={() => void d.queue([p.b.key], true)} />
        </View>
      ) : null}
      {!p.outside && d.mode() === 'members' ? (
        <Tap id={'out-' + p.b.key} text={w('out')} hit={() => void d.remove(d.target(), p.b.key)} />
      ) : null}
      {!picking() && d.mode() !== 'local' ? <Tap id={'more-' + p.b.key} text="···" hit={() => d.select(p.b)} /> : null}
    </View>
  )
}

const candidate = signal('')
const checking = signal(false)
async function confirm(b: Volume) {
  if (checking()) return
  checking.set(true)
  try {
    if ((await confirmLocal(d.focus(), b)) && d.mode() === 'local') d.show('action')
  } finally {
    checking.set(false)
  }
}

function Detail(p: { b: Volume }) {
  const key = () => p.b.key,
    linked = () => d.linked(p.b)
  const possible = computed(() => d.all().filter((x) => !x.wx && baseTitle(x.title) === baseTitle(p.b.title)))
  const other = computed(() => d.all().find((b) => b.wx && d.linked(b)?.key === key()))
  const queued = () => !!d.v()['want:' + key()]
  return (
    <Scroll class="flex-1" scrollbar={false}>
      <View style={{ gap: 12, paddingTop: 14, paddingBottom: 56 }}>
        <View class="flex-row items-center" style={{ gap: 16 }}>
          <Jacket b={p.b} size={72} />
          <View class="flex-1" style={{ gap: 7 }}>
            <Text style={{ fontSize: 21, fontWeight: 650, color: c().ink }}>{p.b.title}</Text>
            <Text style={{ fontSize: 14, color: c().sub }}>{[p.b.author, p.b.info].filter(Boolean).join(' · ')}</Text>
          </View>
        </View>
        {p.b.wx ? (
          <View style={{ gap: 8 }}>
            {linked() ? (
              <View>
                <Text style={{ fontSize: 15, color: c().ink }}>
                  {w('linked')} · {linked()!.title} · {linked()!.info}
                </Text>
                <Tap
                  id="read-local"
                  active
                  text={linked()!.cloud ? w('download') : w('edition')}
                  hit={() => openVolume(linked()!)}
                />
                <Tap id="unlink" text={w('unlink')} hit={() => void d.bind(key(), '')} />
              </View>
            ) : possible().length ? (
              <Text style={{ color: c().sub, fontSize: 14 }}>
                {w('candidate')} · {possible().length}
              </Text>
            ) : null}
            <View class="flex-row flex-wrap">
              <Tap
                id="local"
                text={w('book')}
                active={possible().length > 0}
                hit={() => {
                  candidate.set('')
                  d.show('local')
                }}
              />
              <Tap id="lookup" text={w('lookup')} active hit={() => lookup(p.b)} />
              <Tap id="notes" text={w('notes')} hit={() => original(p.b)} />
              {external(p.b) ? <Tap id="external" text={w('go')} hit={() => external(p.b)?.()} /> : null}
            </View>
            <Text style={{ fontSize: 13, color: c().sub }}>{w('personal')}</Text>
          </View>
        ) : (
          <View class="flex-row flex-wrap">
            <Tap id="read" active text={p.b.cloud ? w('download') : w('read')} hit={() => openVolume(p.b)} />
            {other() ? <Tap id="related" text={w('wx')} hit={() => d.select(other()!)} /> : null}
            <Tap
              id="hide"
              text={d.v()['hide:' + key()] ? w('show') : w('hide')}
              hit={() => void d.save({ ['hide:' + key()]: d.v()['hide:' + key()] ? '' : '1' })}
            />
          </View>
        )}
        <View class="flex-row flex-wrap">
          <Tap id="queue" active text={queued() ? w('skip') : w('next')} hit={() => void d.queue([key()], queued())} />
          <Tap id="assign" active text={w('assign')} hit={() => d.assign([key()])} />
          {favoriteBook(p.b) ? <Tap id="favorite" text={favoriteBook(p.b)!.label} hit={() => favoriteBook(p.b)!.hit()} /> : null}
        </View>
        {d
          .lists()
          .filter((id) => d.group().counts.get(id)?.has(key()))
          .map((id) => (
            <Card id={id} />
          ))}
      </View>
    </Scroll>
  )
}

const anchors = new Map<string, string>()

export function ShelfDesk() {
  const mode = d.mode
  const picking = () => mode() === 'pick' || mode() === 'add'
  const listing = () => mode() === 'lists' || mode() === 'assign'
  const name = () => d.v()['list:' + d.target()] || ''
  const selected = () => d.selected().length
  const chosen = () => d.index().get(candidate())
  const facet = signal<'author' | 'batch' | ''>('')
  const browsing = () => mode() === 'authors' && !d.author()
  const grouping = () => (browsing() ? 'author' : picking() ? facet() : '')
  const selecting = () => picking() && !facet()
  const bucket = (b: Volume) => b.author || w('unknown')
  const facets = computed(() => {
    const counts = new Map<string, number>()
    if (grouping())
      for (const b of d.all()) {
        if (browsing() && b.wx) continue
        const key = grouping() === 'author' ? bucket(b) : d.day(b)
        if (key) counts.set(key, (counts.get(key) || 0) + 1)
      }
    return Array.from(counts.keys())
      .sort((a, b) => (grouping() === 'author' ? counts.get(b)! - counts.get(a)! : b.localeCompare(a)))
      .filter((s) => norm(s).includes(norm(d.query())))
  })
  const eligible = computed(() => d.available().map((b) => b.key))
  const allOn = () => eligible().length > 0 && eligible().every((k) => d.picked().has(k))
  const unfiledCount = computed(() => d.all().filter((b) => !d.group().filed.has(b.key)).length)
  const ids = computed(() => d.lists().filter((id) => norm(d.v()['list:' + id]).includes(norm(d.query()))))
  const columns = () => (windowSize().width >= 1100 ? 3 : windowSize().width >= 710 ? 2 : 1)
  const cards = computed(() =>
    ids()
      .filter((_, i) => i % columns() === 0)
      .map((_, i) => ids().slice(i * columns(), i * columns() + columns())),
  )
  const side = () =>
    mode() === 'members' && windowSize().width >= 960 && windowSize().width > windowSize().height && d.lists().length > 1
  const rows = computed(() => [...d.results(), ...d.outside()])
  const scope = () => [mode(), d.target(), d.author(), d.batch(), d.free()].join(':')
  let stack: ListRef | undefined
  function position() {
    const k = scope()
    const anchor = d.query() ? '' : anchors.get(k)
    setTimeout(() => {
      if (k !== scope() || !stack) return
      const i = anchor ? rows().findIndex((b) => b.key === anchor) : 0
      if (rows().length) stack.scrollToIndex({ index: Math.max(i, 0), animated: false, viewPosition: 0 })
    }, 0)
  }
  function back() {
    if (mode() === 'action') {
      d.closeDetail()
      return
    }
    if (mode() === 'authors') {
      if (d.author()) d.show('authors')
      else d.show('lists')
      return
    }
    if (facet()) {
      facet.set('')
      d.query.set('')
      return
    }
    if (mode() === 'local') {
      d.show('action')
      return
    }
    if (mode() === 'add' || mode() === 'delete') {
      d.show('members')
      return
    }
    if (mode() === 'name' && selected()) {
      d.show('assign')
      return
    }
    d.show(mode() === 'members' || mode() === 'name' ? 'lists' : 'home')
  }
  function create() {
    if (mode() !== 'assign') d.selected.set([])
    d.newName()
  }
  function narrow(by: 'author' | 'batch') {
    d.query.set('')
    const picked = by === 'author' ? d.author : d.batch
    if (picked()) picked.set('')
    else facet.set(by)
  }

  const headerTitle = () =>
    selecting()
      ? selected() > 0
        ? w('selected') + ' ' + selected()
        : mode() === 'add'
          ? w('add') + ' · ' + name()
          : w('pick')
      : mode() === 'members'
        ? name()
        : mode() === 'add'
          ? w('add') + ' · ' + name()
          : w(mode())

  return (
    <View
      testID="plan-desk"
      class="flex-1"
      style={{
        paddingHorizontal: compact ? 24 : 16,
        backgroundColor: c().paper,
        paddingBottom: selecting() || mode() === 'assign' ? 0 : compact ? 8 : 16,
      }}
    >
      {/* ── Single-Row Contextual Header ── */}
      <View
        class="flex-row items-center"
        style={{ minHeight: compact ? 42 : 48, gap: 6, marginBottom: 4 }}
      >
        <Tap id="back" text={selecting() ? w('done') : '‹ ' + w('back')} hit={back} />
        <Text
          style={{
            flex: 1,
            color: c().ink,
            fontSize: compact ? 15.5 : 16.5,
            fontWeight: 650,
            textAlign: !compact && selecting() ? 'center' : 'left',
            numberOfLines: 1,
          }}
        >
          {headerTitle()}
        </Text>
        {selecting() ? (
          <Tap
            id="all"
            active
            text={(allOn() ? w('clear') : w('all')) + ' ' + eligible().length}
            hit={() => d.toggle(eligible())}
          />
        ) : listing() ? (
          <Tap id="new" text={'＋ ' + w('new')} active hit={create} />
        ) : mode() === 'members' ? (
          <Tap id="add" text={'＋ ' + w('add')} active hit={() => d.pick(d.target())} />
        ) : mode() === 'want' ? (
          <Tap id="choose" text={w('pick')} hit={() => d.pick()} />
        ) : null}
      </View>

      <View class="flex-row flex-1">
        {side() ? (
          <List
            scrollbar={false}
            class="h-full"
            style={{ width: 196, marginRight: 16 }}
            each={d.lists()}
            estimatedItemSize={48}
            keyExtractor={(id) => id}
          >
            {(id) => (
              <Tap
                id={'switch-' + id()}
                text={d.v()['list:' + id()]}
                pill
                active={id() === d.target()}
                hit={() => {
                  d.target.set(id())
                  d.query.set('')
                  position()
                }}
              />
            )}
          </List>
        ) : null}

        {mode() === 'action' ? (
          d.current() ? (
            <Detail b={d.current()!} />
          ) : null
        ) : mode() === 'delete' ? (
          <View style={{ gap: 12, paddingTop: 12 }}>
            <Text style={{ color: c().ink, fontSize: 15.5 }}>
              {name()} · {w('keep')}
            </Text>
            <ActionBtn
              id="confirm-delete"
              primary
              text={w('delete')}
              hit={() =>
                void d.save({ ['list:' + d.target()]: '' }).then((ok) => {
                  if (ok) d.show('lists')
                })
              }
            />
          </View>
        ) : mode() === 'name' ? (
          <View class="flex-row items-center" style={{ gap: 8, paddingTop: 8 }}>
            <Input
              class="flex-1"
              testID="plan-title"
              autoFocus
              value={d.draft()}
              onChange={(e) => d.draft.set(e.value)}
              placeholder={w('name')}
              style={{
                height: 44,
                fontSize: 15.5,
                color: c().ink,
                backgroundColor: c().wash,
                borderWidth: 1,
                borderColor: c().line,
                borderRadius: 10,
                paddingHorizontal: 12,
              }}
            />
            <ActionBtn
              id="save"
              text={w('done')}
              primary
              off={!d.draft().trim() || d.draft().length > 100}
              hit={() => void d.name()}
            />
          </View>
        ) : (
          <View class="flex-1" style={{ gap: 8 }}>
            {mode() === 'members' ? (
              <View class="flex-row" style={{ gap: 6 }}>
                <Tap
                  id="rename"
                  pill
                  subtle
                  text={w('rename')}
                  hit={() => {
                    d.selected.set([])
                    d.newName(d.target())
                  }}
                />
                <Tap id="delete" pill subtle text={w('delete')} hit={() => d.show('delete')} />
              </View>
            ) : null}
            {mode() === 'lists' ? (
              <View class="flex-row" style={{ gap: 8 }}>
                <Chip id="authors" text={w('authors')} hit={() => d.show('authors')} />
                <Chip
                  id="unfiled"
                  text={w('free')}
                  count={unfiledCount()}
                  hit={() => {
                    d.pick()
                    d.free.set(true)
                  }}
                />
              </View>
            ) : null}
            {mode() === 'authors' && d.author() ? (
              <View class="flex-row">
                <Chip id="by-author" active text={d.author() + ' ×'} hit={() => d.show('authors')} />
              </View>
            ) : null}

            {/* ── Search Input with Clear Button ── */}
            <View
              class="flex-row items-center"
              style={{
                height: compact ? 36 : 40,
                backgroundColor: c().wash,
                borderWidth: 1,
                borderColor: c().line,
                borderRadius: 10,
                paddingHorizontal: 10,
                gap: 8,
              }}
            >
              <Glyph icon={Search} size={15} color={c().sub} strokeWidth={1.9} />
              <Input
                class="flex-1"
                testID="plan-filter"
                value={d.query()}
                placeholder={listing() ? w('name') : grouping() ? w('search') : w('filter')}
                onChange={(e) => {
                  d.query.set(e.value)
                  position()
                }}
                style={{
                  flex: 1,
                  height: compact ? 32 : 36,
                  fontSize: compact ? 13.5 : 14.5,
                  color: c().ink,
                  backgroundColor: 'transparent',
                }}
              />
              {d.query() ? (
                <View
                  testID="plan-filter-clear"
                  role="button"
                  accessibilityLabel={w('reset')}
                  class="items-center justify-center active:opacity-60"
                  style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: c().paper }}
                  onPress={() => {
                    d.query.set('')
                    position()
                  }}
                >
                  <Glyph icon={X} size={12} color={c().sub} strokeWidth={2.2} />
                </View>
              ) : null}
            </View>

            {/* ── Clean Filter Chip Strip ── */}
            {selecting() ? (
              <View class="flex-row items-center flex-wrap" style={{ gap: 8, paddingVertical: 2 }}>
                <Chip
                  id="author"
                  active={!!d.author()}
                  text={d.author() ? d.author() + ' ×' : w('authors') + ' ▾'}
                  hit={() => narrow('author')}
                />
                <Chip
                  id="batch"
                  active={!!d.batch()}
                  text={
                    d.batch()
                      ? (d.batch() === 'latest' ? w('addedBatch') : d.batch()) + ' ×'
                      : w('batch') + ' ▾'
                  }
                  hit={() => narrow('batch')}
                />
                <Chip
                  id="free"
                  active={d.free()}
                  text={w('free')}
                  count={unfiledCount()}
                  hit={() => d.free.set(!d.free())}
                />
              </View>
            ) : null}

            {facet() === 'batch' && d.newestBatch() ? (
              <View class="flex-row">
                <Chip
                  id="latest"
                  text={w('addedBatch')}
                  hit={() => {
                    d.batch.set('latest')
                    facet.set('')
                  }}
                />
              </View>
            ) : null}

            {grouping() ? (
              <List class="flex-1" scrollbar={false} each={facets()} estimatedItemSize={46} keyExtractor={(s) => s}>
                {(s) => (
                  <Tap
                    id={'facet-' + s()}
                    text={s()}
                    hit={() => {
                      ;(grouping() === 'author' ? d.author : d.batch).set(s())
                      facet.set('')
                      d.query.set('')
                    }}
                  />
                )}
              </List>
            ) : listing() ? (
              <List class="flex-1" scrollbar={false} each={cards()} estimatedItemSize={96} keyExtractor={(row) => row.join(':')}>
                {(row) => (
                  <View class="flex-row" style={{ gap: 12 }}>
                    {row().map((id) => (
                      <View style={{ width: (Math.floor(94 / columns()) + '%') as `${number}%` }}>
                        <Card id={id} />
                      </View>
                    ))}
                  </View>
                )}
              </List>
            ) : (
              <List
                class="flex-1"
                scrollbar={false}
                testID="plan-results"
                each={rows()}
                ref={(r) => {
                  stack = r
                  position()
                }}
                onViewableItemsChange={(e) => {
                  const first = e.viewableItems[0]
                  if (first && !d.query() && rows()[first.index]) anchors.set(scope(), rows()[first.index].key)
                }}
                estimatedItemSize={compact ? 62 : 72}
                keyExtractor={(b) => b.key}
              >
                {(b, i) => (
                  <View>
                    {i() === d.results().length ? (
                      <Text style={{ color: c().sub, fontSize: 13, fontWeight: 600, paddingVertical: 10, paddingHorizontal: 10 }}>
                        {w('other')} · {d.outside().length}
                      </Text>
                    ) : null}
                    <BookLine b={b()} outside={i() >= d.results().length} />
                  </View>
                )}
              </List>
            )}

            {!(listing() ? ids() : grouping() ? facets() : rows()).length ? (
              <Text style={{ fontSize: 14.5, color: c().sub, paddingHorizontal: 10, paddingVertical: 8 }}>
                {d.query() || picking() || mode() === 'local' ? w('empty') : w('start')}
              </Text>
            ) : null}

            {mode() === 'local' && chosen() ? (
              <View
                style={{
                  gap: 8,
                  padding: 12,
                  borderRadius: 12,
                  backgroundColor: c().wash,
                  borderWidth: 1,
                  borderColor: c().line,
                }}
              >
                <Text style={{ color: c().ink, fontSize: 13.5 }}>
                  {chosen()!.title} · {chosen()!.author} · {chosen()!.info}
                </Text>
                <ActionBtn
                  id="bind"
                  primary
                  off={checking()}
                  text={chosen()!.cloud ? w('confirm') : w('link')}
                  hit={() => void confirm(chosen()!)}
                />
              </View>
            ) : null}

            {/* ── Platform-Differentiated Bottom Action Bar ── */}
            {selecting() ? (
              compact ? (
                <View
                  style={{
                    alignSelf: 'center',
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 8,
                    paddingVertical: 7,
                    paddingHorizontal: 12,
                    marginTop: 4,
                    marginBottom: bottomInset(),
                    borderRadius: 14,
                    borderWidth: 1,
                    borderColor: c().line,
                    backgroundColor: c().paper,
                  }}
                >
                  <Text style={{ color: c().ink, fontSize: 12.5, fontWeight: 650, paddingHorizontal: 4 }}>
                    {selected() > 0 ? w('selected') + ' ' + selected() : w('pick')}
                  </Text>
                  {mode() === 'pick' ? (
                    <ActionBtn
                      id="want-add"
                      icon={Bookmark}
                      off={!selected()}
                      text={w('next')}
                      hit={() =>
                        void d.queue(d.selected()).then((ok) => {
                          if (ok) d.show('want')
                        })
                      }
                    />
                  ) : null}
                  <ActionBtn
                    id="apply"
                    primary
                    icon={FolderOpen}
                    off={!selected()}
                    text={mode() === 'add' ? w('add') + ' ' + selected() : w('assign')}
                    hit={() => (mode() === 'add' ? void d.add([d.target()], d.selected()) : d.assign(d.selected()))}
                  />
                  {selected() > 0 ? (
                    <Tap id="clear-sel" text={w('reset')} hit={() => d.selected.set([])} />
                  ) : null}
                </View>
              ) : (
                <View
                  style={{
                    marginHorizontal: -16,
                    paddingHorizontal: 16,
                    paddingTop: 10,
                    paddingBottom: bottomInset(),
                    borderTopWidth: 0.65,
                    borderColor: c().line,
                    backgroundColor: c().paper,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 10,
                  }}
                >
                  {mode() === 'pick' ? (
                    <ActionBtn
                      id="want-add"
                      flex={1}
                      icon={Bookmark}
                      off={!selected()}
                      text={w('next')}
                      hit={() =>
                        void d.queue(d.selected()).then((ok) => {
                          if (ok) d.show('want')
                        })
                      }
                    />
                  ) : null}
                  <ActionBtn
                    id="apply"
                    flex={mode() === 'pick' ? 1.3 : 1}
                    primary
                    icon={FolderOpen}
                    off={!selected()}
                    text={
                      mode() === 'add'
                        ? w('add') + ' ' + selected()
                        : w('assign') + (selected() ? ' (' + selected() + ')' : '')
                    }
                    hit={() => (mode() === 'add' ? void d.add([d.target()], d.selected()) : d.assign(d.selected()))}
                  />
                </View>
              )
            ) : mode() === 'assign' ? (
              compact ? (
                <View
                  style={{
                    alignSelf: 'center',
                    paddingVertical: 7,
                    paddingHorizontal: 10,
                    marginTop: 4,
                    marginBottom: bottomInset(),
                    borderRadius: 14,
                    borderWidth: 1,
                    borderColor: c().line,
                    backgroundColor: c().paper,
                  }}
                >
                  <ActionBtn
                    id="apply"
                    primary
                    off={!d.choices().length}
                    text={w('done') + ' · ' + selected() + ' × ' + d.choices().length}
                    hit={() => void d.add(d.choices(), d.selected())}
                  />
                </View>
              ) : (
                <View
                  style={{
                    marginHorizontal: -16,
                    paddingHorizontal: 16,
                    paddingTop: 10,
                    paddingBottom: bottomInset(),
                    borderTopWidth: 0.65,
                    borderColor: c().line,
                    backgroundColor: c().paper,
                  }}
                >
                  <ActionBtn
                    id="apply"
                    primary
                    off={!d.choices().length}
                    text={w('done') + ' · ' + selected() + ' × ' + d.choices().length}
                    hit={() => void d.add(d.choices(), d.selected())}
                  />
                </View>
              )
            ) : null}
          </View>
        )}
      </View>
      <ShelfUndo />
    </View>
  )
}
