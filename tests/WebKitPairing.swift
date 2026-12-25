// The production smoke test starts with an empty profile. Only an authenticated
// bootstrap can route this browser from the pairing link to the setup page.
import AppKit
import WebKit

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let config = WKWebViewConfiguration()
config.websiteDataStore = .nonPersistent()
let browser = WKWebView(frame: NSRect(x: 0, y: 0, width: 360, height: 520), configuration: config)
let navigation = browser.observe(\.url) { view, _ in
    if view.url?.path == "/setup", view.url?.fragment == nil { exit(0) }
}

// Keep the one-time link off the command line and out of failure output.
guard let link = readLine(), let url = URL(string: link), url.host == "localhost" else { exit(2) }
browser.load(URLRequest(url: url))
DispatchQueue.main.asyncAfter(deadline: .now() + 20) {
    FileHandle.standardError.write(Data("WebKit did not reach setup after pairing.\n".utf8))
    exit(1)
}
app.run()
