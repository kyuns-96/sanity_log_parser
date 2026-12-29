/**
 * When a click shortens the page near its end, the browser scrolls up to fit and everything under the pointer jumps.
 * Keep the page tall enough for the current scroll position until the reader scrolls away from it.
 */
export function holdScrollPosition(root: HTMLElement) {
  const { body, documentElement } = document
  const viewBottom = () => Math.ceil(window.scrollY + documentElement.clientHeight)
  const hold = () => { body.style.minHeight = window.scrollY > 0 ? `${viewBottom()}px` : '' }
  const release = () => {
    const held = parseInt(body.style.minHeight, 10)
    if (!held) return
    if (window.scrollY <= 0) body.style.minHeight = ''
    else if (viewBottom() < held) body.style.minHeight = `${viewBottom()}px`
  }
  window.addEventListener('pointerdown', hold, true)
  window.addEventListener('keydown', hold, true)
  window.addEventListener('scroll', release, { passive: true })
  // A different, shorter screen took over: let the browser bring it into view.
  new ResizeObserver(() => {
    if (body.style.minHeight && root.getBoundingClientRect().bottom < documentElement.clientHeight * 0.4) body.style.minHeight = ''
  }).observe(root)
}
