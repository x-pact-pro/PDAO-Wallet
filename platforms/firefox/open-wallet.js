browser.action.onClicked.addListener(() => {
  return browser.tabs.create({ url: browser.runtime.getURL('index.html') })
})
