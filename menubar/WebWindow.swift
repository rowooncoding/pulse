// 채팅 창: ai-status serve가 내보내는 React 화면을 macOS 기본 웹 엔진(WKWebView)으로 띄운다.
// - 앱 안 화면(127.0.0.1:<포트>)만 창 안에서 열고, 다른 링크는 기본 브라우저로 보낸다.
// - 창이 열려 있는 동안은 Dock·⌘Tab에 보이는 일반 앱처럼, 닫으면 다시 메뉴바 앱으로 돌아간다.
import AppKit
import WebKit

final class WebWindowController: NSObject, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate {
    private(set) var window: NSWindow?
    private var webView: WKWebView?
    private let baseURL: URL
    private let host: String
    private let port: Int
    /// 화면이 아직 준비 안 됐을 때 열어 달라고 한 대화
    private var pendingChat: String?
    private var loaded = false

    init(port: Int, token: String) {
        self.port = port
        host = "127.0.0.1"
        baseURL = URL(string: "http://127.0.0.1:\(port)/?t=\(token)")!
    }

    var isVisible: Bool { window?.isVisible == true }
    var isKey: Bool { window?.isKeyWindow == true && NSApp.isActive }

    func show(chat: String? = nil) {
        if window == nil { build() }
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
        if let chat { open(chat: chat) }
    }

    /// 화면 안에서 대화를 연다(알림을 눌렀을 때)
    func open(chat: String) {
        guard loaded, let webView else {
            pendingChat = chat
            return
        }
        let safe = chat.filter { $0.isLetter || $0.isNumber }
        webView.evaluateJavaScript("window.aiStatusOpen && window.aiStatusOpen('\(safe)')")
    }

    func reload() {
        loaded = false
        webView?.load(URLRequest(url: baseURL))
    }

    private func build() {
        let config = WKWebViewConfiguration()
        // 화면 설정(고른 모델·필터·접힘 등)이 앱을 다시 켜도 남도록 기본 저장소를 쓴다. 서버 토큰은 매번 주소로 새로 받는다
        config.websiteDataStore = .default()
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.setValue(false, forKey: "drawsBackground")
        if #available(macOS 13.3, *) { web.isInspectable = true }

        let w = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1180, height: 800),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        w.title = "Pulse"
        w.isReleasedWhenClosed = false
        w.appearance = NSAppearance(named: .darkAqua)
        w.titlebarAppearsTransparent = true
        w.titleVisibility = .hidden
        // 제목 막대를 사이드바 색과 맞춘다
        w.backgroundColor = NSColor(srgbRed: 0.059, green: 0.063, blue: 0.078, alpha: 1)
        w.contentView = web
        w.minSize = NSSize(width: 860, height: 560)
        w.delegate = self
        if !w.setFrameUsingName("AIStatusChat") {
            w.setContentSize(NSSize(width: 1180, height: 800))
            w.center()
        }
        w.setFrameAutosaveName("AIStatusChat")
        window = w
        webView = web
        web.load(URLRequest(url: baseURL))
    }

    // 서버가 아직 안 떠 있으면(앱 시작 직후) 잠깐 뒤 다시 연다
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { [weak self] in self?.reload() }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loaded = true
        if let c = pendingChat {
            pendingChat = nil
            open(chat: c)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
        if url.host == host && url.port == port { return decisionHandler(.allow) }
        if url.scheme == "about" { return decisionHandler(.allow) }
        // 답변 속 링크 등은 기본 브라우저로
        if ["http", "https", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) }
        decisionHandler(.cancel)
    }

    // target=_blank 링크
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = navigationAction.request.url, ["http", "https"].contains(url.scheme ?? "") {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    // 화면의 confirm()·alert()를 macOS 대화 상자로
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.addButton(withTitle: "확인")
        a.addButton(withTitle: "취소")
        if let w = window {
            a.beginSheetModal(for: w) { completionHandler($0 == .alertFirstButtonReturn) }
        } else {
            completionHandler(a.runModal() == .alertFirstButtonReturn)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = NSAlert()
        a.messageText = message
        if let w = window {
            a.beginSheetModal(for: w) { _ in completionHandler() }
        } else {
            a.runModal()
            completionHandler()
        }
    }

    // 창을 닫으면 다시 메뉴바 앱(Dock에 안 보임)으로
    func windowWillClose(_ notification: Notification) {
        DispatchQueue.main.async { NSApp.setActivationPolicy(.accessory) }
    }
}
