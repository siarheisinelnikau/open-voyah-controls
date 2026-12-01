package org.openvoyah.controls.platform.vehicle.automation

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Test
import org.openvoyah.controls.domain.routines.NamedRoutine
import org.openvoyah.controls.domain.routines.RoutineLibrary
import org.openvoyah.controls.domain.routines.RoutinePlan
import org.openvoyah.controls.domain.routines.RoutineTarget
import org.openvoyah.controls.domain.rules.ConditionalRule
import org.openvoyah.controls.domain.rules.ConditionalRuleEngine
import org.openvoyah.controls.domain.rules.ConditionalRuleLibrary
import org.openvoyah.controls.domain.rules.DoorRequirement
import org.openvoyah.controls.domain.rules.RuleAttemptOutcome
import org.openvoyah.controls.domain.rules.RuleDecision
import org.openvoyah.controls.domain.vehicle.automation.VehicleDoor
import org.openvoyah.controls.domain.vehicle.automation.VehicleDoorState
import org.openvoyah.controls.domain.vehicle.automation.VehicleGear
import org.openvoyah.controls.domain.vehicle.automation.VehicleIdentity
import org.openvoyah.controls.domain.vehicle.automation.VehicleSignal
import org.openvoyah.controls.domain.vehicle.automation.VehicleTelemetry

class ConditionalRuleDispatchTest {
    @Test fun aCurrentSecondEdgeWaitsAndDispatchesExactlyOnce() = runBlocking {
        val rules = Fixture()
        withTimeout(5_000) {
            rules.observe { enqueue ->
                rules.reserveWhileFirstRuns(enqueue)
                rules.now = second(7)
                rules.releaseFirst.complete(Unit)
            }
        }
        assertEquals(listOf(rules.park, rules.door), rules.dispatched)
        assertEquals(RuleAttemptOutcome.COMPLETED, rules.completed[rules.door])
    }

    @Test fun aDelayedSecondEdgeExpiresFromItsOriginalReservation() = runBlocking {
        val rules = Fixture()
        withTimeout(5_000) {
            rules.observe { enqueue ->
                rules.reserveWhileFirstRuns(enqueue)
                // The open-door sample is still current for its session.
                rules.now = second(9)
                rules.releaseFirst.complete(Unit)
            }
        }
        assertEquals(listOf(rules.park), rules.dispatched)
        assertEquals(RuleAttemptOutcome.CANCELLED, rules.completed[rules.door])
    }

    @Test fun closingTheDoorBeforeDispatchRevokesTheQueuedEdge() = runBlocking {
        val rules = Fixture()
        withTimeout(5_000) {
            rules.observe { enqueue ->
                rules.reserveWhileFirstRuns(enqueue)
                rules.event(4, VehicleGear.PARK, doorOpen = false).forEach(enqueue)
                rules.releaseFirst.complete(Unit)
            }
        }
        assertEquals(listOf(rules.park), rules.dispatched)
        assertEquals(RuleAttemptOutcome.CANCELLED, rules.completed[rules.door])
    }

    @Test fun ownerCancellationStopsBothRunningAndQueuedWork() = runBlocking {
        val rules = Fixture()
        val pending = CompletableDeferred<Unit>()
        withTimeout(5_000) {
            val owner = launch {
                rules.observe { enqueue ->
                    rules.reserveWhileFirstRuns(enqueue)
                    pending.complete(Unit)
                    awaitCancellation()
                }
            }
            pending.await()
            owner.cancelAndJoin()
        }
        assertEquals(listOf(rules.park), rules.dispatched)
        assertEquals(mapOf(rules.park to RuleAttemptOutcome.CANCELLED, rules.door to RuleAttemptOutcome.CANCELLED),
            rules.completed)
    }

    @Test fun aFullQueueReportsTheExcessReservationWithoutDispatchingIt() = runBlocking {
        val rules = Fixture()
        val firstStarted = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val dispatched = mutableListOf<RuleDecision>()
        val outcomes = mutableMapOf<RuleDecision, RuleAttemptOutcome>()
        val first = rules.event(2, VehicleGear.PARK, doorOpen = false).single()
        val overflow = (1..ConditionalRuleLibrary.MAX_RULES + 1).map {
            first.copy(reservedAtElapsedNanos = first.reservedAtElapsedNanos + it)
        }
        withTimeout(5_000) {
            dispatchReservedRules(isCurrent = { true }, dispatch = { decision ->
                dispatched += decision
                if (decision == first) {
                    firstStarted.complete(Unit)
                    release.await()
                }
                RuleAttemptOutcome.COMPLETED
            }, complete = { decision, outcome -> outcomes[decision] = outcome }) { enqueue ->
                enqueue(first)
                firstStarted.await()
                overflow.forEach(enqueue)
                release.complete(Unit)
            }
        }
        assertEquals(listOf(first) + overflow.dropLast(1), dispatched)
        assertEquals(RuleAttemptOutcome.CANCELLED, outcomes[overflow.last()])
    }

    private class Fixture {
        private val engine = ConditionalRuleEngine()
        private val routine = NamedRoutine("00000000-0000-0000-0000-000000000001", "Routine", RoutinePlan(RoutineTarget.APP_GRID))
        private val routines = RoutineLibrary(listOf(routine))
        val park = ConditionalRule("00000000-0000-0000-0000-000000000002", "Park", routine,
            gear = VehicleGear.PARK, enabled = true)
        val door = ConditionalRule("00000000-0000-0000-0000-000000000003", "Door", routine,
            doors = DoorRequirement.ANY_OPEN, enabled = true)
        private val library = ConditionalRuleLibrary(listOf(park, door))
        private val firstStarted = CompletableDeferred<Unit>()
        val releaseFirst = CompletableDeferred<Unit>()
        val dispatched = mutableListOf<ConditionalRule>()
        val completed = mutableMapOf<ConditionalRule, RuleAttemptOutcome>()
        var now = second(1)
        private var current = car(now, VehicleGear.DRIVE, doorOpen = false)

        init {
            check(engine.evaluate(library, routines, current, now).isEmpty())
        }

        suspend fun observe(observe: suspend ((RuleDecision) -> Unit) -> Unit) {
            dispatchReservedRules(isCurrent = { it.isCurrent(library, routines, current, now) }, dispatch = { decision ->
                dispatched += decision.rule
                if (decision.rule == park) {
                    firstStarted.complete(Unit)
                    releaseFirst.await()
                }
                RuleAttemptOutcome.COMPLETED
            }, complete = { decision, outcome -> completed[decision.rule] = outcome }, observe = observe)
        }

        suspend fun reserveWhileFirstRuns(enqueue: (RuleDecision) -> Unit) {
            event(2, VehicleGear.PARK, doorOpen = false).forEach(enqueue)
            firstStarted.await()
            val next = event(3, VehicleGear.PARK, doorOpen = true).single()
            assertEquals(second(3), next.reservedAtElapsedNanos)
            enqueue(next)
            assertEquals(listOf(park), dispatched)
        }

        fun event(seconds: Long, gear: VehicleGear, doorOpen: Boolean): List<RuleDecision> {
            now = second(seconds)
            current = car(now, gear, doorOpen)
            return engine.evaluate(library, routines, current, now)
        }

        private fun car(at: Long, gear: VehicleGear, doorOpen: Boolean): VehicleTelemetry {
            fun <T> sample(value: T) = VehicleSignal(value, at, at / 1_000_000, "fixture-source", "awake")
            return VehicleTelemetry(
                VehicleIdentity("fixture", "fixture/fingerprint", 30, "x86_64"), "awake", second(1),
                gear = sample(gear),
                doors = VehicleDoor.entries.associateWith {
                    sample(if (it == VehicleDoor.DRIVER && doorOpen) VehicleDoorState.OPEN else VehicleDoorState.CLOSED)
                },
                unavailable = emptySet(),
            )
        }
    }

    private companion object {
        fun second(number: Long) = number * 1_000_000_000L
    }
}
