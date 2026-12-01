package cn.toside.music.mobile.download;

import android.annotation.SuppressLint;
import android.content.ContentValues;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;

import androidx.annotation.NonNull;

import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * targetSdk 33 下 WRITE_EXTERNAL_STORAGE 对公共目录失效。
 * 下载先落到应用私有目录（可靠、免权限），下载完成后再把副本发布到公共 Download/lx：
 * - API 29+ 用 MediaStore.Downloads（免存储权限）
 * - API 28- 用传统 File 复制（这些系统版本分区存储未生效，targetSdk 提升不影响）
 */
public class DownloadModule extends ReactContextBaseJavaModule {
  private final ReactApplicationContext reactContext;

  DownloadModule(ReactApplicationContext reactContext) {
    super(reactContext);
    this.reactContext = reactContext;
  }

  @NonNull
  @Override
  public String getName() {
    return "DownloadModule";
  }

  private static String mimeOf(String name) {
    String lower = name.toLowerCase();
    if (lower.endsWith(".flac")) return "audio/flac";
    if (lower.endsWith(".lrc")) return "text/plain";
    return "audio/mpeg";
  }

  private static void copy(InputStream is, OutputStream os) throws Exception {
    byte[] buf = new byte[64 * 1024];
    int n;
    while ((n = is.read(buf)) > 0) os.write(buf, 0, n);
    os.flush();
  }

  /** 把私有目录文件发布一份到公共 Download/lx，返回可访问标识 */
  @SuppressLint("MissingPermission")
  @ReactMethod
  public void publishToDownloads(String privatePath, String displayName, Promise promise) {
    try {
      File src = new File(privatePath);
      if (!src.exists()) {
        promise.reject("NO_FILE", "source file not found: " + privatePath);
        return;
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, displayName);
        values.put(MediaStore.Downloads.MIME_TYPE, mimeOf(displayName));
        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/lx");
        Uri item = reactContext.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        if (item == null) {
          promise.reject("INSERT_FAILED", "MediaStore insert returned null");
          return;
        }
        try (InputStream is = new FileInputStream(src);
             OutputStream os = reactContext.getContentResolver().openOutputStream(item)) {
          if (os == null) {
            promise.reject("OPEN_FAILED", "cannot open output stream");
            return;
          }
          copy(is, os);
        }
        promise.resolve(item.toString());
      } else {
        File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "lx");
        if (!dir.exists() && !dir.mkdirs()) {
          promise.reject("MKDIR_FAILED", "cannot create download dir");
          return;
        }
        File dest = new File(dir, displayName);
        try (InputStream is = new FileInputStream(src); OutputStream os = new FileOutputStream(dest)) {
          copy(is, os);
        }
        promise.resolve(dest.getAbsolutePath());
      }
    } catch (Exception e) {
      promise.reject("PUBLISH_FAILED", e.getMessage() != null ? e.getMessage() : "publish failed");
    }
  }

  /** 从公共 Download/lx 删除指定文件（删除下载任务时同步清理副本） */
  @ReactMethod
  public void deleteFromDownloads(String displayName, Promise promise) {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        String sel = MediaStore.Downloads.DISPLAY_NAME + "=?";
        int deleted = reactContext.getContentResolver().delete(
          MediaStore.Downloads.EXTERNAL_CONTENT_URI, sel, new String[]{displayName});
        promise.resolve(deleted);
      } else {
        File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "lx");
        File f = new File(dir, displayName);
        promise.resolve(f.exists() && f.delete());
      }
    } catch (Exception e) {
      promise.reject("DELETE_FAILED", e.getMessage() != null ? e.getMessage() : "delete failed");
    }
  }
}
