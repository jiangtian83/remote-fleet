package top.jiangtian.remotefleet

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Context
import android.graphics.Path
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONObject
import kotlin.math.hypot

/**
 * 把电脑端发来的输入事件（鼠标移动/点击/滚轮、键盘输入/按键）注入到安卓系统：
 *  - 点击 / 长按 / 拖动 / 滚动：dispatchGesture 手势
 *  - 文字输入 / 退格 / 回车：通过无障碍节点 ACTION_SET_TEXT / ACTION_IME_ENTER 写进当前焦点输入框
 *  - Esc：全局返回键
 * 说明：安卓不允许普通应用任意注入硬件按键（需要 root 或输入法），所以这里用无障碍能力做等价操作。
 */
class FleetAccessibilityService : AccessibilityService() {

    companion object {
        @Volatile
        var instance: FleetAccessibilityService? = null

        fun isEnabled(ctx: Context): Boolean {
            val enabled = Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: return false
            val full = ctx.packageName + "/" + FleetAccessibilityService::class.java.name
            val short = ctx.packageName + "/." + FleetAccessibilityService::class.java.simpleName
            return enabled.split(':').any { it == full || it == short }
        }

        /** 供 PhoneService 调用；回调在主线程执行 */
        fun inject(ctx: Context, event: JSONObject, onResult: (Boolean, String?) -> Unit) {
            val svc = instance
            if (svc == null) {
                onResult(false, "手机端未开启无障碍服务：请在 App 里点「开启无障碍服务」并允许 Remote Fleet 被控端")
                return
            }
            svc.handler.post { svc.handleEvent(event, onResult) }
        }
    }

    private val handler = Handler(Looper.getMainLooper())
    private var downX = 0f
    private var downY = 0f
    private var hasDown = false
    private var downButton = "left"
    private var hoverX = 0f
    private var hoverY = 0f

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    override fun onInterrupt() {}

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}

    private fun screenW(): Int = if (PhoneService.screenWidth > 0) PhoneService.screenWidth else resources.displayMetrics.widthPixels
    private fun screenH(): Int = if (PhoneService.screenHeight > 0) PhoneService.screenHeight else resources.displayMetrics.heightPixels

    private fun handleEvent(ev: JSONObject, onResult: (Boolean, String?) -> Unit) {
        val action = ev.optString("action")
        val sw = screenW().toFloat()
        val sh = screenH().toFloat()
        val vw = ev.optDouble("viewWidth", 0.0).toFloat()
        val vh = ev.optDouble("viewHeight", 0.0).toFloat()
        val rawX = ev.optDouble("x", 0.0).toFloat()
        val rawY = ev.optDouble("y", 0.0).toFloat()
        val x = (if (vw > 0f) rawX / vw * sw else rawX).coerceIn(1f, sw - 1f)
        val y = (if (vh > 0f) rawY / vh * sh else rawY).coerceIn(1f, sh - 1f)

        when (action) {
            "move" -> {
                hoverX = x; hoverY = y
                onResult(true, null)
            }
            "down" -> {
                downX = x; downY = y; hasDown = true
                downButton = ev.optString("button", "left")
                hoverX = x; hoverY = y
                onResult(true, null)
            }
            "up" -> {
                val btn = ev.optString("button", downButton)
                val sx = if (hasDown) downX else x
                val sy = if (hasDown) downY else y
                hasDown = false
                val dist = hypot((x - sx).toDouble(), (y - sy).toDouble())
                if (dist < 24.0) {
                    val isRight = btn == "right" || btn == "middle"
                    tap(x, y, if (isRight) 650L else 60L, onResult)
                } else {
                    drag(sx, sy, x, y, 220L, onResult)
                }
            }
            "wheel" -> {
                val dy = ev.optDouble("deltaY", 0.0).toFloat()
                val cx = if (hoverX > 0f) hoverX else sw / 2f
                val cy = if (hoverY > 0f) hoverY else sh / 2f
                val span = sh * 0.32f
                // 桌面滚轮：deltaY>0 表示向下滚动内容 → 手指自下而上滑动
                if (dy >= 0f) drag(cx, (cy + span).coerceAtMost(sh - 1f), cx, (cy - span).coerceAtLeast(1f), 180L, onResult)
                else drag(cx, (cy - span).coerceAtLeast(1f), cx, (cy + span).coerceAtMost(sh - 1f), 180L, onResult)
            }
            "type" -> {
                val ok = typeText(ev.optString("text", ""))
                onResult(ok, if (ok) null else "手机端无法向当前输入框写入文字（目标界面可能禁止无障碍输入）")
            }
            "keyDown" -> onKey(ev.optString("code"), onResult)
            "keyUp" -> onResult(true, null)
            else -> onResult(true, null)
        }
    }

    private fun tap(x: Float, y: Float, duration: Long, onResult: (Boolean, String?) -> Unit) {
        val p = Path()
        p.moveTo(x.coerceIn(1f, screenW().toFloat() - 1f), y.coerceIn(1f, screenH().toFloat() - 1f))
        val stroke = GestureDescription.StrokeDescription(p, 0, duration)
        val gesture = GestureDescription.Builder().addStroke(stroke).build()
        val ok = dispatchGesture(gesture, object : GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription?) { onResult(true, null) }
            override fun onCancelled(gestureDescription: GestureDescription?) { onResult(false, "手势被系统取消") }
        }, null)
        if (!ok) onResult(false, "手势注入失败")
    }

    private fun drag(x1: Float, y1: Float, x2: Float, y2: Float, duration: Long, onResult: (Boolean, String?) -> Unit) {
        val p = Path()
        p.moveTo(x1.coerceIn(1f, screenW().toFloat() - 1f), y1.coerceIn(1f, screenH().toFloat() - 1f))
        p.lineTo(x2.coerceIn(1f, screenW().toFloat() - 1f), y2.coerceIn(1f, screenH().toFloat() - 1f))
        val stroke = GestureDescription.StrokeDescription(p, 0, duration)
        val gesture = GestureDescription.Builder().addStroke(stroke).build()
        val ok = dispatchGesture(gesture, object : GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription?) { onResult(true, null) }
            override fun onCancelled(gestureDescription: GestureDescription?) { onResult(false, "手势被系统取消") }
        }, null)
        if (!ok) onResult(false, "手势注入失败")
    }

    private fun focusedEditable(): AccessibilityNodeInfo? {
        val root = rootInActiveWindow ?: return null
        val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        if (focused != null && focused.isEditable) return focused
        return findEditable(root, 0)
    }

    private fun findEditable(node: AccessibilityNodeInfo?, depth: Int): AccessibilityNodeInfo? {
        if (node == null || depth > 25) return null
        if (node.isEditable && node.isEnabled && node.isVisibleToUser) return node
        for (i in 0 until node.childCount) {
            val r = findEditable(node.getChild(i), depth + 1)
            if (r != null) return r
        }
        return null
    }

    private fun typeText(text: String): Boolean {
        if (text.isEmpty()) return true
        val target = focusedEditable() ?: return false
        return try {
            val cur = target.text?.toString() ?: ""
            val args = Bundle()
            args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, cur + text)
            target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        } catch (e: Exception) {
            false
        }
    }

    private fun onKey(code: String, onResult: (Boolean, String?) -> Unit) {
        when (code) {
            "Escape" -> {
                performGlobalAction(GLOBAL_ACTION_BACK)
                onResult(true, null)
            }
            "Backspace" -> {
                try {
                    val node = focusedEditable()
                    val cur = node?.text?.toString()
                    if (node != null && !cur.isNullOrEmpty()) {
                        val args = Bundle()
                        args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, cur.substring(0, cur.length - 1))
                        node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
                    }
                } catch (_: Exception) {}
                onResult(true, null)
            }
            "Enter" -> {
                try {
                    val node = focusedEditable()
                    if (node != null) {
                        val ok = node.performAction(AccessibilityNodeInfo.ACTION_IME_ENTER)
                        if (!ok) node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                    }
                } catch (_: Exception) {}
                onResult(true, null)
            }
            else -> onResult(true, null)   // Tab / 修饰键等安卓没有对应动作，忽略
        }
    }
}
