/**
 * 通用歌曲列表排序工具
 * 支持：默认顺序 / 歌曲名 / 艺术家 / 时长，升序 / 降序
 * 排序返回新数组，不改动原数组
 */
import { getData, saveData } from '@/plugins/storage'

export type ListSortField = 'original' | 'name' | 'singer' | 'time'
export type ListSortType = 'up' | 'down'

export interface ListSortInfo {
  field: ListSortField
  type: ListSortType
}

const getIntv = (musicInfo: LX.Music.MusicInfo): number => {
  if (!musicInfo.interval) return 0
  let intv = 0
  let unit = 1
  const arr = musicInfo.interval.split(':')
  while (arr.length) {
    intv += parseInt(arr.pop()!) * unit
    unit *= 60
  }
  return intv
}

/**
 * 对歌曲列表排序，返回新数组
 * @param list 歌曲列表
 * @param field 排序字段：original 默认顺序 / name 歌曲名 / singer 艺术家 / time 时长
 * @param type 排序方向：up 升序 / down 降序
 * @param localeId 排序语言
 */
export const sortMusicList = <T extends LX.Music.MusicInfo>(
  list: T[],
  field: ListSortField,
  type: ListSortType,
  localeId = 'zh-CN',
): T[] => {
  const result = [...list]
  const locale = localeId.replaceAll('_', '-')

  // 默认顺序：升序保持原样，降序反转
  if (field == 'original') {
    return type == 'down' ? result.reverse() : result
  }

  const dir = type == 'up' ? 1 : -1

  if (field == 'time') {
    result.sort((a, b) => {
      if (a.interval == null) return b.interval == null ? 0 : dir
      if (b.interval == null) return -dir
      return (getIntv(a) - getIntv(b)) * dir
    })
  } else {
    result.sort((a, b) => {
      const av = a[field]
      const bv = b[field]
      if (av == null) return bv == null ? 0 : dir
      if (bv == null) return -dir
      return av.localeCompare(bv, locale) * dir
    })
  }

  return result
}

const LIST_SORT_INFO_KEY = '@list_sort_info'

/** 读取用户上次选择的列表排序方式 */
export const getListSortInfo = async(): Promise<ListSortInfo | null> => {
  return getData<ListSortInfo>(LIST_SORT_INFO_KEY)
}

/** 保存用户选择的列表排序方式 */
export const saveListSortInfo = async(info: ListSortInfo) => {
  await saveData(LIST_SORT_INFO_KEY, info)
}

/** 恢复默认顺序（升序） */
export const defaultSortInfo: ListSortInfo = { field: 'original', type: 'up' }
