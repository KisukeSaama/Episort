import { memo, useEffect, useId, useRef } from 'react'
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { AlertCircle, ArrowLeft, RotateCw, X } from 'lucide-react'

export type Tone = 'success' | 'danger' | 'warning' | 'neutral' | 'accent'

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-solid'
    icon?: LucideIcon | undefined
    size?: 'md' | 'sm' | 'lg'
    /** Shown in the tooltip and announced, e.g. "Ctrl+Enter". */
    keys?: string
    ref?: React.Ref<HTMLButtonElement> | undefined
}

/**
 * Focus given by a screen when it opens (so Enter runs its primary action) without drawing the keyboard ring: the
 * ring appears as soon as the user navigates with the keyboard.
 */
export const quietFocus = { preventScroll: true, focusVisible: false } as FocusOptions

export function Button({ variant = 'secondary', icon: Icon, size = 'md', keys, className = '', title, children, ...props }: ButtonProps) {
    const label = typeof children === 'string' ? children : props['aria-label']
    const tip = title ?? (keys && label ? `${label} (${keys})` : undefined)
    return <button type="button" className={`button ${variant} ${size} ${Icon && !children ? 'icon-only' : ''} ${className}`}
        title={tip} aria-keyshortcuts={keys?.replace('Entrée', 'Enter')} {...props}>
        {Icon && <Icon size={16} strokeWidth={1.5} aria-hidden="true" />}
        {children}
    </button>
}

/**
 * The single primary action of a step: large, first in the action row under the content, so the eye lands on it after
 * reading. When it is disabled the reason is written right after it, in plain text.
 */
export function PrimaryAction({ label, keys, onClick, disabled, reason, icon, busy, ref }: {
    label: string; keys?: string; onClick: () => void; disabled?: boolean | undefined; reason?: string | null | undefined; icon?: LucideIcon | undefined
    busy?: boolean | undefined; ref?: React.Ref<HTMLButtonElement>
}) {
    const hint = useId()
    const explained = disabled && reason
    return <div className="primary-action">
        <Button variant="primary" size="lg" icon={busy ? RotateCw : icon} disabled={disabled} onClick={onClick} ref={ref}
            {...(keys ? { keys } : {})} {...(explained ? { 'aria-describedby': hint } : {})} className={busy ? 'busy' : ''}>{label}</Button>
        {explained && <span className="action-hint" id={hint}>{reason}</span>}
    </div>
}

/**
 * Head of a step: where the user is (eyebrow, optional), the headline stating the outcome or the question, and one lead
 * sentence. The headline is the one dominant element of the screen.
 */
export function StageHead({ id, eyebrow, title, lead, icon, status, children, className = '' }: {
    id: string; eyebrow?: ReactNode; title: ReactNode; lead?: ReactNode; icon?: ReactNode; status?: boolean; children?: ReactNode; className?: string
}) {
    return <div className={`stage-head ${className}`}>
        {children}
        {eyebrow && <p className="eyebrow">{eyebrow}</p>}
        <h1 id={id} className="headline" {...(status ? { role: 'status' } : {})}>{icon}{title}</h1>
        {lead && <p className="lead">{lead}</p>}
    </div>
}

export function Badge({ tone = 'neutral', children, title }: { tone?: Tone; children: ReactNode; title?: string | undefined }) {
    return <span className={`badge ${tone}`} title={title}>{children}</span>
}

export function Field({ label, children, hint, error }: { label: string; children: ReactNode; hint?: string | undefined; error?: string | null | undefined }) {
    return <label className="field">
        <span className="label">{label}</span>
        {children}
        {error ? <span className="field-error">{error}</span> : hint ? <span className="meta">{hint}</span> : null}
    </label>
}

export function Segmented<Value extends string>({ label, value, options, onChange, disabled, className = '', title }: {
    label: string; value: Value; options: { value: Value; label: string; icon?: LucideIcon; title?: string }[]; onChange: (value: Value) => void
    disabled?: boolean; className?: string; title?: string | undefined
}) {
    return <div className={`segmented ${className}`} role="radiogroup" aria-label={label} aria-disabled={disabled || undefined} title={title}>
        {options.map(option => <button key={option.value} type="button" role="radio" aria-checked={option.value === value} title={option.title}
            tabIndex={option.value === value ? 0 : -1} disabled={disabled} onClick={() => onChange(option.value)} onKeyDown={event => {
                if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
                event.preventDefault()
                const index = options.findIndex(item => item.value === value)
                const next = options[(index + (event.key === 'ArrowRight' ? 1 : options.length - 1)) % options.length]!
                onChange(next.value)
                ;(event.currentTarget.parentElement?.querySelector(`[data-value="${next.value}"]`) as HTMLElement | null)?.focus()
            }} data-value={option.value}>{option.icon && <option.icon size={16} strokeWidth={1.5} aria-hidden="true" />}{option.label}</button>)}
    </div>
}

/**
 * The check box of the app: a native input (for its semantics and keyboard) drawn with the tokens. `indeterminate`
 * shows a bar, for a select-all box when only some rows are selected.
 */
export function Checkbox({ indeterminate = false, className = '', ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & { indeterminate?: boolean }) {
    // A ref callback rather than an effect: a table mounts many boxes while it scrolls.
    return <input ref={node => { if (node) node.indeterminate = indeterminate }} type="checkbox" className={`checkbox ${className}`} {...props} />
}

export function Switch({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
    return <label className="switch">
        <input type="checkbox" role="switch" checked={checked} onChange={event => onChange(event.target.checked)} />
        <span className="track" aria-hidden="true" />
        <span>{label}</span>
    </label>
}

export function QuietSelect<Value extends string>({ label, value, options, onChange }: {
    label: string; value: Value; options: { value: Value; label: string }[]; onChange: (value: Value) => void
}) {
    return <label className="quiet-select">
        <span className="visually-hidden">{label}</span>
        <select aria-label={label} value={value} onChange={event => onChange(event.target.value as Value)}>
            {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
    </label>
}

export function EmptyState({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
    return <div className="state empty-state" role="status">
        <h2>{title}</h2>
        <p>{text}</p>
        {children && <div className="state-actions">{children}</div>}
    </div>
}

export function ErrorState({ title, message, retry, retryLabel, children }: {
    title: string; message: string; retry?: () => void; retryLabel?: string; children?: ReactNode
}) {
    return <div className="state error-state" role="alert">
        <AlertCircle size={18} strokeWidth={1.5} aria-hidden="true" />
        <h2>{title}</h2>
        <p>{message}</p>
        <div className="state-actions">
            {retry && <Button variant="primary" icon={RotateCw} onClick={retry}>{retryLabel}</Button>}
            {children}
        </div>
    </div>
}

/** A dismissable notice at the top of a page. Cleared on navigation by the store. */
export function Alert({ message, dismiss, dismissLabel, tone = 'danger', action }: {
    message: string; dismiss?: () => void; dismissLabel: string; tone?: 'danger' | 'warning' | 'neutral'; action?: ReactNode
}) {
    return <div className={`alert ${tone}`} role={tone === 'danger' ? 'alert' : 'status'}>
        <AlertCircle size={16} strokeWidth={1.5} aria-hidden="true" />
        <p>{message}</p>
        {action}
        {dismiss && <Button variant="ghost" size="sm" icon={X} aria-label={dismissLabel} title={dismissLabel} onClick={dismiss} />}
    </div>
}

export const SkeletonRows = memo(function SkeletonRows({ rows = 8, columns = 6 }: { rows?: number; columns?: number }) {
    return <div className="skeleton" aria-hidden="true">
        {Array.from({ length: rows }, (_, row) => <div className="skeleton-row" key={row}>
            {Array.from({ length: columns }, (_, column) => <span key={column} style={{ width: `${40 + ((row * 7 + column * 13) % 50)}%` }} />)}
        </div>)}
    </div>
})

export function ProgressBar({ label, value, max }: { label: string; value?: number | undefined; max?: number | undefined }) {
    const fraction = value !== undefined && max ? Math.max(0, Math.min(1, value / max)) : undefined
    return <div className={`progress ${fraction === undefined ? 'indeterminate' : ''}`} role="progressbar" aria-label={label}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={fraction === undefined ? undefined : Math.round(fraction * 100)}>
        <span className="progress-fill" style={fraction === undefined ? undefined : { transform: `scaleX(${fraction})` }} />
    </div>
}

/**
 * Top of a screen: an explicit way back (Alt+Left) and, where it helps, one line of context such as the folder
 * being sorted. No stepper: the screen itself says where the user is.
 */
export function TopLine({ back, children }: { back?: { label: string; onClick: () => void } | undefined; children?: ReactNode }) {
    if (!back && !children) return null
    return <div className="top-line">
        {back && <Button variant="ghost" size="sm" icon={ArrowLeft} onClick={back.onClick} keys="Alt+Left">{back.label}</Button>}
        {children && <div className="top-line-context">{children}</div>}
    </div>
}

export function PageHeader({ title, description, back, actions }: {
    title: string; description?: string | undefined; back?: { label: string; onClick: () => void } | undefined; actions?: ReactNode
}) {
    return <header className="page-header">
        <TopLine back={back} />
        <div className="page-title">
            <div>
                <h1>{title}</h1>
                {description && <p className="meta">{description}</p>}
            </div>
            {actions && <div className="page-actions">{actions}</div>}
        </div>
    </header>
}

/** Moves focus into a surface when it opens and gives it back to the opener when it closes. */
export function useFocusReturn(active: boolean, container: React.RefObject<HTMLElement | null>) {
    useEffect(() => {
        if (!active) return
        const opener = document.activeElement as HTMLElement | null
        const node = container.current
        const first = node?.querySelector<HTMLElement>('[data-autofocus], input, select, button:not([disabled])')
        first?.focus({ preventScroll: true })
        return () => { if (opener?.isConnected) opener.focus({ preventScroll: true }) }
    }, [active, container])
}

export function useEscape(active: boolean, close: () => void) {
    const latest = useRef(close)
    latest.current = close
    useEffect(() => {
        if (!active) return
        const handler = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return
            event.preventDefault()
            latest.current()
        }
        document.addEventListener('keydown', handler)
        return () => document.removeEventListener('keydown', handler)
    }, [active])
}
