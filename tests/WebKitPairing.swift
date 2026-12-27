// The production smoke test starts with an empty profile. Only an authenticated
// bootstrap can route this browser from the pairing link to the setup page.
import AppKit
import WebKit

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
// Nobody sees this page, and macOS puts such a page to sleep after some seconds, even halfway through pairing.
config.preferences.inactiveSchedulingPolicy = .none
let browser = WKWebView(frame: NSRect(x: 0, y: 0, width: 360, height: 520), configuration: config)
// The app keeps a key in the browser, and WebKit protects those with one from the login keychain. That can
// wait for a permission nobody is there to give, so this gives WebKit a key for this one run instead.
final class OwnMasterKey: NSObject, WKNavigationDelegate {
    private let key = Data((0..<16).map { _ in UInt8.random(in: 0...255) })
    @objc(_webCryptoMasterKeyForWebView:) func masterKey(for view: WKWebView) -> Data { key }
    @objc(_webCryptoMasterKeyForWebView:completionHandler:) func masterKey(for view: WKWebView, reply: @escaping (Data?) -> Void) { reply(key) }
}
let ownMasterKey = OwnMasterKey()
browser.navigationDelegate = ownMasterKey
let navigation = browser.observe(\.url) { view, _ in
    if view.url?.path == "/setup", view.url?.fragment == nil { exit(0) }
}

// Keep the one-time link off the command line and out of failure output.
guard let link = readLine(), let url = URL(string: link), url.host == "localhost" else { exit(2) }
browser.load(URLRequest(url: url))
DispatchQueue.main.asyncAfter(deadline: .now() + 40) {
    // Only the path: the rest of the address can hold the link's key.
    func fail(_ why: String) -> Never {
        FileHandle.standardError.write(Data("WebKit did not reach setup after pairing. It is at \(browser.url?.path ?? "no page"), and \(why)\n".utf8))
        exit(1)
    }
    browser.evaluateJavaScript("document.readyState + ', showing: ' + document.body.innerText.slice(0, 300)") { state, _ in
        fail("the page is \(state ?? "empty")")
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 5) { fail("the page doesn't answer: it waits for something, or its code never ends.") }
}
app.run()
