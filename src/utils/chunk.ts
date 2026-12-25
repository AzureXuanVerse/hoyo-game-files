import type { ParsedChunk } from '@/types'
import { toRequestUrl } from '@/utils/request'
import { decodeZstd } from '@/utils/zstdWorker'

const CHUNK_CONCURRENCY = 4
const RETRY_DELAYS_MS = [500, 1000, 2000]

function waitForRetry(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function fetchChunk(url: string, signal: AbortSignal): Promise<Uint8Array> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    let retryable = true
    try {
      const res = await fetch(url, { signal })
      if (!res.ok) {
        retryable = res.status === 408 || res.status === 429 || res.status >= 500
        void res.body?.cancel().catch(() => {})
        throw new Error(`Chunk 下载失败：${res.status}`)
      }
      return new Uint8Array(await res.arrayBuffer())
    }
    catch (error) {
      if (!retryable || signal.aborted || (error instanceof Error && error.name === 'AbortError') || attempt >= RETRY_DELAYS_MS.length)
        throw error
      await waitForRetry(RETRY_DELAYS_MS[attempt], signal)
    }
  }
}

export interface DownloadChunksOptions {
  /** 从第几个 chunk 开始消费（默认 0） */
  startIndex?: number
  /** 首个 chunk 解压后跳过的前导字节数（seek 到 chunk 内部偏移时使用） */
  skipBytes?: number
}

export async function downloadChunks(
  chunks: ParsedChunk[],
  chunkUrlPrefix: string,
  signal: AbortSignal,
  onChunk: (decompressed: Uint8Array, index: number, total: number) => void | Promise<void>,
  options: DownloadChunksOptions = {},
): Promise<void> {
  const total = chunks.length
  const controller = new AbortController()
  const fetchSignal = AbortSignal.any([signal, controller.signal])
  const startIndex = options.startIndex ?? 0
  const readyChunks = new Map<number, Uint8Array>()
  const stateWaiters: Array<() => void> = []
  let nextFetchIndex = startIndex
  let nextConsumeIndex = startIndex
  let skipBytes = options.skipBytes ?? 0
  let activeFetches = 0
  let fatalError: Error | null = null

  function notifyStateChange() {
    while (stateWaiters.length)
      stateWaiters.shift()?.()
  }

  function toError(error: unknown) {
    return error instanceof Error ? error : new Error(String(error))
  }

  function pumpFetches() {
    while (
      !fetchSignal.aborted
      && !fatalError
      && nextFetchIndex < total
      && activeFetches + readyChunks.size < CHUNK_CONCURRENCY
    ) {
      const index = nextFetchIndex++
      const chunk = chunks[index]
      activeFetches++

      // 重试期间保留当前并发名额，避免重复调度或乱序消费。
      fetchChunk(toRequestUrl(`${chunkUrlPrefix}/${chunk.id}`), fetchSignal)
        .then((compressed) => {
          readyChunks.set(index, compressed)
        })
        .catch((error) => {
          if (!fatalError) {
            fatalError = toError(error)
            controller.abort()
          }
        })
        .finally(() => {
          activeFetches--
          notifyStateChange()
          if (!fatalError)
            pumpFetches()
        })
    }
  }

  async function waitForStateChange() {
    if (signal.aborted)
      return

    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout>
      let onStateChange: () => void
      let onAbort: () => void

      const cleanup = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        const index = stateWaiters.indexOf(onStateChange)
        if (index >= 0)
          stateWaiters.splice(index, 1)
      }

      onStateChange = () => {
        cleanup()
        resolve()
      }
      onAbort = () => {
        cleanup()
        resolve()
      }
      timer = setTimeout(() => {
        cleanup()
        resolve()
      }, 120)

      stateWaiters.push(onStateChange)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  try {
    pumpFetches()

    while (nextConsumeIndex < total) {
      if (signal.aborted)
        return
      if (fatalError)
        throw fatalError

      const compressed = readyChunks.get(nextConsumeIndex)
      if (!compressed) {
        if (activeFetches === 0 && nextFetchIndex >= total)
          throw new Error('Chunk 下载中断')

        await waitForStateChange()
        continue
      }

      readyChunks.delete(nextConsumeIndex)
      pumpFetches()

      let decompressed = await decodeZstd(compressed, chunks[nextConsumeIndex].uncompressedSize)
      if (skipBytes > 0) {
        if (skipBytes >= decompressed.length) {
          skipBytes -= decompressed.length
          nextConsumeIndex++
          continue
        }
        decompressed = decompressed.slice(skipBytes)
        skipBytes = 0
      }
      await onChunk(decompressed, nextConsumeIndex, total)
      nextConsumeIndex++
    }
  }
  finally {
    controller.abort()
  }
}
