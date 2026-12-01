import { NativeModules } from 'react-native'

const { DownloadModule } = NativeModules

export const publishToDownloads = async(privatePath: string, displayName: string): Promise<string> => {
  if (!DownloadModule) return ''
  try {
    return await DownloadModule.publishToDownloads(privatePath, displayName)
  } catch {
    return ''
  }
}

export const deleteFromDownloads = async(displayName: string): Promise<void> => {
  if (!DownloadModule) return
  try {
    await DownloadModule.deleteFromDownloads(displayName)
  } catch {
    // 忽略：公共副本可能本就不存在
  }
}
