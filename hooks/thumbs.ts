import type { EngineInterface } from 'claude-code'

// 畫過的圖留一份縮圖，原檔被清掉（例如暫存資料夾被系統清理）後還畫得出來。
// 放在插件自己的資料夾（CLAUDE_PLUGIN_DATA），更新插件也不會清掉。
export const LIMIT_BYTES = 200 * 1024 * 1024
// 超過上限時清到上限的九成，免得每存一張就要清一次
const KEEP_BYTES = Math.floor(LIMIT_BYTES * 0.9)
const VERSION = 1
const SUFFIX = '.json'
// 一次刪太多路徑會超過 Windows 環境變數的長度上限，分批刪
const REMOVE_BATCH = 100

export type Thumb = { path: string; svg: string; width: number; height: number }

const REMOVE_WINDOWS = String.raw`
$ErrorActionPreference = 'Continue'
foreach ($p in ($env:IMAGE_PANE_REMOVE -split [char]10)) {
  if ($p) { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
}
exit 0
`

const powershell = (script: string) =>
  ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script]

// 不記住結果：測試與重新載入都可能換資料夾，而且每張圖只會問一次
async function folder($: EngineInterface) {
  try {
    const data = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
    if (!data) return undefined
    const sep = data.includes('\\') ? '\\' : '/'
    return { dir: `${data.replace(/[\\/]+$/, '')}${sep}thumbs`, sep }
  } catch {
    return undefined
  }
}

function fnv(text: string, seed: number) {
  let hash = seed >>> 0
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

// 依工具呼叫與路徑命名：同一個路徑後來被蓋掉，舊的那列仍畫當時傳的圖
export function thumbName(id: string, path: string) {
  const safe = id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)
  return `${safe}-${fnv(path, 0x811c9dc5)}${fnv(path, 0x9747b28c)}${SUFFIX}`
}

export async function readThumb($: EngineInterface, id: string, path: string): Promise<Thumb | null> {
  const where = await folder($)
  if (!where) return null
  try {
    const text = await $.fs.read(`${where.dir}${where.sep}${thumbName(id, path)}`)
    const data = JSON.parse(text) as Partial<Thumb> & { v?: unknown }
    if (data.v !== VERSION || data.path !== path || typeof data.svg !== 'string' || data.svg === '') return null
    return { path, svg: data.svg, width: Number(data.width) || 0, height: Number(data.height) || 0 }
  } catch {
    return null
  }
}

export async function writeThumb($: EngineInterface, id: string, thumb: Thumb) {
  const where = await folder($)
  if (!where) return
  const { path, svg, width, height } = thumb
  try {
    await $.fs.write(
      `${where.dir}${where.sep}${thumbName(id, path)}`,
      JSON.stringify({ v: VERSION, path, svg, width, height }),
    )
  } catch {
    // 存不了就算了，只是重開對話後原檔不見時畫不出來
  }
}

async function remove($: EngineInterface, paths: string[]) {
  const isWindows = (await $.env.get('OS')) === 'Windows_NT'
  for (let i = 0; i < paths.length; i += REMOVE_BATCH) {
    const batch = paths.slice(i, i + REMOVE_BATCH)
    try {
      if (isWindows)
        await $.process.run(powershell(REMOVE_WINDOWS), {
          env: { IMAGE_PANE_REMOVE: batch.join('\n') },
          timeoutMs: 60000,
        })
      else await $.process.run(['sh', '-c', 'rm -f -- "$@"', 'sh', ...batch], { timeoutMs: 60000 })
    } catch {
      // 這次刪不掉，下次清理再試
    }
  }
}

// 總量超過上限就從最舊的刪起，回傳刪掉幾個
export async function pruneThumbs($: EngineInterface) {
  const where = await folder($)
  if (!where) return 0
  let entries
  try {
    entries = await $.fs.list(where.dir)
  } catch {
    return 0
  }
  const files = entries.filter(entry => entry.kind === 'file' && entry.name.endsWith(SUFFIX))
  let total = files.reduce((sum, file) => sum + file.size, 0)
  if (total <= LIMIT_BYTES) return 0
  const doomed: string[] = []
  for (const file of [...files].sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= KEEP_BYTES) break
    doomed.push(`${where.dir}${where.sep}${file.name}`)
    total -= file.size
  }
  await remove($, doomed)
  return doomed.length
}
