package ru.productionmf.v2

import org.junit.Assert.assertEquals
import org.junit.Test

class ReviewGapTest {
    @Test fun onlyExplicitEmptyListDescribesTheThreeGroups() {
        assertEquals("По данным сервера нет пропусков только в трёх группах: показатели, масса суспензии и подтверждения остатков. Это не разрешает закрытие.",
            reviewGapText(emptyList()))
    }

    @Test fun malformedOrMissingSummaryNeverReportsCompleteness() {
        for (gaps in listOf(null, listOf(null), listOf(1), listOf("private"),
            listOf("mixing_indicators", "mixing_indicators"), listOf("no_consumption", "remaining_confirmations"))) {
            assertEquals("Сводка проверки недоступна.", reviewGapText(gaps))
        }
    }

    @Test fun gapsUseOnlyPublicLabels() {
        assertEquals("Нет проведённого расхода.", reviewGapText(listOf("no_consumption")))
        assertEquals("Не удалось однозначно определить последний расход.", reviewGapText(listOf("ambiguous_consumption")))
        assertEquals("Подтверждены не все остатки.\nНет замера массы суспензии.\nНе хватает обязательных замеров.",
            reviewGapText(listOf("remaining_confirmations", "suspension_mass", "mixing_indicators")))
    }
}
