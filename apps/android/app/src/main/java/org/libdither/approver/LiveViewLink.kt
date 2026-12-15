package org.libdither.approver

/** Only open an account on the manager this phone paired with. Never follow the challenge site's URL. */
internal fun liveViewLink(manager: String, kind: String, asker: String, body: String): String? {
    if (kind != "alert" || asker != "accounts") return null
    val line = body.lineSequence().singleOrNull { it.startsWith("Live view: ") } ?: return null
    val prefix = "Live view: ${manager.trimEnd('/')}/#accounts/"
    if (!line.startsWith(prefix)) return null
    val id = line.removePrefix(prefix)
    if (!Regex("acc_[A-Za-z0-9_-]+").matches(id)) return null
    return "${manager.trimEnd('/')}/#/accounts/$id?live=1"
}
