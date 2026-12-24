import React from 'react';
import { toast } from 'sonner';
import { AlertTriangle, Check, ChevronDown, ChevronUp, Copy, RefreshCw, RotateCcw } from 'lucide-react';
import { Badge, Button, Card, CardBody, CardHeader } from './primitives';

interface Props {
  children: React.ReactNode;
  resetKey?: string;
}

interface State {
  error: Error | null;
  componentStack: string | null;
  copied: boolean;
  showStack: boolean;
}

async function copyTextSafe(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Резервный сценарий для нешифрованных HTTP-стендов (non-secure context)
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export class RouteErrorBoundary extends React.Component<Props, State> {
  state: State = {
    error: null,
    componentStack: null,
    copied: false,
    showStack: false,
  };

  private copyResetTimer: ReturnType<typeof setTimeout> | null = null;

  static getDerivedStateFromError(error: Error): State {
    return {
      error,
      componentStack: null,
      copied: false,
      showStack: false,
    };
  }

  componentDidCatch(_error: Error, errorInfo: React.ErrorInfo) {
    if (errorInfo.componentStack) {
      this.setState({ componentStack: errorInfo.componentStack });
    }
  }

  componentDidUpdate(prevProps: Props) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.clearCopyTimer();
      this.setState({
        error: null,
        componentStack: null,
        copied: false,
        showStack: false,
      });
    }
  }

  componentWillUnmount() {
    this.clearCopyTimer();
  }

  private clearCopyTimer() {
    if (this.copyResetTimer !== null) {
      clearTimeout(this.copyResetTimer);
      this.copyResetTimer = null;
    }
  }

  private buildDiagnosticReport(): string {
    const { error, componentStack } = this.state;
    if (!error) return '';
    const message = error.message || String(error);
    const header =
      error.name && error.name !== 'Error' && !message.startsWith(error.name)
        ? `${error.name}: ${message}`
        : message;

    const parts: string[] = [`Ошибка интерфейса k6-lab: ${header}`];
    if (typeof window !== 'undefined') {
      parts.push(`URL: ${window.location.href}`);
    }
    parts.push(`Время: ${new Date().toLocaleString('ru-RU')}`);
    if (error.stack) {
      parts.push('', 'Стек вызовов:', error.stack.trim());
    }
    if (componentStack) {
      parts.push('', 'Дерево компонентов:', componentStack.trim());
    }
    return parts.join('\n');
  }

  private handleCopyError = async () => {
    const text = this.buildDiagnosticReport();
    if (!text) return;
    const ok = await copyTextSafe(text);
    if (ok) {
      this.clearCopyTimer();
      this.setState({ copied: true });
      toast.success('Текст ошибки скопирован в буфер обмена');
      this.copyResetTimer = setTimeout(() => {
        this.copyResetTimer = null;
        this.setState({ copied: false });
      }, 2200);
    } else {
      toast.error('Не удалось скопировать текст ошибки');
    }
  };

  private handleReset = () => {
    this.clearCopyTimer();
    this.setState({
      error: null,
      componentStack: null,
      copied: false,
      showStack: false,
    });
  };

  render() {
    const { error, componentStack, copied, showStack } = this.state;
    if (error) {
      const errorMessage = error.message || String(error);
      const stackText = [error.stack?.trim(), componentStack ? `Компоненты:\n${componentStack.trim()}` : null]
        .filter(Boolean)
        .join('\n\n');

      return (
        <div className="py-10 px-4 max-w-2xl mx-auto">
          <Card className="overflow-hidden border-slate-200/95 dark:border-[#232e44] dark:bg-[#111723] border-l-2 border-l-rose-500 dark:border-l-rose-500">
            <CardHeader className="bg-slate-50/60 dark:bg-[#0d121d]/60">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
                <AlertTriangle className="h-4 w-4 text-rose-500 dark:text-rose-400 shrink-0" />
                <span>Ошибка отображения страницы</span>
              </div>
              <Badge variant="danger" dot>
                Сбой рендера
              </Badge>
            </CardHeader>
            <CardBody className="space-y-3.5">
              <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                Произошла непредвиденная ошибка интерфейса. Вы можете скопировать диагностику для поддержки, повторить рендер блока или перезагрузить окно.
              </p>

              <pre className="rounded-lg border border-slate-200/90 bg-slate-50 px-3.5 py-2.5 text-xs font-mono text-rose-700 dark:border-[#222d43] dark:bg-[#0b0f18] dark:text-rose-300 overflow-auto max-h-48 leading-relaxed whitespace-pre-wrap break-words">
                {errorMessage}
              </pre>

              {stackText && (
                <div>
                  <button
                    type="button"
                    onClick={() => this.setState((prev) => ({ showStack: !prev.showStack }))}
                    aria-expanded={showStack}
                    className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 transition-colors cursor-pointer"
                  >
                    {showStack ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                    <span>{showStack ? 'Скрыть стек вызовов' : 'Показать стек вызовов'}</span>
                  </button>
                  {showStack && (
                    <pre className="mt-2 rounded-lg border border-slate-200/90 bg-slate-950 px-3.5 py-2.5 text-[11px] font-mono text-slate-200 dark:border-[#222d43] overflow-auto max-h-56 leading-relaxed whitespace-pre-wrap break-words">
                      {stackText}
                    </pre>
                  )}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <Button size="sm" onClick={this.handleReset}>
                  <RotateCcw className="h-3.5 w-3.5" />
                  Попробовать снова
                </Button>
                <Button variant="outline" size="sm" onClick={this.handleCopyError}>
                  {copied ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      <span>Скопировано</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>Скопировать текст ошибки</span>
                    </>
                  )}
                </Button>
                <Button variant="outline" size="sm" onClick={() => window.location.reload()}>
                  <RefreshCw className="h-3.5 w-3.5" />
                  Перезагрузить окно
                </Button>
              </div>
            </CardBody>
          </Card>
        </div>
      );
    }
    return this.props.children;
  }
}
