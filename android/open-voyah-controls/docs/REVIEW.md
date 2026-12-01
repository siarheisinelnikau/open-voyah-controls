# Functional review of the settings branch

The local `adv6reiew` branch starts at `ideas` commit `2ec61e7cd2dd4cd32af2442c275e14377833e26e`. Six independent passes covered correctness, security and trust boundaries, concurrency, diagnostics, tests, and implementation complexity. The review covered the Android app and core library, launcher and vehicle hooks, build and release tooling, and Windows installer. Static findings, host fixtures, and emulator results provide different kinds of evidence.

## Regression scenarios

| Area | Scenarios and evidence |
| --- | --- |
| Settings, workspaces and navigation | Search using original EN, RU and KK names. Check hardware-specific home cards, passenger workspace and factory nav-bar labels. Open Split, visit a second catalog group, recreate the Activity and go back through both visits. Exercise wide and compact layouts, direct routes, settings guides and the virtual preview. |
| Persistence and diagnostics | Prepare or restore older and current archives, including optional sections and translated settings. Malformed archive, voice and dictionary input keeps raw values out of error diagnostics. A queued journal clear expires without deleting files. The current telemetry status follows disconnect and resubscription. |
| Voice, media and weather | Exercise exact and custom voice commands, Russian fuzzy matching with an explicit negative, independent pause triggers, current program playback and missed audio-policy reads and writes. Overlap scheduled weather jobs and change the city while a response is pending. Keep a stable central maneuver while the agent is alive and clear it on stop or after the heartbeat expires. |
| Vehicle automation | A driving-mode confirmation must come from the same telemetry session while the request is current. Hold a routine at an asynchronous step and check that a second rule can observe its edge, dispatch when still current or expire while waiting. |
| Android updates | Start with installation permission denied, then retry with the same release. Leave during download, during runtime preparation and during package staging. Test the boundary at which Android owns the handoff. Restart with retained installation receipts and orphaned cache files. On a wide display, confirm that cancel, discard and the Android permission action are visible next to the release. |
| Windows installer and hooks | Use fake device transports to switch units, deliver a stale inventory result and reject removal when an archive is incomplete. Recall several windows, reject one move, and retry with the same task identity. Run host suites before any device-specific setup. |

## Follow-up checks

| Priority | Condition | Acceptance check |
| --- | --- | --- |
| High | The central maneuver expires if the navigation agent stops. A live OEM cluster can keep a stale maneuver if the upstream app exits without sending End. | Find a reviewed signal for loss of the upstream navigation source. Verify that an unchanged live maneuver still survives ordinary pauses. |
| High | Cluster rollback can be skipped when the main launcher agent is unavailable. A missing cluster receipt can look like a successful disconnect. | Exercise rollback with only the cluster agent available and with its receipt missing. Preserve the forced-stop path and report the outcome of each available surface. |
| High | The cluster write flow explains the Park prerequisite. The source review found no fresh gear or speed check at the point of dispatch. | Establish the reviewed stationary proof for each write operation and verify that the recovery path remains usable when telemetry is unavailable. Use an isolated firmware fixture before any vehicle validation. |
| High | The Windows installer checks the archive before removing the old APK during signer migration. Validation of every Android-specific payload still happens in the Android importer. | Obtain Android validation of the exact archive before authorizing full removal, including optional payloads and recognition data. Verify with valid legacy and current exports plus malformed nested content. |
| Medium | A caller outside Controls can request a public launch that runs a configured startup shortcut. | Identify each supported OEM and launcher entry, then scope side effects to the provenance the product can reliably verify. Preserve intentional user entry and existing launch callbacks. |
| Medium | Slow document providers can hold the cluster-maintenance transaction open. | Delay or cancel a document read or write outside the transaction. Verify that maintenance navigation and recovery remain available. |
| Medium | Dock hiding differs between the dedicated virtual-display route and the preview embedded inside Windows and displays. | Decide the expected behavior for each visible surface and cover both routes, including search. |
| Low | The Recent settings heuristic can miss edits made immediately on entry or when the preferences file is first created. | Perform an immediate edit in a new profile, then verify the entry appears only after the write succeeds. |

## Device coverage

The desktop installer exercises shell and update boundaries with local fixtures. Android API 33 covers presentation and selected integrations on a disposable emulator. The API 28 and 30 root and loopback suites, the API 35 Automotive fixture, physical OEM firmware and a real signer migration each require their own test environment. [Settings inventory](SETTINGS.md) · [Ideas](IDEAS.md)

## Host checks

From the Android project directory, run the Gradle wrapper with `--offline :core:test :app:testDebugUnitTest :app:assembleDebug :app:assembleDebugAndroidTest :app:lintDebug`. Run `npm test` with a working Bash available through `OVC_BASH` for the POSIX fixtures. Run `python -m unittest discover -s tools -p "test_*.py"` for the tooling suite.

From the Windows installer directory, run `cargo test --release --locked --offline`, `cargo build --release --locked --offline` and the same Python discovery command. The explicit ADB init test is ignored by default and needs a separately designated emulator.
