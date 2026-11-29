import { NativeModules } from 'react-native'

const { SilenceDetector } = NativeModules

export type SilenceRange = [number, number]

/**
 * 调用原生模块解码本地音频文件，返回静音段时间轴（秒）。
 * 原生层已对任何异常兜底，这里再包一层 catch 保证 JS 侧永不因它崩溃。
 */
export const detectSilenceRanges = async(filePath: string): Promise<SilenceRange[]> => {
  try {
    const ranges = await SilenceDetector.detect(filePath)
    if (!Array.isArray(ranges)) return []
    return ranges.filter((r: any) => Array.isArray(r) && r.length >= 2 && Number.isFinite(r[0]) && Number.isFinite(r[1]))
  } catch {
    return []
  }
}
