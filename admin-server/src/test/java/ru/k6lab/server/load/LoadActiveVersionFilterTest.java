package ru.k6lab.server.load;

import org.junit.jupiter.api.Test;
import ru.k6lab.server.audit.AuditService;
import ru.k6lab.server.script.ScriptRepository;
import ru.k6lab.server.script.ScriptService;
import ru.k6lab.server.script.ScriptVersion;
import ru.k6lab.server.secret.SecretService;
import ru.k6lab.server.testdata.ScriptDataFileRepository;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class LoadActiveVersionFilterTest {

    @Test
    void filtersOutFunctionsMissingInActiveVersionAndPreservesThemOnProfileSave() {
        ScriptService scripts = mock(ScriptService.class);
        LoadProfileStore profiles = mock(LoadProfileStore.class);
        LoadService load = new LoadService(
                scripts,
                mock(ScriptRepository.class),
                mock(LoadOperationRepository.class),
                mock(ScriptDataFileRepository.class),
                mock(SecretService.class),
                mock(AuditService.class),
                profiles
        );

        ScriptVersion v10 = new ScriptVersion();
        v10.setScriptId(1L);
        v10.setNumber(10);
        v10.setOperations(List.of(
                new ScriptVersion.OpEntry("sendLogBatch", "HEURISTIC"),
                new ScriptVersion.OpEntry("queryRecent", "HEURISTIC")
        ));
        when(scripts.latest(1L)).thenReturn(Optional.of(v10));

        // В сохранённом профиле осталась старая функция searchByMessageRegexAndThread от v9 + активная sendLogBatch
        LoadForm.OpForm activeOp = new LoadForm.OpForm();
        activeOp.setName("sendLogBatch");
        activeOp.setExecFn("sendLogBatch");
        activeOp.setEnabled(true);
        activeOp.setExecutor("constant-arrival-rate");

        LoadForm.OpForm staleOp = new LoadForm.OpForm();
        staleOp.setName("searchByMessageRegexAndThread");
        staleOp.setExecFn("searchByMessageRegexAndThread");
        staleOp.setEnabled(true);
        staleOp.setExecutor("constant-arrival-rate");

        LoadForm profileForm = new LoadForm();
        profileForm.setOps(new ArrayList<>(List.of(activeOp, staleOp)));

        String originalJson = LoadJson.toJson(profileForm);
        when(profiles.list(1L)).thenReturn(List.of(
                new LoadProfileStore.Profile(7L, 1L, "MaxSearch", "", originalJson,
                        Instant.now(), "admin", Instant.now(), "admin")
        ));

        // 1. Для UI на версии v10 старая функция скрыта, а новая queryRecent добавлена выключенной
        load.filterAndCompleteForActiveVersion(1L, profileForm);
        assertThat(profileForm.getOps())
                .extracting(LoadForm.OpForm::getExecFn)
                .containsExactly("sendLogBatch", "queryRecent");

        // 2. В списке операций профилей для планирования/запуска — только функции активной версии v10
        assertThat(load.profileOperationNames(1L).get(7L))
                .containsExactly("sendLogBatch");

        // 3. При сохранении профиля на v10 неактивная операция от v9 тихо сохраняется в JSON на случай отката
        LoadForm toPersist = load.withPreservedInactiveProfileOps(1L, "MaxSearch", profileForm);
        assertThat(toPersist.getOps())
                .extracting(LoadForm.OpForm::getExecFn)
                .contains("sendLogBatch", "searchByMessageRegexAndThread");
    }
}
