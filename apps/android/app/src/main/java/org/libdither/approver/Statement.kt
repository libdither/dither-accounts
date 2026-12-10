package org.libdither.approver

import org.json.JSONObject

/**
 * Approvals (dither-chat's docs/approvals.md): the statement a device signs, and the checks an `approve` request passes
 * before it is shown. Byte for byte as dither-chat's packages/approvals/src/statement.ts; pure JVM, so the unit tests
 * run it.
 */
object Statement {
    const val V1 = "dither-approval-v1"
    val KINDS = setOf("alert", "rebuild", "deploy", "merge", "policy", "card", "lease", "fillcard", "press")
    val CARD_OPS = setOf("create", "update", "pause", "resume", "close", "reveal")
    val CARD_TYPES = setOf("SINGLE_USE", "MERCHANT_LOCKED", "UNLOCKED")
    val CARD_DURATIONS = setOf("TRANSACTION", "MONTHLY", "ANNUALLY", "FOREVER")
    val ID = Regex("^apv_[A-Za-z0-9_-]{22}$")
    val NAME = Regex("^[a-z0-9-]{1,32}$")
    val DEVICE = Regex("^dev_[A-Za-z0-9_-]{1,64}$")
    private val APP_ID = Regex("^app_[A-Za-z0-9_-]{1,64}$")
    private val CARD_ID = Regex("^[A-Za-z0-9_-]{1,64}$")
    private val IFACE_NAME = Regex("^[a-z][a-z0-9._-]{0,63}$")
    private val OP_NAME = Regex("^[a-z][a-z0-9._-]{1,63}$")
    private val POS_INT = Regex("^[1-9][0-9]{0,6}$")
    private val URL_PREFIX = Regex("^https?://[\\x21-\\x7e]{1,256}$")
    private val URL_FULL = Regex("^https?://[\\x21-\\x7e]{1,512}$")
    private val LAST_FOUR = Regex("^([0-9]{4}|unknown)$")
    private val BUTTON_LABEL = Regex("^[\\x20-\\x7e]{1,120}$")
    private val CENTS = Regex("^(0|[1-9][0-9]{0,9})$")
    private val MEMO = Regex("^[\\x20-\\x7e]{1,80}$")
    private val HEX64 = Regex("^[0-9a-f]{64}$")
    private val MS = Regex("^(0|[1-9][0-9]{0,15})$")
    private val SHA1 = Regex("^[0-9a-f]{40}$")
    private val CONTROL = Regex("[\\u0000-\\u001f\\u007f]")
    const val MAX_TITLE = 200
    const val MAX_PAYLOAD = 4 * 1024
    const val MAX_MESSAGE = 1000
    const val MAX_IMAGE_BASE64 = 700_000

    /** The key a device sends after each `ready`: the identity key signs this over the approval key's SPKI. */
    fun keysInput(deviceId: String, kind: String, approvalSpkiB64: String): ByteArray =
        "dither-approver-key-v1\n$deviceId\n$kind\n$approvalSpkiB64".toByteArray(Charsets.UTF_8)

    fun hex(b: ByteArray): String = b.joinToString("") { "%02x".format(it.toInt() and 0xff) }
    fun sha256hex(s: String): String = hex(WebAuthn.sha256(s.toByteArray(Charsets.UTF_8)))

    /** display-sha256: SHA-256 of title + "\n\n" + body. */
    fun displayHash(title: String, body: String) = sha256hex("$title\n\n$body")

    /** message-sha256: of the message's UTF-8, of "" when there is none. */
    fun messageHash(message: String?) = sha256hex(message ?: "")

    /** The asker's part of the statement. */
    data class Ask(
        val id: String,
        val kind: String,
        val asker: String,
        val created: Long,
        val expires: Long,
        val payloadSha256: String,
        val displaySha256: String,
    ) {
        fun text(): String = lines(
            V1, "id $id", "kind $kind", "asker $asker", "created $created", "expires $expires",
            "payload-sha256 $payloadSha256", "display-sha256 $displaySha256",
        )
    }

    private fun lines(vararg l: String) = l.joinToString("") { "$it\n" }

    /** The whole statement: the ask's eight lines, then the device's four. */
    fun text(ask: Ask, action: String, messageSha256: String, device: String, signed: Long): String =
        ask.text() + lines("action $action", "message-sha256 $messageSha256", "device $device", "signed $signed")

    /** The ask's fields, exactly the eight v1 lines in order and in canonical form; throws with the reason otherwise. */
    fun parseAsk(text: String): Ask {
        require(text.endsWith("\n")) { "the ask doesn't end with a newline" }
        val l = text.dropLast(1).split("\n")
        require(l[0] == V1) { "the ask isn't $V1" }
        val keys = listOf("id", "kind", "asker", "created", "expires", "payload-sha256", "display-sha256")
        require(l.size == keys.size + 1) { "the ask has ${l.size - 1} fields, not ${keys.size}" }
        val v = HashMap<String, String>()
        for ((i, k) in keys.withIndex()) {
            val line = l[i + 1]
            val sp = line.indexOf(' ')
            require(sp > 0 && line.substring(0, sp) == k) { "the ask's field ${i + 1} isn't $k" }
            v[k] = line.substring(sp + 1)
        }
        require(ID.matches(v["id"]!!)) { "a bad id" }
        require(v["kind"] in KINDS) { "an unknown kind" }
        require(NAME.matches(v["asker"]!!)) { "a bad asker" }
        for (k in listOf("payload-sha256", "display-sha256")) require(HEX64.matches(v[k]!!)) { "a bad $k" }
        for (k in listOf("created", "expires")) require(MS.matches(v[k]!!)) { "a bad $k" }
        val a = Ask(v["id"]!!, v["kind"]!!, v["asker"]!!, v["created"]!!.toLong(), v["expires"]!!.toLong(), v["payload-sha256"]!!, v["display-sha256"]!!)
        // One text per ask, so nothing can hide in the bytes.
        require(a.text() == text) { "the ask isn't in canonical form" }
        return a
    }

    class Action(val id: String, val label: String, val signed: Boolean)

    /** What the request shows; its hashes are in the ask. */
    class Display(
        val kind: String,
        val asker: String,
        val title: String,
        val body: String,
        val payload: String,
        val urgency: String,
        val actions: List<Action>,
        val imageBase64: String? = null,
    ) {
        /** The payload's lines without the format line's newline, for showing. */
        val payloadLines get() = payload.removeSuffix("\n").split("\n").filter { it.isNotEmpty() }
    }

    /** A request that passed every check: what the approve screen shows and the answer signs. */
    class Approve(val id: String, val ask: Ask, val askText: String, val display: Display)

    /**
     * A `{t:"request", op:"approve", id, ask, display, expiresAt}` frame checked as docs/approvals.md asks before it is
     * shown: the ask parses as the eight asker lines, its id is the request's, its payload and display hashes match
     * display, kind and asker equal display's, it hasn't expired, and the actions are well formed and include deny.
     * Throws IllegalArgumentException with the reason (for the log) when any fails.
     */
    fun check(o: JSONObject, now: Long): Approve {
        val id = o.optString("id")
        require(o.optString("op") == "approve") { "op is ${o.optString("op")}" }
        val askText = (o.opt("ask") as? String) ?: throw IllegalArgumentException("no ask")
        val ask = parseAsk(askText)
        require(ask.id == id) { "the ask's id ${ask.id} isn't the request's $id" }
        val d = o.optJSONObject("display") ?: throw IllegalArgumentException("no display")
        val title = d.str("title")
        val body = d.str("body")
        val payload = d.str("payload")
        require(title.length <= MAX_TITLE && !CONTROL.containsMatchIn(title)) { "the title isn't one line of at most $MAX_TITLE characters" }
        require(sha256hex(payload) == ask.payloadSha256) { "payload-sha256 doesn't match the payload" }
        require(displayHash(title, body) == ask.displaySha256) { "display-sha256 doesn't match the title and body" }
        require(d.str("kind") == ask.kind) { "display's kind ${d.str("kind")} isn't the ask's ${ask.kind}" }
        require(d.str("asker") == ask.asker) { "display's asker ${d.str("asker")} isn't the ask's ${ask.asker}" }
        require(ask.expires > now) { "expired" }
        payloadProblem(ask.kind, payload)?.let { throw IllegalArgumentException(it) }
        val arr = d.optJSONArray("actions") ?: throw IllegalArgumentException("no actions")
        val actions = (0 until arr.length()).map { i ->
            val a = arr.optJSONObject(i) ?: throw IllegalArgumentException("action ${i + 1} isn't an object")
            val aid = a.str("id")
            require(NAME.matches(aid)) { "a bad action id: ${aid.take(40)}" }
            val needs = a.str("needs")
            require(needs == "signed" || needs == "any") { "action $aid needs \"$needs\", not signed or any" }
            val label = a.str("label").replace(CONTROL, " ").trim().take(60).ifEmpty { aid }
            Action(aid, label, needs == "signed")
        }
        require(actions.map { it.id }.toSet().size == actions.size) { "an action is listed twice" }
        require(actions.any { it.id == "deny" }) { "no deny among the actions" }
        val imgObj = d.optJSONObject("image")
        val imageBase64 = if (imgObj != null) {
            val mime = imgObj.str("mime")
            val b64 = imgObj.str("base64")
            if (mime == "image/png" && b64.isNotEmpty() && b64.length <= MAX_IMAGE_BASE64) b64 else null
        } else null
        return Approve(id, ask, askText, Display(ask.kind, ask.asker, title, body, payload, d.str("urgency").ifEmpty { "normal" }, actions, imageBase64))
    }

    /** The payload's line format (ASCII, at most 4 KiB, its format name first), and a merge's fields. Null when fine. */
    fun payloadProblem(kind: String, payload: String): String? {
        if (payload.isEmpty()) return if (kind == "alert") null else "a $kind without a payload"
        if (payload.length > MAX_PAYLOAD) return "the payload is over 4 KiB"
        if (!payload.all { it == '\n' || it in ' '..'~' }) return "the payload isn't printable ASCII"
        if (!payload.endsWith("\n")) return "the payload doesn't end with a newline"
        val l = payload.dropLast(1).split("\n")
        if (!Regex("^dither-[a-z]+-v[0-9]+$").matches(l[0])) return "the payload doesn't start with its format"
        val fields = l.drop(1).map { line -> Regex("^([a-z0-9-]+) (.+)$").matchEntire(line)?.let { it.groupValues[1] to it.groupValues[2] } ?: return "a bad payload line: ${line.take(60)}" }
        if (kind == "merge") {
            if (l[0] != "dither-merge-v1") return "a merge's payload isn't dither-merge-v1"
            if (fields.map { it.first } != listOf("repo", "target", "branch", "base", "head", "tree")) return "a merge payload has repo, target, branch, base, head, tree"
            if (fields.drop(3).any { !SHA1.matches(it.second) }) return "a merge's base, head and tree aren't full ids"
        }
        if (kind == "card") {
            if (l[0] != "dither-card-v1") return "a card's payload isn't dither-card-v1"
            val order = listOf("account", "op", "card-id", "memo", "type", "limit-cents", "limit-duration", "funding")
            val seen = HashSet<String>()
            var lastIdx = -1
            for ((k, _) in fields) {
                val idx = order.indexOf(k)
                if (idx < 0) return "a card payload has unknown field $k"
                if (!seen.add(k)) return "a card payload repeats $k"
                if (idx < lastIdx) return "a card payload isn't in canonical field order"
                lastIdx = idx
            }
            val map = fields.toMap()
            val account = map["account"]
            val op = map["op"]
            val cardId = map["card-id"]
            val memo = map["memo"]
            val type = map["type"]
            val limitCents = map["limit-cents"]
            val limitDuration = map["limit-duration"]
            val funding = map["funding"]
            if (account == null || !CARD_ID.matches(account)) return "a card payload needs a valid account id"
            if (op == null || op !in CARD_OPS) return "a card op must be one of ${CARD_OPS.joinToString(", ")}"
            if (op == "create" && cardId != null) return "create may not carry a card-id"
            if (op != "create" && (cardId == null || !CARD_ID.matches(cardId))) return "$op needs a valid card-id"
            if (cardId != null && !CARD_ID.matches(cardId)) return "a bad card-id"
            if (op == "create" && memo == null) return "create needs a memo"
            if (memo != null && (!MEMO.matches(memo) || memo.trim() != memo)) return "memo must be 1-80 trimmed printable ASCII characters"
            if (op == "create" && type == null) return "create needs a card type"
            if (type != null && type !in CARD_TYPES) return "card type must be one of ${CARD_TYPES.joinToString(", ")}"
            if ((limitCents != null) != (limitDuration != null)) return "limit-cents and limit-duration go together"
            if (limitCents != null && !CENTS.matches(limitCents)) return "limit-cents must be a non-negative integer"
            if (limitDuration != null && limitDuration !in CARD_DURATIONS) return "limit-duration must be one of ${CARD_DURATIONS.joinToString(", ")}"
            if (funding != null && !CARD_ID.matches(funding)) return "a bad funding id"
        }
        if (kind == "lease") {
            if (l[0] != "dither-lease-v1") return "a lease's payload isn't dither-lease-v1"
            val order = listOf("app", "account", "interface", "ops", "ttl-sec", "max-uses", "url-prefix", "max-cents")
            val seen = HashSet<String>()
            var lastIdx = -1
            for ((k, _) in fields) {
                val idx = order.indexOf(k)
                if (idx < 0) return "a lease payload has unknown field $k"
                if (!seen.add(k)) return "a lease payload repeats $k"
                if (idx < lastIdx) return "a lease payload isn't in canonical field order"
                lastIdx = idx
            }
            val map = fields.toMap()
            val app = map["app"]
            val account = map["account"]
            val iface = map["interface"]
            val opsRaw = map["ops"]
            val ttlRaw = map["ttl-sec"]
            val maxUsesRaw = map["max-uses"]
            val urlPrefix = map["url-prefix"]
            val maxCentsRaw = map["max-cents"]
            if (app == null || !APP_ID.matches(app)) return "a lease payload needs a valid app id"
            if (account == null || !CARD_ID.matches(account)) return "a lease payload needs a valid account id"
            if (iface == null || !IFACE_NAME.matches(iface)) return "a lease payload needs a valid interface name"
            if (opsRaw == null) return "a lease payload needs at least one op"
            val ops = opsRaw.split(",")
            if (ops.isEmpty() || ops.size > 32) return "a lease payload has 1 to 32 ops"
            for (i in ops.indices) {
                if (!OP_NAME.matches(ops[i])) return "bad op ${ops[i]} in lease payload"
                if (i > 0 && ops[i - 1] >= ops[i]) return "lease ops must be unique and sorted"
            }
            if (ttlRaw == null || !POS_INT.matches(ttlRaw)) return "ttl-sec must be a positive integer"
            val ttl = ttlRaw.toInt()
            if (ttl < 10 || ttl > 86400) return "ttl-sec must be between 10 and 86400"
            if (maxUsesRaw != null) {
                if (!POS_INT.matches(maxUsesRaw)) return "max-uses must be a positive integer"
                val mu = maxUsesRaw.toInt()
                if (mu < 1 || mu > 1000) return "max-uses must be between 1 and 1000"
            }
            if (urlPrefix != null && !URL_PREFIX.matches(urlPrefix)) return "url-prefix must be an http(s) URL without whitespace"
            if (maxCentsRaw != null && !CENTS.matches(maxCentsRaw)) return "max-cents must be a non-negative integer"
        }
        if (kind == "fillcard") {
            if (l[0] != "dither-fillcard-v1") return "a fillcard's payload isn't dither-fillcard-v1"
            val order = listOf("app", "browser-account", "url", "card-account", "card-id", "last-four")
            if (fields.map { it.first } != order) return "a fillcard payload has exact fields: ${order.joinToString(", ")}"
            val map = fields.toMap()
            if (!APP_ID.matches(map["app"]!!)) return "fillcard needs a valid app id"
            if (!CARD_ID.matches(map["browser-account"]!!)) return "fillcard needs a valid browser-account id"
            if (!URL_FULL.matches(map["url"]!!)) return "fillcard needs a valid http(s) url"
            if (!CARD_ID.matches(map["card-account"]!!)) return "fillcard needs a valid card-account id"
            if (!CARD_ID.matches(map["card-id"]!!)) return "fillcard needs a valid card-id"
            if (!LAST_FOUR.matches(map["last-four"]!!)) return "fillcard last-four must be 4 digits or unknown"
        }
        if (kind == "press") {
            if (l[0] != "dither-press-v1") return "a press's payload isn't dither-press-v1"
            val order = listOf("app", "account", "url", "button", "shot-sha256")
            if (fields.map { it.first } != order) return "a press payload has exact fields: ${order.joinToString(", ")}"
            val map = fields.toMap()
            if (!APP_ID.matches(map["app"]!!)) return "press needs a valid app id"
            if (!CARD_ID.matches(map["account"]!!)) return "press needs a valid account id"
            if (!URL_FULL.matches(map["url"]!!)) return "press needs a valid http(s) url"
            val btn = map["button"]!!
            if (!BUTTON_LABEL.matches(btn) || btn.trim() != btn) return "press button must be 1-120 trimmed printable ASCII characters"
            if (!HEX64.matches(map["shot-sha256"]!!)) return "press shot-sha256 must be 64 lowercase hex characters"
        }
        return null
    }

    /** Formats a lease TTL in seconds as e.g. "15m", "1h", "90s". */
    fun formatLeaseTtl(sec: Int): String = when {
        sec < 60 -> "${sec}s"
        sec % 3600 == 0 -> "${sec / 3600}h"
        sec % 60 == 0 -> "${sec / 60}m"
        else -> "${sec / 60}m ${sec % 60}s"
    }

    /** Parses key/value fields from a validated payload (excluding the format header line). */
    fun payloadFields(payload: String): Map<String, String> =
        payload.removeSuffix("\n").split("\n").drop(1).mapNotNull { line ->
            val sp = line.indexOf(' ')
            if (sp > 0) line.substring(0, sp) to line.substring(sp + 1) else null
        }.toMap()

    /** Formats cents and duration as e.g. "$5.00 monthly". */
    fun formatCardLimit(cents: Long, duration: String): String {
        val dollars = "$%.2f".format(java.util.Locale.US, cents / 100.0)
        val per = when (duration) {
            "TRANSACTION" -> "per transaction"
            "MONTHLY" -> "monthly"
            "ANNUALLY" -> "yearly"
            "FOREVER" -> "total"
            else -> duration.lowercase()
        }
        return "$dollars $per"
    }

    private fun JSONObject.str(k: String): String = (opt(k) as? String) ?: ""

    /** A DER ECDSA signature as raw r ‖ s (64 bytes), or null when it isn't one: what WebCrypto verifies. */
    fun rawSignature(der: ByteArray): ByteArray? {
        if (der.size < 8 || der[0] != 0x30.toByte() || (der[1].toInt() and 0xff) != der.size - 2) return null
        var i = 2
        fun int(): ByteArray? {
            if (der[i] != 0x02.toByte()) return null
            val len = der[i + 1].toInt() and 0xff
            if (len < 1 || len > 33 || i + 2 + len > der.size) return null
            var v = der.copyOfRange(i + 2, i + 2 + len)
            i += 2 + len
            while (v.size > 32 && v[0] == 0.toByte()) v = v.copyOfRange(1, v.size)
            if (v.size > 32) return null
            return ByteArray(32 - v.size) + v
        }
        val r = int() ?: return null
        val s = int() ?: return null
        return if (i == der.size) r + s else null
    }
}
