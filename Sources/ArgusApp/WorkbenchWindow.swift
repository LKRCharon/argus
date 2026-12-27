import AppKit
import WebKit

/// One local service per app. The launch URL stays in a private pipe and
/// ephemeral web view. It never goes to a shell, the clipboard or a log.
@MainActor
final class WorkbenchWindow: NSObject, NSWindowDelegate, WKNavigationDelegate {
    static let shared = WorkbenchWindow()
    private var child: Process?
    private var output: Pipe?
    private var input: Pipe?
    private var handshake = Data()
    private var port: Int?
    private let resumeKey = "ArgusWorkbenchGateway"
    private var serving = false
    private var background = false
    private var window: NSWindow?
    private var webView: WKWebView?

    func resumeIfEnabled() {
        if window == nil && UserDefaults.standard.bool(forKey: resumeKey) {
            start(hidden: true)
        }
    }

    func open() { start(hidden: false) }

    private func start(hidden: Bool) {
        background = hidden
        if let window {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        guard let process = WorkbenchCommand.process(arguments: ["--native"], gui: true) else {
            showFailure()
            return
        }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1140, height: 775), configuration: configuration)
        web.navigationDelegate = self
        let panel = NSWindow(contentRect: web.frame, styleMask: [.titled, .closable, .miniaturizable, .resizable],
                             backing: .buffered, defer: false)
        panel.title = NSL("menu.workbench", "API Workbench…")
        panel.isReleasedWhenClosed = false
        panel.contentMinSize = NSSize(width: 700, height: 520)
        panel.contentView = web
        panel.center()
        panel.setFrameAutosaveName("ArgusWorkbench")
        panel.delegate = self
        window = panel
        webView = web
        let stdout = Pipe(), stdin = Pipe()
        input = stdin
        output = stdout
        process.standardInput = stdin
        process.standardOutput = stdout
        process.standardError = FileHandle.nullDevice
        child = process
        stdout.fileHandleForReading.readabilityHandler = { [weak self, weak process] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil; return }
            DispatchQueue.main.async {
                guard let self, let process, process === self.child else { return }
                self.receive(data)
            }
        }
        process.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async {
                guard let self, proc === self.child else { return }
                self.showFailure()
            }
        }
        do { try process.run() } catch { showFailure(); return }
        if !hidden {
            panel.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self, weak process] in
            guard let self, let process, process === self.child, self.port == nil else { return }
            self.showFailure()
        }
    }

    private func receive(_ bytes: Data) {
        handshake.append(bytes)
        while let newline = handshake.firstIndex(of: 10) {
            let line = String(decoding: handshake[..<newline], as: UTF8.self)
            handshake.removeSubrange(...newline)
            if port == nil {
                ready(line)
            } else if line == "GATEWAY ON" || line == "GATEWAY OFF" {
                serving = line == "GATEWAY ON"
                UserDefaults.standard.set(serving, forKey: resumeKey)
                if !serving && background { shutdown(); return }
            }
        }
        if handshake.count >= 512 { showFailure() }
    }

    private func ready(_ line: String) {
        guard line.range(of: #"^http://127\.0\.0\.1:[0-9]{1,5}/#[0-9a-f]{64}$"#,
                         options: .regularExpression) != nil,
              let url = URL(string: line), let number = url.port, (1...65535).contains(number) else {
            showFailure()
            return
        }
        port = number
        webView?.load(URLRequest(url: url))
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard webView === self.webView, let url = navigationAction.request.url,
              navigationAction.targetFrame?.isMainFrame == true,
              url.scheme == "http", url.host == "127.0.0.1", url.port == port, port != nil,
              url.path == "/", url.user == nil, url.password == nil, url.query == nil else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) {
        guard webView === self.webView, (error as NSError).code != NSURLErrorCancelled else { return }
        showFailure()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === self.webView { showFailure() }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard sender === window, serving else { return true }
        background = true
        sender.orderOut(nil)
        return false
    }

    func windowWillClose(_ notification: Notification) {
        if let sender = notification.object as? NSWindow, sender === window { shutdown() }
    }

    func shutdown() {
        let previous = child
        child = nil
        previous?.terminationHandler = nil
        output?.fileHandleForReading.readabilityHandler = nil
        try? input?.fileHandleForWriting.close()
        if let previous, previous.isRunning { previous.terminate() }
        input = nil
        output = nil
        port = nil
        serving = false
        handshake.removeAll()
        webView?.navigationDelegate = nil
        webView?.stopLoading()
        webView = nil
        window?.delegate = nil
        window?.orderOut(nil)
        window = nil
    }

    private func showFailure() {
        shutdown()
        guard !background else { return }
        let alert = NSAlert()
        alert.messageText = NSL("workbench.failed", "Could not open the workbench")
        alert.informativeText = NSL("workbench.help", "Check Bun and local settings. For a source build, run bun install --frozen-lockfile in agentlink, then rebuild Argus.")
        alert.runModal()
    }
}
