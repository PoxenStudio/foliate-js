const pdfjsPath = path => `/vendor/pdfjs/${path}`
// The worker fetches decoder data itself and resolves a relative URL against its
// own script, which is a blob: URL when Readest wraps the worker; the JBIG2/CCITT
// decoder then fails to load and every scanned page renders blank.
const pdfjsURL = path => new URL(pdfjsPath(path), location.href).href

// Promise.withResolvers is missing on older WebViews; pdf.js needs it in both
// the main thread and its worker.
const WITH_RESOLVERS_POLYFILL = `Promise.withResolvers ??= function () {
    let resolve, reject
    const promise = new Promise((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
}
`
const needsWorkerShim = typeof Promise.withResolvers !== 'function'
eval(WITH_RESOLVERS_POLYFILL)

let pdfjsLib
let pdfjsLibPromise
const loadPDFJS = async () => {
    if (!pdfjsLibPromise) {
        pdfjsLibPromise = import('@pdfjs/pdf.min.mjs').then(() => {
            pdfjsLib = globalThis.pdfjsLib
            const workerSrc = pdfjsLib.GlobalWorkerOptions.workerSrc
            if (!workerSrc || workerSrc === './pdf.worker.mjs') {
                const workerUrl = new URL(pdfjsPath('pdf.worker.min.mjs'), location.href).href
                if (!needsWorkerShim) {
                    pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl
                } else {
                    const blob = new Blob([`${WITH_RESOLVERS_POLYFILL}await import(${JSON.stringify(workerUrl)})`],
                        { type: 'text/javascript' })
                    pdfjsLib.GlobalWorkerOptions.workerPort = new Worker(URL.createObjectURL(blob), { type: 'module' })
                }
            }
            return pdfjsLib
        })
    }
    return pdfjsLibPromise
}

const DC_NS = 'http://purl.org/dc/elements/1.1/'
const RDF_NS = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#'
const CALIBRE_NS = 'http://calibre-ebook.com/xmp-namespace'
const CALIBRE_SI_NS = 'http://calibre-ebook.com/xmp-namespace-series-index'

/** @typedef {string | number[] | Uint8Array | null | undefined} PDFMetadataValue */
/** @typedef {Record<string, PDFMetadataValue>} PDFInfo */

// PDF 32000-1, Table D.2. This mirrors pdf.js's stringToPDFString so Info
// dictionary values read natively have the same Unicode representation as
// values returned by PDFDocumentProxy.getMetadata().
const PDF_STRING_TRANSLATE_TABLE = [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0x2d8, 0x2c7, 0x2c6, 0x2d9, 0x2dd, 0x2db, 0x2da, 0x2dc,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x2022, 0x2020, 0x2021, 0x2026, 0x2014, 0x2013, 0x192, 0x2044,
    0x2039, 0x203a, 0x2212, 0x2030, 0x201e, 0x201c, 0x201d, 0x2018,
    0x2019, 0x201a, 0x2122, 0xfb01, 0xfb02, 0x141, 0x152, 0x160,
    0x178, 0x17d, 0x131, 0x142, 0x153, 0x161, 0x17e, 0, 0x20ac,
]

/** @param {number[] | Uint8Array} value */
const toUint8Array = value => value instanceof Uint8Array ? value : new Uint8Array(value)

const removeEscapeSequences = value => {
    let result = ''
    let escaping = false
    for (const char of value) {
        if (char.charCodeAt(0) === 0x1b) {
            escaping = !escaping
        } else if (!escaping) {
            result += char
        }
    }
    return result
}

/** @param {PDFMetadataValue} value */
export const decodePDFString = value => {
    if (value == null || typeof value === 'string') return value
    let bytes = toUint8Array(value)
    let encoding
    if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be'
    else if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le'
    else if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) encoding = 'utf-8'
    if (encoding) {
        if (encoding.startsWith('utf-16') && bytes.length % 2 === 1) bytes = bytes.slice(0, -1)
        try {
            return removeEscapeSequences(new TextDecoder(encoding, { fatal: true }).decode(bytes))
        } catch {
            // Match pdf.js: fall through to PDFDocEncoding when BOM decoding fails.
        }
    }
    const chars = []
    for (let i = 0; i < bytes.length; i++) {
        const byte = bytes[i]
        if (byte === 0x1b) {
            while (++i < bytes.length && bytes[i] !== 0x1b) {
                // Skip the escape sequence.
            }
            continue
        }
        const code = PDF_STRING_TRANSLATE_TABLE[byte]
        chars.push(String.fromCharCode(code || byte))
    }
    return chars.join('')
}

/** @param {PDFMetadataValue} value */
const decodeXMP = value => {
    if (!value) return null
    const raw = typeof value === 'string'
        ? value
        : new TextDecoder('utf-8').decode(toUint8Array(value))
    return raw.replace(/^[^<]+/, '').replaceAll(/>\\376\\377([^<]+)/g, (all, codes) => {
        const bytes = codes.replaceAll(/\\([0-3])([0-7])([0-7])/g,
            (code, d1, d2, d3) => String.fromCharCode(d1 * 64 + d2 * 8 + d3))
            .replaceAll(/&(amp|apos|gt|lt|quot);/g, (str, name) => ({
                amp: '&', apos: "'", gt: '>', lt: '<', quot: '"',
            })[name])
        const chars = ['>']
        for (let i = 0; i < bytes.length; i += 2) {
            const code = bytes.charCodeAt(i) * 256 + bytes.charCodeAt(i + 1)
            chars.push(code >= 32 && code < 127 && code !== 60 && code !== 62 && code !== 38
                ? String.fromCharCode(code)
                : `&#x${(0x10000 + code).toString(16).substring(1)};`)
        }
        return chars.join('')
    })
}

const parseXMP = raw => {
    if (!raw) return { doc: null, values: new Map() }
    let doc
    try {
        doc = new DOMParser().parseFromString(raw, 'application/xml')
    } catch {
        return { doc: null, values: new Map() }
    }
    if (doc.getElementsByTagName('parsererror').length) {
        return { doc: null, values: new Map() }
    }
    const values = new Map()
    for (const description of doc.getElementsByTagNameNS(RDF_NS, 'Description')) {
        for (const entry of description.children) {
            if (entry.namespaceURI !== DC_NS) continue
            const name = `dc:${entry.localName.toLowerCase()}`
            if (name === 'dc:creator' || name === 'dc:subject') {
                const container = entry.firstElementChild
                const items = container
                    ? Array.from(container.children)
                        .filter(item => item.namespaceURI === RDF_NS && item.localName === 'li')
                        .map(item => item.textContent.trim())
                    : []
                values.set(name, items)
            } else {
                values.set(name, entry.textContent.trim())
            }
        }
    }
    return { doc, values }
}

const getInfo = (info, name) =>
    decodePDFString(info?.[name] ?? info?.[name.toLowerCase()]) ?? undefined

const getCalibreSeries = doc => {
    const series = doc?.getElementsByTagNameNS(CALIBRE_NS, 'series').item(0)
    const name = series?.getElementsByTagNameNS(RDF_NS, 'value').item(0)?.textContent?.trim()
    if (!name) return null
    const position = series.getElementsByTagNameNS(CALIBRE_SI_NS, 'series_index')
        .item(0)?.textContent?.trim()
    return position ? { name, position } : { name }
}

/**
 * Normalize PDF Info/XMP into the metadata shape used by the full reader.
 * @param {{ info?: PDFInfo, xmp?: PDFMetadataValue }} [input]
 */
export const parsePDFMetadata = ({ info = {}, xmp = null } = {}) => {
    const raw = decodeXMP(xmp)
    const { doc, values } = parseXMP(raw)
    const metadata = {
        title: values.get('dc:title') ?? getInfo(info, 'Title'),
        author: values.get('dc:creator') ?? getInfo(info, 'Author'),
        contributor: values.get('dc:contributor'),
        description: values.get('dc:description') ?? getInfo(info, 'Subject'),
        language: values.get('dc:language'),
        publisher: values.get('dc:publisher'),
        subject: values.get('dc:subject'),
        identifier: values.get('dc:identifier'),
        source: values.get('dc:source'),
        rights: values.get('dc:rights'),
    }
    const series = getCalibreSeries(doc)
    if (series) metadata.belongsTo = { series }
    return metadata
}

const fetchText = async url => await (await fetch(url)).text()

// The OS accessibility "font size" setting scales every piece of WebView-rendered
// text (including this transparent selection/highlight text layer) but leaves the
// page's canvas bitmap untouched. Only the glyph *size* (a font-size) is scaled;
// the text layer's positions are percentages of the `--total-scale-factor`-sized
// container and are not. Left uncorrected the glyphs render `fontScale`x larger
// than the ones baked into the canvas, so selection and highlight rectangles
// overshoot the text into the blank margins and sit too low (readest #4480).
// Measure the scale here so render() can divide it back out of the glyph-size
// lever only. offsetHeight of a 100px/line-height-1 box reflects the OS font
// scaling but not devicePixelRatio or CSS transforms, so it isolates it.
const getFontScale = doc => {
    const probe = doc.createElement('div')
    probe.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden;'
        + 'font-size:100px;line-height:1;text-size-adjust:none;-webkit-text-size-adjust:none'
    probe.textContent = 'x'
    doc.body.append(probe)
    const fontScale = probe.offsetHeight / 100
    probe.remove()
    return fontScale > 0 ? fontScale : 1
}

let textLayerBuilderCSS = null
let annotationLayerBuilderCSS = null

// Track active render tasks per iframe document to cancel superseded renders
const activeRenderTasks = new WeakMap()
// Generation counter per document to detect stale renders after async gaps
const renderGenerations = new WeakMap()
// What each document was last rendered for, so an identical re-render can be
// skipped instead of rebuilding the text layer (see `render`)
const renderedFor = new WeakMap()
// Pages with an in-flight `render()`, counted since one page can render twice
// at once. Eviction must not `cleanup()` these or their canvas is cancelled.
const renderingPages = new WeakMap()
const startRendering = page => renderingPages.set(page, (renderingPages.get(page) || 0) + 1)
const finishRendering = page => {
    const count = renderingPages.get(page) || 0
    if (count > 1) renderingPages.set(page, count - 1)
    else renderingPages.delete(page)
}
const isRendering = page => renderingPages.has(page)

// Set up panning and selection event handlers once per iframe document
export const setupPanningEvents = (doc) => {
    if (doc._readestEventsInitialized) return
    doc._readestEventsInitialized = true

    const container = doc.querySelector('.textLayer')
    if (!container) return

    let isPanning = false
    let startX = 0
    let startY = 0
    let scrollLeft = 0
    let scrollTop = 0
    let scrollParent = null
    let isPointerSelecting = false

    const findScrollableParent = (element) => {
        let current = element
        while (current) {
            if (current !== document.body && current.nodeType === 1) {
                const style = window.getComputedStyle(current)
                const overflow = style.overflow + style.overflowY + style.overflowX
                if (/(auto|scroll)/.test(overflow)) {
                    if (current.scrollHeight > current.clientHeight ||
                        current.scrollWidth > current.clientWidth) {
                        return current
                    }
                }
            }
            if (current.parentElement) {
                current = current.parentElement
            } else if (current.parentNode && current.parentNode.host) {
                current = current.parentNode.host
            } else {
                break
            }
        }
        return window
    }

    container.onpointerdown = (e) => {
        const selection = doc.getSelection()
        const hasTextSelection = selection && selection.toString().length > 0

        const elementUnderCursor = doc.elementFromPoint(e.clientX, e.clientY)
        const hasTextUnderneath = elementUnderCursor &&
                             (elementUnderCursor.tagName === 'SPAN' || elementUnderCursor.tagName === 'P') &&
                             elementUnderCursor.textContent.trim().length > 0

        if (!hasTextUnderneath && !hasTextSelection) {
            isPanning = true
            startX = e.screenX
            startY = e.screenY

            const iframe = doc.defaultView?.frameElement
            if (iframe) {
                scrollParent = findScrollableParent(iframe)
                if (scrollParent === window) {
                    scrollLeft = window.scrollX || window.pageXOffset
                    scrollTop = window.scrollY || window.pageYOffset
                } else {
                    scrollLeft = scrollParent.scrollLeft
                    scrollTop = scrollParent.scrollTop
                }
                container.style.cursor = 'grabbing'
            }
        } else {
            isPointerSelecting = true
            container.classList.add('selecting')
        }
    }

    container.onpointermove = (e) => {
        if (isPanning && scrollParent) {
            e.preventDefault()

            const dx = e.screenX - startX
            const dy = e.screenY - startY
            // Panning a zoomed page is a script write, not native scrolling, so
            // `touch-action` cannot constrain it. The renderer mirrors the
            // horizontal pan lock onto this document's root element (#5976);
            // read it back so a drag that is only slightly diagonal can't shift
            // the page sideways again.
            const lockX = doc.documentElement.style.touchAction === 'pan-y'

            if (scrollParent === window) {
                window.scrollTo(lockX ? window.scrollX : scrollLeft - dx, scrollTop - dy)
            } else {
                if (!lockX) scrollParent.scrollLeft = scrollLeft - dx
                scrollParent.scrollTop = scrollTop - dy
            }
        }
    }

    // A selection point in a gap between text spans hit-tests the bare text
    // layer and snaps to the end of the page. `selecting` spreads
    // `.endOfContent` over the gaps, and it is moved right next to the end of
    // the selection that is moving, so a point on it holds the selection where
    // it is (pdf.js's text_layer_builder does the same). Keep this for as long
    // as there is a selection, not just while a pointer is down on the layer:
    // Android drags its native selection handles without sending any pointer
    // event to the page, and Chromium 148+ only spares mouse drags the jump.
    let prevRange = null
    const syncSelecting = () => {
        const selection = doc.getSelection()
        const active = isPointerSelecting || (!!selection && !selection.isCollapsed)
        container.classList.toggle('selecting', active)
        const end = container.querySelector('.endOfContent')
        if (!end) return
        if (!active || !selection?.rangeCount) {
            prevRange = null
            end.style.userSelect = ''
            if (container.lastChild !== end) container.append(end)
            return
        }
        const range = selection.getRangeAt(0)
        const modifyStart = prevRange
            && (range.compareBoundaryPoints(Range.END_TO_END, prevRange) === 0
                || range.compareBoundaryPoints(Range.START_TO_END, prevRange) === 0)
        let anchor = modifyStart ? range.startContainer : range.endContainer
        if (anchor.nodeType === Node.TEXT_NODE) anchor = anchor.parentNode
        // An end at the very start of a node belongs to the text before it.
        if (!modifyStart && range.endOffset === 0) {
            do {
                while (anchor && anchor !== container && !anchor.previousSibling)
                    anchor = anchor.parentNode
                anchor = anchor === container ? null : anchor?.previousSibling
            } while (anchor && !anchor.childNodes.length)
        }
        if (!anchor || anchor === end || anchor === container || !container.contains(anchor)) return
        prevRange = range.cloneRange()
        end.setAttribute('cfi-inert', '')
        end.style.userSelect = 'text'
        // Moving it is a DOM mutation of its own; skip one that changes nothing.
        if (modifyStart ? end.nextSibling === anchor : end.previousSibling === anchor) return
        anchor.parentNode.insertBefore(end, modifyStart ? anchor : anchor.nextSibling)
    }
    doc.addEventListener('selectionchange', syncSelecting)

    container.onpointerup = () => {
        if (isPanning) {
            isPanning = false
            scrollParent = null
            container.style.cursor = 'grab'
        } else {
            isPointerSelecting = false
            syncSelecting()
        }
    }

    container.onpointerleave = () => {
        if (isPanning) {
            isPanning = false
            scrollParent = null
            container.style.cursor = 'grab'
        }
    }

    doc.addEventListener('selectionchange', () => {
        const selection = doc.getSelection()
        if (selection && selection.toString().length > 0) {
            container.style.cursor = 'text'
        } else if (!isPanning) {
            container.style.cursor = 'grab'
        }
    })

    container.style.cursor = 'grab'
}

// iOS kills the WKWebView content process when it exceeds a per-process memory
// high-water limit (~2 GB). A device crash log for readest #5118 shows the
// foreground WebContent process reaching 2.1 GB while paging a PDF, right before
// the reader "closed". Both a page's canvas bitmap and its WebKit backing layer
// are allocated at the render scale, so their memory grows with the SQUARE of the
// device pixel ratio. Phones report dpr 3, which is the tipping factor.
// Rendering at 2x instead of 3x is still retina-sharp but uses ~2.25x less memory
// per page (the crisp, selectable text layer is a separate DOM layer, unaffected).
const MAX_RENDER_DPR = 2
// Hard ceiling on a single page's bitmap area (~3.1 Mpx ≈ 12.6 MB) so a large
// tablet page can't blow the budget even after the dpr clamp.
const MAX_CANVAS_PIXELS = 2048 * 1536
// Ceiling on a decoded image (4 bytes per pixel), a few times the page budget so
// zooming still has detail. Scanned scores carry 1-bit ~9000x12000 px pages that
// pdf.js would otherwise decode to ~430 MB bitmaps; iOS holds those in the WebKit
// GPU process, which jetsam kills past ~300 MB until WebKit gives up on the page
// and the reader reloads (readest #6521). pdf.js downscales anything larger, and
// Readest's worker hook does so without the full-size intermediate bitmap.
const MAX_IMAGE_BYTES = 4 * MAX_CANVAS_PIXELS * 4

// Only mobile WebViews get that budget. Desktop browsers have no per-process
// memory ceiling, and a page fitted to a desktop window is several times the
// budget on its own, so clamping there bought nothing and cost sharpness: the
// raster ended up coarser than the screen, the browser upscaled it into the CSS
// box, and PDF text looked blurry (readest #5251). iPadOS reports a desktop
// ("Macintosh") user agent, so touch points are what give a tablet away.
const isMobileWebView = () => {
    const ua = navigator.userAgent
    return /Android|iPhone|iPad|iPod/i.test(ua)
        || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)
}

// The device pixel ratio to rasterise this page at: the real dpr on desktop, or
// on mobile the dpr clamped by both MAX_RENDER_DPR and the per-canvas pixel
// budget. Never below 1 (CSS resolution).
const getRenderDpr = (page, zoom) => {
    let dpr = devicePixelRatio || 1
    if (isMobileWebView()) {
        dpr = Math.min(dpr, MAX_RENDER_DPR)
        const { width, height } = page.getViewport({ scale: zoom || 1 })
        const area = width * height * dpr * dpr
        if (area > MAX_CANVAS_PIXELS) dpr *= Math.sqrt(MAX_CANVAS_PIXELS / area)
    }
    return Math.max(1, dpr)
}

// Rec. 709 luma weights
const LUMA = [0.2126, 0.7152, 0.0722]

const parseHexColor = color => {
    const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(color ?? '')?.[1]
    if (!hex) return null
    const full = hex.length === 3 ? [...hex].map(c => c + c).join('') : hex
    return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16) / 255)
}

// pdf.js's own `pageColors` filter decodes the page to linear light and then
// posterizes it into six flat tones, which crushes photos and shading
// (readest #6548). Instead, map each pixel's luma linearly onto the
// foreground -> background ramp and keep its chroma (its offset from gray):
// text and paper take the theme, shading stays smooth, and a blue link stays
// blue. Both steps are linear in RGB, so the mapping is one feColorMatrix.
export const getPageColorMatrix = ({ foreground, background } = {}) => {
    const fg = parseHexColor(foreground)
    const bg = parseHexColor(background)
    if (!fg || !bg) return null
    if (fg.every(v => v === 0) && bg.every(v => v === 1)) return null
    return [0, 1, 2].flatMap(i => [
        ...LUMA.map((w, j) => (i === j ? 1 : 0) + (bg[i] - fg[i] - 1) * w), 0, fg[i],
    ]).concat([0, 0, 0, 1, 0])
}

const pageColorFilters = new Map()
const getPageColorFilter = matrix => {
    const values = matrix.join(' ')
    let id = pageColorFilters.get(values)
    if (!id) {
        // The filter has to live in the document the canvas is created in.
        id = `foliate-pdf-page-colors-${pageColorFilters.size}`
        const div = document.createElement('div')
        div.style.cssText = 'position:absolute;width:0;height:0;visibility:hidden;contain:strict'
        div.innerHTML = `<svg width="0" height="0"><filter id="${id}"
            color-interpolation-filters="sRGB"><feColorMatrix type="matrix"
            values="${values}"/></filter></svg>`
        document.body.append(div)
        pageColorFilters.set(values, id)
    }
    return `url(#${id})`
}

const multiply = ([a, b, c, d, e, f], [a2, b2, c2, d2, e2, f2]) => [
    a * a2 + c * b2, b * a2 + d * b2,
    a * c2 + c * d2, b * c2 + d * d2,
    a * e2 + c * f2 + e, b * e2 + d * f2 + f,
]

const clampUnit = value => value <= 0 ? 0 : value >= 1 ? 1 : value
const clampByte = value => value <= 0 ? 0 : value >= 255 ? 255 : Math.round(value)

const smoothStep = (edge0, edge1, value) => {
    if (edge0 === edge1) return value >= edge1 ? 1 : 0
    const t = clampUnit((value - edge0) / (edge1 - edge0))
    return t * t * (3 - 2 * t)
}

const colorLuminance = color =>
    color ? color[0] * LUMA[0] + color[1] * LUMA[1] + color[2] * LUMA[2] : 0

const SCAN_IMAGE_COVERAGE = 0.75
const SCAN_DOMINANT_COVERAGE = 0.85
const SCAN_TILED_COVERAGE = 0.92
const SCAN_MAX_ASPECT_SKEW = 1.15
const SCAN_MAX_TEXT_OPS = 10
const SCAN_MAX_VECTOR_OPS = 20
const PAGE_COVERAGE_GRID = 32
const MAX_KEPT_IMAGE_COVERAGE = 0.5
const PIXEL_STRIP_ROWS = 256
const THUMBNAIL_MAX_DIM = 128
const PHOTO_ANALYSIS_MAX_DIM = 720
const FEATURE_GRID = 10
const FEATURE_MAX_SAMPLES = 1000

const unitRectFromCtm = ([a, b, c, d, e, f]) => {
    const xs = [e, a + e, c + e, a + c + e]
    const ys = [f, b + f, d + f, b + d + f]
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

export const analyzePageOperatorList = ({ fnArray, argsArray }, baseTransform, pageWidth, pageHeight) => {
    const { OPS } = pdfjsLib ?? globalThis.pdfjsLib
    const imageRects = []
    const stack = []
    const grid = pageWidth > 0 && pageHeight > 0
        ? new Uint8Array(PAGE_COVERAGE_GRID * PAGE_COVERAGE_GRID)
        : null
    let ctm = baseTransform
    let textOps = 0
    let vectorOps = 0
    let imageOps = 0
    let maxImageCoverage = 0
    let maxMaskCoverage = 0
    let dominantRect = null
    let unionCoverage = 0

    const markCoverage = rect => {
        if (!grid) return
        const gx0 = Math.max(0, Math.floor((Math.max(0, rect[0]) / pageWidth) * PAGE_COVERAGE_GRID))
        const gy0 = Math.max(0, Math.floor((Math.max(0, rect[1]) / pageHeight) * PAGE_COVERAGE_GRID))
        const gx1 = Math.min(PAGE_COVERAGE_GRID, Math.ceil((Math.min(pageWidth, rect[2]) / pageWidth) * PAGE_COVERAGE_GRID))
        const gy1 = Math.min(PAGE_COVERAGE_GRID, Math.ceil((Math.min(pageHeight, rect[3]) / pageHeight) * PAGE_COVERAGE_GRID))
        for (let gy = gy0; gy < gy1; gy++) {
            for (let gx = gx0; gx < gx1; gx++) grid[gy * PAGE_COVERAGE_GRID + gx] = 1
        }
    }

    const addRasterRect = (rect, keepImage, isMask = false) => {
        if (keepImage) imageRects.push(rect)
        imageOps++
        const width = Math.max(0, rect[2] - rect[0])
        const height = Math.max(0, rect[3] - rect[1])
        const coverage = pageWidth > 0 && pageHeight > 0
            ? (width * height) / (pageWidth * pageHeight)
            : 0
        if (coverage > maxImageCoverage) {
            maxImageCoverage = coverage
            dominantRect = rect
        }
        if (isMask && coverage > maxMaskCoverage) maxMaskCoverage = coverage
        markCoverage(rect)
    }

    for (let i = 0; i < fnArray.length; i++) {
        const args = argsArray[i]
        const fn = fnArray[i]
        switch (fn) {
            case OPS.save:
            case OPS.beginGroup:
                stack.push(ctm)
                break
            case OPS.restore:
            case OPS.endGroup:
            case OPS.paintFormXObjectEnd:
            case OPS.endAnnotation:
                ctm = stack.pop() ?? ctm
                break
            case OPS.transform:
                ctm = multiply(ctm, args)
                break
            case OPS.paintFormXObjectBegin:
                stack.push(ctm)
                if (args[0]) ctm = multiply(ctm, args[0])
                break
            case OPS.beginAnnotation:
                stack.push(ctm)
                ctm = multiply(multiply(baseTransform, args[2]), args[3])
                break
            case OPS.paintImageXObject:
            case OPS.paintInlineImageXObject:
                addRasterRect(unitRectFromCtm(ctm), true)
                break
            case OPS.paintImageMaskXObject:
                addRasterRect(unitRectFromCtm(ctm), false, true)
                break
            case OPS.paintImageMaskXObjectGroup: {
                const images = Array.isArray(args?.[0]?.transform) ? args : args?.[0]
                for (const image of images ?? []) {
                    if (image?.transform) addRasterRect(unitRectFromCtm(multiply(ctm, image.transform)), false, true)
                }
                break
            }
            case OPS.showText:
            case OPS.showSpacedText:
            case OPS.nextLineShowText:
            case OPS.nextLineSetSpacingShowText:
                textOps++
                break
            case OPS.fill:
            case OPS.eoFill:
            case OPS.stroke:
            case OPS.closeStroke:
            case OPS.fillStroke:
            case OPS.eoFillStroke:
            case OPS.closeFillStroke:
            case OPS.closeEOFillStroke:
            case OPS.constructPath:
            case OPS.shadingFill:
                vectorOps++
                break
        }
    }

    if (grid) {
        let covered = 0
        for (let i = 0; i < grid.length; i++) covered += grid[i]
        unionCoverage = covered / grid.length
    }

    return {
        imageRects,
        textOps,
        vectorOps,
        imageOps,
        maxImageCoverage,
        maxMaskCoverage,
        unionCoverage,
        dominantRect,
        pageWidth,
        pageHeight,
    }
}

export const isScannedPage = analysis => {
    if (!analysis || analysis.imageOps <= 0) return false
    if (analysis.textOps > SCAN_MAX_TEXT_OPS || analysis.vectorOps > SCAN_MAX_VECTOR_OPS) return false
    if (Math.max(analysis.maxImageCoverage, analysis.unionCoverage) < SCAN_IMAGE_COVERAGE) return false
    if (analysis.maxImageCoverage < SCAN_DOMINANT_COVERAGE && analysis.unionCoverage < SCAN_TILED_COVERAGE) return false
    const { dominantRect, pageWidth, pageHeight } = analysis
    if (dominantRect && pageWidth > 0 && pageHeight > 0
        && analysis.maxImageCoverage >= SCAN_IMAGE_COVERAGE) {
        const rectWidth = dominantRect[2] - dominantRect[0]
        const rectHeight = dominantRect[3] - dominantRect[1]
        if (rectWidth > 0 && rectHeight > 0) {
            const skew = (pageWidth / pageHeight) / (rectWidth / rectHeight)
            if (skew > SCAN_MAX_ASPECT_SKEW || 1 / skew > SCAN_MAX_ASPECT_SKEW) return false
        }
    }
    return true
}

export const extractPageFeatures = (data, width, height) => {
    if (!data || width <= 0 || height <= 0) return null
    const pixelCount = width * height
    const stride = Math.max(1, Math.round(data.length / pixelCount))
    const buckets = new Uint32Array(4096)
    const luminanceBuckets = new Uint32Array(64)
    const blockLuminance = new Float64Array(FEATURE_GRID * FEATURE_GRID)
    const blockCounts = new Uint32Array(FEATURE_GRID * FEATURE_GRID)
    let samples = 0
    let transparent = 0
    let highLuminance = 0
    let saturated = 0
    let chromatic = 0
    let luminanceSum = 0
    let luminanceSqSum = 0
    let perSide = 1
    while ((perSide + 1) * (perSide + 1) * FEATURE_GRID * FEATURE_GRID <= FEATURE_MAX_SAMPLES) perSide++
    const blockWidth = Math.max(1, Math.floor(width / FEATURE_GRID))
    const blockHeight = Math.max(1, Math.floor(height / FEATURE_GRID))

    for (let by = 0; by < FEATURE_GRID; by++) {
        for (let bx = 0; bx < FEATURE_GRID; bx++) {
            const x0 = bx * blockWidth
            const y0 = by * blockHeight
            const x1 = bx === FEATURE_GRID - 1 ? width : x0 + blockWidth
            const y1 = by === FEATURE_GRID - 1 ? height : y0 + blockHeight
            const stepX = x1 - x0 > perSide ? Math.floor((x1 - x0) / perSide) : 1
            const stepY = y1 - y0 > perSide ? Math.floor((y1 - y0) / perSide) : 1
            const blockIndex = by * FEATURE_GRID + bx
            for (let y = y0; y < y1; y += stepY) {
                for (let x = x0; x < x1; x += stepX) {
                    if (samples >= FEATURE_MAX_SAMPLES) break
                    const index = (y * width + x) * stride
                    if (stride >= 4 && data[index + 3] < 8) {
                        transparent++
                        continue
                    }
                    const r = data[index] / 255
                    const g = data[index + 1] / 255
                    const b = data[index + 2] / 255
                    const max = Math.max(r, g, b)
                    const min = Math.min(r, g, b)
                    const chroma = max - min
                    const luminance = r * LUMA[0] + g * LUMA[1] + b * LUMA[2]
                    samples++
                    luminanceSum += luminance
                    luminanceSqSum += luminance * luminance
                    if (luminance > 0.72) highLuminance++
                    if (chroma > 0.12) saturated++
                    if (chroma > 0.06) chromatic++
                    blockLuminance[blockIndex] += luminance
                    blockCounts[blockIndex]++
                    luminanceBuckets[Math.min(63, Math.floor(luminance * 64))]++
                    buckets[((data[index] >> 4) << 8) | ((data[index + 1] >> 4) << 4) | (data[index + 2] >> 4)]++
                }
            }
        }
    }

    if (samples === 0) return null

    let significantBuckets = 0
    let dominantBucketCount = 0
    for (let i = 0; i < buckets.length; i++) {
        if (buckets[i] * 100 > samples) significantBuckets++
        if (buckets[i] > dominantBucketCount) dominantBucketCount = buckets[i]
    }
    const luminanceMean = luminanceSum / samples
    const luminanceVariance = Math.max(0, luminanceSqSum / samples - luminanceMean * luminanceMean)
    let flatBlocks = 0
    let textureSum = 0
    for (let i = 0; i < blockLuminance.length; i++) {
        if (blockCounts[i] <= 0) continue
        const mean = blockLuminance[i] / blockCounts[i]
        textureSum += (mean - luminanceMean) ** 2
        if (mean > 0.78 || mean < 0.12) flatBlocks++
    }
    const textureScore = textureSum / (FEATURE_GRID * FEATURE_GRID)
    const flatAreaRatio = flatBlocks / (FEATURE_GRID * FEATURE_GRID)

    let borderCount = 0
    let borderLight = 0
    let brSum = 0
    let bgSum = 0
    let bbSum = 0
    let brSqSum = 0
    let bgSqSum = 0
    let bbSqSum = 0
    const addBorderSample = (x, y) => {
        const index = (y * width + x) * stride
        if (stride >= 4 && data[index + 3] < 8) return
        const r = data[index] / 255
        const g = data[index + 1] / 255
        const b = data[index + 2] / 255
        borderCount++
        if (r * LUMA[0] + g * LUMA[1] + b * LUMA[2] > 0.72) borderLight++
        brSum += r
        bgSum += g
        bbSum += b
        brSqSum += r * r
        bgSqSum += g * g
        bbSqSum += b * b
    }
    const borderStepX = Math.max(1, Math.floor(width / 32))
    const borderStepY = Math.max(1, Math.floor(height / 32))
    for (let x = 0; x < width; x += borderStepX) {
        addBorderSample(x, 0)
        addBorderSample(x, height - 1)
    }
    for (let y = 0; y < height; y += borderStepY) {
        addBorderSample(0, y)
        addBorderSample(width - 1, y)
    }
    const borderN = Math.max(1, borderCount)
    const borderVariance = (brSqSum / borderN - (brSum / borderN) ** 2)
        + (bgSqSum / borderN - (bgSum / borderN) ** 2)
        + (bbSqSum / borderN - (bbSum / borderN) ** 2)
    let paperRemaining = Math.max(1, Math.ceil(samples * 0.2))
    let paperSum = 0
    let paperCount = 0
    for (let bin = 63; bin >= 0 && paperRemaining > 0; bin--) {
        const take = Math.min(paperRemaining, luminanceBuckets[bin])
        paperSum += ((bin + 0.5) / 64) * take
        paperCount += take
        paperRemaining -= take
    }

    return {
        paperLuminance: paperCount > 0 ? paperSum / paperCount : 1,
        luminanceVariance,
        highLuminanceRatio: highLuminance / samples,
        saturatedPixelRatio: saturated / samples,
        chromaticPixelRatio: chromatic / samples,
        borderLightRatio: borderLight / borderN,
        borderUniformity: clampUnit(1 - borderVariance / 0.12),
        flatAreaRatio,
        textureScore,
        colorBucketRatio: significantBuckets / 4096,
        dominantColorRatio: dominantBucketCount / samples,
        transparentRatio: transparent / Math.max(1, samples + transparent),
    }
}

const getColorBuckets = features => Math.round(features.colorBucketRatio * 4096)

const looksLikeColorfulIllustration = features => {
    const buckets = getColorBuckets(features)
    if (features.saturatedPixelRatio >= 0.12 && (buckets >= 14 || features.luminanceVariance >= 0.010)) return true
    if (features.saturatedPixelRatio >= 0.15 && buckets >= 10) return true
    if (features.chromaticPixelRatio >= 0.20 && features.luminanceVariance >= 0.008) return true
    return false
}

const looksLikeBwLineArtScan = features => {
    const agedSepia = features.highLuminanceRatio > 0.86 && features.highLuminanceRatio < 0.985
        && features.luminanceVariance >= 0.004 && features.luminanceVariance < 0.030
        && features.saturatedPixelRatio >= 0.20 && features.saturatedPixelRatio < 0.34
        && features.chromaticPixelRatio >= 0.45 && features.chromaticPixelRatio < 0.98
        && features.flatAreaRatio >= 0.035 && features.flatAreaRatio < 0.13
        && features.borderLightRatio >= 0.62 && features.borderLightRatio < 0.80
    if (agedSepia) return true
    if (features.saturatedPixelRatio >= 0.05) return false
    if (features.chromaticPixelRatio >= 0.06) return false
    if (features.highLuminanceRatio < 0.55) return false
    if (features.luminanceVariance < 0.018) return false
    if (features.highLuminanceRatio > 0.92 && features.luminanceVariance < 0.022) return false
    if (features.luminanceVariance > 0.034) {
        if (features.luminanceVariance > 0.048) return false
        if (features.flatAreaRatio < 0.34 || features.borderLightRatio < 0.62) return false
    }
    return true
}

const looksLikeGrayscalePhoto = features => {
    if (features.saturatedPixelRatio > 0.08 || features.chromaticPixelRatio > 0.12) return false
    if (features.luminanceVariance < 0.014) return false
    if (features.flatAreaRatio > 0.58 && features.luminanceVariance < 0.022) return false
    if (features.flatAreaRatio > 0.48 && features.highLuminanceRatio > 0.50) return false
    if (features.highLuminanceRatio > 0.62 && features.luminanceVariance < 0.035) return false
    return true
}

const looksLikeSoftCreamIllustration = features =>
    features.highLuminanceRatio > 0.90
    && features.luminanceVariance < 0.022
    && features.saturatedPixelRatio < 0.10
    && (features.flatAreaRatio > 0.58 || getColorBuckets(features) >= 14 || features.textureScore >= 0.004)

const looksLikePaperBackedTextScan = features => {
    const buckets = getColorBuckets(features)
    return features.highLuminanceRatio > 0.60
        && features.flatAreaRatio > 0.45
        && features.borderLightRatio > 0.70
        && features.borderUniformity > 0.55
        && (features.luminanceVariance > 0.012 || features.flatAreaRatio > 0.80)
        && features.dominantColorRatio > 0.50
        && buckets <= 10
}

const looksLikeTrueFullPageScan = features => {
    if (looksLikeColorfulIllustration(features) || looksLikeGrayscalePhoto(features)) return false
    if (features.highLuminanceRatio > 0.58 && features.saturatedPixelRatio < 0.10 && features.chromaticPixelRatio < 0.12) return true
    if (features.highLuminanceRatio > 0.45 && features.saturatedPixelRatio < 0.12
        && (features.luminanceVariance < 0.020 || getColorBuckets(features) <= 18)) return true
    return false
}

export const classifyScannedPage = features => {
    if (!features) return 'photo'
    const nearBlankPaper = features.highLuminanceRatio > 0.92
        && features.saturatedPixelRatio < 0.05
        && features.chromaticPixelRatio < 0.12
        && features.flatAreaRatio > 0.55
    if (nearBlankPaper || looksLikeBwLineArtScan(features)
        || looksLikePaperBackedTextScan(features)) return 'document'
    if (looksLikeColorfulIllustration(features)) return 'illustration'
    if (looksLikeGrayscalePhoto(features)) return 'photo'
    if (looksLikeSoftCreamIllustration(features)) return 'illustration'
    if (looksLikeTrueFullPageScan(features)) return 'document'
    return 'photo'
}

export const applyColorMatrixPixels = (data, matrix) => {
    if (!matrix) return
    for (let i = 0; i + 3 < data.length; i += 4) {
        const r = data[i] / 255
        const g = data[i + 1] / 255
        const b = data[i + 2] / 255
        const a = data[i + 3] / 255
        data[i] = clampByte((matrix[0] * r + matrix[1] * g + matrix[2] * b + matrix[3] * a + matrix[4]) * 255)
        data[i + 1] = clampByte((matrix[5] * r + matrix[6] * g + matrix[7] * b + matrix[8] * a + matrix[9]) * 255)
        data[i + 2] = clampByte((matrix[10] * r + matrix[11] * g + matrix[12] * b + matrix[13] * a + matrix[14]) * 255)
    }
}

export const remapScanPixels = (data, width, height, foreground, background, options = {}) => {
    const { photoRects = null, offsetY = 0, paperLuminance = 1 } = options
    const paperUpper = Math.max(0.58, Math.min(0.90, paperLuminance * 0.92))
    const fg = typeof foreground === 'string' ? parseHexColor(foreground) : foreground
    const bg = typeof background === 'string' ? parseHexColor(background) : background
    if (!fg || !bg) return false
    const pixelCount = width * height
    const stride = Math.max(1, Math.round(data.length / Math.max(1, pixelCount)))
    let photoMask = null
    if (photoRects?.length) {
        for (const [x0, y0, x1, y1] of photoRects) {
            const startY = Math.max(0, y0 - offsetY)
            const endY = Math.min(height, y1 - offsetY)
            const startX = Math.max(0, x0)
            const endX = Math.min(width, x1)
            if (endY <= startY || endX <= startX) continue
            if (!photoMask) photoMask = new Uint8Array(pixelCount)
            for (let y = startY; y < endY; y++) photoMask.fill(1, y * width + startX, y * width + endX)
        }
    }
    for (let p = 0, i = 0; p < pixelCount; p++, i += stride) {
        if (i + 2 >= data.length) break
        const r = data[i] / 255
        const g = data[i + 1] / 255
        const b = data[i + 2] / 255
        const max = Math.max(r, g, b)
        const min = Math.min(r, g, b)
        const chroma = max - min
        const luminance = r * LUMA[0] + g * LUMA[1] + b * LUMA[2]
        const t = smoothStep(0.34, paperUpper, luminance)
        const paperWeight = t * t * (3 - 2 * t)
        const inkWeight = 1 - paperWeight
        let outR = fg[0] * inkWeight + bg[0] * paperWeight
        let outG = fg[1] * inkWeight + bg[1] * paperWeight
        let outB = fg[2] * inkWeight + bg[2] * paperWeight
        const lowChroma = luminance > 0.88 ? 0.20 : luminance > 0.78 ? 0.15 : 0.11
        if (chroma < lowChroma) {
            const keepOriginal = (chroma / lowChroma) * inkWeight
            outR = outR * (1 - keepOriginal) + r * keepOriginal
            outG = outG * (1 - keepOriginal) + g * keepOriginal
            outB = outB * (1 - keepOriginal) + b * keepOriginal
        }
        let photoWeight = smoothStep(0.14, 0.32, chroma)
        if (luminance > 0.82) photoWeight *= smoothStep(0.30, 0.50, chroma)
        if (photoMask?.[p]) photoWeight = 1
        if (photoWeight > 0) {
            let photoR = r
            let photoG = g
            let photoB = b
            if (luminance > 0.55) {
                const targetLuminance = 0.55 + 0.07 * Math.min(1, (luminance - 0.55) / 0.45)
                const scale = luminance > 0 ? targetLuminance / luminance : 1
                photoR = r * scale
                photoG = g * scale
                photoB = b * scale
            }
            const photoLuminance = photoR * LUMA[0] + photoG * LUMA[1] + photoB * LUMA[2]
            const darken = smoothStep(0.55, 0.88, photoLuminance) * 0.12
            photoR = photoR * (1 - darken) + bg[0] * darken
            photoG = photoG * (1 - darken) + bg[1] * darken
            photoB = photoB * (1 - darken) + bg[2] * darken
            outR = outR * (1 - photoWeight) + photoR * photoWeight
            outG = outG * (1 - photoWeight) + photoG * photoWeight
            outB = outB * (1 - photoWeight) + photoB * photoWeight
        }
        data[i] = clampByte(outR * 255)
        data[i + 1] = clampByte(outG * 255)
        data[i + 2] = clampByte(outB * 255)
    }
    return true
}

export const remapStencilPixels = (data, width, height, foreground, background) => {
    const fg = typeof foreground === 'string' ? parseHexColor(foreground) : foreground
    const bg = typeof background === 'string' ? parseHexColor(background) : background
    if (!fg || !bg) return false
    const pixelCount = width * height
    const stride = Math.max(1, Math.round(data.length / Math.max(1, pixelCount)))
    for (let p = 0, i = 0; p < pixelCount; p++, i += stride) {
        if (i + 2 >= data.length) break
        const r = data[i] / 255
        const g = data[i + 1] / 255
        const b = data[i + 2] / 255
        const luminance = clampUnit(r * LUMA[0] + g * LUMA[1] + b * LUMA[2])
        const inkWeight = 1 - luminance
        data[i] = clampByte((fg[0] * inkWeight + bg[0] * (1 - inkWeight)) * 255)
        data[i + 1] = clampByte((fg[1] * inkWeight + bg[1] * (1 - inkWeight)) * 255)
        data[i + 2] = clampByte((fg[2] * inkWeight + bg[2] * (1 - inkWeight)) * 255)
    }
    return true
}

export const detectPhotoRectsFromPixels = (data, width, height) => {
    if (!data || width < 8 || height < 8) return []
    const pixelCount = width * height
    const stride = Math.max(1, Math.round(data.length / Math.max(1, pixelCount)))
    const lum = new Float32Array(pixelCount)
    const chroma = new Float32Array(pixelCount)
    for (let p = 0, i = 0; p < pixelCount; p++, i += stride) {
        if (i + 2 >= data.length) return []
        const r = data[i] / 255
        const g = data[i + 1] / 255
        const b = data[i + 2] / 255
        lum[p] = r * LUMA[0] + g * LUMA[1] + b * LUMA[2]
        chroma[p] = Math.max(r, g, b) - Math.min(r, g, b)
    }
    const iw = width + 1
    const sum = new Float64Array(iw * (height + 1))
    const sumSq = new Float64Array(iw * (height + 1))
    for (let y = 0; y < height; y++) {
        let rowSum = 0
        let rowSqSum = 0
        const rowBase = (y + 1) * iw
        const prevBase = y * iw
        for (let x = 0; x < width; x++) {
            const v = lum[y * width + x]
            rowSum += v
            rowSqSum += v * v
            sum[rowBase + x + 1] = sum[prevBase + x + 1] + rowSum
            sumSq[rowBase + x + 1] = sumSq[prevBase + x + 1] + rowSqSum
        }
    }
    const rectSum = (table, x0, y0, x1, y1) => table[y1 * iw + x1] - table[y0 * iw + x1]
        - table[y1 * iw + x0] + table[y0 * iw + x0]
    const dense = new Uint8Array(pixelCount)
    const rowDense = new Uint32Array(height)
    const rowPaper = new Uint32Array(height)
    const rowMid = new Uint32Array(height)
    const rowColor = new Uint32Array(height)
    const rowVariance = new Float64Array(height)
    for (let y = 0; y < height; y++) {
        const y0 = Math.max(0, y - 1)
        const y1 = Math.min(height, y + 2)
        for (let x = 0; x < width; x++) {
            const p = y * width + x
            const c = chroma[p]
            const l = lum[p]
            const paper = c < 0.08 && l > 0.88
            const x0 = Math.max(0, x - 1)
            const x1 = Math.min(width, x + 2)
            const n = (x1 - x0) * (y1 - y0)
            const mean = rectSum(sum, x0, y0, x1, y1) / n
            const variance = Math.max(0, rectSum(sumSq, x0, y0, x1, y1) / n - mean * mean)
            rowVariance[y] += variance
            const isDense = !paper || variance >= 0.00055
            if (isDense) {
                dense[p] = 1
                rowDense[y]++
            }
            if (paper) rowPaper[y]++
            if (c >= 0.12) rowColor[y]++
            else if (l > 0.38 && l <= 0.88) rowMid[y]++
        }
    }
    const isPhotoRow = y => {
        if (rowVariance[y] / width > 0.015) return false
        if (rowDense[y] / width < 0.20) return false
        const chromaRatio = rowColor[y] / width
        const midtoneRatio = rowMid[y] / width
        const paperRatio = rowPaper[y] / width
        return !(chromaRatio < 0.10 && midtoneRatio < 0.28 && paperRatio >= 0.65)
    }
    const rawBands = []
    let y = 0
    while (y < height) {
        if (!isPhotoRow(y)) {
            y++
            continue
        }
        const start = y
        while (y < height && isPhotoRow(y)) y++
        rawBands.push([start, y])
    }
    const gap = Math.max(1, Math.round(height * 0.05))
    const bands = []
    for (const band of rawBands) {
        const last = bands[bands.length - 1]
        if (last && band[0] - last[1] <= gap) last[1] = band[1]
        else bands.push([...band])
    }
    const minBandHeight = Math.max(4, Math.round(height / 12))
    const minRectHeight = Math.max(4, Math.round(height / 16))
    const minRectWidth = Math.max(4, Math.round(width / 12))
    const pad = Math.max(1, Math.round(width / 300))
    const minArea = width * height * 0.05
    const rects = []
    for (const [y0, y1] of bands) {
        if (y1 - y0 < minBandHeight) continue
        const colDense = new Float32Array(width)
        for (let x = 0; x < width; x++) {
            let count = 0
            for (let yy = y0; yy < y1; yy++) count += dense[yy * width + x]
            colDense[x] = count / (y1 - y0)
        }
        let x = 0
        while (x < width) {
            if (colDense[x] < 0.15) {
                x++
                continue
            }
            const x0 = x
            while (x < width && colDense[x] >= 0.15) x++
            const rx0 = x0 + pad
            const rx1 = x - pad
            const ry0 = y0 + pad
            const ry1 = y1 - pad
            if (rx1 - rx0 < minRectWidth || ry1 - ry0 < minRectHeight) continue
            if ((rx1 - rx0) * (ry1 - ry0) < minArea) continue
            rects.push([rx0, ry0, rx1, ry1])
        }
    }
    return rects
}

const detectPhotoRects = canvas => {
    const { width, height } = canvas
    if (width < 8 || height < 8) return []
    const scale = Math.min(1, PHOTO_ANALYSIS_MAX_DIM / Math.max(width, height))
    const thumbWidth = Math.max(1, Math.round(width * scale))
    const thumbHeight = Math.max(1, Math.round(height * scale))
    const ownerDocument = canvas.ownerDocument ?? document
    const thumb = ownerDocument.createElement('canvas')
    thumb.width = thumbWidth
    thumb.height = thumbHeight
    try {
        const ctx = thumb.getContext('2d', { willReadFrequently: true })
        if (!ctx) return []
        ctx.drawImage(canvas, 0, 0, thumbWidth, thumbHeight)
        const { data } = ctx.getImageData(0, 0, thumbWidth, thumbHeight)
        return detectPhotoRectsFromPixels(data, thumbWidth, thumbHeight).map(rect => rect.map((value, index) => {
            const limit = index % 2 === 0 ? width : height
            return Math.max(0, Math.min(limit, Math.round(value / scale)))
        }))
    } catch (error) {
        console.warn('[pdf-dark] failed to detect photo rects', error)
        return []
    } finally {
        thumb.width = 0
        thumb.height = 0
    }
}

const extractCanvasFeatures = canvas => {
    const { width, height } = canvas
    if (width <= 0 || height <= 0) return null
    const scale = Math.min(1, THUMBNAIL_MAX_DIM / Math.max(width, height))
    const thumbWidth = Math.max(1, Math.round(width * scale))
    const thumbHeight = Math.max(1, Math.round(height * scale))
    const ownerDocument = canvas.ownerDocument ?? document
    const thumb = ownerDocument.createElement('canvas')
    thumb.width = thumbWidth
    thumb.height = thumbHeight
    try {
        const ctx = thumb.getContext('2d', { willReadFrequently: true })
        if (!ctx) return null
        ctx.drawImage(canvas, 0, 0, thumbWidth, thumbHeight)
        const { data } = ctx.getImageData(0, 0, thumbWidth, thumbHeight)
        return extractPageFeatures(data, thumbWidth, thumbHeight)
    } catch (error) {
        console.warn('[pdf-dark] failed to sample page thumbnail', error)
        return null
    } finally {
        thumb.width = 0
        thumb.height = 0
    }
}

export const transformCanvasPixels = (canvas, transform) => {
    const ctx = canvas.getContext('2d')
    if (!ctx) return false
    const { width, height } = canvas
    try {
        for (let y = 0; y < height; y += PIXEL_STRIP_ROWS) {
            const rows = Math.min(PIXEL_STRIP_ROWS, height - y)
            const imageData = ctx.getImageData(0, y, width, rows)
            transform(imageData.data, width, rows, y)
            ctx.putImageData(imageData, 0, y)
        }
        return true
    } catch (error) {
        console.warn('[pdf-dark] failed to transform canvas pixels', error)
        return false
    }
}

const applyScanDarkMode = (canvas, pageColors, useStencilMap = false, photoRects = null, paperLuminance = 1) => {
    transformCanvasPixels(canvas, (data, width, height, offsetY) => {
        if (useStencilMap) remapStencilPixels(data, width, height, pageColors.foreground, pageColors.background)
        else remapScanPixels(data, width, height, pageColors.foreground, pageColors.background, { photoRects, offsetY, paperLuminance })
    })
}

const applyPageColors = (canvas, matrix, imageRects) => {
    const { width, height } = canvas
    // Round inward: an edge pixel the image only partly covers is blended with
    // the paper, and keeping it would outline the image in the paper color.
    const kept = imageRects.map(([x0, y0, x1, y1]) => {
        const x = Math.max(0, Math.ceil(x0))
        const y = Math.max(0, Math.ceil(y0))
        return [x, y, Math.min(width, Math.floor(x1)) - x, Math.min(height, Math.floor(y1)) - y]
    }).filter(([, , w, h]) => w > 0 && h > 0 && w * h < width * height * MAX_KEPT_IMAGE_COVERAGE)
        .map(([x, y, w, h]) => {
            const copy = document.createElement('canvas')
            copy.width = w
            copy.height = h
            copy.getContext('2d').drawImage(canvas, x, y, w, h, 0, 0, w, h)
            return { copy, x, y }
        })
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.save()
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    if (typeof ctx.filter === 'string') {
        ctx.filter = getPageColorFilter(matrix)
        ctx.drawImage(canvas, 0, 0)
        ctx.filter = 'none'
    } else {
        transformCanvasPixels(canvas, data => applyColorMatrixPixels(data, matrix))
    }
    for (const { copy, x, y } of kept) {
        ctx.drawImage(copy, x, y)
        copy.width = copy.height = 0
    }
    ctx.restore()
}

const applyPdfPageColors = (canvas, pageColors, analysis, pageNumber) => {
    const colorMatrix = pageColors && getPageColorMatrix(pageColors)
    if (!colorMatrix) return
    const fg = parseHexColor(pageColors.foreground)
    const bg = parseHexColor(pageColors.background)
    const isDarkPalette = fg && bg && colorLuminance(bg) < colorLuminance(fg)
    if (isDarkPalette && analysis && isScannedPage(analysis)) {
        const start = performance.now()
        const features = extractCanvasFeatures(canvas)
        const kind = features ? classifyScannedPage(features) : 'photo'
        const useStencilMap = (analysis.maxMaskCoverage ?? 0) >= SCAN_IMAGE_COVERAGE
        const photoRects = kind === 'document' && !useStencilMap ? detectPhotoRects(canvas) : []
        if (kind === 'document') applyScanDarkMode(canvas, pageColors, useStencilMap, photoRects, features?.paperLuminance)
        console.log(`[pdf-dark] page=${pageNumber} kind=${kind} coverage=${Math.max(analysis.maxImageCoverage, analysis.unionCoverage).toFixed(2)} textOps=${analysis.textOps} vectorOps=${analysis.vectorOps} mask=${(analysis.maxMaskCoverage ?? 0).toFixed(2)} photos=${photoRects.length} rects=${JSON.stringify(photoRects)} ms=${Math.round(performance.now() - start)}`)
        return
    }
    applyPageColors(canvas, colorMatrix, pageColors.keepImages ? analysis?.imageRects ?? [] : [])
}

// Render one region of a page on its own, without page colors.
const renderRegion = async (page, scale, [x0, y0, x1, y1]) => {
    const x = Math.floor(x0)
    const y = Math.floor(y0)
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(x1) - x
    canvas.height = Math.ceil(y1) - y
    const viewport = page.getViewport({ scale, offsetX: -x, offsetY: -y })
    try {
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise
        return await new Promise(resolve => canvas.toBlob(resolve))
    } finally {
        canvas.width = canvas.height = 0
    }
}

// The operator list pdf.js is rendering for `renderTask`. PDFPageProxy keeps no
// public handle on it, but it stays reachable through the page's intent states.
const getRenderOperatorList = (page, renderTask) => {
    for (const { renderTasks, operatorList } of page._intentStates?.values() ?? [])
        for (const task of renderTasks ?? [])
            if (task.task === renderTask) return operatorList
}

const render = async (page, doc, zoom, pageColors) => {
    if (!doc) return

    // Rendering tears the text layer down and builds it again, which detaches
    // every Range held into it -- the sentence ranges TTS is reading from, and
    // anything anchored for selection or highlighting. fixed-layout re-renders
    // from a ResizeObserver on any layout change, including the one a page turn
    // itself causes, so the same page gets rendered twice per turn and the
    // second pass kills the ranges TTS just built (readest #6071). Skip the work
    // when nothing that affects the output has changed.
    const signature = [zoom, pageColors?.background, pageColors?.foreground,
        pageColors?.keepImages, getFontScale(doc)].join('|')
    const rendered = renderedFor.get(doc)
    if (rendered?.page === page && rendered.signature === signature) return

    // Increment generation to invalidate any in-progress render for this doc
    const generation = (renderGenerations.get(doc) || 0) + 1
    renderGenerations.set(doc, generation)
    renderedFor.set(doc, { page, signature, generation })
    // Let a later render retry after this one bails without replacing the DOM.
    // A newer render overwrites the entry with its own generation, so only the
    // render that still owns it clears it.
    const forget = () => {
        if (renderedFor.get(doc)?.generation === generation) renderedFor.delete(doc)
    }

    // Cancel any in-progress render task for this document
    const existingTask = activeRenderTasks.get(doc)
    if (existingTask) {
        existingTask.cancel()
        activeRenderTasks.delete(doc)
    }

    // Rasterise the page bitmap over-sampled (clamped for the iOS content-process
    // memory budget, see getRenderDpr / readest #5118) but lay the whole DOM out
    // at the true display size. The <canvas> element natively downscales its
    // bitmap to its CSS box, so the raster stays crisp WITHOUT scaling the
    // document. Scaling the document with `transform` promotes the whole page to
    // one over-sized GPU IOSurface that OOM-kills the iOS WebContent process on
    // zoom; scaling it with `zoom` throws off getBoundingClientRect, misplacing
    // text selection and the annotation toolbar. Neither is used: the text and
    // annotation layers live in real display coordinates.
    const renderDpr = getRenderDpr(page, zoom)
    const renderScale = zoom * renderDpr
    doc.documentElement.style.setProperty('--total-scale-factor', zoom)
    doc.documentElement.style.setProperty('--user-unit', '1')
    doc.documentElement.style.setProperty('--scale-round-x', '1px')
    doc.documentElement.style.setProperty('--scale-round-y', '1px')
    // The bitmap viewport is over-sampled; the display viewport drives the CSS
    // box, the text layer and the annotation layer (all in display coordinates).
    const renderViewport = page.getViewport({ scale: renderScale })
    const displayViewport = page.getViewport({ scale: zoom })

    // the canvas must be in the `PDFDocument`'s `ownerDocument`
    // (`globalThis.document` by default); that's where the fonts are loaded
    const canvas = document.createElement('canvas')
    canvas.height = renderViewport.height
    canvas.width = renderViewport.width
    // The CSS box is the un-truncated display size, so the (integer-truncated)
    // over-sampled bitmap is scaled by the browser to fill the page box exactly.
    // Pinning the box to the display viewport (rather than letting the truncated
    // bitmap drive layout) also keeps the left page flush to the spine of a
    // two-page spread instead of exposing a one-pixel white seam (#4587).
    canvas.style.width = `${displayViewport.width}px`
    canvas.style.height = `${displayViewport.height}px`
    const canvasContext = canvas.getContext('2d')
    const endRender = perfMark(`render(${page.pageNumber})`)
    const renderTask = page.render({ canvasContext, viewport: renderViewport })
    activeRenderTasks.set(doc, renderTask)
    startRendering(page)
    const colorMatrix = pageColors && getPageColorMatrix(pageColors)
    const operatorList = getRenderOperatorList(page, renderTask)

    try {
        await renderTask.promise
    } catch (e) {
        // A cancel is expected when superseded; anything else leaves the page
        // blank, so surface it instead of swallowing it.
        canvas.width = 0
        canvas.height = 0
        forget()
        const cancelled = e?.name === 'RenderingCancelledException'
        if (!cancelled) console.warn(`[pdf-perf] render(${page.pageNumber}) failed`, e)
        endRender(cancelled ? '[cancelled]' : '[failed]')
        return
    } finally {
        finishRendering(page)
        if (activeRenderTasks.get(doc) === renderTask) {
            activeRenderTasks.delete(doc)
        }
    }

    // Bail out if a newer render has started or iframe was removed
    if (renderGenerations.get(doc) !== generation || !doc.defaultView) {
        canvas.width = 0
        canvas.height = 0
        forget()
        endRender('[superseded]')
        return
    }

    const analysis = operatorList
        ? analyzePageOperatorList(operatorList, renderViewport.transform, renderViewport.width, renderViewport.height)
        : null
    const imageRects = analysis?.imageRects ?? []
    if (colorMatrix) applyPdfPageColors(canvas, pageColors, analysis, page.pageNumber)

    const canvasElement = doc.querySelector('#canvas')
    if (!canvasElement) {
        canvas.width = 0
        canvas.height = 0
        forget()
        endRender('[no-canvas]')
        return
    }

    // Release old canvas bitmap memory before replacing
    const oldCanvas = canvasElement.querySelector('canvas')
    if (oldCanvas) {
        oldCanvas.width = 0
        oldCanvas.height = 0
    }
    canvasElement.replaceChildren(doc.adoptNode(canvas))

    // The page is one canvas under a text layer that covers all of it, so
    // nothing marks where its images are. Let the reader find the one under a
    // point and render it on its own to copy or save (readest #6558).
    doc.getImageAt = (x, y) => {
        const [dx, dy] = [x * renderDpr, y * renderDpr]
        const rect = [...imageRects].reverse()
            .find(([x0, y0, x1, y1]) => dx >= x0 && dx < x1 && dy >= y0 && dy < y1)
        return rect ? () => renderRegion(page, renderScale, rect) : null
    }

    // Clear text layer before re-rendering to prevent DOM accumulation
    const container = doc.querySelector('.textLayer')
    container.replaceChildren()
    const textLayer = new pdfjsLib.TextLayer({
        textContentSource: await page.streamTextContent(),
        container, viewport: displayViewport,
    })
    await textLayer.render()

    // Bail out if superseded after async text layer render
    if (renderGenerations.get(doc) !== generation) {
        forget()
        endRender()
        return
    }

    // Counteract the OS font-size accessibility scaling on the text layer's glyph
    // size only (see getFontScale). `--text-scale-factor` feeds `font-size` and
    // nothing else, so dividing it leaves positions (which scale with
    // `--total-scale-factor`) aligned with the canvas at any font-size setting.
    const fontScale = getFontScale(doc)
    if (fontScale !== 1) container.style.setProperty('--text-scale-factor',
        `calc(var(--total-scale-factor) * var(--min-font-size) / ${fontScale})`)

    // hide "offscreen" canvases appended to document when rendering text layer
    // https://github.com/mozilla/pdf.js/blob/642b9a5ae67ef642b9a8808fd9efd447e8c350e2/web/pdf_viewer.css#L51-L58
    for (const hiddenCanvas of document.querySelectorAll('.hiddenCanvasElement'))
        Object.assign(hiddenCanvas.style, {
            position: 'absolute',
            top: '0',
            left: '0',
            width: '0',
            height: '0',
            display: 'none',
        })

    // fix text selection
    // https://github.com/mozilla/pdf.js/blob/642b9a5ae67ef642b9a8808fd9efd447e8c350e2/web/text_layer_builder.js#L105-L107
    const endOfContent = document.createElement('div')
    endOfContent.className = 'endOfContent'
    container.append(endOfContent)

    // Set up panning/selection event handlers once per document
    setupPanningEvents(doc)

    // Clear annotation layer before re-rendering to prevent DOM accumulation
    const div = doc.querySelector('.annotationLayer')
    div.replaceChildren()
    const linkService = {
        goToDestination: () => {},
        getDestinationHash: dest => JSON.stringify(dest),
        // pdf.js AnnotationLayer calls getAnchorUrl for named-action / GoTo link
        // annotations; without it the render rejects with "getAnchorUrl is not a
        // function" (READEST-2M). Match pdf.js SimpleLinkService, which returns ''.
        getAnchorUrl: () => '',
        addLinkAttributes: (link, url) => link.href = url,
    }
    await new pdfjsLib.AnnotationLayer({ page, viewport: displayViewport, div, linkService }).render({
        annotations: await page.getAnnotations(),
    })
    endRender()
}

const renderPage = async (page, getImageBlob) => {
    const viewport = page.getViewport({ scale: 1 })
    if (getImageBlob) {
        const canvas = document.createElement('canvas')
        canvas.height = viewport.height
        canvas.width = viewport.width
        const canvasContext = canvas.getContext('2d')
        await page.render({ canvasContext, viewport }).promise
        return new Promise(resolve => canvas.toBlob(blob => {
            // Release canvas bitmap memory after extracting the blob
            canvas.width = 0
            canvas.height = 0
            resolve(blob)
        }))
    }
    // https://github.com/mozilla/pdf.js/blob/642b9a5ae67ef642b9a8808fd9efd447e8c350e2/web/text_layer_builder.css
    if (textLayerBuilderCSS == null) {
        textLayerBuilderCSS = await fetchText(pdfjsPath('text_layer_builder.css'))
    }
    // https://github.com/mozilla/pdf.js/blob/642b9a5ae67ef642b9a8808fd9efd447e8c350e2/web/annotation_layer_builder.css
    if (annotationLayerBuilderCSS == null) {
        annotationLayerBuilderCSS = await fetchText(pdfjsPath('annotation_layer_builder.css'))
    }
    const data = `
        <!DOCTYPE html>
        <html lang="en">
        <meta charset="utf-8">
        <meta name="viewport" content="width=${viewport.width}, height=${viewport.height}">
        <style>
        html, body {
            margin: 0;
            padding: 0;
        }
        ${textLayerBuilderCSS}
        ${annotationLayerBuilderCSS}
        </style>
        <div id="canvas"></div>
        <div class="textLayer"></div>
        <div class="annotationLayer"></div>
    `
    const src = URL.createObjectURL(new Blob([data], { type: 'text/html' }))
    const onZoom = ({ doc, scale, pageColors }) => render(page, doc, scale, pageColors)
    return { src, data, onZoom }
}

const makeTOCItem = async (item, pdf) => {
    let pageIndex = undefined

    if (item.dest) {
        try {
            const dest = typeof item.dest === 'string'
                ? await pdf.getDestination(item.dest)
                : item.dest
            if (dest?.[0]) {
                pageIndex = await pdf.getPageIndex(dest[0])
            }
        } catch (e) {
            console.warn('Failed to get page index for TOC item:', item.title, e)
        }
    }

    return {
        label: item.title,
        href: item.dest ? JSON.stringify(item.dest) : '',
        index: pageIndex,
        subitems: item.items?.length
            ? await Promise.all(item.items.map(i => makeTOCItem(i, pdf)))
            : null,
    }
}

// Cache of decoded pdf.js page objects and their rendered HTML blobs. These are
// cheap (page metadata + a small blob URL, not the large canvas bitmap, which
// lives in the visible iframe) so this can comfortably exceed the live-canvas
// cap in fixed-layout's scroll mode, sparing a re-parse when the reader scrolls
// back over a recently seen page.
const MAX_CACHED_PAGES = 16

// Maximum number of range reads to keep in flight at once. While parsing a
// large PDF's cross-reference and object streams, pdf.js can request hundreds
// of byte ranges in a single burst. A real HTTP transport is implicitly
// throttled by the browser's per-host connection limit (~6); the custom file
// schemes readest serves these reads through (Android's `rangefile` /
// `shouldInterceptRequest`, iOS' native file bridge) have no such limit, so
// firing every request at once floods the native handler and exhausts the
// WebView's heap, crashing on 50 MB+ PDFs (readest #3470). Throttle here.
const MAX_CONCURRENT_RANGES = 6

// Debug switch: logs one `[pdf-perf]` line per stage; set false to silence.
const DEBUG_PDF_TIMING = true
const perfMark = (label) => {
    const t0 = performance.now()
    return (extra = '') => {
        if (DEBUG_PDF_TIMING) console.log(`[pdf-perf][${label}][${(performance.now() - t0).toFixed(0)}ms]${extra}`)
    }
}

export const makePDF = async file => {
    const endTotal = perfMark(`makePDF size=${(file.size / 1048576).toFixed(1)}MB`)
    let end = perfMark('loadPDFJS')
    await loadPDFJS()
    end()
    const transport = new pdfjsLib.PDFDataRangeTransport(file.size, [])
    // Bound the concurrent range reads instead of dispatching them all at once.
    let active = 0
    const queue = []
    const pump = () => {
        while (active < MAX_CONCURRENT_RANGES && queue.length) {
            const [begin, end] = queue.shift()
            active++
            const endRange = perfMark('range')
            file.slice(begin, end).arrayBuffer()
                .then(chunk => { endRange(`[${begin}+${end - begin}]`); transport.onDataRange(begin, chunk) })
                .finally(() => { active--; pump() })
        }
    }
    transport.requestDataRange = (begin, end) => {
        queue.push([begin, end])
        pump()
    }
    const loadingTask = pdfjsLib.getDocument({
        range: transport,
        rangeChunkSize: 1048576,
        disableAutoFetch: true,
        wasmUrl: pdfjsPath(''),
        cMapUrl: pdfjsPath('cmaps/'),
        standardFontDataUrl: pdfjsPath('standard_fonts/'),
        isEvalSupported: false,
        // Readest's worker hook shrinks those images as it decodes them. It runs
        // in a blob: worker, which on iOS can't fetch tauri:// URLs, so the page
        // fetches the decoder data (JBIG2/CCITT wasm, CMaps, fonts) for it.
        ...(isMobileWebView()
            ? { canvasMaxAreaInBytes: MAX_IMAGE_BYTES, useWorkerFetch: false }
            : {}),
    })
    end = perfMark('getDocument')
    const pdf = await loadingTask.promise
    end(`[pages=${pdf.numPages}]`)

    // Get viewport dimensions from first page for fixed-layout rendering
    end = perfMark('getPage1')
    const firstPage = await pdf.getPage(1)
    end()
    const firstViewport = firstPage.getViewport({ scale: 1 })
    const book = { rendition: {
        layout: 'pre-paginated',
        viewport: { width: firstViewport.width, height: firstViewport.height },
    } }

    end = perfMark('getMetadata')
    const { metadata, info } = await pdf.getMetadata() ?? {}
    end()
    book.metadata = parsePDFMetadata({ info, xmp: metadata?.getRaw?.() })

    // PDFs bound right-to-left (Japanese photo books, manga) declare it in the
    // catalog's ViewerPreferences; surface it as book.dir so the fixed-layout
    // renderer pairs and orders two-page spreads right-to-left.
    const viewerPreferences = await pdf.getViewerPreferences().catch(() => null)
    const direction = viewerPreferences?.get?.('Direction')
        ?? viewerPreferences?.Direction
    if (direction === 'R2L') book.dir = 'rtl'

    end = perfMark('outline+toc')
    const outline = await pdf.getOutline()
    book.toc = outline ? await Promise.all(outline.map(item => makeTOCItem(item, pdf))) : null
    end(`[items=${outline?.length ?? 0}]`)

    // Page labels (PDF 32000-1 §12.4.2) are the numbers printed on the pages
    // -- roman-numeral front matter, a body that restarts at 1 -- and are what
    // the book's own TOC means by "page 139", as opposed to the physical index
    // into the file. Expose them as the page list so they reach readers through
    // the same `pageItem` channel as an EPUB page-list nav. Like PDF.js, ignore
    // labels that merely restate the physical page numbers or are all empty.
    end = perfMark('pageLabels')
    const labels = await pdf.getPageLabels().catch(() => null)
    end()
    book.pageList = labels?.some((label, i) => label && label !== String(i + 1))
        ? labels.map((label, i) => ({ label, href: JSON.stringify(i), index: i }))
        : null

    const cache = new Map()
    const pageCache = new Map()
    const getPage = async (i) => {
        const cached = pageCache.get(i)
        if (cached) {
            // Move to end for LRU ordering
            pageCache.delete(i)
            pageCache.set(i, cached)
            return cached
        }
        const endPage = perfMark(`getPage(${i + 1})`)
        const page = await pdf.getPage(i + 1)
        endPage()
        pageCache.set(i, page)

        // Evict oldest pages when over limit, freeing internal page data
        while (pageCache.size > MAX_CACHED_PAGES) {
            const oldestKey = pageCache.keys().next().value
            const oldPage = pageCache.get(oldestKey)
            pageCache.delete(oldestKey)
            // cleanup() would cancel an in-flight render and blank the canvas.
            if (!(oldPage && isRendering(oldPage))) oldPage?.cleanup()
        }

        return page
    }
    book.sections = Array.from({ length: pdf.numPages }).map((_, i) => ({
        id: i,
        load: async () => {
            const cached = cache.get(i)
            if (cached) {
                // Move to end for LRU ordering
                cache.delete(i)
                cache.set(i, cached)
                return cached
            }
            const endLoad = perfMark(`section.load(${i + 1})`)
            const url = await renderPage(await getPage(i))
            endLoad()
            cache.set(i, url)

            // Evict oldest render results when over limit
            while (cache.size > MAX_CACHED_PAGES) {
                const oldestKey = cache.keys().next().value
                const oldEntry = cache.get(oldestKey)
                cache.delete(oldestKey)
                if (oldEntry?.src) URL.revokeObjectURL(oldEntry.src)
            }

            return url
        },
        createDocument: async () => {
            const endDoc = perfMark(`createDocument(${i + 1})`)
            const page = await getPage(i)
            const doc = document.implementation.createHTMLDocument('')

            const canvas = doc.createElement('div')
            canvas.id = 'canvas'
            doc.body.appendChild(canvas)

            const textLayer = doc.createElement('div')
            textLayer.className = 'textLayer'
            doc.body.appendChild(textLayer)

            const annotationLayer = doc.createElement('div')
            annotationLayer.className = 'annotationLayer'
            doc.body.appendChild(annotationLayer)

            // TextLayer requires canvas 2d context for font metrics;
            // fall back to manual span construction when unavailable
            const probe = doc.createElement('canvas')
            if (probe.getContext?.('2d')) {
                const textLayerInstance = new pdfjsLib.TextLayer({
                    textContentSource: await page.streamTextContent(),
                    container: textLayer, viewport: page.getViewport({ scale: 1 }),
                })
                await textLayerInstance.render()
            } else {
                const content = await page.getTextContent()
                for (const item of content.items) {
                    if (item.str) {
                        const span = doc.createElement('span')
                        span.textContent = item.str
                        textLayer.appendChild(span)
                    }
                }
            }
            endDoc()
            return doc
        },
        size: 1000,
    }))
    book.isExternal = uri => /^\w+:/i.test(uri)
    // TOC hrefs are JSON-encoded destinations (named or explicit); page-list
    // hrefs are JSON-encoded page indices.
    book.resolveHref = async href => {
        const parsed = JSON.parse(href)
        if (typeof parsed === 'number') return { index: parsed }
        const dest = typeof parsed === 'string'
            ? await pdf.getDestination(parsed) : parsed
        const index = await pdf.getPageIndex(dest[0])
        return { index }
    }
    book.splitTOCHref = async href => {
        if (!href) return [null, null]
        const parsed = JSON.parse(href)
        if (typeof parsed === 'number') return [parsed, null]
        const dest = typeof parsed === 'string'
            ? await pdf.getDestination(parsed) : parsed
        try {
            const index = await pdf.getPageIndex(dest[0])
            return [index, null]
        } catch (e) {
            console.warn('Error getting page index for href', href, e)
            return [null, null]
        }
    }
    book.getTOCFragment = doc => doc.documentElement
    book.getCover = async () => renderPage(await pdf.getPage(1), true)
    // Render a page to a small JPEG for thumbnail previews, with its longer
    // edge scaled to `maxSize` pixels.
    book.getPageThumbnail = async (index, maxSize) => {
        const page = await pdf.getPage(index + 1)
        const { width, height } = page.getViewport({ scale: 1 })
        const viewport = page.getViewport({ scale: maxSize / Math.max(width, height) })
        const canvas = document.createElement('canvas')
        canvas.width = Math.ceil(viewport.width)
        canvas.height = Math.ceil(viewport.height)
        try {
            await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise
        } catch (e) {
            canvas.width = 0
            canvas.height = 0
            throw e
        } finally {
            // Leave pages the reader holds, or is rendering, alone.
            if (!pageCache.has(index) && !isRendering(page)) page.cleanup()
        }
        return new Promise(resolve => canvas.toBlob(blob => {
            canvas.width = 0
            canvas.height = 0
            resolve(blob)
        }, 'image/jpeg', 0.8))
    }
    book.destroy = () => {
        // Clean up all cached canvases and revoke blob URLs
        for (const [, entry] of cache) {
            if (entry?.src) URL.revokeObjectURL(entry.src)
        }
        cache.clear()
        for (const [, page] of pageCache) {
            page?.cleanup()
        }
        pageCache.clear()
        loadingTask.destroy()
    }
    endTotal()
    return book
}
