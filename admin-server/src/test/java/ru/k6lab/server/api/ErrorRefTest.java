package ru.k6lab.server.api;

import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

class ErrorRefTest {

    @Test
    void rootCauseShowsDeepestExceptionAndMasksSecrets() {
        Exception e = new RuntimeException("wrap", new IllegalStateException("jdbc:postgresql://db?user=k6&password=Sup3r"));
        assertThat(ErrorRef.rootCause(e)).isEqualTo("IllegalStateException: jdbc:postgresql://db?user=k6&password=***");
        assertThat(ErrorRef.rootCause(new InternalError())).isEqualTo("InternalError");
        assertThat(ErrorRef.newId()).matches("[0-9a-f]{8}");
    }
}
