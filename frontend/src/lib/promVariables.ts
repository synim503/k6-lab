export const BUILTIN_PROM_VARS = new Set([
  '__interval',
  '__rate_interval',
  '__range',
  '__range_s',
  '__interval_ms',
  '__range_ms',
  '__all',
]);

export const CHART_VAR_TOKEN_RE =
  /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::[^}]*)?\}|\$([A-Za-z_][A-Za-z0-9_]*)|\[\[([A-Za-z_][A-Za-z0-9_]*)(?::\w+)?\]\]/g;

export function extractVarRefs(texts: string[]): string[] {
  const found = new Set<string>();
  const re = new RegExp(CHART_VAR_TOKEN_RE.source, 'g');
  for (const txt of texts) {
    if (!txt || (!txt.includes('$') && !txt.includes('[['))) continue;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(txt)) !== null) {
      const name = m[1] || m[2] || m[3];
      if (name && !BUILTIN_PROM_VARS.has(name)) {
        found.add(name);
      }
    }
  }
  return Array.from(found);
}

export function resolveVarsInText(text: string, varsMap: Record<string, string>): string {
  if (!text) return '';
  return text.replace(CHART_VAR_TOKEN_RE, (full, g1, g2, g3) => {
    const k = g1 || g2 || g3;
    if (k && Object.prototype.hasOwnProperty.call(varsMap, k)) {
      return varsMap[k];
    }
    return full;
  });
}

export function buildMergedChartVars(
  globalVars: Record<string, string>,
  chartLocalVars?: Record<string, unknown> | null
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(globalVars)) {
    const clean = k.trim().replace(/^\$/, '');
    if (clean) out[clean] = v ?? '';
  }
  if (chartLocalVars && typeof chartLocalVars === 'object') {
    for (const [k, v] of Object.entries(chartLocalVars)) {
      const clean = k.trim().replace(/^\$/, '');
      if (clean && v !== undefined && v !== null) {
        out[clean] = String(v);
      }
    }
  }
  return out;
}

export function expandChartPromqlWithValues(
  promql: string,
  vars: Record<string, string>
): { promql: string; unresolvedVars: string[] } {
  if (!promql) return { promql: '', unresolvedVars: [] };

  const matcherUpgraded = promql.replace(
    /([a-zA-Z_][a-zA-Z0-9_]*\s*)(!?)=(?!~)(\s*)(["'])(\$\{([A-Za-z_][A-Za-z0-9_]*)(?::[^}]*)?\}|\$([A-Za-z_][A-Za-z0-9_]*)|\[\[([A-Za-z_][A-Za-z0-9_]*)(?::\w+)?\]\])\4/g,
    (full, lhs, bang, sp, quote, varExpr, g1, g2, g3) => {
      const name = g1 || g2 || g3;
      if (name && Object.prototype.hasOwnProperty.call(vars, name)) {
        const rawVal = vars[name] ?? '';
        const val = rawVal === '$__all' ? '.*' : rawVal;
        if (val === '.*' || val === '.+' || val.includes('|')) {
          return `${lhs}${bang}=~${sp}${quote}${varExpr}${quote}`;
        }
      }
      return full;
    }
  );

  const unresolved = new Set<string>();
  const expanded = matcherUpgraded.replace(CHART_VAR_TOKEN_RE, (full, g1, g2, g3) => {
    const name: string = g1 || g2 || g3;
    if (name === '__interval' || name === '__rate_interval' || name === '__range') {
      return '{range}';
    }
    if (name === '__range_s') {
      return '{range_s}';
    }
    if (name === '__interval_ms' || name === '__range_ms') {
      return '{range_ms}';
    }
    if (name === '__all') {
      return '.*';
    }
    if (Object.prototype.hasOwnProperty.call(vars, name)) {
      const val = vars[name] ?? '';
      return val === '$__all' ? '.*' : val;
    }
    unresolved.add(name);
    return full;
  });

  return { promql: expanded, unresolvedVars: Array.from(unresolved) };
}

export function expandChartTitleWithValues(title: string, vars: Record<string, string>): string {
  if (!title) return '';
  return title.replace(CHART_VAR_TOKEN_RE, (full, g1, g2, g3) => {
    const name: string = g1 || g2 || g3;
    if (Object.prototype.hasOwnProperty.call(vars, name)) {
      const rawVal = vars[name];
      if (rawVal !== undefined && rawVal !== null && !rawVal.includes('{')) {
        const val = rawVal === '$__all' ? '.*' : rawVal;
        return val === '.*' ? 'все' : val;
      }
    }
    return full;
  });
}
