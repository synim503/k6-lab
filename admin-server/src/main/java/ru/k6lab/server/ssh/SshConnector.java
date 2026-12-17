package ru.k6lab.server.ssh;

import jakarta.annotation.PreDestroy;
import org.apache.sshd.client.SshClient;
import org.apache.sshd.client.auth.password.UserAuthPasswordFactory;
import org.apache.sshd.client.auth.pubkey.UserAuthPublicKeyFactory;
import org.apache.sshd.client.future.ConnectFuture;
import org.apache.sshd.client.keyverifier.ServerKeyVerifier;
import org.apache.sshd.client.session.ClientSession;
import org.apache.sshd.common.AttributeRepository;
import org.apache.sshd.common.NamedResource;
import org.apache.sshd.common.config.keys.KeyUtils;
import org.apache.sshd.common.config.keys.PublicKeyEntry;
import org.apache.sshd.common.keyprovider.KeyIdentityProvider;
import org.apache.sshd.common.session.Session;
import org.apache.sshd.common.session.SessionContext;
import org.apache.sshd.common.session.SessionListener;
import org.apache.sshd.common.util.net.SshdSocketAddress;
import org.apache.sshd.common.util.security.SecurityUtils;
import org.apache.sshd.core.CoreModuleProperties;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.DisposableBean;
import org.springframework.stereotype.Service;
import ru.k6lab.server.ssh.SshExceptions.HostKeyMismatch;
import ru.k6lab.server.ssh.SshExceptions.HostKeyUnconfirmed;
import ru.k6lab.server.ssh.SshExceptions.SshFailure;

import java.io.ByteArrayInputStream;
import java.net.SocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.PublicKey;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Открывает SSH-соединения (Apache MINA SSHD). Проверка ключа хоста обязательна и не отключается:
 * неизвестный ключ -> {@link HostKeyUnconfirmed} (UI показывает fingerprint и просит подтверждение),
 * несовпадение с подтверждённым -> {@link HostKeyMismatch} (операция прерывается).
 */
@Service
public class SshConnector implements DisposableBean, AutoCloseable {

    private static final Logger log = LoggerFactory.getLogger(SshConnector.class);
    private static final AttributeRepository.AttributeKey<ServerKeyVerifier> VERIFIER_KEY =
            new AttributeRepository.AttributeKey<>();
    private static final ThreadLocal<ServerKeyVerifier> PENDING_VERIFIER = new ThreadLocal<>();

    private final KnownHostService knownHosts;
    private volatile SshClient client;

    public SshConnector(KnownHostService knownHosts) {
        this.knownHosts = knownHosts;
    }

    private SshClient ensureClient() {
        SshClient cur = this.client;
        if (cur != null && cur.isStarted()) {
            return cur;
        }
        synchronized (this) {
            cur = this.client;
            if (cur != null && cur.isStarted()) {
                return cur;
            }
            SshClient c = SshClient.setUpDefaultClient();
            CoreModuleProperties.IO_CONNECT_TIMEOUT.set(c, Duration.ofSeconds(60));
            CoreModuleProperties.AUTH_TIMEOUT.set(c, Duration.ofSeconds(60));
            CoreModuleProperties.IDLE_TIMEOUT.set(c, Duration.ofMinutes(35));
            CoreModuleProperties.HEARTBEAT_INTERVAL.set(c, Duration.ofSeconds(20));
            c.addSessionListener(new SessionListener() {
                @Override
                public void sessionCreated(Session session) {
                    if (session instanceof ClientSession cs) {
                        ServerKeyVerifier v = cs.getConnectionContext() != null
                                ? cs.getConnectionContext().getAttribute(VERIFIER_KEY)
                                : null;
                        if (v == null) {
                            v = PENDING_VERIFIER.get();
                        }
                        if (v != null) {
                            cs.setAttribute(VERIFIER_KEY, v);
                        }
                    }
                }
            });
            c.setServerKeyVerifier((clientSession, remoteAddress, serverKey) -> {
                ServerKeyVerifier v = clientSession.getAttribute(VERIFIER_KEY);
                if (v == null && clientSession.getConnectionContext() != null) {
                    v = clientSession.getConnectionContext().getAttribute(VERIFIER_KEY);
                }
                return v != null && v.verifyServerKey(clientSession, remoteAddress, serverKey);
            });
            // По умолчанию MINA пробует ключи из ~/.ssh пользователя ОС, под которым работает админка: это и утечка чужих
            // идентичностей на целевые хосты, и исчерпание MaxAuthTries до проверки пароля. Используем только учётку из БД.
            c.setKeyIdentityProvider(KeyIdentityProvider.EMPTY_KEYS_PROVIDER);
            c.setUserAuthFactories(List.of(
                    UserAuthPublicKeyFactory.INSTANCE,
                    UserAuthPasswordFactory.INSTANCE));
            c.start();
            this.client = c;
            return c;
        }
    }

    @PreDestroy
    @Override
    public synchronized void close() {
        SshClient c = this.client;
        this.client = null;
        if (c != null) {
            try {
                c.close(true).await(2000L);
            } catch (Exception ignored) {
                // best-effort
            } finally {
                c.stop();
            }
        }
    }

    @Override
    public void destroy() {
        close();
    }

    private static final int MAX_JUMP_DEPTH = 4;

    public SshConnection open(String host, int port, ResolvedCredential credential, Duration timeout) {
        List<AutoCloseable> closers = new ArrayList<>();
        try {
            ClientSession session = openSession(host, port, credential, timeout, closers, 0);
            return new SshConnection(host, credential, session, closers);
        } catch (SshFailure e) {
            closeAll(closers);
            throw e;
        } catch (Exception e) {
            closeAll(closers);
            throw new SshFailure("Не удалось подключиться к " + host + ":" + port + ": " + rootMessage(e), e);
        }
    }

    private ClientSession openSession(String host, int port, ResolvedCredential credential, Duration timeout,
                                      List<AutoCloseable> closers, int depth) throws Exception {
        if (depth > MAX_JUMP_DEPTH) {
            throw new SshFailure("Слишком длинная цепочка jump-host (максимум " + MAX_JUMP_DEPTH + ")");
        }
        String connectHost = host;
        int connectPort = port;
        if (credential.jump() != null && credential.jumpHost() != null) {
            int jumpPort = credential.jumpPort() == null ? 22 : credential.jumpPort();
            ClientSession jump = openSession(credential.jumpHost(), jumpPort, credential.jump(), timeout, closers, depth + 1);
            SshdSocketAddress bound = jump.startLocalPortForwarding(
                    new SshdSocketAddress("127.0.0.1", 0), new SshdSocketAddress(host, port));
            closers.add(() -> jump.stopLocalPortForwarding(bound));
            connectHost = "127.0.0.1";
            connectPort = bound.getPort();
        }
        return connectAndAuth(connectHost, connectPort, host, port, credential, timeout, closers);
    }

    private ClientSession connectAndAuth(String connectHost, int connectPort, String identityHost, int identityPort,
                                         ResolvedCredential cred, Duration timeout, List<AutoCloseable> closers)
            throws Exception {
        HostKeyVerifier verifier = new HostKeyVerifier(identityHost, identityPort);
        SshClient sshClient = ensureClient();
        AttributeRepository connCtx = AttributeRepository.ofKeyValuePair(VERIFIER_KEY, verifier);
        try {
            ConnectFuture cf;
            PENDING_VERIFIER.set(verifier);
            try {
                cf = sshClient.connect(cred.username(), connectHost, connectPort, connCtx);
            } finally {
                PENDING_VERIFIER.remove();
            }
            ClientSession session;
            try {
                session = cf.verify(timeout).getClientSession();
            } catch (Exception connectEx) {
                cf.cancel();
                ClientSession partial = cf.getSession();
                if (partial != null) {
                    partial.close(true);
                }
                throw connectEx;
            }
            closers.add(() -> session.close(true).await(1500L));
            session.setAttribute(VERIFIER_KEY, verifier);
            CoreModuleProperties.AUTH_TIMEOUT.set(session, timeout);
            if (cred.authType() == SshCredential.AuthType.KEY) {
                for (KeyPair kp : loadKeys(cred)) {
                    session.addPublicKeyIdentity(kp);
                }
            } else {
                session.addPasswordIdentity(cred.secret());
            }
            session.auth().verify(timeout);
            return session;
        } catch (Exception e) {
            if (verifier.problem.get() != null) {
                throw verifier.problem.get();
            }
            if (e instanceof SshFailure sf) {
                throw sf;
            }
            if (rootMessage(e).toLowerCase().contains("no more authentication methods")
                    || rootMessage(e).toLowerCase().contains("authentication")) {
                throw new SshFailure("Не удалось аутентифицироваться на " + identityHost + " пользователем «"
                        + cred.username() + "» (учётка «" + cred.name() + "»): " + rootMessage(e), e);
            }
            throw e;
        }
    }

    private Iterable<KeyPair> loadKeys(ResolvedCredential cred) {
        try {
            Iterable<KeyPair> keys = SecurityUtils.loadKeyPairIdentities(null, NamedResource.ofName(cred.name()),
                    new ByteArrayInputStream(cred.secret().getBytes(StandardCharsets.UTF_8)),
                    (SessionContext s, NamedResource r, int retry) -> cred.passphrase());
            if (keys == null || !keys.iterator().hasNext()) {
                throw new SshFailure("В учётке «" + cred.name() + "» не найден приватный ключ");
            }
            return keys;
        } catch (SshFailure e) {
            throw e;
        } catch (Exception e) {
            throw new SshFailure("Не удалось прочитать приватный ключ учётки «" + cred.name()
                    + "» (проверьте формат и passphrase): " + rootMessage(e), e);
        }
    }

    private static void closeAll(List<AutoCloseable> closers) {
        for (int i = closers.size() - 1; i >= 0; i--) {
            try {
                closers.get(i).close();
            } catch (Exception ignored) {
                // best-effort
            }
        }
    }

    static String rootMessage(Throwable t) {
        Throwable r = t;
        while (r.getCause() != null && r.getCause() != r) {
            r = r.getCause();
        }
        return r.getMessage() != null ? r.getMessage() : r.toString();
    }

    private final class HostKeyVerifier implements ServerKeyVerifier {
        private final String host;
        private final int port;
        final AtomicReference<SshFailure> problem = new AtomicReference<>();

        HostKeyVerifier(String host, int port) {
            this.host = host;
            this.port = port;
        }

        @Override
        public boolean verifyServerKey(ClientSession clientSession, SocketAddress remoteAddress, PublicKey serverKey) {
            String fingerprint = KeyUtils.getFingerPrint(serverKey);
            String type = KeyUtils.getKeyType(serverKey);
            var known = knownHosts.find(host, port);
            if (known.isPresent()) {
                if (known.get().getFingerprintSha256().equals(fingerprint)) {
                    return true;
                }
                problem.set(new HostKeyMismatch(host, port, known.get().getFingerprintSha256(), fingerprint));
                return false;
            }
            problem.set(new HostKeyUnconfirmed(host, port, type, fingerprint, PublicKeyEntry.toString(serverKey)));
            log.info("Неизвестный ключ хоста {}:{} - {} {}", host, port, type, fingerprint);
            return false;
        }
    }
}
