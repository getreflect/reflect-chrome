import * as nn from './nn'
import { cleanDomain } from './util'
import { getStorage, setStorage, addToBlocked, addToWhitelist, removeFromBlocked } from './storage'
import { createContextMenus } from './context_menus'
import { Intent } from './types'
import { alarmNamePrefix, setBadgeUpdate, cancelBadgeRefreshAlarm, refreshBadge } from './badge'
import { listenForCommand } from './commands'

// On install script
chrome.runtime.onInstalled.addListener((details) => {
  // on first time install
  if (details.reason === 'install') {
    chrome.tabs.create({
      // redir to onboarding url
      url: 'http://getreflect.app/onboarding',
      active: true,
    })

    firstTimeSetup()
  }

  // create context menus
  createContextMenus()

  // on version update
  const prevVersion: string = details.previousVersion
  const thisVersion: string = chrome.runtime.getManifest().version
  if (details.reason === 'update') {
    turnFilteringOn()

    if (prevVersion != thisVersion) {
      chrome.tabs.create({
        // redir to latest release patch notes
        url: 'http://getreflect.app/latest',
        active: true,
      })

      console.log(`Updated from ${prevVersion} to ${thisVersion}!`)
    }
  }

  // set uninstall url
  chrome.runtime.setUninstallURL('http://getreflect.app/uninstall')
})

// Listen for alarms to update the badge text every minute
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name.startsWith(alarmNamePrefix)) {
    //clear alarm for some inactive tab if expired

    const domain: string = alarm.name.slice(alarmNamePrefix.length)
    getStorage().then((storage) => {
      if (storage.whitelistedSites.hasOwnProperty(domain)) {
        const expiry: Date = new Date(storage.whitelistedSites[domain])
        const currentDate: Date = new Date()
        const timeDifference: number = expiry.getTime() - currentDate.getTime()

        if (timeDifference <= 0) {
          cancelBadgeRefreshAlarm(domain)
        }
      }
    })

    // refresh badge for active tab timer
    refreshBadge()
  }
})
// Update badge text when changing tabs, focus, storage
chrome.tabs.onActivated.addListener(() => {
  refreshBadge()
})
chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (tab.active && changeInfo.url) {
    refreshBadge()
  }
})
chrome.windows.onFocusChanged.addListener(() => {
  refreshBadge()
})
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName == 'sync' && (changes.whitelistedSites || changes.isEnabled)) {
    refreshBadge()
  }
})

function firstTimeSetup(): void {
  // defualt to on
  turnFilteringOn()

  // set whitelist
  const whitelist: { [key: string]: string } = {}
  const intentList: { [key: string]: Intent } = {}
  const blockedSites: string[] = [
    'facebook.com',
    'instagram.com',
    'threads.com',
    'tiktok.com',
    'x.com',
    'youtube.com',
  ]

  setStorage({
    whitelistedSites: whitelist,
    intentList: intentList,
    whitelistTime: 5,
    numIntentEntries: 20,
    predictionThreshold: 0.5,
    minIntentLength: 3,
    customMessage: '',
    enableBlobs: true,
    enable3D: true,
    blockedSites: blockedSites,
    isEnabled: true,
  }).then(() => {
    console.log('Default values have been set.')
  })

  // set default badge background colour
  chrome.action.setBadgeBackgroundColor({
    color: '#576ca8',
  })
}

// On Chrome startup, setup extension icons
chrome.runtime.onStartup.addListener(() => {
  getStorage().then((storage) => {
    let icon: string = 'res/icon.png'
    if (storage.isEnabled) {
      icon = 'res/on.png'
    } else if (!storage.isEnabled) {
      icon = 'res/off.png'
    }

    chrome.action.setIcon({ path: { '16': icon } })
  })
})

function turnFilteringOff(): void {
  setStorage({ isEnabled: false }).then(() => {
    chrome.action.setIcon({ path: 'res/off.png' }, () => {
      console.log('Filtering disabled')
    })
    reloadActive()
  })
}

function turnFilteringOn(): void {
  setStorage({ isEnabled: true }).then(() => {
    chrome.action.setIcon({ path: 'res/on.png' }, () => {
      console.log('Filtering enabled.')
    })
    reloadActive()
  })
}

// reloads tab that is currently in focus
function reloadActive(): void {
  getStorage().then((storage) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const currentUrl = cleanDomain(tabs[0]?.url)
      if (storage.blockedSites.includes(currentUrl)) {
        chrome.tabs.reload(tabs[0].id)
      }
    })
  })
}

// Catch menu clicks (page context and browser action context)
chrome.contextMenus.onClicked.addListener((info, tab) => {
  switch (info.menuItemId) {
    case 'baFilterListMenu':
      chrome.runtime.openOptionsPage()
      break
    case 'baAddSiteToFilterList':
    case 'pgAddSiteToFilterList':
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const urls: string[] = tabs.map((x) => x.url)
        addToBlocked(urls[0])
      })
      break
    case 'baAddDomainToFilterList':
    case 'pgAddDomainToFilterList':
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const urls: string[] = tabs.map((x) => x.url)
        const domain: string = cleanDomain(urls[0])
        addToBlocked(domain)
      })
      break
  }
})

// Load ML model
let modelPromise: Promise<nn.IntentClassifier> | undefined

function getModel(): Promise<nn.IntentClassifier> {
  if (!modelPromise) {
    modelPromise = nn.IntentClassifier.create('acc85.95')
  }
  return modelPromise
}

// Listen for new signals from non-background scripts
chrome.runtime.onConnect.addListener((port) => {
  // check comm channel
  switch (port.name) {
    // listens for messages from content scripts
    case 'intentStatus':
      port.onMessage.addListener((msg) => intentHandler(port, msg))
      break

    // listens for messages from popup
    case 'toggleState':
      port.onMessage.addListener((msg) => toggleStateHandler(port, msg))
      break

    // listens for block from popup
    case 'blockFromPopup':
      port.onMessage.addListener((msg) => blockFromPopupHandler(port, msg))
      break
  }
})

// handle content script intent submission
async function intentHandler(port: chrome.runtime.Port, msg) {
  // extract intent and url from message
  const intent: string = msg.intent

  // get whitelist period
  getStorage().then(async (storage) => {
    const WHITELIST_PERIOD: number = storage.whitelistTime
    const words: string[] = intent.split(' ')

    if (words.length <= (storage.minIntentLength ?? 3)) {
      // if too short, let content script know and early return
      port.postMessage({ status: 'too_short' })
      return
    }

    const model: nn.IntentClassifier = await getModel()
    // send to nlp model for prediction
    const valid: boolean = await model.predict(intent)
    if (!valid) {
      // if invalid, let content script know and early return
      port.postMessage({ status: 'invalid' })
      console.log('Failed. Remaining on page.')
      return
    }

    // add whitelist period for site
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const urls: string[] = tabs.map((x) => x.url)
      const domain: string = cleanDomain(urls[0])
      addToWhitelist(domain, WHITELIST_PERIOD).then(() => {
        setBadgeUpdate(domain)
      })
    })

    // send status to tab
    port.postMessage({ status: 'ok' })
    console.log(`Success! Redirecting`)
  })
}

// handle keyboard shortcut
listenForCommand(turnFilteringOn, turnFilteringOff)

// handle user toggling extension on/off
function toggleStateHandler(port: chrome.runtime.Port, msg) {
  const on: boolean = msg.state
  if (on) {
    turnFilteringOn()
  } else if (on === false) {
    turnFilteringOff()
  }
}

// handle user blocking current site from popup
function blockFromPopupHandler(port: chrome.runtime.Port, msg) {
  const url: string = msg.siteURL
  const unblock: boolean = msg.unblock
  if (url !== undefined && url !== '' && unblock !== undefined) {
    if (unblock) {
      removeFromBlocked(url)
    } else if (!unblock) {
      addToBlocked(url)
    }
    reloadActive()
  }
}
