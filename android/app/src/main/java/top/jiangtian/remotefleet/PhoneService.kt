package top.jiangtian.remotefleet

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.util.Base64
import android.view.WindowManager
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 手机被控端前台服务：
 *  1) 用 MediaProjection 录屏（必须前台服务 + 用户授权），按需编码 JPEG 发给电脑；
 *  2) 通过 WebSocket 主动连电脑的「手机被控端接入」端口（ws://<电脑地址>/phone），用配对码/令牌注册；
 *  3) 接收电脑端控制器发来的 auth / claim / subscribe / input / release 消息并回执。
 * 协议与电脑端 fleet/phone.js 一一对应。
 */
class PhoneService : Service() {

    companion object {
        const val ACTION_START = "top.jiangtian.remotefleet.action.START"
        const val ACTION_STOP = "top.jiangtian.remotefleet.action.STOP"
        const val EXTRA_ADDR = "addr"
        const val EXTRA_CODE = "code"
        const val EXTRA_RESULT_CODE = "resultCode"
        const val EXTRA_RESULT_DATA = "resultData"
        const val PREFS = "fleet_phone"

        @Volatile var status: String = "未连接"
        @Volatile var running = false
        @Volatile var screenWidth: Int = 0
        @Volatile var screenHeight: Int = 0

        fun deviceId(ctx: Context): String {
            val id = try { Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ANDROID_ID) } catch (e: Exception) { null }
            val clean = (id ?: UUID.randomUUID().toString().replace("-", "")).replace(Regex("[^a-zA-Z0-9_-]"), "")
            return if (clean.length >= 6) clean.take(64) else "phone" + UUID.randomUUID().toString().replace("-", "").take(12)
        }

        fun deviceName(): String {
            val m = Build.MANUFACTURER ?: ""
            val mo = Build.MODEL ?: "Android"
            val n = (m + " " + mo).trim()
            return if (n.length > 48) n.substring(0, 48) else n
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(6, TimeUnit.SECONDS)
            .pingInterval(15, TimeUnit.SECONDS)
            .build()
    }
    private var ws: WebSocket? = null
    private var destroyed = false
    private var addr = ""
    private var code = ""
    private var token = ""
    private var reconnect: Runnable? = null

    private var projection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null
    private var projectionReady = false
    private var sessionActive = false

    private var level = 1
    private var targetWidth = 960
    private var targetFps = 10
    private var jpegQuality = 55

    private val busy = AtomicBoolean(false)
    private var seq = 0
    private var dropped = 0
    private var lastFrameAt = 0L
    private var fpsFrames = 0
    private var fpsAt = System.currentTimeMillis()
    private var fpsReal = 0
    private var bytesWindow = 0L
    private var kbps = 0

    override fun onCreate() {
        super.onCreate()
        running = true
        createChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null || intent.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        addr = intent.getStringExtra(EXTRA_ADDR)?.trim().orEmpty()
        code = intent.getStringExtra(EXTRA_CODE)?.trim().orEmpty()
        token = getSharedPreferences(PREFS, MODE_PRIVATE).getString("token_$addr", "").orEmpty()
        if (addr.isEmpty()) {
            status = "缺少电脑地址"
            stopSelf()
            return START_NOT_STICKY
        }
        startAsForeground("正在连接 $addr")
        val rc = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
        @Suppress("DEPRECATION")
        val data: Intent? = intent.getParcelableExtra(EXTRA_RESULT_DATA)
        if (rc == Activity.RESULT_OK && data != null) setupProjection(rc, data) else {
            status = "未获得屏幕录制授权：请重新打开 App 点「开始被控」并允许录屏"
        }
        connect()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        destroyed = true
        running = false
        sessionActive = false
        reconnect?.let { mainHandler.removeCallbacks(it) }
        try { ws?.close(1000, "service-stop") } catch (_: Exception) {}
        ws = null
        stopCapture()
        super.onDestroy()
    }

    // ---------- 通知 / 前台 ----------
    private fun createChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        val ch = NotificationChannel("fleet_phone", "Remote Fleet 被控端", NotificationManager.IMPORTANCE_LOW)
        ch.description = "远程控制手机时的常驻通知"
        nm.createNotificationChannel(ch)
    }

    private fun startAsForeground(text: String) {
        val notif: Notification = Notification.Builder(this, "fleet_phone")
            .setContentTitle("Remote Fleet 被控端")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.stat_sys_upload)
            .setOngoing(true)
            .build()
        startForeground(1, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
    }

    // ---------- 录屏 ----------
    private fun setupProjection(resultCode: Int, data: Intent) {
        try {
            val wm = getSystemService(WindowManager::class.java)
            val bounds = wm.currentWindowMetrics.bounds
            val w = bounds.width()
            val h = bounds.height()
            if (w <= 0 || h <= 0) return
            screenWidth = w
            screenHeight = h
            val density = resources.displayMetrics.densityDpi
            val mpm = getSystemService(MediaProjectionManager::class.java)
            val mp = mpm.getMediaProjection(resultCode, data) ?: run {
                status = "录屏授权已失效：请重新点「开始被控」授权"
                return
            }
            mp.registerCallback(object : MediaProjection.Callback() {
                override fun onStop() {
                    stopCapture()
                    sessionActive = false
                }
            }, mainHandler)
            projection = mp
            val reader = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2)
            imageReader = reader
            reader.setOnImageAvailableListener({ r -> onImageAvailable(r) }, mainHandler)
            virtualDisplay = mp.createVirtualDisplay(
                "fleet-phone", w, h, density,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, reader.surface, null, mainHandler
            )
            projectionReady = true
        } catch (e: Exception) {
            projectionReady = false
            status = "录屏初始化失败：" + (e.message ?: "未知错误")
        }
    }

    private fun stopCapture() {
        projectionReady = false
        try { virtualDisplay?.release() } catch (_: Exception) {}
        virtualDisplay = null
        try { imageReader?.close() } catch (_: Exception) {}
        imageReader = null
        try { projection?.stop() } catch (_: Exception) {}
        projection = null
    }

    private fun onImageAvailable(reader: ImageReader) {
        val image: Image = try { reader.acquireLatestImage() } catch (e: Exception) { null } ?: return
        try {
            if (!sessionActive || ws == null) return
            val now = System.currentTimeMillis()
            if (now - lastFrameAt < 1000L / targetFps) return
            if (!busy.compareAndSet(false, true)) { dropped++; return }
            lastFrameAt = now
            try {
                sendImage(image)
            } catch (_: Exception) {
            } finally {
                busy.set(false)
            }
        } finally {
            try { image.close() } catch (_: Exception) {}
        }
    }

    private fun sendImage(image: Image) {
        val socket = ws ?: return
        val plane = image.planes[0]
        val w = image.width
        val h = image.height
        val pixelStride = plane.pixelStride
        val rowStride = plane.rowStride
        val rowPadding = rowStride - pixelStride * w
        val t0 = System.currentTimeMillis()
        val paddedW = w + rowPadding / pixelStride
        val padded = Bitmap.createBitmap(paddedW, h, Bitmap.Config.ARGB_8888)
        padded.copyPixelsFromBuffer(plane.buffer)
        val src: Bitmap = if (rowPadding == 0 && paddedW == w) padded else Bitmap.createBitmap(padded, 0, 0, w, h)
        val targetW = targetWidth.coerceAtMost(src.width).coerceAtLeast(2)
        val targetH = (src.height.toFloat() * targetW / src.width).toInt().coerceAtLeast(2)
        val scaled: Bitmap = if (targetW == src.width) src else Bitmap.createScaledBitmap(src, targetW, targetH, true)
        val out = ByteArrayOutputStream(96 * 1024)
        scaled.compress(Bitmap.CompressFormat.JPEG, jpegQuality, out)
        val jpeg = out.toByteArray()
        val encMs = System.currentTimeMillis() - t0
        val now = System.currentTimeMillis()
        val b64 = Base64.encodeToString(jpeg, Base64.NO_WRAP)

        if (scaled !== src) scaled.recycle()
        if (src !== padded) src.recycle()
        padded.recycle()

        seq++
        fpsFrames++
        bytesWindow += jpeg.size
        if (now - fpsAt >= 1000) {
            val span = (now - fpsAt).coerceAtLeast(1)
            fpsReal = Math.round(fpsFrames * 1000.0 / span).toInt()
            kbps = Math.round(bytesWindow * 8.0 / span).toInt()
            fpsFrames = 0
            bytesWindow = 0
            fpsAt = now
        }

        val msg = JSONObject()
        msg.put("type", "frame")
        msg.put("seq", seq)
        msg.put("ts", now)
        msg.put("width", targetW)
        msg.put("height", targetH)
        msg.put("sourceWidth", w)
        msg.put("sourceHeight", h)
        msg.put("display", 0)
        msg.put("viewOnly", false)
        val stats = JSONObject()
        stats.put("level", level)
        stats.put("name", levelName(level))
        stats.put("auto", true)
        stats.put("lockMax", false)
        stats.put("fps", targetFps)
        stats.put("fpsReal", fpsReal)
        stats.put("kbps", kbps)
        stats.put("captureMs", 0)
        stats.put("encodeMs", encMs)
        stats.put("buffered", socket.queueSize())
        stats.put("dropped", dropped)
        msg.put("stats", stats)
        msg.put("data", b64)
        socket.send(msg.toString())
        dropped = 0
    }

    private fun levelName(lv: Int): String = when (lv) {
        0 -> "省流"
        1 -> "标清"
        2 -> "高清"
        else -> "超清"
    }

    private fun setLevel(lv: Int) {
        level = lv.coerceIn(0, 3)
        when (level) {
            0 -> { targetWidth = 720; targetFps = 8; jpegQuality = 50 }
            1 -> { targetWidth = 960; targetFps = 10; jpegQuality = 55 }
            2 -> { targetWidth = 1280; targetFps = 10; jpegQuality = 55 }
            else -> { targetWidth = 1440; targetFps = 12; jpegQuality = 58 }
        }
    }

    // ---------- WebSocket 连接电脑 ----------
    private fun connect() {
        if (destroyed) return
        reconnect?.let { mainHandler.removeCallbacks(it) }
        reconnect = null
        status = "正在连接 $addr…"
        // addr 可以是 host:port（局域网直连）或 host:port/d/<电脑设备号>（经中继，连中继的手机网关）
        val req = Request.Builder().url("ws://$addr/phone").build()
        ws = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                status = "已连接电脑，正在注册…"
                val reg = JSONObject()
                reg.put("type", "register")
                reg.put("deviceId", deviceId(this@PhoneService))
                reg.put("name", deviceName())
                reg.put("width", screenWidth)
                reg.put("height", screenHeight)
                if (token.isNotEmpty()) reg.put("token", token) else reg.put("code", code)
                webSocket.send(reg.toString())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                try { handleMessage(webSocket, JSONObject(text)) } catch (_: Exception) {}
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                try { webSocket.close(1000, null) } catch (_: Exception) {}
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                socketGone(reason.ifEmpty { "已断开" })
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                socketGone(t.message ?: "连接失败")
            }
        })
    }

    private fun socketGone(reason: String) {
        if (destroyed) return
        sessionActive = false
        ws = null
        status = "连接已断开（$reason），2 秒后重连…"
        val r = Runnable { if (!destroyed) connect() }
        reconnect = r
        mainHandler.postDelayed(r, 2000)
    }

    private fun sendJson(obj: JSONObject) {
        try { ws?.send(obj.toString()) } catch (_: Exception) {}
    }

    private fun handleMessage(socket: WebSocket, msg: JSONObject) {
        when (msg.optString("type")) {
            "registered" -> {
                if (msg.optBoolean("ok", false)) {
                    token = msg.optString("token", token)
                    getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("token_$addr", token).apply()
                    status = "已接入「${msg.optString("name", "电脑")}」，等待电脑控制（可切到后台）"
                } else {
                    val err = msg.optString("error", "注册失败")
                    status = "注册失败：$err"
                    if (err.contains("配对码")) {
                        // 配对码错误：清掉旧令牌，提示重新填写
                        token = ""
                    }
                }
            }
            "auth" -> {
                val ack = JSONObject()
                ack.put("type", "auth_ack")
                ack.put("ok", true)
                ack.put("deviceId", deviceId(this))
                ack.put("name", deviceName())
                ack.put("os", "Android " + Build.VERSION.RELEASE)
                ack.put("screen", JSONObject().put("width", screenWidth).put("height", screenHeight))
                ack.put("monitors", JSONArray().put(JSONObject().put("index", 0).put("width", screenWidth).put("height", screenHeight).put("primary", true)))
                ack.put("idleTimeoutMs", 30000)
                sendJson(ack)
            }
            "claim" -> {
                val ack = JSONObject()
                ack.put("type", "claim_ack")
                if (projectionReady) {
                    ack.put("ok", true)
                    ack.put("viewOnly", false)
                    ack.put("monitors", JSONArray().put(JSONObject().put("index", 0).put("width", screenWidth).put("height", screenHeight).put("primary", true)))
                    ack.put("idleTimeoutMs", 30000)
                    sessionActive = true
                    dropped = 0
                    status = "正在被电脑控制…"
                } else {
                    ack.put("ok", false)
                    ack.put("reason", "手机未授予屏幕录制权限：请在手机上重新打开 App 并点「开始被控」授权")
                    status = "电脑请求控制，但手机没有录屏权限"
                }
                sendJson(ack)
            }
            "subscribe" -> {
                if (msg.has("level")) setLevel(msg.optInt("level", level))
            }
            "input" -> {
                val ev = msg.optJSONObject("event")
                if (ev == null) {
                    sendJson(JSONObject().put("type", "input_ack").put("ok", true).put("t0", 0))
                    return
                }
                val t0 = ev.optLong("t0", 0)
                FleetAccessibilityService.inject(this, ev) { ok, err ->
                    val ack = JSONObject()
                    ack.put("type", "input_ack")
                    ack.put("ok", ok)
                    ack.put("t0", t0)
                    if (!ok && err != null) ack.put("message", err)
                    sendJson(ack)
                }
            }
            "release" -> {
                sessionActive = false
                dropped = 0
                sendJson(JSONObject().put("type", "ended").put("reason", "released-by-user"))
                status = "已接入电脑，等待被控（可切到后台）"
            }
            "ping" -> sendJson(JSONObject().put("type", "pong"))
            "ended" -> {
                status = "会话已结束：" + msg.optString("message", msg.optString("reason", ""))
            }
        }
    }
}
