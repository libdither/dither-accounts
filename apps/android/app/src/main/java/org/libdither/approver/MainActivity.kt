package org.libdither.approver

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.util.Base64
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * The app's one screen, with four views: Requests (what waits, the pairings and their links, wake-ups), Pair,
 * Passkeys and Log. Hand-built views: there is little to show and nothing to load.
 */
class MainActivity : Activity() {
    private lateinit var content: LinearLayout
    private lateinit var tabs: LinearLayout
    private var tab = "home"
    private var linkText = ""
    private var link: PairLink.Parsed? = null
    private var deviceName = Build.MODEL ?: "Android phone"
    private var pairMsg: String? = null
    private var pairing = false
    private var preparing = false
    private var keyMsg: String? = null
    private var justPaired: Pairing? = null
    private var pushMsg: String? = null
    /** Request ids whose raw signed text/payload or file list is toggled open. */
    private val expandedRaw = mutableSetOf<String>()
    private val expandedFiles = mutableSetOf<String>()
    private val onChange: () -> Unit = { render() }
    /** The shown requests' countdowns, updated each second without rebuilding the view. */
    private val countdowns = mutableListOf<Pair<TextView, Long>>()
    private val tick = object : Runnable {
        override fun run() {
            for ((t, at) in countdowns) t.text = expiresIn(at)
            Links.main.postDelayed(this, 1000)
        }
    }

    private fun expiresIn(at: Long): String {
        val s = ((at - System.currentTimeMillis()) / 1000).coerceAtLeast(0)
        return "Expires in: " + if (s >= 60) "${s / 60} min ${s % 60} s" else "$s s"
    }

    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        Links.init(this)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(TextView(this).apply {
            text = "dither-approver"
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
            setTypeface(typeface, Typeface.BOLD)
            setPadding(dp(16), dp(12), dp(16), dp(4))
        })
        tabs = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(dp(8), 0, dp(8), 0) }
        root.addView(tabs)
        content = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(16), dp(8), dp(16), dp(24)) }
        root.addView(ScrollView(this).apply { addView(content) }, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        root.setOnApplyWindowInsetsListener { v, insets ->
            val i = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime() or WindowInsets.Type.displayCutout())
            v.setPadding(i.left, i.top, i.right, i.bottom)
            WindowInsets.CONSUMED
        }
        setContentView(root)
        handle(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    override fun onStart() {
        super.onStart()
        Links.listen(onChange)
        Links.setForeground(true)
        Notify.show(this)
        Links.main.post(tick)
        render()
    }

    override fun onStop() {
        Links.main.removeCallbacks(tick)
        Links.unlisten(onChange)
        Links.setForeground(false)
        Notify.show(this)
        super.onStop()
    }

    /** A pairing link from the QR (the system camera or a browser opening it) fills the Pair view; pairing waits for a tap. */
    private fun handle(i: Intent?) {
        val data = i?.dataString ?: return
        if (!data.startsWith("dither-approver:")) return
        useLink(data)
        i.data = null
    }

    private fun useLink(text: String) {
        linkText = text.trim()
        link = PairLink.parse(linkText, BuildConfig.DEBUG)
        justPaired = null
        pairMsg = if (link == null) {
            if (BuildConfig.DEBUG) "That is not a pairing link (dither-approver://pair?url=…&code=…)." else "That is not a pairing link (dither-approver://pair?url=https://…&code=…)."
        } else null
        tab = "pair"
        render()
    }

    @Deprecated("Activity result")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == 2 && resultCode == RESULT_OK) data?.getStringExtra(ScanActivity.EXTRA_TEXT)?.let { useLink(it) }
    }

    // ------------------------------------------------------------------ views

    private fun render() {
        renderTabs()
        countdowns.clear()
        content.removeAllViews()
        when (tab) {
            "home" -> home()
            "pair" -> pair()
            "keys" -> keys()
            "log" -> log()
        }
    }

    private fun renderTabs() {
        tabs.removeAllViews()
        val waiting = Approvals.pending.size + Asks.pending.size
        for ((id, label) in listOf("home" to if (waiting > 0) "Requests ($waiting)" else "Requests", "pair" to "Pair", "keys" to "Passkeys", "log" to "Log")) {
            tabs.addView(Button(this, null, android.R.attr.borderlessButtonStyle).apply {
                text = label
                isAllCaps = false
                alpha = if (id == tab) 1f else 0.6f
                setTypeface(typeface, if (id == tab) Typeface.BOLD else Typeface.NORMAL)
                setOnClickListener { tab = id; render() }
            })
        }
    }

    private fun home() {
        val selectable = Asks.selectable()
        if (selectable.size >= 2) {
            val n = selectable.count { it.first.selected }
            button(if (n > 0) "Approve selected ($n) 🔒" else "Approve selected") {
                if (n > 0) confirm("Approve $n requests?", selectable.filter { it.first.selected }.joinToString("\n") { "• ${it.first.a.display.title}" }) {
                    Asks.approveSelected(this); render()
                }
            }.isEnabled = n > 0
            text(quickState(), muted = true)
        }
        for (x in Asks.pending.sortedBy { it.a.ask.expires }) ask(x, selectable.size >= 2 && selectable.any { it.first === x })
        val first = Approvals.pending.firstOrNull()
        if (first != null) request(first) else if (Asks.pending.isEmpty()) text("Nothing waiting.", muted = true)
        if (Approvals.pending.size > 1) text("${Approvals.pending.size - 1} more waiting after this one.", muted = true)

        heading("Paired managers")
        if (Store.pairings.isEmpty()) {
            text("Not paired. On the manager's page: Approvers → Pair a phone, then scan its QR or paste its link here.")
            button("Pair") { tab = "pair"; render() }
        }
        for (p in Store.pairings) {
            text(p.url, bold = true)
            text("This phone there: ${p.name.ifEmpty { "(no name)" }}, ${p.deviceId}, paired ${time(p.pairedAt)}", muted = true)
            text("Key fingerprint  ${p.fingerprint}", mono = true)
            text(p.approvalFingerprint?.let { "Approval key     $it${if (p.approvalQuick) " (quick)" else ""}" } ?: "Approval key     not made yet (it needs a screen lock)", mono = true)
            if (p.approvalAlias != null && !p.approvalQuick) migrate(p)
            text(if (p.forgotten) "The manager no longer knows this phone. Pair again." else "Link: ${Links.state(p.deviceId)}")
            row(button("Unpair", add = false) {
                confirm("Unpair from ${p.url}?", "This phone stops answering it. Its passkeys stay until you delete them; remove the phone on the page too.") { Pairings.unpair(p); render() }
            })
        }

        if (Store.pairings.any { it.approvalQuick || it.nextAlias != null }) quickSettings()

        heading("Wake-ups")
        val endpoint = Store.pushEndpoint
        text(
            when {
                endpoint != null -> "On, through ${Push.distributor(this) ?: "UnifiedPush"}. A request waiting on the manager wakes this app."
                else -> "Off${Store.pushStatus?.let { " ($it)" } ?: ""}. Without them, requests reach this phone only while the app is open."
            },
        )
        pushMsg?.let { text(it) }
        if (endpoint == null) button("Turn on (UnifiedPush)") {
            askNotifications()
            Push.enable(this) { pushMsg = it; render() }
        } else button("Turn off") { Push.disable(this); render() }
    }

    private fun request(x: Pending) {
        val r = x.r
        heading(if (r.op == "create") "Create a passkey" else "Sign in")
        field("Account", if (r.accountKind.isNotEmpty()) "${r.accountLabel} (${r.accountKind})" else r.accountLabel)
        field("Site", r.rpId)
        field("Asked from", r.origin)
        field("Why", r.reason.ifEmpty { "(no reason given)" })
        field("Asked at", time(x.receivedAt, "HH:mm:ss"))
        field("Approved for ${r.rpId} today", "${Store.signedToday(r.rpId)} times")
        x.credential?.let { field("Passkey", "${it.id.take(8)}…, used ${it.counter} times") }
        field("Manager", x.p.url)
        countdowns += text(expiresIn(r.expiresAt)) to r.expiresAt
        x.note?.let { text(it) }
        row(
            button(if (x.busy) "Waiting…" else "Approve", add = false) { Approvals.approve(this, x); render() },
            button("Deny", add = false) { Approvals.deny(x) },
        )
    }

    /** An approval: what it is, who asks, structured summary for merge/card (or raw body), message, and action buttons. */
    private fun ask(x: Asked, selectable: Boolean = false) {
        val d = x.a.display
        val kindLabel = when (d.kind) {
            "card" -> "Card"
            "lease" -> "Lease"
            "fillcard" -> "Fill card"
            "press" -> "Press button"
            "merge" -> "Merge"
            else -> d.kind.replaceFirstChar { it.uppercase() }
        }
        heading("$kindLabel: ${d.title}")
        field("Asked by", if (d.urgency == "normal") "${d.asker} · ${d.kind}" else "${d.asker} · ${d.kind} (${d.urgency})")
        field("Manager", x.p.url)
        countdowns += text(expiresIn(x.a.ask.expires)) to x.a.ask.expires

        liveViewLink(x.p.url, d.kind, d.asker, d.body)?.let { url ->
            button("Open live view") {
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url)))
                } catch (_: android.content.ActivityNotFoundException) {
                    android.widget.Toast.makeText(this, "Open the live view link below in a browser.", android.widget.Toast.LENGTH_LONG).show()
                }
            }
            text("Use Zoom to tap for small controls. Return here after completing the check.", muted = true)
        }

        val handled = when (d.kind) {
            "card" -> renderCardAsk(x.a.id, d)
            "lease" -> renderLeaseAsk(x.a.id, d)
            "fillcard" -> renderFillCardAsk(x.a.id, d)
            "press" -> renderPressAsk(x.a.id, d)
            "merge" -> renderMergeAsk(x.a.id, d)
            else -> false
        }
        if (!handled) {
            if (d.body.isNotEmpty()) addBodyBox(d.body, mono = true)
            if (d.payloadLines.isNotEmpty()) {
                text("Payload (signed)", muted = true)
                text(d.payloadLines.joinToString("\n"), mono = true).setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            }
        }
        val msg = EditText(this).apply {
            hint = "A message with the answer (optional)"
            setText(x.message)
            filters = arrayOf(android.text.InputFilter.LengthFilter(Statement.MAX_MESSAGE))
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            addTextChangedListener(object : android.text.TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                override fun afterTextChanged(s: android.text.Editable?) { x.message = s?.toString().orEmpty() }
            })
        }
        content.addView(msg)
        x.note?.let { text(it) }
        val wrap = android.widget.GridLayout(this).apply { columnCount = 3 }
        for (act in d.actions.sortedBy { it.id == "deny" }) {
            wrap.addView(Button(this).apply {
                text = when {
                    x.busy && act.signed -> "Waiting…"
                    act.signed && act.id != "deny" -> "${act.label} 🔒"
                    else -> act.label
                }
                isAllCaps = false
                isEnabled = !x.busy
                setOnClickListener { Asks.act(this@MainActivity, x, act); render() }
            })
        }
        content.addView(wrap)
        if (selectable) content.addView(CheckBox(this).apply {
            text = "Include in Approve selected"
            isChecked = x.selected
            setOnCheckedChangeListener { _, on -> x.selected = on; render() }
        })
        if (d.actions.any { it.signed && it.id != "deny" }) {
            text(if (x.p.approvalQuick) "🔒 signs with this phone's quick-approval key. ${quickState()}" else "🔒 signs with this phone's approval key, after your fingerprint or PIN.", muted = true)
        }
    }

    private fun addBodyBox(textStr: String, mono: Boolean) {
        val body = TextView(this).apply {
            text = textStr
            if (mono) typeface = Typeface.MONOSPACE
            setTextSize(TypedValue.COMPLEX_UNIT_SP, if (mono) 12f else 14f)
            setTextIsSelectable(true)
            setPadding(dp(10), dp(8), dp(10), dp(8))
        }
        val scroll = ScrollView(this).apply {
            isNestedScrollingEnabled = true
            isVerticalScrollBarEnabled = true
            setBackgroundColor(0x14808080)
            addView(body)
        }
        content.addView(scroll, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        // At most about a third of the screen; longer bodies scroll inside.
        val max = resources.displayMetrics.heightPixels / 3
        scroll.post { if (scroll.height > max) scroll.layoutParams = scroll.layoutParams.apply { height = max } }
    }

    /** Structured view for a `card` approval: prominent action, memo, spend limit, type, reason, and collapsible raw payload. */
    private fun renderCardAsk(id: String, d: Statement.Display): Boolean {
        val f = Statement.payloadFields(d.payload)
        val op = f["op"] ?: return false
        val opLabel = when (op) {
            "create" -> "Create virtual card"
            "update" -> "Update card"
            "pause" -> "Pause card"
            "resume" -> "Resume card"
            "close" -> "Close card permanently"
            "reveal" -> "Reveal PAN / CVV / expiry"
            else -> op
        }
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0x18808080)
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        fun line(t: String, bold: Boolean = false, muted: Boolean = false, mono: Boolean = false, sp: Float = 15f) {
            box.addView(TextView(this).apply {
                text = t
                setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
                if (bold) setTypeface(typeface, Typeface.BOLD)
                if (mono) typeface = Typeface.MONOSPACE
                if (muted) alpha = 0.72f
                setPadding(0, dp(2), 0, dp(2))
            })
        }
        line(opLabel, bold = true, sp = 16f)
        f["memo"]?.let { line("Memo: $it", bold = true) }
        val cents = f["limit-cents"]?.toLongOrNull()
        val dur = f["limit-duration"]
        if (cents != null && dur != null) {
            line("Limit: ${Statement.formatCardLimit(cents, dur)}", bold = true, sp = 16f)
        }
        f["type"]?.let {
            val nice = when (it) {
                "SINGLE_USE" -> "Single-use"
                "MERCHANT_LOCKED" -> "Merchant-locked"
                "UNLOCKED" -> "Unlocked"
                else -> it
            }
            line("Type: $nice")
        }
        f["card-id"]?.let { line("Card: $it", mono = true, sp = 12f) }
        f["funding"]?.let { line("Funding: $it", mono = true, sp = 12f) }
        f["account"]?.let { line("Account: $it", muted = true, mono = true, sp = 12f) }
        val reason = d.body.lines().firstOrNull { it.startsWith("Reason:") }?.removePrefix("Reason:")?.trim()
            ?: d.body.lines().firstOrNull { it.isNotBlank() && !it.startsWith("Action:") && !it.startsWith("Account:") && !it.startsWith("Card:") && !it.startsWith("Memo:") && !it.startsWith("Type:") && !it.startsWith("Limit:") && !it.startsWith("Funding:") }?.trim()
        if (!reason.isNullOrEmpty()) line("Reason: $reason")
        content.addView(box, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        addRawToggle(id, d)
        return true
    }

    /** Structured view for a `lease` approval: temporary capability scope, ops, TTL, uses, constraints, and collapsible raw payload. */
    private fun renderLeaseAsk(id: String, d: Statement.Display): Boolean {
        val f = Statement.payloadFields(d.payload)
        val iface = f["interface"] ?: return false
        val ops = f["ops"]?.split(",")?.filter { it.isNotEmpty() } ?: return false
        val ttl = f["ttl-sec"]?.toIntOrNull() ?: return false
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0x18808080)
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        fun line(t: String, bold: Boolean = false, muted: Boolean = false, mono: Boolean = false, sp: Float = 15f) {
            box.addView(TextView(this).apply {
                text = t
                setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
                if (bold) setTypeface(typeface, Typeface.BOLD)
                if (mono) typeface = Typeface.MONOSPACE
                if (muted) alpha = 0.72f
                setPadding(0, dp(2), 0, dp(2))
            })
        }
        line("Temporary access lease", bold = true, sp = 16f)
        line("Interface: $iface  ·  For ${Statement.formatLeaseTtl(ttl)}", bold = true, sp = 15f)
        f["max-uses"]?.let { line("Max calls: $it", bold = true) }
        f["url-prefix"]?.let { line("URL prefix: $it", mono = true, sp = 12f) }
        f["max-cents"]?.toLongOrNull()?.let { line("Spend cap: $%.2f".format(java.util.Locale.US, it / 100.0), bold = true) }
        line("Allowed ops (${ops.size}):", muted = true, sp = 13f)
        line(ops.joinToString(", "), mono = true, sp = 12f)
        f["app"]?.let { line("App: $it", muted = true, mono = true, sp = 12f) }
        f["account"]?.let { line("Account: $it", muted = true, mono = true, sp = 12f) }
        val reason = d.body.lines().firstOrNull { it.startsWith("Reason:") }?.removePrefix("Reason:")?.trim()
        if (!reason.isNullOrEmpty()) line("Reason: $reason")
        content.addView(box, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        addRawToggle(id, d)
        return true
    }

    /** Structured view for a `fillcard` approval: source card metadata + target site URL (PAN/CVV stay blind to the agent). */
    private fun renderFillCardAsk(id: String, d: Statement.Display): Boolean {
        val f = Statement.payloadFields(d.payload)
        val url = f["url"] ?: return false
        val lastFour = f["last-four"] ?: return false
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0x18808080)
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        fun line(t: String, bold: Boolean = false, muted: Boolean = false, mono: Boolean = false, sp: Float = 15f) {
            box.addView(TextView(this).apply {
                text = t
                setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
                if (bold) setTypeface(typeface, Typeface.BOLD)
                if (mono) typeface = Typeface.MONOSPACE
                if (muted) alpha = 0.72f
                setPadding(0, dp(2), 0, dp(2))
            })
        }
        line("Fill virtual card (secret-blind)", bold = true, sp = 16f)
        line("Card ending ••••$lastFour", bold = true, sp = 15f)
        line("Into: $url", mono = true, sp = 12f)
        for (raw in d.body.lines()) {
            val t = raw.trim()
            if (t.startsWith("Memo:") || t.startsWith("Limit:") || t.startsWith("Target:") || t.startsWith("Reason:")) {
                line(t, bold = t.startsWith("Limit:"))
            }
        }
        f["app"]?.let { line("App: $it", muted = true, mono = true, sp = 12f) }
        content.addView(box, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        addRawToggle(id, d)
        return true
    }

    /** Structured view for a `press` approval: guarded button label, URL, verified redacted screenshot preview, and raw payload. */
    private fun renderPressAsk(id: String, d: Statement.Display): Boolean {
        val f = Statement.payloadFields(d.payload)
        val button = f["button"] ?: return false
        val url = f["url"] ?: return false
        val shotHash = f["shot-sha256"] ?: return false
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(0x18808080)
            setPadding(dp(12), dp(10), dp(12), dp(10))
        }
        fun line(t: String, bold: Boolean = false, muted: Boolean = false, mono: Boolean = false, sp: Float = 15f) {
            box.addView(TextView(this).apply {
                text = t
                setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
                if (bold) setTypeface(typeface, Typeface.BOLD)
                if (mono) typeface = Typeface.MONOSPACE
                if (muted) alpha = 0.72f
                setPadding(0, dp(2), 0, dp(2))
            })
        }
        line("Press \"$button\"", bold = true, sp = 16f)
        line(url, mono = true, sp = 12f)
        line("Screenshot SHA-256: ${shotHash.take(16)}…", muted = true, mono = true, sp = 11f)
        if (d.imageBase64 != null) {
            val bytes = try { Base64.decode(d.imageBase64, Base64.DEFAULT) } catch (_: Exception) { null }
            if (bytes != null && Statement.hex(WebAuthn.sha256(bytes)) == shotHash) {
                val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                if (bmp != null) {
                    val img = ImageView(this).apply {
                        setImageBitmap(bmp)
                        adjustViewBounds = true
                        scaleType = ImageView.ScaleType.FIT_CENTER
                        setPadding(0, dp(6), 0, dp(6))
                    }
                    box.addView(img, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
                }
            }
        }
        val reason = d.body.lines().firstOrNull { it.startsWith("Reason:") }?.removePrefix("Reason:")?.trim()
        if (!reason.isNullOrEmpty()) line("Reason: $reason")
        content.addView(box, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        addRawToggle(id, d)
        return true
    }

    /** Structured view for a `merge` approval: repo/branch header, summary, readable changes, collapsible files & raw text. */
    private fun renderMergeAsk(id: String, d: Statement.Display): Boolean {
        val f = Statement.payloadFields(d.payload)
        val repo = f["repo"] ?: return false
        val branch = f["branch"] ?: return false
        val target = f["target"] ?: return false

        val lines = d.body.lines()
        var summary: String? = null
        val changes = mutableListOf<String>()
        val files = mutableListOf<String>()
        val ci = mutableListOf<String>()
        var sec = "head"
        for (raw in lines) {
            val t = raw.trim()
            when {
                t.startsWith("Summary:", ignoreCase = true) -> summary = t.substringAfter(':').trim()
                t.equals("What changed:", ignoreCase = true) -> sec = "changes"
                t.startsWith("Files", ignoreCase = true) && t.endsWith(":") -> sec = "files"
                t.startsWith("CI:", ignoreCase = true) -> {
                    sec = "ci"
                    val rest = t.substringAfter(':').trim()
                    if (rest.isNotEmpty()) ci += rest
                }
                t.startsWith("Git:", ignoreCase = true) -> sec = "git"
                else -> when (sec) {
                    "changes" -> if (t.isNotEmpty()) changes += raw.trimEnd()
                    "files" -> if (t.isNotEmpty()) files += t
                    "ci" -> if (t.isNotEmpty()) ci += t
                }
            }
        }
        if (summary == null && changes.isEmpty() && files.isEmpty()) return false

        text("$repo  ·  $branch → $target", bold = true)
        summary?.let { text(it, muted = true) }
        if (ci.isNotEmpty()) text("CI: ${ci.joinToString(" · ")}", muted = true)
        if (changes.isNotEmpty()) {
            text("What changed", bold = true)
            addBodyBox(changes.joinToString("\n"), mono = false)
        }
        if (files.isNotEmpty()) {
            val open = id in expandedFiles
            button(if (open) "Hide files (${files.size})" else "Show files (${files.size})") {
                if (open) expandedFiles.remove(id) else expandedFiles.add(id)
                render()
            }
            if (open) addBodyBox(files.joinToString("\n"), mono = true)
        }
        addRawToggle(id, d)
        return true
    }

    private fun addRawToggle(id: String, d: Statement.Display) {
        val open = id in expandedRaw
        button(if (open) "Hide raw signed text & payload" else "Show raw signed text & payload") {
            if (open) expandedRaw.remove(id) else expandedRaw.add(id)
            render()
        }
        if (open) {
            val raw = buildString {
                if (d.body.isNotEmpty()) {
                    append(d.body.trimEnd())
                    append("\n\n")
                }
                if (d.payloadLines.isNotEmpty()) {
                    append("--- signed payload ---\n")
                    append(d.payloadLines.joinToString("\n"))
                }
            }
            addBodyBox(raw, mono = true)
        }
    }

    /** Whether the next quick signature asks first, in words. */
    private fun quickState(): String {
        val left = Asks.quickRemainingMs(this) ?: return "The next approval asks for your fingerprint or PIN once (window: ${QuickWindow.label(Store.quickWindowS)})."
        if (left == Long.MAX_VALUE) return "No prompt until the phone restarts (it must be unlocked)."
        val sec = (left + 999) / 1000
        val min = (left + 59_999) / 60_000
        return "No prompt for about ${if (sec < 60) "$sec s" else if (min < 60) "$min min" else "${min / 60} h ${min % 60} min"} more."
    }

    /** How long one prompt lasts, and a button to close the window now. */
    private fun quickSettings() {
        heading("Quick approvals")
        text("One fingerprint or PIN lets the quick-approval key sign without asking for:")
        val grid = android.widget.GridLayout(this).apply { columnCount = 3 }
        for (w in QuickWindow.CHOICES) grid.addView(Button(this).apply {
            text = QuickWindow.label(w)
            isAllCaps = false
            alpha = if (w == Store.quickWindowS) 1f else 0.6f
            setTypeface(typeface, if (w == Store.quickWindowS) Typeface.BOLD else Typeface.NORMAL)
            setOnClickListener {
                val set = {
                    synchronized(Store) {
                        Store.quickWindowS = w
                        runCatching { Store.save() }
                    }
                    render()
                }
                if (w >= 8 * 3600 || w == QuickWindow.UNTIL_RESTART) {
                    confirm("Approve without a prompt for ${QuickWindow.label(w)}?", "For that long after one fingerprint, anyone holding this phone unlocked can approve merges and deploys with a tap.") { set() }
                } else set()
            }
        })
        content.addView(grid)
        text(quickState(), muted = true)
        if (Asks.quickRemainingMs(this) != null) button("Ask again now") { Asks.lockQuick(); render() }
    }

    /**
     * Moving a pairing from the per-use approval key to a quick-approval key. The hosts that check answers pin the
     * key in use, so the new key is made first, pinned by hand, and only then switched to; until then nothing changes.
     */
    private fun migrate(p: Pairing) {
        val next = p.nextAlias
        if (next == null) {
            text("Each approval asks for your fingerprint. A quick-approval key asks once per window, and lets you approve several requests at once.", muted = true)
            button(if (preparing) "Making the key…" else "Prepare a quick-approval key") {
                if (preparing) return@button
                preparing = true
                render()
                val app = applicationContext
                Thread {
                    val err = Asks.prepareNext(app, p)
                    runOnUiThread { preparing = false; keyMsg = err; render() }
                }.start()
            }
            keyMsg?.let { text(it) }
            return
        }
        text("New quick-approval key (not in use yet)  ${p.nextFingerprint}", mono = true)
        text("This phone keeps signing with the current key. First add this line to the keys of every host that checks this phone's answers (the approvals keys file, dither-chat's docs/approvals.md), replacing this phone's current line, and rebuild them. Then switch.")
        val line = Asks.nextKeysLine(p).orEmpty()
        text(line, mono = true).setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
        row(
            button("Copy line", add = false) {
                getSystemService(ClipboardManager::class.java).setPrimaryClip(android.content.ClipData.newPlainText("approval key", line))
            },
            button("Switch to it", add = false) {
                confirm("Switch to the new key?", "Only once the hosts have the new line: answers signed with it don't count anywhere that still pins the old key. The old key is destroyed.") {
                    Asks.useNext(p); render()
                }
            },
            button("Discard", add = false) { Asks.discardNext(p); render() },
        )
    }

    private fun pair() {
        heading("Pair with a manager")
        text("On the manager's page: Approvers → Pair a phone. Scan its QR, or copy its link and paste it here.")
        val input = EditText(this).apply {
            hint = "dither-approver://pair?url=…&code=…"
            setText(linkText)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        }
        content.addView(input)
        row(
            button("Use this link", add = false) { useLink(input.text.toString()) },
            button("Paste", add = false) {
                val clip = getSystemService(ClipboardManager::class.java).primaryClip
                useLink(clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString().orEmpty())
            },
            button("Scan QR", add = false) {
                @Suppress("DEPRECATION")
                startActivityForResult(Intent(this, ScanActivity::class.java), 2)
            },
        )
        val l = link
        if (l != null && justPaired == null) {
            field("Manager", l.url)
            field("Code", l.code.take(4) + "…")
            val name = EditText(this).apply { setText(deviceName); hint = "This phone's name"; setSingleLine() }
            content.addView(name)
            button(if (pairing) "Pairing…" else "Pair") {
                if (pairing) return@button
                deviceName = name.text.toString().trim().ifEmpty { Build.MODEL ?: "Android phone" }
                pairing = true
                pairMsg = null
                render()
                val app = applicationContext
                Thread {
                    val result = runCatching { Pairings.pair(app, l.url, l.code, deviceName) }
                    runOnUiThread {
                        pairing = false
                        result.onSuccess { justPaired = it; link = null; linkText = ""; askNotifications(); Links.refresh() }
                            .onFailure { pairMsg = it.message ?: it.javaClass.simpleName }
                        render()
                    }
                }.start()
            }
        }
        pairMsg?.let { text(it) }
        justPaired?.let {
            heading("Paired")
            text("Compare this with the fingerprint the page shows beside the new device. If they differ, unpair and remove it there.")
            text(it.fingerprint, mono = true, big = true)
            text("${it.url}\n${it.deviceId}", muted = true)
        }
    }

    private fun keys() {
        heading("Passkeys on this phone")
        if (Store.credentials.isEmpty()) text("None yet. A site's \"add a passkey\", asked through a paired manager, makes one here.", muted = true)
        for (c in Store.credentials.sortedByDescending { it.createdAt }) {
            text("${c.account} — ${c.rpId}", bold = true)
            text(
                "id ${c.id.take(8)}…  created ${time(c.createdAt)}\n" +
                    "last used ${c.lastUsedAt?.let { time(it) } ?: "never"}, counter ${c.counter}\n" +
                    "key in ${c.where}, through ${c.url}",
                muted = true,
            )
            button("Delete") {
                confirm("Delete the passkey for ${c.account} on ${c.rpId}?", "The key is destroyed; the site won't accept it any more. Remove it in the site's settings and on the manager's page too.") {
                    synchronized(Store) {
                        Store.credentials.remove(c)
                        runCatching { Store.save() }
                    }
                    Keys.delete(c.keyAlias)
                    Store.addLog("Deleted the passkey ${c.id.take(8)} for ${c.account} on ${c.rpId}")
                    render()
                }
            }
        }
    }

    private fun log() {
        heading("Refusals and errors")
        if (Store.log.isEmpty()) text("Nothing yet.", muted = true)
        for (l in Store.log.asReversed()) text("${time(l.at, "MM-dd HH:mm:ss")}  ${l.text}")
    }

    // ------------------------------------------------------------------ bits

    private fun askNotifications() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 3)
        }
    }

    private fun confirm(title: String, msg: String, yes: () -> Unit) {
        AlertDialog.Builder(this).setTitle(title).setMessage(msg).setPositiveButton("Yes") { _, _ -> yes() }.setNegativeButton("Cancel", null).show()
    }

    private fun dp(n: Int) = (n * resources.displayMetrics.density).toInt()

    private fun time(ms: Long, pattern: String = "yyyy-MM-dd HH:mm"): String = DateTimeFormatter.ofPattern(pattern).withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(ms))

    private fun heading(s: String) = text(s, bold = true, big = true).also { it.setPadding(0, dp(16), 0, dp(4)) }

    private fun field(label: String, value: String) = text("$label: $value")

    private fun text(s: String, bold: Boolean = false, muted: Boolean = false, mono: Boolean = false, big: Boolean = false): TextView {
        val t = TextView(this).apply {
            text = s
            setTextIsSelectable(mono)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, if (big) 18f else 15f)
            if (bold) setTypeface(typeface, Typeface.BOLD)
            if (mono) typeface = Typeface.MONOSPACE
            if (muted) alpha = 0.7f
            setPadding(0, dp(3), 0, dp(3))
        }
        content.addView(t)
        return t
    }

    private fun button(label: String, add: Boolean = true, onClick: () -> Unit): Button {
        val b = Button(this).apply {
            text = label
            isAllCaps = false
            setOnClickListener { onClick() }
        }
        if (add) content.addView(b, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
        return b
    }

    private fun row(vararg views: View) {
        val r = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.START }
        for (v in views) r.addView(v, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginEnd = dp(8) })
        content.addView(r)
    }
}
