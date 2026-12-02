// Pulse 메뉴바 앱
// `ai-status watch`를 자식 프로세스로 띄워 JSON 한 줄씩 받아 메뉴바에 표시하고,
// 작업이 완료되거나 입력을 기다리면 macOS 알림을 보낸다.
import AppKit
import SwiftUI
import UserNotifications

// MARK: - 데이터

struct Session: Decodable {
    let tool: String
    let key: String
    let title: String
    let cwd: String
    let project: String
    let branch: String?
    let worktree: String?
    let surface: String
    let state: String
    let stateSince: Double
    let lastActivityAt: Double
    let lastAction: String?
    let lastMessage: String?
    let subagents: Int?
    let pid: Int?
    let link: String?
    let prompt: String?
    let promptReply: String?
    let promptFull: String?
    let summary: String?
}

extension Session {
    /// “원래 명령” · 짧은 대답
    var commandText: String? {
        guard let p = prompt else { return nil }
        if let r = promptReply { return "“\(p)” · \(r)" }
        return "“\(p)”"
    }

    /// 마우스를 올렸을 때: 전체 명령 + 마지막 답변
    var hoverText: String {
        var parts: [String] = []
        if let f = promptFull { parts.append("명령\n\(f)") }
        if state == "done", let m = lastMessage { parts.append("결과\n\(m)") }
        if parts.isEmpty, let a = lastAction { parts.append(a) }
        return parts.isEmpty ? cwd : parts.joined(separator: "\n\n")
    }
}

/// 오케스트레이션 흐름(ai-status flow review) 요약
struct Flow: Decodable {
    let id: String
    let task: String
    let project: String
    let repo: String
    let worktree: String
    let branch: String
    /// running / awaiting_approval / failed / stopped
    let status: String
    /// setup / implement / review / fix / finished
    let step: String
    let round: Int
    let maxRounds: Int
    let activity: String?
    /// 마지막 리뷰 판정: pass / changes
    let verdict: String?
    let reviewSummary: String?
    let mustFix: Int
    let minor: Int
    let error: String?
    let diffStat: String?
    let startedAt: Double
    let updatedAt: Double
}

/// 흐름을 시작할 수 있는 저장소(최근 작업 순)
struct Repo: Decodable {
    let path: String
    let name: String
}

/// 서버가 앱에 시키는 일(표준 출력의 {"action": …} 줄)
struct ServerAction: Decodable {
    /// focus: 원래 앱으로 이동, chatDone: 채팅 답변 끝
    let action: String
    let key: String?
    let chatId: String?
    let title: String?
    let agent: String?
    let status: String?
}

struct Snapshot: Decodable {
    let at: Double
    let sessions: [Session]
    let conflicts: [String]
    /// AI 요약 상태: on / off(키 없음) / 오류 이름
    let ai: String?
    let flows: [Flow]?
    let repos: [Repo]?
}

enum Palette {
    static func hex(_ v: UInt32) -> NSColor {
        NSColor(srgbRed: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: 1)
    }
    static let green = hex(0x3CC48C)
    static let amber = hex(0xE5A23A)
    static let wait = hex(0xF0715F)
    static let claude = hex(0xE07A50)
    static let codex = hex(0x2BB58A)
    /// 메뉴바 점: 라이트·다크 어디서나 잘 보이는 밝은 코랄·청록
    static let claudeBright = hex(0xFF7A4D)
    static let codexBright = hex(0x2DD4BF)
}

let stateOrder = ["running", "waiting", "stale", "done"]

func stateIcon(_ s: String) -> (String, NSColor) {
    switch s {
    case "running": return ("●", Palette.green)
    case "waiting": return ("?", Palette.wait)
    case "done": return ("✓", Palette.amber)
    default: return ("◌", .secondaryLabelColor)
    }
}

func age(_ ms: Double) -> String {
    let s = max(0, Int((ms / 1000).rounded()))
    if s < 45 { return "방금" }
    let m = Int((Double(s) / 60).rounded())
    if m < 60 { return "\(m)m" }
    let h = Int((Double(m) / 60).rounded())
    if h < 48 { return "\(h)h" }
    return "\(Int((Double(h) / 24).rounded()))d"
}

func clip(_ s: String, _ n: Int) -> String {
    s.count > n ? String(s.prefix(n - 1)) + "…" : s
}

// MARK: - ai-status watch 프로세스

final class Watcher {
    private var process: Process?
    private var input: FileHandle?
    private var buffer = Data()
    private let node: String
    private let cli: String
    private let extraEnv: [String: String]
    private var stopping = false
    var onSnapshot: ((Snapshot) -> Void)?
    var onAction: ((ServerAction) -> Void)?

    init(node: String, cli: String, env: [String: String] = [:]) {
        self.node = node
        self.cli = cli
        extraEnv = env
    }

    func start() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        // serve: 지금까지의 watch 출력 + 채팅 화면 서버(127.0.0.1, 토큰 필요)
        p.arguments = [cli, "serve"]
        var env = ProcessInfo.processInfo.environment
        let nodeBin = (node as NSString).deletingLastPathComponent
        env["PATH"] = "\(nodeBin):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        for (k, v) in extraEnv { env[k] = v }
        p.environment = env
        let out = Pipe()
        let inp = Pipe()
        p.standardOutput = out
        p.standardInput = inp
        p.standardError = FileHandle.nullDevice
        out.fileHandleForReading.readabilityHandler = { [weak self] h in
            let d = h.availableData
            if d.isEmpty { return }
            DispatchQueue.main.async { self?.consume(d) }
        }
        p.terminationHandler = { [weak self] _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                guard let self, !self.stopping else { return }
                self.start()
            }
        }
        do {
            try p.run()
            process = p
            input = inp.fileHandleForWriting
            buffer = Data()
        } catch {
            DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in self?.start() }
        }
    }

    private func consume(_ d: Data) {
        buffer.append(d)
        while let nl = buffer.firstIndex(of: 0x0A) {
            let line = buffer[buffer.startIndex..<nl]
            buffer = Data(buffer[buffer.index(after: nl)...])
            let data = Data(line)
            if let a = try? JSONDecoder().decode(ServerAction.self, from: data) {
                onAction?(a)
            } else if let snap = try? JSONDecoder().decode(Snapshot.self, from: data) {
                onSnapshot?(snap)
            }
        }
    }

    func send(_ cmd: String) {
        guard let data = (cmd + "\n").data(using: .utf8) else { return }
        try? input?.write(contentsOf: data)
    }

    func stop() {
        stopping = true
        try? input?.close()
        process?.terminate()
    }
}

// MARK: - 앱

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, UNUserNotificationCenterDelegate {
    let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    let menu = NSMenu()
    var watcher: Watcher!
    var snapshot: Snapshot?
    var prevStates: [String: String] = [:]
    var primed = false
    var menuOpen = false
    var lastTitle = ""
    var useUN = false
    let launchedAt = Date().timeIntervalSince1970 * 1000
    var node = ""
    var cli = ""
    let model = StatusModel()
    var window: NSWindow?
    /// 채팅 화면 서버 포트와, 다른 웹페이지가 서버를 쓰지 못하게 하는 1회용 토큰(앱을 켤 때마다 새로)
    let serverPort = 47821
    let serverToken: String = {
        var bytes = [UInt8](repeating: 0, count: 24)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }()
    lazy var web = WebWindowController(port: serverPort, token: serverToken)

    var notifyEnabled: Bool {
        get { UserDefaults.standard.object(forKey: "notify") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "notify") }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        signal(SIGPIPE, SIG_IGN)
        let info = Bundle.main.infoDictionary ?? [:]
        node = info["AIStatusNode"] as? String ?? "/usr/local/bin/node"
        cli = info["AIStatusCLI"] as? String ?? ""

        // 메뉴바 정리 앱(Thaw 등)은 항목을 '앱 ID + 창 제목'으로 구분한다.
        // 고정 이름이 없으면 개수가 바뀔 때마다 새 항목으로 보고 숨김 구역에 넣을 수 있어 이름을 고정한다.
        statusItem.autosaveName = "AIStatus"
        statusItem.button?.font = NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .semibold)
        render()
        menu.delegate = self
        menu.autoenablesItems = false
        statusItem.menu = menu

        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound]) { granted, _ in
            DispatchQueue.main.async { self.useUN = granted }
        }
        // 시스템 설정에서 알림을 켜고 끄면 앱으로 돌아올 때 다시 확인한다
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.refreshNotifyPermission()
        }

        model.onOpen = { [weak self] key in self?.focus(key) }
        model.onAck = { [weak self] key in self?.watcher.send("ack \(key)") }
        model.onAckAll = { [weak self] in self?.watcher.send("ackall") }
        model.onReveal = { [weak self] key in
            if let s = self?.session(key) { NSWorkspace.shared.open(URL(fileURLWithPath: s.cwd)) }
        }
        model.onFlowOpen = { [weak self] id in self?.runCLI(["flow", "open", id]) }
        model.onFlowReveal = { [weak self] id in
            if let f = self?.snapshot?.flows?.first(where: { $0.id == id }) {
                NSWorkspace.shared.open(URL(fileURLWithPath: f.worktree))
            }
        }
        model.onFlowHide = { [weak self] id in self?.watcher.send("flow-hide \(id)") }
        model.onFlowDiscard = { [weak self] id in self?.confirmDiscard(id) }
        model.onFlowStart = { [weak self] repo, task in
            // 백그라운드로 시작하고 바로 돌아온다. 카드는 다음 스냅샷(1.5초 안)에 나타난다
            self?.runCLI(["flow", "review", task, "--repo", repo, "--detach"])
        }
        installMainMenu()

        watcher = Watcher(node: node, cli: cli, env: ["AI_STATUS_TOKEN": serverToken, "AI_STATUS_PORT": String(serverPort)])
        watcher.onSnapshot = { [weak self] snap in self?.apply(snap) }
        watcher.onAction = { [weak self] a in self?.handle(a) }
        watcher.start()
    }

    func applicationWillTerminate(_ notification: Notification) {
        watcher?.stop()
    }

    // MARK: 상태 반영

    func apply(_ snap: Snapshot) {
        if primed {
            for s in snap.sessions {
                let prev = prevStates[s.key]
                let fresh = prev != nil || s.stateSince > launchedAt
                if s.state == "done" && prev != "done" && fresh { notify(s, kind: "done") }
                if s.state == "waiting" && prev != "waiting" && fresh { notify(s, kind: "waiting") }
            }
        }
        primed = true
        prevStates = Dictionary(snap.sessions.map { ($0.key, $0.state) }, uniquingKeysWith: { a, _ in a })
        snapshot = snap
        model.snapshot = snap
        model.now = Date().timeIntervalSince1970 * 1000
        render()
        if menuOpen { rebuildMenu() }
    }

    func render() {
        // 진행 중(실행·입력 대기·응답 없음)만 센다. 완료는 메뉴바에 표시하지 않는다
        let list = snapshot?.sessions ?? []
        let active = list.filter { $0.state == "running" || $0.state == "waiting" || $0.state == "stale" }
        let claude = active.filter { $0.tool == "claude" }.count
        let codex = active.filter { $0.tool == "codex" }.count
        let key = "c\(claude)x\(codex)"
        // 바뀔 때만 다시 그린다. 1.5초마다 같은 그림을 다시 넣으면 macOS가 항목을 다시 배치해서
        // 메뉴바 정리 앱(Thaw 등)이 옮긴 위치를 되돌려 버린다("macOS put it back")
        guard key != lastTitle else { return }
        lastTitle = key
        guard let button = statusItem.button else { return }
        button.title = ""
        button.attributedTitle = NSAttributedString(string: "")
        button.imagePosition = .imageOnly
        button.image = Self.statusImage(claude: claude, codex: codex)
        button.setAccessibilityTitle("Pulse")
        button.setAccessibilityValue(claude + codex == 0 ? "진행 중인 작업 없음" : "Claude Code \(claude)개, Codex \(codex)개 진행 중")
        button.toolTip = claude + codex == 0 ? "Pulse · 진행 중인 작업 없음" : "Pulse · Claude Code \(claude) · Codex \(codex) 진행 중"
    }

    /// 메뉴바 그림: 심장 박동 아이콘 + (진행 중이면) 에이전트 색 점과 개수.
    /// 그리는 시점의 메뉴바 밝기(라이트·다크·배경 색)에 맞춰 아이콘·숫자 색이 정해지도록 drawingHandler로 그린다
    static func statusImage(claude: Int, codex: Int) -> NSImage {
        let h: CGFloat = 18
        let font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .semibold)
        let symbolConfig = NSImage.SymbolConfiguration(pointSize: 13, weight: .semibold)
        let symbol = NSImage(systemSymbolName: "waveform.path.ecg", accessibilityDescription: "Pulse")?
            .withSymbolConfiguration(symbolConfig)
        let iconW: CGFloat = symbol?.size.width ?? 16
        var items: [(Int, NSColor)] = []
        if claude > 0 { items.append((claude, Palette.claudeBright)) }
        if codex > 0 { items.append((codex, Palette.codexBright)) }
        let dot: CGFloat = 7
        let texts = items.map { NSAttributedString(string: "\($0.0)", attributes: [.font: font]) }
        var w = iconW
        for s in texts { w += 5 + dot + 3 + ceil(s.size().width) }
        let img = NSImage(size: NSSize(width: ceil(w), height: h), flipped: false) { _ in
            let fg = NSColor.labelColor
            // 아이콘: 메뉴바 글자색으로 칠한다(진행 중이면 살짝 더 진하게)
            if let s = symbol {
                let r = NSRect(x: 0, y: (h - s.size.height) / 2, width: s.size.width, height: s.size.height)
                s.draw(in: r)
                fg.withAlphaComponent(items.isEmpty ? 0.85 : 1).set()
                r.fill(using: .sourceAtop)
            }
            var x = iconW
            for (i, item) in items.enumerated() {
                x += 5
                // 에이전트 색 점: 안쪽은 밝게, 바깥은 은은한 테두리
                let d = NSRect(x: x, y: (h - dot) / 2, width: dot, height: dot)
                item.1.setFill()
                NSBezierPath(ovalIn: d).fill()
                item.1.withAlphaComponent(0.35).setStroke()
                let ring = NSBezierPath(ovalIn: d.insetBy(dx: -1, dy: -1))
                ring.lineWidth = 1
                ring.stroke()
                x += dot + 3
                let s = NSAttributedString(string: "\(item.0)", attributes: [.font: font, .foregroundColor: fg])
                let sz = s.size()
                s.draw(at: NSPoint(x: x, y: (h - sz.height) / 2))
                x += ceil(texts[i].size().width)
            }
            return true
        }
        img.isTemplate = false
        return img
    }

    // MARK: 메뉴

    func menuWillOpen(_ menu: NSMenu) {
        menuOpen = true
        rebuildMenu()
    }

    func menuDidClose(_ menu: NSMenu) {
        menuOpen = false
    }

    func rebuildMenu() {
        menu.removeAllItems()
        let now = Date().timeIntervalSince1970 * 1000
        let tab = NSMutableParagraphStyle()
        tab.tabStops = [NSTextTab(textAlignment: .right, location: 380)]

        guard let snap = snapshot else {
            menu.addItem(plain("상태를 불러오는 중…"))
            addFooter(done: 0)
            return
        }

        for (tool, label, color) in [("claude", "Claude Code", Palette.claude), ("codex", "Codex", Palette.codex)] {
            let list = snap.sessions.filter { $0.tool == tool }.sorted {
                let a = stateOrder.firstIndex(of: $0.state) ?? 9
                let b = stateOrder.firstIndex(of: $1.state) ?? 9
                return a != b ? a < b : $0.lastActivityAt > $1.lastActivityAt
            }
            let active = list.filter { $0.state != "done" }.count
            let done = list.count - active
            let header = NSMutableAttributedString(
                string: "▌\(label)",
                attributes: [.foregroundColor: color, .font: NSFont.boldSystemFont(ofSize: 13)]
            )
            header.append(NSAttributedString(
                string: "   ● \(active) · ✓ \(done)",
                attributes: [.foregroundColor: NSColor.secondaryLabelColor, .font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .regular)]
            ))
            let h = NSMenuItem(title: label, action: nil, keyEquivalent: "")
            h.attributedTitle = header
            h.isEnabled = false
            menu.addItem(h)

            if list.isEmpty {
                menu.addItem(plain("   진행 중이거나 완료된 작업 없음"))
            }
            for s in list {
                let (icon, ic) = stateIcon(s.state)
                let elapsed = age(now - (s.state == "stale" ? s.lastActivityAt : s.stateSince))
                let when = s.state == "done" ? (elapsed == "방금" ? "방금 완료" : "\(elapsed) 전") : s.state == "stale" ? "\(elapsed) 조용" : elapsed
                let title = NSMutableAttributedString(string: "\(icon) ", attributes: [.foregroundColor: ic, .paragraphStyle: tab])
                title.append(NSAttributedString(
                    string: clip(s.title, 38),
                    attributes: [
                        .foregroundColor: s.state == "done" ? Palette.amber : NSColor.labelColor,
                        .font: NSFont.systemFont(ofSize: 13, weight: s.state == "running" ? .semibold : .regular),
                        .paragraphStyle: tab,
                    ]
                ))
                title.append(NSAttributedString(
                    string: "\t\(when)",
                    attributes: [.foregroundColor: s.state == "done" ? Palette.amber : s.state == "running" ? Palette.green : NSColor.secondaryLabelColor, .paragraphStyle: tab]
                ))
                let item = NSMenuItem(title: s.title, action: #selector(clickSession(_:)), keyEquivalent: "")
                item.target = self
                item.attributedTitle = title
                item.representedObject = s.key
                var sub = [s.project, s.branch ?? s.worktree].compactMap { $0 }.joined(separator: " › ")
                if s.surface == "cli" { sub += " · cli" }
                if let n = s.subagents, n > 0 { sub += " · 서브에이전트 \(n)" }
                if s.state == "running" || s.state == "waiting" {
                    if let c = s.commandText { sub += "\n\(clip(c, 70)) \(s.state == "running" ? "진행 중" : "답변 기다리는 중")" }
                    else if let a = s.lastAction { sub += "\n↳ \(clip(a, 60))" }
                }
                if s.state == "done" {
                    if let c = s.commandText { sub += "\n\(clip(c, 70))" }
                    if let m = s.summary ?? s.lastMessage { sub += "\n→ \(clip(m, 70))" }
                }
                item.subtitle = sub
                item.toolTip = s.hoverText
                menu.addItem(item)
            }
            menu.addItem(.separator())
        }

        for c in snap.conflicts {
            let w = NSMenuItem(title: c, action: nil, keyEquivalent: "")
            w.attributedTitle = NSAttributedString(string: "▲ \(c)에서 두 도구가 동시에 작업 중", attributes: [.foregroundColor: NSColor.systemRed])
            w.isEnabled = false
            menu.addItem(w)
        }
        if !snap.conflicts.isEmpty { menu.addItem(.separator()) }

        addFooter(done: snap.sessions.filter { $0.state == "done" }.count)
    }

    func plain(_ s: String) -> NSMenuItem {
        let i = NSMenuItem(title: s, action: nil, keyEquivalent: "")
        i.isEnabled = false
        return i
    }

    func action(_ title: String, _ sel: Selector, key: String = "") -> NSMenuItem {
        let i = NSMenuItem(title: title, action: sel, keyEquivalent: key)
        i.target = self
        return i
    }

    func addFooter(done: Int) {
        menu.addItem(action("Pulse 열기 (채팅)", #selector(showWindow), key: "o"))
        if done > 0 { menu.addItem(action("완료 \(done)건 모두 확인", #selector(ackAll))) }
        menu.addItem(action("대시보드 열기 (Ghostty)", #selector(openDashboard), key: "d"))
        let n = action("완료·입력 대기 알림", #selector(toggleNotify))
        n.state = notifyEnabled ? .on : .off
        menu.addItem(n)
        if notifyEnabled && !useUN {
            // macOS 알림 권한이 꺼져 있으면 알림이 안 간다. 설정 화면으로 바로 보낸다
            menu.addItem(action("    ⚠︎ 알림 권한 꺼짐 — 시스템 설정 열기", #selector(openNotifySettings)))
        }
        // AI 요약은 키가 등록돼 켜져 있을 때만 상태를 보여 준다(꺼져 있으면 메뉴에 아무것도 안 나옴)
        let aiState = snapshot?.ai ?? "disabled"
        if aiState != "off" && aiState != "disabled" {
            let aiText: String
            switch aiState {
            case "on": aiText = "AI 요약: 켜짐"
            case "invalid_api_key": aiText = "AI 요약: API 키가 올바르지 않음"
            case "rate_limited": aiText = "AI 요약: 요청 한도 초과, 잠시 후 다시 시도"
            default: aiText = "AI 요약: 오류 (\(aiState)), 규칙 요약으로 표시 중"
            }
            menu.addItem(plain(aiText))
        }
        let anim = action("현황 창 애니메이션", #selector(toggleAnimations))
        anim.state = (UserDefaults.standard.object(forKey: "animations") as? Bool ?? true) ? .on : .off
        menu.addItem(anim)
        let login = action("로그인 시 자동 실행", #selector(toggleLogin))
        login.state = loginEnabled ? .on : .off
        menu.addItem(login)
        menu.addItem(.separator())
        menu.addItem(action("종료", #selector(quit), key: "q"))
    }

    // MARK: 동작

    func session(_ key: String) -> Session? {
        snapshot?.sessions.first { $0.key == key }
    }

    /// 그 세션이 있는 곳으로 정확히 이동한다. 완료 상태면 확인 처리도 한다.
    /// - 데스크톱 앱: 딥링크(claude://code/continue?session=local_… / codex://threads/…)로 해당 세션을 연다
    /// - CLI: 세션 프로세스의 터미널(tty)을 찾아 Ghostty의 그 탭·분할 창에 포커스한다
    func focus(_ key: String) {
        guard let s = session(key) else { return }
        if s.state == "done" { watcher.send("ack \(key)") }

        if s.surface == "cli" {
            if let tty = terminalTTY(for: s), focusGhostty(tty: tty) { return }
            activate("com.mitchellh.ghostty")
            return
        }
        if let link = s.link, let url = URL(string: link), NSWorkspace.shared.open(url) { return }
        activate(s.tool == "claude" ? "com.anthropic.claudefordesktop" : "com.openai.codex")
    }

    func activate(_ bundle: String) {
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) {
            NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
        }
    }

    /// 명령을 실행해 표준 출력을 돌려준다
    func run(_ path: String, _ args: [String]) -> String {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: path)
        p.arguments = args
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return "" }
        let data = out.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        return String(data: data, encoding: .utf8) ?? ""
    }

    func ttyOf(pid: Int) -> String? {
        let t = run("/bin/ps", ["-o", "tty=", "-p", String(pid)]).trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty || t.hasPrefix("?") ? nil : "/dev/\(t)"
    }

    /// CLI 세션이 돌고 있는 터미널 장치
    func terminalTTY(for s: Session) -> String? {
        if s.tool == "claude", let pid = s.pid { return ttyOf(pid: pid) }
        // Codex CLI는 스레드와 프로세스가 직접 연결돼 있지 않아, 같은 폴더에서 도는 codex 프로세스를 찾는다
        let rows = run("/bin/ps", ["-axo", "pid=,tty=,comm="]).split(separator: "\n")
        for row in rows {
            let cols = row.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
            guard cols.count == 3, cols[1] != "??", (cols[2] as Substring).hasSuffix("codex"), let pid = Int(cols[0]) else { continue }
            let cwd = run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"])
                .split(separator: "\n").first { $0.hasPrefix("n") }.map { String($0.dropFirst()) }
            if cwd == s.cwd { return "/dev/\(cols[1])" }
        }
        return nil
    }

    /// Ghostty에서 그 tty를 쓰는 터미널에 포커스(처음 한 번 macOS가 Ghostty 제어 허용을 묻는다)
    func focusGhostty(tty: String) -> Bool {
        let src = """
        tell application id "com.mitchellh.ghostty"
          set found to (every terminal whose tty is "\(tty)")
          if (count of found) is 0 then return false
          focus (item 1 of found)
          activate
          return true
        end tell
        """
        var err: NSDictionary?
        let result = NSAppleScript(source: src)?.executeAndReturnError(&err)
        return err == nil && result?.booleanValue == true
    }

    @objc func clickSession(_ sender: NSMenuItem) {
        if let key = sender.representedObject as? String { focus(key) }
    }

    @objc func ackAll() {
        watcher.send("ackall")
    }

    func runCLI(_ args: [String]) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = [cli] + args
        var env = ProcessInfo.processInfo.environment
        // nvm에 설치한 claude를 찾도록 Node가 있는 bin 폴더도 넣는다
        let nodeBin = (node as NSString).deletingLastPathComponent
        env["PATH"] = "\(nodeBin):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        p.environment = env
        try? p.run()
    }

    /// 흐름의 워크트리·브랜치 삭제는 변경 내용이 사라지므로 한 번 묻는다
    func confirmDiscard(_ id: String) {
        guard let f = snapshot?.flows?.first(where: { $0.id == id }) else { return }
        let a = NSAlert()
        a.messageText = "흐름 \(f.id)를 지울까요?"
        a.informativeText = "워크트리(\(f.worktree))와 브랜치 \(f.branch)를 지웁니다. 커밋하지 않은 변경 내용도 함께 사라지고 되돌릴 수 없어요."
        a.alertStyle = .warning
        a.addButton(withTitle: "지우기")
        a.addButton(withTitle: "취소")
        NSApp.activate(ignoringOtherApps: true)
        if a.runModal() == .alertFirstButtonReturn { runCLI(["flow", "discard", id]) }
    }

    @objc func openDashboard() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = [cli, "open"]
        try? p.run()
    }

    @objc func toggleAnimations() {
        let on = UserDefaults.standard.object(forKey: "animations") as? Bool ?? true
        UserDefaults.standard.set(!on, forKey: "animations")
        // 화면을 다시 그리도록 모델을 건드린다
        model.animating.toggle()
        model.animating = window?.occlusionState.contains(.visible) ?? true
    }

    @objc func toggleNotify() {
        notifyEnabled.toggle()
    }

    @objc func openNotifySettings() {
        let id = Bundle.main.bundleIdentifier ?? "local.ai-status.menubar"
        let urls = ["x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(id)",
                    "x-apple.systempreferences:com.apple.preference.notifications"]
        for u in urls { if let url = URL(string: u), NSWorkspace.shared.open(url) { return } }
    }

    func refreshNotifyPermission() {
        UNUserNotificationCenter.current().getNotificationSettings { st in
            let ok = st.authorizationStatus == .authorized || st.authorizationStatus == .provisional
            DispatchQueue.main.async { self.useUN = ok }
        }
    }

    /// 로그인 시 자동 실행: 애드혹 서명 앱은 SMAppService 등록이 막힐 수 있어
    /// ~/Library/LaunchAgents에 `open -g -b <번들 ID>`를 실행하는 LaunchAgent를 둔다
    static let agentURL = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/LaunchAgents/local.ai-status.menubar.plist")

    var loginEnabled: Bool { FileManager.default.fileExists(atPath: AppDelegate.agentURL.path) }

    @objc func toggleLogin() {
        do {
            if loginEnabled {
                try FileManager.default.removeItem(at: AppDelegate.agentURL)
            } else {
                let plist: [String: Any] = [
                    "Label": "local.ai-status.menubar",
                    "ProgramArguments": ["/usr/bin/open", "-g", "-b", "local.ai-status.menubar"],
                    "RunAtLoad": true,
                ]
                let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
                try FileManager.default.createDirectory(at: AppDelegate.agentURL.deletingLastPathComponent(), withIntermediateDirectories: true)
                try data.write(to: AppDelegate.agentURL)
            }
        } catch {
            let a = NSAlert()
            a.messageText = "로그인 항목을 바꾸지 못했어요"
            a.informativeText = error.localizedDescription
            a.runModal()
        }
    }

    /// 채팅 창(React 화면). 진행 중·완료 세션과 오케스트레이션은 왼쪽 사이드바에 있다
    @objc func showWindow() {
        web.show()
    }

    /// 예전 SwiftUI 현황 창(카드형 대시보드)
    @objc func showStatusBoard() {
        if window == nil {
            let w = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 1040, height: 680),
                styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            w.title = "Pulse"
            w.isReleasedWhenClosed = false
            // 다크 전용: 투명 제목 막대 위로 오로라 배경이 이어지게
            w.appearance = NSAppearance(named: .darkAqua)
            w.titlebarAppearsTransparent = true
            w.titleVisibility = .hidden
            w.backgroundColor = NSColor(srgbRed: 0.027, green: 0.031, blue: 0.047, alpha: 1)
            w.isMovableByWindowBackground = true
            w.contentView = NSHostingView(rootView: StatusView(model: model))
            w.minSize = NSSize(width: 820, height: 520)
            if !w.setFrameUsingName("AIStatusMain") || w.frame.width < 900 || w.frame.height < 600 {
                w.setContentSize(NSSize(width: 1120, height: 760))
                w.center()
            }
            w.setFrameAutosaveName("AIStatusMain")
            window = w
            // 창이 화면에 안 보이면(가려짐·최소화·닫힘) 애니메이션을 멈춘다
            NotificationCenter.default.addObserver(forName: NSWindow.didChangeOcclusionStateNotification, object: w, queue: .main) { [weak self] _ in
                self?.model.animating = w.occlusionState.contains(.visible)
            }
        }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }

    /// 이미 실행 중일 때 Finder·Spotlight·`ai-status menubar`로 다시 열면 현황 창을 띄운다
    func handle(_ a: ServerAction) {
        switch a.action {
        case "focus":
            if let k = a.key { focus(k) }
        case "chatDone":
            // 채팅 창을 보고 있으면 알리지 않는다
            guard notifyEnabled, useUN, !web.isKey, let chatId = a.chatId else { return }
            let tool = a.agent == "codex" ? "Codex" : "Claude Code"
            let c = UNMutableNotificationContent()
            c.title = a.status == "error" ? "⚠︎ \(tool) 답변 오류" : "✓ \(tool) 답변 완료"
            c.body = a.title ?? ""
            c.sound = .default
            c.userInfo = ["chatId": chatId]
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: "chat-\(chatId)-\(Date().timeIntervalSince1970)", content: c, trigger: nil))
        default:
            break
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showWindow()
        return true
    }

    /// 메뉴바 전용 앱이라 메인 메뉴가 보이진 않지만, ⌘W·⌘Q 같은 단축키가 동작하도록 만들어 둔다
    func installMainMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(NSMenuItem(title: "Pulse 종료", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        appItem.submenu = appMenu
        main.addItem(appItem)
        // 채팅 입력칸에서 ⌘C·⌘V·⌘Z가 동작하려면 편집 메뉴가 있어야 한다
        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "편집")
        editMenu.addItem(NSMenuItem(title: "실행 취소", action: Selector(("undo:")), keyEquivalent: "z"))
        let redo = NSMenuItem(title: "다시 실행", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redo)
        editMenu.addItem(.separator())
        editMenu.addItem(NSMenuItem(title: "오려두기", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: "복사하기", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: "붙여넣기", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        editMenu.addItem(NSMenuItem(title: "전체 선택", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))
        editItem.submenu = editMenu
        main.addItem(editItem)
        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "보기")
        let reload = NSMenuItem(title: "새로 고침", action: #selector(reloadWeb), keyEquivalent: "r")
        reload.target = self
        viewMenu.addItem(reload)
        let board = NSMenuItem(title: "예전 현황 창", action: #selector(showStatusBoard), keyEquivalent: "")
        board.target = self
        viewMenu.addItem(board)
        viewItem.submenu = viewMenu
        main.addItem(viewItem)
        let winItem = NSMenuItem()
        let winMenu = NSMenu(title: "윈도우")
        winMenu.addItem(NSMenuItem(title: "닫기", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"))
        winMenu.addItem(NSMenuItem(title: "최소화", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m"))
        winItem.submenu = winMenu
        main.addItem(winItem)
        NSApp.mainMenu = main
    }

    @objc func reloadWeb() {
        web.reload()
    }

    @objc func quit() {
        NSApp.terminate(nil)
    }

    // MARK: 알림

    func notify(_ s: Session, kind: String) {
        guard notifyEnabled else { return }
        let tool = s.tool == "claude" ? "Claude Code" : "Codex"
        let title = kind == "done" ? "✓ \(tool) 작업 완료" : "? \(tool) 입력 필요"
        // 완료: 결과 요약, 입력 대기: 내린 명령
        let body = (kind == "done" ? (s.summary ?? s.lastMessage) : (s.commandText ?? s.lastAction)) ?? s.project
        // 권한이 없으면 보내지 않는다. 예전에는 AppleScript 알림으로 대신 보냈는데, 그 알림은
        // Script Editor 이름으로 나가서 누르면 Script Editor가 켜졌다
        refreshNotifyPermission()
        if useUN {
            let c = UNMutableNotificationContent()
            c.title = title
            c.subtitle = s.title
            c.body = body
            c.sound = .default
            c.userInfo = ["key": s.key]
            let id = "\(s.key)-\(kind)-\(Int(s.stateSince))"
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: c, trigger: nil))
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        let info = response.notification.request.content.userInfo
        if let chatId = info["chatId"] as? String {
            DispatchQueue.main.async { self.web.show(chat: chatId) }
        } else if let key = info["key"] as? String {
            DispatchQueue.main.async { self.focus(key) }
        }
        completionHandler()
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
