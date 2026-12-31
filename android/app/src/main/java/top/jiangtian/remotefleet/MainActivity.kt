package top.jiangtian.remotefleet

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.text.InputType
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity

/**
 * 手机被控端主界面：填写电脑端「手机被控端」面板里显示的地址与配对码 → 授权录屏 → 启动前台服务。
 */
class MainActivity : AppCompatActivity() {

    private lateinit var etAddr: EditText
    private lateinit var etCode: EditText
    private lateinit var tvStatus: TextView
    private lateinit var btnA11y: Button
    private val handler = Handler(Looper.getMainLooper())
    private val updater = object : Runnable {
        override fun run() {
            renderStatus()
            handler.postDelayed(this, 700)
        }
    }
    private val prefs by lazy { getSharedPreferences(PhoneService.PREFS, MODE_PRIVATE) }
    private var linkCode = ""
    private fun linkCodeForStart(): String = linkCode // 链接里的配对码（startFlow 时解析，onActivityResult 里取用）

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val dp = resources.displayMetrics.density
        fun px(v: Int) = (v * dp).toInt()
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(px(20), px(26), px(20), px(26))
        }
        root.addView(TextView(this).apply {
            text = "Remote Fleet 手机被控端"
            textSize = 22f
        })
        root.addView(TextView(this).apply {
            text = "先在电脑上打开 Remote Fleet 控制台 →「设置 → 手机被控端（电脑操控 Android 手机）」，点开启后查看「地址」和「配对码」，填到下面再点开始。\n\n同一 Wi-Fi 用局域网地址；外网用「中继 · 名字」地址（如 1.2.3.4:17610/d/xxxx），也可以直接把面板上的 rfphone:// 二维码内容整段粘贴到地址栏，配对码会自动拆出来。\n\n手机需要允许屏幕录制才能被看到画面；要允许电脑点击和打字，还需要开启无障碍服务。"
            textSize = 14f
            setPadding(0, px(10), 0, px(16))
        })
        etAddr = EditText(this).apply {
            hint = "电脑地址（如 192.168.1.5:17650 或 中继地址 1.2.3.4:17610/d/<设备号>，也可直接粘贴 rfphone:// 链接）"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setSingleLine()
            setText(prefs.getString("addr", ""))
        }
        root.addView(etAddr, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        etCode = EditText(this).apply {
            hint = "6 位配对码（已配对过可留空）"
            inputType = InputType.TYPE_CLASS_NUMBER
            setSingleLine()
            setText(prefs.getString("code", ""))
        }
        root.addView(etCode, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        val btnStart = Button(this).apply {
            text = "授权屏幕录制并开始被控"
            setOnClickListener { startFlow() }
        }
        root.addView(btnStart, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = px(18) })

        btnA11y = Button(this).apply {
            setOnClickListener { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
        }
        root.addView(btnA11y, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = px(10) })

        val btnStop = Button(this).apply {
            text = "停止被控（断开连接并释放录屏）"
            setOnClickListener {
                stopService(Intent(this@MainActivity, PhoneService::class.java))
                Toast.makeText(this@MainActivity, "已停止被控", Toast.LENGTH_SHORT).show()
            }
        }
        root.addView(btnStop, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = px(10) })

        tvStatus = TextView(this).apply {
            textSize = 14f
            setPadding(0, px(18), 0, 0)
        }
        root.addView(tvStatus)

        val scroll = ScrollView(this).apply { addView(root) }
        setContentView(scroll)
        askNotificationPermission()
    }

    override fun onResume() {
        super.onResume()
        handler.post(updater)
    }

    override fun onPause() {
        super.onPause()
        handler.removeCallbacks(updater)
    }

    private fun renderStatus() {
        val a11y = FleetAccessibilityService.isEnabled(this)
        btnA11y.text = if (a11y) "无障碍服务：已开启 ✓" else "开启无障碍服务（点击 / 打字必需）"
        btnA11y.isEnabled = !a11y
        val svc = if (PhoneService.running) PhoneService.status else "未运行"
        tvStatus.text = "无障碍：${if (a11y) "已开启" else "未开启（只能看画面）"}\n屏幕：${PhoneService.screenWidth}×${PhoneService.screenHeight}\n状态：$svc"
    }

    private fun askNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf("android.permission.POST_NOTIFICATIONS"), 101)
        }
    }

    /**
     * 解析用户填写的地址，返回「规范化地址 to 链接里的配对码（没有则 null）」。
     * 支持三种写法：
     *   192.168.1.5:17650                        局域网直连
     *   106.15.49.171:17610/d/<电脑设备号>        经中继（电脑控制台「中继 · 名字」卡片上显示的地址）
     *   rfphone://host:port?code=123456&dev=<设备号>  电脑面板上的完整二维码链接（自动拆出地址与配对码）
     */
    private fun normalizeTarget(raw: String): Pair<String, String?> {
        var s = raw.trim()
        var code: String? = null
        if (s.startsWith("rfphone://")) {
            val u = android.net.Uri.parse(s)
            val host = u.host ?: ""
            val port = if (u.port > 0) u.port else 17650
            val dev = u.getQueryParameter("dev")
            val c = u.getQueryParameter("code")
            if (c != null && Regex("^\\d{6}$").matches(c)) code = c
            s = if (!dev.isNullOrBlank()) "$host:$port/d/$dev" else "$host:$port"
        }
        return s to code
    }

    private fun startFlow() {
        val (addr, parsedCode) = normalizeTarget(etAddr.text.toString())
        val typedCode = etCode.text.toString().trim()
        val code = if (typedCode.isNotEmpty()) typedCode else (parsedCode ?: "")
        val hasToken = !prefs.getString("token_$addr", "").isNullOrEmpty()
        if (!Regex("^[A-Za-z0-9_.\\-]+:\\d{1,5}(/d/[A-Za-z0-9_-]{6,64})?$").matches(addr)) {
            Toast.makeText(this, "请填写「电脑地址:端口」（如 192.168.1.5:17650）或中继地址「地址:端口/d/设备号」，也可以粘贴 rfphone:// 链接", Toast.LENGTH_LONG).show()
            return
        }
        if (!Regex("^\\d{6}$").matches(code) && !(code.isEmpty() && hasToken)) {
            Toast.makeText(this, "请填写电脑上显示的 6 位配对码", Toast.LENGTH_LONG).show()
            return
        }
        if (!FleetAccessibilityService.isEnabled(this)) {
            Toast.makeText(this, "提示：无障碍服务未开启，电脑端只能看画面、不能点击/输入。请先点「开启无障碍服务」", Toast.LENGTH_LONG).show()
        }
        linkCode = code
        etAddr.setText(addr)
        etCode.setText(code)
        prefs.edit().putString("addr", addr).putString("code", code).apply()
        val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
        @Suppress("DEPRECATION")
        startActivityForResult(mpm.createScreenCaptureIntent(), REQ_PROJECTION)
    }

    @Deprecated("Android 原生结果回调，避免额外依赖")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQ_PROJECTION) return
        if (resultCode != Activity.RESULT_OK || data == null) {
            Toast.makeText(this, "取消了屏幕录制授权，无法被控", Toast.LENGTH_LONG).show()
            return
        }
        val i = Intent(this, PhoneService::class.java).apply {
            action = PhoneService.ACTION_START
            putExtra(PhoneService.EXTRA_ADDR, etAddr.text.toString().trim())
            putExtra(PhoneService.EXTRA_CODE, (etCode.text.toString().trim().ifEmpty { linkCodeForStart() }))
            putExtra(PhoneService.EXTRA_RESULT_CODE, resultCode)
            putExtra(PhoneService.EXTRA_RESULT_DATA, data)
        }
        startForegroundService(i)
        Toast.makeText(this, "已开始被控，请保持通知常驻；可切到后台", Toast.LENGTH_LONG).show()
    }

    companion object {
        private const val REQ_PROJECTION = 9001
    }
}
