import { useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, LayoutTemplate, Play } from 'lucide-react';

type FunnelStep = 1 | 2;
type Step = FunnelStep | 3;

export function useAnalysisIntro(userId?: string) {
  const key = 'prooftrace:analysis-intro:v1:' + (userId ? 'user:' + userId : 'local');
  const initial = useMemo(() => {
    let active = true;
    try {
      active = localStorage.getItem(key) !== 'done';
    } catch {
      // The tour still works within this page when storage is disabled.
    }
    return { key, active, step: 1 as FunnelStep };
  }, [key]);
  const [state, setState] = useState(initial);
  const current = state.key === key ? state : initial;
  return {
    ...current,
    start: () => setState({ key, active: true, step: 1 }),
    setStep(step: FunnelStep) {
      if (current.active) setState({ ...current, step });
    },
    dismiss() {
      setState({ ...current, active: false });
      try {
        localStorage.setItem(key, 'done');
      } catch {
        // Keep the in-memory dismissal.
      }
    },
  };
}

const lessons = {
  1: ['选一个业务目标', '从业务模板开始，也可以沿用下方漏斗。展开步骤就能修改页面路径和事件名。'],
  2: ['找出流失最多的一步', '选中柱形看流失人数。若有「查看相关会话」，可点用户 ID 追踪旅程，也可以直接进入用户旅程搜索。'],
  3: ['还原一次用户操作', '选择用户，筛选「身份」核对登录前后的归并，再筛选「异常」查看详情。有录制时可点「回放」定位现场。'],
};

export interface IntroNavigation {
  onNavigate: (step: Step) => void;
  onDismiss: () => void;
}

type IntroProps = IntroNavigation & ({ step: 3 } | {
  step: FunnelStep;
  onChoose: () => void;
  pending: boolean;
  loading: boolean;
  invalid: string;
  run: () => void;
});

export function AnalysisIntro(props: IntroProps) {
  const { step, onNavigate, onDismiss } = props;
  const [title, hint] = lessons[step];
  const pending = props.step === 2 && props.pending;
  const message = pending
    ? props.invalid || '先核对下方的事件名和转化窗口。运行后，图表会选中流失人数最多的一步。'
    : hint;
  return (
    <section className="g-card v-intro" aria-label="分析入门">
      <div aria-live="polite" aria-atomic="true">
        <strong><span className="geist-mono">0{step} / 03</span>{pending ? '核对步骤并运行分析' : title}</strong>
        <p>{message}</p>
      </div>
      <div className="v-intro-actions">
        {step < 3 && <button type="button" className="g-btn g-btn-ghost g-btn-sm" onClick={onDismiss}>跳过引导</button>}
        {step > 1 && (
          <button type="button" className="g-btn g-btn-sm" onClick={() => onNavigate(step === 3 ? 2 : 1)}>
            <ArrowLeft size={13} />上一步
          </button>
        )}
        {props.step === 1 ? (
          <>
            <button type="button" className="g-btn g-btn-sm" onClick={() => onNavigate(2)}>沿用当前步骤</button>
            <button type="button" className="g-btn g-btn-sm g-btn-primary" aria-haspopup="dialog" onClick={props.onChoose}>
              <LayoutTemplate size={13} />选择模板
            </button>
          </>
        ) : pending ? (
          <button type="button" className="g-btn g-btn-sm g-btn-primary"
            disabled={props.loading || !!props.invalid} onClick={props.run}>
            <Play size={13} />{props.loading ? '分析中…' : '运行当前漏斗'}
          </button>
        ) : step === 2 ? (
          <button type="button" className="g-btn g-btn-sm g-btn-primary" onClick={() => onNavigate(3)}>
            查看用户旅程<ArrowRight size={13} />
          </button>
        ) : (
          <button type="button" className="g-btn g-btn-sm g-btn-primary" onClick={onDismiss}>
            <Check size={13} />完成引导
          </button>
        )}
      </div>
    </section>
  );
}
