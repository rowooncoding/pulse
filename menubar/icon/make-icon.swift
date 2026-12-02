// Pulse 앱 아이콘(1024×1024 PNG)을 그린다.
// 거의 검은 유리 바탕 위에 코랄(Claude) → 보라 → 청록(Codex)으로 흐르는 굵은 맥박선,
// 가장 높은 꼭짓점에서 퍼져 나가는 물결 고리, 선 끝의 살아 있는 점.
// 사용: swiftc -o make-icon make-icon.swift -framework AppKit -framework SwiftUI && ./make-icon out.png
import AppKit
import SwiftUI

func c(_ v: UInt32, _ a: Double = 1) -> Color {
    Color(.sRGB, red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255, opacity: a)
}

let coral = c(0xFF7A4D), violet = c(0x8B5CF6), teal = c(0x2DD4BF), pink = c(0xF472B6)

/** 맥박선: 0~1 좌표로 그리고 크기에 맞춰 늘린다 */
struct PulseLine: Shape {
    func path(in r: CGRect) -> Path {
        let pts: [(CGFloat, CGFloat)] = [
            (0.00, 0.56), (0.20, 0.56), (0.27, 0.49), (0.33, 0.56), (0.40, 0.56),
            (0.47, 0.16), (0.55, 0.86), (0.62, 0.42), (0.67, 0.56), (0.82, 0.56),
        ]
        var p = Path()
        for (i, (x, y)) in pts.enumerated() {
            let pt = CGPoint(x: r.minX + x * r.width, y: r.minY + y * r.height)
            if i == 0 { p.move(to: pt) } else { p.addLine(to: pt) }
        }
        return p
    }
}

/** 가장 높은 꼭짓점 위치(물결 고리의 중심) */
let peak = CGPoint(x: 0.47, y: 0.16)
/** 선 끝(살아 있는 점) */
let tip = CGPoint(x: 0.82, y: 0.56)

struct Icon: View {
    var body: some View {
        let body: CGFloat = 824
        let shape = RoundedRectangle(cornerRadius: body * 0.225, style: .continuous)
        let line = PulseLine()
        let grad = LinearGradient(colors: [coral, pink, violet, teal], startPoint: .leading, endPoint: .trailing)
        // 선이 그려지는 영역(아이콘 안쪽 여백)
        let area = CGRect(x: body * 0.197, y: body * 0.22, width: body * 0.74, height: body * 0.56)
        ZStack {
            Color.clear
            ZStack {
                shape.fill(c(0x0A0B10))
                // 바탕 빛: 왼쪽 위 코랄, 오른쪽 아래 청록, 가운데 보라
                RadialGradient(colors: [coral.opacity(0.42), .clear], center: .topLeading, startRadius: 0, endRadius: body * 0.8)
                RadialGradient(colors: [teal.opacity(0.36), .clear], center: .bottomTrailing, startRadius: 0, endRadius: body * 0.8)
                RadialGradient(colors: [violet.opacity(0.30), .clear], center: .center, startRadius: 0, endRadius: body * 0.55)
                // 위쪽 유리 광택
                LinearGradient(colors: [.white.opacity(0.10), .clear], startPoint: .top, endPoint: .center)

                ZStack(alignment: .topLeading) {
                    // 물결 고리: 꼭짓점에서 퍼져 나가며 옅어진다
                    ForEach(0..<3) { i in
                        let d = body * (0.16 + CGFloat(i) * 0.13)
                        Circle()
                            .stroke(violet.opacity(0.5 - Double(i) * 0.14), lineWidth: body * (0.012 - CGFloat(i) * 0.003))
                            .frame(width: d, height: d)
                            .position(x: area.minX + peak.x * area.width, y: area.minY + peak.y * area.height)
                    }
                    // 번짐(빛)
                    line.stroke(grad, style: StrokeStyle(lineWidth: body * 0.075, lineCap: .round, lineJoin: .round))
                        .frame(width: area.width, height: area.height)
                        .offset(x: area.minX, y: area.minY)
                        .blur(radius: body * 0.035)
                        .opacity(0.85)
                    // 본선
                    line.stroke(grad, style: StrokeStyle(lineWidth: body * 0.052, lineCap: .round, lineJoin: .round))
                        .frame(width: area.width, height: area.height)
                        .offset(x: area.minX, y: area.minY)
                    // 선 가운데 하이라이트
                    line.stroke(Color.white.opacity(0.55), style: StrokeStyle(lineWidth: body * 0.014, lineCap: .round, lineJoin: .round))
                        .frame(width: area.width, height: area.height)
                        .offset(x: area.minX, y: area.minY)
                        .blendMode(.plusLighter)
                    // 살아 있는 점
                    let tx = area.minX + tip.x * area.width
                    let ty = area.minY + tip.y * area.height
                    Circle().fill(teal.opacity(0.35)).frame(width: body * 0.15).position(x: tx, y: ty).blur(radius: body * 0.02)
                    Circle().fill(teal).frame(width: body * 0.085).position(x: tx, y: ty)
                    Circle().fill(Color.white.opacity(0.9)).frame(width: body * 0.035).position(x: tx - body * 0.01, y: ty - body * 0.01)
                }
                .frame(width: body, height: body, alignment: .topLeading)
            }
            .frame(width: body, height: body)
            .clipShape(shape)
            .overlay(shape.stroke(.white.opacity(0.14), lineWidth: 3))
            .shadow(color: .black.opacity(0.35), radius: 20, y: 12)
        }
        .frame(width: 1024, height: 1024)
    }
}

let out = CommandLine.arguments.last!
let img: NSImage = MainActor.assumeIsolated {
    let r = ImageRenderer(content: Icon())
    r.scale = 1
    return r.nsImage!
}
let rep = NSBitmapImageRep(data: img.tiffRepresentation!)!
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
print("wrote \(out)")
