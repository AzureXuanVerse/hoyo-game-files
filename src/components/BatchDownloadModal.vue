<script setup lang="ts">
import type { BatchSource, FileBrowserSource, GameFileRecord } from '@/types'
import { useDownload } from '@/store/download'
import { formatBytes } from '@/utils/file'

const props = defineProps<{
  gameId: string
  paths: Set<string>
  sourceA: FileBrowserSource
  sourceB: FileBrowserSource | null
}>()
const emit = defineEmits<{ close: [], started: [] }>()
const download = useDownload()
const dialog = ref<HTMLDialogElement>()
const side = ref(props.sourceB ? 'B' : 'A')
const preferred = ref<BatchSource>('chunk')
const overwrite = ref(false)
const error = ref('')
const choosing = ref(false)
const picker = (window as Window & {
  showDirectoryPicker?: (options: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle>
}).showDirectoryPicker?.bind(window)

onMounted(() => dialog.value?.showModal())

const source = computed(() => side.value === 'B' && props.sourceB ? props.sourceB : props.sourceA)
const selection = computed(() => {
  const { files, hasChunk, decompressedPath } = source.value
  const index = new Map(files.map(file => [file.remoteName, file]))
  const included: GameFileRecord[] = []
  const excluded: string[] = []
  let size = 0
  for (const path of props.paths) {
    const file = index.get(path)
    if (!file) {
      excluded.push(`${path} · 所选版本不存在`)
    }
    else if (!hasChunk && !decompressedPath && !file.zipSource) {
      excluded.push(`${path} · 无可用来源`)
    }
    else {
      included.push(toRaw(file))
      size += file.fileSize
    }
  }
  return { included, excluded, size }
})

async function start() {
  if (!picker || choosing.value || !selection.value.included.length)
    return
  error.value = ''
  choosing.value = true
  const { version, hasChunk, decompressedPath } = source.value
  const request = {
    gameId: props.gameId,
    files: selection.value.included,
    version,
    hasChunk,
    decompressedPath,
    preferred: preferred.value,
    overwrite: overwrite.value,
  }
  try {
    const directory = await picker({ mode: 'readwrite' })
    if (!dialog.value?.open)
      return
    download.addBatch({ ...request, directory })
    emit('started')
    emit('close')
  }
  catch (e) {
    if (!(e instanceof DOMException && e.name === 'AbortError'))
      error.value = '无法写入目录，请检查浏览器权限或选择其他目录。'
  }
  finally {
    choosing.value = false
  }
}
</script>

<template>
  <dialog
    ref="dialog"
    class="m-auto max-h-[90dvh] w-[min(28rem,92vw)] overflow-auto rounded-2xl border border-gray-200 bg-white p-5 text-sm text-gray-700 shadow-xl backdrop:bg-black/40 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200"
    aria-label="批量下载"
    @cancel.prevent="emit('close')"
  >
    <div class="mb-5 flex items-center justify-between">
      <h2 class="flex items-center gap-2 text-base font-semibold">
        <LucideDownload class="size-5 text-blue-500" />批量下载
      </h2>
      <button aria-label="关闭" @click="emit('close')">
        <LucideX class="size-4" />
      </button>
    </div>
    <div class="grid grid-cols-[auto_1fr] items-center gap-x-5 gap-y-3">
      <template v-if="sourceB">
        <span>下载版本</span>
        <div class="flex flex-wrap gap-4">
          <label><input v-model="side" type="radio" value="A"> A · {{ sourceA.version }}</label>
          <label><input v-model="side" type="radio" value="B"> B · {{ sourceB.version }}</label>
        </div>
      </template>
      <label for="batch-source">优先来源</label>
      <select id="batch-source" v-model="preferred" class="rounded-lg border border-gray-200 p-2 dark:border-gray-700 dark:bg-gray-800">
        <option value="chunk">
          Chunk 下载
        </option>
        <option value="direct">
          文件直链
        </option>
        <option value="zip">
          ZIP 提取
        </option>
      </select>
      <label for="batch-existing">已有文件</label>
      <select id="batch-existing" v-model="overwrite" class="rounded-lg border border-gray-200 p-2 dark:border-gray-700 dark:bg-gray-800">
        <option :value="false">
          跳过
        </option>
        <option :value="true">
          覆盖
        </option>
      </select>
    </div>
    <p class="my-3 text-xs text-gray-500 dark:text-gray-400">
      优先来源不可用时自动切换。文件将按原始路径保存到所选目录。
    </p>
    <div class="space-y-2 rounded-lg bg-gray-50 p-3 dark:bg-gray-800">
      <p>已选 {{ paths.size }} 项 · 可下载 {{ selection.included.length }} 项（{{ formatBytes(selection.size) }}）</p>
      <details v-if="selection.excluded.length">
        <summary class="cursor-pointer text-amber-600 dark:text-amber-400">
          已排除 {{ selection.excluded.length }} 项
        </summary>
        <ul class="max-h-36 space-y-1 overflow-y-auto pt-2 text-xs break-all">
          <li v-for="item in selection.excluded" :key="item">
            {{ item }}
          </li>
        </ul>
      </details>
    </div>
    <p v-if="!picker || error" role="alert" class="mt-3 text-xs text-red-500">
      {{ !picker ? '当前环境不支持目录写入，请使用桌面版 Chrome 或 Edge 并通过 HTTPS 访问。' : error }}
    </p>
    <div class="mt-5 flex justify-end gap-3">
      <button class="rounded-lg px-3 py-2 hover:bg-gray-100 dark:hover:bg-gray-800" @click="emit('close')">
        取消
      </button>
      <button class="rounded-lg bg-blue-600 px-4 py-2 text-white hover:bg-blue-700 disabled:opacity-50" :disabled="!picker || choosing || !selection.included.length" @click="start">
        选择目录并下载
      </button>
    </div>
  </dialog>
</template>
