import{r as t,j as x}from"./vendor-CKIY5xWE.js";import{a as A}from"./index-NJWr0TON.js";import{L}from"./icons-p5A96Cj0.js";const P=["index.d.ts","http/index.d.ts","metrics/index.d.ts","execution/index.d.ts","data/index.d.ts","encoding/index.d.ts","crypto/index.d.ts","html/index.d.ts","ws/index.d.ts","options/index.d.ts","net/grpc/index.d.ts","timers/index.d.ts","experimental/csv/index.d.ts","experimental/fs/index.d.ts","websockets/index.d.ts","global.d.ts"];let T=!1;function M(){return window.monaco&&window.monaco.editor?Promise.resolve(window.monaco):(window._k6MonacoPromise||(window._k6MonacoPromise=new Promise((o,i)=>{const m=()=>{const g=`${window.location.origin}/webjars/monaco-editor/min/vs`;window.require.config({paths:{vs:g}}),window.MonacoEnvironment={getWorkerUrl(){return"data:text/javascript;charset=utf-8,"+encodeURIComponent(`self.MonacoEnvironment={baseUrl:'${g}/../'};importScripts('${g}/base/worker/workerMain.js');`)}},window.require(["vs/editor/editor.main"],()=>{var d,p;if(!T&&((p=(d=window.monaco)==null?void 0:d.languages)!=null&&p.typescript)){T=!0;const a=window.monaco.languages.typescript;a.javascriptDefaults.setCompilerOptions({allowJs:!0,checkJs:!1,allowNonTsExtensions:!0,target:a.ScriptTarget.ES2020,moduleResolution:a.ModuleResolutionKind.NodeJs,module:a.ModuleKind.ESNext}),P.forEach(l=>{fetch(`/vendor/k6-types/${l}`).then(n=>n.ok?n.text():"").then(n=>{n&&a.javascriptDefaults.addExtraLib(n,`file:///node_modules/@types/k6/${l}`)}).catch(()=>{})}),a.javascriptDefaults.addExtraLib(`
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
`,"file:///node_modules/@types/k6/xk6-lab-extensions.d.ts")}o(window.monaco)},d=>i(d))};if(window.require&&typeof window.require.config=="function"){m();return}const r=document.createElement("script");r.src="/webjars/monaco-editor/min/vs/loader.js",r.async=!0,r.onload=()=>{window.require?m():i(new Error("Monaco loader unavailable"))},r.onerror=()=>{r.remove(),i(new Error("Failed to load Monaco from local webjars"))},document.head.appendChild(r)}).catch(o=>{throw window._k6MonacoPromise=void 0,o})),window._k6MonacoPromise)}function K({value:o,onChange:i,language:m="javascript",readOnly:r=!1,height:g="65vh",onSaveShortcut:d,onRunShortcut:p}){const{resolvedTheme:a}=A(),l=a==="dark",n=l?"vs-dark":"vs",S=t.useRef(null),u=t.useRef(null),_=t.useRef(!1),w=t.useRef(i),b=t.useRef(d),y=t.useRef(p),C=t.useRef(n),[h,v]=t.useState(!1),[E,k]=t.useState(!1);return w.current=i,b.current=d,y.current=p,C.current=n,t.useEffect(()=>{let e=!1;return M().then(s=>{if(e||!S.current)return;const f=s.editor.create(S.current,{value:o,language:m,readOnly:r,automaticLayout:!0,minimap:{enabled:!1},theme:C.current,tabSize:2,fontSize:13,scrollBeyondLastLine:!1});u.current=f,f.onDidChangeModelContent(()=>{var c;_.current||(c=w.current)==null||c.call(w,f.getValue())}),f.addCommand(s.KeyMod.CtrlCmd|s.KeyCode.KeyS,()=>{var c;(c=b.current)==null||c.call(b)}),f.addCommand(s.KeyMod.CtrlCmd|s.KeyCode.Enter,()=>{var c;(c=y.current)==null||c.call(y)}),k(!0)}).catch(()=>{e||v(!0)}),()=>{if(e=!0,u.current){try{u.current.dispose()}catch{}u.current=null}}},[]),t.useEffect(()=>{var e;(e=window.monaco)!=null&&e.editor&&window.monaco.editor.setTheme(n)},[n]),t.useEffect(()=>{const e=u.current;if(e&&e.getValue()!==o){_.current=!0;try{const s=e.getPosition();e.setValue(o),s&&e.setPosition(s)}finally{_.current=!1}}},[o]),t.useEffect(()=>{const e=u.current;if(!e||!window.monaco)return;const s=e.getModel();s&&window.monaco.editor.setModelLanguage(s,m)},[m]),t.useEffect(()=>{const e=u.current;e&&e.updateOptions({readOnly:r})},[r]),h?x.jsx("textarea",{value:o,readOnly:r,onChange:e=>i==null?void 0:i(e.target.value),style:{height:g},className:`w-full rounded-xl border p-3 font-mono text-xs focus:outline-none ${l?"border-slate-700 bg-[#1e1e1e] text-slate-100":"border-slate-300 bg-white text-slate-900"}`}):x.jsxs("div",{style:{height:g},className:`relative w-full overflow-hidden rounded-xl border ${l?"border-slate-700 bg-[#1e1e1e]":"border-slate-300 bg-white"}`,children:[!E&&x.jsxs("div",{className:`absolute inset-0 z-10 flex items-center justify-center gap-2 text-xs ${l?"text-slate-300 bg-[#1e1e1e]":"text-slate-600 bg-white"}`,children:[x.jsx(L,{className:"h-4 w-4 animate-spin"}),"Загрузка редактора…"]}),x.jsx("div",{ref:S,className:"h-full w-full"})]})}export{K as M};
