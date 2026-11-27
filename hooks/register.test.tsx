import { expect, mock, test } from 'claude-code/testing'

import { decodeBase64, sniff } from './image'
import { LIMIT_BYTES, thumbName } from './thumbs'

const TOOL = 'mcp__image-pane__show_image'
// 1x1 的 PNG
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const ran = (stdout: string, exitCode = 0, stderr = '') => ({
  value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false },
})
const FILE_EXISTS = { value: true }
const TOO_BIG = PNG.slice(0, 40) + 'A'.repeat(140000)

const row = (id: string, surface: 'vscode' | 'terminal', extra: object = {}) =>
  ({
    plugin: 'image-pane',
    component: 'ToolUse',
    requestId: id,
    surface,
    props: {
      tool_use_id: id,
      tool: TOOL,
      input: { path: 'a.png', caption: '說明' },
      isRunning: false,
      isErrored: false,
      isInterrupted: false,
      ...extra,
    },
  }) as never

test('認得各種圖片的格式與尺寸', () => {
  const png = sniff(decodeBase64(PNG))
  expect(png).toEqual({ mime: 'image/png', width: 1, height: 1 })

  const gif = new Uint8Array(13)
  gif.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0x00, 0x20, 0x00])
  expect(sniff(gif)).toEqual({ mime: 'image/gif', width: 16, height: 32 })

  const bmp = new Uint8Array(30)
  bmp.set([0x42, 0x4d])
  bmp.set([0x40, 0x01, 0, 0], 18)
  // 由上往下存的 BMP 高度是負數
  bmp.set([0x38, 0xff, 0xff, 0xff], 22)
  expect(sniff(bmp)).toEqual({ mime: 'image/bmp', width: 320, height: 200 })

  const jpeg = new Uint8Array(40)
  jpeg.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0, 0])
  jpeg.set([0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x00, 0x02, 0x00], 8)
  expect(sniff(jpeg)).toEqual({ mime: 'image/jpeg', width: 512, height: 256 })

  const riff = (chunk: string, bytes: number[], at: number) => {
    const b = new Uint8Array(40)
    b.set([...'RIFF'].map(c => c.charCodeAt(0)))
    b.set([...`WEBP${chunk}`].map(c => c.charCodeAt(0)), 8)
    b.set(bytes, at)
    return b
  }
  expect(sniff(riff('VP8 ', [0x40, 0x01, 0xc8, 0x00], 26))).toEqual({ mime: 'image/webp', width: 320, height: 200 })
  expect(sniff(riff('VP8X', [0x3f, 0x01, 0x00, 0xc7, 0x00, 0x00], 24))).toEqual({
    mime: 'image/webp',
    width: 320,
    height: 200,
  })
  expect(sniff(riff('VP8L', [0x3f, 0x01, 0x20, 0x00], 21))?.width).toBe(320)

  expect(sniff(decodeBase64('QUJD'))).toBe(null)
})

test('小圖不呼叫任何外部工具', async ($, on) => {
  let processes = 0
  on('fs.exists', () => FILE_EXISTS)
  on('fs.read', () => ({ value: { base64: PNG } }))
  on('process.run', () => {
    processes += 1
    return ran('')
  })
  on('ui.invalidate', () => ({ value: undefined }))

  const answer = await $.tool.call({ tool: TOOL, path: 'a.png', caption: '說明' } as never)

  expect(String(answer.result)).toContain('1x1')
  expect(processes).toBe(0)
})

test('大圖在 Windows 用 PowerShell 縮小', async ($, on) => {
  const argv: string[][] = []
  on('fs.exists', () => FILE_EXISTS)
  on('fs.read', () => ({ value: { base64: TOO_BIG } }))
  on('env.get', () => ({ value: 'Windows_NT' }))
  on('process.run', (_, e) => {
    argv.push((e as unknown as { argv: string[] }).argv)
    return ran(PNG)
  })
  on('ui.invalidate', () => ({ value: undefined }))

  const answer = await $.tool.call({ tool: TOOL, path: 'big.png' } as never)

  expect(answer.deny).toBeUndefined()
  expect(argv[0]?.[0]).toBe('powershell.exe')
})

test('大圖在其他系統用 sh 縮小，太大就換更小的設定', async ($, on) => {
  const argv: string[][] = []
  on('fs.exists', () => FILE_EXISTS)
  on('fs.read', () => ({ value: { base64: TOO_BIG } }))
  on('env.get', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    argv.push((e as unknown as { argv: string[] }).argv)
    return ran(argv.length === 1 ? TOO_BIG : PNG)
  })
  on('ui.invalidate', () => ({ value: undefined }))

  const answer = await $.tool.call({ tool: TOOL, path: 'big.png' } as never)

  expect(answer.deny).toBeUndefined()
  expect(argv.length).toBe(2)
  expect(argv[0]?.[0]).toBe('sh')
  expect(argv[0]?.[4]).toBe('big.png')
})

test('沒有縮圖工具時說清楚要裝什麼', async ($, on) => {
  on('fs.exists', () => FILE_EXISTS)
  on('fs.read', () => ({ value: { base64: TOO_BIG } }))
  on('env.get', () => ({ value: undefined }))
  on('process.run', () => ran('', 127, 'no image tool'))

  const answer = await $.tool.call({ tool: TOOL, path: 'big.png' } as never)

  expect(answer.deny).toContain('ImageMagick')
})

test('檔案不存在時回報錯誤', async ($, on) => {
  on('fs.exists', () => ({ value: false }))

  const answer = await $.tool.call({ tool: TOOL, path: 'missing.png' } as never)

  expect(answer.deny).toContain('找不到檔案')
})

test('工具列在 VS Code 畫出嵌入的圖片，重開對話後也能重新載入', async ($, on) => {
  on('fs.exists', () => FILE_EXISTS)
  on('fs.read', () => ({ value: { base64: PNG } }))

  const ui = await $.ui.mount(row('call-after-resume', 'vscode'))

  const svg = await ui.find({ type: 'Svg' })
  expect(String(svg?.props.source)).toContain('data:image/png;base64,')
  expect((await ui.find({ type: 'Text' }))?.text).toBe('說明')
  await ui.unmount()
})

for (const [system, value, expected] of [
  ['Windows', 'Windows_NT', 'powershell.exe'],
  ['其他系統', undefined, 'sh'],
] as const) {
  test(`${system}按開啟原圖會用原本的路徑開檔`, async ($, on) => {
    const runs: string[] = []
    on('fs.exists', () => FILE_EXISTS)
    on('fs.read', () => ({ value: { base64: PNG } }))
    on('env.get', () => ({ value }))
    on('process.run', (_, e) => {
      runs.push(JSON.stringify(e))
      return ran('')
    })

    const ui = await $.ui.mount(row(`call-open-${system}`, 'vscode'))
    await ui.press({ key: 'open:a.png' })
    for (let i = 0; i < 50 && runs.length < 1; i++) await Promise.resolve()

    expect(runs.length).toBe(1)
    expect(runs[0]).toContain(expected)
    expect(runs[0]).toContain('--reuse-window')
    expect(runs[0]).toContain('a.png')
    await ui.unmount()
  })
}

test('SendUserFile 傳的圖片在 VS Code 畫成圖，其他檔案照舊', async ($, on) => {
  on('fs.exists', () => FILE_EXISTS)
  on('fs.read', () => ({ value: { base64: PNG } }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const sent = (id: string, surface: 'vscode' | 'desktop', files: string[]) =>
    ({
      plugin: 'image-pane',
      component: 'ToolUse',
      requestId: id,
      surface,
      props: {
        tool_use_id: id,
        tool: 'SendUserFile',
        input: { files, caption: '截圖', status: 'normal' },
        isRunning: false,
        isErrored: false,
        isInterrupted: false,
      },
    }) as never

  const picture = await $.ui.mount(sent('s1', 'vscode', ['shot.png', 'notes.txt']))
  expect(String((await picture.find({ type: 'Svg' }))?.props.source)).toContain('data:image/png;base64,')
  expect((await picture.find({ type: 'Text' }))?.text).toBe('截圖')
  await picture.unmount()

  for (const other of [sent('s2', 'vscode', ['report.pdf']), sent('s3', 'desktop', ['shot.png'])]) {
    const ui = await $.ui.mount(other)
    expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
    await ui.unmount()
  }
})

test('原檔不見了就回到原本的工具列', async ($, on) => {
  on('fs.exists', () => ({ value: false }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })

  const ui = await $.ui.mount(row('gone', 'vscode', { tool: 'SendUserFile', input: { files: ['gone.png'] } }))

  expect(await ui.find({ type: 'Svg' })).toBeUndefined()
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

test('終端機與別的工具都留給原本的畫法', async ($, on) => {
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })

  for (const mounted of [row('t1', 'terminal'), row('t2', 'vscode', { tool: 'Bash' })]) {
    const ui = await $.ui.mount(mounted)
    expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
    await ui.unmount()
  }
})

const DATA = 'D:\\plugin-data'
// 測試環境會把路徑改成本機格式：Windows 把 /plugin-data 補上磁碟代號，
// 其他系統把 D:\plugin-data 當成相對路徑補上工作目錄，所以只比對插件資料夾以下的部分
const fromData = (path: string) => path.replace(/\\/g, '/').replace(/^.*plugin-data\//, '')
const keptRow = (id: string, file: string) =>
  ({
    plugin: 'image-pane',
    component: 'ToolUse',
    requestId: id,
    surface: 'vscode',
    props: {
      tool_use_id: id,
      tool: 'SendUserFile',
      input: { files: [file], caption: '截圖', status: 'normal' },
      isRunning: false,
      isErrored: false,
      isInterrupted: false,
    },
  }) as never
const pathOf = (e: unknown) => (e as { path: string }).path

test('畫過的圖會存一份縮圖，存的位置在插件資料夾', async ($, on) => {
  const written = new Map<string, string>()
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: DATA } }))
  on('fs.exists', () => FILE_EXISTS)
  on('fs.read', (_, e) => {
    const path = pathOf(e)
    const text = written.get(path)
    if (path.endsWith('.json')) return text === undefined ? { deny: 'ENOENT' } : { value: text }
    return { value: { base64: PNG } }
  })
  on('fs.write', (_, e) => {
    written.set(pathOf(e), (e as unknown as { text: string }).text)
    return { value: undefined }
  })

  const ui = await $.ui.mount(keptRow('keep-1', 'C:\\tmp\\shot.png'))

  expect(String((await ui.find({ type: 'Svg' }))?.props.source)).toContain('data:image/png;base64,')
  expect([...written.keys()].map(fromData)).toEqual([`thumbs/${thumbName('keep-1', 'C:\\tmp\\shot.png')}`])
  expect(JSON.parse([...written.values()][0] ?? '{}')).toMatchObject({
    v: 1,
    path: 'C:\\tmp\\shot.png',
    width: 1,
    height: 1,
  })
  await ui.unmount()
})

test('原檔被清掉後改畫保存的縮圖，不顯示開啟原圖', async ($, on) => {
  let originalReads = 0
  // 上一次開對話時存下的縮圖
  const kept = new Map([
    [
      `thumbs/${thumbName('keep-2', 'C:\\tmp\\gone.png')}`,
      JSON.stringify({ v: 1, path: 'C:\\tmp\\gone.png', svg: '<svg xmlns="http://www.w3.org/2000/svg"/>', width: 5, height: 7 }),
    ],
  ])
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: DATA } }))
  on('fs.exists', () => ({ value: false }))
  on('fs.read', (_, e) => {
    const path = pathOf(e)
    if (!path.endsWith('.json')) originalReads += 1
    const text = kept.get(fromData(path))
    return text === undefined ? { deny: 'ENOENT' } : { value: text }
  })

  const ui = await $.ui.mount(keptRow('keep-2', 'C:\\tmp\\gone.png'))

  expect(String((await ui.find({ type: 'Svg' }))?.props.source)).toContain('<svg')
  expect((await ui.find({ type: 'Text', text: '原檔已不在，這是保存的縮圖' }))?.text).toBe('原檔已不在，這是保存的縮圖')
  expect(await ui.find({ type: 'Button' })).toBeUndefined()
  expect(originalReads).toBe(0)
  await ui.unmount()
})

test('拿不到插件資料夾就不存縮圖，照樣畫圖', async ($, on) => {
  let writes = 0
  on('process.hookEnv', () => ({ value: {} }))
  on('fs.exists', () => FILE_EXISTS)
  on('fs.read', () => ({ value: { base64: PNG } }))
  on('fs.write', () => {
    writes += 1
    return { value: undefined }
  })

  const ui = await $.ui.mount(keptRow('keep-none', 'shot.png'))

  expect(String((await ui.find({ type: 'Svg' }))?.props.source)).toContain('data:image/png;base64,')
  expect(writes).toBe(0)
  await ui.unmount()
})

for (const [system, value, expected, data] of [
  ['Windows', 'Windows_NT', 'powershell.exe', DATA],
  ['其他系統', undefined, 'sh', '/plugin-data'],
] as const) {
  test(`${system}保存的縮圖超過上限就從最舊的刪起`, async ($, on) => {
    const runs: string[] = []
    const lists: string[] = []
    const third = Math.floor(LIMIT_BYTES * 0.45)
    const entry = (name: string, size: number, mtimeMs: number) =>
      ({ name, kind: 'file', size, mtimeMs, isLink: false }) as const
    let files = [
      entry('new.json', third, 3),
      entry('old.json', third, 1),
      entry('mid.json', third, 2),
      entry('notes.txt', LIMIT_BYTES * 3, 0),
    ]
    const clock = mock.clock(on)
    on('session.start', () => ({ cwd: 'C:\\work' }) as never)
    on('tool.register', () => ({ value: { tool: TOOL } }))
    on('command.register', () => ({ value: { command: 'img' } }))
    on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: data } }))
    on('env.get', () => ({ value }))
    on('fs.list', (_, e) => {
      lists.push(pathOf(e))
      return { value: files }
    })
    on('process.run', (_, e) => {
      runs.push(JSON.stringify(e))
      return ran('')
    })

    await $.session.start({ cwd: 'C:\\work', surface: 'vscode', isInteractive: true })
    await clock.advance(29000)
    expect(lists.length).toBe(0)
    await clock.advance(2000)

    expect(lists.map(fromData)).toEqual(['thumbs'])
    expect(runs.length).toBe(1)
    expect(runs[0]).toContain(expected)
    expect(runs[0]).toContain('old.json')
    expect(runs[0]).not.toContain('mid.json')
    expect(runs[0]).not.toContain('notes.txt')

    // 之後每十分鐘看一次，沒超過就不刪
    files = files.slice(0, 1)
    await clock.advance(10 * 60 * 1000)
    expect(lists.length).toBe(2)
    expect(runs.length).toBe(1)
  })
}

const SHOT = 'C:\\shots\\desk2.png'
const readRow = (id: string, surface: 'vscode' | 'desktop' = 'vscode', file = SHOT) =>
  ({
    plugin: 'image-pane',
    component: 'ToolUse',
    requestId: id,
    surface,
    props: {
      tool_use_id: id,
      tool: 'Read',
      input: { file_path: file },
      isRunning: false,
      isErrored: false,
      isInterrupted: false,
      // VS Code 只給結果裡的文字，圖片不在這裡
      output: '',
    },
  }) as never
const readAnswer = (base64: string) => ({
  result: { type: 'image', file: { base64, type: 'image/png', originalSize: 70 } },
})
const engineRow = (on: Parameters<Parameters<typeof test>[1]>[1]) =>
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
// 縮圖在背景存，等它寫完
const settle = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await Promise.resolve()
}

test('Read 讀圖時存下 Claude 看到的那張，VS Code 那列下面畫出來', async ($, on) => {
  const written = new Map<string, string>()
  let id = ''
  let redrawn = 0
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: DATA } }))
  on('tool.call', (_, e) => {
    id = (e as { tool_use_id?: string }).tool_use_id ?? ''
    return readAnswer(PNG) as never
  })
  on('fs.exists', () => FILE_EXISTS)
  on('fs.write', (_, e) => {
    written.set(pathOf(e), (e as unknown as { text: string }).text)
    return { value: undefined }
  })
  on('ui.invalidate', () => {
    redrawn += 1
    return { value: undefined }
  })
  engineRow(on)

  const answer = await $.tool.call({ tool: 'Read', file_path: SHOT } as never)
  // 存好後會叫畫面重畫
  await settle(() => redrawn > 0)

  expect(answer.result).toMatchObject({ type: 'image' })
  expect(id).not.toBe('')
  expect([...written.keys()].map(fromData)).toEqual([`thumbs/${thumbName(id, SHOT)}`])
  expect(JSON.parse([...written.values()][0] ?? '{}')).toMatchObject({ v: 1, path: SHOT, width: 1, height: 1 })

  const ui = await $.ui.mount(readRow(id))
  expect((await ui.find({ type: 'Text', text: 'engine' }))?.text).toBe('engine')
  expect(String((await ui.find({ type: 'Svg' }))?.props.source)).toContain('data:image/png;base64,')
  expect((await ui.find({ type: 'Button', text: '開啟檔案' }))?.text).toBe('開啟檔案')
  await ui.unmount()
})

for (const [system, value, expected] of [
  ['Windows', 'Windows_NT', 'powershell.exe'],
  ['其他系統', undefined, 'sh'],
] as const) {
  test(`${system} Read 的大圖從標準輸入送去縮，不讀原檔`, async ($, on) => {
    const runs: { argv: string[]; init?: { stdin?: string; env?: Record<string, string> } }[] = []
    let originalReads = 0
    let writes = 0
    on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: DATA } }))
    on('tool.call', () => readAnswer(TOO_BIG) as never)
    on('env.get', () => ({ value }))
    on('fs.read', () => {
      originalReads += 1
      return { deny: 'ENOENT' }
    })
    on('fs.write', () => {
      writes += 1
      return { value: undefined }
    })
    on('process.run', (_, e) => {
      runs.push(e as never)
      return ran(PNG)
    })
    on('ui.invalidate', () => ({ value: undefined }))

    await $.tool.call({ tool: 'Read', file_path: SHOT } as never)
    await settle(() => writes > 0)

    expect(writes).toBe(1)
    expect(originalReads).toBe(0)
    expect(runs.length).toBe(1)
    expect(runs[0]?.argv[0]).toBe(expected)
    expect(runs[0]?.init?.stdin).toBe(TOO_BIG)
    if (expected === 'sh') expect(runs[0]?.argv[4]).toBe('-')
    else expect(runs[0]?.init?.env?.IMAGE_PANE_PATH).toBe('')
  })
}

test('重開對話後 Read 那列畫保存的縮圖，原檔不在就註明', async ($, on) => {
  const kept = new Map(
    ['read-old', 'read-gone'].map(id => [
      `thumbs/${thumbName(id, SHOT)}`,
      JSON.stringify({ v: 1, path: SHOT, svg: '<svg xmlns="http://www.w3.org/2000/svg"/>', width: 5, height: 7 }),
    ]),
  )
  let exists = true
  let originalReads = 0
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: DATA } }))
  on('fs.exists', () => ({ value: exists }))
  on('fs.read', (_, e) => {
    const path = pathOf(e)
    if (!path.endsWith('.json')) originalReads += 1
    const text = kept.get(fromData(path))
    return text === undefined ? { deny: 'ENOENT' } : { value: text }
  })
  engineRow(on)

  const ui = await $.ui.mount(readRow('read-old'))
  expect(String((await ui.find({ type: 'Svg' }))?.props.source)).toContain('<svg')
  expect((await ui.find({ type: 'Button', text: '開啟檔案' }))?.text).toBe('開啟檔案')
  await ui.unmount()

  exists = false
  const gone = await $.ui.mount(readRow('read-gone'))
  expect((await gone.find({ type: 'Text', text: '原檔已不在' }))?.text).toBe('原檔已不在')
  expect(await gone.find({ type: 'Button' })).toBeUndefined()
  await gone.unmount()

  // 沒存過縮圖的（例如裝外掛前讀的）不去讀原檔，那列照原樣
  exists = true
  for (const other of [readRow('read-never'), readRow('read-old', 'desktop'), readRow('read-svg', 'vscode', 'C:\\a.svg')]) {
    const row = await $.ui.mount(other)
    expect(await row.find({ type: 'Svg' })).toBeUndefined()
    expect((await row.find({ type: 'Text' }))?.text).toBe('engine')
    await row.unmount()
  }
  expect(originalReads).toBe(0)
})

test('Read 讀到的不是圖片就不存縮圖', async ($, on) => {
  let writes = 0
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: DATA } }))
  on('tool.call', () => ({ result: { type: 'text', file: { filePath: 'C:\\a.txt', content: 'hi' } } }) as never)
  on('fs.write', () => {
    writes += 1
    return { value: undefined }
  })

  const answer = await $.tool.call({ tool: 'Read', file_path: 'C:\\a.txt' } as never)
  await settle(() => writes > 0)

  expect(answer.result).toMatchObject({ type: 'text' })
  expect(writes).toBe(0)
})
