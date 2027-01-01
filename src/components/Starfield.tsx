import { useEffect, useRef } from 'react'
import { useLocation } from 'react-router-dom'
import catalogUrl from '../assets/bright-stars.bin?url'
import { createSky, type Sky } from './sky'

/**
 * Starfield — flying through space.
 *
 * Nearby stars stream toward the camera in front of the real night sky. The
 * ship cruises at a base speed; scrolling throttles the engines, accelerating
 * the field and stretching stars into light-streaks. Static render under
 * prefers-reduced-motion. The drawing itself lives in sky.ts.
 */

const BASE_SPEED = 0.000012 // laps of the field per ms — slow cruise (~80s per star)
const MAX_BOOST = 30 // scroll throttle multiplier cap

let catalog: Promise<ArrayBuffer> | undefined

export default function Starfield() {
  const ref = useRef<HTMLCanvasElement>(null)

  // Jumps aren't flying. Route changes teleport to the top (ScrollToTop),
  // and a reload restores the saved position — often in several steps as
  // the page lays out — so scroll only throttles the engines once the user
  // has actually driven: the next wheel, touch, key, or click re-arms it.
  const teleported = useRef(true)
  const { pathname } = useLocation()
  useEffect(() => {
    teleported.current = true
  }, [pathname])

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return

    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let sky: Sky | null = null
    let raf = 0
    let last = 0
    let disposed = false
    let build = 0 // which init() is current; a lost context abandons the one in flight

    // Engine state
    let time = 0
    let travel = 0
    let boost = 0
    let scrollVel = 0
    let lastScrollY = window.scrollY

    const draw = () =>
      sky?.render(time, travel, BASE_SPEED * (1 + boost), 1 - Math.exp(-boost / 10))

    const frame = (t: number) => {
      const dt = Math.min(t - last || 16.7, 50)
      last = t
      time += dt

      // Throttle: scroll velocity decays, boosting flight speed while it lasts.
      // The engines spool toward it rather than snapping.
      scrollVel *= Math.pow(0.93, dt / 16.7)
      const target = Math.min(scrollVel * 0.045, MAX_BOOST)
      boost += (target - boost) * (1 - Math.exp(-dt / 90))
      travel += BASE_SPEED * (1 + boost) * dt

      draw()
      raf = requestAnimationFrame(frame)
    }

    const stop = () => {
      cancelAnimationFrame(raf)
      raf = 0
    }

    const start = () => {
      if (raf || !sky || document.hidden) return
      if (reduced) return draw()
      last = 0
      raf = requestAnimationFrame(frame)
    }

    const init = async () => {
      const attempt = ++build
      catalog ??= fetch(catalogUrl).then((r) => r.arrayBuffer())
      const [next, data] = await Promise.all([
        createSky(canvas),
        catalog.catch(() => {
          catalog = undefined // offline: the rest of the sky still draws
        }),
      ])
      if (!next || disposed || attempt !== build) return
      if (data) next.addCatalog(data)
      next.resize() // the window may have changed while the stars loaded
      sky = next
      draw()
      start()
      // Fade in only once the whole sky is drawn, so nothing pops in later
      requestAnimationFrame(() => canvas.classList.add('starfield--ready'))
    }

    const onResize = () => {
      if (sky?.resize()) draw() // resizing clears the canvas; repaint before the next frame
    }

    const onScroll = () => {
      const y = window.scrollY
      if (!teleported.current) {
        scrollVel = Math.min(scrollVel + Math.abs(y - lastScrollY) * 0.5, 600)
      }
      lastScrollY = y
    }

    const onInput = () => {
      teleported.current = false
    }

    const onVisibility = () => {
      stop()
      scrollVel = 0
      start()
    }

    const onLost = (e: Event) => {
      e.preventDefault() // ask the browser to restore it
      stop()
      build++
      sky = null
    }

    init()

    canvas.addEventListener('webglcontextlost', onLost)
    canvas.addEventListener('webglcontextrestored', init)
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('wheel', onInput, { passive: true })
    window.addEventListener('touchstart', onInput, { passive: true })
    window.addEventListener('keydown', onInput)
    window.addEventListener('mousedown', onInput)
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      disposed = true
      stop()
      canvas.removeEventListener('webglcontextlost', onLost)
      canvas.removeEventListener('webglcontextrestored', init)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('wheel', onInput)
      window.removeEventListener('touchstart', onInput)
      window.removeEventListener('keydown', onInput)
      window.removeEventListener('mousedown', onInput)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  return <canvas ref={ref} className="starfield" aria-hidden="true" />
}
