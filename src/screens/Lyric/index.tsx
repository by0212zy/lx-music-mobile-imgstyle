import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { View, TouchableOpacity, TouchableWithoutFeedback, StatusBar as RNStatusBar, type LayoutChangeEvent } from 'react-native'
import PagerView, {
  type PagerViewOnPageSelectedEvent,
  type PageScrollStateChangedNativeEvent,
} from 'react-native-pager-view'

import PageContent from '@/components/PageContent'
import Text from '@/components/common/Text'
import { Icon } from '@/components/common/Icon'
import { useStatusbarHeight } from '@/store/common/hook'
import { useSettingValue } from '@/store/setting/hook'
import { usePlayerMusicInfo, useIsPlay, usePlayInfo, usePlayMusicInfo, useProgress } from '@/store/player/hook'
import { useWindowSize } from '@/utils/hooks'
import { useLrcSet } from '@/plugins/lyric'
import { playNext, playPrev, togglePlay } from '@/core/player/player'
import { getList } from '@/core/player/playInfo'
import { pop } from '@/navigation'
import { setComponentId } from '@/core/common'
import { COMPONENT_IDS } from '@/config/constant'
import { createStyle } from '@/utils/tools'

// 图片样式：独立歌词阅读页
// - 左右滑动翻页（前哨兵=上一首，后哨兵=下一首）
// - 切歌用 key 重建 PagerView + initialPage 一次性定位，彻底规避 setPage 回弹
// - 播放推进到当前停留页后自动跟随；用户手动滑到别页则暂停跟随

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const SENTINEL = 1
const NAV_LOCK_MS = 450
// 用户拖拽后多久内的 pageSelected 视为真实手势（仅作 fallback；主判据是 dragging 状态会话标志）。
// 收紧到 900ms：过长会让"程序 setPage 的异步回声"被误判为用户手势，从而用旧页覆盖 pageRef。
const USER_DRAG_WINDOW = 900
// 程序 setPage 后守卫窗口：窗口内的 onPageSelected 只认目标真实页，其余（旧页/中间态/哨兵）一律忽略。
const PROGRAM_FLIP_WINDOW = 1300
// 切歌等待新歌词就绪的最长时间（超时后兜底定位到首页，绝不用旧歌词分页）
const SWITCH_WAIT_MS = 5000
// 落点收敛防抖：PagerView 一次翻页会连续发多个 onPageSelected（经过的中间页 +
// 程序 setPage 的回声 + 手势落点），顺序与来源无法可靠分辨。唯一真相是「PagerView
// 最终停稳的那一页」= 最后一次回调。用短防抖把连续回调收敛为一次落点提交。
const LANDING_SETTLE_MS = 140
// 用户纯滑动翻页后暂停自动跟随的时长：给用户浏览别处歌词的时间，避免歌词高亮/
// layout 变化重发的 onPageSelected 立刻把页面拉回播放页（"跳回"）。超时后自动
// 恢复跟随，平滑 setPage 回播放位置继续自动翻页。
const BROWSE_PAUSE_MS = 5000

interface SlideLine {
  index: number
  text: string
  visualLines: number
}
interface Slide {
  key: string
  sentinel?: 'prev' | 'next'
  start: number
  lines: SlideLine[]
}
interface PendingSwitch {
  dir: 'prev' | 'next'
  fromMusicId: string | null
  baseLines: unknown
  startedAt: number
}

export default memo(({ componentId }: { componentId: string }) => {
  // 注册歌词页 componentId，使 push/pop 触发 componentIdsUpdated，
  // 从而让首页抽屉在从歌词页返回后重新修复宽度（否则返回后侧边栏打不开）
  useEffect(() => {
    setComponentId(COMPONENT_IDS.lyric, componentId)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const musicInfo = usePlayerMusicInfo()
  const isPlay = useIsPlay()
  const { nowPlayTime } = useProgress()
  const playInfo = usePlayInfo()
  const playMusicInfo = usePlayMusicInfo()
  const lyricLines = useLrcSet()
  const { width, height } = useWindowSize()
  const statusBarHeight = useStatusbarHeight()
  const fontWeight = useSettingValue('playDetail.lyricFontWeight') ?? 800
  const lineSpacing = useSettingValue('playDetail.lyricLineSpacing') ?? 10
  const wrapLineSpacingRaw = useSettingValue('playDetail.lyricWrapLineSpacing') ?? 5
  const wrapLineSpacing = Math.min(wrapLineSpacingRaw, lineSpacing)
  const bottomBlankLines = useSettingValue('playDetail.lyricBottomBlankLines') ?? 0
  const lrcFontSize = useSettingValue('playDetail.vertical.style.lrcFontSize') ?? 210
  const fontSize = lrcFontSize / 10

  // 当前列表播放序号 / 列表总数（playIndex 为列表内 0-based 位置）
  const playOrder = useMemo(() => {
    const index = playInfo.playIndex
    const list = getList(playMusicInfo.listId)
    const total = Math.max(0, list.length)
    return { current: index >= 0 ? index + 1 : 0, total }
  }, [playInfo.playIndex, playMusicInfo.listId])

  const [contentHeight, setContentHeight] = useState(Math.max(240, height - statusBarHeight - 58 - 100))
  const baseLineHeight = Math.max(20, Math.round(fontSize * 1.3))
  const textLineHeight = baseLineHeight + wrapLineSpacing
  const rowGap = Math.max(0, lineSpacing - wrapLineSpacing)
  const maxContentHeight = Math.max(textLineHeight, contentHeight - bottomBlankLines * (textLineHeight + rowGap))
  const charsPerLine = Math.max(6, Math.floor((width - 60) / Math.max(1, fontSize)))

  const handlePagerLayout = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    const nextHeight = nativeEvent.layout.height
    if (Math.abs(nextHeight - contentHeight) > 1) setContentHeight(nextHeight)
  }, [contentHeight])

  const realPages = useMemo(() => {
    const result: Array<{ start: number, lines: SlideLine[] }> = []
    let current: { start: number, lines: SlideLine[] } | null = null
    let usedHeight = 0
    for (let i = 0; i < lyricLines.length; i++) {
      const text = lyricLines[i]?.text ?? ''
      const visualLines = Math.max(1, Math.ceil(text.length / charsPerLine))
      const rowHeight = visualLines * textLineHeight + rowGap
      if (!current || usedHeight + rowHeight > maxContentHeight) {
        current = { start: i, lines: [] }
        result.push(current)
        usedHeight = 0
      }
      current.lines.push({ index: i, text, visualLines })
      usedHeight += rowHeight
    }
    if (!result.length) result.push({ start: 0, lines: [] })
    return result
  }, [lyricLines, maxContentHeight, charsPerLine, textLineHeight, rowGap])

  const realPageCount = realPages.length

  const slides = useMemo<Slide[]>(() => [
    { key: 'prev', sentinel: 'prev', start: 0, lines: [] },
    ...realPages.map((p, i) => ({ key: `p${i}`, start: p.start, lines: p.lines })),
    { key: 'next', sentinel: 'next', start: 0, lines: [] },
  ], [realPages])

  const pageForLine = useCallback((line: number) => {
    const idx = clamp(line, 0, Math.max(0, lyricLines.length - 1))
    for (let i = 0; i < realPages.length; i++) {
      const p = realPages[i]
      if (idx >= p.start && idx < p.start + p.lines.length) return i
    }
    return 0
  }, [realPages, lyricLines.length])

  // 由播放进度时间算出当前歌词行索引（高亮与翻页共用，保证数据源一致）
  const lineIndexForTime = useCallback((timeSec: number) => {
    const ms = timeSec * 1000
    let idx = 0
    for (let i = 0; i < lyricLines.length; i++) {
      if ((lyricLines[i]?.time ?? 0) <= ms) idx = i
      else break
    }
    return idx
  }, [lyricLines])

  // 当前播放行统一由「播放器进度时间」推导，高亮标识符与自动翻页共用这一份数据，
  // 彻底消除 lrc 解析器 playLine 与播放器进度不同步造成的「高亮停在上一页末行」。
  const playLine = lineIndexForTime(nowPlayTime)

  const pagerRef = useRef<PagerView>(null)
  const pageRef = useRef(0)
  const syncModeRef = useRef(true)
  const dragAtRef = useRef(0)
  // 用户正在真实拖拽的会话标志：dragging 时置位，idle/settling 结束才清除。
  // 比时间戳窗口可靠——慢速拖动跨过窗口也不会被误判为程序翻页而拉回。
  const userDragRef = useRef(false)
  const navLockRef = useRef(false)
  const navTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingSwitchRef = useRef<PendingSwitch | null>(null)
  // 首次装载是否已定位完成：未完成前自动跟随必须门控，防止与首次定位打架造成进入乱跳
  const didInitRef = useRef(false)
  // 已为哪个 musicId 完成过 PagerView 定位。用于识别自动播放切歌（不经哨兵手势、
  // pendingSwitchRef 为 null）：id 变化但未定位时必须重建，否则 children 变了 key/initialPage
  // 没变，会停在旧页甚至哨兵空白页，表现为歌词行点不动。
  const positionedMusicIdRef = useRef(musicInfo.id)
  // 自动播放切歌待定位目标：记录切换瞬间的歌词引用作为基线，等真正刷新后再重建
  const autoSwitchRef = useRef<{ id: string | null, baseLines: unknown, startedAt: number } | null>(null)
  // 切歌定位锚定：prev 切到末页后，播放进度往往被播放器归零（playLine=0），
  // 若不锚定，自动跟随会把页面从末页拉回第一页。锚定直到播放进度追上锚定页或用户主动操作。
  const anchorRef = useRef(false)
  // 锚定超时兜底：防止切歌 prev 因 seek 失败导致锚定永不解除、歌词不再自动翻页
  const anchorUntilRef = useRef(0)
  const playLineRef = useRef(playLine)
  playLineRef.current = playLine
  const musicIdRef = useRef(musicInfo.id)
  musicIdRef.current = musicInfo.id
  // 主动 seek/翻页后的稳定窗口：窗口内自动跟随完全不干预。
  // 根因：seek 是异步的，生效瞬间 playLine 会用「旧行」或「点击行」触发跟随，
  // 若用户此刻又翻了页，页面就会被拉回点击/播放的段落页。用时间窗口隔离这段混乱期。
  const settleUntilRef = useRef(0)
  // 统一的「暂停自动跟随截止时刻」：任何用户主动操作（滑动/seek/导航）都把截止时刻
  // 往后推，到期后 effect 无条件恢复跟随。这是「滑动后既能停住浏览、又能自动恢复翻页」的
  // 唯一判据——绝不用「当前页恰好等于播放页」这种滑到别页后永不成立的条件（历史 bug：
  // 导致 syncMode 永远无法恢复、歌词再也不自动翻页，多个版本一直存在）。
  const pauseUntilRef = useRef(0)
  // 恢复跟随的独立定时器 + 函数引用。
  // 根因：旧逻辑把「恢复跟随」完全挂在依赖 nowPlayTime 的进度 effect 上，而
  // useProgress 只在 playProgressChanged 事件到达时更新——暂停播放或进度轮询停顿时
  // 该事件不触发，effect 根本不会被唤醒，暂停到期后也永远无法恢复跟随，表现为
  // 「滑动后歌词再也不自动翻页」。改为每次暂停显式启动一个定时器，到点主动、
  // 无条件恢复，彻底不依赖进度事件。
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const resumeFollowRef = useRef<() => void>(() => {})
  const pauseFollow = useCallback((ms: number) => {
    const until = Date.now() + ms
    if (until > pauseUntilRef.current) pauseUntilRef.current = until
    syncModeRef.current = false
    // 每次暂停重排恢复定时器：以最后一次操作的截止时间为准
    if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current)
    resumeTimerRef.current = setTimeout(() => {
      resumeTimerRef.current = null
      resumeFollowRef.current()
    }, ms)
  }, [])
  const markSettle = useCallback(() => {
    settleUntilRef.current = Date.now() + 600
    pauseFollow(600)
    anchorRef.current = false
  }, [pauseFollow])

  // 用户页面锁——区分「纯浏览」与「seek」两种语义。
  //   hold=true （纯滑动翻页）：用户只是翻页看别处，并未 seek。这类锁在 BROWSE_PAUSE_MS
  //     窗口内生效——期间自动跟随绝不能把页面拉回播放页（杜绝「翻页后跳回」），
  //     窗口结束后自动解锁、跟随播放进度。兼顾「滑动后不立刻跳回」和「之后能自动翻页」。
  //   hold=false（seek 类操作）：等播放真正 seek 到锁定页后再恢复跟随。
  // 解锁统一由「空闲后进度 effect 轮询」处理：不再依赖单一路径，避免再次出现永久锁死。
  const userPageLockRef = useRef<{ page: number, hold: boolean, until: number } | null>(null)
  const lockUserPage = useCallback((page: number, hold: boolean) => {
    // 暂停时长分级：
    // - 滑动浏览 hold=true：停 BROWSE_PAUSE_MS（5秒）供浏览，到期恢复跟随
    // - seek 类 hold=false：只停一个短窗口（与 markSettle 一致），快速翻到目标页
    // 两者都保证「到期必恢复」，绝不永久锁死。
    const pauseMs = hold ? BROWSE_PAUSE_MS : 600
    userPageLockRef.current = { page, hold, until: Date.now() + pauseMs }
    pauseFollow(pauseMs)
  }, [pauseFollow])

  // 程序翻页守卫：记录最近一次"程序主动 setPage"的目标真实页与截止时间。
  // PagerView 的 onPageSelected 是异步回声，在翻页动画的中间态可能报告旧页；
  // 若把旧页回声当用户手势处理（覆盖 pageRef 并 setPage 回旧页），就表现为"翻页后退回上一页"。
  // 守卫窗口内只接受"目标真实页"的回声落地，其余一律忽略；用户真实拖拽会立即解除守卫。
  const programFlipRef = useRef<{ page: number, until: number } | null>(null)
  const programmaticSetPage = useCallback((page: number) => {
    programFlipRef.current = { page, until: Date.now() + PROGRAM_FLIP_WINDOW }
    pagerRef.current?.setPage(page + SENTINEL)
  }, [])

  // 恢复跟随：由 pauseFollow 启动的独立定时器到期时调用，不依赖进度事件。
  // 主动清掉所有可能卡住跟随的状态，并把页面拉回当前播放所在页，恢复自动翻页。
  const resumeFollow = useCallback(() => {
    if (!didInitRef.current) return
    if (pendingSwitchRef.current) return
    if (positionedMusicIdRef.current !== musicIdRef.current) return
    // 用户仍在拖拽：不能打断手势，但必须重排定时器重试，绝不能就此放弃——
    // 否则恰好卡在拖拽未结束时到期，跟随就永远恢复不了（又是永久不翻页）。
    if (userDragRef.current) {
      resumeTimerRef.current = setTimeout(() => {
        resumeTimerRef.current = null
        resumeFollowRef.current()
      }, 300)
      return
    }
    // 无条件清除所有暂停/锁状态，确保跟随通道彻底打开
    pauseUntilRef.current = 0
    userPageLockRef.current = null
    settleUntilRef.current = 0
    anchorRef.current = false
    syncModeRef.current = true
    // 用真实进度定位到播放页并翻过去
    if (progressHighMusicIdRef.current !== musicIdRef.current) {
      progressHighRef.current = nowPlayTimeRef.current
      progressHighMusicIdRef.current = musicIdRef.current
    }
    const target = clamp(
      pageForLine(lineIndexForTime(Math.max(nowPlayTimeRef.current, progressHighRef.current))),
      0,
      Math.max(0, realPageCount - 1),
    )
    pageRef.current = target
    setPage(target)
    programmaticSetPage(target)
  }, [pageForLine, lineIndexForTime, realPageCount, programmaticSetPage])
  resumeFollowRef.current = resumeFollow

  // 进度高水位：本曲已确认到达的最大播放时间（秒）。
  // 根因：nowPlayTime 来自每 ~1s 的异步 getPosition() 轮询。点击歌词/空白区/翻页会先
  // setProgress(目标) 立即改写 nowPlayTime，但播放器真正 seek 是异步的；在这期间若轮询
  // 读到 seek 前的旧位置，nowPlayTime 会「回退」。自动跟随据此算出上一页并 setPage，
  // 于是刚自动翻过去的新页又被拉回上一页。600ms 的 settle 窗口盖不住慢网络下的迟到轮询。
  // 对策：跟随始终用 max(nowPlayTime, 高水位)；回退的轮询值不会让 target 倒退，页面不再回弹。
  const progressHighRef = useRef(0)
  const progressHighMusicIdRef = useRef(musicInfo.id)
  // 用户主动 seek 后，把高水位重置到目标时间（含向后 seek），让进度能从新位置重新起步
  const markSeekProgress = useCallback((timeSec: number) => {
    progressHighRef.current = timeSec
    progressHighMusicIdRef.current = musicIdRef.current
  }, [])

  // 切上一首 seek 竞态：歌词异步就绪后我们 seek 到末页时间，但播放器 URL 加载完成后
  // handlePlayMusic 会用其捕获的旧 time（往往是 0）再 seekTo 覆盖，且这一步是异步的、
  // 可能远晚于我们的 seek。绝不能因为 nowPlayTime（被 setProgress 同步改写的 UI 状态）
  // 显示"追上目标"就清除守卫——那是假象，播放器真实 seek 尚未完成。
  // 策略：整个守卫窗口内持续守护，只要真实进度落后目标就重新 seek，直到窗口结束。
  const switchSeekRef = useRef<{ id: string | null, time: number, until: number, lastSeek: number } | null>(null)
  const nowPlayTimeRef = useRef(nowPlayTime)
  nowPlayTimeRef.current = nowPlayTime

  const cancelSwitchSeek = useCallback(() => {
    switchSeekRef.current = null
  }, [])

  // 立即 seek 到目标，并开启守卫窗口（由下方 effect 每 250ms 持续纠正）
  // 窗口需足够长以覆盖慢网络下 handlePlayMusic 的迟到 seekTo（10 秒）
  const scheduleSwitchSeek = useCallback((targetId: string | null, timeSec: number) => {
    switchSeekRef.current = { id: targetId, time: timeSec, until: Date.now() + 10000, lastSeek: 0 }
    markSeekProgress(timeSec)
    global.app_event.setProgress(timeSec)
  }, [markSeekProgress])

  // 守卫：窗口内只要真实进度落后目标（被播放器 seekTo(旧进度) 拉回）就重新 seek。
  // 不因"进度追上"而提前清除——那可能只是 setProgress 的同步假象，迟到的播放器覆盖会
  // 在我们清除后再把进度拉回开头，这正是"歌词在末页但播放从开头"的根因。
  // 仅在超时 / 歌曲再切换 / 用户主动操作（cancelSwitchSeek）时结束。
  useEffect(() => {
    const timer = setInterval(() => {
      const s = switchSeekRef.current
      if (!s) return
      if (s.id !== musicIdRef.current || Date.now() > s.until) {
        switchSeekRef.current = null
        return
      }
      const cur = nowPlayTimeRef.current
      // 进度落后目标即重新 seek；300ms 节流避免 seek 尚未生效时重复调用
      if (cur < s.time - 0.8 && Date.now() - s.lastSeek > 300) {
        s.lastSeek = Date.now()
        global.app_event.setProgress(s.time)
      }
    }, 250)
    return () => { clearInterval(timer) }
  }, [])

  // PagerView 通过 key 重建：切歌/首装定位时改 key + initialPage，一次性到位，无回弹
  const [pagerKey, setPagerKey] = useState(0)
  const [initialPage, setInitialPage] = useState(SENTINEL)
  // 歌词就绪并完成首次定位前不渲染 PagerView，避免"先显示首页再跳到播放页"的乱跳
  const [pagerReady, setPagerReady] = useState(false)

  const [page, setPage] = useState(0)
  const [selectedLine, setSelectedLine] = useState<number | null>(null)

  const lockNav = useCallback(() => {
    navLockRef.current = true
    if (navTimerRef.current) clearTimeout(navTimerRef.current)
    navTimerRef.current = setTimeout(() => {
      navLockRef.current = false
    }, NAV_LOCK_MS)
  }, [])

  useEffect(() => () => {
    if (navTimerRef.current) clearTimeout(navTimerRef.current)
  }, [])

  const highlightLine = selectedLine ?? (playLine >= 0 ? playLine : 0)

  // 统一切歌请求：记录当前歌曲与歌词基线，等 musicId 变化后再定位
  const requestSwitch = useCallback((direction: 'prev' | 'next') => {
    if (pendingSwitchRef.current) return
    if (navLockRef.current) return
    cancelSwitchSeek()
    lockNav()
    pendingSwitchRef.current = {
      dir: direction,
      fromMusicId: musicInfo.id,
      baseLines: lyricLines,
      startedAt: Date.now(),
    }
    if (direction === 'prev') void playPrev()
    else void playNext()
  }, [lockNav, cancelSwitchSeek, musicInfo.id, lyricLines])

  // ── 落点收敛（彻底解决翻页回弹）──────────────────────────────────────────
  // 根因：PagerView 一次翻页会连续发多个 onPageSelected（经过的中间页 + 程序 setPage
  // 回声 + 手势落点），来源与顺序都无法可靠分辨。旧代码把「第一个可信回调」当最终
  // 落点并清掉手势标志，导致真正的落点回调被忽略，页面停在旧页。
  // 对策：不管来源，先把每次回调记为「候选落点」并重置一个短防抖；PagerView 停稳
  // 后不再有新回调，防抖触发时提交「最后一次候选」——即 PagerView 实际停留的页。
  const pendingLandingRef = useRef<{ position: number, isUser: boolean } | null>(null)
  const landingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dragIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 清掉所有在途落点/拖拽收尾：切歌重建 PagerView 时调用，
  // 防止旧 PagerView 的迟到回调落到新歌的页面上。
  const clearLanding = useCallback(() => {
    pendingLandingRef.current = null
    if (landingTimerRef.current) { clearTimeout(landingTimerRef.current); landingTimerRef.current = null }
    if (dragIdleTimerRef.current) { clearTimeout(dragIdleTimerRef.current); dragIdleTimerRef.current = null }
    // 切歌重建 PagerView 时取消在途的恢复定时器，避免旧歌的定时器到点后拉回新歌页面
    if (resumeTimerRef.current) { clearTimeout(resumeTimerRef.current); resumeTimerRef.current = null }
  }, [])

  const commitLanding = useCallback(() => {
    const landing = pendingLandingRef.current
    pendingLandingRef.current = null
    if (!landing) return
    if (pendingSwitchRef.current) return
    const { position, isUser } = landing

    const slide = slides[position]
    if (!slide) return

    if (slide.sentinel) {
      // 停稳在哨兵页：仅用户手势才切歌，程序性落点回弹到相邻真实页。
      // 哨兵回弹不受用户锁守卫限制，否则锁存在时会卡在空白哨兵页。
      if (isUser) requestSwitch(slide.sentinel)
      else {
        const fallback = slide.sentinel === 'prev' ? SENTINEL : SENTINEL + Math.max(0, realPageCount - 1)
        pagerRef.current?.setPage(fallback)
      }
      dragAtRef.current = 0
      userDragRef.current = false
      programFlipRef.current = null
      userPageLockRef.current = null
      return
    }

    // 【防跳回】用户锁存在期间，拒绝「程序性落点」（真实页）。
    // PagerView 在歌词高亮/layout 变化、程序 setPage 动画中间态会重发 onPageSelected
    // 报告「正在播放的页」，经收敛后进到这里；若无条件 setPage 就会把用户手动翻到的
    // 页覆盖回播放页。用户落点（isUser=true）才是真实意图，正常处理并覆盖锁。
    if (userPageLockRef.current && !isUser) return

    const realPage = clamp(position - SENTINEL, 0, Math.max(0, realPageCount - 1))
    pageRef.current = realPage
    setPage(realPage)
    setSelectedLine(null)
    programFlipRef.current = null

    if (isUser) {
      // 用户纯滑动翻页：上浏览锁（hold=true），暂停期（5秒）内自动跟随不得把页面
      // 拉回播放页；到期后由进度 effect 自动解锁恢复跟随（滑动后仍能自动翻页）。
      lockUserPage(realPage, true)
      anchorRef.current = false
      syncModeRef.current = false
    }
    // 程序落点（自动跟随）：不设用户锁，syncMode 由进度 effect 管理
    dragAtRef.current = 0
    userDragRef.current = false
  }, [slides, realPageCount, requestSwitch, lockUserPage])

  const scheduleLanding = useCallback((position: number) => {
    // isUser 取「当前是否处于拖拽会话」，在回调到达时判定并固化到候选
    const isUser = userDragRef.current || (Date.now() - dragAtRef.current < USER_DRAG_WINDOW)
    const prev = pendingLandingRef.current
    // 收敛窗口内一旦出现用户落点，后续到达的程序回声（isUser=false）不得覆盖它的位置，
    // 否则最后一次回调若是报告播放页的回声，就会把落点替换成播放页。
    if (prev?.isUser && !isUser) return
    pendingLandingRef.current = { position, isUser: (prev?.isUser ?? false) || isUser }
    if (landingTimerRef.current) clearTimeout(landingTimerRef.current)
    landingTimerRef.current = setTimeout(() => {
      landingTimerRef.current = null
      commitLanding()
    }, LANDING_SETTLE_MS)
  }, [commitLanding])

  const handleScrollStateChanged = useCallback(({ nativeEvent }: PageScrollStateChangedNativeEvent) => {
    const state = nativeEvent.pageScrollState
    if (state === 'dragging') {
      userDragRef.current = true
      dragAtRef.current = Date.now()
      // 用户真实接管：清除程序守卫与待提交落点，本次手势落点重新计算
      programFlipRef.current = null
      pendingLandingRef.current = null
      if (landingTimerRef.current) { clearTimeout(landingTimerRef.current); landingTimerRef.current = null }
      // 拖拽期间暂停自动跟随，避免播放推进把正在滑的页拉回。
      // 推进统一暂停截止：松手后至少停 BROWSE_PAUSE_MS 供浏览，到期 effect 必恢复跟随。
      pauseFollow(BROWSE_PAUSE_MS)
      anchorRef.current = false
      if (dragIdleTimerRef.current) {
        clearTimeout(dragIdleTimerRef.current)
        dragIdleTimerRef.current = null
      }
    } else if (state === 'idle' || state === 'settling') {
      // 停稳后不再主动清 userDragRef；由落点收敛的 commitLanding 统一收尾。
      // 这里仅兜底：若停稳后迟迟没有 onPageSelected（如轻点无明显位移），
      // 才在 400ms 后清标志，并仅在无用户锁、已回播放页时恢复跟随。
      if (dragIdleTimerRef.current) clearTimeout(dragIdleTimerRef.current)
      dragIdleTimerRef.current = setTimeout(() => {
        dragIdleTimerRef.current = null
        // 若落点收敛定时器仍在等待，交给它处理，不抢先收尾
        if (landingTimerRef.current != null || pendingLandingRef.current != null) return
        userDragRef.current = false
        // 跟随恢复由 pauseFollow 启动的独立定时器（resumeFollow）负责，完全不依赖
        // 进度事件——否则暂停播放时进度不变，effect 永不触发，出现「滑动后不跟随」。
        // 若恰好有重试定时器在等 userDragRef 清空，这里清掉后它下一轮即可恢复。
      }, 400)
    }
  }, [pauseFollow])

  useEffect(() => () => {
    if (dragIdleTimerRef.current) clearTimeout(dragIdleTimerRef.current)
    if (landingTimerRef.current) clearTimeout(landingTimerRef.current)
    if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current)
  }, [])

  const handlePageSelected = useCallback(({ nativeEvent }: PagerViewOnPageSelectedEvent) => {
    if (pendingSwitchRef.current) return
    if (navLockRef.current) return
    // 所有回调一律进候选收敛，不在此处落地/锁定/改 pageRef。
    // 真正落地只发生在防抖触发的 commitLanding（PagerView 已停稳）。
    scheduleLanding(nativeEvent.position)
  }, [scheduleLanding])

  // 播放进度变化自动跟随（仅在同步模式、无切歌事务时）
  // 目标行与高亮标识符统一由 nowPlayTime 推导的 playLine 计算，二者永不脱节；
  // 首次装载完成前（didInitRef=false）也不跟随。
  useEffect(() => {
    if (!didInitRef.current) return
    if (pendingSwitchRef.current) return
    // 自动切歌定位完成前不跟随，避免用旧/中间态歌词数据 setPage 干扰重建
    if (positionedMusicIdRef.current !== musicInfo.id) return
    if (navLockRef.current) return
    // 用户拖动会话期间绝不跟随（也不恢复 syncMode），否则播放推进会把正在滑动的页拉回
    if (userDragRef.current) return
    // 主动 seek/翻页的稳定窗口内不跟随：等待异步 seek 完全生效、页面稳定后再恢复，
    // 避免旧 seek 生效瞬间用变化的 playLine 把页面拉回点击/播放的段落页。
    if (Date.now() < settleUntilRef.current) return
    // 切歌后重置高水位，否则上一首的高进度会把新歌定位到错误页
    if (progressHighMusicIdRef.current !== musicInfo.id) {
      progressHighRef.current = nowPlayTime
      progressHighMusicIdRef.current = musicInfo.id
    }
    if (nowPlayTime > progressHighRef.current) progressHighRef.current = nowPlayTime
    // 用高水位计算目标：轮询读到 seek 前旧位置造成的 nowPlayTime 回退不会让 target 倒退，
    // 刚自动跟随翻过去的新页就不会被拉回上一页。
    const target = pageForLine(lineIndexForTime(Math.max(nowPlayTime, progressHighRef.current)))

    // 【统一暂停判据】用户滑动/seek/导航后，暂停自动跟随到 pauseUntilRef.current。
    // 到期无条件恢复跟随，不再用「target === pageRef（播放页恰好等于当前页）」作为
    // 恢复条件——那正是历史版本「滑到别页后歌词再也不自动翻页」的根因：滑到别页后
    // 两者永远不等，syncMode 永久卡在 false。
    if (Date.now() < pauseUntilRef.current) return
    if (userPageLockRef.current) userPageLockRef.current = null
    if (!syncModeRef.current) syncModeRef.current = true

    if (anchorRef.current) {
      // 锚定中（切歌 prev 停末页）：进度追上锚定页、或超时兜底后解除锚定恢复跟随。
      // 超时兜底防止 seek 失败时锚定永久卡住、歌词不再自动翻页。
      if (target === pageRef.current || Date.now() >= anchorUntilRef.current) anchorRef.current = false
      else return
    }
    if (target === pageRef.current) return
    pageRef.current = target
    setPage(target)
    programmaticSetPage(target)
  }, [nowPlayTime, pageForLine, lineIndexForTime, musicInfo.id, programmaticSetPage])

  // 首次装载：歌词就绪后重建 PagerView 定位到当前播放行
  useEffect(() => {
    if (didInitRef.current) return
    if (!lyricLines.length) return
    if (pendingSwitchRef.current) return
    didInitRef.current = true
    positionedMusicIdRef.current = musicInfo.id
    userPageLockRef.current = null
    clearLanding()
    // 用真实播放进度时间定位，而非 playLine（歌词刚就绪时它可能仍是 -1/0 中间态，
    // 会导致首次定位到首页、随后再跳到播放页的乱跳）。
    const lineIdx = lineIndexForTime(nowPlayTimeRef.current)
    const target = clamp(pageForLine(lineIdx), 0, Math.max(0, realPageCount - 1))
    pageRef.current = target
    setPage(target)
    dragAtRef.current = 0
    setInitialPage(target + SENTINEL)
    setPagerKey(k => k + 1)
    setPagerReady(true)
  }, [lyricLines, realPageCount, pageForLine, lineIndexForTime, musicInfo.id, clearLanding])

  // 切歌定位：musicId 变化 + 新歌词就绪后，重建 PagerView 一次性定位
  useEffect(() => {
    const sw = pendingSwitchRef.current
    if (!sw) return
    // playPrev/playNext 异步：musicId 尚未变化时等待
    if (musicInfo.id === sw.fromMusicId) return

    // 关键：歌词是异步加载的（网络延迟）。切歌时序：
    //   1) setMusicInfo(id=新歌, lrc=null)     —— musicInfo.id 立即变，lrc 被清空
    //   2) musicToggled -> stop() -> lyricLines 被清空为 []（引用也变，但内容为空）
    //   3) getLyricInfo().then -> setMusicInfo(lrc=歌词) + lyricUpdated -> lyricLines 变新歌词数组
    // 若仅以 lrc != null 判断就绪，会出现「lrc 已变、lyricLines 仍是清空后的空数组」的中间态，
    // 此时 realPageCount 只有 1 页，prev 会被误定位到首页。
    // 因此要求歌词行真正到位（有内容），或明确无歌词（lrc === ''），再计算末页。
    const linesRefreshed = lyricLines !== sw.baseLines
    const lyricReady = linesRefreshed && (lyricLines.length > 0 || musicInfo.lrc === '')
    const timedOut = Date.now() - sw.startedAt > SWITCH_WAIT_MS
    if (!lyricReady && !timedOut) return

    // 此刻 realPages/realPageCount 已基于新歌歌词计算；prev 定位末页，next 定位首页
    const target = sw.dir === 'prev' ? Math.max(0, realPageCount - 1) : 0
    if (sw.dir === 'prev') {
      const lineIndex = clamp(realPages[target]?.start ?? 0, 0, Math.max(0, lyricLines.length - 1))
      const timeSec = (lyricLines[lineIndex]?.time ?? 0) / 1000
      // 立即 seek + 短时重试，防止播放器 URL 加载完成后的 seekTo(旧进度) 覆盖
      scheduleSwitchSeek(musicInfo.id, timeSec)
    }

    pendingSwitchRef.current = null
    autoSwitchRef.current = null
    didInitRef.current = true
    positionedMusicIdRef.current = musicInfo.id
    userPageLockRef.current = null
    clearLanding()
    syncModeRef.current = true
    dragAtRef.current = 0
    // prev 定位到末页后必须锚定：切歌会把播放进度重置到开头，playLine 落在首页，
    // 自动跟随会据此把页面拉回第一页。锚定后页面停在末页，直到进度追上或用户操作。
    // next 定位首页与「从头播放」一致，无需锚定。
    anchorRef.current = sw.dir === 'prev'
    anchorUntilRef.current = Date.now() + SWITCH_WAIT_MS
    setSelectedLine(null)
    pageRef.current = target
    setPage(target)
    setInitialPage(target + SENTINEL)
    setPagerKey(k => k + 1)
    setPagerReady(true)
  }, [musicInfo.id, musicInfo.lrc, lyricLines, realPageCount, realPages, scheduleSwitchSeek, clearLanding])

  // 自动播放切歌（播放器自然播放到下一首/上一首，或外部切歌）：没有经过哨兵手势，
  // pendingSwitchRef 为 null，上面的切歌定位 effect 会直接 return。此时若 lyrics/slides 已变
  // 而 PagerView 未重建，页面会停在旧位置甚至哨兵空白页，歌词行点不动。
  // 这里检测「已定位 id 与当前 id 不一致且无切歌事务」，等歌词就绪后统一重建定位到首页。
  useEffect(() => {
    if (!didInitRef.current) return
    if (pendingSwitchRef.current) return
    if (positionedMusicIdRef.current === musicInfo.id) return

    // 记录本次自动切歌的歌词基线与起始时间，用于歌词等待与超时兜底
    if (!autoSwitchRef.current || autoSwitchRef.current.id !== musicInfo.id) {
      autoSwitchRef.current = { id: musicInfo.id, baseLines: lyricLines, startedAt: Date.now() }
    }
    const linesRefreshed = lyricLines !== autoSwitchRef.current.baseLines
    const lyricReady = linesRefreshed && (lyricLines.length > 0 || musicInfo.lrc === '')
    const timedOut = Date.now() - autoSwitchRef.current.startedAt > SWITCH_WAIT_MS
    if (!lyricReady && !timedOut) return

    autoSwitchRef.current = null
    positionedMusicIdRef.current = musicInfo.id
    userPageLockRef.current = null
    clearLanding()
    cancelSwitchSeek()
    pendingSwitchRef.current = null
    syncModeRef.current = true
    anchorRef.current = false
    dragAtRef.current = 0
    userDragRef.current = false
    setSelectedLine(null)
    pageRef.current = 0
    setPage(0)
    setInitialPage(SENTINEL)
    setPagerKey(k => k + 1)
    setPagerReady(true)
  }, [musicInfo.id, musicInfo.lrc, lyricLines, cancelSwitchSeek, clearLanding])

  useEffect(() => {
    if (selectedLine != null && selectedLine === playLine) setSelectedLine(null)
  }, [playLine, selectedLine])

  const handleLinePress = useCallback((index: number) => {
    cancelSwitchSeek()
    markSettle()
    // 锁定点击行所在页：紧随其后的翻页/迟到 seek/回声都不能把页面拉回这一页
    lockUserPage(pageForLine(index), false)
    setSelectedLine(index)
    const time = lyricLines[index]?.time ?? 0
    markSeekProgress(time / 1000)
    global.app_event.setProgress(time / 1000)
  }, [lyricLines, cancelSwitchSeek, markSettle, markSeekProgress, pageForLine, lockUserPage])

  // 点击歌词页空白区域：切换到下一段（高亮行的下一行）播放。
  // 歌词行自身的 TouchableOpacity 会优先响应点击，因此只有点到没有文字的空白处才会走到这里。
  const handleBlankPress = useCallback(() => {
    if (!lyricLines.length) return
    cancelSwitchSeek()
    anchorRef.current = false
    syncModeRef.current = true
    const next = clamp(highlightLine + 1, 0, lyricLines.length - 1)
    markSettle()
    lockUserPage(pageForLine(next), false)
    setSelectedLine(next)
    const time = lyricLines[next]?.time ?? 0
    markSeekProgress(time / 1000)
    global.app_event.setProgress(time / 1000)
  }, [lyricLines, highlightLine, cancelSwitchSeek, markSettle, markSeekProgress, pageForLine, lockUserPage])

  const goPage = useCallback((delta: number) => {
    if (navLockRef.current) return
    if (pendingSwitchRef.current) return
    cancelSwitchSeek()
    if ((delta > 0 && pageRef.current >= realPageCount - 1) || (delta < 0 && pageRef.current <= 0)) {
      requestSwitch(delta > 0 ? 'next' : 'prev')
      return
    }
    const target = clamp(pageRef.current + delta, 0, Math.max(0, realPageCount - 1))
    if (target === pageRef.current) return
    lockNav()
    markSettle()
    lockUserPage(target, false)
    setSelectedLine(null)
    pageRef.current = target
    setPage(target)
    programmaticSetPage(target)
    const lineIndex = clamp(realPages[target]?.start ?? 0, 0, Math.max(0, lyricLines.length - 1))
    markSeekProgress((lyricLines[lineIndex]?.time ?? 0) / 1000)
    global.app_event.setProgress((lyricLines[lineIndex]?.time ?? 0) / 1000)
  }, [realPages, realPageCount, lyricLines, lockNav, requestSwitch, cancelSwitchSeek, markSettle, markSeekProgress, programmaticSetPage, lockUserPage])

  const handleTogglePlay = useCallback(() => {
    togglePlay()
    cancelSwitchSeek()
    markSettle()
    lockUserPage(pageForLine(playLine), false)
    setSelectedLine(null)
    const target = clamp(pageForLine(playLine), 0, Math.max(0, realPageCount - 1))
    pageRef.current = target
    setPage(target)
    programmaticSetPage(target)
  }, [pageForLine, playLine, realPageCount, cancelSwitchSeek, markSettle, programmaticSetPage, lockUserPage])

  const renderPage = (slide: Slide) => (
    <TouchableWithoutFeedback key={slide.key} onPress={handleBlankPress} disabled={!!slide.sentinel}>
      <View style={{ ...styles.page, height: contentHeight }} collapsable={false}>
        {
          slide.sentinel
            ? <Text size={16} color="#8E86A8" style={styles.emptyText}>{slide.sentinel === 'prev' ? '滑动切换上一首' : '滑动切换下一首'}</Text>
            : slide.lines.length
              ? slide.lines.map(({ index, text }) => {
                const active = index === highlightLine
                return (
                  <TouchableOpacity
                    style={{ ...styles.lineRow, marginBottom: rowGap }}
                    activeOpacity={0.7}
                    key={index}
                    onPress={() => { handleLinePress(index) }}
                  >
                    {/* 标识符用行容器左边框实现，高度天然等于整段文字含任意折行，直角不圆角 */}
                    <View style={active ? styles.activeBar : styles.inactiveBar}>
                      <Text
                        size={fontSize}
                        style={{
                          ...styles.lineText,
                          lineHeight: textLineHeight,
                          color: active ? '#FFB300' : '#EDEAF5',
                          fontWeight: String(fontWeight) as 'normal' | 'bold' | '400' | '500' | '600' | '700' | '800' | '900',
                        }}
                      >{text}</Text>
                    </View>
                  </TouchableOpacity>
                )
              })
              : <Text size={16} color="#8E86A8" style={styles.emptyText}>暂无歌词</Text>
        }
      </View>
    </TouchableWithoutFeedback>
  )

  return (
    <PageContent>
      <View style={styles.container}>
        <RNStatusBar barStyle="light-content" backgroundColor="transparent" translucent />
        <View style={{ paddingTop: statusBarHeight }}>
          <View style={styles.header}>
            <TouchableOpacity style={styles.backBtn} activeOpacity={0.6} onPress={() => { void pop(componentId) }}>
              <Icon name="chevron-left" color="#FFFFFF" size={20} />
            </TouchableOpacity>
            <View style={styles.headerTitle}>
              <Text size={17} color="#FFFFFF" numberOfLines={1} style={styles.headerSongName}>{musicInfo.name}</Text>
              <View style={styles.headerSubRow}>
                <Text size={13} color="#9E96B5" numberOfLines={1} style={styles.singerText}>{musicInfo.singer}</Text>
                <View style={styles.orderBadge}>
                  <Text size={11} color="#FFFFFF" style={styles.orderText}>{playOrder.current} / {playOrder.total}</Text>
                </View>
              </View>
            </View>
          </View>
        </View>

        {pagerReady
          ? <PagerView
              key={pagerKey}
              ref={pagerRef}
              initialPage={initialPage}
              onPageSelected={handlePageSelected}
              onPageScrollStateChanged={handleScrollStateChanged}
              onLayout={handlePagerLayout}
              style={styles.pager}
            >
              {slides.map(renderPage)}
            </PagerView>
          : <View style={styles.pager} />}

        <View style={styles.footer}>
          <Text size={14} color="#8E86A8" style={styles.pageIndicator}>{page + 1} / {realPageCount}</Text>
          <View style={styles.controls}>
            <TouchableOpacity
              style={{ ...styles.sideBtn, borderColor: '#A05CFF' }}
              activeOpacity={0.6}
              onPress={() => { goPage(-1) }}
            >
              <Icon name="chevron-left" color="#C08CFF" size={26} />
            </TouchableOpacity>
            <TouchableOpacity style={styles.playBtn} activeOpacity={0.7} onPress={handleTogglePlay}>
              <Icon name={isPlay ? 'pause' : 'play'} color="#FFFFFF" size={19} />
              <Text size={15} color="#FFFFFF" style={styles.playLabel}>{isPlay ? '暂停' : '播放'}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={{ ...styles.sideBtn, borderColor: '#22C1E8' }}
              activeOpacity={0.6}
              onPress={() => { goPage(1) }}
            >
              <Icon name="chevron-right" color="#6FD8F5" size={26} />
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </PageContent>
  )
})

const styles = createStyle({
  container: {
    flex: 1,
    backgroundColor: '#151024',
  },
  header: {
    height: 58,
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: 16,
    gap: 10,
  },
  backBtn: {
    width: 38,
    height: 38,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.06)',
  },
  headerTitle: {
    flex: 1,
    minWidth: 0,
    justifyContent: 'flex-start',
    paddingTop: 1,
  },
  headerSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 2,
  },
  singerText: {
    flex: 1,
    minWidth: 0,
    textAlign: 'left',
    fontWeight: '900',
  },
  headerSongName: {
    textAlign: 'left',
    fontWeight: '900',
  },
  orderBadge: {
    // 与作者同处第二行、右对齐；歌名独占第一行完整宽度不被挤占
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 8,
    backgroundColor: '#2979FF',
    flexShrink: 0,
    marginLeft: 8,
  },
  orderText: {
    fontWeight: '900',
    textAlign: 'right',
  },
  pager: {
    flex: 1,
  },
  page: {
    paddingHorizontal: 22,
    paddingTop: 8,
  },
  lineRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
  },
  activeBar: {
    borderLeftWidth: 7,
    borderLeftColor: '#FFB300',
    paddingLeft: 8,
    flexShrink: 1,
  },
  inactiveBar: {
    borderLeftWidth: 7,
    borderLeftColor: 'transparent',
    paddingLeft: 8,
    flexShrink: 1,
  },
  lineText: {
    fontWeight: '700',
  },
  emptyText: {
    textAlign: 'center',
    marginTop: 60,
  },
  footer: {
    paddingTop: 12,
    paddingBottom: 18,
    backgroundColor: '#1B1530',
    borderTopWidth: 1,
    borderTopColor: 'rgba(255,255,255,0.05)',
  },
  pageIndicator: {
    textAlign: 'center',
    marginBottom: 12,
    fontWeight: '900',
  },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 18,
    paddingHorizontal: 16,
  },
  sideBtn: {
    width: 64,
    height: 52,
    borderRadius: 14,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playBtn: {
    minWidth: 150,
    height: 52,
    borderRadius: 16,
    backgroundColor: '#FFB300',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  playLabel: {
    fontWeight: '700',
  },
})
