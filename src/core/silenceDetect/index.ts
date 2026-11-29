import { getData, saveData } from '@/plugins/storage'
import { downloadFile, existsFile, mkdir, temporaryDirectoryPath, extname, unlink } from '@/utils/fs'
import { detectSilenceRanges, type SilenceRange } from '@/utils/nativeModules/silenceDetector'
import { storageDataPrefix } from '@/config/constant'

// 图片样式版：真实音频波形静音检测
// 流程：为当前歌曲准备一个本地可解码的音频文件 → 原生解码扫描静音段 → 按歌曲 id 落盘缓存。
// 在线歌曲会把音频下载到临时目录（仅首次，之后走缓存）；本地歌曲直接用原文件路径。

const CACHE_DIR = `${temporaryDirectoryPath}/silence_detect`

// 内存缓存：id -> 静音段时间轴（秒）。避免每次轮询都读盘。
const memoryCache = new Map<string, SilenceRange[]>()
// 正在分析中的 id，防止同一首歌重复下载/解码
const analyzing = new Set<string>()
// 已知无静音段的 id（避免每次切歌都重新下载分析整首歌）
const noSilenceIds = new Set<string>()

const storageKey = (id: string) => `${storageDataPrefix.silenceRanges}${id}`

// 文件名安全化
const safeFileName = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120)

/**
 * 取某首歌的静音段时间轴（仅内存）。播放轮询高频调用，必须同步无 IO。
 */
export const getSilenceRanges = (id: string | null): SilenceRange[] => {
  if (!id) return []
  return memoryCache.get(id) ?? []
}

/**
 * 判断某个时间点是否落在静音段内，命中则返回该段（含起点/终点），否则 null。
 */
export const getSilenceRangeAt = (id: string | null, timeSec: number): SilenceRange | null => {
  const ranges = getSilenceRanges(id)
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i]
    if (timeSec >= range[0] && timeSec < range[1]) return range
  }
  return null
}

/**
 * 启动时把落盘过的静音段缓存载入内存（id 已在 cache 目录留下标记文件）。
 * 为避免一次性读太多，这里只重建"哪些 id 有缓存"的索引，真正的时间轴在首次用到时按需读盘。
 */
export const initSilenceDetect = async() => {
  // 目前没有需要预先载入的数据；保留钩子以便后续扩展。
}

const readDiskCache = async(id: string): Promise<SilenceRange[] | null> => {
  try {
    const data = await getData<SilenceRange[]>(storageKey(id))
    if (Array.isArray(data)) return data
  } catch { /* ignore */ }
  return null
}

const writeDiskCache = async(id: string, ranges: SilenceRange[]) => {
  try {
    await saveData(storageKey(id), ranges)
  } catch { /* ignore */ }
}

/**
 * 把 URL 规整为原生可解码的本地文件路径。
 * - file:// 开头：去掉协议
 * - / 开头：本地绝对路径
 * - http(s)：由调用方决定是否下载
 */
const normalizeLocalPath = (url: string): string | null => {
  if (url.startsWith('file://')) return url.slice(7)
  if (url.startsWith('/')) return url
  return null
}

/**
 * 确保某首歌的静音段时间轴已就绪。异步、幂等、失败静默。
 * @param id 歌曲 id
 * @param url 当前播放 url（在线 http 或本地 file/path）
 */
export const ensureSilenceRanges = async(id: string | null, url: string): Promise<void> => {
  if (!id || !url) return
  if (analyzing.has(id)) return
  // 内存命中
  if (memoryCache.has(id) || noSilenceIds.has(id)) return

  analyzing.add(id)
  let tempFilePath = ''
  try {
    // 先读落盘缓存
    const cached = await readDiskCache(id)
    if (cached != null) {
      memoryCache.set(id, cached)
      if (cached.length == 0) noSilenceIds.add(id)
      return
    }

    // 准备本地可解码文件
    let filePath = normalizeLocalPath(url)
    if (!filePath) {
      // 在线音频：下载到临时目录
      if (!url.startsWith('http://') && !url.startsWith('https://')) return
      await mkdir(CACHE_DIR)
      const ext = extname(url.split('?')[0]) || 'mp3'
      tempFilePath = `${CACHE_DIR}/${safeFileName(id)}.${ext}`
      // 若已存在（上次下载未完成清理），跳过下载直接分析
      if (!await existsFile(tempFilePath)) {
        const result = await new Promise<{ statusCode: number }>((resolve, reject) => {
          const job = downloadFile(url, tempFilePath)
          job.promise.then((res: { statusCode: number }) => {
            resolve(res)
          }).catch(reject)
        })
        if (result.statusCode < 200 || result.statusCode >= 300) throw new Error(`download ${result.statusCode}`)
      }
      filePath = tempFilePath
    }

    const ranges = await detectSilenceRanges(filePath)
    memoryCache.set(id, ranges)
    await writeDiskCache(id, ranges)
    if (ranges.length == 0) noSilenceIds.add(id)
  } catch {
    // 分析失败：不写缓存，下次切歌可重试
  } finally {
    analyzing.delete(id)
    // 清理临时下载文件（释放空间；缓存已落盘，无需保留音频）
    if (tempFilePath) {
      void unlink(tempFilePath).catch(() => {})
    }
  }
}
