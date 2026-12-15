package org.libdither.approver

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LiveViewLinkTest {
    private val manager = "https://manager.example"
    private val line = "Live view: $manager/#accounts/acc_demo"

    @Test fun opensOnlyThePairedManager() {
        val body = "Challenge: checkpoint\nURL: https://shop.example/\n$line\nReason: review"
        assertEquals("$manager/#/accounts/acc_demo?live=1", liveViewLink(manager, "alert", "accounts", body))
        assertNull(liveViewLink(manager, "alert", "other", body))
        assertNull(liveViewLink(manager, "press", "accounts", body))
        for (bad in listOf("", "$line\n$line", "$line/other", "$line?next=elsewhere", line.replace(manager, "$manager.invalid"))) {
            assertNull(liveViewLink(manager, "alert", "accounts", bad))
        }
    }
}
