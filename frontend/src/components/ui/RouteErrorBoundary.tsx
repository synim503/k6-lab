import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Badge, Button, Card, CardBody, CardHeader } from './primitives';

interface Props {
  children: React.ReactNode;
  resetKey?: string;
}

interface State {
  error: Error | null;
}

export class RouteErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidUpdate(prevProps: Props) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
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
                Произошла непредвиденная ошибка интерфейса. Вы можете обновить блок или перезагрузить страницу.
              </p>
              <pre className="rounded-lg border border-slate-200/90 bg-slate-50 px-3.5 py-2.5 text-xs font-mono text-rose-700 dark:border-[#222d43] dark:bg-[#0b0f18] dark:text-rose-300 overflow-auto max-h-48 leading-relaxed whitespace-pre-wrap break-words">
                {this.state.error.message || String(this.state.error)}
              </pre>
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <Button size="sm" onClick={() => this.setState({ error: null })}>
                  <RotateCcw className="h-3.5 w-3.5" />
                  Попробовать снова
                </Button>
                <Button variant="outline" size="sm" onClick={() => window.location.reload()}>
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
