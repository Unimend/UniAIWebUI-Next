import Cocoa
import WebKit

// No window, browser profile, persistent cookies, model JS or arbitrary URL.
// Only our short-lived loopback preview can be the main frame.
final class Inspector: NSObject, WKNavigationDelegate {
    private let origin: URL
    private var web: WKWebView!
    private let steps: [[String: String]]
    private var rows = [[String: Any]]()
    private var finished = false
    private var loaded = false
    init(_ url: URL, _ actions: [[String: String]]) {
        origin = url
        steps = actions
        super.init()
    }
    private func finish(_ error: String? = nil) {
        if finished { return }
        finished = true
        web?.stopLoading()
        var result: [String: Any] = ["samples": rows]
        if let message = error { result["error"] = message }
        if let bytes = try? JSONSerialization.data(withJSONObject: result) {
            FileHandle.standardOutput.write(bytes)
        }
        exit(error == nil ? 0 : 1)
    }
    func start() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.mediaTypesRequiringUserActionForPlayback = .all
        config.userContentController.addUserScript(WKUserScript(source: """
        window.__uniaiPageProblems=0;
        window.addEventListener('error',()=>{window.__uniaiPageProblems++},true);
        window.addEventListener('unhandledrejection',()=>{window.__uniaiPageProblems++});
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .defaultClient))
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 820), configuration: config)
        web.navigationDelegate = self
        web.load(URLRequest(url: origin, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12))
        DispatchQueue.main.asyncAfter(deadline: .now()+27) { self.finish("本地页面载入超时") }
    }
    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let target = action.request.url, target == origin, !loaded,
              action.targetFrame?.isMainFrame == true, action.request.httpMethod == "GET" else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }
    func webView(_ view: WKWebView, didFailProvisionalNavigation: WKNavigation!, withError error: Error) {
        finish("本地预览无法加载")
    }
    func webView(_ view: WKWebView, didFail: WKNavigation!, withError error: Error) {
        finish("页面加载失败")
    }
    func webViewWebContentProcessDidTerminate(_ view: WKWebView) { finish("WebKit 进程意外退出") }
    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        guard !loaded && view.url == origin else { finish("预览地址变化"); return }
        loaded = true
        sample()
    }
    func sample() {
        DispatchQueue.main.asyncAfter(deadline: .now()+0.72) {
            self.web.callAsyncJavaScript("""
              const normalize=v=>(v||'').trim().replace(/\\s+/g,' ');
              const controls=()=>Array.from(document.querySelectorAll('button,[role="button"],input[type="button"]'))
                .filter(b=>b.getClientRects().length && !b.disabled && !b.closest('[inert]') &&
                  getComputedStyle(b).visibility!=='hidden' && getComputedStyle(b).pointerEvents!=='none');
              const wait=ms=>new Promise(done=>setTimeout(done,ms));
              let passed=0, fault=0;
              const initialWidth=document.documentElement.scrollWidth;
              for(const step of steps){
                const matches=controls().filter(b=>[b.innerText,b.value,b.getAttribute('aria-label'),b.title]
                  .some(v=>normalize(v)===normalize(step.click)));
                if(matches.length!==1){fault=1;break}
                const button=matches[0];
                button.scrollIntoView({block:'center',inline:'center',behavior:'instant'});
                const bounds=button.getBoundingClientRect();
                const hit=document.elementFromPoint(bounds.x+bounds.width/2,bounds.y+bounds.height/2);
                if(!button.contains(hit)){fault=2;break}
                button.click();
                await wait(130);
                const expected=normalize(step.expect);
                let ok=false;
                for(let i=0;i<8;i++){
                  if(normalize(document.body.innerText).includes(expected) ||
                    controls().some(b=>normalize(b.getAttribute('aria-label'))===expected)){ok=true;break}
                  await wait(100);
                }
                if(!ok){fault=3;break}
                passed++;
              }
              const body=document.body, root=document.documentElement;
              return {
                width:innerWidth, height:innerHeight, scrollWidth:root.scrollWidth,
                overflow:Math.max(initialWidth,root.scrollWidth)>innerWidth+2,passed,fault,
                controls:document.querySelectorAll('button,input,select,textarea,[role="button"]').length,
                headings:document.querySelectorAll('h1,h2,h3').length,
                meaningful:!!body && !!(body.innerText.trim() || body.querySelector('img,svg,canvas,video')),
                brokenImages:Array.from(document.images).filter(im=>im.complete && !im.naturalWidth).length,
                errors:Number(window.__uniaiPageProblems)||0
              };
            """, arguments: ["steps": self.steps], in: nil, in: .defaultClient) { result in
                guard case .success(let value) = result, let raw = value as? [String:Any] else { self.finish("无法读取渲染结果"); return }
                let allowed = Set(["width","height","scrollWidth","overflow","controls","headings","meaningful","brokenImages","errors","passed","fault"])
                let row = raw.filter { allowed.contains($0.key) && $0.value is NSNumber }
                guard row.count == allowed.count else { self.finish("页面指标无效"); return }
                self.rows.append(row)
                if self.rows.count >= 2 { self.finish(); return }
                self.web.setFrameSize(NSSize(width: 390,height: 844))
                self.loaded=false
                self.web.load(URLRequest(url: self.origin, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10))
            }
        }
    }
}

guard CommandLine.arguments.count == 2, let url = URL(string: CommandLine.arguments[1]),
      url.scheme == "http", url.host == "127.0.0.1", (url.port ?? 0)>1024, url.path == "/",
      url.user == nil, url.password == nil, url.fragment == nil,
      url.query?.range(of: "^preview=[0-9a-f]{32}$", options: .regularExpression) != nil else { exit(2) }
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let data = FileHandle.standardInput.readDataToEndOfFile()
guard data.count <= 8192, let steps = try? JSONDecoder().decode([[String: String]].self, from: data),
      steps.count <= 6 else { exit(2) }
let inspector = Inspector(url, steps)
inspector.start()
app.run()
