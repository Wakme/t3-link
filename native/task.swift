import AppKit
import ApplicationServices
import Darwin

struct Failure: LocalizedError {
    let reason: String
    init(_ reason: String) { self.reason = reason }
    var errorDescription: String? { reason }
}

func attr(_ e: AXUIElement, _ key: String) -> CFTypeRef? {
    var result: CFTypeRef?
    AXUIElementCopyAttributeValue(e, key as CFString, &result)
    return result
}
func str(_ e: AXUIElement, _ key: String) -> String { attr(e, key) as? String ?? "" }
func tree(_ e: AXUIElement, depth: Int = 0) -> [AXUIElement] {
    guard depth < 16 else { return [] }
    let children = attr(e, "AXChildren") as? [AXUIElement] ?? []
    return [e] + children.flatMap { tree($0, depth: depth + 1) }
}
func press(_ e: AXUIElement?) throws {
    guard let e, AXUIElementPerformAction(e, kAXPressAction as CFString) == .success else {
        throw Failure("Gemini 控件不可用。")
    }
}

let dir = URL(fileURLWithPath: CommandLine.arguments.last!)
let request = dir.appendingPathComponent("request.json")
func run() throws -> [String:String] {
    guard AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary) else {
        throw Failure("请在 macOS 系统设置 → 隐私与安全性 → 辅助功能中允许 Gemini T3 Task，再从 T3 重试。")
    }
    let lock = open(dir.deletingLastPathComponent().appendingPathComponent("gemini-task.lock").path, O_CREAT | O_RDWR, 0o600)
    guard lock >= 0, flock(lock, LOCK_EX | LOCK_NB) == 0 else { throw Failure("另一个 Gemini Task 正在使用该窗口。") }
    defer { close(lock) }
    let data = try JSONDecoder().decode([String:String].self, from: Data(contentsOf: request))
    guard let prompt = data["prompt"], let cwd = data["cwd"], cwd.hasPrefix("/") else { throw Failure("无效请求。") }
    guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: "com.google.GeminiMacOS").first else {
        throw Failure("请先打开并登录 Gemini Mac App。")
    }
    let ax = AXUIElementCreateApplication(app.processIdentifier)
    func nodes() throws -> [AXUIElement] {
        guard FileManager.default.fileExists(atPath: request.path) else { throw Failure("已取消等待。") }
        guard let win = (attr(ax, "AXFocusedWindow") as! AXUIElement?) ?? (attr(ax, "AXWindows") as? [AXUIElement])?.first else {
            throw Failure("请打开 Gemini 的完整对话窗口。")
        }
        return tree(win)
    }
    func match(_ ns: [AXUIElement], _ id: String) -> AXUIElement? { ns.first { str($0,"AXIdentifier") == id } }
    func input(_ ns: [AXUIElement]) -> AXUIElement? { ns.first { str($0,"AXRole") == "AXTextArea" } }
    func wait(_ condition: ([AXUIElement]) -> Bool) throws {
        for _ in 0..<25 {
            if condition(try nodes()) { return }
            Thread.sleep(forTimeInterval: 0.2)
        }
        throw Failure("Gemini 窗口没有进入预期状态。")
    }
    let folder = URL(fileURLWithPath: cwd, isDirectory: true).standardizedFileURL
    let folderName = folder.lastPathComponent
    func button(_ ns: [AXUIElement], _ labels: [String]) -> AXUIElement? {
        ns.first { str($0,"AXRole") == "AXButton" && (labels.contains(str($0,"AXTitle")) || labels.contains(str($0,"AXDescription"))) }
    }
    func attachFolder() throws {
        try press(button(try nodes(), ["文件夹","Folders","Folder"]))
        try wait { match($0,"performAction") != nil }
        let menu = try nodes()
        if let recent = menu.first(where: {
            let path = str($0,"AXValue")
            return (path.hasPrefix("~/") || path.hasPrefix("/")) &&
                URL(fileURLWithPath: (path as NSString).expandingTildeInPath).standardizedFileURL.path == folder.path
        }) {
            try press(recent)
        } else {
            try press(match(menu,"performAction"))
            try wait { match($0,"open-panel") != nil }
            // Go to Folder in the native open panel. Target events at Gemini only.
            func key(_ code: CGKeyCode, _ flags: CGEventFlags = []) {
                for down in [true,false] {
                    let event = CGEvent(keyboardEventSource:nil, virtualKey:code, keyDown:down)
                    event?.flags = flags
                    event?.postToPid(app.processIdentifier)
                }
            }
            key(5,[.maskCommand,.maskShift])
            func pathField() -> AXUIElement? {
                guard let field = attr(ax,"AXFocusedUIElement") else { return nil }
                let e = field as! AXUIElement
                return ["AXComboBox","AXTextField"].contains(str(e,"AXRole")) && str(e,"AXSubrole") != "AXSearchField" ? e : nil
            }
            try wait { _ in pathField() != nil }
            guard let field = pathField(),
                AXUIElementSetAttributeValue(field,kAXValueAttribute as CFString,folder.path as CFString) == .success,
                str(field,"AXValue") == folder.path else { throw Failure("无法输入项目路径。") }
            key(36)
            func selected(_ ns: [AXUIElement]) -> Bool {
                guard let wherePopup = match(ns,"where popup"), str(wherePopup,"AXValue") == folderName else { return false }
                return ns.contains {
                    (attr($0,"AXSelected") as? Bool) == true &&
                    (attr($0,"AXURL") as? URL)?.standardizedFileURL.path == folder.path
                }
            }
            try wait(selected)
            let panel = try nodes()
            guard selected(panel) else { throw Failure("文件夹路径已变化。") }
            try press(match(panel,"OKButton"))
        }
        for _ in 0..<120 {
            let snapshot = try nodes()
            if button(snapshot,[folderName]) != nil && input(snapshot) != nil { return }
            Thread.sleep(forTimeInterval: 0.5)
        }
        throw Failure("请在 Mac 的 Gemini 中确认项目文件夹授权，再重试。")
    }
    func headings(_ ns: [AXUIElement]) -> [String] {
        ns.filter { str($0,"AXRole") == "AXHeading" }.map { str($0,"AXDescription") }.filter { !$0.isEmpty }
    }
    var ns = try nodes()
    guard match(ns,"stop_button") == nil, let box = input(ns), str(box,"AXValue").isEmpty else {
        throw Failure("Gemini 正在生成或有未发送草稿。请完成当前操作后重试。")
    }
    if let previous = data["previous"] {
        guard !previous.isEmpty, str(ns[0],"AXTitle") == previous,
              let prior = data["previousPrompt"], headings(ns).contains(prior), button(ns,[folderName]) != nil else {
            throw Failure("请切回此 T3 会话上次使用的 Gemini Task，再重试。")
        }
    } else {
        if match(ns,"chat-input-mode-assign") == nil {
            try press(ns.first { ["发起新对话","New chat","Start new chat"].contains(str($0,"AXDescription")) })
        }
        try wait { match($0,"chat-input-mode-assign") != nil }
        try press(match(try nodes(),"chat-input-mode-assign"))
        try wait { ns in
            guard let field = input(ns) else { return false }
            return ["分配任务","Assign a task"].contains(str(field,"AXDescription")) ||
                match(ns,"chat-input-mode-assign").map { (attr($0,"AXSelected") as? Bool) == true } == true
        }
    }
    if data["previous"] == nil { try attachFolder() }
    ns = try nodes()
    let before = headings(ns).filter { $0 == prompt }.count
    guard let field = input(ns), str(field,"AXValue").isEmpty,
          AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, prompt as CFString) == .success else { throw Failure("无法填写 Gemini 任务。") }
    try wait { match($0,"send_button") != nil }
    ns = try nodes()
    guard let filled = input(ns), str(filled,"AXValue") == prompt else { throw Failure("输入内容已变化，已停止发送。") }
    try press(match(ns,"send_button"))
    for _ in 0..<600 {
        Thread.sleep(forTimeInterval: 1)
        ns = try nodes()
        guard match(ns,"stop_button") == nil else { continue }
        guard headings(ns).filter({ $0 == prompt }).count > before else { continue }
        let rows = ns.filter { str($0,"AXRole") == "AXRow" }
        guard let user = rows.lastIndex(where: { row in tree(row).contains { str($0,"AXRole") == "AXHeading" && str($0,"AXDescription") == prompt } }) else { continue }
        guard let reply = rows.dropFirst(user+1).first else { continue }
        let parts = tree(reply)
        guard let copy = match(parts,"copy-button") else { continue }
        // Only return the completed response in the row adjacent to our own prompt.
        let body = parts.prefix { !CFEqual($0,copy) }.compactMap { element -> String? in
            guard ["AXStaticText","AXTextArea","AXButton"].contains(str(element,"AXRole")) else { return nil }
            let val = str(element,"AXValue")
            if !val.isEmpty && attr(element,"AXValue") is String && !["已收起","已展开","collapsed","expanded"].contains(val.lowercased()) { return val }
            return nil
        }
        let answer = body.joined(separator: "\n")
        guard !answer.isEmpty else { throw Failure("Gemini 已回复，但无法读取正文。请在 App 中查看。") }
        return ["text":answer,"conversation":str(ns[0],"AXTitle")]
    }
    throw Failure("等待 Gemini Task 超时。请在 App 中检查任务状态。")
}

do {
    let output: [String:String]
    do { output = try run() } catch { output = ["error":error.localizedDescription] }
    try JSONEncoder().encode(output).write(to: dir.appendingPathComponent("result.json"), options: .atomic)
} catch { exit(1) }
