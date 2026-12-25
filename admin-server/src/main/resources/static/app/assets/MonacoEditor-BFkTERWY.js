import{R as V,r,j as m}from"./vendor-Q7aMdvcM.js";import{u as Y,L as $}from"./index-BfzsQVFV.js";const H=["index.d.ts","http/index.d.ts","metrics/index.d.ts","execution/index.d.ts","data/index.d.ts","encoding/index.d.ts","crypto/index.d.ts","html/index.d.ts","ws/index.d.ts","options/index.d.ts","net/grpc/index.d.ts","timers/index.d.ts","experimental/csv/index.d.ts","experimental/fs/index.d.ts","websockets/index.d.ts","global.d.ts"],z=`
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
`;let g=null;function j(i){return!i||i==="javascript"||i==="typescript"}function K(i){if(g)return g;const e=i?.languages?.typescript;return e?(g=(async()=>{const a={allowJs:!0,checkJs:!1,allowNonTsExtensions:!0,target:e.ScriptTarget.ES2020,moduleResolution:e.ModuleResolutionKind.NodeJs,module:e.ModuleKind.ESNext};e.javascriptDefaults?.setCompilerOptions?.(a),e.typescriptDefaults?.setCompilerOptions?.(a);const s=await Promise.all(H.map(c=>fetch(`/vendor/k6-types/${c}`).then(l=>l.ok?l.text():"").then(l=>l?{content:l,filePath:`file:///node_modules/@types/k6/${c}`}:null).catch(()=>null))),o=[];for(const c of s)c&&o.push(c);o.push({content:z,filePath:"file:///node_modules/@types/k6/xk6-lab-extensions.d.ts"}),e.javascriptDefaults?.setExtraLibs?.(o),e.typescriptDefaults?.setExtraLibs?.(o)})().catch(()=>{g=null}),g):Promise.resolve()}function F(){return window.monaco&&window.monaco.editor?Promise.resolve(window.monaco):(window._k6MonacoPromise||(window._k6MonacoPromise=new Promise((i,e)=>{const a=()=>{const o=`${window.location.origin}/webjars/monaco-editor/min/vs`;window.require.config({paths:{vs:o}}),window.MonacoEnvironment={getWorkerUrl(){return"data:text/javascript;charset=utf-8,"+encodeURIComponent(`self.MonacoEnvironment={baseUrl:'${o}/../'};importScripts('${o}/base/worker/workerMain.js');`)}},window.require(["vs/editor/editor.main"],()=>{i(window.monaco)},c=>e(c))};if(window.require&&typeof window.require.config=="function"){a();return}const s=document.createElement("script");s.src="/webjars/monaco-editor/min/vs/loader.js",s.async=!0,s.onload=()=>{window.require?a():e(new Error("Monaco loader unavailable"))},s.onerror=()=>{s.remove(),e(new Error("Failed to load Monaco from local webjars"))},document.head.appendChild(s)}).catch(i=>{throw window._k6MonacoPromise=void 0,i})),window._k6MonacoPromise)}const J=V.memo(function({value:e,onChange:a,language:s="javascript",readOnly:o=!1,height:c="65vh",onSaveShortcut:l,onRunShortcut:_,syncVersion:D}){const{resolvedTheme:N}=Y(),p=N==="dark",x=p?"vs-dark":"vs",b=r.useRef(null),R=r.useRef(null),d=r.useRef(null),w=r.useRef(null),u=r.useRef(null),y=r.useRef(!1),S=r.useRef(a),T=r.useRef(l),v=r.useRef(_),E=r.useRef(x),L=r.useRef(e),P=r.useRef(s),k=r.useRef(o),[C,O]=r.useState(!1),[h,I]=r.useState(!1);return S.current=a,T.current=l,v.current=_,E.current=x,L.current=e,P.current=s,k.current=o,r.useEffect(()=>{let n=!1;return F().then(t=>{if(n||!b.current)return;const A=P.current;j(A)&&K(t);const M=L.current,f=t.editor.create(b.current,{value:M,language:A,readOnly:k.current,automaticLayout:!0,minimap:{enabled:!1},theme:E.current,tabSize:2,fontSize:13,scrollBeyondLastLine:!1});u.current=M,d.current=f,w.current=f.onDidChangeModelContent(()=>{if(y.current)return;const q=f.getValue();u.current=q,S.current?.(q)}),f.addCommand(t.KeyMod.CtrlCmd|t.KeyCode.KeyS,()=>{T.current?.()}),f.addCommand(t.KeyMod.CtrlCmd|t.KeyCode.Enter,()=>{v.current?.()}),I(!0)}).catch(()=>{n||O(!0)}),()=>{if(n=!0,w.current){try{w.current.dispose?.()}catch{}w.current=null}if(d.current){const t=d.current.getModel?.();try{d.current.dispose()}catch{}try{t?.dispose()}catch{}d.current=null}}},[]),r.useEffect(()=>{window.monaco?.editor&&window.monaco.editor.setTheme(x)},[x]),r.useEffect(()=>{if(C){const t=R.current;if(!t||e===u.current)return;t.value!==e&&(t.value=e),u.current=e;return}const n=d.current;if(n&&e!==u.current)if(n.getValue()!==e){y.current=!0;try{const t=n.getPosition();n.setValue(e),u.current=e,t&&n.setPosition(t)}finally{y.current=!1}}else u.current=e},[e,D,C]),r.useEffect(()=>{h&&window.monaco&&j(s)&&K(window.monaco);const n=d.current;if(!n||!window.monaco)return;const t=n.getModel();t&&window.monaco.editor.setModelLanguage(t,s)},[s,h]),r.useEffect(()=>{const n=d.current;n&&n.updateOptions({readOnly:o})},[o]),C?m.jsx("textarea",{ref:R,defaultValue:e,readOnly:o,onChange:n=>{const t=n.target.value;u.current=t,S.current?.(t)},style:{height:c},className:`w-full rounded-xl border p-3 font-mono text-xs focus:outline-none ${p?"border-slate-700 bg-[#1e1e1e] text-slate-100":"border-slate-300 bg-white text-slate-900"}`}):m.jsxs("div",{style:{height:c},className:`relative w-full overflow-hidden rounded-xl border ${p?"border-slate-700 bg-[#1e1e1e]":"border-slate-300 bg-white"}`,children:[!h&&m.jsxs("div",{className:`absolute inset-0 z-10 flex items-center justify-center gap-2 text-xs ${p?"text-slate-300 bg-[#1e1e1e]":"text-slate-600 bg-white"}`,children:[m.jsx($,{className:"h-4 w-4 animate-spin"}),"Загрузка редактора…"]}),m.jsx("div",{ref:b,className:"h-full w-full"})]})});export{J as M};
