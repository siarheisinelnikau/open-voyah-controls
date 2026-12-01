package org.openvoyah.controls.presentation.voice

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import org.openvoyah.controls.R
import org.openvoyah.controls.UiText
import org.openvoyah.controls.core.VoiceCatalog
import org.openvoyah.controls.presentation.theme.CockpitAction
import org.openvoyah.controls.presentation.theme.CockpitBackdrop
import org.openvoyah.controls.presentation.theme.CockpitChoice
import org.openvoyah.controls.presentation.theme.CockpitDetail
import org.openvoyah.controls.presentation.theme.CockpitFeedback
import org.openvoyah.controls.presentation.theme.CockpitHeading
import org.openvoyah.controls.presentation.theme.LocalCockpitLayout

/** Entry points into the existing catalog. Command targets use VoiceCatalog IDs, independently of language. */
internal enum class VoiceCatalogLink(val category: VoiceGuideCategory?, val commandId: String? = null) {
    ALL(null),
    NAVIGATION(VoiceGuideCategory.NAVIGATION),
    SPLIT(VoiceGuideCategory.APPS, "Split"),
    MEDIA(VoiceGuideCategory.MEDIA),
    CLIMATE(VoiceGuideCategory.CLIMATE),
    LIGHTING(VoiceGuideCategory.LIGHTING),
    SEATS(VoiceGuideCategory.SEATS),
    DRIVING(VoiceGuideCategory.DRIVING),
}

@Composable
internal fun VoiceCatalogAction(target: VoiceCatalogLink, summary: Int, open: (VoiceCatalogLink) -> Unit) {
    CockpitChoice(R.string.ui_34, UiText.get(summary)) { open(target) }
}

@Composable
internal fun LinkedVoiceCatalog(
    link: VoiceCatalogLink,
    catalog: VoiceCatalog,
    assignments: Set<String>,
    status: String?,
    busy: Boolean,
    openCommand: (VoiceCatalog.Command) -> Unit,
    configure: (VoiceCatalog.Command) -> Unit,
    back: () -> Unit,
) {
    val title = UiText.get(R.string.ui_34)
    val command = link.commandId?.let(catalog::byId)
    if (command != null) {
        val guide = describeVoiceCommand(command, command.id() in assignments)
        CockpitDetail(title, UiText.get(guide.category.title), back) {
            CockpitFeedback(status)
            VoiceCommandContent(guide)
            if (guide.canAssignApp) {
                CockpitAction(UiText.get(R.string.ui_188), { configure(command) }, enabled = !busy, guideId = R.string.ui_188)
            }
        }
        return
    }

    var search by rememberSaveable { mutableStateOf("") }
    var category by rememberSaveable { mutableStateOf(link.category) }
    val language = UiText.language()
    val guides = remember(catalog, assignments, language) {
        catalog.all().map { describeVoiceCommand(it, it.id() in assignments) }
    }
    val categories = remember(guides) {
        VoiceGuideCategory.entries.filter { category -> guides.any { it.category == category } }
    }
    val selected = category?.takeIf { it in categories }
    val groups = remember(guides, selected, search) { filterVoiceGuides(guides, selected, search) }
    val layout = LocalCockpitLayout.current
    CockpitBackdrop {
        Column(
            Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing).imePadding()
                .padding(horizontal = layout.spacing(22.dp), vertical = layout.spacing(14.dp)),
            verticalArrangement = Arrangement.spacedBy(layout.spacing(8.dp)),
        ) {
            CockpitHeading(title, back = back)
            CockpitFeedback(status)
            VoiceCatalogFilters(search, { search = it }, categories, selected, compact = true) { category = it }
            key(link, search, selected) {
                LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(bottom = 12.dp)) {
                    voiceCatalogRows(groups, openCommand)
                }
            }
        }
    }
}
