import { updateListMusics } from '@/core/list'
import { setMaxplayTime, setNowPlayTime } from '@/core/player/progress'
import { setCurrentTime, getDuration, getPosition, setPlaybackRate } from '@/plugins/player'
import { formatPlayTime2 } from '@/utils/common'
import { savePlayInfo } from '@/utils/data'
import { throttleBackgroundTimer } from '@/utils/tools'
import BackgroundTimer from 'react-native-background-timer'
import playerState from '@/store/player/state'
import settingState from '@/store/setting/state'
import { onScreenStateChange } from '@/utils/nativeModules/utils'
import { AppState } from 'react-native'
import { playNext } from '@/core/player/player'
import { initListenProgress, setListenProgress, flushListenProgress } from '@/core/listenProgress'
import { getSilenceRanges } from '@/core/silenceDetect'

// 图片样式版：静音段用「高倍速平滑掠过」代替 seek。
// ExoPlayer 的 setPlaybackParameters（TrackPlayer.setRate）立即生效、无缓冲，
// 听感上没有 seek 的停顿；同时把显示进度钉在段尾，歌词/进度条瞬间掠过静音段。
const SILENCE_FLY_RATE = 12 // 掠过静音段的倍速（12x：几秒静音零点几秒流过，几乎无感）
const SILENCE_FLY_POLL_MS = 16 // 掠过期间的高频轮询间隔（毫秒），精确捕捉段尾

const delaySavePlayInfo = throttleBackgroundTimer(() => {
  void savePlayInfo({
    time: playerState.progress.nowPlayTime,
    maxTime: playerState.progress.maxPlayTime,
    listId: playerState.playMusicInfo.listId!,
    index: playerState.playInfo.playIndex,
  })
}, 2000)

export default () => {
  // const updateMusicInfo = useCommit('list', 'updateMusicInfo')

  void initListenProgress()

  let updateTimeout: number | null = null
  let introSkippedId: string | null = ''
  let outroSkippedId: string | null = ''
  // 正在高速掠过的静音段：{ id, endSec }
  let silenceFly: { id: string | null, endSec: number } | null = null
  // 播放器的实际倍速（可能正被静音掠过临时提高），用于准确还原
  let effectiveRate = settingState.setting['player.playbackRate'] || 1

  let isScreenOn = true

  // 还原播放器倍速到用户设定值，并结束静音掠过
  // resumePolling=true 时把轮询间隔从高频恢复到正常（暂停/停止场景由调用方自行 clear）
  const resetSilenceFly = (resumePolling = false) => {
    if (!silenceFly) return
    silenceFly = null
    effectiveRate = settingState.setting['player.playbackRate'] || 1
    void setPlaybackRate(effectiveRate)
    if (resumePolling && playerState.isPlay) startUpdateTimeout(false)
  }

  const getCurrentTime = () => {
    let id = playerState.musicInfo.id
    void getPosition().then(position => {
      // 允许 position 为 0，否则刚播放时无法立即跳过片头，会延迟一轮轮询（约 1 秒）
      if (position == null || id != playerState.musicInfo.id) return

      // 图片样式版：跳过片头 / 片尾
      const skipIntro = settingState.setting['playDetail.skipIntro'] ?? 0
      const skipOutro = settingState.setting['playDetail.skipOutro'] ?? 0
      if (skipIntro > 0 && position < skipIntro) {
        // 片头：首次触发真实 seek，之后仅钳制显示进度，避免 seek 尚未生效时进度回跳到开头
        if (introSkippedId !== id) {
          introSkippedId = id
          void setCurrentTime(skipIntro)
        }
        setNowPlayTime(skipIntro)
        return
      }
      if (skipOutro > 0 && outroSkippedId !== id) {
        const maxTime = playerState.progress.maxPlayTime
        if (maxTime > skipOutro && position >= maxTime - skipOutro) {
          outroSkippedId = id
          void playNext()
          return
        }
      }

      // 图片样式版：跳过无声段落（基于真实音频波形检测出的静音段）
      const skipSilence = settingState.setting['player.skipSilence'] ?? false
      if (skipSilence) {
        // 正在高速掠过静音段：把显示进度钉在段尾，视觉/歌词瞬间跳过，
        // 音频以高速无缓冲地流过这段静音，用户听不到任何 seek 停顿。
        if (silenceFly && silenceFly.id === id) {
          if (position < silenceFly.endSec - 0.05) {
            setNowPlayTime(silenceFly.endSec)
            return
          }
          // 已掠过段尾：还原正常倍速，回到真实进度
          resetSilenceFly(true)
          setNowPlayTime(position)
        } else {
          // 真实波形检测：当前位置落入某个静音段 → 启动高速掠过
          const range = getSilenceRanges(id).find(r => position >= r[0] && position < r[1])
          if (range) {
            silenceFly = { id, endSec: range[1] }
            effectiveRate = SILENCE_FLY_RATE
            void setPlaybackRate(SILENCE_FLY_RATE)
            setNowPlayTime(range[1])
            startUpdateTimeout(false) // 切到高频轮询，精确捕捉段尾（已在本次处理，不再立即取一次）
            return
          }
        }
      } else if (silenceFly) {
        resetSilenceFly()
      }

      setNowPlayTime(position)

      // 图片样式版：记录每首歌的已听进度（用于歌曲列表进度标识），仅正常播放时记录
      if (!playerState.playMusicInfo.isTempPlay) {
        const maxTime = playerState.progress.maxPlayTime
        if (id && maxTime > 0) setListenProgress(id, position, maxTime)
      }

      if (!playerState.isPlay) return

      if (settingState.setting['player.isSavePlayTime'] && !playerState.playMusicInfo.isTempPlay && isScreenOn) {
        delaySavePlayInfo()
      }
    })
  }
  const getMaxTime = async() => {
    setMaxplayTime(await getDuration())

    if (playerState.playMusicInfo.musicInfo && 'source' in playerState.playMusicInfo.musicInfo && !playerState.playMusicInfo.musicInfo.interval) {
      // console.log(formatPlayTime2(playProgress.maxPlayTime))

      if (playerState.playMusicInfo.listId) {
        void updateListMusics([{
          id: playerState.playMusicInfo.listId,
          musicInfo: {
            ...playerState.playMusicInfo.musicInfo,
            interval: formatPlayTime2(playerState.progress.maxPlayTime),
          },
        }])
      }
    }
  }

  const clearUpdateTimeout = () => {
    if (!updateTimeout) return
    BackgroundTimer.clearInterval(updateTimeout)
    updateTimeout = null
  }
  const startUpdateTimeout = (immediate = true) => {
    clearUpdateTimeout()
    // 静音掠过期间用高频轮询，精确捕捉段尾；否则息屏降频（2 秒）记录已听进度，亮屏按实际倍速轮询
    const interval = silenceFly
      ? SILENCE_FLY_POLL_MS
      : (isScreenOn ? 1000 / effectiveRate : 2000)
    updateTimeout = BackgroundTimer.setInterval(() => {
      getCurrentTime()
    }, interval)
    if (immediate) getCurrentTime()
  }

  const setProgress = (time: number, maxTime?: number) => {
    if (!playerState.musicInfo.id) return
    // console.log('setProgress', time, maxTime)
    // 用户主动 seek：若在静音掠过中，先还原正常倍速，避免 seek 后仍处于高速状态
    if (silenceFly) resetSilenceFly(true)
    setNowPlayTime(time)
    void setCurrentTime(time)

    if (maxTime != null) setMaxplayTime(maxTime)

    // if (!isPlay) audio.play()
  }


  const handlePlay = () => {
    void getMaxTime()
    // 图片样式版：播放开始/恢复时立即跳过片头，不等轮询，消除开头 1-2 秒延迟
    const skipIntro = settingState.setting['playDetail.skipIntro'] ?? 0
    const id = playerState.musicInfo.id
    if (skipIntro > 0 && introSkippedId !== id && playerState.progress.nowPlayTime < skipIntro) {
      introSkippedId = id
      setNowPlayTime(skipIntro)
      void setCurrentTime(skipIntro)
    }
    startUpdateTimeout()
  }
  const handlePause = () => {
    // prevProgressStatus = 'paused'
    // handleSetTaskBarState(playProgress.progress, prevProgressStatus)
    // clearBufferTimeout()
    if (silenceFly) resetSilenceFly()
    clearUpdateTimeout()
  }

  const handleStop = () => {
    if (silenceFly) resetSilenceFly()
    clearUpdateTimeout()
    setNowPlayTime(0)
    setMaxplayTime(0)
    // prevProgressStatus = 'none'
    // handleSetTaskBarState(playProgress.progress, prevProgressStatus)
  }

  const handleError = () => {
    // if (!restorePlayTime) restorePlayTime = getCurrentTime() // 记录出错的播放时间
    // console.log('handleError')
    // prevProgressStatus = 'error'
    // handleSetTaskBarState(playProgress.progress, prevProgressStatus)
    clearUpdateTimeout()
  }


  const handleSetPlayInfo = () => {
    introSkippedId = ''
    outroSkippedId = ''
    if (silenceFly) resetSilenceFly()
    // restorePlayTime = playProgress.nowPlayTime
    // void setCurrentTime(playerState.progress.nowPlayTime)
    // setMaxplayTime(playProgress.maxPlayTime)
    handlePause()
    // 切歌前把上一首的进度落盘，避免节流窗口内丢失
    flushListenProgress()
    if (!playerState.playMusicInfo.isTempPlay) {
      // 图片样式版：启动恢复时 setPlayMusicInfo 会把进度重置为 0 并触发 musicToggled，
      // 若照此保存会覆盖磁盘上记住的播放进度。恢复期间改用恢复数据保存，避免进度丢失。
      const restoring = global.lx.restorePlayInfo
      void savePlayInfo({
        time: restoring ? restoring.time : playerState.progress.nowPlayTime,
        maxTime: restoring ? restoring.maxTime : playerState.progress.maxPlayTime,
        listId: playerState.playMusicInfo.listId!,
        index: playerState.playInfo.playIndex,
      })
    }
  }

  // watch(() => playerState.progress.nowPlayTime, (newValue, oldValue) => {
  //   if (settingState.setting['player.isSavePlayTime'] && !playMusicInfo.isTempPlay) {
  //     delaySavePlayInfo({
  //       time: newValue,
  //       maxTime: playerState.progress.maxPlayTime,
  //       listId: playMusicInfo.listId as string,
  //       index: playInfo.playIndex,
  //     })
  //   }
  // })
  // watch(() => playerState.progress.maxPlayTime, maxPlayTime => {
  //   if (!playMusicInfo.isTempPlay) {
  //     delaySavePlayInfo({
  //       time: playerState.progress.nowPlayTime,
  //       maxTime: maxPlayTime,
  //       listId: playMusicInfo.listId as string,
  //       index: playInfo.playIndex,
  //     })
  //   }
  // })

  const handleConfigUpdated: typeof global.state_event.configUpdated = (keys, settings) => {
    if (keys.includes('player.playbackRate')) {
      // 用户调整了播放倍速：若正在静音掠过，结束掠过并还原到新设定值；否则同步基准倍速
      if (silenceFly) resetSilenceFly()
      else effectiveRate = settingState.setting['player.playbackRate'] || 1
      startUpdateTimeout()
    }
    if (keys.includes('player.skipSilence') && !settingState.setting['player.skipSilence'] && silenceFly) {
      // 播放中关掉开关：立即还原倍速并恢复轮询
      resetSilenceFly(true)
    }
  }

  const handleScreenStateChanged: Parameters<typeof onScreenStateChange>[0] = (state) => {
    isScreenOn = state == 'ON'
    // 息屏时不停止轮询，而是降频继续记录已听进度（getCurrentTime 内部记录，不受亮屏影响）
    if (playerState.isPlay) startUpdateTimeout()
    else if (!isScreenOn) clearUpdateTimeout()
    // 息屏瞬间立即落盘一次，避免节流窗口内丢失
    if (!isScreenOn) flushListenProgress()
  }

  // 修复在某些设备上屏幕状态改变事件未触发导致的进度条未更新的问题
  // 图片样式版：退到后台/锁屏前也保存一次进度，避免关闭应用时间较长后进度丢失
  AppState.addEventListener('change', (state) => {
    if (state == 'active' && !isScreenOn) handleScreenStateChanged('ON')
    if ((state == 'background' || state == 'inactive') && playerState.musicInfo.id) {
      // 已听进度始终落盘（不受"记住播放进度"开关影响），确保应用关闭很久/进程被杀后重开仍能恢复
      flushListenProgress()
      if (settingState.setting['player.isSavePlayTime'] && !playerState.playMusicInfo.isTempPlay) {
        void savePlayInfo({
          time: playerState.progress.nowPlayTime,
          maxTime: playerState.progress.maxPlayTime,
          listId: playerState.playMusicInfo.listId!,
          index: playerState.playInfo.playIndex,
        })
      }
    }
  })

  global.app_event.on('play', handlePlay)
  global.app_event.on('pause', handlePause)
  global.app_event.on('stop', handleStop)
  global.app_event.on('error', handleError)
  global.app_event.on('setProgress', setProgress)
  // global.app_event.on(eventPlayerNames.restorePlay, handleRestorePlay)
  // global.app_event.on('playerLoadeddata', handleLoadeddata)
  // global.app_event.on('playerCanplay', handleCanplay)
  // global.app_event.on('playerWaiting', handleWating)
  // global.app_event.on('playerEmptied', handleEmpied)
  global.app_event.on('musicToggled', handleSetPlayInfo)
  global.state_event.on('configUpdated', handleConfigUpdated)

  onScreenStateChange(handleScreenStateChanged)
}
