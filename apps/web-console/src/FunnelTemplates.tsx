import { useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowRight, Check, Clock, Code2, CreditCard, LayoutTemplate, LogIn, MousePointer2,
  Rocket, ShoppingBag, Ticket, UserPlus, X,
} from 'lucide-react';
import { stepDescription, templateDraft, templates, windows, type FunnelDraft, type FunnelTemplate } from './funnel';
import './funnel-templates.css';

const icons = {
  checkout: ShoppingBag, login: LogIn, activation: Rocket, api: Code2,
  trial: CreditCard, invite: UserPlus, coupon: Ticket, action: MousePointer2,
};

interface TemplateProps {
  initial: FunnelTemplate;
  names: string[] | null;
  onClose: () => void;
  onApply: (draft: FunnelDraft) => void;
}

export function FunnelTemplates({ initial, names, onClose, onApply }: TemplateProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, select] = useState(initial);
  const [edits, setEdits] = useState(new Map<FunnelTemplate, FunnelDraft['steps']>());
  const steps = edits.get(selected) ?? selected.steps;

  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);

  const mapEvent = (index: number, value: string) => {
    const next = steps.map((s, i) => i === index ? { ...s, event_name: value } : s);
    setEdits(new Map(edits).set(selected, next));
  };
  const entries = Object.keys(templates) as (keyof typeof templates)[];
  const custom = steps.filter(step => step.event_type === 'custom');
  const matched = custom.filter(step => names?.includes(step.event_name?.trim() || ''));

  return (
    <dialog ref={dialog} className="fn-library" aria-labelledby="fn-library-title" onCancel={onClose}>
      <div className="v-card-head">
        <span id="fn-library-title" className="v-card-title"><LayoutTemplate size={16} />业务模板</span>
        <button type="button" className="g-btn g-btn-ghost g-btn-sm" aria-label="关闭模板库" onClick={onClose}><X size={16} /></button>
      </div>
      <div className="fn-library-body">
        <div className="fn-library-list" role="group" aria-label="选择业务目标">
          {entries.map(id => {
            const item = templates[id];
            const Icon = icons[id];
            return (
              <button type="button" key={id} aria-pressed={selected === item}
                onClick={() => select(item)}>
                <Icon size={15} />{item.name}
              </button>
            );
          })}
        </div>
        <div className="fn-library-preview">
          <h2>{selected.name}</h2>
          <p>{selected.description}</p>
          <div className="fn-library-meta">
            <Clock size={13} />近 {selected.days} 天 · 转化窗口 {windows.get(Number(selected.seconds))}
          </div>
          <ol>
            {steps.map((step, index) => {
              const value = step.event_name?.trim();
              const found = !!value && names?.includes(value);
              return (
                <li key={index}>
                  <span className="fn-index geist-mono">{index + 1}</span>
                  <div>
                    {step.event_type === 'custom' ? (
                      <>
                        <div className="fn-library-field">
                          <label htmlFor={'fn-mapping-' + index}>{step.label || '关键事件'}</label>
                          <small className={found ? 'fn-found' : 'fn-warn'}>
                            {found ? <><Check size={12} />已收录</> : !value ? '待填写' : names ? '未收录' : '待核对'}
                          </small>
                          {names && names.length > 0 && (
                            <select aria-label={'为第 ' + (index + 1) + ' 步选择项目事件'} value=""
                              onChange={e => mapEvent(index, e.target.value)}>
                              <option value="" disabled>选项目事件</option>
                              {names.map(name => <option key={name} value={name}>{name}</option>)}
                            </select>
                          )}
                        </div>
                        <input className="g-input geist-mono" maxLength={128} id={'fn-mapping-' + index}
                          aria-label={'第 ' + (index + 1) + ' 步事件名'} value={step.event_name ?? ''}
                          placeholder="输入项目事件名"
                          onChange={e => mapEvent(index, e.target.value)} />
                      </>
                    ) : (
                      <>
                        <div>{step.label || '访问任意页面'}</div>
                        <code className="geist-mono">{step.event_type === '$pageview' && '$pageview · '}{stepDescription(step)}</code>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          {custom.length > 0 && (
            <p className="fn-library-note" role="status">
              {names ? '已匹配 ' + matched.length + ' / ' + custom.length + ' 个自定义事件步骤。' : '暂时无法获取项目事件目录。'}
              {matched.length === custom.length ? '请核对实际触发顺序。' : '可直接改成项目中的事件名，或稍后在步骤中编辑。'}
            </p>
          )}
        </div>
      </div>
      <div className="fn-library-footer">
        <span>将替换草稿的步骤和时间设置，运行后才更新结果。</span>
        <button type="button" className="g-btn" onClick={onClose}>取消</button>
        <button type="button" className="g-btn g-btn-primary" onClick={() => onApply({ ...templateDraft(selected), steps })}>
          使用模板<ArrowRight size={14} />
        </button>
      </div>
    </dialog>
  );
}
