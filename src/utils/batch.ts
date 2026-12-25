import type { BatchProgress, BatchRequest, BatchSource, GameFileRecord, ParsedFile } from '@/types'
import { fetchChunkInfo } from '@/api/files'
import { downloadChunks } from '@/utils/chunk'
import { fetchAndParseManifest } from '@/utils/manifest'
import { toRequestUrl } from '@/utils/request'
import { getZipDirCacheKey, openZipStream } from '@/utils/zip'

type Write = (bytes: Uint8Array) => Promise<void>

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

// 按需扫描下一份清单，只保留本批需要的条目。
function createChunkReader(request: BatchRequest, signal: AbortSignal) {
  const { gameId, version, files } = request
  const wanted = new Set(files.map(file => file.remoteName))
  const index = new Map<string, { file: ParsedFile, prefix: string }>()
  let lastError = '清单中未找到文件'

  async function* scan() {
    const { manifests } = await fetchChunkInfo(gameId, version, signal).catch((error) => {
      lastError = message(error)
      throw error
    })
    for (const m of manifests) {
      signal.throwIfAborted()
      try {
        const key = `${gameId}_${version}_${m.manifest.id}`
        const url = `${m.manifest_download.url_prefix}/${m.manifest.id}`
        const parsed = await fetchAndParseManifest(url, key, Number(m.manifest.uncompressed_size), signal)
        for (const file of parsed.files) {
          if (wanted.delete(file.path))
            index.set(file.path, { file, prefix: m.chunk_download.url_prefix })
        }
      }
      catch (error) {
        signal.throwIfAborted()
        lastError = message(error)
      }
      yield
    }
  }

  const scanner = scan()
  return async (path: string, write: Write) => {
    while (!index.has(path)) {
      if ((await scanner.next()).done)
        throw new Error(lastError)
    }
    const { file, prefix } = index.get(path)!
    const chunks = [...file.chunks].sort((a, b) => a.offset - b.offset)
    const attempt = new AbortController()
    try {
      await downloadChunks(chunks, prefix, AbortSignal.any([signal, attempt.signal]), write)
    }
    finally {
      attempt.abort()
    }
  }
}

function createReaders(request: BatchRequest, signal: AbortSignal) {
  const { gameId, version, decompressedPath } = request
  let readChunk: ReturnType<typeof createChunkReader> | undefined
  const archives = new Map<string, ReturnType<typeof openZipStream>>()

  async function read(source: BatchSource, file: GameFileRecord, write: Write) {
    const path = file.remoteName
    if (source === 'chunk') {
      readChunk ??= createChunkReader(request, signal)
      return readChunk(path, write)
    }
    if (source === 'zip') {
      const parts = file.zipSource!.parts
      const key = getZipDirCacheKey(gameId, version, parts)
      if (!archives.has(key))
        archives.set(key, openZipStream(parts, key, signal))
      const archive = await archives.get(key)!
      return archive.stream(path, write)
    }

    const url = `${decompressedPath!.replace(/\/$/, '')}/${path.split('/').map(encodeURIComponent).join('/')}`
    const res = await fetch(toRequestUrl(url), { signal })
    if (!res.ok || !res.body)
      throw new Error(`HTTP ${res.status}`)
    await res.body.pipeTo(new WritableStream({ write }), { signal })
  }

  async function close() {
    await Promise.allSettled([...archives.values()].map(async archive => (await archive).close()))
  }
  return { read, close }
}

const sources: BatchSource[] = ['chunk', 'direct', 'zip']
const labels = { chunk: 'Chunk', direct: '直链', zip: 'ZIP' }

async function saveFile(
  request: BatchRequest,
  file: GameFileRecord,
  signal: AbortSignal,
  read: ReturnType<typeof createReaders>['read'],
  progress: (fraction: number) => void,
) {
  const parts = file.remoteName.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\:]/.test(part)))
    throw new Error('无效的文件路径')

  const name = parts.pop()!
  let dir = request.directory
  for (const part of parts) {
    signal.throwIfAborted()
    dir = await dir.getDirectoryHandle(part, { create: true })
  }

  let handle: FileSystemFileHandle | undefined
  try {
    handle = await dir.getFileHandle(name)
    if (!request.overwrite)
      return 'skipped'
  }
  catch (error) {
    if (!(error instanceof DOMException && error.name === 'NotFoundError'))
      throw error
  }

  const available = { chunk: request.hasChunk, direct: !!request.decompressedPath, zip: !!file.zipSource }
  const order = [request.preferred, ...sources.filter(s => s !== request.preferred)]
  const errors: string[] = []
  const existed = !!handle
  let committed = false
  try {
    for (const source of order) {
      if (!available[source])
        continue
      signal.throwIfAborted()
      handle ??= await dir.getFileHandle(name, { create: true })
      const stream = await handle.createWritable()
      let received = 0
      let localError = false
      try {
        signal.throwIfAborted()
        await read(source, file, async (bytes) => {
          signal.throwIfAborted()
          try {
            await stream.write(bytes as Uint8Array<ArrayBuffer>)
          }
          catch (error) {
            localError = true
            throw error
          }
          received += bytes.length
          if (file.fileSize)
            progress(received / file.fileSize)
        })
        signal.throwIfAborted()
        if (received !== Number(file.fileSize))
          throw new Error(`文件大小不符（${received}/${file.fileSize}）`)
        localError = true
        await stream.close()
        committed = true
        return 'completed'
      }
      catch (error) {
        await stream.abort().catch(() => {})
        signal.throwIfAborted()
        if (localError)
          throw error
        errors.push(`${labels[source]}：${message(error)}`)
      }
    }
    throw new Error(errors.join('；') || '无可用下载来源')
  }
  finally {
    // createWritable 中止后，新建的空文件会留在磁盘，不能让下次下载误跳过。
    if (!existed && !committed && handle && (await handle.getFile()).size === 0)
      await dir.removeEntry(name)
  }
}

export async function runBatch(
  request: BatchRequest,
  batch: BatchProgress,
  signal: AbortSignal,
  setProgress: (value: number) => void,
) {
  const readers = createReaders(request, signal)
  try {
    for (const [i, file] of request.files.entries()) {
      signal.throwIfAborted()
      batch.current = file.remoteName
      try {
        const result = await saveFile(request, file, signal, readers.read, fraction =>
          setProgress((i + Math.min(fraction, 1)) / batch.total * 100))
        batch[result]++
      }
      catch (error) {
        signal.throwIfAborted()
        batch.failures.push({ path: file.remoteName, reason: message(error) })
      }
      setProgress((i + 1) / batch.total * 100)
    }
  }
  finally {
    batch.current = ''
    await readers.close()
  }
}
