import{r as t,j as x}from"./vendor-BHATBCsf.js";import{q as P}from"./index-DahvERyf.js";import{L as M}from"./icons-C4zTwQAb.js";const q=["index.d.ts","http/index.d.ts","metrics/index.d.ts","execution/index.d.ts","data/index.d.ts","encoding/index.d.ts","crypto/index.d.ts","html/index.d.ts","ws/index.d.ts","options/index.d.ts","net/grpc/index.d.ts","timers/index.d.ts","experimental/csv/index.d.ts","experimental/fs/index.d.ts","websockets/index.d.ts","global.d.ts"];let E=!1;function j(){return window.monaco&&window.monaco.editor?Promise.resolve(window.monaco):(window._k6MonacoPromise||(window._k6MonacoPromise=new Promise((o,a)=>{const u=()=>{const f=`${window.location.origin}/webjars/monaco-editor/min/vs`;window.require.config({paths:{vs:f}}),window.MonacoEnvironment={getWorkerUrl(){return"data:text/javascript;charset=utf-8,"+encodeURIComponent(`self.MonacoEnvironment={baseUrl:'${f}/../'};importScripts('${f}/base/worker/workerMain.js');`)}},window.require(["vs/editor/editor.main"],()=>{var g,p;if(!E&&((p=(g=window.monaco)==null?void 0:g.languages)!=null&&p.typescript)){E=!0;const c=window.monaco.languages.typescript;c.javascriptDefaults.setCompilerOptions({allowJs:!0,checkJs:!1,allowNonTsExtensions:!0,target:c.ScriptTarget.ES2020,moduleResolution:c.ModuleResolutionKind.NodeJs,module:c.ModuleKind.ESNext}),q.forEach(m=>{fetch(`/vendor/k6-types/${m}`).then(i=>i.ok?i.text():"").then(i=>{i&&c.javascriptDefaults.addExtraLib(i,`file:///node_modules/@types/k6/${m}`)}).catch(()=>{})}),c.javascriptDefaults.addExtraLib(`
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
`,"file:///node_modules/@types/k6/xk6-lab-extensions.d.ts")}o(window.monaco)},g=>a(g))};if(window.require&&typeof window.require.config=="function"){u();return}const s=document.createElement("script");s.src="/webjars/monaco-editor/min/vs/loader.js",s.async=!0,s.onload=()=>{window.require?u():a(new Error("Monaco loader unavailable"))},s.onerror=()=>{s.remove(),a(new Error("Failed to load Monaco from local webjars"))},document.head.appendChild(s)}).catch(o=>{throw window._k6MonacoPromise=void 0,o})),window._k6MonacoPromise)}function I({value:o,onChange:a,language:u="javascript",readOnly:s=!1,height:f="65vh",onSaveShortcut:g,onRunShortcut:p}){const{resolvedTheme:c}=P(),m=c==="dark",i=m?"vs-dark":"vs",S=t.useRef(null),d=t.useRef(null),_=t.useRef(!1),w=t.useRef(a),b=t.useRef(g),y=t.useRef(p),C=t.useRef(i),T=t.useRef(o),h=t.useRef(u),v=t.useRef(s),[k,R]=t.useState(!1),[L,A]=t.useState(!1);return w.current=a,b.current=g,y.current=p,C.current=i,T.current=o,h.current=u,v.current=s,t.useEffect(()=>{let e=!1;return j().then(r=>{if(e||!S.current)return;const l=r.editor.create(S.current,{value:T.current,language:h.current,readOnly:v.current,automaticLayout:!0,minimap:{enabled:!1},theme:C.current,tabSize:2,fontSize:13,scrollBeyondLastLine:!1});d.current=l,l.onDidChangeModelContent(()=>{var n;_.current||(n=w.current)==null||n.call(w,l.getValue())}),l.addCommand(r.KeyMod.CtrlCmd|r.KeyCode.KeyS,()=>{var n;(n=b.current)==null||n.call(b)}),l.addCommand(r.KeyMod.CtrlCmd|r.KeyCode.Enter,()=>{var n;(n=y.current)==null||n.call(y)}),A(!0)}).catch(()=>{e||R(!0)}),()=>{var r,l;if(e=!0,d.current){const n=(l=(r=d.current).getModel)==null?void 0:l.call(r);try{d.current.dispose()}catch{}try{n==null||n.dispose()}catch{}d.current=null}}},[]),t.useEffect(()=>{var e;(e=window.monaco)!=null&&e.editor&&window.monaco.editor.setTheme(i)},[i]),t.useEffect(()=>{const e=d.current;if(e&&e.getValue()!==o){_.current=!0;try{const r=e.getPosition();e.setValue(o),r&&e.setPosition(r)}finally{_.current=!1}}},[o]),t.useEffect(()=>{const e=d.current;if(!e||!window.monaco)return;const r=e.getModel();r&&window.monaco.editor.setModelLanguage(r,u)},[u]),t.useEffect(()=>{const e=d.current;e&&e.updateOptions({readOnly:s})},[s]),k?x.jsx("textarea",{value:o,readOnly:s,onChange:e=>a==null?void 0:a(e.target.value),style:{height:f},className:`w-full rounded-xl border p-3 font-mono text-xs focus:outline-none ${m?"border-slate-700 bg-[#1e1e1e] text-slate-100":"border-slate-300 bg-white text-slate-900"}`}):x.jsxs("div",{style:{height:f},className:`relative w-full overflow-hidden rounded-xl border ${m?"border-slate-700 bg-[#1e1e1e]":"border-slate-300 bg-white"}`,children:[!L&&x.jsxs("div",{className:`absolute inset-0 z-10 flex items-center justify-center gap-2 text-xs ${m?"text-slate-300 bg-[#1e1e1e]":"text-slate-600 bg-white"}`,children:[x.jsx(M,{className:"h-4 w-4 animate-spin"}),"Загрузка редактора…"]}),x.jsx("div",{ref:S,className:"h-full w-full"})]})}export{I as M};
