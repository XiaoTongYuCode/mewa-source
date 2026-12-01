import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { t } from '../lib/i18n';
import './reply-bubble.css';

/** One surface from typing dots to content; only its inner layers cross-fade. */
export function ReplyBubble({ loading, hasContent, motionEnabled, className, animate, contentKey, onResize, children }: {
  loading: boolean; hasContent: boolean; className: string; animate?: boolean; contentKey: string;
  motionEnabled: boolean;
  onResize: () => void; children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState(loading ? 'loading' : 'ready');
  const [prefilled, setPrefilled] = useState(loading);
  const [waitingOnMount] = useState(loading && !hasContent);
  const phaseRef = useRef(phase); phaseRef.current = phase;
  const notify = useRef(onResize); notify.current = onResize;

  useLayoutEffect(() => {
    const bubble = root.current;
    const inner = content.current;
    if (!bubble) return;
    if (loading) {
      setPrefilled(true);
      setPhase('loading');
      bubble.classList.add('is-resetting');
      bubble.classList.remove('is-revealed');
      bubble.style.width = ''; bubble.style.height = '';
      if (inner) inner.style.width = '';
      void bubble.offsetWidth;
      const frame = requestAnimationFrame(() => bubble.classList.remove('is-resetting'));
      return () => cancelAnimationFrame(frame);
    }
    if (!prefilled || !inner || phaseRef.current === 'ready') return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    let observer: ResizeObserver | undefined;
    let timer: number | undefined;
    let target = { width: 0, height: 0 };
    const measure = () => {
      const from = bubble.getBoundingClientRect();
      bubble.style.transition = 'none';
      bubble.dataset.measuring = 'true';
      bubble.style.width = ''; bubble.style.height = '';
      inner.style.width = '';
      const to = bubble.getBoundingClientRect();
      target = { width: to.width, height: to.height };
      delete bubble.dataset.measuring;
      inner.style.width = `${to.width}px`;
      bubble.style.width = `${from.width}px`;
      bubble.style.height = `${from.height}px`;
      void bubble.offsetWidth;
      bubble.style.transition = '';
      bubble.style.width = `${to.width}px`;
      bubble.style.height = `${to.height}px`;
    };
    const finish = () => {
      window.clearTimeout(timer);
      observer?.disconnect();
      reduced.removeEventListener('change', reduce);
      bubble.dataset.state = 'ready';
      bubble.classList.add('is-revealed');
      setPhase('ready');
      bubble.style.width = '';
      bubble.style.height = '';
      inner.style.width = '';
      notify.current();
    };
    if (reduced.matches || !motionEnabled) { finish(); return; }
    measure();
    setPhase('revealing');
    const styles = getComputedStyle(bubble);
    const duration = (name: string) => {
      const value = styles.getPropertyValue(name).trim();
      return parseFloat(value) * (value.endsWith('ms') ? 1 : 1000);
    };
    timer = window.setTimeout(finish, Math.max(duration('--resize-dur'), duration('--reveal-dur')));
    const row = bubble.closest('.message-row')!;
    let rowWidth = row.getBoundingClientRect().width;
    observer = new ResizeObserver(() => {
      const width = row.getBoundingClientRect().width;
      if (Math.abs(width - rowWidth) > .5 || Math.abs(inner.getBoundingClientRect().height - target.height) > .5) {
        rowWidth = width;
        measure();
      }
      notify.current();
    });
    observer.observe(row);
    observer.observe(inner);
    // Keep the viewport following the growing surface, without changing the
    // user's scroll intent. This observer also sees each CSS transition frame.
    observer.observe(bubble);
    function reduce() { if (reduced.matches) finish(); }
    reduced.addEventListener('change', reduce);
    return () => { window.clearTimeout(timer); observer?.disconnect(); reduced.removeEventListener('change', reduce); };
  }, [loading, contentKey, prefilled, motionEnabled]);

  return <div ref={root}
    className={`message-bubble ${className}${animate && !waitingOnMount ? ' bubble-arriving' : ''}${prefilled ? ' reply-morph t-resize t-skel' : ''}${phase !== 'loading' ? ' is-revealed' : ''}`}
    data-state={phase}
    onAnimationEnd={event => { if (event.animationName === 'message-float-in') event.currentTarget.classList.remove('bubble-arriving'); }}>
    {prefilled ? <>
      {phase !== 'ready' && <div className="t-skel-skeleton" aria-hidden={!loading} role={loading ? 'status' : undefined} aria-label={loading ? t('等待回复') : undefined}>
        <img className="reply-typing-loader" src="/typing-loader.svg" width={64} height={17} alt="" aria-hidden="true" />
      </div>}
      <div className="t-skel-content" aria-hidden={loading} inert={loading}>
        <div ref={content} className="reply-morph-content">{!loading && children}</div>
      </div>
    </> : children}
  </div>;
}
