import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { remarkMentionChips } from './mentions.js'

const overflowCallbacks = new WeakMap()
const fontCallbacks = new Set()
let sharedResizeObserver = null
let sharedResizeObserverCtor = null

function getSharedResizeObserver() {
  if (typeof ResizeObserver !== 'function') return null
  if (!sharedResizeObserver || sharedResizeObserverCtor !== ResizeObserver) {
    sharedResizeObserverCtor = ResizeObserver
    sharedResizeObserver = new ResizeObserver(entries => {
      for (const entry of entries) overflowCallbacks.get(entry.target)?.()
    })
  }
  return sharedResizeObserver
}

function handleFontsLoaded() {
  for (const measure of fontCallbacks) measure()
}

function addFontListener(measure) {
  if (typeof document === 'undefined' || !document.fonts?.addEventListener) return
  if (fontCallbacks.size === 0) document.fonts.addEventListener('loadingdone', handleFontsLoaded)
  fontCallbacks.add(measure)
}

function removeFontListener(measure) {
  fontCallbacks.delete(measure)
  if (fontCallbacks.size === 0 && typeof document !== 'undefined' && document.fonts?.removeEventListener) {
    document.fonts.removeEventListener('loadingdone', handleFontsLoaded)
  }
}

function ScrollableMarkdown({ as: Element, label, children, ...props }) {
  const ref = useRef(null)
  const observedChildRef = useRef(null)
  const mountedRef = useRef(false)
  const [overflow, setOverflow] = useState(false)
  const measureRef = useRef(null)
  if (!measureRef.current) {
    measureRef.current = () => {
      const element = ref.current
      if (element) setOverflow(element.scrollWidth > element.clientWidth)
    }
  }
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = measureRef.current
    const observer = getSharedResizeObserver()
    if (observer) {
      overflowCallbacks.set(element, measure)
      observer.observe(element)
      const child = element.firstElementChild
      if (child) {
        observedChildRef.current = child
        overflowCallbacks.set(child, measure)
        observer.observe(child)
      }
    }
    addFontListener(measure)
    measure()
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (observer) {
        observer.unobserve(element)
        overflowCallbacks.delete(element)
        if (observedChildRef.current) {
          observer.unobserve(observedChildRef.current)
          overflowCallbacks.delete(observedChildRef.current)
          observedChildRef.current = null
        }
      }
      removeFontListener(measure)
    }
  }, [])
  useLayoutEffect(() => {
    if (!mountedRef.current) return
    const element = ref.current
    if (!element) return
    const child = element.firstElementChild
    if (child !== observedChildRef.current) {
      const observer = getSharedResizeObserver()
      if (observer) {
        if (observedChildRef.current) {
          observer.unobserve(observedChildRef.current)
          overflowCallbacks.delete(observedChildRef.current)
        }
        if (child) {
          overflowCallbacks.set(child, measureRef.current)
          observer.observe(child)
        }
      }
      observedChildRef.current = child
    }
    measureRef.current()
  }, [children])
  const scrollWithArrows = event => {
    if (!overflow || event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    event.currentTarget.scrollBy({ left: event.key === 'ArrowLeft' ? -40 : 40 })
  }
  return <Element {...props} ref={ref} tabIndex={overflow ? 0 : undefined}
    role={overflow ? 'region' : undefined} aria-label={overflow ? label : undefined} onKeyDown={scrollWithArrows}>
    {children}
  </Element>
}

const components = {
  img: ({ alt }) => <span>{alt || 'Image omitted'}</span>,
  p: ({ node, ...props }) => <p dir="auto" {...props} />,
  // A scroll wrapper keeps wide tables inside the panel without display:block,
  // which would drop table semantics in WebKit.
  table: ({ node, ...props }) => <ScrollableMarkdown as="div" className="md-table" label="Table">
    <table {...props} />
  </ScrollableMarkdown>,
  pre: ({ node, ...props }) => <ScrollableMarkdown as="pre" label="Code block" {...props} />,
}

function markTodoTail() {
  return tree => {
    let paragraph = tree.children.findLast(node => node.type === 'element')
    if (paragraph?.tagName !== 'p') {
      paragraph = { type: 'element', tagName: 'p', properties: {}, children: [] }
      tree.children.push(paragraph)
    }
    paragraph.data = { ...paragraph.data, todoTail: true }
  }
}

const EMPTY_PLUGINS = []
const DEFAULT_REMARK_PLUGINS = [remarkGfm]
const TODO_REHYPE_PLUGINS = [markTodoTail]

const ActorMarkdown = memo(function ActorMarkdown({ children, extraPlugins = EMPTY_PLUGINS, deliveredMentions = null, labelFor, assigneeHandle }) {
  const renderers = useMemo(() => labelFor ? {
    ...components,
    p: ({ node, children, ...props }) => <p dir="auto" {...props}>
      {node.children.length > 0 && node.children.every(child => child.type === 'text')
        ? <label className="task-todo-caption" htmlFor={labelFor}>{children}</label>
        : children}
      {node.data?.todoTail && <>{' '}<bdi className="task-todo-assignee">@{assigneeHandle}</bdi></>}
    </p>,
  } : components, [labelFor, assigneeHandle])
  const remarkPlugins = useMemo(() => {
    const hasMentions = Boolean(deliveredMentions && deliveredMentions.size > 0)
    const hasExtra = extraPlugins.length > 0
    if (!hasMentions && !hasExtra) return DEFAULT_REMARK_PLUGINS
    return [
      remarkGfm,
      ...(hasMentions ? [remarkMentionChips(deliveredMentions)] : []),
      ...extraPlugins,
    ]
  }, [deliveredMentions, extraPlugins])
  return (
    <Markdown remarkPlugins={remarkPlugins}
      rehypePlugins={assigneeHandle ? TODO_REHYPE_PLUGINS : undefined} components={renderers}>
      {children}
    </Markdown>
  )
})

export default ActorMarkdown
