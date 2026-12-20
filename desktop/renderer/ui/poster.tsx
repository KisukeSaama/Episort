import { memo, useEffect, useRef, useState } from 'react'
import { Clapperboard, ImageOff, Tv } from 'lucide-react'
import { posterBox, posterSources, previewPlacement } from '../model/posters.ts'
import type { PosterSize } from '../model/posters.ts'

/**
 * A TMDB poster in a fixed 2:3 box, so nothing moves when it loads. The browser takes, from `srcSet`, the smallest TMDB
 * width that is sharp at the screen's density. Without a poster (or when it fails to load) the box stays neutral with
 * the kind's icon: no invented artwork. `preview` shows a larger copy beside the list when the poster is hovered.
 */
export const Poster = memo(function Poster({ src, kind, size = 'md', className = '', fillWidth, preview = false }: {
    src: string | null | undefined; kind: 'series' | 'movie' | 'unknown' | 'extra'; size?: PosterSize; className?: string
    /** CSS width of a `fill` box, for the browser's choice of image. */
    fillWidth?: number
    preview?: boolean
}) {
    const [failed, setFailed] = useState(false)
    const Icon = kind === 'movie' ? Clapperboard : Tv
    const sources = src && !failed ? posterSources(src, size, fillWidth) : null
    const hover = preview && sources ? previewHandlers(src!) : {}
    return <span className={`poster ${size} ${className}`} aria-hidden="true" {...hover}>
        {sources ? <img src={sources.src} srcSet={sources.srcSet || undefined} sizes={sources.sizes || undefined} alt="" loading="lazy" decoding="async"
            draggable={false} onError={() => setFailed(true)} />
            : <Icon size={size === 'xs' ? 14 : size === 'xl' ? 24 : 18} strokeWidth={1.5} />}
    </span>
})

/** A TMDB episode still in a fixed 16:9 box; without one, the box stays neutral with an icon. */
export const Still = memo(function Still({ src, className = '' }: { src: string | null | undefined; className?: string }) {
    const [failed, setFailed] = useState(false)
    return <span className={`still ${className}`} aria-hidden="true">
        {src && !failed ? <img src={src} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(true)} />
            : <ImageOff size={16} strokeWidth={1.5} />}
    </span>
})

// The preview: one element for the whole window, moved from line to line. It is decorative (the line names the title),
// so it stays out of the accessibility tree and is never announced.

const delay = 350
let element: HTMLElement | null = null
let image: HTMLImageElement | null = null
let timer = 0
let shownFor: Element | null = null

function previewElement(): { box: HTMLElement; img: HTMLImageElement } {
    if (!element || !image) {
        element = document.createElement('div')
        element.className = 'poster-preview'
        element.setAttribute('aria-hidden', 'true')
        image = document.createElement('img')
        image.alt = ''
        image.decoding = 'async'
        image.draggable = false
        element.append(image)
        document.body.append(element)
        // The line moves under a still preview: hide it rather than point at the wrong title.
        addEventListener('scroll', hidePosterPreview, { capture: true, passive: true })
        addEventListener('resize', hidePosterPreview, { passive: true })
        addEventListener('keydown', event => {
            if (event.key === 'Escape' && shownFor) { event.preventDefault(); event.stopPropagation(); hidePosterPreview() }
        }, { capture: true })
    }
    return { box: element, img: image }
}

function place(anchor: Element, src: string) {
    const { box, img } = previewElement()
    const sources = posterSources(src, 'preview')
    if (img.dataset.src !== src) {
        img.dataset.src = src
        img.sizes = sources.sizes
        img.srcset = sources.srcSet
        img.src = sources.src
    }
    // The list frame is what the preview stays clear of; a line on its own is its own frame.
    const line = (anchor.closest('[data-preview-line]') ?? anchor).getBoundingClientRect()
    const frame = (anchor.closest('[data-preview-frame]') ?? anchor).getBoundingClientRect()
    const width = posterBox.preview
    const gap = 12
    const at = previewPlacement(line, frame, { width: innerWidth, height: innerHeight }, { width, height: width * 1.5 }, gap)
    box.style.transform = `translate(${Math.round(at.left)}px, ${Math.round(at.top)}px)`
    box.classList.add('shown')
    shownFor = anchor
}

export function hidePosterPreview() {
    clearTimeout(timer)
    shownFor = null
    element?.classList.remove('shown')
}

/** Shows the preview after a short rest, or at once when another preview is already up (moving down a list). */
function schedule(anchor: Element, src: string) {
    clearTimeout(timer)
    if (shownFor) { place(anchor, src); return }
    timer = window.setTimeout(() => { if (anchor.isConnected) place(anchor, src) }, delay)
}

function leave(anchor: Element) {
    clearTimeout(timer)
    // Leaving for another poster switches without a flash; otherwise the preview goes.
    timer = window.setTimeout(() => { if (shownFor === anchor || !shownFor) hidePosterPreview() }, 60)
}

function previewHandlers(src: string) {
    return {
        onPointerEnter: (event: React.PointerEvent<HTMLElement>) => { if (event.pointerType === 'mouse') schedule(event.currentTarget, src) },
        onPointerLeave: (event: React.PointerEvent<HTMLElement>) => leave(event.currentTarget),
    }
}

/**
 * Keyboard focus on a line shows the preview of its poster, as hovering the poster does. Put the returned handlers on
 * the focusable element of the line; its poster is found inside the closest `[data-preview-line]`.
 */
export function usePreviewFocus(src: string | null | undefined) {
    const anchor = useRef<Element | null>(null)
    useEffect(() => () => { if (shownFor && shownFor === anchor.current) hidePosterPreview() }, [])
    if (!src) return {}
    return {
        onFocus: (event: React.FocusEvent<HTMLElement>) => {
            if (!event.currentTarget.matches(':focus-visible')) return
            const poster = event.currentTarget.closest('[data-preview-line]')?.querySelector('.poster') ?? event.currentTarget
            anchor.current = poster
            schedule(poster, src)
        },
        onBlur: (event: React.FocusEvent<HTMLElement>) => leave(anchor.current ?? event.currentTarget),
    }
}
