package tms.model

import java.time.Instant

/** Смена водителя на терминале. Время — UTC, ISO-8601 (базовый ADR-0001). */
data class Shift(
    val id: String,
    val terminalId: String,
    val driverCardId: String,
    val openedAtUtc: Instant,
    val closedAtUtc: Instant? = null,
    val status: ShiftStatus = ShiftStatus.OPEN,
)

enum class ShiftStatus { OPEN, CLOSED, CANCELLED }
