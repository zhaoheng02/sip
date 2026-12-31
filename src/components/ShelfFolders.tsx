/**
 * [INPUT]: shelfFolders 预览一级目录，importBookPath 导入选定文件。
 * [OUTPUT]: chooseFolders 打开目录预览，ShelfFolders 确认建单并汇报未成功的文件。
 * [POS]: 一次性批次只持有路径至关闭。撤销只删除新增归属。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, signal, Scroll, Text, View } from 'nsh'
import { sipApi } from '../api/client'
import { desk, word } from '../shelfHost'
import { localKey, newList, norm } from '../shelfPlan'
import { notify } from '../store/appStore'
import { books, reloadBooks, bookAppearance } from '../store/bookStore'
import { SipButton } from './SipButton'
import { SipDialog } from './SipDialog'
import { shelfSource } from './shelfSession'
type FileRow = { path: string; folder: string }
const files = signal<FileRow[]>([])
const running = signal(false)
const result = signal(''),
  merge = signal(false)
const known = new Map<string, string>()
export async function chooseFolders() {
  if (running()) return
  try {
    const { path } = await sipApi.pickLocalFolder(word('folders'))
    if (!path) return
    const rows = await sipApi.shelfFolders(path)
    if (!rows.length) {
      notify(word('empty'))
      return
    }
    known.clear()
    merge.set(false)
    result.set('')
    files.set(rows)
  } catch (e) {
    notify(String(e), 'error')
  }
}
export function ShelfFolders() {
  const summary = computed(() => {
    const counts = new Map<string, number>()
    for (const row of files()) counts.set(row.folder, (counts.get(row.folder) || 0) + 1)
    return Array.from(counts.entries())
  })
  const progress = signal(0)
  async function run() {
    if (running()) return
    running.set(true)
    progress.set(0)
    const changes: Record<string, string> = {}
    const failed: FileRow[] = []
    const previous = new Set(books().map((b) => b.id))
    const batch = Date.now().toString()
    let first = '',
      added = 0
    try {
      for (const row of files()) {
        try {
          const b = (await sipApi.importBookPath(row.path, bookAppearance().importMode === 'link')).book
          const key = localKey(b.id, b.fileHash)
          if (!previous.has(b.id)) {
            added++
            previous.add(b.id)
            changes['batch:' + key] = batch
          }
          const label = row.folder
            .replace(/[\x00-\x1f\x7f]/g, ' ')
            .trim()
            .slice(0, 100)
          if (label) {
            let id = known.get(row.folder)
            if (!id && merge()) id = desk.lists().find((k) => norm(desk.v()['list:' + k]) === norm(label))
            if (!id) {
              id = newList()
              changes['list:' + id] = label
            }
            known.set(row.folder, id)
            changes['in:' + id + ':' + key] = '1'
          }
        } catch (e) {
          failed.push(row)
          if (!first) first = String(e)
        }
        progress.set(progress() + 1)
      }
      await reloadBooks()
      if (Object.keys(changes).length && !(await desk.save(changes))) {
        known.clear()
        result.set(desk.error())
        return
      }
      const summary = [
        word('addedBatch') + '  +' + added,
        word('existing') + ' ' + (progress() - failed.length - added),
        word('failed') + ' ' + failed.length,
      ].join('  ·  ')
      result.set(summary + (first ? '   ' + first : ''))
      files.set(failed)
      if (!failed.length) {
        shelfSource.set('local')
        desk.show(known.size ? 'lists' : 'home')
        known.clear()
        notify(summary)
      }
    } catch (e) {
      result.set(String(e))
    } finally {
      running.set(false)
    }
  }
  return (
    <If when={files().length > 0}>
      <SipDialog
        width={514}
        height={440}
        maxWidth="94%"
        title={word('folders')}
        onClose={() => {
          if (!running()) {
            files.set([])
            known.clear()
          }
        }}
        closeDisabled={running}
        footerRight={
          <SipButton
            variant="primary"
            testID="plan-folder-start"
            label={() =>
              running() ? progress() + ' / ' + files().length : result() ? word('again') : word('done') + ' · ' + files().length
            }
            disabled={running}
            onPress={() => void run()}
          />
        }
      >
        <SipButton
          label={() => (merge() ? '✓  ' : '○  ') + word('merge')}
          disabled={running}
          onPress={() => merge.set(!merge())}
        />
        <Scroll class="flex-1" smoothWheel>
          <Each of={summary()}>
            {(pair) => (
              <View class="flex-row items-center justify-between py-2">
                <Text class="text-foreground">{pair()[0] || word('free')}</Text>
                <Text class="text-muted-foreground">{pair()[1]}</Text>
              </View>
            )}
          </Each>
          <Text class="text-muted-foreground">{result()}</Text>
          {result() ? (
            <Each of={files().slice(0, 20)}>{(row) => <Text class="text-muted-foreground">{row().path}</Text>}</Each>
          ) : null}
        </Scroll>
      </SipDialog>
    </If>
  )
}
