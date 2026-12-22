// A file dropped on the window would make Chromium open it in place of the app; main refuses that navigation.
// Refuse the drop here too, unless a drop zone of the page already handled the event.
window.addEventListener('dragover', event => {
    if (event.defaultPrevented) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'
})
window.addEventListener('drop', event => {
    if (!event.defaultPrevented) event.preventDefault()
})

export {}
