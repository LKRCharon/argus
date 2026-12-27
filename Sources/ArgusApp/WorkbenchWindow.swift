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
    private let keepKey = "ArgusKeepWorkbenchReady"
    private var keepReady: Bool { UserDefaults.standard.bool(forKey: keepKey) }
    private var shouldResume: Bool { keepReady || UserDefaults.standard.bool(forKey: resumeKey) }
    private var routes: WorkbenchRoutes?
    private var launchURL: URL?
    private var recovery = WorkbenchRecovery()
    private var restart: DispatchWorkItem?
    private var generation = UUID()
    private var failed = false
    private var serving = false
    private var background = false
    private var window: NSWindow?
    private var webView: WKWebView?

    func resumeIfEnabled() {
        if child == nil && shouldResume {
            start(hidden: true)
        }
    }

    func open() {
        recovery.reset()
        start(hidden: false)
    }

    private func showPanel() {
        if let window {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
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
        if let launchURL { web.load(URLRequest(url: launchURL)) }
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    private func start(hidden: Bool) {
        restart?.cancel()
        restart = nil
        background = hidden
        if child != nil {
            if !hidden { showPanel() }
            return
        }
        failed = false
        guard let process = WorkbenchCommand.process(arguments: ["--native"], gui: true) else {
            showFailure()
            return
        }
        // A restored gateway serves terminals without allocating a WKWebView.
        if !hidden { showPanel() }
        let stdout = Pipe(), stdin = Pipe()
        _ = fcntl(stdin.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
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
        DispatchQueue.main.asyncAfter(deadline: .now() + 60) { [weak self, weak process] in
            guard let self, let process, process === self.child, self.port != nil else { return }
            self.recovery.reset()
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
                if !serving && background && !keepReady { shutdown(); return }
            } else if line.hasPrefix("ROUTES ") {
                routes = try? JSONDecoder().decode(WorkbenchRoutes.self, from: Data(line.dropFirst(7).utf8))
            } else if line == "SWITCH OK" {
                webView?.evaluateJavaScript("window.dispatchEvent(new Event('argus-route-changed')); true", completionHandler: nil)
            } else if line == "SWITCH FAILED" {
                switchFailed()
            }
        }
        if handshake.count >= (port == nil ? 512 : 512 * 1024) { showFailure() }
    }

    private func ready(_ line: String) {
        guard line.range(of: #"^http://127\.0\.0\.1:[0-9]{1,5}/#[0-9a-f]{64}$"#,
                         options: .regularExpression) != nil,
              let url = URL(string: line), let number = url.port, (1...65535).contains(number) else {
            showFailure()
            return
        }
        port = number
        launchURL = url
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
        panelFailed()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === self.webView { panelFailed() }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard sender === window, serving || keepReady || (port == nil && shouldResume) else { return true }
        background = true
        releasePanel()
        return false
    }

    func windowWillClose(_ notification: Notification) {
        if let sender = notification.object as? NSWindow, sender === window { shutdown() }
    }

    private func releasePanel() {
        webView?.navigationDelegate = nil
        webView?.stopLoading()
        webView = nil
        window?.delegate = nil
        window?.orderOut(nil)
        window = nil
    }

    func shutdown() {
        generation = UUID()
        restart?.cancel()
        restart = nil
        let previous = child
        child = nil
        previous?.terminationHandler = nil
        output?.fileHandleForReading.readabilityHandler = nil
        try? input?.fileHandleForWriting.close()
        if let previous, previous.isRunning { previous.terminate() }
        input = nil
        output = nil
        port = nil
        routes = nil
        launchURL = nil
        serving = false
        handshake.removeAll()
        releasePanel()
    }

    private func panelFailed() {
        // A renderer failure must not interrupt a running generation.
        if serving || keepReady {
            releasePanel()
            background = true
            presentFailure()
        } else { showFailure() }
    }

    private func showFailure() {
        shutdown()
        failed = true
        if shouldResume, let delay = recovery.nextDelay() {
            let expected = generation
            let item = DispatchWorkItem { [weak self] in
                guard let self, self.generation == expected, self.child == nil, self.shouldResume else { return }
                self.start(hidden: self.background)
            }
            restart = item
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
            return
        }
        if !background { presentFailure() }
    }

    private func presentFailure() {
        let alert = NSAlert()
        alert.messageText = NSL("workbench.failed", "Could not open the workbench")
        alert.informativeText = NSL("workbench.help", "Check Bun and local settings. For a source build, run bun install --frozen-lockfile in agentlink, then rebuild Argus.")
        alert.runModal()
    }

    func gatewayItem() -> NSMenuItem {
        let item = NSMenuItem(title: NSL("menu.apiRoutes", "API routing"), action: nil, keyEquivalent: "")
        let menu = NSMenu()
        menu.autoenablesItems = false
        item.submenu = menu
        let status: String
        if restart != nil || (child != nil && port == nil) { status = NSL("gateway.starting", "Starting…") }
        else if failed { status = NSL("gateway.offline", "Offline · Open Workbench to retry") }
        else if serving { status = NSL("gateway.online", "Gateway running") }
        else { status = NSL("gateway.empty", "Attach a client in Workbench") }
        menu.addItem(withTitle: status, action: nil, keyEquivalent: "").isEnabled = false
        if let routes, !routes.routes.isEmpty {
            menu.addItem(.separator())
            for route in routes.routes {
                let current = routes.providers.first { $0.id == route.current }
                let row = NSMenuItem(title: route.title + "  →  " + (current?.name ?? "—"), action: nil, keyEquivalent: "")
                let choices = NSMenu()
                choices.autoenablesItems = false
                for provider in routes.providers {
                    let option = choices.addItem(withTitle: provider.title, action: #selector(switchRoute(_:)), keyEquivalent: "")
                    option.target = self
                    option.toolTip = provider.host + " · " + provider.protocol
                    option.state = provider.id == route.current ? .on : .off
                    option.representedObject = routes.choice(route, provider)
                    option.isEnabled = option.representedObject != nil
                }
                row.submenu = choices
                menu.addItem(row)
            }
        }
        menu.addItem(.separator())
        let keep = menu.addItem(withTitle: NSL("gateway.keep", "Keep Workbench running in the background"),
                                action: #selector(toggleBackground), keyEquivalent: "")
        keep.target = self
        keep.state = keepReady ? .on : .off
        let settings = menu.addItem(withTitle: NSL("menu.workbench", "API Workbench…"),
                                    action: #selector(showWorkbench), keyEquivalent: "")
        settings.target = self
        return item
    }

    @objc private func showWorkbench() { open() }

    @objc private func toggleBackground() {
        let enable = !keepReady
        UserDefaults.standard.set(enable, forKey: keepKey)
        if enable && child == nil {
            recovery.reset()
            start(hidden: true)
        } else if !enable && background && !serving && !shouldResume {
            shutdown()
        }
    }

    @objc private func switchRoute(_ sender: NSMenuItem) {
        guard let choice = sender.representedObject as? WorkbenchRoutes.Choice else { return }
        let alert = NSAlert()
        alert.messageText = choice.route.title + "  →  " + choice.provider.title
        alert.informativeText = "\(choice.previous.host) → \(choice.provider.host) · \(choice.provider.protocol)\n\n" +
            NSL("gateway.confirm", "Future requests may send conversation history and tool results to this provider. In-flight requests stay on their original route.")
        alert.addButton(withTitle: NSL("gateway.switch", "Switch provider"))
        alert.addButton(withTitle: NSL("common.cancel", "Cancel"))
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        guard choice.change.revision == routes?.revision, let input, child?.isRunning == true,
              var data = try? JSONEncoder().encode(choice.change) else { switchFailed(); return }
        data.append(10)
        do { try input.fileHandleForWriting.write(contentsOf: data) } catch { switchFailed() }
    }

    private func switchFailed() {
        let alert = NSAlert()
        alert.messageText = NSL("gateway.switchFailed", "Route unavailable. Reopen Workbench and check the current settings.")
        alert.runModal()
    }
}
