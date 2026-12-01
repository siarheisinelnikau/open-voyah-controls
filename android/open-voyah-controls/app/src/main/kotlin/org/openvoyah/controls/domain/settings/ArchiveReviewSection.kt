package org.openvoyah.controls.domain.settings

/** Settings that can change which actions Controls runs after an archive restore. */
internal enum class ArchiveReviewSection {
    ACTION_PERMISSIONS,
    VEHICLE_AUTOMATION,
    SEASONAL_CLIMATE,
    CONDITIONAL_RULES,
}
