const CSS_TEXT = [BASE_STYLES, SETTINGS_STYLES, CHROME_STYLES].join('\n')

let stylesInstalled = 0
let styleHandle = null

/** Install the stylesheet; returns a disposer that removes it with the last user. */
function installStyles() {
  stylesInstalled += 1
  if (stylesInstalled === 1) {
    try {
      if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in document) {
        const sheet = new CSSStyleSheet()
        sheet.replaceSync(CSS_TEXT)
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
        styleHandle = { remove: () => { document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet) } }
      }
    } catch (_) {
      styleHandle = null
    }
    if (!styleHandle) {
      const element = document.createElement('style')
      element.setAttribute('data-dsh-better-browser', 'styles')
      element.textContent = CSS_TEXT
      document.head.appendChild(element)
      styleHandle = { remove: () => element.remove() }
    }
  }
  return () => {
    stylesInstalled -= 1
    if (stylesInstalled === 0 && styleHandle) {
      styleHandle.remove()
      styleHandle = null
    }
  }
}
