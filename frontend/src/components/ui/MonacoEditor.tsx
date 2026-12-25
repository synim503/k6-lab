import React, { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTheme } from '@/context/ThemeContext';

declare global {
  interface Window {
    require?: any;
    monaco?: any;
    MonacoEnvironment?: any;
    _k6MonacoPromise?: Promise<any>;
  }
}

const K6_TYPE_FILES = [
  'index.d.ts',
  'http/index.d.ts',
  'metrics/index.d.ts',
  'execution/index.d.ts',
  'data/index.d.ts',
  'encoding/index.d.ts',
  'crypto/index.d.ts',
  'html/index.d.ts',
  'ws/index.d.ts',
  'options/index.d.ts',
  'net/grpc/index.d.ts',
  'timers/index.d.ts',
  'experimental/csv/index.d.ts',
  'experimental/fs/index.d.ts',
  'websockets/index.d.ts',
  'global.d.ts',
];

const XK6_LAB_EXTENSIONS_DTS = `
declare module './__admin/admin.js' {
  import { Trend, Rate, Counter } from 'k6/metrics';
  export const opDuration: Trend;
  export const opFailed: Rate;
  export const opCount: Counter;
  export const opErrors: Counter;
  export function op<T>(fn: () => T): T;
  export function check<T>(val: T, sets: Record<string, (v: T) => boolean>, tags?: Record<string, string>): boolean;
}
declare module 'k6/x/kafka' {
  export const NONE: string;
  export const SASL_PLAIN: string;
  export const SASL_SCRAM_SHA256: string;
  export const SASL_SCRAM_SHA512: string;
  export const SASL_SSL: string;
  export const SASL_AWS_IAM: string;
  export const TLS_1_0: string;
  export const TLS_1_1: string;
  export const TLS_1_2: string;
  export const TLS_1_3: string;
  export const CODEC_GZIP: string;
  export const CODEC_SNAPPY: string;
  export const CODEC_LZ4: string;
  export const CODEC_ZSTD: string;
  export const SCHEMA_TYPE_STRING: string;
  export const SCHEMA_TYPE_BYTES: string;
  export const SCHEMA_TYPE_AVRO: string;
  export const SCHEMA_TYPE_JSON: string;
  export const SCHEMA_TYPE_PROTOBUF: string;
  export interface SASLConfig {
    username?: string;
    password?: string;
    algorithm?: string;
    awsProfile?: string;
  }
  export interface TLSConfig {
    enableTls?: boolean;
    insecureSkipTlsVerify?: boolean;
    minVersion?: string;
    serverCaPem?: string;
    clientCertPem?: string;
    clientKeyPem?: string;
  }
  export function LoadJKS(cfg: {
    path: string;
    password?: string;
    serverCaAlias?: string;
    clientCertAlias?: string;
    clientKeyAlias?: string;
    clientKeyPassword?: string;
  }): { serverCaPem?: string; clientCertsPem?: string[]; clientKeyPem?: string };
  export class Writer {
    constructor(cfg: {
      brokers: string[];
      topic?: string;
      requiredAcks?: number;
      compression?: string;
      autoCreateTopic?: boolean;
      batchSize?: number;
      batchBytes?: number;
      sasl?: SASLConfig;
      tls?: TLSConfig;
    });
    produce(cfg: { messages: Array<{ key?: any; value?: any; topic?: string; headers?: Record<string, any> }> }): void;
    close(): void;
  }
  export class Reader {
    constructor(cfg: {
      brokers: string[];
      topic?: string;
      groupTopics?: string[];
      groupId?: string;
      partition?: number;
      maxWait?: string;
      startOffset?: string;
      sasl?: SASLConfig;
      tls?: TLSConfig;
    });
    consume(cfg: { limit?: number; expectTimeout?: boolean; nanoPrecision?: boolean }): Array<Record<string, any>>;
    close(): void;
  }
  export class Connection {
    constructor(cfg: { address: string; sasl?: SASLConfig; tls?: TLSConfig });
    createTopic(cfg: { topic: string; numPartitions?: number; replicationFactor?: number }): void;
    deleteTopic(topic: string): void;
    listTopics(): string[];
    close(): void;
  }
  export class SchemaRegistry {
    constructor(cfg?: { url?: string; enableCaching?: boolean; basicAuth?: { username: string; password: string }; tls?: TLSConfig });
    serialize(cfg: { data: any; schemaType: string; schema?: any }): any;
    deserialize(cfg: { data: any; schemaType: string; schema?: any }): any;
  }
}
declare module 'k6/x/sql' {
  export interface Database {
    query(sql: string, ...args: any[]): Array<Record<string, any>>;
    queryWithTimeout(timeout: string, sql: string, ...args: any[]): Array<Record<string, any>>;
    exec(sql: string, ...args: any[]): { lastInsertId(): number; rowsAffected(): number };
    execWithTimeout(timeout: string, sql: string, ...args: any[]): { lastInsertId(): number; rowsAffected(): number };
    close(): void;
  }
  const sql: {
    open(driver: any, dsn: string, options?: { max_open_conns?: number; max_idle_conns?: number; conn_max_lifetime?: string; conn_max_idle_time?: string }): Database;
  };
  export default sql;
}
declare module 'k6/x/sql/driver/postgres' { const d: symbol; export default d; }
declare module 'k6/x/sql/driver/mysql' { const d: symbol; export default d; }
declare module 'k6/x/mqtt' {
  export class Client {
    constructor(
      servers: string[],
      user: string,
      password: string,
      cleansess: boolean,
      clientId: string,
      timeoutMs: number,
      caRootPath?: string,
      clientCertPath?: string,
      clientCertKeyPath?: string,
      metricsLabels?: Record<string, string>,
      skipTLSValidation?: boolean,
      tlsMinVersion?: string
    );
    connect(): void;
    isConnected(): boolean;
    publish(topic: string, qos: number, message: string, retain: boolean, timeoutMs: number): void;
    close(): void;
  }
}
`;

let k6TypesPromise: Promise<void> | null = null;

function isK6ScriptLanguage(language?: string): boolean {
  return !language || language === 'javascript' || language === 'typescript';
}

function loadK6TypeDefs(monaco: any): Promise<void> {
  if (k6TypesPromise) return k6TypesPromise;
  const ts = monaco?.languages?.typescript;
  if (!ts) return Promise.resolve();

  k6TypesPromise = (async () => {
    const compilerOptions = {
      allowJs: true,
      checkJs: false,
      allowNonTsExtensions: true,
      target: ts.ScriptTarget.ES2020,
      moduleResolution: ts.ModuleResolutionKind.NodeJs,
      module: ts.ModuleKind.ESNext,
    };
    ts.javascriptDefaults?.setCompilerOptions?.(compilerOptions);
    ts.typescriptDefaults?.setCompilerOptions?.(compilerOptions);

    const fetched = await Promise.all(
      K6_TYPE_FILES.map((f) =>
        fetch(`/vendor/k6-types/${f}`)
          .then((r) => (r.ok ? r.text() : ''))
          .then((content) =>
            content ? { content, filePath: `file:///node_modules/@types/k6/${f}` } : null
          )
          .catch(() => null)
      )
    );

    const extraLibs: Array<{ content: string; filePath: string }> = [];
    for (const item of fetched) {
      if (item) extraLibs.push(item);
    }
    extraLibs.push({
      content: XK6_LAB_EXTENSIONS_DTS,
      filePath: 'file:///node_modules/@types/k6/xk6-lab-extensions.d.ts',
    });

    ts.javascriptDefaults?.setExtraLibs?.(extraLibs);
    ts.typescriptDefaults?.setExtraLibs?.(extraLibs);
  })().catch(() => {
    k6TypesPromise = null;
  });

  return k6TypesPromise;
}

function loadMonacoOffline(): Promise<any> {
  if (window.monaco && window.monaco.editor) {
    return Promise.resolve(window.monaco);
  }
  if (window._k6MonacoPromise) {
    return window._k6MonacoPromise;
  }
  window._k6MonacoPromise = new Promise((resolve, reject) => {
    const initRequire = () => {
      const base = `${window.location.origin}/webjars/monaco-editor/min/vs`;
      window.require.config({ paths: { vs: base } });
      window.MonacoEnvironment = {
        getWorkerUrl() {
          return (
            'data:text/javascript;charset=utf-8,' +
            encodeURIComponent(
              `self.MonacoEnvironment={baseUrl:'${base}/../'};importScripts('${base}/base/worker/workerMain.js');`
            )
          );
        },
      };
      window.require(
        ['vs/editor/editor.main'],
        () => {
          resolve(window.monaco);
        },
        (err: unknown) => reject(err)
      );
    };

    if (window.require && typeof window.require.config === 'function') {
      initRequire();
      return;
    }

    const script = document.createElement('script');
    script.src = '/webjars/monaco-editor/min/vs/loader.js';
    script.async = true;
    script.onload = () => {
      if (window.require) initRequire();
      else reject(new Error('Monaco loader unavailable'));
    };
    script.onerror = () => {
      script.remove();
      reject(new Error('Failed to load Monaco from local webjars'));
    };
    document.head.appendChild(script);
  }).catch((err) => {
    window._k6MonacoPromise = undefined;
    throw err;
  });
  return window._k6MonacoPromise;
}

export interface MonacoEditorProps {
  value: string;
  onChange?: (nextValue: string) => void;
  language?: string;
  readOnly?: boolean;
  height?: string;
  onSaveShortcut?: () => void;
  onRunShortcut?: () => void;
  /** Опциональный счётчик внешних перезагрузок буфера (шаблон / смена файла), когда родитель хранит live-буфер в ref */
  syncVersion?: number;
}

export const MonacoEditor = React.memo(function MonacoEditor({
  value,
  onChange,
  language = 'javascript',
  readOnly = false,
  height = '65vh',
  onSaveShortcut,
  onRunShortcut,
  syncVersion,
}: MonacoEditorProps) {
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';
  const monacoTheme = isDark ? 'vs-dark' : 'vs';

  const containerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const editorRef = useRef<any>(null);
  const contentListenerRef = useRef<{ dispose?: () => void } | null>(null);
  const lastEmittedValueRef = useRef<string | null>(null);
  const suppressRef = useRef(false);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSaveShortcut);
  const onRunRef = useRef(onRunShortcut);
  const themeRef = useRef(monacoTheme);
  const latestValueRef = useRef(value);
  const latestLanguageRef = useRef(language);
  const latestReadOnlyRef = useRef(readOnly);
  const [fallback, setFallback] = useState(false);
  const [ready, setReady] = useState(false);

  onChangeRef.current = onChange;
  onSaveRef.current = onSaveShortcut;
  onRunRef.current = onRunShortcut;
  themeRef.current = monacoTheme;
  latestValueRef.current = value;
  latestLanguageRef.current = language;
  latestReadOnlyRef.current = readOnly;

  useEffect(() => {
    let cancelled = false;
    loadMonacoOffline()
      .then((monaco) => {
        if (cancelled || !containerRef.current) return;
        const initLang = latestLanguageRef.current;
        if (isK6ScriptLanguage(initLang)) {
          void loadK6TypeDefs(monaco);
        }
        const initialValue = latestValueRef.current;
        const ed = monaco.editor.create(containerRef.current, {
          value: initialValue,
          language: initLang,
          readOnly: latestReadOnlyRef.current,
          automaticLayout: true,
          minimap: { enabled: false },
          theme: themeRef.current,
          tabSize: 2,
          fontSize: 13,
          scrollBeyondLastLine: false,
        });
        lastEmittedValueRef.current = initialValue;
        editorRef.current = ed;
        contentListenerRef.current = ed.onDidChangeModelContent(() => {
          if (suppressRef.current) return;
          const val = ed.getValue();
          lastEmittedValueRef.current = val;
          onChangeRef.current?.(val);
        });
        ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
          onSaveRef.current?.();
        });
        ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => {
          onRunRef.current?.();
        });
        setReady(true);
      })
      .catch(() => {
        if (!cancelled) setFallback(true);
      });

    return () => {
      cancelled = true;
      if (contentListenerRef.current) {
        try {
          contentListenerRef.current.dispose?.();
        } catch {}
        contentListenerRef.current = null;
      }
      if (editorRef.current) {
        const model = editorRef.current.getModel?.();
        try {
          editorRef.current.dispose();
        } catch {}
        try {
          model?.dispose();
        } catch {}
        editorRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (window.monaco?.editor) {
      window.monaco.editor.setTheme(monacoTheme);
    }
  }, [monacoTheme]);

  useEffect(() => {
    if (fallback) {
      const ta = textareaRef.current;
      if (!ta || value === lastEmittedValueRef.current) return;
      if (ta.value !== value) {
        ta.value = value;
      }
      lastEmittedValueRef.current = value;
      return;
    }

    const ed = editorRef.current;
    if (!ed) return;
    if (value === lastEmittedValueRef.current) return;
    if (ed.getValue() !== value) {
      suppressRef.current = true;
      try {
        const pos = ed.getPosition();
        ed.setValue(value);
        lastEmittedValueRef.current = value;
        if (pos) ed.setPosition(pos);
      } finally {
        suppressRef.current = false;
      }
    } else {
      lastEmittedValueRef.current = value;
    }
  }, [value, syncVersion, fallback]);

  useEffect(() => {
    if (ready && window.monaco && isK6ScriptLanguage(language)) {
      void loadK6TypeDefs(window.monaco);
    }
    const ed = editorRef.current;
    if (!ed || !window.monaco) return;
    const model = ed.getModel();
    if (model) {
      window.monaco.editor.setModelLanguage(model, language);
    }
  }, [language, ready]);

  useEffect(() => {
    const ed = editorRef.current;
    if (ed) ed.updateOptions({ readOnly });
  }, [readOnly]);

  if (fallback) {
    return (
      <textarea
        ref={textareaRef}
        defaultValue={value}
        readOnly={readOnly}
        onChange={(e) => {
          const next = e.target.value;
          lastEmittedValueRef.current = next;
          onChangeRef.current?.(next);
        }}
        style={{ height }}
        className={`w-full rounded-xl border p-3 font-mono text-xs focus:outline-none ${
          isDark
            ? 'border-slate-700 bg-[#1e1e1e] text-slate-100'
            : 'border-slate-300 bg-white text-slate-900'
        }`}
      />
    );
  }

  return (
    <div
      style={{ height }}
      className={`relative w-full overflow-hidden rounded-xl border ${
        isDark ? 'border-slate-700 bg-[#1e1e1e]' : 'border-slate-300 bg-white'
      }`}
    >
      {!ready && (
        <div
          className={`absolute inset-0 z-10 flex items-center justify-center gap-2 text-xs ${
            isDark ? 'text-slate-300 bg-[#1e1e1e]' : 'text-slate-600 bg-white'
          }`}
        >
          <Loader2 className="h-4 w-4 animate-spin" />
          Загрузка редактора…
        </div>
      )}
      <div ref={containerRef} className="h-full w-full" />
    </div>
  );
});
