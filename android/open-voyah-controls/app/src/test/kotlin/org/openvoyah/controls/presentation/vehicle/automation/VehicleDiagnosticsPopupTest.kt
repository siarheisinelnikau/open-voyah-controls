package org.openvoyah.controls.presentation.vehicle.automation

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.openvoyah.controls.domain.vehicle.HeadlightInputState
import org.openvoyah.controls.platform.vehicle.automation.NativeVehicleDiagnosticState

class VehicleDiagnosticsPopupTest {
    @Test fun disconnectedObserverDoesNotDisplayItsPriorSubscriptionAsActive() {
        val lastSubscription = NativeVehicleDiagnosticState(readerState = HeadlightInputState.SUBSCRIBED)

        assertEquals(HeadlightInputState.DISCONNECTED, lastSubscription.displayedReaderState())
        assertEquals(HeadlightInputState.SUBSCRIBED, lastSubscription.copy(connected = true).displayedReaderState())
    }

    @Test fun pendingSubscriptionAndAdmissionFailureKeepTheirOwnStates() {
        assertNull(NativeVehicleDiagnosticState(connected = true).displayedReaderState())
        val denied = NativeVehicleDiagnosticState(readerState = HeadlightInputState.PERMISSION_DENIED)
        assertEquals(HeadlightInputState.PERMISSION_DENIED, denied.displayedReaderState())
    }
}
