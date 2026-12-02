// 현황 창: Claude Code / Codex 두 열에 진행 중·완료 작업을 카드로 크게 보여준다.
// 디자인: 다크 전용. 거의 검은 캔버스 + 뒤쪽 오로라 글로우(Claude 코랄 · Codex 청록 · 보라),
// 차분한 유리 패널, 상태에만 색을 쓰고 진행 중 항목은 1.6초 주기로 맥박처럼 빛난다.
// 명령줄 도구(CLT)에는 SwiftUI 매크로 플러그인이 없어 @State 없이 모델과 TimelineView만 쓴다.
import AppKit
import SwiftUI

final class StatusModel: ObservableObject {
    @Published var snapshot: Snapshot?
    @Published var now = Date().timeIntervalSince1970 * 1000
    /// 마우스가 올라간 카드
    @Published var hoveredKey: String?
    /// 창이 가려지거나 최소화되면 애니메이션을 멈춘다
    @Published var animating = true
    /// 테스트 렌더링용: false면 ScrollView 없이 그린다
    var scrolls = true
    var onOpen: (String) -> Void = { _ in }
    var onAck: (String) -> Void = { _ in }
    var onAckAll: () -> Void = {}
    var onReveal: (String) -> Void = { _ in }
    var onFlowOpen: (String) -> Void = { _ in }
    var onFlowReveal: (String) -> Void = { _ in }
    var onFlowHide: (String) -> Void = { _ in }
    var onFlowDiscard: (String) -> Void = { _ in }
    /// (저장소 경로, 지시)
    var onFlowStart: (String, String) -> Void = { _, _ in }
    /// 흐름 입력칸에 쓰는 중인 지시와 고른 저장소
    @Published var flowDraft = ""
    @Published var flowRepo = ""
}

// MARK: - 테마

enum Theme {
    static func c(_ v: UInt32, _ a: Double = 1) -> Color {
        Color(.sRGB, red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255, opacity: a)
    }
    static let canvas = c(0x07080C)
    static let panel = c(0x0D0F15, 0.78)
    static let card = c(0x131620, 0.92)
    static let cardHover = c(0x181C28, 0.96)
    static let hairline = Color.white.opacity(0.07)
    static let text = c(0xECEEF4)
    static let text2 = c(0xA4AABA)
    static let text3 = c(0x6E7587)

    static let claude = c(0xFF7A4D)
    static let codex = c(0x2DD4BF)
    static let violet = c(0x8B5CF6)

    static let running = c(0x34D399)
    static let waiting = c(0xFB7185)
    static let done = c(0xFBBF24)
    static let stale = c(0x7C8496)

    static func ns(_ v: UInt32) -> NSColor {
        NSColor(srgbRed: CGFloat((v >> 16) & 0xFF) / 255, green: CGFloat((v >> 8) & 0xFF) / 255, blue: CGFloat(v & 0xFF) / 255, alpha: 1)
    }
    static let codexNS = ns(0x2DD4BF)
    static func nsState(_ s: String) -> NSColor {
        switch s {
        case "running": return ns(0x34D399)
        case "waiting": return ns(0xFB7185)
        case "done": return ns(0xFBBF24)
        default: return ns(0x7C8496)
        }
    }

    static func state(_ s: String) -> Color {
        switch s {
        case "running": return running
        case "waiting": return waiting
        case "done": return done
        default: return stale
        }
    }

    /// 손쉬운 사용의 '동작 줄이기'가 켜져 있거나 메뉴에서 애니메이션을 끄면 정지 화면으로 그린다
    static var reduceMotion: Bool {
        NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            || (UserDefaults.standard.object(forKey: "animations") as? Bool) == false
    }
}

private let sectionTitle: [String: String] = [
    "running": "실행 중",
    "waiting": "입력 대기",
    "stale": "응답 없음",
    "done": "완료 · 확인 전",
]

// MARK: - 배경

struct AuroraBackground: View {
    var body: some View {
        ZStack {
            Theme.canvas
            // 점 격자: 아주 옅게
            Canvas { ctx, size in
                let step: CGFloat = 22
                var y: CGFloat = 0
                while y < size.height {
                    var x: CGFloat = 0
                    while x < size.width {
                        ctx.fill(Path(ellipseIn: CGRect(x: x, y: y, width: 1.4, height: 1.4)), with: .color(.white.opacity(0.045)))
                        x += step
                    }
                    y += step
                }
            }
            GeometryReader { g in
                let w = g.size.width
                let h = g.size.height
                ZStack {
                    RadialGradient(colors: [Theme.claude.opacity(0.34), .clear], center: .center, startRadius: 0, endRadius: w * 0.42)
                        .frame(width: w * 0.9, height: w * 0.9)
                        .position(x: w * 0.12, y: -h * 0.05)
                    RadialGradient(colors: [Theme.codex.opacity(0.28), .clear], center: .center, startRadius: 0, endRadius: w * 0.42)
                        .frame(width: w * 0.9, height: w * 0.9)
                        .position(x: w * 0.9, y: h * 0.02)
                    RadialGradient(colors: [Theme.violet.opacity(0.22), .clear], center: .center, startRadius: 0, endRadius: w * 0.45)
                        .frame(width: w * 1.0, height: w * 1.0) // 정사각 프레임: 끝 반경보다 커야 가장자리에 경계선이 안 생긴다
                        .position(x: w * 0.5, y: h * 1.08)
                }
            }
        }
        .ignoresSafeArea()
    }
}

// MARK: - 전체 화면

struct StatusView: View {
    @ObservedObject var model: StatusModel

    private var sessions: [Session] { model.snapshot?.sessions ?? [] }
    private func count(_ states: Set<String>) -> Int { sessions.filter { states.contains($0.state) }.count }

    var body: some View {
        ZStack {
            AuroraBackground()
            VStack(spacing: 18) {
                header
                if let c = model.snapshot?.conflicts, !c.isEmpty { conflictBanner(c) }
                FlowStrip(flows: model.snapshot?.flows ?? [], model: model)
                HStack(alignment: .top, spacing: 18) {
                    ToolColumn(tool: "claude", label: "Claude Code", symbol: "sparkles", tint: Theme.claude, model: model)
                    ToolColumn(tool: "codex", label: "Codex", symbol: "chevron.left.forwardslash.chevron.right", tint: Theme.codex, model: model)
                }
            }
            .padding(.horizontal, 22)
            .padding(.top, 40) // 투명 제목 막대(신호등 버튼) 아래부터
            .padding(.bottom, 22)
        }
        .frame(minWidth: 820, minHeight: 520)
        .environment(\.colorScheme, .dark)
    }

    private var header: some View {
        let running = count(["running", "stale"])
        let waiting = count(["waiting"])
        let done = count(["done"])
        return HStack(alignment: .center, spacing: 14) {
            ZStack {
                RoundedRectangle(cornerRadius: 11)
                    .fill(LinearGradient(colors: [Theme.claude, Theme.violet, Theme.codex], startPoint: .topLeading, endPoint: .bottomTrailing))
                    .frame(width: 40, height: 40)
                    .shadow(color: Theme.violet.opacity(0.55), radius: 14)
                Image(systemName: "waveform.path.ecg")
                    .font(.system(size: 19, weight: .bold))
                    .foregroundStyle(.white)
            }
            VStack(alignment: .leading, spacing: 3) {
                Text("Pulse")
                    .font(.system(size: 22, weight: .heavy, design: .rounded))
                    .foregroundStyle(LinearGradient(colors: [.white, Theme.text2], startPoint: .top, endPoint: .bottom))
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    HStack(spacing: 6) {
                        Circle().fill(Theme.running).frame(width: 7, height: 7)
                            .shadow(color: Theme.running, radius: 4)
                        Text("LIVE")
                            .font(.system(size: 10.5, weight: .heavy, design: .rounded))
                            .tracking(1.6)
                            .foregroundStyle(Theme.running)
                        Text(ctx.date.formatted(date: .omitted, time: .shortened))
                            .font(.system(size: 11, weight: .medium).monospacedDigit())
                            .foregroundStyle(Theme.text3)
                    }
                }
            }
            Spacer(minLength: 20)
            StatTile(value: running, label: "실행 중", symbol: "bolt.fill", tint: Theme.running)
            if waiting > 0 { StatTile(value: waiting, label: "입력 대기", symbol: "hand.raised.fill", tint: Theme.waiting) }
            StatTile(value: done, label: "완료", symbol: "checkmark.seal.fill", tint: Theme.done)
            // 통계 타일과 같은 높이·모서리·구성(아이콘 원 + 두 줄)으로 맞춘 동작 타일
            Button(action: { model.onAckAll() }) {
                HStack(spacing: 10) {
                    Image(systemName: "checkmark.circle")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(done > 0 ? Theme.canvas : Theme.text3)
                        .frame(width: 28, height: 28)
                        .background(Circle().fill(done > 0 ? Theme.done : Theme.text3.opacity(0.14)))
                    VStack(alignment: .leading, spacing: 1) {
                        Text("모두 확인")
                            .font(.system(size: 13.5, weight: .bold))
                            .foregroundStyle(done > 0 ? Theme.text : Theme.text3)
                        Text(done > 0 ? "완료 \(done)건 정리" : "정리할 완료 없음")
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(Theme.text3)
                    }
                }
                .padding(.leading, 10)
                .padding(.trailing, 16)
                .frame(height: 52)
                .background(RoundedRectangle(cornerRadius: 14).fill(done > 0 ? Theme.done.opacity(0.10) : Theme.panel))
                .overlay(
                    RoundedRectangle(cornerRadius: 14)
                        .stroke(done > 0 ? Theme.done.opacity(0.55) : Theme.hairline, lineWidth: 1)
                )
                .contentShape(RoundedRectangle(cornerRadius: 14))
            }
            .buttonStyle(.plain)
            .disabled(done == 0)
        }
    }

    private func conflictBanner(_ c: [String]) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
            Text("\(c.joined(separator: ", "))에서 Claude Code와 Codex가 동시에 작업 중")
            Spacer()
        }
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(Theme.waiting)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(RoundedRectangle(cornerRadius: 12).fill(Theme.waiting.opacity(0.10)))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.waiting.opacity(0.45), lineWidth: 1))
    }
}

struct StatTile: View {
    let value: Int
    let label: String
    let symbol: String
    let tint: Color

    var body: some View {
        let on = value > 0
        HStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(on ? tint : Theme.text3)
                .frame(width: 28, height: 28)
                .background(Circle().fill((on ? tint : Theme.text3).opacity(0.14)))
            VStack(alignment: .leading, spacing: 0) {
                Text("\(value)")
                    .font(.system(size: 22, weight: .bold, design: .rounded).monospacedDigit())
                    .foregroundStyle(on ? Theme.text : Theme.text3)
                Text(label)
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(Theme.text3)
            }
        }
        .padding(.leading, 10)
        .padding(.trailing, 16)
        .frame(height: 52)
        .background(RoundedRectangle(cornerRadius: 14).fill(Theme.panel))
        .overlay(
            RoundedRectangle(cornerRadius: 14)
                .stroke(LinearGradient(colors: [on ? tint.opacity(0.6) : Theme.hairline, Theme.hairline], startPoint: .top, endPoint: .bottom), lineWidth: 1)
        )
        .shadow(color: on ? tint.opacity(0.28) : .clear, radius: 14)
    }
}

// MARK: - 도구 열

struct ToolColumn: View {
    let tool: String
    let label: String
    let symbol: String
    let tint: Color
    @ObservedObject var model: StatusModel

    private var list: [Session] {
        (model.snapshot?.sessions ?? []).filter { $0.tool == tool }.sorted {
            let a = stateOrder.firstIndex(of: $0.state) ?? 9
            let b = stateOrder.firstIndex(of: $1.state) ?? 9
            return a != b ? a < b : $0.lastActivityAt > $1.lastActivityAt
        }
    }

    var body: some View {
        let items = list
        let active = items.filter { $0.state != "done" }.count
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: symbol)
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(tint)
                    .frame(width: 30, height: 30)
                    .background(RoundedRectangle(cornerRadius: 9).fill(tint.opacity(0.15)))
                    .overlay(RoundedRectangle(cornerRadius: 9).stroke(tint.opacity(0.45), lineWidth: 1))
                    .shadow(color: tint.opacity(0.5), radius: 8)
                Text(label)
                    .font(.system(size: 17, weight: .bold, design: .rounded))
                    .foregroundStyle(Theme.text)
                Spacer()
                chip("\(active) 진행", tint: active > 0 ? Theme.running : Theme.text3)
                chip("\(items.count - active) 완료", tint: items.count - active > 0 ? Theme.done : Theme.text3)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)

            Rectangle()
                .fill(LinearGradient(colors: [tint.opacity(0.7), tint.opacity(0.0)], startPoint: .leading, endPoint: .trailing))
                .frame(height: 1)

            if items.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: "moon.stars")
                        .font(.system(size: 30, weight: .light))
                        .foregroundStyle(tint.opacity(0.8))
                        .shadow(color: tint.opacity(0.6), radius: 12)
                    Text("조용하네요")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(Theme.text2)
                    Text("진행 중이거나 완료된 작업이 없어요")
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.text3)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 60)
            } else if model.scrolls {
                ScrollView { cards(items) }
            } else {
                cards(items)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(
            ZStack(alignment: .top) {
                RoundedRectangle(cornerRadius: 20).fill(Theme.panel)
                // 위쪽 안쪽 글로우
                RoundedRectangle(cornerRadius: 20)
                    .fill(LinearGradient(colors: [tint.opacity(0.13), .clear], startPoint: .top, endPoint: .center))
            }
        )
        .overlay(
            RoundedRectangle(cornerRadius: 20)
                .stroke(LinearGradient(colors: [tint.opacity(0.55), Theme.hairline, Theme.hairline], startPoint: .top, endPoint: .bottom), lineWidth: 1)
        )
        .clipShape(RoundedRectangle(cornerRadius: 20))
    }

    private func chip(_ text: String, tint: Color) -> some View {
        Text(text)
            .font(.system(size: 11.5, weight: .bold, design: .rounded).monospacedDigit())
            .foregroundStyle(tint)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(Capsule().fill(tint.opacity(0.12)))
    }

    private func cards(_ items: [Session]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(stateOrder, id: \.self) { st in
                let group = items.filter { $0.state == st }
                if !group.isEmpty {
                    sectionLabel(st, group.count)
                    ForEach(group, id: \.key) { s in
                        SessionCard(s: s, now: model.now, tint: tint, model: model)
                    }
                }
            }
        }
        .padding(14)
    }

    private func sectionLabel(_ state: String, _ n: Int) -> some View {
        let color = Theme.state(state)
        return HStack(spacing: 8) {
            Circle().fill(color).frame(width: 6, height: 6).shadow(color: color, radius: 4)
            Text(sectionTitle[state] ?? state)
                .font(.system(size: 11.5, weight: .heavy, design: .rounded))
                .tracking(0.8)
                .foregroundStyle(color)
            Text("\(n)")
                .font(.system(size: 11, weight: .bold, design: .rounded).monospacedDigit())
                .foregroundStyle(Theme.text3)
            Rectangle()
                .fill(LinearGradient(colors: [color.opacity(0.35), .clear], startPoint: .leading, endPoint: .trailing))
                .frame(height: 1)
        }
        .padding(.top, 6)
        .padding(.bottom, 2)
    }
}

// MARK: - 오케스트레이션 흐름

struct FlowStrip: View {
    let flows: [Flow]
    @ObservedObject var model: StatusModel

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                Image(systemName: "arrow.triangle.2.circlepath")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(Theme.violet)
                    .frame(width: 26, height: 26)
                    .background(RoundedRectangle(cornerRadius: 8).fill(Theme.violet.opacity(0.15)))
                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.violet.opacity(0.45), lineWidth: 1))
                Text("오케스트레이션")
                    .font(.system(size: 15, weight: .bold, design: .rounded))
                    .foregroundStyle(Theme.text)
                Text("Claude 구현 → Codex 리뷰 · 모든 저장소")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Theme.text3)
                Spacer()
            }
            FlowComposer(model: model)
            if flows.isEmpty {
                Text("저장소를 고르고 할 일을 입력하면 Claude가 구현하고 Codex가 리뷰해요. 커밋·push는 하지 않고 승인 대기로 멈춰요.")
                    .font(.system(size: 12))
                    .foregroundStyle(Theme.text3)
                    .padding(.leading, 2)
            } else if model.scrolls {
                ScrollView(.horizontal, showsIndicators: false) { row }
            } else {
                row
            }
        }
        .padding(14)
        .background(RoundedRectangle(cornerRadius: 20).fill(Theme.panel))
        .overlay(
            RoundedRectangle(cornerRadius: 20)
                .stroke(LinearGradient(colors: [Theme.violet.opacity(0.5), Theme.hairline], startPoint: .top, endPoint: .bottom), lineWidth: 1)
        )
    }

    private var row: some View {
        HStack(alignment: .top, spacing: 12) {
            ForEach(flows, id: \.id) { f in FlowCard(f: f, model: model) }
        }
    }
}

/// 흐름 시작 입력칸: [저장소 ▾] [할 일 입력] [보내기]
struct FlowComposer: View {
    @ObservedObject var model: StatusModel

    private var repos: [Repo] { model.snapshot?.repos ?? [] }
    /// 고른 저장소가 목록에 없으면 가장 최근 저장소
    private var repo: String {
        repos.contains(where: { $0.path == model.flowRepo }) ? model.flowRepo : (repos.first?.path ?? "")
    }
    private var task: String { model.flowDraft.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canSend: Bool { !repo.isEmpty && !task.isEmpty }

    private func send() {
        guard canSend else { return }
        model.onFlowStart(repo, task)
        model.flowRepo = repo
        model.flowDraft = ""
    }

    var body: some View {
        HStack(spacing: 8) {
            Menu {
                ForEach(repos, id: \.path) { r in
                    Button {
                        model.flowRepo = r.path
                    } label: {
                        Text("\(r.name)  —  \((r.path as NSString).abbreviatingWithTildeInPath)")
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "folder.fill").font(.system(size: 11, weight: .semibold))
                    Text(repos.first(where: { $0.path == repo })?.name ?? "저장소 없음")
                        .font(.system(size: 13, weight: .semibold))
                        .lineLimit(1)
                    Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold))
                }
                .foregroundStyle(Theme.text)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .padding(.horizontal, 12)
            .frame(height: 38)
            .background(RoundedRectangle(cornerRadius: 10).fill(Color.white.opacity(0.05)))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.hairline, lineWidth: 1))
            .help(repo)

            TextField("할 일을 입력하고 Enter — 예: 로그인 실패 메시지를 한국어로 바꿔줘", text: $model.flowDraft)
                .textFieldStyle(.plain)
                .font(.system(size: 14))
                .foregroundStyle(Theme.text)
                .padding(.horizontal, 12)
                .frame(height: 38)
                .background(RoundedRectangle(cornerRadius: 10).fill(Color.white.opacity(0.05)))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(task.isEmpty ? Theme.hairline : Theme.violet.opacity(0.6), lineWidth: 1))
                .onSubmit { send() }

            Button(action: send) {
                HStack(spacing: 6) {
                    Image(systemName: "paperplane.fill").font(.system(size: 12, weight: .bold))
                    Text("보내기").font(.system(size: 13, weight: .bold))
                }
                .foregroundStyle(canSend ? Color.white : Theme.text3)
                .padding(.horizontal, 14)
                .frame(height: 38)
                .background(
                    RoundedRectangle(cornerRadius: 10).fill(
                        canSend
                            ? AnyShapeStyle(LinearGradient(colors: [Theme.claude, Theme.violet, Theme.codex], startPoint: .leading, endPoint: .trailing))
                            : AnyShapeStyle(Color.white.opacity(0.05))
                    )
                )
                .contentShape(RoundedRectangle(cornerRadius: 10))
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .help("Claude 구현 → Codex 리뷰 → 반영(최대 2번) → 승인 대기")
        }
    }
}

struct FlowCard: View {
    let f: Flow
    @ObservedObject var model: StatusModel

    private var key: String { "flow:\(f.id)" }
    private var hover: Bool { model.hoveredKey == key }
    private var running: Bool { f.status == "running" }
    private var animate: Bool { running && model.animating && !Theme.reduceMotion }

    /// 상태별 이름과 색
    private var badge: (String, Color) {
        switch f.status {
        case "running": return ("진행 중", Theme.running)
        case "awaiting_approval": return ("승인 대기", Theme.done)
        case "failed": return ("실패", Theme.waiting)
        default: return ("중단", Theme.stale)
        }
    }

    private var when: String {
        let e = age(model.now - (running ? f.startedAt : f.updatedAt))
        if running { return e == "방금" ? "방금 시작" : "\(e) 진행" }
        return e == "방금" ? "방금" : "\(e) 전"
    }

    /// 흐름 단계: 구현 → 리뷰 → 반영 → 승인
    private func stage(_ name: String, _ who: Color, active: Bool, done: Bool) -> some View {
        Text(name)
            .font(.system(size: 11, weight: active ? .heavy : .semibold, design: .rounded))
            .foregroundStyle(active ? Theme.canvas : (done ? who : Theme.text3))
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(Capsule().fill(active ? who : who.opacity(done ? 0.14 : 0.05)))
    }

    private var stages: some View {
        let order = ["implement", "review", "fix", "finished"]
        let at = order.firstIndex(of: f.step) ?? -1
        let reviewName = f.round > 0 ? "리뷰 \(f.round)회" : "리뷰"
        return HStack(spacing: 4) {
            stage("구현", Theme.claude, active: running && at == 0, done: at > 0)
            chevron
            stage(reviewName, Theme.codex, active: running && at == 1, done: at > 1 || (f.round > 1))
            chevron
            stage("반영", Theme.claude, active: running && at == 2, done: f.round > 1 || (at == 3 && f.round > 1))
            chevron
            stage("승인", Theme.done, active: f.status == "awaiting_approval", done: false)
        }
    }

    private var chevron: some View {
        Image(systemName: "chevron.right").font(.system(size: 8, weight: .bold)).foregroundStyle(Theme.text3)
    }

    var body: some View {
        let (label, color) = badge
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if running {
                    SpinnerRing(color: Theme.nsState("running"), animate: animate).frame(width: 16, height: 16)
                }
                Text(label)
                    .font(.system(size: 11.5, weight: .heavy, design: .rounded))
                    .foregroundStyle(color)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Capsule().fill(color.opacity(0.14)))
                HStack(spacing: 4) {
                    Image(systemName: "folder").font(.system(size: 10, weight: .semibold))
                    Text(f.project).lineLimit(1)
                }
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(Theme.text2)
                Spacer(minLength: 6)
                Text(when)
                    .font(.system(size: 11, weight: .bold, design: .rounded).monospacedDigit())
                    .foregroundStyle(Theme.text3)
            }
            Text("“\(f.task)”")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(Theme.text)
                .lineLimit(2)
                .truncationMode(.tail)
                .fixedSize(horizontal: false, vertical: true)
            stages
            detail
            if running {
                ShimmerBar(color: Theme.nsState("running"), animate: animate).frame(height: 2)
            }
        }
        .padding(13)
        .frame(width: 380, alignment: .topLeading)
        .background(
            RoundedRectangle(cornerRadius: 14)
                .fill(hover ? Theme.cardHover : Theme.card)
                .shadow(color: color.opacity(running ? 0.28 : 0.12), radius: 12)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14)
                .stroke(LinearGradient(colors: [color.opacity(0.55), color.opacity(0.08)], startPoint: .topLeading, endPoint: .bottomTrailing), lineWidth: 1)
        )
        .overlay { if running { BorderPulse(color: Theme.nsState("running"), cornerRadius: 14, animate: animate) } }
        .contentShape(RoundedRectangle(cornerRadius: 14))
        .onHover { inside in
            if inside { model.hoveredKey = key } else if model.hoveredKey == key { model.hoveredKey = nil }
        }
        .onTapGesture { model.onFlowOpen(f.id) }
        .help("\(f.task)\n\n\(f.worktree)\n브랜치 \(f.branch)\n\n클릭: 바뀐 내용 보기(Ghostty)")
        .contextMenu {
            Button("바뀐 내용 보기 (Ghostty)") { model.onFlowOpen(f.id) }
            Button("워크트리 폴더 열기") { model.onFlowReveal(f.id) }
            if !running {
                Button("목록에서 숨기기") { model.onFlowHide(f.id) }
                Divider()
                Button("워크트리와 브랜치 지우기…") { model.onFlowDiscard(f.id) }
            }
        }
    }

    /// 아래 한 줄: 진행 중이면 지금 동작, 끝났으면 리뷰 결과나 오류
    @ViewBuilder
    private var detail: some View {
        if running, let a = f.activity {
            Text("↳ \(a)")
                .font(.system(size: 11, weight: .medium, design: .monospaced))
                .foregroundStyle((f.step == "review" ? Theme.codex : Theme.claude).opacity(0.9))
                .lineLimit(1)
                .truncationMode(.tail)
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 7).fill(Color.white.opacity(0.04)))
        } else if let e = f.error, f.status != "awaiting_approval" {
            Text(e)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(Theme.waiting)
                .lineLimit(2)
        } else if let sum = f.reviewSummary {
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: f.mustFix > 0 ? "exclamationmark.circle.fill" : "checkmark.seal.fill")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(f.mustFix > 0 ? Theme.waiting : Theme.running)
                    Text(f.mustFix > 0 ? "남은 지적 \(f.mustFix)건" : "Codex 리뷰 통과")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(Theme.text)
                    if f.minor > 0 {
                        Text("사소한 지적 \(f.minor)").font(.system(size: 11)).foregroundStyle(Theme.text3)
                    }
                    Spacer(minLength: 4)
                    if let d = f.diffStat {
                        Text(d).font(.system(size: 10.5, weight: .medium).monospacedDigit()).foregroundStyle(Theme.text3).lineLimit(1)
                    }
                }
                Text(sum)
                    .font(.system(size: 12))
                    .foregroundStyle(Theme.text2)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

// MARK: - 카드

struct SessionCard: View {
    let s: Session
    let now: Double
    let tint: Color
    @ObservedObject var model: StatusModel

    private var hover: Bool { model.hoveredKey == s.key }
    private var stateColor: Color { Theme.state(s.state) }
    private var stateNS: NSColor { Theme.nsState(s.state) }
    private var live: Bool { s.state == "running" || s.state == "waiting" }
    private var animate: Bool { live && model.animating && !Theme.reduceMotion }

    private var when: String {
        let e = age(now - (s.state == "stale" ? s.lastActivityAt : s.stateSince))
        switch s.state {
        case "done": return e == "방금" ? "방금 완료" : "\(e) 전"
        case "stale": return "\(e) 조용"
        default: return e
        }
    }

    private var location: String {
        var parts = [s.project, s.branch ?? s.worktree].compactMap { $0 }.joined(separator: " › ")
        if s.surface == "cli" { parts += " · CLI" }
        if let n = s.subagents, n > 0 { parts += " · 서브에이전트 \(n)" }
        return parts
    }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            indicator.padding(.top, 1)
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(s.title)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(Theme.text)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 8)
                    Text(when)
                        .font(.system(size: 11.5, weight: .bold, design: .rounded).monospacedDigit())
                        .foregroundStyle(stateColor)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(stateColor.opacity(0.13)))
                }
                HStack(spacing: 5) {
                    Image(systemName: "folder").font(.system(size: 10, weight: .semibold))
                    Text(location).lineLimit(1)
                }
                .font(.system(size: 12))
                .foregroundStyle(Theme.text3)
                // 내린 명령 → 상태 한 줄: "“명령” 진행 중" / 완료면 명령 아래에 결과 요약
                if let p = s.prompt {
                    commandLine(p)
                }
                if s.state == "done", let sum = s.summary ?? s.lastMessage {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: "arrow.turn.down.right")
                            .font(.system(size: 10.5, weight: .bold))
                            .foregroundStyle(stateColor)
                        Text(sum)
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(Theme.text)
                            .lineLimit(2)
                            .lineSpacing(2)
                    }
                }
                if live, let a = s.lastAction {
                    Text("↳ \(a)")
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                        .foregroundStyle(tint.opacity(0.85))
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 7).fill(tint.opacity(0.09)))
                        .overlay(RoundedRectangle(cornerRadius: 7).stroke(tint.opacity(0.18), lineWidth: 1))
                }
                if s.state == "running" {
                    // 실행 중 카드 아래쪽에 흐르는 빛줄기
                    ShimmerBar(color: stateNS, animate: animate)
                        .frame(height: 2)
                        .padding(.top, 2)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .background(
            RoundedRectangle(cornerRadius: 14)
                .fill(hover ? Theme.cardHover : Theme.card)
                .shadow(color: stateColor.opacity(live ? 0.28 : (hover ? 0.22 : 0.08)), radius: live ? 14 : 10)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14)
                .stroke(
                    LinearGradient(
                        colors: [stateColor.opacity(live ? 0.45 : (hover ? 0.7 : 0.4)), stateColor.opacity(0.08)],
                        startPoint: .topLeading, endPoint: .bottomTrailing
                    ),
                    lineWidth: 1
                )
        )
        .overlay {
            // 진행 중이면 테두리가 1.6초 주기로 맥박처럼 밝아진다
            if live { BorderPulse(color: stateNS, cornerRadius: 14, animate: animate) }
        }
        .scaleEffect(hover ? 1.008 : 1)
        .contentShape(RoundedRectangle(cornerRadius: 14))
        .onHover { inside in
            if inside { model.hoveredKey = s.key } else if model.hoveredKey == s.key { model.hoveredKey = nil }
        }
        .onTapGesture { model.onOpen(s.key) }
        .help(s.hoverText)
        .contextMenu {
            Button("작업 중인 앱으로 이동") { model.onOpen(s.key) }
            Button("폴더 열기") { model.onReveal(s.key) }
            if s.state == "done" { Button("확인 (목록에서 빼기)") { model.onAck(s.key) } }
        }
    }

    /// “명령” + 상태 꼬리말. 진행 중이면 크게, 완료면 작고 흐리게(결과 요약이 주인공)
    private func commandLine(_ p: String) -> some View {
        let tail: String
        switch s.state {
        case "running": tail = "  진행 중"
        case "waiting": tail = "  답변 기다리는 중"
        case "stale": tail = "  응답 없음"
        default: tail = ""
        }
        let done = s.state == "done"
        return HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "text.bubble")
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(done ? Theme.text3 : stateColor)
            (Text("“\(p)”")
                .foregroundColor(done ? Theme.text3 : Theme.text)
                + Text(s.promptReply.map { "  · \($0)" } ?? "")
                .foregroundColor(Theme.text2)
                .fontWeight(.regular)
                + Text(tail).foregroundColor(stateColor).fontWeight(.bold))
                .font(.system(size: done ? 12 : 13.5, weight: done ? .regular : .semibold))
                .lineLimit(2)
                .truncationMode(.tail)
        }
    }

    @ViewBuilder
    private var indicator: some View {
        switch s.state {
        case "running":
            SpinnerRing(color: stateNS, animate: animate)
                .frame(width: 20, height: 20)
        case "waiting":
            Image(systemName: "hand.raised.fill")
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(stateColor)
                .frame(width: 20, height: 20)
                .background(Circle().fill(stateColor.opacity(0.22)))
        case "done":
            Image(systemName: "checkmark")
                .font(.system(size: 10.5, weight: .heavy))
                .foregroundStyle(Theme.canvas)
                .frame(width: 20, height: 20)
                .background(Circle().fill(stateColor))
                .shadow(color: stateColor.opacity(0.6), radius: 7)
        default:
            Image(systemName: "moon.zzz")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(stateColor)
                .frame(width: 20, height: 20)
                .background(Circle().stroke(stateColor.opacity(0.5), lineWidth: 1))
        }
    }
}

// MARK: - Core Animation 기반 움직임
// SwiftUI로 매 프레임 다시 그리면 CPU를 15% 넘게 써서, 움직이는 부분은 CALayer 애니메이션으로 만든다.
// 애니메이션은 시스템 렌더 서버가 돌리므로 앱 CPU는 거의 쓰지 않는다. 클릭·호버는 아래 카드가 받도록 통과시킨다.

class PassthroughLayerView: NSView {
    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        refresh()
    }

    override func layout() {
        super.layout()
        refresh()
    }

    func refresh() {}
}

final class SpinnerRingView: PassthroughLayerView {
    let track = CAShapeLayer()
    let arc = CAShapeLayer()
    let dot = CALayer()
    var color: NSColor = .systemGreen
    var animate = true

    override init(frame: NSRect) {
        super.init(frame: frame)
        for l in [track, arc] {
            l.fillColor = nil
            l.lineWidth = 2.4
            layer?.addSublayer(l)
        }
        arc.lineCap = .round
        arc.strokeEnd = 0.68
        layer?.addSublayer(dot)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func refresh() {
        let b = bounds
        guard b.width > 0 else { return }
        let path = CGPath(ellipseIn: b.insetBy(dx: 1.4, dy: 1.4), transform: nil)
        track.frame = b
        track.path = path
        track.strokeColor = color.withAlphaComponent(0.2).cgColor
        arc.bounds = b
        arc.position = CGPoint(x: b.midX, y: b.midY)
        arc.path = path
        arc.strokeColor = color.cgColor
        dot.bounds = CGRect(x: 0, y: 0, width: 5, height: 5)
        dot.cornerRadius = 2.5
        dot.position = CGPoint(x: b.midX, y: b.midY)
        dot.backgroundColor = color.cgColor
        layer?.shadowColor = color.cgColor
        layer?.shadowOpacity = 0.7
        layer?.shadowRadius = 4
        layer?.shadowOffset = .zero

        if animate {
            if arc.animation(forKey: "spin") == nil {
                let spin = CABasicAnimation(keyPath: "transform.rotation.z")
                spin.fromValue = 0
                spin.toValue = -2 * Double.pi
                spin.duration = 1.2
                spin.repeatCount = .infinity
                arc.add(spin, forKey: "spin")
            }
            if dot.animation(forKey: "pulse") == nil {
                let p = CABasicAnimation(keyPath: "opacity")
                p.fromValue = 1
                p.toValue = 0.3
                p.duration = 0.8
                p.autoreverses = true
                p.repeatCount = .infinity
                dot.add(p, forKey: "pulse")
            }
        } else {
            arc.removeAllAnimations()
            dot.removeAllAnimations()
        }
    }
}

final class ShimmerBarView: PassthroughLayerView {
    let track = CALayer()
    let glow = CAGradientLayer()
    var color: NSColor = .systemGreen
    var animate = true
    private var lastWidth: CGFloat = 0

    override init(frame: NSRect) {
        super.init(frame: frame)
        layer?.masksToBounds = true
        layer?.addSublayer(track)
        layer?.addSublayer(glow)
        glow.startPoint = CGPoint(x: 0, y: 0.5)
        glow.endPoint = CGPoint(x: 1, y: 0.5)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func refresh() {
        let b = bounds
        guard b.width > 0 else { return }
        layer?.cornerRadius = b.height / 2
        track.frame = b
        track.backgroundColor = color.withAlphaComponent(0.12).cgColor
        let w = b.width * 0.35
        glow.bounds = CGRect(x: 0, y: 0, width: w, height: b.height)
        glow.colors = [NSColor.clear.cgColor, color.cgColor, Theme.codexNS.withAlphaComponent(0.9).cgColor, NSColor.clear.cgColor]
        glow.position = CGPoint(x: animate ? -w / 2 : b.midX, y: b.midY)
        if animate {
            if glow.animation(forKey: "sweep") == nil || lastWidth != b.width {
                let a = CABasicAnimation(keyPath: "position.x")
                a.fromValue = -w / 2
                a.toValue = b.width + w / 2
                a.duration = 1.8
                a.repeatCount = .infinity
                glow.add(a, forKey: "sweep")
            }
        } else {
            glow.removeAllAnimations()
        }
        lastWidth = b.width
    }
}

final class BorderPulseView: PassthroughLayerView {
    let shape = CAShapeLayer()
    var color: NSColor = .systemGreen
    var cornerRadius: CGFloat = 14
    var animate = true

    override init(frame: NSRect) {
        super.init(frame: frame)
        shape.fillColor = nil
        shape.lineWidth = 1.2
        layer?.addSublayer(shape)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func refresh() {
        let b = bounds
        guard b.width > 0 else { return }
        shape.frame = b
        shape.path = CGPath(roundedRect: b.insetBy(dx: 0.6, dy: 0.6), cornerWidth: cornerRadius, cornerHeight: cornerRadius, transform: nil)
        shape.strokeColor = color.cgColor
        if animate {
            if shape.animation(forKey: "pulse") == nil {
                let p = CABasicAnimation(keyPath: "opacity")
                p.fromValue = 0.85
                p.toValue = 0.15
                p.duration = 0.8 // 왕복 1.6초
                p.autoreverses = true
                p.repeatCount = .infinity
                shape.add(p, forKey: "pulse")
            }
        } else {
            shape.removeAllAnimations()
            shape.opacity = 0.5
        }
    }
}

struct SpinnerRing: NSViewRepresentable {
    let color: NSColor
    let animate: Bool
    func makeNSView(context: Context) -> SpinnerRingView { SpinnerRingView(frame: .zero) }
    func updateNSView(_ v: SpinnerRingView, context: Context) {
        v.color = color
        v.animate = animate
        v.refresh()
    }
}

struct ShimmerBar: NSViewRepresentable {
    let color: NSColor
    let animate: Bool
    func makeNSView(context: Context) -> ShimmerBarView { ShimmerBarView(frame: .zero) }
    func updateNSView(_ v: ShimmerBarView, context: Context) {
        v.color = color
        v.animate = animate
        v.refresh()
    }
}

struct BorderPulse: NSViewRepresentable {
    let color: NSColor
    let cornerRadius: CGFloat
    let animate: Bool
    func makeNSView(context: Context) -> BorderPulseView { BorderPulseView(frame: .zero) }
    func updateNSView(_ v: BorderPulseView, context: Context) {
        v.color = color
        v.cornerRadius = cornerRadius
        v.animate = animate
        v.refresh()
    }
}
