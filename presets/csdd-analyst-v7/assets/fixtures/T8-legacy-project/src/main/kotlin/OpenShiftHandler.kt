package tms.processing

/**
 * Открытие смены на терминале.
 * Инвариант: на терминале допускается не более одной открытой смены.
 * Код ошибки при нарушении инварианта: SHIFT_ALREADY_OPEN.
 */
class OpenShiftHandler(private val shifts: ShiftRepository) {

    fun open(terminalId: String, driverCardId: String): Shift {
        if (shifts.findOpenByTerminal(terminalId) != null) {
            throw ShiftException("SHIFT_ALREADY_OPEN")
        }
        return shifts.create(terminalId, driverCardId)
    }

    fun close(shiftId: String): Shift {
        val shift = shifts.findById(shiftId) ?: throw ShiftException("SHIFT_NOT_FOUND")
        return shifts.close(shift, closedAtUtc = java.time.Instant.now())
    }
}
