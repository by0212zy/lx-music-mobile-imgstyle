package cn.toside.music.mobile.silence;

import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableArray;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.List;

/**
 * 音频静音段检测（图片样式版定制）。
 *
 * 用 Android 平台的 MediaExtractor + MediaCodec 把音频解码为 PCM，
 * 以固定窗口计算每个窗口的峰值振幅（dBFS），把连续低于阈值的窗口合并为静音段，
 * 返回给 JS 层 [[startSec, endSec], ...]。
 *
 * 设计原则：任何异常都吞掉并返回空数组，绝不让播放器崩溃。
 */
public class SilenceDetectorModule extends ReactContextBaseJavaModule {

  // 分析窗口时长（毫秒）
  private static final int WINDOW_MS = 20;
  // 判定为静音的振幅阈值（dBFS）。-45dB 约等于振幅 0.0056，能覆盖绝大多数"空白/静音"帧，
  // 同时不会误判正常的弱音（弱音一般 > -30dB）。
  private static final double SILENCE_DB = -45.0;
  // 最短静音段时长（毫秒）。低于此值不跳过，避免把歌词句间换气 / 音符间隙也切掉。
  // 用户要"哪怕一帧空白也跳过"，因此取值很小（0.3 秒）。
  private static final int MIN_SILENCE_MS = 300;
  // 单声道 / 双声道判定用的声道数上限保护
  private static final int MAX_CHANNELS = 8;

  SilenceDetectorModule(ReactApplicationContext reactContext) {
    super(reactContext);
  }

  @Override
  public String getName() {
    return "SilenceDetector";
  }

  @ReactMethod
  public void detect(String filePath, Promise promise) {
    try {
      List<float[]> ranges = detectSilence(filePath);
      WritableArray result = Arguments.createArray();
      for (float[] r : ranges) {
        WritableArray seg = Arguments.createArray();
        seg.pushDouble(r[0]);
        seg.pushDouble(r[1]);
        result.pushArray(seg);
      }
      promise.resolve(result);
    } catch (Throwable e) {
      promise.resolve(Arguments.createArray());
    }
  }

  /**
   * 解码音频并扫描出静音段。返回单位为秒的 [[start, end], ...]。
   */
  private static List<float[]> detectSilence(String filePath) {
    List<float[]> result = new ArrayList<>();
    MediaExtractor extractor = null;
    MediaCodec codec = null;
    try {
      extractor = new MediaExtractor();
      extractor.setDataSource(filePath);

      int trackIndex = -1;
      for (int i = 0; i < extractor.getTrackCount(); i++) {
        MediaFormat fmt = extractor.getTrackFormat(i);
        String mime = fmt.getString(MediaFormat.KEY_MIME);
        if (mime != null && mime.startsWith("audio/")) {
          trackIndex = i;
          break;
        }
      }
      if (trackIndex < 0) return result;
      extractor.selectTrack(trackIndex);

      MediaFormat format = extractor.getTrackFormat(trackIndex);
      String mime = format.getString(MediaFormat.KEY_MIME);
      if (mime == null) return result;

      int sampleRate = 44100;
      try {
        if (format.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
          sampleRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE);
        }
      } catch (Throwable ignored) { }
      if (sampleRate <= 0) sampleRate = 44100;

      int channels = 2;
      try {
        if (format.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
          channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
        }
      } catch (Throwable ignored) { }
      if (channels <= 0 || channels > MAX_CHANNELS) channels = 2;

      codec = MediaCodec.createDecoderByType(mime);
      codec.configure(format, null, null, 0);
      codec.start();

      MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
      final long timeoutUs = 10000L;

      // 每个分析窗口覆盖的采样帧数（每声道）。用采样计数定位时间，比 presentationTimeUs 更稳。
      int framesPerWindow = Math.max(1, (int) ((long) sampleRate * WINDOW_MS / 1000L));
      int valuesPerWindow = framesPerWindow * channels; // 16bit PCM 的采样值个数

      double amplitudeThreshold = Math.pow(10, SILENCE_DB / 20.0);

      boolean inputEof = false;
      boolean outputEof = false;

      // 窗口累积
      double windowPeak = 0.0;
      int windowValues = 0;
      long totalValuesRead = 0; // 已读取的采样值总数（含所有声道）

      // 当前连续静音段的起点秒数，-1 表示不在静音段中
      double silenceStartSec = -1.0;

      while (!outputEof) {
        // 喂输入
        if (!inputEof) {
          int inIndex = codec.dequeueInputBuffer(timeoutUs);
          if (inIndex >= 0) {
            ByteBuffer inBuf = codec.getInputBuffer(inIndex);
            if (inBuf != null) {
              inBuf.clear();
              int size = extractor.readSampleData(inBuf, 0);
              if (size < 0) {
                codec.queueInputBuffer(inIndex, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM);
                inputEof = true;
              } else {
                codec.queueInputBuffer(inIndex, 0, size, extractor.getSampleTime(), 0);
                extractor.advance();
              }
            }
          }
        }

        // 取输出
        int outIndex = codec.dequeueOutputBuffer(info, timeoutUs);
        if (outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
          // 输出格式可能在解码中变化，重新读取采样率/声道数
          MediaFormat of = codec.getOutputFormat();
          try {
            if (of.containsKey(MediaFormat.KEY_SAMPLE_RATE)) sampleRate = of.getInteger(MediaFormat.KEY_SAMPLE_RATE);
            if (of.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) channels = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
          } catch (Throwable ignored) { }
          if (sampleRate <= 0) sampleRate = 44100;
          if (channels <= 0 || channels > MAX_CHANNELS) channels = 2;
          framesPerWindow = Math.max(1, (int) ((long) sampleRate * WINDOW_MS / 1000L));
          valuesPerWindow = framesPerWindow * channels;
        } else if (outIndex >= 0) {
          if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
            outputEof = true;
          }
          if (info.size > 0) {
            ByteBuffer out = codec.getOutputBuffer(outIndex);
            if (out != null) {
              out.order(ByteOrder.LITTLE_ENDIAN);
              out.position(info.offset);
              out.limit(info.offset + info.size);

              // 16bit PCM：每 2 字节一个采样值（解码输出为交错多声道）
              int count = info.size / 2;
              for (int i = 0; i < count; i++) {
                if (out.remaining() < 2) break;
                short s = out.getShort();
                double v = Math.abs((double) s) / 32768.0;
                if (v > windowPeak) windowPeak = v;
                windowValues++;
                totalValuesRead++;

                if (windowValues >= valuesPerWindow) {
                  // 结算一个窗口
                  double windowStartSec = (double) (totalValuesRead - windowValues) / (sampleRate * channels);
                  boolean silent = windowPeak < amplitudeThreshold;

                  if (silent) {
                    if (silenceStartSec < 0) silenceStartSec = windowStartSec;
                  } else {
                    if (silenceStartSec >= 0) {
                      double durMs = (windowStartSec - silenceStartSec) * 1000.0;
                      if (durMs >= MIN_SILENCE_MS) {
                        // 段尾留 40ms 余量，避免切掉下一句的第一个音
                        float end = (float) Math.max(silenceStartSec, windowStartSec - 0.04);
                        result.add(new float[]{ (float) silenceStartSec, end });
                      }
                      silenceStartSec = -1.0;
                    }
                  }

                  windowPeak = 0.0;
                  windowValues = 0;
                }
              }
            }
          }
          codec.releaseOutputBuffer(outIndex, false);
        }
      }

      // 收尾：末尾若仍在静音段，用已解码到的时间作为段尾
      if (silenceStartSec >= 0) {
        double endSec = (double) totalValuesRead / (sampleRate * channels);
        if ((endSec - silenceStartSec) * 1000.0 >= MIN_SILENCE_MS) {
          result.add(new float[]{ (float) silenceStartSec, (float) endSec });
        }
      }
    } catch (Throwable e) {
      // 吞掉所有异常，静默降级
      return result;
    } finally {
      if (codec != null) {
        try {
          codec.stop();
        } catch (Throwable ignored) { }
        try {
          codec.release();
        } catch (Throwable ignored) { }
      }
      if (extractor != null) {
        try {
          extractor.release();
        } catch (Throwable ignored) { }
      }
    }
    return result;
  }
}
