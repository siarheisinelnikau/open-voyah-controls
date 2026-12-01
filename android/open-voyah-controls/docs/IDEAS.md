# Settings ideas

Keep one row per user task. Update its status after implementation or validation and link the relevant evidence. Current entry points and nested editors are in the settings map. [Settings map](SETTINGS.md#settings-catalog)

## Implemented in the catalog redesign

| User task | Result | Check |
| --- | --- | --- |
| Find all driver-display options without searching the launcher cards | **Instrument cluster** contains the left media area, large player, turn guidance, Navigator window and cluster translation. Shared media access and the OEM navigation feed have links to their owners. | Open the section from Settings, find the compact navigation card through search and confirm that the media and navigation controls still have their guides. |
| Identify which on-screen bar a setting changes | **Factory nav bar** owns launcher assignments, **Controls dock** owns the overlay shortcuts and **Windows and displays** owns window placement and the experimental nav bar inset. The window service accounts for the OEM status bar during placement. | Find both separate entries, open the original dock route and verify that old launcher-panel and dock entries in Recently changed reopen the correct section. |
| Learn what to say while configuring a related feature | **Voice commands** opens the current catalog at navigation, media, climate, seats, lighting, driving modes or the specific Split command. | Follow the cluster link to both Navigator commands and Back to the same cluster settings. From Windows and displays, open Split and go straight back. Find the full catalog through Settings search. |
| Locate a setting by task on a wide display or in a compact window | The catalog groups sections by what they control. The passenger workspace is available from both Windows and displays and the existing Desktops entry. | Check the side-by-side wide layout and stacked compact layout. Search for a moved setting and confirm its new group. |

## Implemented in the follow-up review

| User task | Result | Check |
| --- | --- | --- |
| Find a setting by its name in an earlier Controls version | Localized launcher-panel and quick-action-bar names resolve to their current, separate sections. Nav-bar slot results use the labels shown on the current hardware variant. | Exercise the original aliases in EN, RU and KK. Check both main-display and passenger slot fixtures. |
| Return through multiple visits to the voice catalog | A visit retains its own command or group, search, and saved navigation state. | Open Split, go to another settings section and open the Seats group. Recreate the Activity and go back through both visits. |
| See which significant settings an archive can replace | Import confirmation names action permissions, vehicle routines, seasonal climate and rules when those sections are present. | Prepare legacy and current archives and check that only the validated sections are shown before applying. |

## Backlog

| Status | User task | Expected result | Check and dependencies |
| --- | --- | --- | --- |
| Proposed | Find settings using the names shown in different factory apps. | Search accepts additional curated synonyms for supported head units. | Collect names from real factory screens and add EN, RU and KK query fixtures. Review false positives before expanding the vocabulary. |
| Proposed | Diagnose why the large player or turn card is absent. | The instrument cluster shows the last known capability, permission and source state beside the affected setting, with an action when the driver can resolve it. | Exercise each state in a fixture. Confirm source transitions on supported H97 hardware while parked and distinguish missing approval, an idle source and an unavailable surface. |
| Needs vehicle validation | Identify or preview the shortcuts on the correct factory nav bar before changing them. | The assignment editor names the active display and shows where its slots appear in the normal and lowered layouts. | Capture the supported layouts for H97 and Oversea hardware. Compare the slot map and the factory long-press action on each installed firmware. |
| Proposed | Understand an automation before turning it on. | A read-only preview explains which conditions match and which routine steps are eligible. | Use the existing rule evaluator and fixture inputs. Assert that preview never starts a routine or sends a vehicle action, even when all conditions match. |
| Proposed | Decide what to carry to another head unit before restoring an archive. | A read-only import preview lists the settings families and identifies choices that will need device-specific setup. | Test old and current archives with missing apps or displays. Verify that inspecting an archive leaves settings untouched and that cancel and rollback keep their existing behavior. |
