import { ReactNode } from 'react';
import styles from './Badge.module.css';

export type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'accent';
export type BadgeVariant = 'tonal' | 'dot';

interface BadgeProps {
  tone?: BadgeTone;
  /** sm: a marker inside a line of small text (a record's format, its copies) */
  size?: 'md' | 'sm';
  /** dot: borderless 6px status dot + plain tabular text for operational rows */
  variant?: BadgeVariant;
  /** Shorthand for variant="dot" */
  dot?: boolean;
  children: ReactNode;
  className?: string;
}

export function Badge({ tone = 'neutral', size = 'md', variant, dot = false, children, className }: BadgeProps) {
  const isDot = variant === 'dot' || (variant === undefined && dot);
  return (
    <span className={[styles.badge, styles[`tone-${tone}`], size === 'sm' ? styles.sm : undefined, isDot ? styles.dot : undefined, className].filter(Boolean).join(' ')}>
      {children}
    </span>
  );
}

/**
 * Map plan/job status to a badge tone
 */
export function statusTone(status: string): BadgeTone {
  switch (status) {
    case 'draft':
      return 'neutral';
    case 'previewed':
      return 'info';
    case 'applying':
      return 'warning';
    case 'paused':
      return 'warning';
    case 'applied':
      return 'success';
    case 'partially_failed':
      return 'warning';
    case 'cancelled':
      return 'neutral';
    case 'reverted':
      return 'neutral';
    case 'running':
      return 'warning';
    case 'completed':
      return 'success';
    case 'failed':
      return 'danger';
    default:
      return 'neutral';
  }
}
